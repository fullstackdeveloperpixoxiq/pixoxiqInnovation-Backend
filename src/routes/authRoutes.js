import { Router } from 'express';
import {
  login,
  getMe,
  updateProfile,
  changePassword,
  listAdmins,
  createAdmin,
  updateAdmin,
  deleteAdmin,
  listSections,
  listRoles,
  createRole,
  updateRole,
} from '../controllers/authController.js';
import { protect, authorize } from '../middleware/auth.js';
import { loginLimiter } from '../middleware/rateLimit.js';

const router = Router();

router.post('/login', loginLimiter, login);

router.use(protect);
router.get('/me', getMe);
router.patch('/me', updateProfile);
router.patch('/me/password', changePassword);

router.get('/sections', listSections);
router.route('/roles').get(authorize('superadmin'), listRoles).post(authorize('superadmin'), createRole);
router.patch('/roles/:id', authorize('superadmin'), updateRole);
router.route('/admins').get(authorize('superadmin'), listAdmins).post(authorize('superadmin'), createAdmin);
router.route('/admins/:id').patch(authorize('superadmin'), updateAdmin).delete(authorize('superadmin'), deleteAdmin);

export default router;
