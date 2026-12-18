import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { listDispatches, lookupSerial, getSettings, updateSettings, listProducts } from './warrantyController.js';

// Warranty / serial number tracking, mounted at /api/warranty. Dispatch data is read live from
// Odoo Inventory; only the warranty periods are stored here. Open to superadmins, older admin
// accounts and accounts with the "Warranty" section ticked.
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/dispatches', listDispatches);
router.get('/lookup', lookupSerial);
router.get('/products', listProducts);
router.get('/settings', getSettings);
router.put('/settings', updateSettings);

export default router;
