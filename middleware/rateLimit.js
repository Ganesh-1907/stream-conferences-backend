import { rateLimit } from 'express-rate-limit';

// Per-IP limits. They are deliberately generous for public forms: many attendees from one
// university or office can share a single IP address.
function make({ windowMs, limit, message, skipSuccessfulRequests = false }) {
  return rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req, res) => res.status(429).json({ error: message })
  });
}

// Counts only FAILED sign-ins, so normal use never hits it.
export const loginLimiter = make({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true,
  message: 'Too many failed sign-in attempts. Please wait 15 minutes and try again.'
});

// Password-reset endpoints (request code, verify code, set password) share one budget.
export const passwordResetLimiter = make({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  message: 'Too many password reset attempts. Please wait 15 minutes and try again.'
});

// Public forms that send email or write records (registration, contact, brochure, abstract).
export const publicFormLimiter = make({
  windowMs: 10 * 60 * 1000,
  limit: 60,
  message: 'Too many requests. Please wait a few minutes and try again.'
});

// Creating / verifying payments.
export const paymentLimiter = make({
  windowMs: 10 * 60 * 1000,
  limit: 120,
  message: 'Too many payment requests. Please wait a few minutes and try again.'
});

// Visitor chat messages.
export const chatLimiter = make({
  windowMs: 60 * 1000,
  limit: 60,
  message: 'You are sending messages too quickly. Please slow down.'
});
