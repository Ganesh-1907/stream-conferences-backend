import { Router } from 'express';
import { getChatMessages, createChatMessage } from '../controllers/chatMessageController.js';
import { chatLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.get('/', getChatMessages);
router.post('/', chatLimiter, createChatMessage);

export default router;
