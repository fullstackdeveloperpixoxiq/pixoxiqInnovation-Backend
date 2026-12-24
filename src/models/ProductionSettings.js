import mongoose from 'mongoose';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// Shop floor kiosk settings (single document), managed by production managers.
const productionSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true },
    // Kiosk feature switch: off until a manager turns it on
    enabled: { type: Boolean, default: false },
    // Employees confirm their identity with a PIN after entering their employee ID
    requirePin: { type: Boolean, default: true },
    // Employees with recorded consent can sign in with their face (ID + PIN always stays available)
    faceLogin: { type: Boolean, default: false },
    // Sign the employee out after this many minutes without activity (1-30)
    idleMinutes: { type: Number, min: 1, max: 30, default: 3 },
    // Largest quantity accepted in one hourly report
    maxQuantityPerEntry: { type: Number, min: 1, max: 1000000, default: 10000 },
    // Odoo time record of a report: "marker" = zero duration (attribution and quantity only,
    // no effect on work order duration or labour cost); "period" = from the start of the hour
    // (or the employee's previous report in that hour) to the submission time
    timeMode: { type: String, enum: ['marker', 'period'], default: 'marker' },
    // Missing-report monitoring (services/productionMonitor.js): off until a manager turns it on
    monitor: {
      enabled: { type: Boolean, default: false },
      intervalMinutes: { type: Number, min: 1, max: 60, default: 5 },
      // A report is expected this long after the shift start or the check-in, whichever is later
      graceMinutes: { type: Number, min: 0, max: 600, default: 60 },
      // Factory time zone; an end at or before the start means the next day.
      // Default: the "Production Working Hrs" calendars in PIXOXIQ's Odoo
      shifts: {
        type: [{ _id: false, name: { type: String, required: true, trim: true, maxlength: 30 }, start: { type: String, required: true, match: HHMM }, end: { type: String, required: true, match: HHMM } }],
        default: [{ name: 'Day', start: '08:00', end: '17:00' }],
      },
      // Odoo users (res.users ids) who get the emails. Empty = dashboard only, nobody is assumed
      managerUserIds: { type: [Number], default: [] },
    },
    // Spoken reminders on the kiosk tablets
    voice: {
      enabled: { type: Boolean, default: false },
      volume: { type: Number, min: 0, max: 100, default: 80 },
      lang: { type: String, trim: true, match: /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, default: 'en-IN' },
      template: { type: String, trim: true, maxlength: 300, match: /\{employee\}/, default: 'Attention. {employee}, {product} production quantity has not been entered.' },
      repeatMinutes: { type: Number, min: 1, max: 240, default: 15 },
      maxRepeats: { type: Number, min: 1, max: 20, default: 3 },
    },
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
