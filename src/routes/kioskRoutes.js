import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireFaceService } from '../services/faceService.js';
import { requireDevice, requireKioskSession, getDevice, identify, faceChallenge, faceIdentify, faceTemplates, faceVerify, logout, takeAnnouncement, reportAnnouncement, getTasks, submitEntry, myHistory } from '../controllers/kioskController.js';

// Shop floor kiosk (registered tablets). Rate limits are per tablet token (several kiosks may
// share one factory IP), with a per-IP ceiling too.
const perDevice = (req) => `d:${(req.get('X-Kiosk-Device') || '').slice(-24)}`;
const ipLimiter = rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false, message: { success: false, message: 'Too many requests, please wait a moment' } });
const identifyLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: Number(process.env.KIOSK_IDENTIFY_PER_5_MIN) || 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: perDevice,
  message: { success: false, message: 'Too many sign-in attempts on this tablet. Please wait a few minutes.' },
});
// Failed faces only: a whole shift can sign in one after another
const faceLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: Number(process.env.KIOSK_FACE_FAILS_PER_5_MIN) || 15,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: perDevice,
  message: { success: false, message: 'Too many face sign-in attempts. Please use your employee ID and PIN.' },
});
const submitLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.KIOSK_SUBMIT_PER_MIN) || 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: perDevice,
  message: { success: false, message: 'Too many submissions, please wait a moment' },
});

// Recognition service on the factory network, not a tablet
export const faceServiceRoutes = Router();
faceServiceRoutes.get('/templates', ipLimiter, requireFaceService, faceTemplates);

const router = Router();
router.use(ipLimiter, requireDevice);
router.get('/device', getDevice);
router.post('/identify', identifyLimiter, identify);
router.post('/face/challenge', faceChallenge);
router.post('/face/identify', faceLimiter, faceIdentify);
router.post('/face/verify', faceLimiter, faceVerify);
router.post('/announcements/next', takeAnnouncement);
router.post('/announcements/:id/result', reportAnnouncement);
router.use(requireKioskSession);
router.post('/logout', logout);
router.get('/tasks', getTasks);
router.get('/history', myHistory);
router.post('/entries', submitLimiter, submitEntry);

export default router;
