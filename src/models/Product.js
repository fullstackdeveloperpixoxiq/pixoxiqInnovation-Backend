import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// Company product catalogue. Managed by admins; the sales team picks from the active ones
// when recording a client enquiry.
const productSchema = new mongoose.Schema(
  {
    name: { type: String, required: [true, 'Product name is required'], trim: true, maxlength: 150, unique: true },
    sku: { type: String, trim: true, maxlength: 60, default: '' },
    description: { type: String, trim: true, maxlength: 2000, default: '' },
    price: { type: Number, min: [0, 'Price cannot be negative'], default: 0 },
    isActive: { type: Boolean, default: true },
    order: { type: Number, default: 0 },
  },
  { timestamps: true }
);

productSchema.index({ isActive: 1, order: 1 });

productSchema.plugin(toJSONPlugin);

export default mongoose.model('Product', productSchema);
