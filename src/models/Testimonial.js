import mongoose from 'mongoose';
import env from '../config/env.js';
import { toJSONPlugin } from './plugins.js';

export const TESTIMONIAL_STATUSES = ['pending', 'published', 'hidden'];

// A client review for the website's Testimonials section. Clients send one through the private
// review link (starts as "pending"); admins can also add one themselves.
const testimonialSchema = new mongoose.Schema(
  {
    quote: { type: String, required: [true, 'Review is required'], trim: true, minlength: [10, 'Review must be at least 10 characters'], maxlength: [600, 'Review can have at most 600 characters'] },
    name: { type: String, required: [true, 'Name is required'], trim: true, maxlength: 80 },
    designation: { type: String, trim: true, maxlength: 80, default: '' },
    company: { type: String, trim: true, maxlength: 100, default: '' },
    rating: { type: Number, required: [true, 'Rating is required'], min: [1, 'Rating must be 1 to 5'], max: [5, 'Rating must be 1 to 5'], validate: { validator: Number.isInteger, message: 'Rating must be a whole number' } },
    // Only shown in the admin panel, so staff can check the review is from a real client
    email: { type: String, trim: true, lowercase: true, maxlength: 120, match: [/^(\S+@\S+\.\S+)?$/, 'Enter a valid email'], default: '' },
    // Id of a StoredFile (client photo or company logo)
    photo: { type: String, default: '' },
    status: { type: String, enum: TESTIMONIAL_STATUSES, default: 'pending', index: true },
    source: { type: String, enum: ['client', 'admin'], default: 'admin' },
    // When the client agreed to have the review shown on the website
    consentAt: { type: Date, default: null },
    publishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

testimonialSchema.virtual('photoUrl').get(function photoUrl() {
  return this.photo ? `${env.apiPublicUrl}/api/public/files/${this.photo}` : null;
});

testimonialSchema.plugin(toJSONPlugin);

export default mongoose.model('Testimonial', testimonialSchema);
