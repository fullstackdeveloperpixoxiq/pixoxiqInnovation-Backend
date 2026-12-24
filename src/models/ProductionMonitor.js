import mongoose from 'mongoose';

// State of the production monitor (single document). `snapshot` is the latest result only and is
// overwritten every cycle: Odoo stays the only place where attendance is recorded.
const productionMonitorSchema = new mongoose.Schema({
  key: { type: String, default: 'default', unique: true },
  leaseUntil: { type: Date, default: null },
  lastAttemptAt: Date,
  lastSuccessAt: Date,
  lastError: { type: String, default: '' },
  snapshot: { type: mongoose.Schema.Types.Mixed, default: null },
});

export default mongoose.model('ProductionMonitor', productionMonitorSchema);
