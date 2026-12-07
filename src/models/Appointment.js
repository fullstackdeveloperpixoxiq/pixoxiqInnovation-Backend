import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// Consultation booking (Phase 1B). Odoo Calendar is the source of truth: this record mirrors the
// Odoo calendar.event (status, time) and holds what Odoo does not: the enquiry it belongs to,
// idempotency / slot locks, notifications sent and the audit history.
//
// status:
//   pending    – being created in Odoo, or Odoo's answer was lost (resolved by searching Odoo)
//   requested  – created in Odoo as appointment_status "request", awaiting HR
//   confirmed  – HR approved ("booked" in Odoo)
//   rejected   – HR rejected the request
//   cancelled  – cancelled by HR (here or directly in Odoo)
//   failed     – Odoo refused it or the slot was taken; nothing remains booked
export const APPOINTMENT_STATUSES = ['pending', 'requested', 'confirmed', 'rejected', 'cancelled', 'failed'];
export const ACTIVE_STATUSES = ['pending', 'requested', 'confirmed'];

const historySchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    action: { type: String, required: true }, // created, requested, approved, rejected, rescheduled, cancelled, synced, failed, conflict, notification
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    byLabel: { type: String, default: '' }, // "customer", "HR (name)", "Odoo"
    from: { type: String, default: '' },
    to: { type: String, default: '' },
    start: Date,
    note: { type: String, maxlength: 1000, default: '' },
  },
  { _id: false }
);

const notificationSchema = new mongoose.Schema(
  {
    key: { type: String, required: true }, // e.g. requested:hr, rescheduled:customer:<iso>
    role: { type: String, enum: ['hr', 'ceo', 'customer'] },
    status: { type: String, enum: ['sending', 'sent', 'failed', 'skipped'], default: 'sending' },
    attempts: { type: Number, default: 0 },
    at: Date,
    error: { type: String, default: '' },
  },
  { _id: false }
);

const appointmentSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true }, // APT-YYMMDD-XXXXXX, also the Odoo marker
    enquiry: { type: mongoose.Schema.Types.ObjectId, ref: 'Message', required: true, index: true },
    enquiryReference: { type: String, required: true, index: true },
    customer: {
      name: { type: String, default: '' },
      email: { type: String, default: '' },
      phone: { type: String, default: '' },
      company: { type: String, default: '' },
    },
    leadId: { type: Number, required: true }, // crm.lead id (Phase 1), linked as opportunity_id
    appointmentTypeId: { type: Number, required: true },
    staffUserId: { type: Number, required: true }, // HR (res.users id)
    // Reserved block in UTC (the Odoo event's start / stop)
    start: { type: Date, required: true, index: true },
    stop: { type: Date, required: true },
    meetingMinutes: { type: Number, default: 60 }, // what the customer is told
    timeZone: { type: String, default: 'Asia/Kolkata' },
    status: { type: String, enum: APPOINTMENT_STATUSES, default: 'pending', index: true },
    reason: { type: String, maxlength: 1000, default: '' }, // rejection / cancellation reason (shown to the customer)
    source: { type: String, enum: ['website', 'chat', 'admin'], default: 'website' },
    // Odoo
    odooEventId: { type: Number, default: null, index: true },
    odooStatus: { type: String, default: '' },
    odooSyncedAt: Date,
    odooError: { type: String, default: '' },
    odooErrorKind: { type: String, default: '' },
    resolveAttempts: { type: Number, default: 0 },
    nextResolveAt: Date,
    // What the read-back of the created Odoo records showed
    verification: {
      bookingLines: { type: Number, default: 0 },
      capacityReserved: { type: Number, default: 0 },
      opportunityLinked: { type: Boolean, default: false },
      appointmentTypeLinked: { type: Boolean, default: false },
      checkedAt: Date,
    },
    // Locks: one active booking per staff slot and per enquiry (unset when no longer active)
    slotKey: { type: String },
    activeKey: { type: String },
    idempotencyKey: { type: String, select: false },
    payloadHash: { type: String, select: false },
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    decidedAt: Date,
    notifications: { type: [notificationSchema], default: [] },
    history: { type: [historySchema], default: [] },
    ip: { type: String, select: false },
  },
  { timestamps: true }
);

appointmentSchema.index({ slotKey: 1 }, { unique: true, partialFilterExpression: { slotKey: { $type: 'string' } } });
appointmentSchema.index({ activeKey: 1 }, { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } } });
appointmentSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
appointmentSchema.index({ status: 1, nextResolveAt: 1 });

appointmentSchema.plugin(toJSONPlugin);

export default mongoose.model('Appointment', appointmentSchema);
