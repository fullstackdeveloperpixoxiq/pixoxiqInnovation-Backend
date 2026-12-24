import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { getCapabilities, getDashboard, listEmployees, getEmployee, listDepartments } from './hrController.js';

// HR portal API, mounted at /api/hr. Phase 1: read only, superadmin and HR accounts.
// (Department manager and employee self-service roles come in a later phase.)
const router = Router();

router.use(protect, authorize('superadmin', 'hr'));

router.get('/capabilities', getCapabilities);
router.get('/dashboard', getDashboard);
router.get('/employees', listEmployees);
router.get('/employees/:id', getEmployee);
router.get('/departments', listDepartments);

export default router;
