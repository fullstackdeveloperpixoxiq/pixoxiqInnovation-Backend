import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// One entry per Odoo CRM sync attempt of a website enquiry. Holds ids, outcome, timing and a
// redacted error only: never credentials, contact details or the enquiry text.
const enquirySyncLogSchema = new mongoose.Schema(
  {
    enquiry: { type: mongoose.Schema.Types.ObjectId, ref: 'Message', required: true },
    reference: { type: String, default: '' },
    attempt: { type: Number, required: true },
    // created: new lead / linked: a lead from an earlier lost response was found / failed
    outcome: { type: String, enum: ['created', 'linked', 'failed'], required: true },
    trigger: { type: String, enum: ['submit', 'auto', 'manual'], default: 'auto' },
    admin: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    leadId: { type: Number, default: null },
    // auth / access / timeout / unavailable / not_configured / validation / unknown
    errorKind: { type: String, default: '' },
    error: { type: String, maxlength: 500, default: '' },
    nextRetryAt: Date,
    durationMs: Number,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

enquirySyncLogSchema.index({ enquiry: 1, createdAt: -1 });
enquirySyncLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 400 * 24 * 60 * 60 });

enquirySyncLogSchema.plugin(toJSONPlugin);

export default mongoose.model('EnquirySyncLog', enquirySyncLogSchema);
