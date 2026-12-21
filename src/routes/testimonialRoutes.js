import { Router } from 'express';
import { createUploader } from '../middleware/upload.js';
import {
  createTestimonial,
  deleteTestimonial,
  getReviewLink,
  listTestimonials,
  resetReviewLink,
  setTestimonialStatus,
  updateTestimonial,
} from '../controllers/testimonialController.js';

// Client photo or logo, kept in the database (type checked from the content by the controller)
export const testimonialPhoto = createUploader('testimonials', { databaseFields: ['photo'] }).single('photo');

// Admin testimonials (mounted behind `protect` in routes/index.js)
const router = Router();

router.route('/').get(listTestimonials).post(testimonialPhoto, createTestimonial);
router.get('/review-link', getReviewLink);
router.post('/review-link/reset', resetReviewLink);
router.route('/:id').put(testimonialPhoto, updateTestimonial).delete(deleteTestimonial);
router.patch('/:id/status', setTestimonialStatus);

export default router;
