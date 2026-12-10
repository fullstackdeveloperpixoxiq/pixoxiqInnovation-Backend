import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { getDashboard, listProjects, getProject, listTasks, getTask } from './developmentController.js';

// Developer portal API, mounted at /api/development. Read only, live from Odoo Project and Timesheets.
// Open to superadmins, older admin accounts, and accounts with "Developer Portal" ticked
// (the section check in middleware/auth.js lets those through authorize below).
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/dashboard', getDashboard);
router.get('/projects', listProjects);
router.get('/projects/:id', getProject);
router.get('/tasks', listTasks);
router.get('/tasks/:id', getTask);

export default router;
