import { Router } from 'express';
import { listContacts, sendContact, updateContactStatus } from '../controllers/contactController.js';
import { requireAdmin, requireUser } from '../middleware/auth.js';
import { publicFormLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.get('/', requireAdmin, listContacts);
router.put('/:id/status', requireUser, updateContactStatus);
router.post('/send', publicFormLimiter, sendContact);

export default router;
