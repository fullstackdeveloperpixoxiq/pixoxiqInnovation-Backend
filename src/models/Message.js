import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// Admin inbox state (unchanged, used by the admin panel's Messages page)
export const MESSAGE_STATUSES = ['new', 'read', 'replied', 'archived'];

// Enquiry lifecycle (Phase 1). Sync results move an enquiry between the first four; an employee
// moves it to under_review. Later sync results never take it out of under_review.
export const ENQUIRY_STATUSES = ['submitted', 'pending_sync', 'synced', 'sync_failed', 'under_review'];

// Phase 2 review decision (not used by Phase 1 code, kept here so records are ready for it)
export const REVIEW_DECISIONS = ['pending', 'approved', 'rejected', 'info_requested'];

const reviewSchema = new mongoose.Schema(
  {
    decision: { type: String, enum: REVIEW_DECISIONS, default: 'pending' },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    decidedAt: Date,
    reason: { type: String, trim: true, maxlength: 2000, default: '' },
    // Missing-information requests to the customer
    infoRequests: {
      type: [
        {
          _id: false,
          message: { type: String, trim: true, maxlength: 2000 },
          requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
          requestedAt: Date,
          respondedAt: Date,
        },
      ],
      default: [],
    },
    // Customer address and contact-person confirmation
    address: {
      street: { type: String, trim: true, maxlength: 200, default: '' },
      city: { type: String, trim: true, maxlength: 100, default: '' },
      state: { type: String, trim: true, maxlength: 100, default: '' },
      zip: { type: String, trim: true, maxlength: 20, default: '' },
      country: { type: String, trim: true, maxlength: 80, default: '' },
    },
    addressConfirmedAt: Date,
    contactPerson: {
      name: { type: String, trim: true, maxlength: 100, default: '' },
      email: { type: String, trim: true, lowercase: true, maxlength: 254, default: '' },
      phone: { type: String, trim: true, maxlength: 25, default: '' },
    },
    contactConfirmedAt: Date,
    // Consultation booking eligibility (set by an admin when approving the enquiry)
    meetingEligible: { type: Boolean, default: false },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema(
  {
    // Customer-facing enquiry reference, e.g. PXQ-261205-7KD2QX. Legacy messages have none.
    reference: { type: String, trim: true },
    name: { type: String, required: [true, 'Name is required'], trim: true, maxlength: 100 },
    email: {
      type: String,
      required: [true, 'Email is required'],
      lowercase: true,
      trim: true,
      maxlength: 254,
      match: [/^\S+@\S+\.\S+$/, 'Enter a valid email'],
    },
    // Contact phone (website enquiries). Legacy messages used `whatsapp` instead.
    phone: { type: String, trim: true, maxlength: 25, default: '' },
    whatsapp: {
      type: String,
      trim: true,
      maxlength: 25,
      default: '',
      match: [/^$|^\+?[0-9\s-]{7,20}$/, 'Enter a valid WhatsApp number'],
    },
    company: { type: String, trim: true, maxlength: 120, default: '' },
    country: { type: String, trim: true, maxlength: 80, default: '' },
    // Product or service the customer is interested in
    interest: { type: String, trim: true, maxlength: 120, default: '' },
    message: { type: String, required: [true, 'Message is required'], trim: true, maxlength: 5000 },
    status: { type: String, enum: MESSAGE_STATUSES, default: 'new' },
    enquiryStatus: { type: String, enum: ENQUIRY_STATUSES, default: 'submitted' },
    source: { type: String, enum: ['website_form', 'legacy'], default: 'website_form' },
    // Optional files from the visitor (ideas, product photos, specs): PDF or images kept in the
    // database and served to admins only
    attachments: {
      type: [
        {
          _id: false,
          file: { type: mongoose.Schema.Types.ObjectId, ref: 'StoredFile', required: true },
          name: { type: String, trim: true, maxlength: 200, default: '' },
          contentType: { type: String, default: '' },
          size: { type: Number, default: 0 },
        },
      ],
      default: [],
    },
    notes: { type: String, trim: true, maxlength: 2000, default: '' },
    readAt: Date,
    // Duplicate-submission protection: client Idempotency-Key and a hash of the payload
    idempotencyKey: { type: String, select: false },
    payloadHash: { type: String, select: false },
    // Customer status lookup: SHA-256 of the access token returned once at submission
    accessTokenHash: { type: String, select: false },
    // Consultation booking link token (emailed when the enquiry is approved for a meeting)
    bookingTokenHash: { type: String, select: false },
    bookingTokenIssuedAt: Date,
    // Odoo sync: id of the crm.lead created in Odoo, null until pushed
    odooId: { type: Number, default: null, index: true },
    odooSyncedAt: Date,
    odooAttempts: { type: Number, default: 0 },
    odooError: { type: String, default: '' },
    odooLastAttemptAt: Date,
    odooNextRetryAt: Date,
    // Worker lease: only one worker pushes an enquiry at a time; a crashed worker's lease expires
    odooLeaseUntil: { type: Date, select: false },
    // Attachments already sent to the lead (so a retry never sends them twice)
    odooFiles: { type: [mongoose.Schema.Types.ObjectId], default: [], select: false },
    // Lead exists but some attachments still have to be sent
    odooFilesPending: { type: Boolean, default: false },
    review: { type: reviewSchema, default: () => ({}) },
    statusUpdatedAt: Date,
    statusUpdatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    ip: { type: String, select: false },
    userAgent: { type: String, select: false },
  },
  { timestamps: true }
);

messageSchema.index({ status: 1, createdAt: -1 });
messageSchema.index({ reference: 1 }, { unique: true, partialFilterExpression: { reference: { $type: 'string' } } });
messageSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
messageSchema.index({ payloadHash: 1, createdAt: -1 });
messageSchema.index({ enquiryStatus: 1, odooNextRetryAt: 1 });

messageSchema.plugin(toJSONPlugin);

export default mongoose.model('Message', messageSchema);
