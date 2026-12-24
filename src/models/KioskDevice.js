import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// A tablet registered by a manager to run the shop floor kiosk. Only registered devices can
// identify employees. The token is checked by its SHA-256 hash; tokenEnc is an AES-256-GCM copy so
// that managers can copy the code again later.
const kioskDeviceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    location: { type: String, trim: true, maxlength: 120, default: '' },
    tokenHash: { type: String, required: true, unique: true, select: false },
    tokenEnc: { type: String, default: '', select: false },
    tokenLast4: { type: String, default: '' },
    active: { type: Boolean, default: true },
    lastSeenAt: Date,
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  },
  { timestamps: true }
);

kioskDeviceSchema.plugin(toJSONPlugin);

export default mongoose.model('KioskDevice', kioskDeviceSchema);
