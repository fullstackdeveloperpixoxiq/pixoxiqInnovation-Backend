import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import {
  cancelWarranty,
  correctSaleDate,
  createRun,
  deleteRun,
  getRun,
  getUnit,
  listCustomers,
  listProducts,
  listRuns,
  listUnits,
  manageOnly,
  setDispatch,
  startWarranty,
} from './warrantyUnitController.js';

// Warranty portal API, mounted at /api/warranty-units. Open to superadmins, older admin accounts, and
// accounts with "Warranty Portal" (check an ID, start its warranty) or "Warranty IDs" ticked.
// Creating IDs and changing a started warranty need "Warranty IDs" (manageOnly).
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/', listUnits);
router.get('/u/:code', getUnit);
router.post('/u/:code/start', startWarranty);

router.patch('/u/:code/sale-date', manageOnly, correctSaleDate);
router.post('/u/:code/cancel', manageOnly, cancelWarranty);
router.get('/products', manageOnly, listProducts);
router.get('/customers', manageOnly, listCustomers);
router.get('/runs', manageOnly, listRuns);
router.post('/runs', manageOnly, createRun);
router.get('/runs/:id', manageOnly, getRun);
router.patch('/runs/:id/dispatch', manageOnly, setDispatch);
router.delete('/runs/:id', manageOnly, deleteRun);

export default router;
