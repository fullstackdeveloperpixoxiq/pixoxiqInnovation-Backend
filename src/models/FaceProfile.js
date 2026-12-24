import mongoose from 'mongoose';

// Kiosk face login: one employee's recorded consent and encrypted face template. No photo is kept.
// Never send a whole profile to a client: `template` and `photoHash` stay on the server.
const faceProfileSchema = new mongoose.Schema({
  odooEmployeeId: { type: Number, required: true, unique: true },
  consentAt: Date,
  consentBy: String,
  consentNote: String,
  enabled: { type: Boolean, default: true },
  template: String,
  modelVersion: String,
  photoHash: String,
  odooWriteDate: String,
  status: { type: String, default: 'pending' },
  enrolledAt: Date,
  checkedAt: Date,
});

export default mongoose.model('FaceProfile', faceProfileSchema);
