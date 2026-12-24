import mongoose from 'mongoose';
import Testimonial, { TESTIMONIAL_STATUSES } from '../models/Testimonial.js';
import TestimonialSettings, { newReviewToken } from '../models/TestimonialSettings.js';
import StoredFile from '../models/StoredFile.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import env from '../config/env.js';
import { sniffImageType } from '../middleware/upload.js';

const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const DETAIL_FIELDS = ['name', 'designation', 'company', 'email'];
const REVIEW_FIELDS = ['quote', 'rating'];

// The reviews the website had fixed in its code, copied once so admins can edit or delete them
const ORIGINAL_REVIEWS = [
  ['Pixoxiq transformed our product idea into a market-ready device in record time. Their expertise in OEM manufacturing and attention to quality is unmatched.', 'Product Manager', 'Consumer Electronics Brand'],
  ['The R&D team at Pixoxiq helped us overcome complex engineering challenges. Their end-to-end approach from design to production streamlined our entire process.', 'CTO', 'IoT Startup'],
  ['Working with Pixoxiq was seamless. Their ISO-certified processes and quality checks gave us confidence in every unit produced. Highly recommended for ODM services.', 'Operations Director', 'Audio Equipment Company'],
  ['From prototyping to mass production, Pixoxiq delivered excellence at every stage. Their DFM expertise saved us significant costs and time-to-market.', 'Founder', 'Smart Home Solutions'],
];

// Runs at start-up. The flag is claimed first, so it happens once even with two servers starting,
// and reviews an admin deleted never come back.
export const importOriginalTestimonials = async () => {
  await TestimonialSettings.current();
  const claim = await TestimonialSettings.updateOne({ _id: 'main', imported: { $ne: true } }, { $set: { imported: true } });
  if (!claim.modifiedCount) return;
  try {
    const now = Date.now();
    await Testimonial.insertMany(
      ORIGINAL_REVIEWS.map(([quote, name, company], i) => ({
        quote, name, company, rating: 5, status: 'published', source: 'admin', publishedAt: new Date(now - i * 1000),
      }))
    );
  } catch (err) {
    await TestimonialSettings.updateOne({ _id: 'main' }, { $set: { imported: false } });
    throw err;
  }
};

const text = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
const pick = (body, fields) => Object.fromEntries(fields.filter((f) => body?.[f] !== undefined).map((f) => [f, f === 'rating' ? Number(body[f]) : text(body[f])]));

const storePhoto = async (file) => {
  if (!file) return '';
  const contentType = sniffImageType(file.buffer);
  if (!PHOTO_TYPES.includes(contentType)) throw ApiError.badRequest('Photo must be a valid JPG, PNG or WEBP image', { photo: 'Photo must be a valid JPG, PNG or WEBP image' });
  const stored = await StoredFile.create({ data: file.buffer, contentType, size: file.size, purpose: 'testimonial/photo' });
  return stored.id;
};

const removePhoto = (id) => {
  if (id) StoredFile.deleteOne({ _id: id }).catch(() => {});
};

const findOr404 = async (id) => {
  const doc = mongoose.isValidObjectId(id) ? await Testimonial.findById(id) : null;
  if (!doc) throw ApiError.notFound('Testimonial not found');
  return doc;
};

// Checks the text before the photo is stored, so a refused review leaves no file behind
const saveWithPhoto = async (doc, file) => {
  await doc.validate();
  const photo = await storePhoto(file);
  if (photo) doc.photo = photo;
  try {
    await doc.save();
  } catch (err) {
    removePhoto(photo);
    throw err;
  }
  return doc;
};

// ---------- Admin ----------

const linkView = (settings) => ({ url: `${env.siteUrl}/review/${settings.reviewToken}`, updatedAt: settings.updatedAt });

export const listTestimonials = asyncHandler(async (req, res) => {
  const filter = TESTIMONIAL_STATUSES.includes(req.query.status) ? { status: req.query.status } : {};
  const search = text(req.query.search).trim().slice(0, 80);
  if (search) {
    const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = ['name', 'company', 'designation', 'quote'].map((f) => ({ [f]: re }));
  }
  const [items, groups] = await Promise.all([
    Testimonial.find(filter).sort({ createdAt: -1, _id: -1 }).limit(500),
    Testimonial.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);
  const counts = Object.fromEntries(TESTIMONIAL_STATUSES.map((s) => [s, groups.find((g) => g._id === s)?.count || 0]));
  counts.all = counts.pending + counts.published + counts.hidden;
  res.json({ success: true, data: items, counts });
});

export const createTestimonial = asyncHandler(async (req, res) => {
  const published = req.body?.status !== 'hidden';
  const doc = new Testimonial({
    ...pick(req.body, [...DETAIL_FIELDS, ...REVIEW_FIELDS]),
    source: 'admin',
    status: published ? 'published' : 'hidden',
    publishedAt: published ? new Date() : null,
  });
  await saveWithPhoto(doc, req.file);
  res.status(201).json({ success: true, message: 'Testimonial added', data: doc });
});

export const updateTestimonial = asyncHandler(async (req, res) => {
  const doc = await findOr404(req.params.id);
  // A client's own words and rating are never changed by staff
  doc.set(pick(req.body, doc.source === 'client' ? DETAIL_FIELDS : [...DETAIL_FIELDS, ...REVIEW_FIELDS]));
  const previous = doc.photo;
  if (!req.file && req.body?.removePhoto === 'true') doc.photo = '';
  await saveWithPhoto(doc, req.file);
  if (previous && previous !== doc.photo) removePhoto(previous);
  res.json({ success: true, message: 'Testimonial updated', data: doc });
});

export const setTestimonialStatus = asyncHandler(async (req, res) => {
  const status = req.body?.status;
  if (!['published', 'hidden'].includes(status)) throw ApiError.badRequest('Status must be published or hidden');
  const doc = await findOr404(req.params.id);
  doc.status = status;
  if (status === 'published' && !doc.publishedAt) doc.publishedAt = new Date();
  await doc.save();
  res.json({ success: true, message: status === 'published' ? 'Shown on the website' : 'Hidden from the website', data: doc });
});

export const deleteTestimonial = asyncHandler(async (req, res) => {
  const doc = await findOr404(req.params.id);
  await doc.deleteOne();
  removePhoto(doc.photo);
  res.json({ success: true, message: 'Testimonial deleted', data: { id: doc.id } });
});

export const getReviewLink = asyncHandler(async (req, res) => {
  res.json({ success: true, data: linkView(await TestimonialSettings.current()) });
});

// New secret link: the old one stops working at once
export const resetReviewLink = asyncHandler(async (req, res) => {
  await TestimonialSettings.current();
  const settings = await TestimonialSettings.findOneAndUpdate({ _id: 'main' }, { $set: { reviewToken: newReviewToken() } }, { new: true });
  res.json({ success: true, message: 'New review link created', data: linkView(settings) });
});

// ---------- Public ----------

// Only published reviews, and never the client's email
export const getPublicTestimonials = asyncHandler(async (req, res) => {
  const items = await Testimonial.find({ status: 'published' }).sort({ publishedAt: -1, _id: -1 }).limit(30);
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    success: true,
    data: items.map((t) => ({ id: t.id, quote: t.quote, name: t.name, designation: t.designation, company: t.company, rating: t.rating, photoUrl: t.photoUrl })),
  });
});

// Runs before the upload is read, so files are only accepted from people who have the link
export const requireReviewLink = asyncHandler(async (req, res, next) => {
  const token = String(req.params.token || '');
  if (!token || !(await TestimonialSettings.exists({ _id: 'main', reviewToken: token }))) {
    throw ApiError.notFound('This review link is no longer valid. Please ask Pixoxiq for a new link.');
  }
  next();
});

export const checkReviewLink = (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: { valid: true } });
};

export const submitReview = asyncHandler(async (req, res) => {
  // No hidden spam-trap field here: browser autofill can fill it, and a real review would be lost.
  // The secret link, the rate limit and admin approval already keep spam off the website.
  const data = pick(req.body, [...DETAIL_FIELDS, ...REVIEW_FIELDS]);
  const details = {};
  if (!data.company?.trim()) details.company = 'Please enter your company';
  if (!data.email?.trim()) details.email = 'Please enter your email';
  if (req.body?.consent !== 'true') details.consent = 'Please agree to show your review on our website';
  if (Object.keys(details).length) throw ApiError.badRequest(Object.values(details)[0], details);

  await saveWithPhoto(new Testimonial({ ...data, source: 'client', status: 'pending', consentAt: new Date() }), req.file);
  res.status(201).json({ success: true, message: 'Thank you! Your review was sent.', data: { received: true } });
});
