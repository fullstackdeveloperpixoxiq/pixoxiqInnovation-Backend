import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { getDashboard, listMoves, getMove, listPayments } from './accountingController.js';

// Accounts portal API, mounted at /api/accounting. Read only, live from Odoo Invoicing / Accounting.
// Same access as the other portals: superadmins, admins, and accounts with "Accounts Portal" ticked
// (the section check in middleware/auth.js lets those through authorize below).
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/dashboard', getDashboard);
router.get('/moves', listMoves);
router.get('/moves/:id', getMove);
router.get('/payments', listPayments);

export default router;
