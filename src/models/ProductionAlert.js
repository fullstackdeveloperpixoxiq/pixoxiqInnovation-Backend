import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// "This present employee has not reported a quantity for this assigned work order in this shift."
// One document per employee + work order + shift (`key`), so repeated monitoring cycles, several
// tablets and several servers all work on the same alert.
//   open:     still missing
//   resolved: a report was received
//   closed:   no longer expected (left, assignment changed, order finished...), see closeReason
//   missed:   the shift ended without a report
export const ALERT_STATUSES = ['open', 'resolved', 'closed', 'missed'];

const productionAlertSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    periodKey: { type: String, required: true },
    day: { type: String, required: true },
    shift: { type: String, default: '' },
    periodStart: { type: Date, required: true },
    status: { type: String, enum: ALERT_STATUSES, default: 'open' },
    closeReason: { type: String, default: '' },
    odooEmployeeId: { type: Number, required: true },
    employeeName: { type: String, default: '' },
    badge: { type: String, default: '' },
    workorderId: { type: Number, required: true },
    workorderName: { type: String, default: '' },
    productionName: { type: String, default: '' },
    productId: { type: Number, default: null },
    productName: { type: String, default: '' },
    uom: { type: String, default: '' },
    target: { type: Number, default: null },
    // Reported quantity once resolved (0 is a real report; null = nothing reported)
    quantity: { type: Number, default: null },
    resolvedAt: Date,
    voice: {
      count: { type: Number, default: 0 },
      failures: { type: Number, default: 0 },
      nextAt: { type: Date, default: Date.now },
      // Set while a tablet is speaking; only that tablet's answer is accepted
      token: { type: String, default: null },
      lastSpokenAt: Date,
      device: { type: mongoose.Schema.Types.ObjectId, ref: 'KioskDevice', default: null },
    },
    notify: {
      status: { type: String, enum: ['pending', 'sent', 'failed'], default: 'pending' },
      attempts: { type: Number, default: 0 },
      sentTo: { type: [Number], default: [] }, // Odoo user ids
      sentAt: Date,
      lastError: { type: String, maxlength: 300, default: '' },
    },
  },
  { timestamps: true }
);

productionAlertSchema.index({ status: 1, periodKey: 1, 'voice.nextAt': 1 });
productionAlertSchema.index({ day: 1 });
productionAlertSchema.plugin(toJSONPlugin);

export default mongoose.model('ProductionAlert', productionAlertSchema);
