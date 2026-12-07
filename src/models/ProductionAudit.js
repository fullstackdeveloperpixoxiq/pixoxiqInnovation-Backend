import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// Audit trail of the shop floor kiosk: sign-ins (and failures), submissions, Odoo sync attempts
// and manager actions. Never holds PINs, tokens or credentials.
const productionAuditSchema = new mongoose.Schema(
  {
    action: { type: String, required: true }, // login, login_failed, logout, submit, sync, void, pin_set, ...
    outcome: { type: String, default: 'ok' }, // ok / failed / created / linked / refused
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionEmployee', default: null },
    entry: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionEntry', default: null },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'KioskDevice', default: null },
    admin: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    detail: { type: String, maxlength: 500, default: '' },
    odooId: { type: Number, default: null },
    durationMs: Number,
    ip: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

productionAuditSchema.index({ createdAt: -1 });
productionAuditSchema.index({ entry: 1, createdAt: 1 });
productionAuditSchema.index({ employee: 1, createdAt: -1 });

productionAuditSchema.plugin(toJSONPlugin);

export default mongoose.model('ProductionAudit', productionAuditSchema);
