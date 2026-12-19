import crypto from 'crypto';
import mongoose from 'mongoose';

// ID card switch per employee. Employee details stay in Odoo; a record is made the first time an
// admin changes the switch (no record = active). Also keeps a random token for a future QR verify
// page and an audit trail of who switched the card. version, issuedAt, revokedReason and the
// 'issued', 'reissued' and 'expiry' actions are no longer written; kept for older records.
const historySchema = new mongoose.Schema(
  {
    action: { type: String, enum: ['issued', 'revoked', 'reactivated', 'reissued', 'expiry'], required: true },
    reason: { type: String, default: '', maxlength: 300 },
    by: { type: String, default: '' }, // admin name at the time
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const idCardSchema = new mongoose.Schema(
  {
    odooEmployeeId: { type: Number, required: true, unique: true },
    employeeName: { type: String, default: '' }, // for the audit trail if the employee is later deleted in Odoo
    status: { type: String, enum: ['active', 'revoked'], default: 'active' }, // revoked = "Inactive" in the admin panel
    version: { type: Number, default: 1 },
    issuedAt: { type: Date, default: Date.now },
    revokedReason: { type: String, default: '' },
    token: { type: String, unique: true, default: () => crypto.randomBytes(12).toString('base64url') },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);

export default mongoose.model('IdCard', idCardSchema);
