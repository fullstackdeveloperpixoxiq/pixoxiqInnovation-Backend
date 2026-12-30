import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// One hourly production quantity report: employee + work order + quantity. Saved before anything
// is sent to Odoo, so it is never lost; `status` says whether Odoo confirmed it.
//   pending: waiting to be sent (or retrying after a temporary error)
//   synced:  Odoo confirmed the time record (mrp.workcenter.productivity) with the employee, and
//            the quantity is in the work order's quantity done
//   failed:  Odoo refused it (permissions, validation, attempts used up): needs a manager
//   voided:  cancelled by a manager (kept for the audit trail)
export const ENTRY_STATUSES = ['pending', 'synced', 'failed', 'voided'];

const productionEntrySchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true }, // PRD-YYMMDD-XXXXXX
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionEmployee', required: true },
    odooEmployeeId: { type: Number, required: true },
    employeeName: { type: String, default: '' },
    workorderId: { type: Number, required: true },
    workorderName: { type: String, default: '' },
    productionId: { type: Number, default: null },
    productionName: { type: String, default: '' },
    workcenterId: { type: Number, default: null },
    workcenterName: { type: String, default: '' },
    operationName: { type: String, default: '' },
    productId: { type: Number, default: null },
    productName: { type: String, default: '' },
    uom: { type: String, default: '' },
    quantity: { type: Number, required: true, min: 0 },
    // Hour the quantity belongs to (factory time zone), e.g. 2026-12-05T14
    hourKey: { type: String, required: true },
    day: { type: String, required: true }, // 2026-12-05
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    // One report per employee, work order and hour: "<employee>|<workorder>|<hourKey>".
    // Cleared when voided, so a corrected report can be made.
    slotKey: { type: String, default: null },
    idempotencyKey: { type: String, select: false },
    payloadHash: { type: String, select: false },
    status: { type: String, enum: ENTRY_STATUSES, default: 'pending' },
    source: { type: String, enum: ['kiosk', 'manager'], default: 'kiosk' },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'KioskDevice', default: null },
    // Manager entries on behalf of an employee: who approved it and why
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    reason: { type: String, trim: true, maxlength: 500, default: '' },
    voidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    voidedAt: Date,
    voidReason: { type: String, trim: true, maxlength: 500, default: '' },
    odoo: {
      productivityId: { type: Number, default: null },
      // How much of this report is in the work order's quantity done in Odoo (null = never added)
      qtyCounted: { type: Number, default: null },
      // Quantity done before / after a write Odoo has not confirmed yet (null = nothing open)
      qtyFrom: { type: Number, default: null },
      qtyTo: { type: Number, default: null },
      attempts: { type: Number, default: 0 },
      lastAttemptAt: Date,
      nextRetryAt: Date,
      leaseUntil: Date,
      lastError: { type: String, maxlength: 500, default: '' },
      errorKind: { type: String, default: '' },
      syncedAt: Date,
    },
    ip: { type: String, select: false },
  },
  { timestamps: true }
);

productionEntrySchema.index({ slotKey: 1 }, { unique: true, partialFilterExpression: { slotKey: { $type: 'string' } } });
productionEntrySchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
productionEntrySchema.index({ day: 1, employee: 1 });
productionEntrySchema.index({ workorderId: 1, status: 1 });
productionEntrySchema.index({ status: 1, 'odoo.nextRetryAt': 1 });
productionEntrySchema.index({ createdAt: -1 });

productionEntrySchema.plugin(toJSONPlugin);

export default mongoose.model('ProductionEntry', productionEntrySchema);
