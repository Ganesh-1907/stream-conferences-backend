import { Router } from 'express';
import {
  getOrCreateSession,
  getVisitorHistory,
  sendVisitorMessage,
  listSessions,
  getMessages,
  sendAdminMessage,
  markRead,
  setSessionStatus
} from '../controllers/chatController.js';
import { requireUser } from '../middleware/auth.js';
import { chatLimiter } from '../middleware/rateLimit.js';

const router = Router();

// Public: the visitor widget creates/fetches its session and sends messages
router.post('/session', chatLimiter, getOrCreateSession);
router.get('/visitor/:visitorId/history', getVisitorHistory);
router.post('/visitor/message', chatLimiter, sendVisitorMessage);

// Team members (admin/mentor) access these
router.get('/sessions', requireUser, listSessions);
router.get('/sessions/:sessionId/messages', requireUser, getMessages);
router.post('/sessions/:sessionId/messages', requireUser, sendAdminMessage);
router.post('/sessions/:sessionId/read', requireUser, markRead);
router.post('/sessions/:sessionId/status', requireUser, setSessionStatus);

export default router;
