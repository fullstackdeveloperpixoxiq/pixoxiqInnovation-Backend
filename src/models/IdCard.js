import crypto from 'crypto';
import mongoose from 'mongoose';

// Issued employee ID cards. Employee details stay in Odoo; this keeps only the card's own state:
// whether it is active, its expiry, its version (a reissue makes older printed cards invalid),
// a random token for a future QR verify page, and an audit trail of admin actions.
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
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    version: { type: Number, default: 1 },
    issuedAt: { type: Date, default: Date.now },
    validUntil: { type: Date, default: null }, // null: no expiry
    revokedReason: { type: String, default: '' },
    token: { type: String, unique: true, default: () => crypto.randomBytes(12).toString('base64url') },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);

export default mongoose.model('IdCard', idCardSchema);
