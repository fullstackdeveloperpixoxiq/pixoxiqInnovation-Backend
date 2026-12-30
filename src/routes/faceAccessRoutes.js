import { Router } from 'express';
import { authorize } from '../middleware/auth.js';
import * as c from '../controllers/faceAccessController.js';

// Face login administration (behind `protect`): biometric data, so superadmins, older HR accounts and
// accounts with "Kiosk Face Login" ticked only (the section check in middleware/auth.js)
const router = Router();
router.use(authorize('superadmin', 'hr'));

router.get('/', c.listFaceAccess);
router.get('/events', c.listEvents);
router.post('/refresh', c.refreshAll);
router.post('/:id/enroll', c.enroll);
router.post('/:id/record', c.record);
router.post('/:id/refresh', c.refreshOne);
router.patch('/:id', c.setEnabled);
router.delete('/:id', c.withdrawConsent);

export default router;
