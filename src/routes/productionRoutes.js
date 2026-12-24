import { Router } from 'express';
import { authorize } from '../middleware/auth.js';
import * as c from '../controllers/productionController.js';

// Production manager API (behind `protect`): superadmins, admins and production managers
const router = Router();
router.use(authorize('superadmin', 'admin', 'production'));

router.get('/overview', c.overview);
router.get('/entries', c.listEntries);
router.post('/entries', c.createManagerEntry);
router.get('/entries/:id', c.getEntry);
router.post('/entries/:id/retry', c.retryEntry);
router.post('/entries/:id/void', c.voidEntry);
router.get('/employees', c.listEmployees);
router.post('/employees/sync', c.syncEmployees);
router.patch('/employees/:id', c.updateEmployee);
router.get('/devices', c.listDevices);
router.post('/devices', c.createDevice);
router.get('/devices/:id/token', c.getDeviceToken);
router.patch('/devices/:id', c.updateDevice);
router.delete('/devices/:id', c.deleteDevice);
router.get('/settings', c.getSettings);
router.put('/settings', c.updateSettings);
router.get('/audit', c.listAudit);
router.get('/monitor', c.getMonitor);
router.get('/monitor/count', c.getAlertCount);
router.get('/monitor/history', c.getAlertHistory);
router.get('/monitor/managers', c.listManagers);
router.post('/monitor/run', c.checkNow);

export default router;
