import { Router } from 'express';
import multer from 'multer';
import ApiError from '../utils/ApiError.js';
import { getProcess, updateProcess, uploadProcessMedia } from '../controllers/processController.js';

// Admin "Our Process" home page section (mounted behind `protect` in routes/index.js).
// Step media (SVG, image or short video) is kept in memory, type-checked from its content by the
// controller, then saved in the database. Max 12 MB so it fits in one MongoDB document.
const MAX_MB = 12;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (/^(image\/(svg\+xml|jpeg|png|webp)|video\/(mp4|webm))$/.test(file.mimetype)) return cb(null, true);
    cb(ApiError.badRequest('File must be an SVG, JPG, PNG, WEBP, MP4 or WEBM'));
  },
}).single('file');

const uploadWithLimit = (req, res, next) =>
  upload(req, res, (err) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') return next(ApiError.badRequest(`File is too large (max ${MAX_MB} MB)`));
    next(err);
  });

const router = Router();

router.route('/').get(getProcess).put(updateProcess);
router.post('/upload', uploadWithLimit, uploadProcessMedia);

export default router;
