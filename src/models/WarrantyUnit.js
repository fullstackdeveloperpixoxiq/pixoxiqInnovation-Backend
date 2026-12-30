import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// Every change to a warranty after the ID was created
const eventSchema = new mongoose.Schema(
  {
    action: { type: String, enum: ['started', 'corrected', 'cancelled'], required: true },
    at: { type: Date, default: Date.now },
    byName: { type: String, default: '' },
    saleDate: { type: String, default: null }, // sale date after the change
    previousSaleDate: { type: String, default: null },
    reason: { type: String, default: '' },
  },
  { _id: false }
);

// One physical product piece with its own warranty ID (printed as a QR on the piece and its card).
// Dates are calendar dates in India stored as "YYYY-MM-DD", so they compare and sort as text.
// The status (not started / in / out of warranty) is never stored: it follows from warrantyEnd and
// today's date (see modules/warrantyUnits/warrantyDates.js).
const warrantyUnitSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true }, // "PX-7K4M-92QD"
    run: { type: mongoose.Schema.Types.ObjectId, ref: 'WarrantyRun', required: true, index: true },
    // Copied from the run, so lists can be searched without a join
    productName: { type: String, required: true },
    sku: { type: String, default: '' },
    batchNo: { type: String, default: '' },
    warranty: {
      period: { type: Number, required: true },
      unit: { type: String, enum: ['days', 'months', 'years'], required: true },
    },
    dispatchDate: { type: String, default: null },
    dealer: { type: String, default: '' }, // shown as "Customer" of the shipment
    referenceNo: { type: String, default: '' }, // invoice / PO number of the shipment

    // Set when the warranty is started at the sale
    saleDate: { type: String, default: null },
    warrantyEnd: { type: String, default: null }, // last day covered
    customerName: { type: String, default: '' },
    customerPhone: { type: String, default: '' },
    invoiceNo: { type: String, default: '' },
    startedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    startedByName: { type: String, default: '' },
    startedAt: { type: Date, default: null },
    history: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

warrantyUnitSchema.index({ warrantyEnd: 1 });
warrantyUnitSchema.index({ startedBy: 1, startedAt: -1 });

warrantyUnitSchema.plugin(toJSONPlugin);

export default mongoose.model('WarrantyUnit', warrantyUnitSchema);
