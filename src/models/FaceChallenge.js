import mongoose from 'mongoose';

// One-time code for one face sign-in on one tablet. Deleted when used; unused ones are removed by TTL.
const faceChallengeSchema = new mongoose.Schema({
  _id: String,
  device: { type: mongoose.Schema.Types.ObjectId, ref: 'KioskDevice', required: true },
  expiresAt: { type: Date, required: true },
});

faceChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('FaceChallenge', faceChallengeSchema);
