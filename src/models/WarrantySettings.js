import mongoose from 'mongoose';

// Warranty periods (single document). Odoo has no warranty field, so the period lives here:
// a default for every product, plus optional per-product overrides keyed by Odoo product.product id.
// The warranty of a dispatched unit runs from its Odoo delivery date for that many months.
const overrideSchema = new mongoose.Schema(
  {
    productId: { type: Number, required: true },
    productName: { type: String, default: '' },
    months: { type: Number, min: 0, max: 240, required: true },
  },
  { _id: false }
);

const warrantySettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true },
    defaultMonths: { type: Number, min: 0, max: 240, default: 12 },
    // Units whose warranty ends within this many days are shown as "expiring soon"
    expiringDays: { type: Number, min: 1, max: 365, default: 30 },
    overrides: { type: [overrideSchema], default: [] },
  },
  { timestamps: true }
);

warrantySettingsSchema.statics.get = async function get() {
  const doc = await this.findOne({ key: 'default' });
  if (doc) return doc;
  try {
    return await this.create({ key: 'default' });
  } catch (err) {
    if (err.code !== 11000) throw err;
    return this.findOne({ key: 'default' });
  }
};

export default mongoose.model('WarrantySettings', warrantySettingsSchema);
