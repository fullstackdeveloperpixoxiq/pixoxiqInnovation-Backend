import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// A tablet registered by a manager to run the shop floor kiosk. Only registered devices can
// identify employees. The device token is shown once at registration and stored as a SHA-256 hash.
const kioskDeviceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    location: { type: String, trim: true, maxlength: 120, default: '' },
    tokenHash: { type: String, required: true, unique: true, select: false },
    tokenLast4: { type: String, default: '' },
    active: { type: Boolean, default: true },
    lastSeenAt: Date,
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  },
  { timestamps: true }
);

kioskDeviceSchema.plugin(toJSONPlugin);

export default mongoose.model('KioskDevice', kioskDeviceSchema);
