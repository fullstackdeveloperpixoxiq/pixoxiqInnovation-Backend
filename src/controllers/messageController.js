import Message, { MESSAGE_STATUSES, ENQUIRY_STATUSES } from '../models/Message.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import { paginate } from '../utils/queryBuilder.js';
import { pickFields } from './crudFactory.js';
import crypto from 'crypto';
import env from '../config/env.js';
import { queueMessage } from '../services/odooSync.js';
import { syncEnquiry } from '../services/enquirySync.js';
import { isOdooEnabled, odooRecordUrl } from '../services/odoo.js';
import EnquirySyncLog from '../models/EnquirySyncLog.js';
import {
  validateEnquiry,
  validIdempotencyKey,
  payloadHash,
  hashToken,
  newReference,
  cleanLine,
  REFERENCE_PATTERN,
} from '../services/enquiryValidation.js';
import StoredFile from '../models/StoredFile.js';
import { REVIEW_DECISIONS } from '../models/Message.js';
import { findEnquiryForCustomer } from '../services/appointments.js';
import { bookingState } from './appointmentController.js';
import { isEmailConfigured, sendEmail } from '../services/emailService.js';
import { sniffDocumentType } from '../middleware/upload.js';

export const MAX_ATTACHMENTS = 3;
const ATTACHMENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
const removeFiles = (ids) => ids.length && StoredFile.deleteMany({ _id: { $in: ids } }).catch(() => {});

// ---------- Public ----------

const isDuplicateKey = (err, field) => err?.code === 11000 && Object.keys(err.keyPattern || err.keyValue || {}).includes(field);

// What the customer sees: never Odoo ids, never internal sync details
const CUSTOMER_STATUS = {
  submitted: { status: 'received', label: 'Received' },
  pending_sync: { status: 'received', label: 'Received – being processed' },
  sync_failed: { status: 'received', label: 'Received – being processed' },
  synced: { status: 'processing', label: 'Forwarded to our sales team' },
  under_review: { status: 'under_review', label: 'Under review by our team' },
};
const customerView = (m) => ({
  reference: m.reference,
  ...(CUSTOMER_STATUS[m.enquiryStatus] || CUSTOMER_STATUS.submitted),
  submittedAt: m.createdAt,
});

const tooMany = (message) => new ApiError(429, message);

export const submitMessage = asyncHandler(async (req, res) => {
  const files = req.files || [];
  // Spam checks. Bots get the same answer as a real submission but nothing is stored.
  // Honeypot: real users never fill it.
  if (req.body.website) return res.status(201).json({ success: true, message: 'Enquiry received' });
  // Filled faster than a person could (the form sends when it was opened, ms since epoch)
  const startedAt = Number(req.body.formStartedAt);
  if (env.enquiry.minFillSeconds > 0 && Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < env.enquiry.minFillSeconds * 1000) {
    return res.status(201).json({ success: true, message: 'Enquiry received' });
  }

  const { data, errors } = validateEnquiry(req.body);
  if (errors) throw ApiError.badRequest(Object.values(errors)[0], errors);

  // Optional attachments: the real type is checked from the file content, not the name
  const checked = files.map((f) => ({ f, type: sniffDocumentType(f.buffer, f.originalname) }));
  if (checked.some((c) => !ATTACHMENT_TYPES.includes(c.type))) {
    throw ApiError.badRequest('Attachments must be PDF, JPG, PNG or WEBP files', { attachments: 'Unsupported file type' });
  }

  // Duplicate protection 1: same Idempotency-Key -> the enquiry it already created
  const rawKey = req.get('Idempotency-Key');
  const idempotencyKey = validIdempotencyKey(rawKey);
  if (rawKey && !idempotencyKey) throw ApiError.badRequest('Invalid Idempotency-Key header');
  const hash = payloadHash(data, files);
  if (idempotencyKey) {
    const prior = await Message.findOne({ idempotencyKey }).select('+payloadHash');
    if (prior) {
      if (prior.payloadHash !== hash) throw new ApiError(409, 'This request key was already used for a different enquiry. Please reload the form.');
      return res.status(200).json({ success: true, message: 'Enquiry received', duplicate: true, data: customerView(prior) });
    }
  }
  // Duplicate protection 2: identical enquiry in the last 10 minutes (double click, resubmit
  // without a key) -> the existing one
  const recent = await Message.findOne({ payloadHash: hash, createdAt: { $gte: new Date(Date.now() - 10 * 60 * 1000) } });
  if (recent) return res.status(200).json({ success: true, message: 'Enquiry received', duplicate: true, data: customerView(recent) });

  // Per-email limit (the per-IP limit is applied by the route)
  const lastHour = await Message.countDocuments({ email: data.email, createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) } });
  if (lastHour >= env.enquiry.perEmailPerHour) throw tooMany('Too many enquiries from this email address. Please try again later.');

  const stored = await Promise.all(
    checked.map(({ f, type }) =>
      StoredFile.create({ data: f.buffer, contentType: type, size: f.size, purpose: 'message/attachment', filename: cleanLine(f.originalname || 'file').slice(0, 200) || 'file' })
    )
  );
  const attachments = stored.map((s) => ({ file: s._id, name: s.filename, contentType: s.contentType, size: s.size }));

  const accessToken = crypto.randomBytes(24).toString('base64url');
  let message;
  for (let tries = 0; !message; tries += 1) {
    try {
      message = await Message.create({
        ...data,
        reference: newReference(),
        source: 'website_form',
        enquiryStatus: 'submitted',
        attachments,
        ...(idempotencyKey && { idempotencyKey }),
        payloadHash: hash,
        accessTokenHash: hashToken(accessToken),
        ip: req.ip,
        userAgent: req.get('user-agent')?.slice(0, 300),
      });
    } catch (err) {
      if (isDuplicateKey(err, 'reference') && tries < 3) continue; // reference collision: draw again
      removeFiles(stored.map((s) => s._id));
      // Same key sent twice at the same moment: answer with the one that won
      if (idempotencyKey && isDuplicateKey(err, 'idempotencyKey')) {
        const winner = await Message.findOne({ idempotencyKey });
        if (winner) return res.status(200).json({ success: true, message: 'Enquiry received', duplicate: true, data: customerView(winner) });
      }
      throw err;
    }
  }

  queueMessage(message); // create the Odoo CRM lead in the background (retried until it succeeds)
  res.status(201).json({
    success: true,
    message: 'Enquiry received',
    data: {
      ...customerView(message),
      // Shown once: lets this customer (and only them) check the status of this enquiry
      accessToken,
      // Kept for older website builds
      id: message.id,
    },
  });
});

// Customer status lookup: reference + the access token returned at submission. Wrong or missing
// token -> 404 (does not reveal whether the reference exists).
// Accepts the token returned at submission or the booking-link token emailed on approval.
export const getEnquiryStatus = asyncHandler(async (req, res) => {
  const message = await findEnquiryForCustomer(req.params.reference, req.get('X-Enquiry-Token') || '');
  res.set('Cache-Control', 'no-store');
  const approved = message.review?.decision === 'approved';
  res.json({
    success: true,
    data: {
      ...customerView(message),
      ...(approved && { status: 'approved', label: 'Approved by our team' }),
      ...(message.review?.decision === 'rejected' && { status: 'closed', label: 'Closed' }),
      booking: await bookingState(message),
    },
  });
});

// ---------- Admin ----------

export const listMessages = asyncHandler(async (req, res) => {
  const { items, pagination } = await paginate(Message, req.query, {
    searchFields: ['reference', 'name', 'email', 'company', 'message', 'whatsapp', 'phone', 'country', 'interest'],
    filterFields: ['status', 'enquiryStatus'],
    defaultSort: '-createdAt',
  });

  const grouped = await Message.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]);
  const counts = Object.fromEntries(MESSAGE_STATUSES.map((s) => [s, 0]));
  grouped.forEach((g) => {
    counts[g._id] = g.count;
  });

  const byEnquiry = await Message.aggregate([{ $match: { reference: { $type: 'string' } } }, { $group: { _id: '$enquiryStatus', count: { $sum: 1 } } }]);
  const enquiryCounts = Object.fromEntries(ENQUIRY_STATUSES.map((s) => [s, 0]));
  byEnquiry.forEach((g) => {
    if (g._id in enquiryCounts) enquiryCounts[g._id] = g.count;
  });

  res.json({ success: true, data: items, pagination, counts, enquiryCounts });
});

// Opening a message marks it as read
export const getMessage = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id).select('+ip +userAgent');
  if (!message) throw ApiError.notFound('Message not found');
  if (message.status === 'new') {
    message.status = 'read';
    message.readAt = new Date();
    await message.save();
  }
  const syncLog = await EnquirySyncLog.find({ enquiry: message._id }).sort('-createdAt').limit(20).lean();
  res.json({
    success: true,
    data: { ...message.toJSON(), odooUrl: odooRecordUrl('crm.lead', message.odooId) },
    syncLog: syncLog.map(({ _id, __v, ...rest }) => ({ id: String(_id), ...rest })),
  });
});

export const updateMessage = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id);
  if (!message) throw ApiError.notFound('Message not found');
  const data = pickFields(req.body, ['status', 'notes']);
  if (data.status && data.status !== 'new' && !message.readAt) message.readAt = new Date();
  message.set(data);
  // An employee can put an enquiry under review (Phase 2 adds approve / reject / info requests).
  // Sync statuses are owned by the sync worker and cannot be set by hand.
  if (req.body.enquiryStatus !== undefined) {
    if (req.body.enquiryStatus !== 'under_review') throw ApiError.badRequest('Only "under_review" can be set by hand');
    if (!message.reference) throw ApiError.badRequest('Only website enquiries have an enquiry status');
    message.enquiryStatus = 'under_review';
    message.statusUpdatedAt = new Date();
    message.statusUpdatedBy = req.admin._id;
  }
  await message.save();
  res.json({ success: true, message: 'Message updated', data: message });
});

export const deleteMessage = asyncHandler(async (req, res) => {
  const message = await Message.findByIdAndDelete(req.params.id);
  if (!message) throw ApiError.notFound('Message not found');
  removeFiles(message.attachments.map((a) => a.file));
  EnquirySyncLog.deleteMany({ enquiry: message._id }).catch(() => {});
  res.json({ success: true, message: 'Message deleted', data: { id: message.id } });
});

// Body: { ids: [...], action: 'read' | 'archived' | 'delete' | ... }
export const bulkMessages = asyncHandler(async (req, res) => {
  const { ids, action } = req.body;
  if (!Array.isArray(ids) || !ids.length) throw ApiError.badRequest('Select at least one message');

  if (action === 'delete') {
    const withFiles = await Message.find({ _id: { $in: ids } }).select('attachments');
    const result = await Message.deleteMany({ _id: { $in: ids } });
    EnquirySyncLog.deleteMany({ enquiry: { $in: ids } }).catch(() => {});
    removeFiles(withFiles.flatMap((m) => m.attachments.map((a) => a.file)));
    return res.json({ success: true, message: `${result.deletedCount} message(s) deleted` });
  }
  if (!MESSAGE_STATUSES.includes(action)) throw ApiError.badRequest('Invalid action');

  const update = { status: action };
  if (action !== 'new') update.readAt = new Date();
  const result = await Message.updateMany({ _id: { $in: ids } }, { $set: update });
  res.json({ success: true, message: `${result.modifiedCount} message(s) updated` });
});

// Admin only: streams one attachment (visitor files may hold private data, so they are not public)
export const getMessageAttachment = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id).select('attachments');
  const attachment = message?.attachments[Number(req.params.index)];
  const file = attachment ? await StoredFile.findById(attachment.file) : null;
  if (!file) throw ApiError.notFound('Attachment not found');

  const name = (attachment.name || file.filename || 'attachment').replace(/["\\\r\n]/g, '');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  res.set({
    'Content-Type': file.contentType,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${req.query.download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  res.send(file.data);
});

// ---------- Review (approve for a consultation) ----------

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const bookingLink = (reference, token) => `${env.siteUrl}/appointment?ref=${encodeURIComponent(reference)}#t=${encodeURIComponent(token)}`;

const emailBookingLink = (message, link) =>
  sendEmail({
    to: message.email,
    subject: `PIXOXIQ – book your consultation (${message.reference})`,
    html:
      `<div style="font-family:Arial,sans-serif;max-width:560px"><h2>Your enquiry was approved</h2>` +
      `<p>Hello ${esc(message.name)},</p><p>Thank you for your enquiry <b>${esc(message.reference)}</b>. Our team would like to meet you. ` +
      `Please choose a convenient time for a consultation (about ${env.appointment.meetingMinutes} minutes):</p>` +
      `<p><a href="${esc(link)}" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;text-decoration:none;border-radius:6px">Choose a time</a></p>` +
      `<p style="color:#666;font-size:12px">This link is personal: please do not share it.</p></div>`,
  });

/**
 * Admin review decision. Body: { decision, meetingEligible, reason, resendLink }.
 * Approving with meetingEligible issues a personal booking link (emailed to the customer when
 * email is configured, and returned so the admin can send it another way).
 */
export const reviewMessage = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id);
  if (!message) throw ApiError.notFound('Message not found');
  if (!message.reference) throw ApiError.badRequest('Only website enquiries can be reviewed');
  const { decision, meetingEligible, reason, resendLink } = req.body || {};
  if (decision !== undefined && !REVIEW_DECISIONS.includes(decision)) throw ApiError.badRequest('Invalid decision');
  const wasEligible = message.review?.decision === 'approved' && message.review?.meetingEligible;
  if (decision !== undefined) {
    message.review.decision = decision;
    message.review.decidedBy = req.admin._id;
    message.review.decidedAt = new Date();
    if (decision !== 'pending' && message.enquiryStatus !== 'under_review') {
      message.enquiryStatus = 'under_review';
      message.statusUpdatedAt = new Date();
      message.statusUpdatedBy = req.admin._id;
    }
  }
  if (meetingEligible !== undefined) message.review.meetingEligible = Boolean(meetingEligible);
  if (reason !== undefined) message.review.reason = String(reason).trim().slice(0, 2000);
  if (message.review.decision !== 'approved') message.review.meetingEligible = false;
  const eligible = message.review.decision === 'approved' && message.review.meetingEligible;
  if (eligible && !message.odooId) throw new ApiError(409, 'This enquiry is not in Odoo CRM yet. Retry the Odoo sync first, then approve it for a consultation.');

  let link = null;
  let emailed = false;
  if (eligible && (!wasEligible || resendLink)) {
    const token = crypto.randomBytes(24).toString('base64url');
    message.bookingTokenHash = hashToken(token);
    message.bookingTokenIssuedAt = new Date();
    link = bookingLink(message.reference, token);
  }
  await message.save();
  if (link && isEmailConfigured()) {
    emailed = await emailBookingLink(message, link).then(() => true, (err) => {
      console.error('[appointments] booking link email failed:', String(err.message).slice(0, 200));
      return false;
    });
  }
  res.json({
    success: true,
    message: link ? (emailed ? 'Approved. The booking link was emailed to the customer.' : 'Approved. Email is not available: send the booking link to the customer.') : 'Review saved',
    data: message,
    ...(link && { bookingLink: link, emailed }),
  });
});

// Manual Odoo sync retry (admin / superadmin). Safe to repeat: links an existing lead with the
// enquiry's reference instead of creating a second one.
export const retryMessageSync = asyncHandler(async (req, res) => {
  const message = await Message.findById(req.params.id);
  if (!message) throw ApiError.notFound('Message not found');
  if (message.odooId && !message.odooFilesPending) {
    return res.json({ success: true, message: 'Already synced to Odoo', data: { enquiryStatus: message.enquiryStatus, odooId: message.odooId } });
  }
  if (!isOdooEnabled()) throw new ApiError(409, 'Odoo is not configured');
  // A manual retry may go past the automatic attempt limit
  await Message.updateOne({ _id: message._id }, { $set: { odooNextRetryAt: null } });
  const result = await syncEnquiry(message._id, { trigger: 'manual', admin: req.admin._id });
  if (result.outcome === 'skipped') throw new ApiError(409, 'A sync of this enquiry is already running');
  const fresh = await Message.findById(message._id);
  res.status(result.ok ? 200 : 502).json({
    success: result.ok,
    message: result.ok ? `Synced to Odoo (${result.outcome === 'linked' ? 'existing lead linked' : 'lead created'})` : `Odoo sync failed: ${fresh.odooError}`,
    data: { enquiryStatus: fresh.enquiryStatus, odooId: fresh.odooId, errorKind: result.errorKind },
  });
});
