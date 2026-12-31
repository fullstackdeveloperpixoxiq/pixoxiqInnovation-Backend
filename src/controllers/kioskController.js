import crypto from 'crypto';
import mongoose from 'mongoose';
import KioskDevice from '../models/KioskDevice.js';
import KioskSession from '../models/KioskSession.js';
import ProductionEmployee from '../models/ProductionEmployee.js';
import ProductionEntry from '../models/ProductionEntry.js';
import ProductionSettings from '../models/ProductionSettings.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import { audit, reportedTotals, slotOf } from '../services/production.js';
import { createEntry, kioskView, loadTasks } from '../services/productionEntries.js';
import { validIdempotencyKey } from '../services/enquiryValidation.js';
import { faceServiceUrl } from '../services/faceService.js';
import { loadModels } from '../face/engine.js';
import { acceptServiceResult, createChallenge, recognizeEmployee, serviceTemplates } from '../services/faceLogin.js';
import { finishAnnouncement, nextAnnouncement, runMonitorIfDue } from '../services/productionMonitor.js';
import { encryptSecret, isEncryptionConfigured } from '../ai/crypto.js';

// Shop floor kiosk (tablet) API. Every call needs a registered device token; everything after
// sign-in needs the employee's kiosk session too.

const MAX_FAILED_PINS = 5;
const LOCK_MINUTES = 15;
const SESSION_MAX_MINUTES = 60;

export const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

// ---------- PIN hashing (scrypt) ----------

export const hashPin = (pin) => {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(pin), salt, 32);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
};
const DUMMY_HASH = hashPin('not-a-real-pin');
export const verifyPin = (pin, stored) => {
  const [, salt, key] = String(stored || DUMMY_HASH).split('$');
  const expected = Buffer.from(key || '', 'base64');
  const actual = crypto.scryptSync(String(pin ?? ''), Buffer.from(salt || '', 'base64'), 32);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual) && Boolean(stored);
};

// ---------- Middleware ----------

export const requireDevice = asyncHandler(async (req, res, next) => {
  const token = req.get('X-Kiosk-Device') || '';
  if (!token || token.length > 200) throw ApiError.unauthorized('This tablet is not registered as a kiosk');
  const device = await KioskDevice.findOne({ tokenHash: sha256(token), active: true });
  if (!device) throw ApiError.unauthorized('This tablet is not registered as a kiosk');
  const settings = await ProductionSettings.get();
  if (!settings.enabled) throw new ApiError(503, 'The production kiosk is turned off. Please ask your manager.');
  if (!device.lastSeenAt || Date.now() - device.lastSeenAt.getTime() > 60 * 1000) {
    KioskDevice.updateOne({ _id: device._id }, { $set: { lastSeenAt: new Date() } }).catch(() => {});
    // Tablets registered before codes could be copied again: keep an encrypted copy on their next visit
    if (isEncryptionConfigured()) KioskDevice.updateOne({ _id: device._id, tokenEnc: { $in: [null, ''] } }, { $set: { tokenEnc: encryptSecret(token) } }).catch(() => {});
  }
  req.device = device;
  req.kioskSettings = settings;
  next();
});

export const requireKioskSession = asyncHandler(async (req, res, next) => {
  const token = req.get('X-Kiosk-Session') || '';
  const now = new Date();
  const session = token
    ? await KioskSession.findOne({ tokenHash: sha256(token), device: req.device._id, endedAt: null, idleUntil: { $gt: now }, expiresAt: { $gt: now } })
    : null;
  if (!session) throw Object.assign(ApiError.unauthorized('You were signed out. Please sign in again.'), { code: 'session_expired' });
  const employee = await ProductionEmployee.findById(session.employee);
  if (!employee?.kioskEnabled || !employee.odooActive) throw ApiError.unauthorized('You were signed out. Please sign in again.');
  // Sliding idle timeout
  const idleUntil = new Date(Math.min(now.getTime() + req.kioskSettings.idleMinutes * 60 * 1000, session.expiresAt.getTime()));
  await KioskSession.updateOne({ _id: session._id }, { $set: { idleUntil } });
  req.kioskSession = session;
  req.employee = employee;
  res.set('Cache-Control', 'no-store');
  next();
});

// ---------- Handlers ----------

const faceLoginOn = (req) => req.kioskSettings.faceLogin && isEncryptionConfigured();

// Shared by PIN and face sign-in
const startSession = async (req, res, employee, detail, durationMs) => {
  // One active session per device: signing in ends the previous employee's session on this tablet
  await KioskSession.updateMany({ device: req.device._id, endedAt: null }, { $set: { endedAt: new Date() } });
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  await KioskSession.create({
    tokenHash: sha256(token),
    employee: employee._id,
    device: req.device._id,
    idleUntil: new Date(now + req.kioskSettings.idleMinutes * 60 * 1000),
    expiresAt: new Date(now + SESSION_MAX_MINUTES * 60 * 1000),
  });
  await ProductionEmployee.updateOne({ _id: employee._id }, { $set: { failedPins: 0, lockedUntil: null, lastLoginAt: new Date() } });
  await audit({ device: req.device._id, ip: req.ip, action: 'login', employee: employee._id, detail, durationMs });
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    data: { sessionToken: token, employee: { name: employee.name, firstName: employee.name.split(/\s+/)[0] }, idleSeconds: req.kioskSettings.idleMinutes * 60 },
  });
};

export const getDevice = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { name: req.device.name, requirePin: req.kioskSettings.requirePin, faceLogin: faceLoginOn(req), faceService: faceServiceUrl(), voiceAlerts: req.kioskSettings.monitor.enabled && req.kioskSettings.voice.enabled, idleSeconds: req.kioskSettings.idleMinutes * 60 } });
  if (faceLoginOn(req) && !faceServiceUrl()) loadModels().catch((err) => console.error('[face] models not loaded:', err.message));
  // A kiosk was opened: refresh attendance and assignments, without making the tablet wait
  runMonitorIfDue(60 * 1000).catch((err) => console.error('[monitor] failed:', err.message));
});

// Spoken reminders: the tablet asks for the next one while nobody is using it
export const takeAnnouncement = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await nextAnnouncement(req.device._id) });
});

export const reportAnnouncement = asyncHandler(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw ApiError.notFound('Announcement not found');
  const accepted = await finishAnnouncement(req.device._id, req.params.id, req.body);
  res.json({ success: true, data: { accepted } });
});

const WRONG = 'Employee ID or PIN is not correct';

export const identify = asyncHandler(async (req, res) => {
  const badge = String(req.body.employeeId ?? '').trim();
  const pin = String(req.body.pin ?? '');
  if (!badge || badge.length > 64) throw ApiError.badRequest('Enter your employee ID');
  const { requirePin } = req.kioskSettings;
  if (requirePin && !/^\d{4,8}$/.test(pin)) throw ApiError.badRequest('Enter your PIN (4 to 8 digits)');

  const employee = await ProductionEmployee.findOne({ badge }).select('+pinHash');
  const base = { device: req.device._id, ip: req.ip };
  if (!employee || !employee.kioskEnabled || !employee.odooActive) {
    if (requirePin) verifyPin(pin, null); // same work as a real check (timing)
    await audit({ ...base, action: 'login_failed', outcome: 'failed', detail: 'unknown or disabled employee ID' });
    throw ApiError.unauthorized(WRONG);
  }
  if (employee.lockedUntil && employee.lockedUntil > new Date()) {
    const minutes = Math.ceil((employee.lockedUntil - Date.now()) / 60000);
    await audit({ ...base, action: 'login_failed', outcome: 'locked', employee: employee._id });
    throw new ApiError(423, `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'} or ask your manager.`);
  }
  if (requirePin) {
    if (!employee.pinHash) {
      await audit({ ...base, action: 'login_failed', outcome: 'failed', employee: employee._id, detail: 'no PIN set' });
      throw ApiError.unauthorized('Your PIN has not been set up yet. Please ask your manager.');
    }
    if (!verifyPin(pin, employee.pinHash)) {
      // Atomic count, so parallel guesses cannot get around the limit
      const counted = await ProductionEmployee.findOneAndUpdate({ _id: employee._id }, { $inc: { failedPins: 1 } }, { new: true });
      const failed = counted.failedPins;
      const lock = failed >= MAX_FAILED_PINS;
      if (lock) {
        await ProductionEmployee.updateOne({ _id: employee._id }, { $set: { failedPins: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60 * 1000) } });
      }
      await audit({ ...base, action: 'login_failed', outcome: lock ? 'locked' : 'failed', employee: employee._id, detail: `wrong PIN (${failed}/${MAX_FAILED_PINS})` });
      throw ApiError.unauthorized(lock ? `Too many wrong PINs. Locked for ${LOCK_MINUTES} minutes.` : WRONG);
    }
  }

  await startSession(req, res, employee, 'PIN');
});

export const faceChallenge = asyncHandler(async (req, res) => {
  if (!faceLoginOn(req)) throw new ApiError(503, 'Face login is turned off. Please use your employee ID and PIN.');
  // The server may have restarted since the tablet opened the kiosk
  if (!faceServiceUrl()) loadModels().catch((err) => console.error('[face] models not loaded:', err.message));
  res.json({ success: true, data: await createChallenge(req.device._id) });
});

export const faceIdentify = asyncHandler(async (req, res) => {
  if (!faceLoginOn(req)) throw new ApiError(503, 'Face login is turned off. Please use your employee ID and PIN.');
  // Pictures stay in the factory network once the service there is set up
  if (faceServiceUrl()) throw new ApiError(409, 'Face login was updated. Please reload this page.');
  const started = Date.now();
  const { employee, score } = await recognizeEmployee({ deviceId: req.device._id, challengeId: req.body.challengeId, frames: req.body.frames, ip: req.ip });
  await startSession(req, res, employee, `face (match ${score.toFixed(2)})`, tabletMs(req) + Date.now() - started);
});

// Milliseconds from the first good camera picture until the tablet sent this request
const tabletMs = (req) => Math.min(Math.max(Math.round(Number(req.body.elapsedMs)) || 0, 0), 120000);

export const faceVerify = asyncHandler(async (req, res) => {
  if (!faceLoginOn(req) || !faceServiceUrl()) throw new ApiError(503, 'Face login is turned off. Please use your employee ID and PIN.');
  const started = Date.now();
  const { employee, score, ms = {}, recheck } = await acceptServiceResult({ deviceId: req.device._id, challengeId: req.body.challengeId, result: req.body.result, ip: req.ip });
  const steps = ['detect', 'live', 'embed', 'match', 'total'].map((k) => `${k} ${ms[k]}`).join(', ');
  await startSession(req, res, employee, `face (match ${score.toFixed(2)}; service ms: ${steps})`, tabletMs(req) + Date.now() - started);
  recheck?.().catch((err) => console.error('[face] Odoo check failed:', err.message));
});

export const faceTemplates = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await serviceTemplates(req.query.version) });
});

export const logout = asyncHandler(async (req, res) => {
  await KioskSession.updateOne({ _id: req.kioskSession._id }, { $set: { endedAt: new Date() } });
  await audit({ action: 'logout', employee: req.employee._id, device: req.device._id, ip: req.ip });
  res.json({ success: true, message: 'Signed out' });
});

export const getTasks = asyncHandler(async (req, res) => {
  const { tasks, stale } = await loadTasks(req.employee.odooEmployeeId);
  const ids = tasks.map((t) => t.workorderId);
  const { day, hourKey } = slotOf();
  const [totals, mine] = await Promise.all([
    reportedTotals(ids),
    ProductionEntry.find({ employee: req.employee._id, day, status: { $ne: 'voided' } }).select('workorderId quantity hourKey reference status').lean(),
  ]);
  res.json({
    success: true,
    stale,
    data: tasks.map((t) => {
      const reported = totals.get(t.workorderId) || 0;
      const myEntries = mine.filter((e) => e.workorderId === t.workorderId);
      const thisHour = myEntries.find((e) => e.hourKey === hourKey);
      return {
        workorderId: t.workorderId,
        task: t.operation.name || t.workorderName,
        workorder: t.workorderName,
        order: t.production.name,
        product: t.product.name,
        workcenter: t.workcenter.name,
        uom: t.uom || 'Units',
        target: t.qtyToProduce,
        reported,
        left: Math.max(t.qtyToProduce - reported, 0),
        myToday: myEntries.reduce((s, e) => s + e.quantity, 0),
        thisHour: thisHour ? { quantity: thisHour.quantity, reference: thisHour.reference, status: thisHour.status } : null,
        inProgress: t.state === 'progress',
      };
    }),
  });
});

export const submitEntry = asyncHandler(async (req, res) => {
  const idempotencyKey = validIdempotencyKey(req.get('Idempotency-Key'));
  if (!idempotencyKey) throw ApiError.badRequest('Missing submission key. Please reload the kiosk.');
  const { entry, duplicate, sync } = await createEntry({
    employee: req.employee,
    workorderId: req.body.workorderId,
    quantity: req.body.quantity,
    source: 'kiosk',
    device: req.device._id,
    idempotencyKey,
    ip: req.ip,
  });
  const synced = entry.status === 'synced';
  res.status(duplicate ? 200 : synced ? 201 : 202).json({
    success: true,
    duplicate,
    // Only "synced" means Odoo confirmed it
    message: synced
      ? 'Saved and confirmed in Odoo'
      : entry.status === 'failed'
        ? 'Saved on the kiosk, but Odoo refused it. Your manager has been notified to fix it.'
        : 'Saved on the kiosk. Odoo has not confirmed it yet; it will be sent again automatically.',
    data: { ...kioskView(entry), confirmed: synced, syncError: sync && !sync.ok ? sync.errorKind : undefined },
  });
});

export const myHistory = asyncHandler(async (req, res) => {
  const { day } = slotOf();
  const entries = await ProductionEntry.find({ employee: req.employee._id, day }).sort('-createdAt').limit(50);
  res.json({ success: true, data: entries.map(kioskView) });
});
