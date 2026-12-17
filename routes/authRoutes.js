import { Router } from 'express';
import { login, forgotPassword, verifyOtp, resetPassword, registerMentor, changePassword, getMe, updateMe, toggleMentorStatus } from '../controllers/authController.js';
import { requireUser, requireAdmin } from '../middleware/auth.js';
import { loginLimiter, passwordResetLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.post('/login', loginLimiter, login);
router.post('/forgot-password', passwordResetLimiter, forgotPassword);
router.post('/verify-otp', passwordResetLimiter, verifyOtp);
router.post('/reset-password', passwordResetLimiter, resetPassword);
router.post('/register-mentor', requireUser, requireAdmin, registerMentor);
router.post('/change-password', requireUser, changePassword);
router.get('/me', requireUser, getMe);
router.put('/me', requireUser, updateMe);
router.put('/mentors/:username/toggle-status', requireUser, requireAdmin, toggleMentorStatus);

export default router;
