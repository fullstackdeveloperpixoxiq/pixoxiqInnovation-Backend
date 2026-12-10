import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { getDashboard, listChecks, getCheck, listAlerts, getAlert, listPoints } from './qualityController.js';

// Quality check portal API, mounted at /api/quality. Read only, live from the Odoo Quality app.
// Superadmins, admins, and accounts with "QC Portal" ticked (the section check in middleware/auth.js
// lets those through authorize below).
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/dashboard', getDashboard);
router.get('/checks', listChecks);
router.get('/checks/:id', getCheck);
router.get('/alerts', listAlerts);
router.get('/alerts/:id', getAlert);
router.get('/points', listPoints);

export default router;
