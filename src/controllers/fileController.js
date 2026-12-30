import mongoose from 'mongoose';
import StoredFile from '../models/StoredFile.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';

const PRIVATE_PURPOSES = ['application/resume', 'chat-enquiry/resume', 'message/attachment'];

// Public: serves a file kept in the database (e.g. the visiting card profile photo).
// Every upload gets a new id, so a given URL never changes content and can be cached forever.
export const getFile = asyncHandler(async (req, res) => {
  const file = mongoose.isValidObjectId(req.params.id) ? await StoredFile.findById(req.params.id) : null;
  // Candidate CVs and enquiry attachments are private: only admins can download them, through their own endpoints
  if (!file || PRIVATE_PURPOSES.includes(file.purpose)) throw ApiError.notFound('File not found');

  res.set({
    'Content-Type': file.contentType,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
  });
  // Stops scripts inside an uploaded SVG from running on the API origin
  if (file.contentType === 'image/svg+xml') {
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  }
  // Uploaded documents (brochures) keep their original name when downloaded
  if (file.filename) {
    const name = file.filename.replace(/["\\\r\n]/g, '');
    const ascii = name.replace(/[^\x20-\x7e]/g, '_');
    res.set('Content-Disposition', `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  }
  // Videos: answer byte-range requests so browsers (Safari needs this) can play and seek
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (file.contentType.startsWith('video/') && range) {
    const size = file.data.length;
    let start = range[1] === '' ? size - Number(range[2]) : Number(range[1]);
    let end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(Number(range[2]), size - 1);
    if (Number.isNaN(start) || start < 0) start = 0;
    if (start > end || start >= size) {
      res.status(416).set('Content-Range', `bytes */${size}`);
      return res.end();
    }
    res.status(206).set({ 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return res.end(file.data.subarray(start, end + 1));
  }
  if (file.contentType.startsWith('video/')) res.set('Accept-Ranges', 'bytes');
  res.send(file.data);
});
