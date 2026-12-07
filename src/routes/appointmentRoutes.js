import { Router } from 'express';
import { authorize } from '../middleware/auth.js';
import {
  approve,
  cancel,
  getAppointment,
  getRescheduleOptions,
  listAppointments,
  listEnquiries,
  reject,
  requireManager,
  reschedule,
  syncAppointment,
} from '../controllers/appointmentController.js';
import { reviewMessage } from '../controllers/messageController.js';

// Consultation bookings in the admin panel (mounted at /api/appointments behind `protect`).
// Viewing: HR, admins and superadmins. Approve / reject / reschedule / cancel: HR
// (APPOINTMENT_MANAGER_ROLES), checked here on the server.
const router = Router();

router.use(authorize('hr', 'admin', 'superadmin'));
router.get('/', listAppointments);
// Website enquiries: HR sees them and approves / rejects them for a consultation
router.get('/enquiries', listEnquiries);
router.patch('/enquiries/:id/review', requireManager, reviewMessage);
router.get('/:id', getAppointment);
router.post('/:id/sync', syncAppointment);
router.get('/:id/availability', requireManager, getRescheduleOptions);
router.post('/:id/approve', requireManager, approve);
router.post('/:id/reject', requireManager, reject);
router.post('/:id/cancel', requireManager, cancel);
router.post('/:id/reschedule', requireManager, reschedule);

export default router;
