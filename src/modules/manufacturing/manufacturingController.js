import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { isOdooEnabled } from '../../services/odoo.js';
import { modelFields, pick, firstField, m2o, hrCall as odoo, cached, odooDateTime } from '../hr/hrOdoo.js';

// Production portal API (pixoxiq.com/department/production). Read only, live from Odoo Manufacturing.
// Nothing is copied into MongoDB and no sample data is ever returned. Field names differ between Odoo
// versions (e.g. date_start vs date_planned_start), so every read only asks for fields that exist.

const OPEN_STATES = ['confirmed', 'progress', 'to_close'];
const WO_OPEN_STATES = ['pending', 'waiting', 'ready', 'progress'];

const requireMrp = async () => {
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected');
  const fields = await modelFields('mrp.production');
  if (!fields) throw ApiError.notFound('The Odoo Manufacturing app is not installed');
  return fields;
};

const page = (req, max = 100) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), max);
  const pageNo = Math.max(Number(req.query.page) || 1, 1);
  return { limit, pageNo, offset: (pageNo - 1) * limit };
};
const paginate = (pageNo, limit, total) => ({ page: pageNo, limit, total, pages: Math.max(Math.ceil(total / limit), 1) });
const searchTerm = (req) => String(req.query.search || '').trim().slice(0, 80);
const parse = (v) => (v ? new Date(`${String(v).replace(' ', 'T')}Z`) : null);

// Odoo 17+ renamed the planned dates; resolve the names once per field set
const moNames = (fields) => ({
  start: firstField(fields, ['date_start', 'date_planned_start']),
  end: firstField(fields, ['date_finished', 'date_planned_finished']),
  deadline: firstField(fields, ['date_deadline']),
  produced: firstField(fields, ['qty_produced', 'qty_producing']),
});
const moFields = (fields) => {
  const n = moNames(fields);
  return pick(fields, ['name', 'product_id', 'product_qty', 'product_uom_id', 'state', 'origin', 'user_id', 'bom_id', 'priority', 'reservation_state', 'components_availability_state', n.start, n.end, n.deadline, n.produced].filter(Boolean));
};
const moRow = (fields) => {
  const n = moNames(fields);
  return (p) => {
    const deadline = (n.deadline && p[n.deadline]) || (n.end && p[n.end]) || null;
    return {
      id: p.id,
      reference: p.name,
      product: m2o(p.product_id),
      quantity: p.product_qty ?? 0,
      produced: n.produced ? p[n.produced] ?? 0 : null,
      uom: m2o(p.product_uom_id),
      state: p.state,
      origin: p.origin || '',
      responsible: m2o(p.user_id),
      bom: m2o(p.bom_id),
      priority: p.priority === '1',
      // available / expected / late / unavailable (Odoo 16+); older versions only have reservation_state
      components: p.components_availability_state || null,
      reservation: p.reservation_state || null,
      start: (n.start && p[n.start]) || null,
      end: (n.end && p[n.end]) || null,
      deadline,
      late: OPEN_STATES.includes(p.state) && deadline ? parse(deadline) < new Date() : false,
    };
  };
};

const woNames = (fields) => ({
  start: firstField(fields, ['date_start', 'date_planned_start']),
  end: firstField(fields, ['date_finished', 'date_planned_finished']),
});
const woFields = (fields) => {
  const n = woNames(fields);
  return pick(fields, ['name', 'production_id', 'product_id', 'workcenter_id', 'state', 'duration_expected', 'duration', 'qty_produced', 'qty_production', 'qty_remaining', n.start, n.end].filter(Boolean));
};
const woRow = (fields) => {
  const n = woNames(fields);
  return (w) => ({
    id: w.id,
    operation: w.name,
    order: m2o(w.production_id),
    product: m2o(w.product_id),
    workcenter: m2o(w.workcenter_id),
    state: w.state,
    expectedMinutes: w.duration_expected ?? null,
    realMinutes: w.duration ?? null,
    produced: w.qty_produced ?? null,
    toProduce: w.qty_production ?? null,
    start: (n.start && w[n.start]) || null,
    end: (n.end && w[n.end]) || null,
    late: WO_OPEN_STATES.includes(w.state) && n.end && w[n.end] ? parse(w[n.end]) < new Date() : false,
  });
};

// ---------- Dashboard ----------

// Odoo requests run one after another (Odoo Online rate-limits bursts); counts are made here
export const getDashboard = asyncHandler(async (req, res) => {
  const fields = await requireMrp();
  const data = await cached('manufacturing:dashboard', 60_000, async () => {
    const n = moNames(fields);
    const now = new Date();
    const startOfDay = new Date(now);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const since = new Date(now.getTime() - 13 * 86400000);
    since.setUTCHours(0, 0, 0, 0);
    const toRow = moRow(fields);

    // Open orders (draft is counted separately: not planned yet)
    const open = (await odoo('mrp.production', 'search_read', {
      domain: [['state', 'in', OPEN_STATES]],
      fields: moFields(fields),
      order: n.start ? `${n.start} asc` : 'id asc',
    })).map(toRow);
    const draft = await odoo('mrp.production', 'search_count', { domain: [['state', '=', 'draft']] });

    // Finished in the last 14 days (date_finished is the real end once an order is done)
    const doneDate = firstField(fields, ['date_finished', 'date_done', 'write_date']);
    const done = await odoo('mrp.production', 'search_read', {
      domain: [['state', '=', 'done'], [doneDate, '>=', odooDateTime(since)]],
      fields: pick(fields, [doneDate, 'product_qty', n.produced].filter(Boolean)),
    });
    const days = [];
    for (let i = 0; i < 14; i += 1) {
      const d = new Date(since.getTime() + i * 86400000);
      days.push({ date: d.toISOString().slice(0, 10), orders: 0, units: 0 });
    }
    const dayIndex = Object.fromEntries(days.map((d, i) => [d.date, i]));
    let doneToday = 0;
    for (const o of done) {
      const at = parse(o[doneDate]);
      const i = at ? dayIndex[at.toISOString().slice(0, 10)] : undefined;
      if (i === undefined) continue;
      days[i].orders += 1;
      days[i].units += (n.produced && o[n.produced]) || o.product_qty || 0;
      if (at >= startOfDay) doneToday += 1;
    }

    // Work orders and work centres (only when the Work Orders feature is on)
    const wFields = await modelFields('mrp.workorder');
    let workorders = null;
    if (wFields) {
      const rows = (await odoo('mrp.workorder', 'search_read', { domain: [['state', 'in', WO_OPEN_STATES]], fields: woFields(wFields) })).map(woRow(wFields));
      workorders = {
        ready: rows.filter((w) => w.state === 'ready').length,
        progress: rows.filter((w) => w.state === 'progress').length,
        waiting: rows.filter((w) => w.state === 'pending' || w.state === 'waiting').length,
        late: rows.filter((w) => w.late).length,
        inProgress: rows.filter((w) => w.state === 'progress').slice(0, 8),
      };
    }
    const cFields = await modelFields('mrp.workcenter');
    const workcenters = cFields
      ? (await odoo('mrp.workcenter', 'search_read', {
          domain: [],
          fields: pick(cFields, ['name', 'code', 'working_state', 'oee', 'performance', 'workorder_count', 'workorder_ready_count', 'workorder_progress_count', 'workorder_late_count']),
          order: 'name asc',
        })).map((c) => ({
          id: c.id,
          name: c.name,
          code: c.code || '',
          status: c.working_state || null,
          oee: c.oee ?? null,
          open: c.workorder_count ?? null,
          ready: c.workorder_ready_count ?? null,
          progress: c.workorder_progress_count ?? null,
          late: c.workorder_late_count ?? null,
        }))
      : null;

    const count = (s) => open.filter((o) => o.state === s).length;
    return {
      orders: {
        draft,
        confirmed: count('confirmed'),
        progress: count('progress'),
        toClose: count('to_close'),
        late: open.filter((o) => o.late).length,
        doneToday,
        unitsPlanned: open.reduce((s, o) => s + (o.quantity || 0), 0),
        componentsMissing: open.filter((o) => (o.components ? ['late', 'unavailable'].includes(o.components) : ['confirmed', 'waiting'].includes(o.reservation))).length,
      },
      workorders,
      workcenters,
      late: open.filter((o) => o.late).slice(0, 8),
      upcoming: open.filter((o) => !o.late && o.state !== 'to_close').slice(0, 8),
      output: days,
    };
  });
  res.json({ success: true, data });
});

// ---------- Manufacturing orders ----------

export const listOrders = asyncHandler(async (req, res) => {
  const fields = await requireMrp();
  const n = moNames(fields);
  const { limit, pageNo, offset } = page(req);
  const domain = [];
  const nowStr = odooDateTime(new Date());
  const lateField = n.deadline || n.end;
  switch (req.query.status) {
    case 'draft': domain.push(['state', '=', 'draft']); break;
    case 'confirmed': domain.push(['state', '=', 'confirmed']); break;
    case 'progress': domain.push(['state', '=', 'progress']); break;
    case 'to_close': domain.push(['state', '=', 'to_close']); break;
    case 'late': domain.push(['state', 'in', OPEN_STATES]); if (lateField) domain.push([lateField, '<', nowStr]); break;
    case 'done': domain.push(['state', '=', 'done']); break;
    case 'cancel': domain.push(['state', '=', 'cancel']); break;
    case 'all': break;
    default: domain.push(['state', 'in', OPEN_STATES]); // open
  }
  const term = searchTerm(req);
  if (term) domain.push('|', '|', ['name', 'ilike', term], ['origin', 'ilike', term], ['product_id.name', 'ilike', term]);
  const order = req.query.status === 'done' && n.end ? `${n.end} desc` : n.start ? `${n.start} asc` : 'id desc';

  const total = await odoo('mrp.production', 'search_count', { domain });
  const rows = await odoo('mrp.production', 'search_read', { domain, fields: moFields(fields), order, limit, offset });
  res.json({ success: true, data: rows.map(moRow(fields)), pagination: paginate(pageNo, limit, total) });
});

export const getOrder = asyncHandler(async (req, res) => {
  const fields = await requireMrp();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Manufacturing order not found');
  const [mo] = await odoo('mrp.production', 'search_read', {
    domain: [['id', '=', id]],
    fields: [...moFields(fields), ...pick(fields, ['move_raw_ids', 'workorder_ids'])],
    limit: 1,
  });
  if (!mo) throw ApiError.notFound('Manufacturing order not found');

  const moveFields = await modelFields('stock.move');
  const components = mo.move_raw_ids?.length && moveFields
    ? await odoo('stock.move', 'search_read', {
        domain: [['id', 'in', mo.move_raw_ids]],
        fields: pick(moveFields, ['product_id', 'product_uom_qty', 'quantity', 'product_uom', 'state', 'forecast_availability']),
      })
    : [];
  const wFields = await modelFields('mrp.workorder');
  const workorders = mo.workorder_ids?.length && wFields
    ? await odoo('mrp.workorder', 'search_read', { domain: [['id', 'in', mo.workorder_ids]], fields: woFields(wFields), order: 'id asc' })
    : [];

  res.json({
    success: true,
    data: {
      ...moRow(fields)(mo),
      components: components.map((m) => ({
        id: m.id,
        product: m2o(m.product_id),
        toConsume: m.product_uom_qty ?? null,
        consumed: m.quantity ?? null,
        uom: m2o(m.product_uom),
        state: m.state,
        available: m.forecast_availability ?? null,
      })),
      workorders: wFields ? workorders.map(woRow(wFields)) : [],
    },
  });
});

// ---------- Work orders ----------

export const listWorkorders = asyncHandler(async (req, res) => {
  await requireMrp();
  const wFields = await modelFields('mrp.workorder');
  if (!wFields) throw ApiError.notFound('Work orders are not enabled in Odoo Manufacturing');
  const n = woNames(wFields);
  const { limit, pageNo, offset } = page(req);
  const domain = [];
  switch (req.query.status) {
    case 'ready': domain.push(['state', '=', 'ready']); break;
    case 'progress': domain.push(['state', '=', 'progress']); break;
    case 'waiting': domain.push(['state', 'in', ['pending', 'waiting']]); break;
    case 'late': domain.push(['state', 'in', WO_OPEN_STATES]); if (n.end) domain.push([n.end, '<', odooDateTime(new Date())]); break;
    case 'done': domain.push(['state', '=', 'done']); break;
    case 'all': break;
    default: domain.push(['state', 'in', WO_OPEN_STATES]);
  }
  if (req.query.workcenter) domain.push(['workcenter_id', '=', Number(req.query.workcenter)]);
  const term = searchTerm(req);
  if (term) domain.push('|', '|', ['name', 'ilike', term], ['production_id.name', 'ilike', term], ['product_id.name', 'ilike', term]);
  const order = n.start ? `${n.start} asc` : 'id asc';

  const total = await odoo('mrp.workorder', 'search_count', { domain });
  const rows = await odoo('mrp.workorder', 'search_read', { domain, fields: woFields(wFields), order, limit, offset });
  res.json({ success: true, data: rows.map(woRow(wFields)), pagination: paginate(pageNo, limit, total) });
});

// ---------- Work centres ----------

export const listWorkcenters = asyncHandler(async (req, res) => {
  await requireMrp();
  const cFields = await modelFields('mrp.workcenter');
  if (!cFields) throw ApiError.notFound('Work centres are not enabled in Odoo Manufacturing');
  const rows = await odoo('mrp.workcenter', 'search_read', {
    domain: [],
    fields: pick(cFields, ['name', 'code', 'working_state', 'oee', 'oee_target', 'performance', 'time_efficiency', 'capacity', 'default_capacity', 'workorder_count', 'workorder_ready_count', 'workorder_progress_count', 'workorder_late_count']),
    order: 'name asc',
  });
  res.json({
    success: true,
    data: rows.map((c) => ({
      id: c.id,
      name: c.name,
      code: c.code || '',
      status: c.working_state || null,
      oee: c.oee ?? null,
      oeeTarget: c.oee_target ?? null,
      performance: c.performance ?? null,
      efficiency: c.time_efficiency ?? null,
      capacity: c.default_capacity ?? c.capacity ?? null,
      open: c.workorder_count ?? null,
      ready: c.workorder_ready_count ?? null,
      progress: c.workorder_progress_count ?? null,
      late: c.workorder_late_count ?? null,
    })),
  });
});
