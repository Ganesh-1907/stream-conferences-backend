import { Router } from 'express';
import {
  listOrders,
  createOrder,
  verifyOrder,
  orderStatus
} from '../controllers/orderController.js';
import { requireAdmin } from '../middleware/auth.js';
import { paymentLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.get('/', requireAdmin, listOrders);
router.post('/create', paymentLimiter, createOrder);
router.post('/verify', paymentLimiter, verifyOrder);
router.get('/status/:id', paymentLimiter, orderStatus);

export default router;
