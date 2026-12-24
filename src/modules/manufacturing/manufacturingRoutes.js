import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { getDashboard, listOrders, getOrder, listWorkorders, listWorkcenters } from './manufacturingController.js';

// Production portal API, mounted at /api/manufacturing. Read only, live from Odoo Manufacturing.
// (The shop-floor kiosk API is /api/production; this one only reads Odoo.)
// Open to superadmins, older admin and production accounts, and accounts with "Production Portal"
// ticked (the section check in middleware/auth.js lets those through authorize below).
const router = Router();

router.use(protect, authorize('superadmin', 'admin', 'production'));

router.get('/dashboard', getDashboard);
router.get('/orders', listOrders);
router.get('/orders/:id', getOrder);
router.get('/workorders', listWorkorders);
router.get('/workcenters', listWorkcenters);

export default router;
