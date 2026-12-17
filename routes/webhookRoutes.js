import { Router } from 'express';
import { stripeWebhook, razorpayWebhook } from '../controllers/webhookController.js';

const router = Router();

// Mounted in server.js with express.raw() so the signature can be checked against the raw bytes.
// Authentication is the gateway's signature, not a user token.
router.post('/stripe', stripeWebhook);
router.post('/razorpay', razorpayWebhook);

export default router;
