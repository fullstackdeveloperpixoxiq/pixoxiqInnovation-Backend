import crypto from 'crypto';
import env from '../config/env.js';
import ProductionEmployee from '../models/ProductionEmployee.js';
import ProductionEntry from '../models/ProductionEntry.js';
import ProductionAudit from '../models/ProductionAudit.js';
import ProductionSettings from '../models/ProductionSettings.js';
import { redact } from '../ai/redact.js';
import { isOdooEnabled, odooCall, odooFields } from './odoo.js';
import { classifyError } from './enquirySync.js';

// Shop floor kiosk <-> Odoo 19 Manufacturing (verified against PIXOXIQ's Odoo, see report):
//
//  Read:  hr.employee (badge = barcode), mrp.workorder in state ready / progress, mrp.workcenter
//         employee_ids ("employees with access", the same rule Odoo's Shop Floor uses).
//  Write: one mrp.workcenter.productivity record per hourly report, with employee_id set: this is
//         how Odoo's Shop Floor attributes work on a work order to an employee who has no Odoo
//         user. The quantity is written in its description.
//         mrp.workorder qty_produced ("Quantity Done") goes up by the reported quantity, and down
//         again when the report is cancelled. Odoo itself then makes the next work order ready and,
//         once every work order of the manufacturing order has a quantity, sets the order's
//         quantity producing and components to use. Stock moves only when someone closes the order
//         in Odoo: record_production / button_finish are never called here.
//
// Safe to retry: the record's description carries the report reference; a retry looks for it
// before creating, so a lost Odoo response never produces a second record. The quantity done before
// and after each write is saved first, so a retry can tell whether Odoo applied it.

export const MAX_ATTEMPTS = 10;
const LEASE_MS = 3 * 60 * 1000;
const WORKORDER_STATES = ['ready', 'progress'];
const log = (...args) => console.log('[production]', ...args);
const m2o = (v) => (Array.isArray(v) ? { id: v[0], name: v[1] } : { id: null, name: '' });
const backoffMs = (attempt) => Math.min(60 * 1000 * 2 ** Math.max(attempt - 1, 0), 2 * 60 * 60 * 1000);

export const safeError = (err) =>
  redact(String(err?.message || err), [env.odoo.apiKey])
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, '[email]')
    .slice(0, 500);

export const audit = (data) => ProductionAudit.create(data).catch((err) => console.error('[production] audit failed:', err.message));

// ---------- Time helpers (factory time zone) ----------

const TZ = env.production.timeZone;
const formatter = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** { day: '2026-12-05', hourKey: '2026-12-05T14', hourStart: Date } in the factory time zone */
export const slotOf = (date = new Date()) => {
  const p = Object.fromEntries(formatter().formatToParts(date).map((x) => [x.type, x.value]));
  const day = `${p.year}-${p.month}-${p.day}`;
  // Time zone offsets are whole minutes, so seconds are the same everywhere
  const hourStart = new Date(date.getTime() - Number(p.minute) * 60 * 1000 - date.getUTCSeconds() * 1000 - date.getUTCMilliseconds());
  return { day, hourKey: `${day}T${p.hour}`, hourStart };
};

export const newProductionReference = (date = new Date()) => {
  const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const code = Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % 32]).join('');
  return `PRD-${date.toISOString().slice(2, 10).replace(/-/g, '')}-${code}`;
};

// ---------- Odoo reads ----------

/** Copies Odoo employees into the kiosk list (name, badge, department, active). Never writes to Odoo. */
export const syncEmployeesFromOdoo = async () => {
  const fields = await odooFields('hr.employee');
  const wanted = ['name', 'barcode', 'department_id', 'job_title', 'active'].filter((f) => fields.has(f));
  const rows = await odooCall('hr.employee', 'search_read', { domain: [], fields: wanted, context: { active_test: false } });
  const now = new Date();
  for (const e of rows) {
    await ProductionEmployee.updateOne(
      { odooEmployeeId: e.id },
      {
        $set: {
          name: String(e.name || `Employee ${e.id}`).slice(0, 120),
          badge: e.barcode ? String(e.barcode).trim().slice(0, 64) : '',
          department: m2o(e.department_id).name.slice(0, 120),
          jobTitle: String(e.job_title || '').slice(0, 120),
          odooActive: e.active !== false,
          odooSyncedAt: now,
        },
      },
      { upsert: true }
    );
  }
  return { employees: rows.length };
};

const WO_FIELDS = [
  'name', 'production_id', 'workcenter_id', 'operation_id', 'product_id', 'state', 'qty_production', 'qty_produced',
  'qty_remaining', 'product_uom_id', 'employee_assigned_ids', 'date_start',
];

const toTask = (w) => ({
  workorderId: w.id,
  workorderName: w.name,
  production: m2o(w.production_id),
  workcenter: m2o(w.workcenter_id),
  operation: m2o(w.operation_id),
  product: m2o(w.product_id),
  uom: m2o(w.product_uom_id).name,
  state: w.state,
  qtyToProduce: w.qty_production,
  qtyDoneInOdoo: w.qty_produced,
  qtyRemainingInOdoo: w.qty_remaining,
});

/** Open work orders with the employees allowed on each (Odoo's own Shop Floor rule) */
export const openWorkorders = async () => {
  const fields = await odooFields('mrp.workorder');
  const wanted = WO_FIELDS.filter((f) => fields.has(f));
  const [workorders, workcenters] = await Promise.all([
    odooCall('mrp.workorder', 'search_read', { domain: [['state', 'in', WORKORDER_STATES]], fields: wanted, order: 'date_start asc, id asc', limit: 500 }),
    odooCall('mrp.workcenter', 'search_read', { domain: [], fields: ['employee_ids'] }),
  ]);
  const allowedAt = new Map(workcenters.map((w) => [w.id, w.employee_ids || []]));
  return workorders.map((w) => {
    const assigned = w.employee_assigned_ids || [];
    const centerAllowed = allowedAt.get(m2o(w.workcenter_id).id) || [];
    // Assigned employees win; otherwise the work center's "employees with access"; an empty list
    // means every employee may work there
    const allowed = assigned.length ? assigned : centerAllowed;
    return { ...toTask(w), assignedEmployeeIds: assigned, allowedEmployeeIds: allowed, allEmployees: allowed.length === 0 };
  });
};

export const tasksForEmployee = async (odooEmployeeId) =>
  (await openWorkorders()).filter((t) => t.allEmployees || t.allowedEmployeeIds.includes(odooEmployeeId));

/** Quantity already reported locally (not voided) per work order */
export const reportedTotals = async (workorderIds) => {
  const rows = await ProductionEntry.aggregate([
    { $match: { workorderId: { $in: workorderIds }, status: { $ne: 'voided' } } },
    { $group: { _id: '$workorderId', qty: { $sum: '$quantity' } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.qty]));
};

// ---------- Odoo write (sync) ----------

// Reports on the same work order are handled one at a time (remaining quantity, quantity done in Odoo).
// shortcut: in-process lock, use a database lock when the backend runs on several instances
const locks = new Map();
export const withWorkorderLock = async (id, fn) => {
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

let productiveLossId;
const productiveLoss = async () => {
  if (!productiveLossId) {
    const [loss] = await odooCall('mrp.workcenter.productivity.loss', 'search_read', { domain: [['loss_type', '=', 'productive']], fields: ['id'], limit: 1 });
    if (!loss) throw Object.assign(new Error('No "productive" loss reason found in Odoo Manufacturing'), { status: 400 });
    productiveLossId = loss.id;
  }
  return productiveLossId;
};

const odooDate = (d) => d.toISOString().replace('T', ' ').slice(0, 19); // UTC "YYYY-MM-DD HH:MM:SS"

const marker = (entry) => `[${entry.reference}]`;

export const productivityValues = async (entry, settings) => {
  const fields = await odooFields('mrp.workcenter.productivity');
  const start = settings.timeMode === 'period' ? entry.periodStart : entry.periodEnd;
  const vals = {
    workorder_id: entry.workorderId,
    workcenter_id: entry.workcenterId,
    employee_id: entry.odooEmployeeId,
    loss_id: await productiveLoss(),
    date_start: odooDate(start),
    date_end: odooDate(entry.periodEnd),
    description: `${marker(entry)} Kiosk hourly report: ${entry.quantity} ${entry.uom || 'units'} produced by ${entry.employeeName} (hour ${entry.hourKey}${
      entry.source === 'manager' ? ', entered by a manager' : ''
    })`,
  };
  return Object.fromEntries(Object.entries(vals).filter(([k]) => fields.has(k)));
};

const findExisting = async (entry) => {
  const [row] = await odooCall('mrp.workcenter.productivity', 'search_read', {
    domain: [['description', 'ilike', marker(entry)]],
    fields: ['id'],
    limit: 1,
  });
  return row?.id || null;
};

const TRANSIENT = ['timeout', 'unavailable', 'unknown'];
const refused = (message) => Object.assign(new Error(message), { status: 422 });
const round = (n) => Math.round(n * 1e6) / 1e6;

/** Makes the work order's quantity done in Odoo include `wanted` of this report (0 takes it out again) */
const syncQuantity = ({ _id, workorderId }, wanted) =>
  withWorkorderLock(workorderId, async () => {
    const save = (values) =>
      ProductionEntry.updateOne({ _id }, { $set: Object.fromEntries(Object.entries(values).map(([k, v]) => [`odoo.${k}`, v])) });
    const { quantity, odoo } = await ProductionEntry.findById(_id);
    let counted = odoo.qtyCounted || 0;
    if (odoo.qtyTo === null && counted === wanted) return;
    // While another report's write is unconfirmed, the number in Odoo cannot be trusted
    if (await ProductionEntry.exists({ _id: { $ne: _id }, workorderId, 'odoo.qtyTo': { $ne: null } })) {
      throw Object.assign(new Error('Another report on this work order is still being confirmed by Odoo'), { status: 503 });
    }
    const [wo] = await odooCall('mrp.workorder', 'read', { ids: [workorderId], fields: ['qty_produced', 'qty_production'] });
    if (!wo) throw refused('This work order no longer exists in Odoo');
    const now = round(wo.qty_produced);

    if (odoo.qtyTo !== null) {
      const applied = now !== odoo.qtyFrom;
      if (applied) counted = odoo.qtyTo > odoo.qtyFrom ? quantity : 0;
      await save({ qtyCounted: counted, qtyFrom: null, qtyTo: null });
      // Someone else changed it meanwhile: never add twice, let a person check
      if (applied && now !== odoo.qtyTo) {
        throw refused(`The quantity done was changed in Odoo while this report was being sent (expected ${odoo.qtyTo}, found ${now}). Check it there, then send again.`);
      }
      if (counted === wanted) return;
    }

    const next = round(now + wanted - counted);
    if (next < 0) throw refused(`Odoo shows only ${now} done on this work order, less than this report. Correct it in Odoo.`);
    if (wanted > counted && next > wo.qty_production) {
      throw refused(`Odoo already shows ${now} of ${wo.qty_production} done on this work order; adding ${wanted} would go over. Check the quantity done in Odoo.`);
    }
    await save({ qtyFrom: now, qtyTo: next });
    try {
      await odooCall('mrp.workorder', 'write', { ids: [workorderId], vals: { qty_produced: next } });
    } catch (err) {
      // A clear refusal means nothing changed; otherwise the next try finds out
      if (!TRANSIENT.includes(classifyError(err))) await save({ qtyFrom: null, qtyTo: null });
      throw err;
    }
    await save({ qtyCounted: wanted, qtyFrom: null, qtyTo: null });
  });

/**
 * Takes a cancelled report out of the work order's quantity done. Never throws.
 * Returns { ok, error, retry }; temporary failures are retried by the timer.
 */
export const removeQuantity = async (entry, { admin = null } = {}) => {
  if (!entry.odoo?.qtyCounted && (entry.odoo?.qtyTo ?? null) === null) return { ok: true };
  const note = (outcome, detail) => audit({ action: 'sync', outcome, entry: entry._id, employee: entry.employee, admin, odooId: entry.workorderId, detail });
  try {
    await syncQuantity(entry, 0);
    await ProductionEntry.updateOne({ _id: entry._id }, { $set: { 'odoo.lastError': '', 'odoo.errorKind': '' } });
    await note('ok', `${entry.quantity} taken out of the quantity done of work order ${entry.workorderId}`);
    return { ok: true };
  } catch (err) {
    const error = safeError(err);
    const errorKind = classifyError(err);
    await ProductionEntry.updateOne({ _id: entry._id }, { $set: { 'odoo.lastError': error, 'odoo.errorKind': errorKind } }).catch(() => {});
    await note('failed', `quantity not taken out: ${error}`.slice(0, 500));
    console.error(`[production] entry ${entry.reference} quantity not taken out (${errorKind}): ${error}`);
    return { ok: false, error, retry: TRANSIENT.includes(errorKind) };
  }
};

const claim = (id) => {
  const now = new Date();
  return ProductionEntry.findOneAndUpdate(
    {
      _id: id,
      status: { $in: ['pending', 'failed'] },
      $or: [{ 'odoo.leaseUntil': null }, { 'odoo.leaseUntil': { $exists: false } }, { 'odoo.leaseUntil': { $lt: now } }],
    },
    { $set: { 'odoo.leaseUntil': new Date(now.getTime() + LEASE_MS), 'odoo.lastAttemptAt': now }, $inc: { 'odoo.attempts': 1 } },
    { new: true }
  );
};

/** Sends one entry to Odoo. Never throws. Returns { ok, outcome, productivityId, errorKind }. */
export const syncEntry = async (id, { trigger = 'auto', admin = null } = {}) => {
  if (!isOdooEnabled()) return { ok: false, outcome: 'skipped', errorKind: 'not_configured' };
  const entry = await claim(id);
  if (!entry) return { ok: false, outcome: 'skipped', errorKind: 'busy_or_done' };
  const started = Date.now();
  const attempt = entry.odoo.attempts;
  try {
    const settings = await ProductionSettings.get();
    let outcome = 'created';
    let productivityId = entry.odoo.productivityId || (attempt > 1 ? await findExisting(entry) : null);
    if (productivityId) outcome = 'linked';
    else [productivityId] = await odooCall('mrp.workcenter.productivity', 'create', { vals_list: [await productivityValues(entry, settings)] });
    await ProductionEntry.updateOne({ _id: entry._id }, { $set: { 'odoo.productivityId': productivityId } });
    await syncQuantity(entry, entry.quantity);
    // Only now, with both confirmed by Odoo, is the report marked as synced
    await ProductionEntry.updateOne(
      { _id: entry._id },
      { $set: { status: 'synced', 'odoo.productivityId': productivityId, 'odoo.syncedAt': new Date(), 'odoo.lastError': '', 'odoo.errorKind': '', 'odoo.nextRetryAt': null }, $unset: { 'odoo.leaseUntil': 1 } }
    );
    await audit({ action: 'sync', outcome, entry: entry._id, employee: entry.employee, admin, odooId: productivityId, detail: `${trigger}, attempt ${attempt}`, durationMs: Date.now() - started });
    log(`entry ${entry.reference} -> mrp.workcenter.productivity #${productivityId} (${outcome})`);
    return { ok: true, outcome, productivityId };
  } catch (err) {
    const errorKind = classifyError(err);
    const error = safeError(err);
    const canRetry = attempt < MAX_ATTEMPTS;
    const retry = TRANSIENT.includes(errorKind) && canRetry;
    await ProductionEntry.updateOne(
      { _id: entry._id },
      {
        $set: { status: retry ? 'pending' : 'failed', 'odoo.lastError': error, 'odoo.errorKind': errorKind, 'odoo.nextRetryAt': canRetry ? new Date(Date.now() + backoffMs(attempt)) : null },
        $unset: { 'odoo.leaseUntil': 1 },
      }
    ).catch(() => {});
    await audit({ action: 'sync', outcome: 'failed', entry: entry._id, employee: entry.employee, admin, detail: `${trigger}, attempt ${attempt}, ${errorKind}: ${error}`.slice(0, 500), durationMs: Date.now() - started });
    console.error(`[production] entry ${entry.reference} sync failed (attempt ${attempt}, ${errorKind}): ${error}`);
    return { ok: false, outcome: 'failed', errorKind };
  }
};

/** Pending entries due for a retry (failed ones wait for a manager, except auth / access errors), and cancelled ones still counted in Odoo */
export const retryPendingProduction = async ({ limit = 50 } = {}) => {
  const now = new Date();
  const cancelled = await ProductionEntry.find({
    status: 'voided',
    'odoo.errorKind': { $in: [...TRANSIENT, 'auth', 'access'] },
    $or: [{ 'odoo.qtyCounted': { $gt: 0 } }, { 'odoo.qtyTo': { $ne: null } }],
  }).limit(limit);
  for (const entry of cancelled) await removeQuantity(entry);
  const due = await ProductionEntry.find({
    'odoo.attempts': { $lt: MAX_ATTEMPTS },
    $and: [
      { $or: [{ status: 'pending' }, { status: 'failed', 'odoo.errorKind': { $in: ['auth', 'access', 'not_configured'] } }] },
      { $or: [{ 'odoo.nextRetryAt': null }, { 'odoo.nextRetryAt': { $exists: false } }, { 'odoo.nextRetryAt': { $lte: now } }] },
    ],
  })
    .select('_id')
    .sort({ createdAt: 1 })
    .limit(limit);
  let synced = 0;
  for (const { _id } of due) if ((await syncEntry(_id)).ok) synced += 1;
  return { due: due.length, synced };
};
