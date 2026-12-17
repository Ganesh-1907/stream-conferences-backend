import { Router } from 'express';
import {
  listBrochureRequests,
  createBrochureRequest,
  getMainBrochure,
  saveMainBrochure,
  deleteMainBrochure
} from '../controllers/brochureController.js';
import { requireUser } from '../middleware/auth.js';
import { publicFormLimiter } from '../middleware/rateLimit.js';

const router = Router();

// The list contains visitors' names, emails and phone numbers: team members only.
router.get('/', requireUser, listBrochureRequests);
router.post('/', publicFormLimiter, createBrochureRequest);

router.get('/main', getMainBrochure);
router.post('/main', requireUser, saveMainBrochure);
router.delete('/main', requireUser, deleteMainBrochure);

export default router;
