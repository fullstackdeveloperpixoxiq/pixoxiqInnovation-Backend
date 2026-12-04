import Service from '../models/Service.js';
import StoredFile from '../models/StoredFile.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import env from '../config/env.js';
import { sniffImageType } from '../middleware/upload.js';
import crudFactory from './crudFactory.js';

const IMAGE_PURPOSE = 'service/image';
const FILE_URL_PREFIX = `${env.apiPublicUrl}/api/public/files/`;

// Only site paths ("/Images/...") or files uploaded here are accepted as service images
const cleanImages = (images) => {
  if (images === undefined) return undefined;
  if (!Array.isArray(images)) throw ApiError.badRequest('images must be a list');
  if (images.length > 2) throw ApiError.badRequest('A service can have up to 2 images');
  return images.map((src) => {
    const value = typeof src === 'string' ? src.trim() : '';
    if (!value || (value.startsWith('/') && !value.startsWith('//')) || value.startsWith(FILE_URL_PREFIX)) return value;
    throw ApiError.badRequest('Invalid image');
  });
};

const withCleanImages = (handler) => (req, res, next) => {
  try {
    if (req.body && 'images' in req.body) req.body.images = cleanImages(req.body.images);
  } catch (err) {
    return next(err);
  }
  return handler(req, res, next);
};

const crud = crudFactory(Service, {
  name: 'Service',
  fields: ['title', 'slug', 'description', 'content', 'features', 'images', 'icon', 'isActive', 'order'],
  searchFields: ['title', 'slug', 'description'],
  filterFields: ['isActive'],
  defaultSort: 'order',
});

const getPublicBySlug = asyncHandler(async (req, res) => {
  const service = await Service.findOne({ slug: req.params.slug, isActive: true });
  if (!service) throw ApiError.notFound('Service not found');
  res.json({ success: true, data: service });
});

// Deletes uploaded service images no service uses any more. Files younger than an hour are
// kept, so an image uploaded for a service that is not saved yet survives.
const removeUnusedImages = async () => {
  try {
    const services = await Service.find({ images: { $exists: true } }).select('images').lean();
    const used = new Set(
      services.flatMap((s) => s.images || []).filter((u) => u.startsWith(FILE_URL_PREFIX)).map((u) => u.slice(FILE_URL_PREFIX.length))
    );
    const cutoff = new Date(Date.now() - 60 * 60 * 1000);
    const stale = await StoredFile.find({ purpose: IMAGE_PURPOSE, createdAt: { $lt: cutoff } }).select('_id').lean();
    const ids = stale.map((f) => f._id.toString()).filter((id) => !used.has(id));
    if (ids.length) await StoredFile.deleteMany({ _id: { $in: ids } });
  } catch (err) {
    console.error('[services] image cleanup failed', err);
  }
};

// Stores an image in the database and returns its public URL; the admin then saves the service with it
const uploadImage = asyncHandler(async (req, res) => {
  const file = req.file;
  if (!file) throw ApiError.badRequest('Choose an image to upload');
  const type = sniffImageType(file.buffer);
  if (!type) throw ApiError.badRequest('Image must be a valid JPG, PNG, WEBP or AVIF file');
  const stored = await StoredFile.create({
    data: file.buffer,
    contentType: type,
    size: file.size,
    purpose: IMAGE_PURPOSE,
    filename: (file.originalname || '').slice(0, 200),
  });
  removeUnusedImages();
  res.status(201).json({ success: true, message: 'Image uploaded', data: { id: stored.id, url: `${FILE_URL_PREFIX}${stored.id}` } });
});

export default {
  ...crud,
  create: withCleanImages(crud.create),
  update: withCleanImages(crud.update),
  getPublicBySlug,
  uploadImage,
};
