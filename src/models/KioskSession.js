import mongoose from 'mongoose';

// An employee signed in at a kiosk. Bound to one device; ends on logout, after the idle timeout
// (sliding) or the absolute limit, whichever comes first. Expired sessions are removed by TTL.
const kioskSessionSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductionEmployee', required: true },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'KioskDevice', required: true },
    idleUntil: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    endedAt: Date,
  },
  { timestamps: true }
);

kioskSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

export default mongoose.model('KioskSession', kioskSessionSchema);
