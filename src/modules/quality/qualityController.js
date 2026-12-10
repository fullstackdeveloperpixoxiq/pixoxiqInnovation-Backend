import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { isOdooEnabled } from '../../services/odoo.js';
import { modelFields, pick, firstField, m2o, hrCall as odoo, cached, odooDateTime } from '../hr/hrOdoo.js';

// Quality check portal API (pixoxiq.com/department/qc). Read only, live from the Odoo Quality app
// (quality.check, quality.alert, quality.point). Nothing is copied into MongoDB and no sample data is returned.

const requireQuality = async () => {
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected');
  const fields = await modelFields('quality.check');
  if (!fields) throw ApiError.notFound('The Odoo Quality app is not installed');
  return fields;
};

const page = (req, max = 100) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), max);
  const pageNo = Math.max(Number(req.query.page) || 1, 1);
  return { limit, pageNo, offset: (pageNo - 1) * limit };
};
const paginate = (pageNo, limit, total) => ({ page: pageNo, limit, total, pages: Math.max(Math.ceil(total / limit), 1) });
const searchTerm = (req) => String(req.query.search || '').trim().slice(0, 80);
const html = (v) => (typeof v === 'string' ? v.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : '');
const daysAgo = (n) => odooDateTime(new Date(Date.now() - n * 86400000));

// ---------- Checks ----------

const CHECK_FIELDS = (f) =>
  pick(f, ['name', 'title', 'point_id', 'product_id', 'lot_id', 'lot_name', 'picking_id', 'production_id', 'workorder_id', 'team_id', 'user_id', 'quality_state', 'control_date', 'test_type', 'measure', 'measure_success', 'norm_unit', 'partner_id', 'create_date']);

const checkRow = (c) => ({
  id: c.id,
  reference: c.name || `QC-${c.id}`,
  title: c.title || (Array.isArray(c.point_id) ? c.point_id[1] : ''),
  point: m2o(c.point_id),
  product: m2o(c.product_id),
  lot: m2o(c.lot_id) || (c.lot_name ? { id: null, name: c.lot_name } : null),
  transfer: m2o(c.picking_id),
  production: m2o(c.production_id),
  workorder: m2o(c.workorder_id),
  team: m2o(c.team_id),
  user: m2o(c.user_id),
  partner: m2o(c.partner_id),
  state: c.quality_state || 'none', // none = to do, pass, fail
  date: c.control_date || null,
  created: c.create_date || null,
  testType: c.test_type || null,
  measure: c.test_type === 'measure' ? c.measure ?? null : null,
  measureOk: c.measure_success || null,
  unit: c.norm_unit || '',
});

export const listChecks = asyncHandler(async (req, res) => {
  const f = await requireQuality();
  const { limit, pageNo, offset } = page(req);
  const domain = [];
  if (['none', 'pass', 'fail'].includes(req.query.state)) domain.push(['quality_state', '=', req.query.state]);
  if (req.query.team && f.has('team_id')) domain.push(['team_id', '=', Number(req.query.team)]);
  const term = searchTerm(req);
  if (term) {
    const ors = [['name', 'ilike', term], ['product_id.name', 'ilike', term]];
    if (f.has('picking_id')) ors.push(['picking_id.name', 'ilike', term]);
    if (f.has('production_id')) ors.push(['production_id.name', 'ilike', term]);
    if (f.has('lot_id')) ors.push(['lot_id.name', 'ilike', term]);
    domain.push(...Array(ors.length - 1).fill('|'), ...ors);
  }
  const order = req.query.state === 'none' ? 'create_date asc, id asc' : `${firstField(f, ['control_date', 'create_date'])} desc, id desc`;
  const total = await odoo('quality.check', 'search_count', { domain });
  const rows = await odoo('quality.check', 'search_read', { domain, fields: CHECK_FIELDS(f), order, limit, offset });
  res.json({ success: true, data: rows.map(checkRow), pagination: paginate(pageNo, limit, total) });
});

export const getCheck = asyncHandler(async (req, res) => {
  const f = await requireQuality();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Quality check not found');
  const [c] = await odoo('quality.check', 'search_read', {
    domain: [['id', '=', id]],
    fields: [...CHECK_FIELDS(f), ...pick(f, ['note', 'additional_note', 'picture', 'qty_line', 'qty_to_test', 'qty_tested', 'qty_failed', 'failure_message', 'alert_ids'])],
    limit: 1,
  });
  if (!c) throw ApiError.notFound('Quality check not found');

  // Norm and tolerances live on the control point
  let point = null;
  const pf = await modelFields('quality.point');
  if (c.point_id && pf) {
    const [p] = await odoo('quality.point', 'search_read', { domain: [['id', '=', c.point_id[0]]], fields: pick(pf, ['norm', 'tolerance_min', 'tolerance_max', 'norm_unit', 'note']), limit: 1 });
    if (p) point = { norm: p.norm ?? null, min: p.tolerance_min ?? null, max: p.tolerance_max ?? null, unit: p.norm_unit || '', instructions: html(p.note) };
  }
  const af = await modelFields('quality.alert');
  const alerts = c.alert_ids?.length && af
    ? (await odoo('quality.alert', 'search_read', { domain: [['id', 'in', c.alert_ids]], fields: pick(af, ['name', 'title', 'stage_id', 'priority']) })).map((a) => ({ id: a.id, reference: a.name, title: a.title || '', stage: m2o(a.stage_id), priority: Number(a.priority) || 0 }))
    : [];

  res.json({
    success: true,
    data: {
      ...checkRow(c),
      note: html(c.note),
      additionalNote: html(c.additional_note),
      failureMessage: html(c.failure_message),
      picture: c.picture ? `data:image/png;base64,${c.picture}` : null,
      qtyToTest: c.qty_to_test ?? null,
      qtyTested: c.qty_tested ?? null,
      qtyFailed: c.qty_failed ?? null,
      point,
      alerts,
    },
  });
});

// ---------- Alerts ----------

const ALERT_FIELDS = (f) =>
  pick(f, ['name', 'title', 'product_id', 'product_tmpl_id', 'lot_id', 'picking_id', 'production_id', 'workorder_id', 'team_id', 'user_id', 'stage_id', 'priority', 'date_assign', 'date_close', 'reason_id', 'tag_ids', 'partner_id', 'create_date', 'check_id']);

const alertRow = (a) => ({
  id: a.id,
  reference: a.name || `QA-${a.id}`,
  title: a.title || '',
  product: m2o(a.product_id) || m2o(a.product_tmpl_id),
  lot: m2o(a.lot_id),
  transfer: m2o(a.picking_id),
  production: m2o(a.production_id),
  workorder: m2o(a.workorder_id),
  team: m2o(a.team_id),
  user: m2o(a.user_id),
  stage: m2o(a.stage_id),
  priority: Number(a.priority) || 0,
  reason: m2o(a.reason_id),
  partner: m2o(a.partner_id),
  check: m2o(a.check_id),
  created: a.create_date || null,
  assigned: a.date_assign || null,
  closed: a.date_close || null,
  open: !a.date_close,
});

const requireAlerts = async () => {
  await requireQuality();
  const f = await modelFields('quality.alert');
  if (!f) throw ApiError.notFound('Quality alerts are not available in this Odoo');
  return f;
};

export const listAlerts = asyncHandler(async (req, res) => {
  const f = await requireAlerts();
  const { limit, pageNo, offset } = page(req);
  const domain = [];
  if (f.has('date_close')) {
    if (req.query.status === 'closed') domain.push(['date_close', '!=', false]);
    else if (req.query.status !== 'all') domain.push(['date_close', '=', false]);
  }
  const term = searchTerm(req);
  if (term) domain.push('|', '|', ['name', 'ilike', term], ['title', 'ilike', term], ['product_id.name', 'ilike', term]);
  const total = await odoo('quality.alert', 'search_count', { domain });
  const rows = await odoo('quality.alert', 'search_read', { domain, fields: ALERT_FIELDS(f), order: 'priority desc, create_date desc, id desc', limit, offset });
  const tagIds = [...new Set(rows.flatMap((r) => r.tag_ids || []))];
  const tags = tagIds.length && (await modelFields('quality.tag')) ? await odoo('quality.tag', 'search_read', { domain: [['id', 'in', tagIds]], fields: ['name'] }) : [];
  const tagName = Object.fromEntries(tags.map((t) => [t.id, t.name]));
  res.json({ success: true, data: rows.map((r) => ({ ...alertRow(r), tags: (r.tag_ids || []).map((t) => tagName[t]).filter(Boolean) })), pagination: paginate(pageNo, limit, total) });
});

export const getAlert = asyncHandler(async (req, res) => {
  const f = await requireAlerts();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Quality alert not found');
  const [a] = await odoo('quality.alert', 'search_read', {
    domain: [['id', '=', id]],
    fields: [...ALERT_FIELDS(f), ...pick(f, ['description', 'action_corrective', 'action_preventive'])],
    limit: 1,
  });
  if (!a) throw ApiError.notFound('Quality alert not found');
  res.json({
    success: true,
    data: { ...alertRow(a), description: html(a.description), corrective: html(a.action_corrective), preventive: html(a.action_preventive) },
  });
});

// ---------- Control points ----------

export const listPoints = asyncHandler(async (req, res) => {
  await requireQuality();
  const f = await modelFields('quality.point');
  if (!f) throw ApiError.notFound('Quality control points are not available in this Odoo');
  const term = searchTerm(req);
  const domain = term ? ['|', ['name', 'ilike', term], ['title', 'ilike', term]] : [];
  const rows = await odoo('quality.point', 'search_read', {
    domain,
    fields: pick(f, ['name', 'title', 'product_ids', 'picking_type_ids', 'operation_id', 'test_type_id', 'test_type', 'measure_frequency_type', 'measure_frequency_value', 'measure_frequency_unit', 'measure_frequency_unit_value', 'team_id', 'user_id', 'norm', 'tolerance_min', 'tolerance_max', 'norm_unit']),
    order: 'sequence asc, id asc',
    limit: 200,
  });
  // Names of products and operation types, read once
  const productIds = [...new Set(rows.flatMap((r) => r.product_ids || []))].slice(0, 500);
  const typeIds = [...new Set(rows.flatMap((r) => r.picking_type_ids || []))];
  const products = productIds.length ? await odoo('product.product', 'search_read', { domain: [['id', 'in', productIds]], fields: ['display_name'] }) : [];
  const types = typeIds.length ? await odoo('stock.picking.type', 'search_read', { domain: [['id', 'in', typeIds]], fields: ['display_name'] }) : [];
  const pName = Object.fromEntries(products.map((p) => [p.id, p.display_name]));
  const tName = Object.fromEntries(types.map((t) => [t.id, t.display_name]));
  res.json({
    success: true,
    data: rows.map((r) => ({
      id: r.id,
      reference: r.name,
      title: r.title || '',
      testType: m2o(r.test_type_id)?.name || r.test_type || null,
      products: (r.product_ids || []).map((id) => pName[id]).filter(Boolean),
      operations: (r.picking_type_ids || []).map((id) => tName[id]).filter(Boolean),
      workOperation: m2o(r.operation_id),
      frequency: r.measure_frequency_type || 'all',
      frequencyValue: r.measure_frequency_value ?? null,
      frequencyUnit: r.measure_frequency_unit || null,
      frequencyUnitValue: r.measure_frequency_unit_value ?? null,
      team: m2o(r.team_id),
      user: m2o(r.user_id),
      norm: r.test_type === 'measure' || r.norm ? { value: r.norm ?? null, min: r.tolerance_min ?? null, max: r.tolerance_max ?? null, unit: r.norm_unit || '' } : null,
    })),
  });
});

// ---------- Dashboard ----------

export const getDashboard = asyncHandler(async (req, res) => {
  const f = await requireQuality();
  const data = await cached('quality:dashboard', 60_000, async () => {
    const count = (domain) => odoo('quality.check', 'search_count', { domain });
    const dateField = firstField(f, ['control_date', 'write_date']);
    const since30 = daysAgo(30);

    const [todo, passed30, failed30] = await Promise.all([
      count([['quality_state', '=', 'none']]),
      count([['quality_state', '=', 'pass'], [dateField, '>=', since30]]),
      count([['quality_state', '=', 'fail'], [dateField, '>=', since30]]),
    ]);

    // Pass / fail per day, last 14 days
    const since14 = daysAgo(13).slice(0, 10);
    const done = await odoo('quality.check', 'search_read', { domain: [['quality_state', 'in', ['pass', 'fail']], [dateField, '>=', `${since14} 00:00:00`]], fields: [dateField, 'quality_state', ...pick(f, ['product_id'])] });
    const days = [];
    for (let i = 13; i >= 0; i -= 1) days.push({ day: new Date(Date.now() - i * 86400000).toISOString().slice(0, 10), pass: 0, fail: 0 });
    const dayIndex = Object.fromEntries(days.map((d, i) => [d.day, i]));
    const failByProduct = {};
    for (const c of done) {
      const i = dayIndex[String(c[dateField]).slice(0, 10)];
      if (i !== undefined) days[i][c.quality_state] += 1;
      if (c.quality_state === 'fail' && c.product_id) {
        const p = (failByProduct[c.product_id[0]] ||= { id: c.product_id[0], name: c.product_id[1], fails: 0 });
        p.fails += 1;
      }
    }

    const fields = CHECK_FIELDS(f);
    const pending = (await odoo('quality.check', 'search_read', { domain: [['quality_state', '=', 'none']], fields, order: 'create_date asc, id asc', limit: 8 })).map(checkRow);
    const recentFails = (await odoo('quality.check', 'search_read', { domain: [['quality_state', '=', 'fail']], fields, order: `${dateField} desc, id desc`, limit: 8 })).map(checkRow);

    // Alerts and control points, when those models exist
    const af = await modelFields('quality.alert');
    let alerts = null;
    if (af) {
      const openDomain = af.has('date_close') ? [['date_close', '=', false]] : [];
      const [open, urgent, recent] = await Promise.all([
        odoo('quality.alert', 'search_count', { domain: openDomain }),
        af.has('priority') ? odoo('quality.alert', 'search_count', { domain: [...openDomain, ['priority', 'in', ['2', '3']]] }) : 0,
        odoo('quality.alert', 'search_read', { domain: openDomain, fields: ALERT_FIELDS(af), order: 'priority desc, create_date desc', limit: 6 }),
      ]);
      // Open alerts per stage
      const byStage = {};
      if (af.has('stage_id')) {
        const all = await odoo('quality.alert', 'search_read', { domain: openDomain, fields: ['stage_id'] });
        for (const a of all) {
          const k = a.stage_id ? a.stage_id[1] : 'No stage';
          byStage[k] = (byStage[k] || 0) + 1;
        }
      }
      alerts = { open, urgent, recent: recent.map(alertRow), byStage: Object.entries(byStage).map(([stage, n]) => ({ stage, count: n })) };
    }
    const pf = await modelFields('quality.point');
    const points = pf ? await odoo('quality.point', 'search_count', { domain: [] }) : null;

    const total30 = passed30 + failed30;
    return {
      todo,
      passed30,
      failed30,
      passRate30: total30 ? Math.round((passed30 / total30) * 1000) / 10 : null,
      days,
      topFailing: Object.values(failByProduct).sort((a, b) => b.fails - a.fails).slice(0, 6),
      pending,
      recentFails,
      alerts,
      points,
    };
  });
  res.json({ success: true, data });
});
