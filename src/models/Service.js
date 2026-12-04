import mongoose from 'mongoose';
import { trackChanges } from '../utils/changeTracker.js';
import slugify from '../utils/slugify.js';
import { toJSONPlugin } from './plugins.js';

const serviceSchema = new mongoose.Schema(
  {
    title: { type: String, required: [true, 'Service title is required'], trim: true, maxlength: 100 },
    slug: {
      type: String,
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^[a-z0-9-]+$/, 'Slug can only contain lowercase letters, numbers and dashes'],
    },
    description: { type: String, required: [true, 'Description is required'], trim: true, maxlength: 600 },
    // Longer copy shown on the service detail page for services without a custom page
    content: { type: String, trim: true, maxlength: 5000, default: '' },
    features: {
      type: [{ type: String, trim: true, maxlength: 60 }],
      default: [],
    },
    // Images of the detail page sections, in page order. An empty string = no image (placeholder).
    // Paths starting with "/" are files of the website itself (its built-in images).
    images: {
      type: [{ type: String, trim: true, maxlength: 500 }],
      default: undefined,
      validate: [(v) => !v || v.length <= 2, 'A service can have up to 2 images'],
    },
    // Name of a lucide-react icon (e.g. "Cpu", "Settings")
    icon: { type: String, trim: true, default: 'Cpu' },
    isActive: { type: Boolean, default: true },
    order: { type: Number, default: 0 },
  },
  { timestamps: true }
);

serviceSchema.index({ isActive: 1, order: 1 });

serviceSchema.pre('validate', function setSlug(next) {
  if (!this.slug && this.title) this.slug = slugify(this.title);
  this.features = (this.features || []).filter(Boolean);
  next();
});

serviceSchema.plugin(toJSONPlugin);
// The AI assistant reads this content live: any change refreshes its company data
trackChanges(serviceSchema);

export default mongoose.model('Service', serviceSchema);
