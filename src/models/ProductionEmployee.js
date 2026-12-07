import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// A production employee allowed to use the shop floor kiosk. Mirrors an Odoo hr.employee (no Odoo
// user account needed). The PIN is kept here only, as a scrypt hash: Odoo employee records are not
// modified by this integration.
const productionEmployeeSchema = new mongoose.Schema(
  {
    odooEmployeeId: { type: Number, required: true, unique: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    // Odoo "Badge ID" (hr.employee.barcode): what the employee types or scans at the kiosk
    badge: { type: String, trim: true, maxlength: 64, default: '' },
    department: { type: String, trim: true, maxlength: 120, default: '' },
    jobTitle: { type: String, trim: true, maxlength: 120, default: '' },
    // Still active in Odoo (archived employees cannot sign in)
    odooActive: { type: Boolean, default: true },
    // Allowed to use the kiosk (set by a production manager)
    kioskEnabled: { type: Boolean, default: false },
    pinHash: { type: String, select: false, default: '' },
    pinSetAt: Date,
    pinSetBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    failedPins: { type: Number, default: 0 },
    lockedUntil: Date,
    lastLoginAt: Date,
    odooSyncedAt: Date,
  },
  { timestamps: true }
);

productionEmployeeSchema.index({ badge: 1 });
productionEmployeeSchema.plugin(toJSONPlugin);

export default mongoose.model('ProductionEmployee', productionEmployeeSchema);
