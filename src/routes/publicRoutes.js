import { Router } from 'express';
import vacancyController from '../controllers/vacancyController.js';
import certificateController from '../controllers/certificateController.js';
import certificateImageController from '../controllers/certificateImageController.js';
import serviceController from '../controllers/serviceController.js';
import { submitMessage, getEnquiryStatus, MAX_ATTACHMENTS } from '../controllers/messageController.js';
import { submitApplication } from '../controllers/applicationController.js';
import { getPublicCard } from '../controllers/visitingCardController.js';
import { getPublicEmployeeCard } from '../controllers/employeeController.js';
import { getFile } from '../controllers/fileController.js';
import { getPublicAbout } from '../controllers/aboutController.js';
import { getPublicProcess } from '../controllers/processController.js';
import { checkReviewLink, getPublicTestimonials, requireReviewLink, submitReview } from '../controllers/testimonialController.js';
import { testimonialPhoto } from './testimonialRoutes.js';
import { formLimiter, enquiryLimiter, enquiryStatusLimiter, newsletterLimiter, cookieConsentLimiter, appointmentReadLimiter, appointmentBookLimiter, idCardLimiter, reviewLimiter, warrantyReadLimiter, warrantyStartLimiter } from '../middleware/rateLimit.js';
import { getCustomerAppointments, getCustomerAvailability, createCustomerAppointment } from '../controllers/appointmentController.js';
import { saveConsent, getConsent, withdrawConsent } from '../controllers/cookieConsentController.js';
import announcementController from '../controllers/announcementController.js';
import { subscribe, verify, unsubscribe } from '../controllers/newsletterController.js';
import { getPublicIdCard } from '../modules/idcards/idCardController.js';
import { getPublicWarranty, startPublicWarranty } from '../modules/warrantyUnits/warrantyUnitController.js';
import { optionalUser } from '../middleware/userAuth.js';
import { createUploader, DOCX_TYPE } from '../middleware/upload.js';

// Resume upload, kept in memory and saved to the database by the controller (type checked from content)
const resumeUpload = createUploader('applications', {
  databaseFields: ['resume'],
  databaseTypes: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', DOCX_TYPE],
}).single('resume');

// Contact form attachments (ideas, product photos, specs): up to 3 PDF/image files, 5 MB each
const contactUpload = createUploader('messages', {
  databaseFields: ['attachments'],
  databaseTypes: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
}).array('attachments', MAX_ATTACHMENTS);

// Unauthenticated endpoints consumed by the public website
const router = Router();

router.get('/vacancies', vacancyController.listPublic);
router.get('/certificates', certificateController.listPublic);
router.get('/certificate-images', certificateImageController.listPublic);
router.get('/services', serviceController.listPublic);
router.get('/services/:slug', serviceController.getPublicBySlug);

router.get('/visiting-card', getPublicCard);
router.get('/visiting-card/:slug', getPublicEmployeeCard);
// Employees view their own ID card by ID number (pixoxiq.com/employees/idcard)
router.get('/id-card/:number', idCardLimiter, getPublicIdCard);
// Shop staff check an ID and start its warranty, without an account (pixoxiq.com/warranty)
router.get('/warranty/:code', warrantyReadLimiter, getPublicWarranty);
router.post('/warranty/:code/start', warrantyStartLimiter, startPublicWarranty);
router.get('/files/:id', getFile);
router.get('/about', getPublicAbout);
router.get('/process', getPublicProcess);
router.get('/testimonials', getPublicTestimonials);
// Review page opened from the private link (pixoxiq.com/review/<token>)
router.get('/review/:token', requireReviewLink, checkReviewLink);
router.post('/review/:token', reviewLimiter, requireReviewLink, testimonialPhoto, submitReview);

router.get('/announcements', announcementController.getPublic);
router.post('/newsletter/subscribe', newsletterLimiter, subscribe);
router.post('/newsletter/verify', newsletterLimiter, verify);
router.post('/newsletter/unsubscribe', newsletterLimiter, unsubscribe);

router.post('/cookie-consent', cookieConsentLimiter, optionalUser, saveConsent);
router.get('/cookie-consent/:visitorId', getConsent);
router.delete('/cookie-consent/:visitorId', cookieConsentLimiter, withdrawConsent);

// Website enquiry form (validated, de-duplicated and pushed to Odoo CRM by the controller)
router.post('/contact', enquiryLimiter, formLimiter, contactUpload, submitMessage);
router.post('/enquiries', enquiryLimiter, formLimiter, contactUpload, submitMessage);
router.get('/enquiries/:reference', enquiryStatusLimiter, getEnquiryStatus);
// Consultation booking for an approved enquiry (reference + X-Enquiry-Token)
router.get('/enquiries/:reference/appointments', enquiryStatusLimiter, getCustomerAppointments);
router.get('/enquiries/:reference/appointments/availability', appointmentReadLimiter, getCustomerAvailability);
router.post('/enquiries/:reference/appointments', appointmentBookLimiter, createCustomerAppointment);
router.post('/applications', formLimiter, optionalUser, resumeUpload, submitApplication);

export default router;
