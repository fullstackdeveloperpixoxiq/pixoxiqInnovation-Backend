import mongoose from 'mongoose';

// Shop floor kiosk settings (single document), managed by production managers.
const productionSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true },
    // Kiosk feature switch: off until a manager turns it on
    enabled: { type: Boolean, default: false },
    // Employees confirm their identity with a PIN after entering their employee ID
    requirePin: { type: Boolean, default: true },
    // Sign the employee out after this many minutes without activity (1-30)
    idleMinutes: { type: Number, min: 1, max: 30, default: 3 },
    // Largest quantity accepted in one hourly report
    maxQuantityPerEntry: { type: Number, min: 1, max: 1000000, default: 10000 },
    // Odoo time record of a report: "marker" = zero duration (attribution and quantity only,
    // no effect on work order duration or labour cost); "period" = from the start of the hour
    // (or the employee's previous report in that hour) to the submission time
    timeMode: { type: String, enum: ['marker', 'period'], default: 'marker' },
  },
  { timestamps: true }
);

productionSettingsSchema.statics.get = async function get() {
  const doc = await this.findOne({ key: 'default' });
  if (doc) return doc;
  try {
    return await this.create({ key: 'default' });
  } catch (err) {
    if (err.code !== 11000) throw err;
    return this.findOne({ key: 'default' });
  }
};

export default mongoose.model('ProductionSettings', productionSettingsSchema);
