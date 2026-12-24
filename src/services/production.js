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
//         user. The quantity is written in its description. Work order quantities
//         (qty_producing / record_production) are NOT changed: in Odoo 19 qty_producing is shared
//         by all work orders of a manufacturing order and partial record_production splits the MO,
//         so that write needs a verified decision first (see report).
//
// Safe to retry: the record's description carries the report reference; a retry looks for it
// before creating, so a lost Odoo response never produces a second record.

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

const claim = (id) => {
  const now = new Date();
  return ProductionEntry.findOneAndUpdate(
    {
      _id: id,
      status: { $in: ['pending', 'failed'] },
      'odoo.productivityId': null,
      $or: [{ 'odoo.leaseUntil': null }, { 'odoo.leaseUntil': { $exists: false } }, { 'odoo.leaseUntil': { $lt: now } }],
    },
    { $set: { 'odoo.leaseUntil': new Date(now.getTime() + LEASE_MS), 'odoo.lastAttemptAt': now }, $inc: { 'odoo.attempts': 1 } },
    { new: true }
  );
};

const TRANSIENT = ['timeout', 'unavailable', 'unknown'];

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
    let productivityId = attempt > 1 ? await findExisting(entry) : null;
    if (productivityId) outcome = 'linked';
    else [productivityId] = await odooCall('mrp.workcenter.productivity', 'create', { vals_list: [await productivityValues(entry, settings)] });
    // Only now, with Odoo's id in hand, is the report marked as synced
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

/** Pending entries due for a retry (failed ones wait for a manager, except auth / access errors) */
export const retryPendingProduction = async ({ limit = 50 } = {}) => {
  const now = new Date();
  const due = await ProductionEntry.find({
    'odoo.productivityId': null,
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
