import crypto from 'crypto';
import { Order } from '../models/Order.js';
import { Registration } from '../models/Registration.js';
import { Conference } from '../models/Conference.js';
import { resolveEventByRef } from '../services/eventResolver.js';
import {
  createRazorpayOrder,
  verifyRazorpaySignature,
  createMockSignature,
  mockPaymentsAllowed,
  PaymentConfigError
} from '../services/razorpay.js';
import {
  createStripePaymentIntent,
  verifyStripePayment,
  stripePublishableKey
} from '../services/stripe.js';
import { markOrderPaid, markOrderFailed, fulfillPaidOrder } from '../services/orderFulfillment.js';
import { priceRegistration, PricingError } from '../services/pricing.js';
import { isEmail } from '../services/html.js';
import { getUserContext } from '../middleware/auth.js';

// Flat price list (smallest currency unit) used ONLY for events that have no fee table of their
// own. For every event that does have one, the price comes from that fee table (see pricing.js).
const CATEGORY_PRICING = {
  'Student': 24500,
  'Academic': 39500,
  'Industry Participant': 52000,
  'Industry Delegate': 52000,
  'Virtual Attendee': 14500
};
const LEGACY_DEFAULT_PRICE = 24500;
const LEGACY_CURRENCIES = ['USD', 'EUR', 'GBP', 'INR'];

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

/** Trimmed, length-limited string; anything that is not text becomes ''. */
function clean(value, max = 300) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

const sameEmail = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/** What a visitor may learn about an order: no email, phone, address or signature. */
function publicOrder(order) {
  return {
    orderId: order.orderId,
    status: order.status,
    amount: order.amount,
    currency: order.currency,
    category: order.category,
    eventTitle: order.eventTitle,
    eventSlug: order.eventSlug,
    paymentId: order.status === 'paid' ? order.paymentId : undefined,
    createdAt: order.createdAt
  };
}

export async function listOrders(req, res) {
  const { eventId, eventType, cohortId } = req.query;
  try {
    const query = {};
    if (eventId) query.eventId = eventId;
    if (eventType) query.eventType = eventType;
    if (cohortId) query.cohortId = cohortId;
    const list = await Order.find(query).sort({ createdAt: -1 });
    res.json(list);
  } catch (error) {
    console.error('Fetch orders error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function createOrder(req, res) {
  const body = req.body || {};
  try {
    const finalFullName = clean(body.fullName || body.name, 200);
    const email = clean(body.email, 254);
    // Not truncated: the category is matched against the event's fee labels, so cutting a long
    // label short would make a valid checkout fail. A generous cap only guards against abuse.
    const category = typeof body.category === 'string' ? body.category.trim() : '';
    if (category.length > 1000) {
      return res.status(400).json({ error: 'Invalid registration category' });
    }
    if (!finalFullName || !email || !category) {
      return res.status(400).json({ error: 'Missing required order fields (name, email, category)' });
    }
    if (!isEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }

    // --- The registration this payment is for must exist and belong to the same email --------
    let registration = null;
    const registrationRef = body.registrationId;
    if (registrationRef !== undefined && registrationRef !== null && registrationRef !== '') {
      if (!OBJECT_ID.test(String(registrationRef))) {
        return res.status(400).json({ error: 'Invalid registration reference' });
      }
      registration = await Registration.findById(String(registrationRef)).lean();
      if (!registration) {
        return res.status(400).json({ error: 'Registration not found' });
      }
      if (!sameEmail(registration.email, email)) {
        return res.status(403).json({ error: 'This registration belongs to a different email address' });
      }
    }

    // --- Which event? The registration decides; the client's event must agree with it --------
    const clientEventRef = clean(body.eventId, 100) || clean(body.eventSlug, 150);
    let resolvedEvent = null;
    if (registration?.eventId) {
      resolvedEvent = await resolveEventByRef(registration.eventId);
      if (!resolvedEvent) {
        return res.status(400).json({ error: 'The event for this registration no longer exists' });
      }
      if (clientEventRef) {
        const clientEvent = await resolveEventByRef(clientEventRef);
        if (!clientEvent || clientEvent.eventId !== resolvedEvent.eventId) {
          return res.status(400).json({ error: 'This order does not match the registration' });
        }
      }
    } else if (clientEventRef) {
      resolvedEvent = await resolveEventByRef(clientEventRef);
      if (!resolvedEvent) {
        return res.status(400).json({ error: 'Event not found' });
      }
    }
    const eventDoc = resolvedEvent ? await Conference.findById(resolvedEvent.eventId).lean() : null;

    // --- The server decides the price ---------------------------------------------------------
    const hasClientAmount = body.amount !== undefined && body.amount !== null && body.amount !== '' && Number.isFinite(Number(body.amount));
    const clientSubunits = hasClientAmount ? Math.round(Number(body.amount) * 100) : null;

    const priced = eventDoc
      ? priceRegistration({
          event: eventDoc,
          category,
          currency: clean(body.currency, 10) || 'USD',
          addons: Array.isArray(body.addons) ? body.addons.slice(0, 20) : []
        })
      : null;

    let amountInSubunit;
    let orderCurrency;
    let registrationFeeSubunits;
    let accommodationFeeSubunits;
    let finalAddons;
    let finalAddon;

    if (priced) {
      const candidate = clientSubunits !== null
        ? priced.candidates.find((c) => c.total === clientSubunits)
        : (priced.candidates.length === 1 ? priced.candidates[0] : null);
      if (!candidate) {
        return res.status(409).json({
          error: 'The price for this registration has changed or does not match. Please refresh the page and try again.'
        });
      }
      if (candidate.total <= 0) {
        return res.status(400).json({ error: 'This registration does not require an online payment.' });
      }
      amountInSubunit = candidate.total;
      orderCurrency = priced.currency;
      registrationFeeSubunits = candidate.registrationFee;
      accommodationFeeSubunits = priced.addonTotal;
      finalAddons = priced.addons;
      finalAddon = priced.addons.map((a) => `${a.title}: ${a.levelTitle}`).join(', ');
    } else {
      // Event without a fee table: fixed server-side list, the client's amount is ignored.
      amountInSubunit = Object.hasOwn(CATEGORY_PRICING, category) ? CATEGORY_PRICING[category] : LEGACY_DEFAULT_PRICE;
      const requestedCurrency = clean(body.currency, 10).toUpperCase();
      orderCurrency = LEGACY_CURRENCIES.includes(requestedCurrency) ? requestedCurrency : 'USD';
      registrationFeeSubunits = Number(body.registrationFee) ? Math.round(Number(body.registrationFee) * 100) : 0;
      finalAddons = Array.isArray(body.addons)
        ? body.addons.slice(0, 20).map((a) => ({
            title: clean(a?.title || a?.name, 100),
            level: clean(a?.level || a?.levelTitle, 100),
            fee: Number(a?.fee ?? a?.price) || 0
          }))
        : [];
      const addonSum = finalAddons.length > 0
        ? finalAddons.reduce((sum, a) => sum + a.fee, 0)
        : (Number(body.accommodationFee !== undefined ? body.accommodationFee : body.addonFee) || 0);
      accommodationFeeSubunits = addonSum ? Math.round(addonSum * 100) : 0;
      finalAddon = finalAddons.length > 0
        ? finalAddons.map((a) => `${a.title || 'Add-on'}: ${a.level || a.title}`).join(', ')
        : clean(body.accommodation || body.addon, 300);
    }

    const gateway =
      String(body.gateway || body.paymentGateway || 'razorpay').toLowerCase() === 'stripe'
        ? 'stripe'
        : 'razorpay';

    const title = clean(body.title, 30);
    const displayName = title ? `${title} ${finalFullName}`.trim() : finalFullName;
    const eventTitle = resolvedEvent?.eventTitle || clean(body.eventTitle, 300);
    const country = clean(body.country, 100);
    const address = clean(body.address, 500);
    const receipt = `reg_${Date.now()}`;

    let created;
    let orderId;
    if (gateway === 'stripe') {
      orderId = `order_stripe_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
      created = await createStripePaymentIntent({
        amount: amountInSubunit,
        currency: orderCurrency,
        orderId,
        description: `${eventTitle || 'Event registration'} — ${category}${finalAddon ? ` (${finalAddon})` : ''}`,
        receiptEmail: email,
        customerName: displayName,
        customerAddress: address || undefined,
        customerCountry: country || undefined,
        metadata: {
          registrationId: registration ? String(registration._id) : '',
          eventId: resolvedEvent?.eventId || '',
          eventType: resolvedEvent?.eventType || 'conference'
        }
      });
    } else {
      created = await createRazorpayOrder({
        amount: amountInSubunit,
        currency: orderCurrency,
        receipt
      });
      orderId = created.id;
    }

    const order = await Order.create({
      orderId,
      title,
      fullName: finalFullName,
      name: displayName,
      email,
      phone: clean(body.phone, 40),
      address,
      country: country || null,
      category,
      accommodation: finalAddon,
      accommodationFee: accommodationFeeSubunits,
      addons: finalAddons,
      registrationFee: registrationFeeSubunits,
      amount: amountInSubunit,
      currency: (created.currency || orderCurrency).toUpperCase(),
      originalCurrency: orderCurrency,
      originalAmount: amountInSubunit,
      registrationId: registration ? String(registration._id) : null,
      eventId: resolvedEvent?.eventId || null,
      eventType: resolvedEvent?.eventType || 'conference',
      eventTitle: eventTitle || null,
      eventSlug: resolvedEvent?.eventSlug || clean(body.eventSlug, 150) || null,
      cohortId: clean(body.cohortId, 50) || null,
      status: 'pending',
      mode: created.mode,
      ...(created.mode === 'stripe' ? { paymentId: created.id } : {})
    });

    let mockSignature = null;
    if (created.mode === 'mock') {
      const mockPaymentId = `pay_mock_${Date.now()}`;
      mockSignature = createMockSignature({ orderId: order.orderId, paymentId: mockPaymentId });
      order.paymentId = mockPaymentId;
      order.signature = mockSignature;
      await order.save();
    }

    res.status(201).json({
      order: {
        id: order.orderId,
        amount: order.amount,
        currency: order.currency,
        receipt,
        mode: created.mode,
        gateway,
        key: created.mode === 'stripe'
          ? (stripePublishableKey || null)
          : (process.env.RAZORPAY_KEY_ID || null),
        clientSecret: created.clientSecret || null
      },
      mock: created.mode === 'mock' ? { paymentId: order.paymentId, signature: mockSignature } : null,
      orderRecordId: order._id
    });
  } catch (error) {
    if (error instanceof PricingError || error instanceof PaymentConfigError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('Create order error:', error);
    res.status(500).json({ error: 'Failed to create payment order' });
  }
}

/** Map a Stripe verification reason to a client-facing message. */
function stripeVerifyError(reason) {
  if (reason === 'amount_mismatch') return 'Payment amount verification failed';
  if (reason === 'order_mismatch') return 'Payment does not match this order';
  if (reason === 'payment_intent_not_found') return 'Payment session not found';
  if (reason === 'missing_payment_intent') return 'Missing payment reference';
  if (reason === 'stripe_not_configured') return 'Stripe is not configured on the server';
  if (typeof reason === 'string' && reason.startsWith('status_')) {
    return `Payment not completed (${reason.slice('status_'.length)})`;
  }
  return 'Payment verification failed';
}

export async function verifyOrder(req, res) {
  const { orderId, paymentId, signature } = req.body || {};
  try {
    if (typeof orderId !== 'string' || !orderId) {
      return res.status(400).json({ error: 'Missing order reference (orderId)' });
    }

    const order = await Order.findOne({ orderId });
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Already settled (by an earlier call or by the gateway webhook): report success, change
    // nothing, send nothing. A paid order can never be flipped back by a later request.
    if (order.status === 'paid') {
      return res.json({ success: true, order: publicOrder(order), alreadyPaid: true });
    }

    let valid = false;
    let finalPaymentId = typeof paymentId === 'string' && paymentId ? paymentId : (order.paymentId || null);
    let finalSignature = typeof signature === 'string' && signature ? signature : null;
    let failMessage = 'Payment signature verification failed';

    if (order.mode === 'stripe') {
      const result = await verifyStripePayment({
        orderId: order.orderId,
        paymentIntentId: order.paymentId || (typeof paymentId === 'string' ? paymentId : null),
        expectedAmount: order.amount,
        expectedCurrency: order.currency
      });
      valid = result.valid;
      if (result.paymentId) finalPaymentId = result.paymentId;
      finalSignature = null;
      if (!valid) failMessage = stripeVerifyError(result.reason);
    } else if (order.mode === 'mock') {
      if (!mockPaymentsAllowed) {
        failMessage = 'Test payments are disabled';
      } else if (typeof paymentId !== 'string' || typeof signature !== 'string' || !paymentId || !signature) {
        failMessage = 'Missing payment verification fields';
      } else {
        const matchesStored = !order.paymentId || order.paymentId === paymentId;
        const expected = Buffer.from(createMockSignature({ orderId, paymentId }));
        const given = Buffer.from(signature);
        valid = expected.length === given.length && crypto.timingSafeEqual(expected, given) && matchesStored;
      }
    } else {
      if (typeof paymentId !== 'string' || typeof signature !== 'string' || !paymentId || !signature) {
        failMessage = 'Missing payment verification fields';
      } else {
        valid = verifyRazorpaySignature({ orderId, paymentId, signature });
      }
    }

    if (!valid) {
      // A bad attempt only ever affects an order that is still pending.
      await markOrderFailed({ orderId });
      return res.status(400).json({ error: failMessage });
    }

    const { order: settled, firstTime } = await markOrderPaid(orderId, {
      paymentId: finalPaymentId,
      signature: finalSignature
    });
    // Only the call that actually flipped the order to paid sends the receipt.
    if (firstTime) await fulfillPaidOrder(settled);

    res.json({ success: true, order: publicOrder(settled) });
  } catch (error) {
    console.error('Verify order error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export async function orderStatus(req, res) {
  const { id } = req.params;
  try {
    const order = await Order.findOne({ orderId: String(id) });
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    // Team members see the full record; anyone else only a minimal status view.
    const { role } = getUserContext(req);
    if (role === 'admin' || role === 'mentor') {
      const full = order.toObject();
      delete full.signature;
      return res.json(full);
    }
    res.json(publicOrder(order));
  } catch (error) {
    console.error('Order status error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}
