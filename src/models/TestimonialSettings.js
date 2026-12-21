import crypto from 'crypto';
import mongoose from 'mongoose';

export const newReviewToken = () => crypto.randomBytes(18).toString('base64url');

// One record: the secret part of the review link sent to clients (pixoxiq.com/review/<token>)
const testimonialSettingsSchema = new mongoose.Schema(
  {
    // Fixed id: MongoDB always keeps it unique, even before other indexes are built
    _id: { type: String, default: 'main' },
    reviewToken: { type: String, required: true },
    // The reviews that used to be fixed in the website's code were copied to the database
    imported: { type: Boolean, default: false },
  },
  { timestamps: true }
);

testimonialSettingsSchema.statics.current = async function current() {
  const existing = await this.findById('main');
  if (existing) return existing;
  try {
    return await this.create({ _id: 'main', reviewToken: newReviewToken() });
  } catch (err) {
    if (err.code === 11000) return this.findById('main'); // created by another request just now
    throw err;
  }
};

export default mongoose.model('TestimonialSettings', testimonialSettingsSchema);
