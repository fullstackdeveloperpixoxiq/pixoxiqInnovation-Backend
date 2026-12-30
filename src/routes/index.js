import { Router } from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { createUploader, ALLOWED } from '../middleware/upload.js';
import vacancyController from '../controllers/vacancyController.js';
import certificateController from '../controllers/certificateController.js';
import certificateImageController from '../controllers/certificateImageController.js';
import employeeController from '../controllers/employeeController.js';
import serviceController from '../controllers/serviceController.js';
import productController from '../controllers/productController.js';
import { getStats } from '../controllers/dashboardController.js';
import { listNotifications, markNotificationsSeen } from '../controllers/notificationController.js';
import { getOdooConfig, getOdooStatus, listOdooJobs, syncOdooNow, testOdooConfig, updateOdooConfig } from '../controllers/odooController.js';
import { aiAdminLimiter } from '../middleware/rateLimit.js';
import resourceRouter from './resourceRouter.js';
import authRoutes from './authRoutes.js';
import salesEnquiryRoutes from './salesEnquiryRoutes.js';
import publicRoutes from './publicRoutes.js';
import messageRoutes from './messageRoutes.js';
import applicationRoutes from './applicationRoutes.js';
import visitingCardRoutes from './visitingCardRoutes.js';
import chatRoutes from './chatRoutes.js';
import aiRoutes from './aiRoutes.js';
import { accountRoutes, adminUserRoutes } from './userRoutes.js';
import announcementRoutes from './announcementRoutes.js';
import newsletterRoutes from './newsletterRoutes.js';
import cookieConsentRoutes from './cookieConsentRoutes.js';
import aboutRoutes from './aboutRoutes.js';
import processRoutes from './processRoutes.js';
import testimonialRoutes from './testimonialRoutes.js';
import kioskRoutes, { faceServiceRoutes } from './kioskRoutes.js';
import productionRoutes from './productionRoutes.js';
import faceAccessRoutes from './faceAccessRoutes.js';
import appointmentRoutes from './appointmentRoutes.js';
import hrRoutes from '../modules/hr/hrRoutes.js';
import warehouseRoutes from '../modules/warehouse/warehouseRoutes.js';
import warrantyRoutes from '../modules/warranty/warrantyRoutes.js';
import warrantyUnitRoutes from '../modules/warrantyUnits/warrantyUnitRoutes.js';
import idCardRoutes from '../modules/idcards/idCardRoutes.js';
import manufacturingRoutes from '../modules/manufacturing/manufacturingRoutes.js';
import developmentRoutes from '../modules/development/developmentRoutes.js';
import accountingRoutes from '../modules/accounting/accountingRoutes.js';
import qualityRoutes from '../modules/quality/qualityRoutes.js';

const router = Router();

// Public
router.use('/public/chat', chatRoutes);
router.use('/public', publicRoutes);
router.use('/auth', authRoutes);
router.use('/account', accountRoutes);
// Shop floor kiosk: registered tablets + employee kiosk sessions (no admin login)
router.use('/kiosk', kioskRoutes);
router.use('/face-service', faceServiceRoutes);

// Admin (JWT protected)
router.get('/dashboard/stats', protect, getStats);
// Bell in the admin panel: recent activity the account may see, and its own read state
router.get('/notifications', protect, listNotifications);
router.post('/notifications/seen', protect, markNotificationsSeen);
router.get('/odoo/status', protect, getOdooStatus);
router.post('/odoo/sync', protect, authorize('superadmin'), syncOdooNow);
// Odoo connection + Recruitment integration settings (credentials never leave the server)
router.get('/odoo/config', protect, authorize('superadmin'), getOdooConfig);
router.put('/odoo/config', protect, authorize('superadmin'), updateOdooConfig);
router.post('/odoo/config/test', protect, authorize('superadmin'), aiAdminLimiter, testOdooConfig);
router.get('/odoo/jobs', protect, authorize('superadmin'), aiAdminLimiter, listOdooJobs);
router.use('/vacancies', protect, resourceRouter(vacancyController));
// HR portal (pixoxiq.com/department/hr): live Odoo HR data
router.use('/hr', hrRoutes);
// Warehouse portal (pixoxiq.com/department/warehouse): live Odoo Inventory data
router.use('/warehouse', warehouseRoutes);
// Warranty: serial numbers of dispatched products (Odoo deliveries) and their warranty status
router.use('/warranty', warrantyRoutes);
// Warranty portal (pixoxiq.com/department/warranty): unique ID per piece, warranty from its sale date
router.use('/warranty-units', warrantyUnitRoutes);
// Employee ID cards: Odoo employee details for the card template
router.use('/id-cards', idCardRoutes);
// Production portal (pixoxiq.com/department/production): live Odoo Manufacturing data
router.use('/manufacturing', manufacturingRoutes);
// Developer portal (pixoxiq.com/department/developer): live Odoo Project and Timesheets data
router.use('/development', developmentRoutes);
// Accounts portal (pixoxiq.com/department/accounts): live Odoo invoices, bills, payments, bank
router.use('/accounting', accountingRoutes);
// QC portal (pixoxiq.com/department/qc): live Odoo Quality checks, alerts, control points
router.use('/quality', qualityRoutes);
router.post('/services/upload', protect, createUploader('services', { databaseFields: ['image'] }).single('image'), serviceController.uploadImage);
router.use('/services', protect, resourceRouter(serviceController));
// Product catalogue: admins manage it; sales users read it via /sales-enquiries/products
router.use('/products', protect, authorize('superadmin', 'admin'), resourceRouter(productController));
router.use(
  '/certificates',
  protect,
  resourceRouter(certificateController, {
    // Kept in the database (not on disk) so images survive restarts and redeploys
    uploadMiddleware: createUploader('certificates', {
      databaseFields: ['image'],
      databaseTypes: Object.keys(ALLOWED),
    }).single('image'),
  })
);
router.use(
  '/certificate-images',
  protect,
  resourceRouter(certificateImageController, {
    uploadMiddleware: createUploader('certificate-images', {
      databaseFields: ['image'],
      databaseTypes: Object.keys(ALLOWED),
    }).single('image'),
  })
);
router.use(
  '/employees',
  protect,
  // Like the company visiting card: everyone can view, only a superadmin can change
  (req, res, next) => (req.method === 'GET' ? next() : authorize('superadmin')(req, res, next)),
  resourceRouter(employeeController, {
    uploadMiddleware: createUploader('employees', { databaseFields: ['photo'] }).single('photo'),
  })
);
router.use('/messages', protect, messageRoutes);
router.use('/sales-enquiries', protect, salesEnquiryRoutes);
router.use('/applications', protect, applicationRoutes);
router.use('/visiting-card', protect, visitingCardRoutes);
router.use('/ai', protect, aiRoutes);
router.use('/users', protect, adminUserRoutes);
router.use('/announcements', protect, announcementRoutes);
router.use('/newsletter', protect, newsletterRoutes);
router.use('/cookie-consents', protect, cookieConsentRoutes);
router.use('/about', protect, aboutRoutes);
// Home page "Our Process" section: steps and their SVG / image / video
router.use('/process', protect, processRoutes);
// Client reviews on the home page, and the review link sent to clients
router.use('/testimonials', protect, testimonialRoutes);
router.use('/production', protect, productionRoutes);
router.use('/face-access', protect, faceAccessRoutes);
router.use('/appointments', protect, appointmentRoutes);

export default router;
