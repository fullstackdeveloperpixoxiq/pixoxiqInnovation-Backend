import crypto from 'crypto';
import ProductionEntry from '../models/ProductionEntry.js';
import ProductionSettings from '../models/ProductionSettings.js';
import ApiError from '../utils/ApiError.js';
import { resolveForEntry } from './productionMonitor.js';
import { audit, newProductionReference, reportedTotals, slotOf, syncEntry, tasksForEmployee } from './production.js';

// Creating an hourly report: the same checks for kiosk employees and for managers entering a
// report on an employee's behalf.

const TASK_CACHE_MS = 30 * 60 * 1000;
const taskCache = new Map(); // odooEmployeeId -> { at, tasks }

/**
 * The employee's open tasks from Odoo. If Odoo cannot be reached, the list loaded in the last
 * 30 minutes is used (so the floor keeps working); `stale` says so.
 */
export const loadTasks = async (odooEmployeeId) => {
  try {
    const tasks = await tasksForEmployee(odooEmployeeId);
    taskCache.set(odooEmployeeId, { at: Date.now(), tasks });
    return { tasks, stale: false };
  } catch (err) {
    const cached = taskCache.get(odooEmployeeId);
    if (cached && Date.now() - cached.at < TASK_CACHE_MS) return { tasks: cached.tasks, stale: true, error: err };
    throw Object.assign(new ApiError(503, 'Your tasks cannot be loaded from Odoo right now. Please try again in a moment or tell your manager.'), { cause: err });
  }
};
export const clearTaskCache = () => taskCache.clear();

/** Quantity as entered: 0 (worked on it, nothing finished) or more, at most 3 decimals, within the configured maximum */
export const parseQuantity = (raw, max) => {
  const text = String(raw ?? '').trim();
  if (!/^\d{1,7}(\.\d{1,3})?$/.test(text)) throw ApiError.badRequest('Enter a quantity using numbers only (up to 3 decimals)', { quantity: 'Invalid quantity' });
  const qty = Number(text);
  if (qty > max) throw ApiError.badRequest(`The quantity cannot be more than ${max} in one report`, { quantity: `At most ${max}` });
  return qty;
};

// Reports on the same work order are checked one at a time (remaining quantity)
const locks = new Map();
const withWorkorderLock = async (id, fn) => {
  const prev = locks.get(id) || Promise.resolve();
  let release;
  const mine = new Promise((r) => {
    release = r;
  });
  const chain = prev.then(() => mine);
  locks.set(id, chain);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(id) === chain) locks.delete(id);
  }
};

const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');

/** Public view of an entry for the kiosk (no internal ids beyond the work order shown) */
export const kioskView = (e) => ({
  reference: e.reference,
  workorderName: e.workorderName,
  productName: e.productName,
  workcenterName: e.workcenterName,
  quantity: e.quantity,
  uom: e.uom,
  hourKey: e.hourKey,
  status: e.status,
  submittedAt: e.createdAt,
});

/**
 * Creates and immediately tries to sync an entry.
 * Returns { entry, duplicate, sync } where sync is the Odoo result (null for duplicates).
 */
export const createEntry = async ({ employee, workorderId, quantity: rawQty, source, device = null, admin = null, reason = '', idempotencyKey, ip }) => {
  const settings = await ProductionSettings.get();
  const quantity = parseQuantity(rawQty, settings.maxQuantityPerEntry);
  const woId = Number(workorderId);
  if (!Number.isInteger(woId) || woId <= 0) throw ApiError.badRequest('Choose a task first', { workorderId: 'Required' });
  const payloadHash = hash(JSON.stringify([String(employee._id), woId, quantity, source]));

  if (idempotencyKey) {
    const prior = await ProductionEntry.findOne({ idempotencyKey }).select('+payloadHash');
    if (prior) {
      if (prior.payloadHash !== payloadHash) throw new ApiError(409, 'This submission key was already used for a different report. Please start again.');
      return { entry: prior, duplicate: true, sync: null };
    }
  }

  const { tasks, stale } = await loadTasks(employee.odooEmployeeId);
  const task = tasks.find((t) => t.workorderId === woId);
  if (!task) {
    await audit({ action: 'submit', outcome: 'refused', employee: employee._id, device, admin, detail: `work order ${woId} not assigned to this employee`, ip });
    throw ApiError.forbidden('This task is not assigned to you. Please choose one of your tasks.');
  }

  const now = new Date();
  const { day, hourKey, hourStart } = slotOf(now);

  const entry = await withWorkorderLock(woId, async () => {
    // The same submission may have been saved by a parallel request while this one waited
    if (idempotencyKey) {
      const winner = await ProductionEntry.findOne({ idempotencyKey }).select('+payloadHash');
      if (winner) {
        if (winner.payloadHash !== payloadHash) throw new ApiError(409, 'This submission key was already used for a different report. Please start again.');
        return Object.assign(winner, { $duplicate: true });
      }
    }
    const reported = (await reportedTotals([woId])).get(woId) || 0;
    const left = Math.max(task.qtyToProduce - reported, 0);
    if (quantity > left + 1e-9) {
      throw ApiError.badRequest(
        left > 0 ? `Only ${left} ${task.uom || 'units'} are left to report on this task` : 'The full quantity of this task has already been reported',
        { quantity: `At most ${left}` }
      );
    }
    // Previous report by this employee in this hour on another task: this one starts after it
    const previous = await ProductionEntry.findOne({ employee: employee._id, hourKey, status: { $ne: 'voided' } }).sort('-periodEnd').select('periodEnd');
    try {
      return await ProductionEntry.create({
        reference: newProductionReference(now),
        employee: employee._id,
        odooEmployeeId: employee.odooEmployeeId,
        employeeName: employee.name,
        workorderId: woId,
        workorderName: task.workorderName,
        productionId: task.production.id,
        productionName: task.production.name,
        workcenterId: task.workcenter.id,
        workcenterName: task.workcenter.name,
        operationName: task.operation.name,
        productId: task.product.id,
        productName: task.product.name,
        uom: task.uom,
        quantity,
        hourKey,
        day,
        periodStart: previous?.periodEnd > hourStart ? previous.periodEnd : hourStart,
        periodEnd: now,
        slotKey: `${employee._id}|${woId}|${hourKey}`,
        ...(idempotencyKey && { idempotencyKey }),
        payloadHash,
        source,
        device,
        approvedBy: source === 'manager' ? admin : null,
        reason,
        ip,
      });
    } catch (err) {
      if (err.code === 11000 && err.keyPattern?.idempotencyKey) {
        const winner = await ProductionEntry.findOne({ idempotencyKey });
        if (winner) return Object.assign(winner, { $duplicate: true });
      }
      if (err.code === 11000 && err.keyPattern?.slotKey) {
        const existing = await ProductionEntry.findOne({ slotKey: `${employee._id}|${woId}|${hourKey}` }).select('reference quantity');
        throw new ApiError(
          409,
          `You already reported ${existing?.quantity ?? ''} for this task this hour (${existing?.reference || 'see history'}). If it was wrong, ask your manager to correct it.`.replace('  ', ' ')
        );
      }
      throw err;
    }
  });
  if (entry.$duplicate) return { entry, duplicate: true, sync: null };

  await audit({ action: 'submit', outcome: 'ok', entry: entry._id, employee: employee._id, device, admin, detail: `${quantity} on WO ${woId}${source === 'manager' ? ` by manager: ${reason}` : ''}${stale ? ' (task list from cache: Odoo unreachable)' : ''}`.slice(0, 500), ip });
  await resolveForEntry(entry);
  const sync = await syncEntry(entry._id, { trigger: source === 'manager' ? 'manual' : 'submit', admin });
  const fresh = await ProductionEntry.findById(entry._id);
  return { entry: fresh, duplicate: false, sync };
};
