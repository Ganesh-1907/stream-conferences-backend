import crypto from 'crypto';
import Razorpay from 'razorpay';

const KEY_ID = process.env.RAZORPAY_KEY_ID;
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;

export const razorpayEnabled = Boolean(KEY_ID && KEY_SECRET);

export const razorpay = razorpayEnabled
  ? new Razorpay({ key_id: KEY_ID, key_secret: KEY_SECRET })
  : null;

// "Mock" payments approve themselves without any real gateway. They exist only for local
// development and must be switched on explicitly (ENABLE_MOCK_PAYMENTS=true). A production
// server that is missing its gateway keys now refuses to take orders instead of giving
// registrations away for free.
export const mockPaymentsAllowed = process.env.ENABLE_MOCK_PAYMENTS === 'true';

// Random per process, so a mock signature can never be computed by anyone who does not hold it.
const MOCK_SECRET = crypto.randomBytes(32).toString('hex');

export class PaymentConfigError extends Error {
  constructor(message) {
    super(message);
    this.status = 503;
  }
}

export function createRazorpayOrder({ amount, currency = 'USD', receipt }) {
  if (!razorpay) {
    if (!mockPaymentsAllowed) {
      return Promise.reject(new PaymentConfigError('Online payment with Razorpay is not available right now.'));
    }
    const mockOrderId = `order_mock_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    return Promise.resolve({
      id: mockOrderId,
      amount,
      currency,
      receipt,
      mode: 'mock'
    });
  }
  return razorpay.orders.create({ amount, currency, receipt }).then((order) => ({
    ...order,
    mode: 'razorpay'
  }));
}

function safeEqualHex(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function verifyRazorpaySignature({ orderId, paymentId, signature }) {
  if (!razorpayEnabled || typeof orderId !== 'string' || typeof paymentId !== 'string' || typeof signature !== 'string') {
    return false;
  }
  if (!orderId || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac('sha256', KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  return safeEqualHex(expected, signature);
}

export function createMockSignature({ orderId, paymentId }) {
  return crypto
    .createHmac('sha256', MOCK_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}
