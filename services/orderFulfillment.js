import { Order } from '../models/Order.js';
import { Registration } from '../models/Registration.js';
import { Conference } from '../models/Conference.js';
import { sendMail } from './mail.js';
import { emailTemplate } from './emailTemplates.js';
import { generateRegistrationPDF } from './pdfGenerator.js';
import { esc } from './html.js';

const CURRENCY_SYMBOLS = { USD: '$', EUR: '€', GBP: '£', INR: '₹' };

/**
 * Marks an order as paid exactly once.
 *
 * The status change is a single atomic update that only matches an order that is not yet paid,
 * so when the customer's browser (POST /orders/verify) and the gateway's webhook both report the
 * same payment, only ONE of them wins and sends the receipt email. The other sees the order is
 * already paid and does nothing. A "failed" order may still become paid (a customer can retry a
 * declined card and succeed); a paid order can never be moved back.
 *
 * Returns { order, firstTime }.
 */
export async function markOrderPaid(orderId, { paymentId, signature } = {}) {
  const set = { status: 'paid', paidAt: new Date() };
  if (paymentId) set.paymentId = paymentId;
  if (signature) set.signature = signature;

  const updated = await Order.findOneAndUpdate(
    { orderId, status: { $in: ['pending', 'failed'] } },
    { $set: set },
    { returnDocument: 'after' }
  );
  if (updated) return { order: updated, firstTime: true };
  return { order: await Order.findOne({ orderId }), firstTime: false };
}

/** Marks a still-pending order as failed. Never touches an order that is already paid. */
export async function markOrderFailed(filter) {
  await Order.updateOne({ ...filter, status: 'pending' }, { $set: { status: 'failed' } });
}

/** Syncs the registration and sends the receipt. Call only when markOrderPaid said firstTime. */
export async function fulfillPaidOrder(order) {
  try {
    let registration = null;
    if (order.registrationId) {
      registration = await Registration.findByIdAndUpdate(
        order.registrationId,
        { paymentStatus: 'paid' },
        { returnDocument: 'after' }
      ).lean();
    }

    if (!order.email) return;

    const fullEvent = order.eventId ? await Conference.findById(order.eventId).lean().catch(() => null) : null;
    const curSym = CURRENCY_SYMBOLS[order.currency?.toUpperCase()] || '$';
    const displayTotal = `${curSym}${(order.amount / 100).toFixed(2)} ${order.currency || 'USD'}`;

    let pdfBuffer = null;
    try {
      pdfBuffer = await generateRegistrationPDF({ registration, order, event: fullEvent });
    } catch (pdfErr) {
      console.error('[PDF] Generation failed, sending email without attachment:', pdfErr);
    }

    const attachments = pdfBuffer
      ? [{ filename: `Registration-Confirmation-${(order.name || 'receipt').replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`, content: pdfBuffer }]
      : [];

    const name = esc(order.name);
    const eventTitle = esc(order.eventTitle || 'the event');

    await sendMail({
      to: order.email,
      subject: `Payment confirmed — ${String(order.eventTitle || 'Stream Conferences').replace(/[\r\n]+/g, ' ')}`,
      html: emailTemplate({
        heading: 'Payment confirmed',
        event: fullEvent,
        preheader: `Your payment of ${esc(displayTotal)} for ${eventTitle} has been received.`,
        body: `
          <p>Hi ${name},</p>
          <p>Your payment of <strong>${esc(displayTotal)}</strong> has been received for <strong>${eventTitle}</strong>.</p>
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:14px 18px; margin:18px 0; font-size:14px;">
            <div><strong style="color:#0e7490;">Category:</strong> ${esc(order.category) || '—'}</div>
            ${order.accommodation ? `<div><strong style="color:#0e7490;">Add-ons:</strong> ${esc(order.accommodation)}</div>` : ''}
            <div><strong style="color:#0e7490;">Payment ID:</strong> ${esc(order.paymentId)}</div>
            <div><strong style="color:#0e7490;">Order ID:</strong> ${esc(order.orderId)}</div>
          </div>
          <p>You are now fully registered. Please find your registration confirmation attached as a PDF.</p>
          <p style="color:#64748b; font-size:13px;">This email serves as your payment receipt. Please keep it for your records.</p>
        `,
        footerText: `Thank you for registering. We look forward to seeing you at the event.`
      }),
      text: `Hi ${order.name},\n\nYour payment of ${displayTotal} has been received for ${order.eventTitle || 'the event'}.\n\nCategory: ${order.category}\nPayment ID: ${order.paymentId}\nOrder ID: ${order.orderId}\n\nYou are now fully registered. Your registration confirmation PDF is attached.\n`,
      attachments
    });
  } catch (err) {
    // The payment is already recorded; a failed receipt must never undo or hide it.
    console.error('[Order] Fulfilment after payment failed:', err);
  }
}
