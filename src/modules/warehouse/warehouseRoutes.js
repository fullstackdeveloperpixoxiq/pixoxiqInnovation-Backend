import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { getDashboard, listStock, getProductStock, listTransfers, getTransfer, listLocations } from './warehouseController.js';

// Warehouse portal API, mounted at /api/warehouse. Read only, live from Odoo Inventory.
// Open to superadmins, older admin accounts, and accounts with "Warehouse Portal" ticked
// (the section check in middleware/auth.js lets those through authorize below).
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/dashboard', getDashboard);
router.get('/stock', listStock);
router.get('/stock/:id', getProductStock);
router.get('/transfers', listTransfers);
router.get('/transfers/:id', getTransfer);
router.get('/locations', listLocations);

export default router;
