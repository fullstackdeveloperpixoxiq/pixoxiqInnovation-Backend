import crypto from 'crypto';
import mongoose from 'mongoose';
import KioskDevice from '../models/KioskDevice.js';
import KioskSession from '../models/KioskSession.js';
import ProductionEmployee from '../models/ProductionEmployee.js';
import ProductionEntry, { ENTRY_STATUSES } from '../models/ProductionEntry.js';
import ProductionAudit from '../models/ProductionAudit.js';
import ProductionSettings from '../models/ProductionSettings.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import { isOdooEnabled, odooRecordUrl } from '../services/odoo.js';
import { audit, openWorkorders, reportedTotals, slotOf, syncEmployeesFromOdoo, syncEntry, safeError, removeQuantity } from '../services/production.js';
import { createEntry } from '../services/productionEntries.js';
import { alertHistory, listOdooManagers, monitorView, openAlertCount, runMonitor } from '../services/productionMonitor.js';
import { decryptSecret, encryptSecret, isEncryptionConfigured } from '../ai/crypto.js';
import { hashPin, sha256 } from './kioskController.js';

// Production manager API (roles: superadmin, admin, production).

const isId = (v) => mongoose.isValidObjectId(v);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// ---------- Dashboard ----------

export const overview = asyncHandler(async (req, res) => {
  const day = DAY.test(req.query.day || '') ? req.query.day : slotOf().day;
  const match = { day, status: { $ne: 'voided' } };
  const [byEmployee, byTask, byHour, statusCounts, openIssues] = await Promise.all([
    ProductionEntry.aggregate([
      { $match: match },
      { $group: { _id: '$employee', name: { $first: '$employeeName' }, quantity: { $sum: '$quantity' }, reports: { $sum: 1 }, tasks: { $addToSet: '$workorderName' }, last: { $max: '$createdAt' } } },
      { $sort: { quantity: -1 } },
    ]),
    ProductionEntry.aggregate([
      { $match: match },
      {
        $group: {
          _id: '$workorderId',
          workorder: { $first: '$workorderName' },
          order: { $first: '$productionName' },
          product: { $first: '$productName' },
          workcenter: { $first: '$workcenterName' },
          uom: { $first: '$uom' },
          quantity: { $sum: '$quantity' },
          employees: { $addToSet: '$employeeName' },
        },
      },
      { $sort: { quantity: -1 } },
    ]),
    ProductionEntry.aggregate([{ $match: match }, { $group: { _id: '$hourKey', quantity: { $sum: '$quantity' }, reports: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    ProductionEntry.aggregate([{ $match: { day } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    ProductionEntry.countDocuments({ status: { $in: ['pending', 'failed'] } }),
  ]);

  // Live Odoo work orders with what has been reported on them (all days)
  let workorders = [];
  let odooError = '';
  if (isOdooEnabled()) {
    try {
      const open = await openWorkorders();
      const totals = await reportedTotals(open.map((w) => w.workorderId));
      const names = new Map((await ProductionEmployee.find({}).select('odooEmployeeId name kioskEnabled').lean()).map((e) => [e.odooEmployeeId, e]));
      workorders = open.map((w) => ({
        workorderId: w.workorderId,
        workorder: w.workorderName,
        order: w.production.name,
        product: w.product.name,
        workcenter: w.workcenter.name,
        operation: w.operation.name,
        state: w.state,
        uom: w.uom,
        target: w.qtyToProduce,
        doneInOdoo: w.qtyDoneInOdoo,
        reported: totals.get(w.workorderId) || 0,
        allEmployees: w.allEmployees,
        employees: w.allowedEmployeeIds.map((id) => names.get(id)?.name || `#${id}`),
        odooUrl: odooRecordUrl('mrp.workorder', w.workorderId),
      }));
    } catch (err) {
      odooError = safeError(err);
    }
  } else odooError = 'Odoo is not configured';

  res.json({
    success: true,
    data: {
      day,
      totals: {
        quantity: byEmployee.reduce((s, e) => s + e.quantity, 0),
        reports: byEmployee.reduce((s, e) => s + e.reports, 0),
        employees: byEmployee.length,
        ...Object.fromEntries(ENTRY_STATUSES.map((s) => [s, statusCounts.find((c) => c._id === s)?.count || 0])),
        openIssues,
      },
      byEmployee: byEmployee.map(({ _id, ...r }) => ({ employeeId: String(_id), ...r })),
      byTask: byTask.map(({ _id, ...r }) => ({ workorderId: _id, ...r })),
      byHour: byHour.map((h) => ({ hour: h._id.slice(11), quantity: h.quantity, reports: h.reports })),
      workorders,
      odooError,
    },
  });
});

// ---------- Entries ----------

export const listEntries = asyncHandler(async (req, res) => {
  const filter = {};
  if (ENTRY_STATUSES.includes(req.query.status)) filter.status = req.query.status;
  if (req.query.status === 'issues') filter.status = { $in: ['pending', 'failed'] };
  if (isId(req.query.employee)) filter.employee = req.query.employee;
  if (Number(req.query.workorderId)) filter.workorderId = Number(req.query.workorderId);
  if (DAY.test(req.query.day || '')) filter.day = req.query.day;
  if (req.query.search) {
    const q = String(req.query.search).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = ['reference', 'employeeName', 'workorderName', 'productionName', 'productName'].map((f) => ({ [f]: { $regex: q, $options: 'i' } }));
  }
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
  const [items, total] = await Promise.all([
    ProductionEntry.find(filter).sort('-createdAt').skip((page - 1) * limit).limit(limit).populate('approvedBy voidedBy', 'name').populate('device', 'name'),
    ProductionEntry.countDocuments(filter),
  ]);
  res.json({ success: true, data: items, pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 } });
});

export const getEntry = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Report not found');
  const entry = await ProductionEntry.findById(req.params.id).populate('approvedBy voidedBy', 'name').populate('device', 'name');
  if (!entry) throw ApiError.notFound('Report not found');
  const trail = await ProductionAudit.find({ entry: entry._id }).sort('createdAt').populate('admin', 'name').lean();
  res.json({
    success: true,
    data: { ...entry.toJSON(), odooUrl: odooRecordUrl('mrp.workorder', entry.workorderId) },
    audit: trail.map(({ _id, __v, ...a }) => ({ id: String(_id), ...a })),
  });
});

// Report on an employee's behalf (missed hour, broken tablet): needs a reason, recorded as approved
export const createManagerEntry = asyncHandler(async (req, res) => {
  const reason = String(req.body.reason || '').trim();
  if (reason.length < 5) throw ApiError.badRequest('Give a reason for entering this report on the employee’s behalf', { reason: 'Required' });
  if (!isId(req.body.employeeId)) throw ApiError.badRequest('Choose an employee', { employeeId: 'Required' });
  const employee = await ProductionEmployee.findById(req.body.employeeId);
  if (!employee || !employee.odooActive) throw ApiError.badRequest('Employee not found or archived in Odoo');
  const key = req.get('Idempotency-Key');
  const { entry, duplicate } = await createEntry({
    employee,
    workorderId: req.body.workorderId,
    quantity: req.body.quantity,
    source: 'manager',
    admin: req.admin._id,
    reason: reason.slice(0, 500),
    idempotencyKey: key && /^[A-Za-z0-9_-]{16,100}$/.test(key) ? key : undefined,
    ip: req.ip,
  });
  res.status(duplicate ? 200 : 201).json({
    success: true,
    message: entry.status === 'synced' ? 'Report saved and confirmed in Odoo' : `Report saved; Odoo has not confirmed it (${entry.odoo.lastError || 'queued'})`,
    data: entry,
  });
});

export const retryEntry = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Report not found');
  const entry = await ProductionEntry.findById(req.params.id);
  if (!entry) throw ApiError.notFound('Report not found');
  if (entry.status === 'synced') return res.json({ success: true, message: 'Already confirmed in Odoo', data: entry });
  if (entry.status === 'voided') throw ApiError.badRequest('This report was cancelled');
  if (!isOdooEnabled()) throw new ApiError(409, 'Odoo is not configured');
  const result = await syncEntry(entry._id, { trigger: 'manual', admin: req.admin._id });
  if (result.outcome === 'skipped') throw new ApiError(409, 'This report is being sent to Odoo right now');
  const fresh = await ProductionEntry.findById(entry._id);
  res.status(result.ok ? 200 : 502).json({ success: result.ok, message: result.ok ? 'Confirmed in Odoo' : `Odoo refused it: ${fresh.odoo.lastError}`, data: fresh });
});

// Cancels a report (wrong quantity). Kept for the audit trail. Its quantity is taken out of the work
// order again; its time record stays in Odoo: this integration never deletes Odoo records.
export const voidEntry = asyncHandler(async (req, res) => {
  const reason = String(req.body.reason || '').trim();
  if (reason.length < 5) throw ApiError.badRequest('Give a reason for cancelling this report', { reason: 'Required' });
  if (!isId(req.params.id)) throw ApiError.notFound('Report not found');
  const entry = await ProductionEntry.findOneAndUpdate(
    { _id: req.params.id, status: { $ne: 'voided' }, $or: [{ 'odoo.leaseUntil': null }, { 'odoo.leaseUntil': { $exists: false } }, { 'odoo.leaseUntil': { $lt: new Date() } }] },
    { $set: { status: 'voided', slotKey: null, voidedBy: req.admin._id, voidedAt: new Date(), voidReason: reason.slice(0, 500) } },
    { new: false }
  );
  if (!entry) throw ApiError.badRequest('Report not found, already cancelled, or being sent to Odoo right now');
  await audit({ action: 'void', entry: entry._id, employee: entry.employee, admin: req.admin._id, detail: reason.slice(0, 500), ip: req.ip });
  const wasSynced = Boolean(entry.odoo?.productivityId);
  const wasCounted = Boolean(entry.odoo?.qtyCounted) || (entry.odoo?.qtyTo ?? null) !== null;
  const removed = await removeQuantity(entry, { admin: req.admin._id });
  let quantityNote = '';
  if (wasCounted && removed.ok) quantityNote = ` ${entry.quantity} was taken out of the work order's quantity done in Odoo.`;
  else if (wasCounted) quantityNote = ` Its quantity is still in the work order in Odoo${removed.retry ? '; this will be tried again automatically' : `, correct it there: ${removed.error}`}.`;
  res.json({
    success: true,
    message: `Report cancelled.${quantityNote}${wasSynced ? ` Its time record #${entry.odoo.productivityId} stays in Odoo: correct it there if needed.` : ''}`,
    data: { id: entry.id, odooRecordToCorrect: wasSynced ? entry.odoo.productivityId : null },
  });
});

// ---------- Employees ----------

export const listEmployees = asyncHandler(async (req, res) => {
  const employees = await ProductionEmployee.find({}).select('+pinHash').sort('name').lean();
  const { day } = slotOf();
  const today = await ProductionEntry.aggregate([{ $match: { day, status: { $ne: 'voided' } } }, { $group: { _id: '$employee', quantity: { $sum: '$quantity' }, reports: { $sum: 1 } } }]);
  const byId = new Map(today.map((t) => [String(t._id), t]));
  res.json({
    success: true,
    data: employees.map(({ _id, __v, pinHash, ...e }) => ({
      id: String(_id),
      ...e,
      hasPin: Boolean(pinHash),
      locked: Boolean(e.lockedUntil && e.lockedUntil > new Date()),
      todayQuantity: byId.get(String(_id))?.quantity || 0,
      todayReports: byId.get(String(_id))?.reports || 0,
    })),
  });
});

export const syncEmployees = asyncHandler(async (req, res) => {
  if (!isOdooEnabled()) throw new ApiError(409, 'Odoo is not configured');
  try {
    const result = await syncEmployeesFromOdoo();
    await audit({ action: 'employees_sync', admin: req.admin._id, detail: `${result.employees} employee(s) from Odoo` });
    res.json({ success: true, message: `${result.employees} employee(s) loaded from Odoo`, data: result });
  } catch (err) {
    throw new ApiError(502, `Odoo: ${safeError(err)}`);
  }
});

const WEAK_PINS = new Set(['0000', '1111', '1234', '4321', '123456', '000000', '111111', '654321', '12345678']);

export const updateEmployee = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Employee not found');
  const employee = await ProductionEmployee.findById(req.params.id);
  if (!employee) throw ApiError.notFound('Employee not found');
  const changes = [];
  if (typeof req.body.kioskEnabled === 'boolean') {
    employee.kioskEnabled = req.body.kioskEnabled;
    changes.push(`kiosk ${req.body.kioskEnabled ? 'enabled' : 'disabled'}`);
    if (!req.body.kioskEnabled) await KioskSession.updateMany({ employee: employee._id, endedAt: null }, { $set: { endedAt: new Date() } });
  }
  if (req.body.pin !== undefined) {
    const pin = String(req.body.pin);
    if (!/^\d{4,8}$/.test(pin)) throw ApiError.badRequest('The PIN must be 4 to 8 digits', { pin: 'Invalid' });
    if (WEAK_PINS.has(pin) || /^(\d)\1+$/.test(pin)) throw ApiError.badRequest('This PIN is too easy to guess', { pin: 'Too simple' });
    employee.pinHash = hashPin(pin);
    employee.pinSetAt = new Date();
    employee.pinSetBy = req.admin._id;
    employee.failedPins = 0;
    employee.lockedUntil = null;
    changes.push('PIN set');
  }
  if (req.body.unlock === true) {
    employee.failedPins = 0;
    employee.lockedUntil = null;
    changes.push('unlocked');
  }
  if (!changes.length) throw ApiError.badRequest('Nothing to change');
  await employee.save();
  await audit({ action: 'employee_update', employee: employee._id, admin: req.admin._id, detail: changes.join(', '), ip: req.ip });
  res.json({ success: true, message: `Employee updated (${changes.join(', ')})`, data: { id: employee.id, kioskEnabled: employee.kioskEnabled, hasPin: Boolean(employee.pinHash) } });
});

// ---------- Kiosk devices ----------

export const listDevices = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await KioskDevice.find({}).sort('-createdAt') });
});

export const createDevice = asyncHandler(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name.length < 2) throw ApiError.badRequest('Give the tablet a name', { name: 'Required' });
  const token = `kiosk_${crypto.randomBytes(24).toString('base64url')}`;
  const device = await KioskDevice.create({
    name: name.slice(0, 80),
    location: String(req.body.location || '').trim().slice(0, 120),
    tokenHash: sha256(token),
    tokenEnc: isEncryptionConfigured() ? encryptSecret(token) : '',
    tokenLast4: token.slice(-4),
    createdBy: req.admin._id,
  });
  await audit({ action: 'device_create', device: device._id, admin: req.admin._id, detail: device.name });
  res.status(201).json({ success: true, message: 'Kiosk tablet registered', data: { ...device.toJSON(), tokenHash: undefined, tokenEnc: undefined, token } });
});

export const getDeviceToken = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Device not found');
  const device = await KioskDevice.findById(req.params.id).select('+tokenEnc');
  if (!device) throw ApiError.notFound('Device not found');
  if (!device.tokenEnc) throw new ApiError(409, 'The code of this older tablet is not saved yet. Open the kiosk once on that tablet, or register it again.');
  let token;
  try {
    token = decryptSecret(device.tokenEnc);
  } catch {
    throw new ApiError(409, 'The saved code cannot be read (was AI_ENCRYPTION_KEY changed?). Register the tablet again.');
  }
  await audit({ action: 'device_code_view', device: device._id, admin: req.admin._id, detail: device.name });
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: { name: device.name, token } });
});

export const updateDevice = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Device not found');
  const device = await KioskDevice.findById(req.params.id);
  if (!device) throw ApiError.notFound('Device not found');
  if (typeof req.body.active === 'boolean') device.active = req.body.active;
  if (req.body.name) device.name = String(req.body.name).trim().slice(0, 80);
  if (req.body.location !== undefined) device.location = String(req.body.location).trim().slice(0, 120);
  await device.save();
  if (!device.active) await KioskSession.updateMany({ device: device._id, endedAt: null }, { $set: { endedAt: new Date() } });
  await audit({ action: 'device_update', device: device._id, admin: req.admin._id, detail: device.active ? 'active' : 'disabled' });
  res.json({ success: true, message: 'Device updated', data: device });
});

export const deleteDevice = asyncHandler(async (req, res) => {
  if (!isId(req.params.id)) throw ApiError.notFound('Device not found');
  const device = await KioskDevice.findByIdAndDelete(req.params.id);
  if (!device) throw ApiError.notFound('Device not found');
  await KioskSession.deleteMany({ device: device._id });
  await audit({ action: 'device_delete', admin: req.admin._id, detail: device.name });
  res.json({ success: true, message: 'Device removed' });
});

// ---------- Settings & audit ----------

export const getSettings = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await ProductionSettings.get() });
});

// "HH:MM" shifts of one factory: at most 4, unique names, no overlap (a report belongs to one shift)
const checkShifts = (shifts) => {
  const bad = (msg) => ApiError.badRequest(msg, { shifts: msg });
  if (!Array.isArray(shifts) || !shifts.length || shifts.length > 4) throw bad('Enter 1 to 4 shifts');
  const taken = new Set();
  const names = new Set();
  for (const s of shifts) {
    if (!/^\d{2}:\d{2}$/.test(s?.start) || !/^\d{2}:\d{2}$/.test(s?.end)) throw bad('Enter a start and end time for every shift');
    names.add(String(s.name || '').trim().toLowerCase());
    const [from, to] = [s.start, s.end].map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
    for (let m = from; m < (to <= from ? to + 1440 : to); m += 1) {
      if (taken.has(m % 1440)) throw bad('Shifts cannot overlap');
      taken.add(m % 1440);
    }
  }
  if (names.size < shifts.length || names.has('')) throw bad('Give every shift its own name');
};
const MONITOR_KEYS = ['enabled', 'intervalMinutes', 'graceMinutes', 'shifts', 'managerUserIds'];
const VOICE_KEYS = ['enabled', 'volume', 'lang', 'template', 'repeatMinutes', 'maxRepeats'];

export const updateSettings = asyncHandler(async (req, res) => {
  const settings = await ProductionSettings.get();
  const b = req.body;
  if (typeof b.enabled === 'boolean') settings.enabled = b.enabled;
  if (typeof b.requirePin === 'boolean') settings.requirePin = b.requirePin;
  if (typeof b.faceLogin === 'boolean') settings.faceLogin = b.faceLogin;
  if (b.idleMinutes !== undefined) settings.idleMinutes = Number(b.idleMinutes);
  if (b.maxQuantityPerEntry !== undefined) settings.maxQuantityPerEntry = Number(b.maxQuantityPerEntry);
  if (b.timeMode !== undefined) settings.timeMode = b.timeMode;
  if (b.monitor?.shifts !== undefined) checkShifts(b.monitor.shifts);
  for (const k of MONITOR_KEYS) if (b.monitor?.[k] !== undefined) settings.monitor[k] = b.monitor[k];
  for (const k of VOICE_KEYS) if (b.voice?.[k] !== undefined) settings.voice[k] = b.voice[k];
  await settings.save();
  await audit({ action: 'settings_update', admin: req.admin._id, detail: JSON.stringify({ enabled: settings.enabled, requirePin: settings.requirePin, faceLogin: settings.faceLogin, idleMinutes: settings.idleMinutes, timeMode: settings.timeMode, monitor: settings.monitor, voice: settings.voice }).slice(0, 500) });
  res.json({ success: true, message: 'Settings saved', data: settings });
});

// ---------- Monitoring ----------

export const getMonitor = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await monitorView(DAY.test(req.query.day || '') ? req.query.day : '') });
});

export const getAlertCount = asyncHandler(async (req, res) => {
  res.json({ success: true, data: { open: await openAlertCount() } });
});

export const getAlertHistory = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await alertHistory() });
});

export const checkNow = asyncHandler(async (req, res) => {
  const result = await runMonitor();
  if (result.busy) throw new ApiError(409, 'A check is running right now');
  if (!result.ok) throw new ApiError(502, `Could not check: ${result.error}`);
  res.json({ success: true, message: 'Checked with Odoo' });
});

export const listManagers = asyncHandler(async (req, res) => {
  if (!isOdooEnabled()) throw new ApiError(409, 'Odoo is not configured');
  try {
    const users = await listOdooManagers();
    res.json({ success: true, data: users.map(({ id, name, email }) => ({ id, name, hasEmail: Boolean(email) })) });
  } catch (err) {
    throw new ApiError(502, `Odoo: ${safeError(err)}`);
  }
});

export const listAudit = asyncHandler(async (req, res) => {
  const filter = {};
  if (isId(req.query.employee)) filter.employee = req.query.employee;
  if (req.query.action) filter.action = String(req.query.action).slice(0, 40);
  const items = await ProductionAudit.find(filter)
    .sort('-createdAt')
    .limit(Math.min(Number(req.query.limit) || 100, 500))
    .populate('employee', 'name')
    .populate('admin', 'name')
    .populate('device', 'name')
    .populate('entry', 'reference');
  res.json({ success: true, data: items });
});
