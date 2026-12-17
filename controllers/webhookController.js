import crypto from 'crypto';
import Stripe from 'stripe';
import { Order } from '../models/Order.js';
import { markOrderPaid, markOrderFailed, fulfillPaidOrder } from '../services/orderFulfillment.js';

// Payment gateway webhooks. The gateway calls these server-to-server when a payment succeeds or
// fails, so an order is settled even if the customer closes the browser tab, loses the 3-D Secure
// redirect or their connection drops before the page could call /orders/verify.
//
// These handlers receive the RAW request body (see server.js: express.raw is mounted before
// express.json) because the signature is calculated over the exact bytes the gateway sent.

const sameCurrency = (a, b) => String(a || '').toUpperCase() === String(b || '').toUpperCase();

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Settles an order after the response has been sent, so a slow email/PDF never delays the gateway. */
function settleInBackground(order) {
  setImmediate(() => {
    fulfillPaidOrder(order).catch((err) => console.error('[Webhook] fulfilment error:', err));
  });
}

// ---------------------------------------------------------------- Stripe
export async function stripeWebhook(req, res) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ error: 'Stripe webhook is not configured' });
  }

  let event;
  try {
    event = Stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
  } catch {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  let toFulfil = null;
  try {
    if (event.type === 'payment_intent.succeeded') {
      const intent = event.data.object;
      const order = await Order.findOne({
        mode: 'stripe',
        $or: [{ paymentId: intent.id }, ...(intent.metadata?.orderId ? [{ orderId: intent.metadata.orderId }] : [])]
      });
      if (!order) {
        console.warn(`[Webhook] Stripe payment ${intent.id} does not match any order; ignored`);
      } else if (intent.amount !== order.amount || !sameCurrency(intent.currency, order.currency)) {
        console.error(`[Webhook] Stripe amount/currency mismatch for order ${order.orderId}; NOT marked paid`);
      } else if (intent.metadata?.orderId && intent.metadata.orderId !== order.orderId) {
        console.error(`[Webhook] Stripe metadata mismatch for order ${order.orderId}; NOT marked paid`);
      } else {
        const { order: settled, firstTime } = await markOrderPaid(order.orderId, { paymentId: intent.id });
        if (firstTime) toFulfil = settled;
      }
    } else if (event.type === 'payment_intent.payment_failed') {
      const intent = event.data.object;
      await markOrderFailed({ mode: 'stripe', paymentId: intent.id });
    }
  } catch (err) {
    console.error('[Webhook] Stripe processing error:', err);
    // A 5xx makes Stripe retry the delivery later.
    return res.status(500).json({ error: 'Webhook processing failed' });
  }

  res.json({ received: true });
  if (toFulfil) settleInBackground(toFulfil);
}

// -------------------------------------------------------------- Razorpay
export async function razorpayWebhook(req, res) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ error: 'Razorpay webhook is not configured' });
  }

  const signature = req.headers['x-razorpay-signature'];
  if (!Buffer.isBuffer(req.body) || !signature) {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }
  const expected = crypto.createHmac('sha256', secret).update(req.body).digest('hex');
  if (!safeEqualHex(expected, signature)) {
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid payload' });
  }

  let toFulfil = null;
  try {
    const payment = payload?.payload?.payment?.entity;
    if (payload.event === 'payment.captured' || payload.event === 'order.paid') {
      const orderId = payment?.order_id || payload?.payload?.order?.entity?.id;
      const order = orderId ? await Order.findOne({ orderId, mode: 'razorpay' }) : null;
      if (!order) {
        console.warn(`[Webhook] Razorpay order ${orderId} does not match any order; ignored`);
      } else if (!payment || payment.amount !== order.amount || !sameCurrency(payment.currency, order.currency)) {
        console.error(`[Webhook] Razorpay amount/currency mismatch for order ${order.orderId}; NOT marked paid`);
      } else {
        const { order: settled, firstTime } = await markOrderPaid(order.orderId, { paymentId: payment.id });
        if (firstTime) toFulfil = settled;
      }
    } else if (payload.event === 'payment.failed') {
      if (payment?.order_id) await markOrderFailed({ orderId: payment.order_id, mode: 'razorpay' });
    }
  } catch (err) {
    console.error('[Webhook] Razorpay processing error:', err);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }

  res.json({ received: true });
  if (toFulfil) settleInBackground(toFulfil);
}
