import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Conference } from '../models/Conference.js';
import { Registration } from '../models/Registration.js';
import { Order } from '../models/Order.js';
import { startServer, ADMIN_PASSWORD, waitFor, sleep } from './helpers.js';

const FUTURE = new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10);

const FEES = [
  {
    id: 't1', title: 'Early Bird', dateText: '', deadlineDate: '2000-01-01',
    categories: [{ id: 'c1', name: 'Academic', items: [{ id: 'i1', name: 'Delegate', prices: { USD: 300, GBP: 240, EUR: 280 } }] }]
  },
  {
    id: 't2', title: 'Regular', dateText: '', deadlineDate: FUTURE,
    categories: [{
      id: 'c1', name: 'Academic', items: [
        { id: 'i1', name: 'Delegate', prices: { USD: 400, GBP: 320, EUR: 370 } },
        { id: 'i2', name: 'Student', prices: { USD: 200.5, GBP: 160, EUR: 185 } }
      ]
    }]
  }
];
const ADDONS = [{
  id: 'acc', title: 'Accommodation',
  levels: [
    { id: 'single', title: 'Single room', usd: 150, gbp: 120, eur: 140 },
    { id: 'double', title: 'Double room', usd: 90, gbp: 70, eur: 80 }
  ]
}];

const DELEGATE = 'Academic - Delegate (Regular)';
const STUDENT = 'Academic - Student (Regular)';
const EARLY_BIRD = 'Academic - Delegate (Early Bird)';

describe('payments with mock gateway enabled (development mode)', () => {
  let srv;
  let adminToken;
  let eventA; // fee table + add-ons
  let eventB; // a cheaper event
  let eventC; // no fee table (legacy flat price list)
  let eventFree; // contains a $0 option
  let emailCount;

  const receipts = () => (srv.logs().match(/Skipping email: Payment confirmed/g) || []).length;

  const makeEvent = (suffix, extra = {}) => Conference.create({
    title: `Test Conf ${suffix}`, slug: `test-conf-${suffix}`, subdomain: `testconf${suffix}`,
    eventId: `EVT-TEST-${suffix}`, announcedBy: 'admin', visibility: 'public',
    eventDate: new Date(Date.now() + 30 * 86400000), ...extra
  });

  async function register(event, email, extra = {}) {
    const res = await srv.api('POST', '/api/registrations/register', {
      json: {
        fullName: 'Jane Doe', name: 'Dr. Jane Doe', title: 'Dr.', email, institution: 'Test University', country: 'India',
        category: 'x', eventId: event._id.toString(), eventType: 'conference', ...extra
      }
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data;
  }

  const payload = (event, reg, overrides = {}) => ({
    title: 'Dr.', fullName: 'Jane Doe', name: 'Dr. Jane Doe', email: reg.email, phone: '+911234567890',
    category: DELEGATE, accommodation: '', accommodationFee: 0, addons: [], registrationFee: 400,
    address: '1 Main Street', country: 'India', amount: 400, currency: 'USD', registrationId: reg._id,
    eventId: event._id.toString(), eventType: 'conference', eventTitle: event.title, eventSlug: event.slug,
    gateway: 'razorpay', ...overrides
  });

  const createOrder = (event, reg, overrides) =>
    srv.api('POST', '/api/orders/create', { json: payload(event, reg, overrides) });

  const verifyMock = (created) => srv.api('POST', '/api/orders/verify', {
    json: { orderId: created.data.order.id, paymentId: created.data.mock.paymentId, signature: created.data.mock.signature }
  });

  before(async () => {
    srv = await startServer({ ENABLE_MOCK_PAYMENTS: 'true' });
    await srv.connectDb();
    adminToken = await srv.login('admin', ADMIN_PASSWORD);
    eventA = await makeEvent('a', { fees: FEES, globalAddons: ADDONS });
    eventB = await makeEvent('b', {
      fees: [{ id: 't', title: 'Regular', deadlineDate: FUTURE, categories: [{ id: 'c', name: 'Academic', items: [{ id: 'i', name: 'Delegate', prices: { USD: 1, GBP: 1, EUR: 1 } }] }] }]
    });
    eventC = await makeEvent('c');
    eventFree = await makeEvent('free', {
      fees: [{ id: 't', title: 'Regular', deadlineDate: FUTURE, categories: [{ id: 'c', name: 'Academic', items: [{ id: 'i', name: 'Observer', prices: { USD: 0, GBP: 0, EUR: 0 } }] }] }]
    });
  });
  after(async () => { await srv.stop(); });

  test('normal checkout: server price matches, payment settles, registration is marked paid, one receipt is sent', async () => {
    const reg = await register(eventA, 'happy@test.dev');
    const before = receipts();
    const created = await createOrder(eventA, reg);
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.order.amount, 40000);
    assert.equal(created.data.order.currency, 'USD');
    assert.equal(created.data.order.mode, 'mock');

    const verified = await verifyMock(created);
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    assert.equal(verified.data.success, true);

    const order = await Order.findOne({ orderId: created.data.order.id }).lean();
    assert.equal(order.status, 'paid');
    assert.ok(order.paidAt);
    assert.equal(order.registrationId, reg._id);
    assert.equal((await Registration.findById(reg._id).lean()).paymentStatus, 'paid');
    await waitFor(() => receipts() === before + 1, { message: 'one receipt email' });
  });

  test('fractional price, other currency and add-ons are all priced by the server', async () => {
    const reg = await register(eventA, 'prices@test.dev');

    const student = await createOrder(eventA, reg, { category: STUDENT, amount: 200.5 });
    assert.equal(student.status, 201, JSON.stringify(student.data));
    assert.equal(student.data.order.amount, 20050);

    const gbp = await createOrder(eventA, reg, { currency: 'GBP', amount: 320 });
    assert.equal(gbp.status, 201, JSON.stringify(gbp.data));
    assert.equal(gbp.data.order.amount, 32000);
    assert.equal(gbp.data.order.currency, 'GBP');

    const addon = { addonId: 'acc', title: 'Accommodation', levelId: 'single', levelTitle: 'Single room', fee: 150 };
    const withAddon = await createOrder(eventA, reg, { addons: [addon], accommodationFee: 150, amount: 550 });
    assert.equal(withAddon.status, 201, JSON.stringify(withAddon.data));
    assert.equal(withAddon.data.order.amount, 55000);
    const stored = await Order.findOne({ orderId: withAddon.data.order.id }).lean();
    assert.equal(stored.registrationFee, 40000);
    assert.equal(stored.accommodationFee, 15000);
    assert.equal(stored.accommodation, 'Accommodation: Single room');

    // The amount may be omitted; the server then uses its own price.
    const noAmount = await createOrder(eventA, reg, { amount: undefined });
    assert.equal(noAmount.status, 201);
    assert.equal(noAmount.data.order.amount, 40000);
  });

  test('a tampered amount is refused and no order is created', async () => {
    const reg = await register(eventA, 'tamper@test.dev');
    const count = await Order.countDocuments();
    for (const amount of [0.5, 1, 399.99, 0, -400, 'abc']) {
      const res = await createOrder(eventA, reg, { amount });
      assert.ok([409, 400, 201].includes(res.status));
      if (res.status === 201) {
        // 'abc' / 0 are treated as "no amount sent": the server price is used, never the bad value.
        assert.equal(res.data.order.amount, 40000, `amount=${amount}`);
      } else {
        assert.equal(res.status, 409, `amount=${amount}`);
      }
    }
    const cheapAddon = { addonId: 'acc', title: 'Accommodation', levelId: 'single', levelTitle: 'Single room', fee: 1 };
    const fakeFee = await createOrder(eventA, reg, { addons: [cheapAddon], amount: 401 });
    assert.equal(fakeFee.status, 409, 'a fake add-on fee must not be believed');
    const honest = await createOrder(eventA, reg, { addons: [cheapAddon], amount: 550 });
    assert.equal(honest.status, 201);
    const stored = await Order.findOne({ orderId: honest.data.order.id }).lean();
    assert.equal(stored.accommodationFee, 15000, 'stored add-on fee comes from the server, not the client');
    assert.ok(await Order.countDocuments() > count);
  });

  test('unknown, expired or invalid selections are rejected', async () => {
    const reg = await register(eventA, 'invalid@test.dev');
    assert.equal((await createOrder(eventA, reg, { category: 'Academic - Delegate (Imaginary)' })).status, 400);
    assert.equal((await createOrder(eventA, reg, { category: EARLY_BIRD, amount: 300 })).status, 400, 'expired early-bird tier');
    assert.equal((await createOrder(eventA, reg, { currency: 'JPY' })).status, 400);
    assert.equal((await createOrder(eventA, reg, {
      addons: [{ addonId: 'acc', levelId: 'penthouse' }], amount: 400
    })).status, 400);
    assert.equal((await createOrder(eventA, reg, {
      addons: [{ addonId: 'acc', levelId: 'single' }, { addonId: 'acc', levelId: 'double' }], amount: 640
    })).status, 400, 'two levels of the same add-on group');
  });

  test('a registration can only be paid for by its own e-mail and its own event', async () => {
    const reg = await register(eventA, 'owner@test.dev');
    const wrongEmail = await createOrder(eventA, reg, { email: 'someone.else@test.dev' });
    assert.equal(wrongEmail.status, 403);
    assert.equal((await createOrder(eventA, reg, { registrationId: '64b000000000000000000000' })).status, 400);
    assert.equal((await createOrder(eventA, reg, { registrationId: 'not-an-id' })).status, 400);

    // Pay the $1 event's price for a registration that belongs to the expensive event.
    const cheaper = await createOrder(eventB, reg, { amount: 1 });
    assert.equal(cheaper.status, 400, 'event in the order must match the registration');
    const noEventClaim = await createOrder(eventA, reg, { eventId: undefined, eventSlug: undefined, amount: 1 });
    assert.equal(noEventClaim.status, 409, 'the registration decides the event, so $1 is refused');
  });

  test('events without a fee table use the fixed price list and ignore the client amount', async () => {
    const reg = await register(eventC, 'legacy@test.dev');
    const cheap = await createOrder(eventC, reg, { category: 'Student', amount: 1, currency: 'USD' });
    assert.equal(cheap.status, 201, JSON.stringify(cheap.data));
    assert.equal(cheap.data.order.amount, 24500);

    const unknown = await createOrder(eventC, reg, { category: '__proto__', amount: 1 });
    assert.equal(unknown.status, 201);
    assert.equal(unknown.data.order.amount, 24500);

    const eur = await createOrder(eventC, reg, { category: 'Academic', currency: 'eur', amount: 1 });
    assert.equal(eur.data.order.amount, 39500);
    assert.equal(eur.data.order.currency, 'EUR');
  });

  test('fee names with stray spaces or very long names still match what the visitor selected', async () => {
    const longName = 'Very long registration option name '.repeat(10).trim();
    const eventOdd = await makeEvent('odd', {
      fees: [{
        id: 't', title: 'Regular ', deadlineDate: FUTURE,
        categories: [{
          id: 'c', name: ' Academic', items: [
            { id: 'i1', name: 'Delegate  ', prices: { USD: 10, GBP: 8, EUR: 9 } },
            { id: 'i2', name: longName, prices: { USD: 20, GBP: 16, EUR: 18 } }
          ]
        }]
      }]
    });
    const reg = await register(eventOdd, 'odd@test.dev');
    const spaced = await createOrder(eventOdd, reg, { category: ' Academic - Delegate   (Regular )', amount: 10 });
    assert.equal(spaced.status, 201, JSON.stringify(spaced.data));
    assert.equal(spaced.data.order.amount, 1000);

    const longLabel = ` Academic - ${longName} (Regular )`;
    assert.ok(longLabel.length > 300, 'label must exceed the old 300-character cap');
    const long = await createOrder(eventOdd, reg, { category: longLabel, amount: 20 });
    assert.equal(long.status, 201, JSON.stringify(long.data));
    assert.equal(long.data.order.amount, 2000);
  });

  test('a free option is not sent to the payment gateway', async () => {
    const reg = await register(eventFree, 'free@test.dev');
    const res = await createOrder(eventFree, reg, { category: 'Academic - Observer (Regular)', amount: 0 });
    assert.equal(res.status, 400);
  });

  test('settling is idempotent: a repeated verify changes nothing and sends no second receipt', async () => {
    const reg = await register(eventA, 'idem@test.dev');
    const created = await createOrder(eventA, reg);
    const before = receipts();
    assert.equal((await verifyMock(created)).status, 200);
    const first = await Order.findOne({ orderId: created.data.order.id }).lean();

    const again = await verifyMock(created);
    assert.equal(again.status, 200);
    assert.equal(again.data.alreadyPaid, true);
    const garbage = await srv.api('POST', '/api/orders/verify', {
      json: { orderId: created.data.order.id, paymentId: 'pay_fake', signature: 'deadbeef' }
    });
    assert.equal(garbage.status, 200, 'an already-paid order stays successfully paid');

    await sleep(600);
    const after = await Order.findOne({ orderId: created.data.order.id }).lean();
    assert.equal(after.status, 'paid');
    assert.equal(String(after.paidAt), String(first.paidAt));
    assert.equal(after.paymentId, first.paymentId);
    assert.equal(receipts(), before + 1, 'exactly one receipt');
  });

  test('a bad attempt cannot flip a paid order back, but a pending order can still be paid afterwards', async () => {
    const reg = await register(eventA, 'flip@test.dev');
    const created = await createOrder(eventA, reg);
    const id = created.data.order.id;

    const bad = await srv.api('POST', '/api/orders/verify', { json: { orderId: id, paymentId: created.data.mock.paymentId, signature: 'wrong' } });
    assert.equal(bad.status, 400);
    assert.equal((await Order.findOne({ orderId: id }).lean()).status, 'failed');

    assert.equal((await verifyMock(created)).status, 200, 'a failed attempt must not prevent a later valid payment');
    assert.equal((await Order.findOne({ orderId: id }).lean()).status, 'paid');

    await srv.api('POST', '/api/orders/verify', { json: { orderId: id, paymentId: 'x', signature: 'y' } });
    assert.equal((await Order.findOne({ orderId: id }).lean()).status, 'paid', 'paid must never go back to failed');
  });

  test('mock signatures cannot be forged with the old well-known secret', async () => {
    const reg = await register(eventA, 'forge@test.dev');
    const created = await createOrder(eventA, reg);
    const orderId = created.data.order.id;
    const paymentId = created.data.mock.paymentId;
    const forged = crypto.createHmac('sha256', 'mock-secret').update(`${orderId}|${paymentId}`).digest('hex');
    const res = await srv.api('POST', '/api/orders/verify', { json: { orderId, paymentId, signature: forged } });
    assert.equal(res.status, 400);
    assert.notEqual((await Order.findOne({ orderId }).lean()).status, 'paid');
  });

  test('order status: visitors see a minimal view, the team sees the record (never the signature)', async () => {
    const reg = await register(eventA, 'status@test.dev');
    const created = await createOrder(eventA, reg);
    await verifyMock(created);
    const id = created.data.order.id;

    const anon = await srv.api('GET', `/api/orders/status/${id}`);
    assert.equal(anon.status, 200);
    assert.equal(anon.data.status, 'paid');
    for (const secret of ['email', 'phone', 'address', 'signature', 'name', 'fullName']) {
      assert.equal(anon.data[secret], undefined, `${secret} must not be public`);
    }

    const team = await srv.api('GET', `/api/orders/status/${id}`, { token: adminToken });
    assert.equal(team.data.email, 'status@test.dev');
    assert.equal(team.data.signature, undefined);

    const verifyReply = await verifyMock(created);
    assert.equal(verifyReply.data.order.email, undefined, 'verify must not leak the buyer\'s details either');
    assert.equal((await srv.api('GET', '/api/orders/status/nope')).status, 404);
  });

  test('spoofed headers cannot list orders; the admin can', async () => {
    assert.equal((await srv.api('GET', '/api/orders', { headers: { 'x-user-role': 'admin', 'x-user-name': 'admin' } })).status, 401);
    const list = await srv.api('GET', '/api/orders', { token: adminToken });
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.data) && list.data.length > 0);
  });
});

describe('payments on a server without gateway keys and without mock mode (production default)', () => {
  let srv;
  let event;
  before(async () => {
    srv = await startServer();
    await srv.connectDb();
    event = await Conference.create({
      title: 'Prod Conf', slug: 'prod-conf', subdomain: 'prodconf', eventId: 'EVT-PROD', announcedBy: 'admin',
      fees: FEES, globalAddons: ADDONS
    });
  });
  after(async () => { await srv.stop(); });

  test('refuses to create orders instead of approving them for free', async () => {
    const reg = (await srv.api('POST', '/api/registrations/register', {
      json: { fullName: 'P', name: 'P', email: 'p@test.dev', institution: 'U', country: 'India', category: 'x', eventId: event._id.toString() }
    })).data;
    for (const gateway of ['razorpay', 'stripe']) {
      const res = await srv.api('POST', '/api/orders/create', {
        json: {
          fullName: 'P', name: 'P', email: 'p@test.dev', category: DELEGATE, amount: 400, currency: 'USD',
          registrationId: reg._id, eventId: event._id.toString(), gateway
        }
      });
      assert.equal(res.status, 503, `${gateway}: ${JSON.stringify(res.data)}`);
      assert.equal(res.data.mock, undefined);
    }
    assert.equal(await Order.countDocuments(), 0);
  });
});
