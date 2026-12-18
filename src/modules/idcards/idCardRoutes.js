import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { listCardEmployees, getCardEmployee } from './idCardController.js';

// Employee ID cards, mounted at /api/id-cards. Read only, live from Odoo Employees.
// Open to superadmins, older admin accounts and accounts with the "ID Cards" section ticked.
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/employees', listCardEmployees);
router.get('/employees/:id', getCardEmployee);

export default router;
