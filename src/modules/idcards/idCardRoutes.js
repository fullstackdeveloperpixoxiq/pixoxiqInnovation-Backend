import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { listCardEmployees, getCardEmployee, setCardStatus } from './idCardController.js';

// Employee ID cards, mounted at /api/id-cards. Employee details are read live from Odoo
// Employees; the card's active/inactive switch is kept in MongoDB.
// Open to superadmins, older admin accounts and accounts with the "ID Cards" section ticked.
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/employees', listCardEmployees);
router.get('/employees/:id', getCardEmployee);
router.patch('/employees/:id/status', setCardStatus);

export default router;
