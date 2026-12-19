import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { listCardEmployees, getCardEmployee, issueCard, revokeCard, reactivateCard, reissueCard, setExpiry } from './idCardController.js';

// Employee ID cards, mounted at /api/id-cards. Employee details are read live from Odoo
// Employees; card state (active, revoked, expiry, version) is kept in MongoDB.
// Open to superadmins, older admin accounts and accounts with the "ID Cards" section ticked.
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/employees', listCardEmployees);
router.get('/employees/:id', getCardEmployee);
router.post('/employees/:id/issue', issueCard);
router.post('/employees/:id/revoke', revokeCard);
router.post('/employees/:id/reactivate', reactivateCard);
router.post('/employees/:id/reissue', reissueCard);
router.patch('/employees/:id/expiry', setExpiry);

export default router;
