import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import { Order } from '../models/Order.js';
import { Registration } from '../models/Registration.js';
import { startServer, waitFor, sleep } from './helpers.js';

const STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_for_unit_tests';
const RAZORPAY_WEBHOOK_SECRET = 'razorpay_webhook_secret_for_tests';
const RAZORPAY_KEY_ID = 'rzp_test_dummykey';
const RAZORPAY_KEY_SECRET = 'razorpay_key_secret_for_tests';

describe('payment gateway webhooks and verification (real signatures, no mock mode)', () => {
  let srv;
  const receipts = () => (srv.logs().match(/Skipping email: Payment confirmed/g) || []).length;
  const statusOf = async (orderId) => (await Order.findOne({ orderId }).lean()).status;

  let seq = 0;
  async function pendingOrder(mode, overrides = {}) {
    seq += 1;
    const registration = await Registration.create({
      name: 'Jane Doe', email: `jane${seq}@example.com`, institution: 'U', country: 'India', category: 'Academic'
    });
    const orderId = mode === 'stripe' ? `order_stripe_t${seq}` : `order_rzp_t${seq}`;
    const order = await Order.create({
      orderId, name: 'Jane Doe', fullName: 'Jane Doe', email: `jane${seq}@example.com`, category: 'Academic',
      amount: 24500, currency: 'USD', status: 'pending', mode, registrationId: String(registration._id),
      eventTitle: 'Webhook Conf', ...(mode === 'stripe' ? { paymentId: `pi_t${seq}` } : {}), ...overrides
    });
    return { order, registration };
  }

  // ---- Stripe helpers
  const stripeEvent = (type, intent) => JSON.stringify({
    id: `evt_${crypto.randomBytes(4).toString('hex')}`, object: 'event', type,
    data: { object: { object: 'payment_intent', status: 'succeeded', ...intent } }
  });
  const postStripe = (body, { signature, secret = STRIPE_WEBHOOK_SECRET } = {}) => srv.api('POST', '/api/webhooks/stripe', {
    raw: body,
    headers: {
      'content-type': 'application/json',
      ...(signature === null ? {} : { 'stripe-signature': signature ?? Stripe.webhooks.generateTestHeaderString({ payload: body, secret }) })
    }
  });
  const intentFor = (order, extra = {}) => ({
    id: order.paymentId, amount: order.amount, currency: order.currency.toLowerCase(),
    metadata: { orderId: order.orderId }, ...extra
  });

  // ---- Razorpay helpers
  const rzBody = (event, order, { paymentId = 'pay_t1', amount = order.amount, currency = order.currency } = {}) => JSON.stringify({
    entity: 'event', event,
    payload: { payment: { entity: { id: paymentId, order_id: order.orderId, amount, currency, status: 'captured' } } }
  });
  const rzSign = (body, secret = RAZORPAY_WEBHOOK_SECRET) => crypto.createHmac('sha256', secret).update(body).digest('hex');
  const postRazorpay = (body, signature = rzSign(body)) => srv.api('POST', '/api/webhooks/razorpay', {
    raw: body, headers: { 'content-type': 'application/json', ...(signature ? { 'x-razorpay-signature': signature } : {}) }
  });

  before(async () => {
    srv = await startServer({
      STRIPE_WEBHOOK_SECRET, RAZORPAY_WEBHOOK_SECRET, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET
    });
    await srv.connectDb();
  });
  after(async () => { await srv.stop(); });

  describe('Stripe webhook', () => {
    test('rejects missing, wrong and forged signatures, and never marks anything paid', async () => {
      const { order } = await pendingOrder('stripe');
      const body = stripeEvent('payment_intent.succeeded', intentFor(order));
      assert.equal((await postStripe(body, { signature: null })).status, 400, 'no signature');
      assert.equal((await postStripe(body, { signature: 't=1,v1=abcdef' })).status, 400, 'bad signature');
      assert.equal((await postStripe(body, { secret: 'whsec_attacker_guess' })).status, 400, 'signed with the wrong secret');
      const tampered = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: STRIPE_WEBHOOK_SECRET });
      assert.equal((await postStripe(body.replace('24500', '1'), { signature: tampered })).status, 400, 'body altered after signing');
      await sleep(300);
      assert.equal(await statusOf(order.orderId), 'pending');
    });

    test('a valid payment_intent.succeeded settles the order once, syncs the registration, sends one receipt', async () => {
      const { order, registration } = await pendingOrder('stripe');
      const before = receipts();
      const body = stripeEvent('payment_intent.succeeded', intentFor(order));
      const res = await postStripe(body);
      assert.equal(res.status, 200);
      assert.equal(res.data.received, true);
      await waitFor(async () => (await statusOf(order.orderId)) === 'paid', { message: 'order to be paid' });
      await waitFor(async () => (await Registration.findById(registration._id).lean()).paymentStatus === 'paid', { message: 'registration paid' });
      const first = await Order.findOne({ orderId: order.orderId }).lean();
      assert.equal(first.paymentId, order.paymentId);
      assert.ok(first.paidAt);

      // Stripe retries / duplicates: still 200, nothing changes, no second receipt.
      assert.equal((await postStripe(body)).status, 200);
      assert.equal((await postStripe(body)).status, 200);
      await sleep(600);
      const again = await Order.findOne({ orderId: order.orderId }).lean();
      assert.equal(String(again.paidAt), String(first.paidAt));
      assert.equal(receipts(), before + 1, 'exactly one receipt for three deliveries');
    });

    test('an amount or currency that does not match the order is NOT accepted', async () => {
      const a = (await pendingOrder('stripe')).order;
      const b = (await pendingOrder('stripe')).order;
      const c = (await pendingOrder('stripe')).order;
      assert.equal((await postStripe(stripeEvent('payment_intent.succeeded', intentFor(a, { amount: 100 })))).status, 200);
      assert.equal((await postStripe(stripeEvent('payment_intent.succeeded', intentFor(b, { currency: 'eur' })))).status, 200);
      assert.equal((await postStripe(stripeEvent('payment_intent.succeeded', intentFor(c, { metadata: { orderId: 'someone_elses_order' } })))).status, 200);
      await sleep(500);
      for (const order of [a, b, c]) assert.equal(await statusOf(order.orderId), 'pending', order.orderId);
    });

    test('unknown payments are ignored with 200 (so the gateway does not retry forever)', async () => {
      const res = await postStripe(stripeEvent('payment_intent.succeeded', { id: 'pi_not_ours', amount: 500, currency: 'usd', metadata: {} }));
      assert.equal(res.status, 200);
    });

    test('failed payments mark pending orders failed; a later success still wins; paid is never downgraded', async () => {
      const { order } = await pendingOrder('stripe');
      assert.equal((await postStripe(stripeEvent('payment_intent.payment_failed', intentFor(order, { status: 'requires_payment_method' })))).status, 200);
      await waitFor(async () => (await statusOf(order.orderId)) === 'failed', { message: 'failed status' });

      assert.equal((await postStripe(stripeEvent('payment_intent.succeeded', intentFor(order)))).status, 200);
      await waitFor(async () => (await statusOf(order.orderId)) === 'paid', { message: 'paid after retry' });

      assert.equal((await postStripe(stripeEvent('payment_intent.payment_failed', intentFor(order)))).status, 200);
      await sleep(400);
      assert.equal(await statusOf(order.orderId), 'paid');
    });
  });

  describe('Razorpay webhook', () => {
    test('rejects missing, wrong and forged signatures', async () => {
      const { order } = await pendingOrder('razorpay');
      const body = rzBody('payment.captured', order);
      assert.equal((await postRazorpay(body, '')).status, 400, 'no signature');
      assert.equal((await postRazorpay(body, 'deadbeef')).status, 400, 'bad signature');
      assert.equal((await postRazorpay(body, rzSign(body, 'attacker-guess'))).status, 400, 'wrong secret');
      assert.equal((await postRazorpay(body.replace('24500', '1'), rzSign(body))).status, 400, 'altered after signing');
      await sleep(300);
      assert.equal(await statusOf(order.orderId), 'pending');
    });

    test('payment.captured settles the order once; duplicates and out-of-order failures change nothing', async () => {
      const { order, registration } = await pendingOrder('razorpay');
      const before = receipts();
      const captured = rzBody('payment.captured', order, { paymentId: 'pay_cap1' });
      assert.equal((await postRazorpay(captured)).status, 200);
      await waitFor(async () => (await statusOf(order.orderId)) === 'paid', { message: 'razorpay order paid' });
      await waitFor(async () => (await Registration.findById(registration._id).lean()).paymentStatus === 'paid', { message: 'registration paid' });
      assert.equal((await Order.findOne({ orderId: order.orderId }).lean()).paymentId, 'pay_cap1');

      assert.equal((await postRazorpay(captured)).status, 200);
      assert.equal((await postRazorpay(rzBody('payment.failed', order, { paymentId: 'pay_old_attempt' }))).status, 200);
      await sleep(600);
      assert.equal(await statusOf(order.orderId), 'paid', 'a late failure event must not undo a payment');
      assert.equal(receipts(), before + 1);
    });

    test('amount or currency mismatches are not accepted', async () => {
      const a = (await pendingOrder('razorpay')).order;
      const b = (await pendingOrder('razorpay')).order;
      assert.equal((await postRazorpay(rzBody('payment.captured', a, { amount: 100 }))).status, 200);
      assert.equal((await postRazorpay(rzBody('payment.captured', b, { currency: 'INR' }))).status, 200);
      await sleep(500);
      assert.equal(await statusOf(a.orderId), 'pending');
      assert.equal(await statusOf(b.orderId), 'pending');
    });
  });

  describe('browser-side verify with a real Razorpay signature', () => {
    const sign = (orderId, paymentId) => crypto.createHmac('sha256', RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');

    test('valid signature pays the order; garbage afterwards cannot undo it', async () => {
      const { order } = await pendingOrder('razorpay');
      const verified = await srv.api('POST', '/api/orders/verify', {
        json: { orderId: order.orderId, paymentId: 'pay_browser1', signature: sign(order.orderId, 'pay_browser1') }
      });
      assert.equal(verified.status, 200, JSON.stringify(verified.data));
      assert.equal(await statusOf(order.orderId), 'paid');

      const attack = await srv.api('POST', '/api/orders/verify', {
        json: { orderId: order.orderId, paymentId: 'pay_x', signature: 'nonsense' }
      });
      assert.equal(attack.status, 200);
      assert.equal(await statusOf(order.orderId), 'paid');
    });

    test('a signature for a different order or payment is rejected', async () => {
      const { order } = await pendingOrder('razorpay');
      const other = await pendingOrder('razorpay');
      const res = await srv.api('POST', '/api/orders/verify', {
        json: { orderId: order.orderId, paymentId: 'pay_1', signature: sign(other.order.orderId, 'pay_1') }
      });
      assert.equal(res.status, 400);
      assert.notEqual(await statusOf(order.orderId), 'paid');
    });

    test('mock orders cannot be settled when mock mode is off, even with the old well-known secret', async () => {
      const mock = await Order.create({
        orderId: 'order_mock_attack', paymentId: 'pay_mock_1', name: 'X', email: 'x@example.com', category: 'Academic',
        amount: 24500, currency: 'USD', status: 'pending', mode: 'mock'
      });
      const forged = crypto.createHmac('sha256', 'mock-secret').update(`${mock.orderId}|${mock.paymentId}`).digest('hex');
      const res = await srv.api('POST', '/api/orders/verify', {
        json: { orderId: mock.orderId, paymentId: mock.paymentId, signature: forged }
      });
      assert.equal(res.status, 400);
      assert.notEqual(await statusOf(mock.orderId), 'paid');
    });

    test('the browser and the webhook racing each other still settle exactly once', async () => {
      const { order } = await pendingOrder('razorpay');
      const before = receipts();
      const paymentId = 'pay_race1';
      await Promise.all([
        srv.api('POST', '/api/orders/verify', { json: { orderId: order.orderId, paymentId, signature: sign(order.orderId, paymentId) } }),
        postRazorpay(rzBody('payment.captured', order, { paymentId })),
        postRazorpay(rzBody('order.paid', order, { paymentId }))
      ]);
      await waitFor(async () => (await statusOf(order.orderId)) === 'paid', { message: 'raced order paid' });
      await sleep(800);
      assert.equal(receipts(), before + 1, 'only one of the three settlement paths may send the receipt');
    });
  });
});

describe('webhooks without configured secrets', () => {
  test('are disabled (503) instead of accepting unsigned calls', async () => {
    const srv = await startServer();
    try {
      for (const gateway of ['stripe', 'razorpay']) {
        const res = await srv.api('POST', `/api/webhooks/${gateway}`, { raw: '{}', headers: { 'content-type': 'application/json' } });
        assert.equal(res.status, 503, gateway);
      }
    } finally {
      await srv.stop();
    }
  });
});
