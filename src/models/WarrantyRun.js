import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// One set of warranty IDs created together (same product, batch and shipment). The IDs themselves
// are WarrantyUnit documents. Product details are copied and the warranty period is set at creation, so a
// later change to the product does not change the warranty of pieces already labelled.
const warrantyRunSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    productName: { type: String, required: true },
    sku: { type: String, default: '' },
    batchNo: { type: String, trim: true, maxlength: [60, 'Batch number is too long'], default: '' },
    quantity: { type: Number, required: true },
    warranty: {
      period: { type: Number, required: true },
      unit: { type: String, enum: ['days', 'months', 'years'], required: true },
    },
    // Calendar date in India, "YYYY-MM-DD"
    dispatchDate: { type: String, default: null },
    // Shown as "Customer": who the shipment was sold to (a dealer, a shop or a company)
    dealer: { type: String, trim: true, maxlength: [150, 'Customer name is too long'], default: '' },
    referenceNo: { type: String, trim: true, maxlength: [60, 'Invoice / PO number is too long'], default: '' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    createdByName: { type: String, default: '' },
  },
  { timestamps: true }
);

warrantyRunSchema.index({ createdAt: -1 });

warrantyRunSchema.plugin(toJSONPlugin);

export default mongoose.model('WarrantyRun', warrantyRunSchema);
