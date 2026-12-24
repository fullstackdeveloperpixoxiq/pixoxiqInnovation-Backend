import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { isOdooEnabled } from '../../services/odoo.js';
import { modelFields, pick, m2o, hrCall as odoo, cached, odooDateTime } from '../hr/hrOdoo.js';

// Warehouse portal API (pixoxiq.com/department/warehouse). Read only, live from Odoo Inventory.
// Nothing is copied into MongoDB and no sample data is ever returned.

// Products at or below this quantity are listed as "low stock". Odoo has no reordering rules set up,
// so this is a plain display threshold, shown as such in the portal.
export const LOW_STOCK_QTY = 5;
const OPEN_STATES = ['confirmed', 'waiting', 'assigned'];
const TYPE_CODES = ['incoming', 'outgoing', 'internal'];

const requireInventory = async () => {
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected');
  const fields = await modelFields('stock.picking');
  if (!fields) throw ApiError.notFound('The Odoo Inventory app is not installed');
};

// Odoo 17+ marks tracked products with is_storable; older versions use type = 'product'
const storableDomain = async () => {
  const fields = await modelFields('product.product');
  return fields?.has('is_storable') ? [['is_storable', '=', true]] : [['type', '=', 'product']];
};

const page = (req, max = 100) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), max);
  const pageNo = Math.max(Number(req.query.page) || 1, 1);
  return { limit, pageNo, offset: (pageNo - 1) * limit };
};
const paginate = (pageNo, limit, total) => ({ page: pageNo, limit, total, pages: Math.max(Math.ceil(total / limit), 1) });
const searchTerm = (req) => String(req.query.search || '').trim().slice(0, 80);

const transferRow = (p) => ({
  id: p.id,
  reference: p.name,
  type: p.picking_type_code || null,
  operation: m2o(p.picking_type_id),
  partner: m2o(p.partner_id),
  origin: p.origin || '',
  state: p.state,
  scheduledDate: p.scheduled_date || null,
  deadline: p.date_deadline || null,
  doneDate: p.date_done || null,
  from: m2o(p.location_id),
  to: m2o(p.location_dest_id),
  responsible: m2o(p.user_id),
  late: OPEN_STATES.includes(p.state) && p.scheduled_date ? new Date(`${p.scheduled_date.replace(' ', 'T')}Z`) < new Date() : false,
});
const PICKING_FIELDS = ['name', 'picking_type_code', 'picking_type_id', 'partner_id', 'origin', 'state', 'scheduled_date', 'date_deadline', 'date_done', 'location_id', 'location_dest_id', 'user_id'];

const productRow = (p) => ({
  id: p.id,
  name: p.display_name || p.name,
  code: p.default_code || '',
  barcode: p.barcode || '',
  category: m2o(p.categ_id),
  uom: m2o(p.uom_id),
  onHand: p.qty_available ?? 0,
  forecast: p.virtual_available ?? null,
  cost: p.standard_price ?? null,
});
const PRODUCT_FIELDS = ['display_name', 'default_code', 'barcode', 'categ_id', 'uom_id', 'qty_available', 'virtual_available', 'standard_price'];

// ---------- Dashboard ----------

// Six Odoo requests, one after another (Odoo Online rate-limits bursts); counts are made here
export const getDashboard = asyncHandler(async (req, res) => {
  await requireInventory();
  const data = await cached('warehouse:dashboard', 60_000, async () => {
    const storable = await storableDomain();
    const now = new Date();
    const nowStr = odooDateTime(now);
    const startOfDay = new Date(now);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const since = new Date(now.getTime() - 13 * 86400000);
    since.setUTCHours(0, 0, 0, 0);

    const pickingFields = await modelFields('stock.picking');
    const quantFields = await modelFields('stock.quant');
    const moveFields = await modelFields('stock.move');

    const warehouses = await odoo('stock.warehouse', 'search_read', { domain: [], fields: ['name', 'code'] });

    // Products: counts and the low stock list from one read
    // qty_available is computed (not stored), so Odoo cannot sort by it: sorted here
    const products = (await odoo('product.product', 'search_read', { domain: storable, fields: PRODUCT_FIELDS })).sort(
      (a, b) => (a.qty_available ?? 0) - (b.qty_available ?? 0) || a.id - b.id
    );
    const outOfStock = products.filter((p) => (p.qty_available ?? 0) <= 0).length;
    const lowStock = products.filter((p) => p.qty_available > 0 && p.qty_available <= LOW_STOCK_QTY).length;

    // Open transfers and today's done ones
    const open = await odoo('stock.picking', 'search_read', {
      domain: [['state', 'in', OPEN_STATES]],
      fields: pick(pickingFields, PICKING_FIELDS),
      order: 'scheduled_date asc',
    });
    const doneToday = pickingFields.has('date_done')
      ? await odoo('stock.picking', 'search_read', {
          domain: [['state', '=', 'done'], ['date_done', '>=', odooDateTime(startOfDay)]],
          fields: ['picking_type_code'],
        })
      : null;
    const rows = open.map(transferRow);
    const transfers = {};
    for (const code of TYPE_CODES) {
      const mine = rows.filter((r) => r.type === code);
      transfers[code] = {
        ready: mine.filter((r) => r.state === 'assigned').length,
        waiting: mine.filter((r) => r.state !== 'assigned').length,
        late: mine.filter((r) => r.late).length,
        doneToday: doneToday ? doneToday.filter((d) => d.picking_type_code === code).length : null,
      };
    }

    // Stock on hand in internal locations (quantity, reserved, value when Odoo values stock)
    const quants = await odoo('stock.quant', 'search_read', {
      domain: [['location_id.usage', '=', 'internal']],
      fields: pick(quantFields, ['location_id', 'quantity', 'reserved_quantity', 'value']),
    });
    const byLocation = {};
    let totalQty = 0;
    let reservedQty = 0;
    let totalValue = quantFields.has('value') ? 0 : null;
    for (const q of quants) {
      totalQty += q.quantity || 0;
      reservedQty += q.reserved_quantity || 0;
      if (totalValue !== null) totalValue += q.value || 0;
      const loc = m2o(q.location_id);
      if (loc) byLocation[loc.id] = { id: loc.id, name: loc.name, quantity: (byLocation[loc.id]?.quantity || 0) + (q.quantity || 0) };
    }

    // Done moves of the last 14 days for the in / out chart
    const moves = await odoo('stock.move', 'search_read', {
      domain: [['state', '=', 'done'], ['date', '>=', odooDateTime(since)]],
      fields: pick(moveFields, ['date', 'picking_code', 'quantity', 'product_uom_qty']),
    });
    const days = [];
    for (let i = 0; i < 14; i += 1) {
      const d = new Date(since.getTime() + i * 86400000);
      days.push({ date: d.toISOString().slice(0, 10), incoming: 0, outgoing: 0 });
    }
    const dayIndex = Object.fromEntries(days.map((d, i) => [d.date, i]));
    for (const m of moves) {
      const i = dayIndex[String(m.date).slice(0, 10)];
      const qty = m.quantity ?? m.product_uom_qty ?? 0;
      if (i === undefined) continue;
      if (m.picking_code === 'incoming') days[i].incoming += qty;
      if (m.picking_code === 'outgoing') days[i].outgoing += qty;
    }

    return {
      warehouses: warehouses.map((w) => ({ id: w.id, name: w.name, code: w.code })),
      stock: { products: products.length, outOfStock, lowStock, lowStockQty: LOW_STOCK_QTY, totalQty, reservedQty, totalValue },
      transfers,
      locations: Object.values(byLocation).sort((x, y) => y.quantity - x.quantity),
      upcoming: rows.filter((r) => !r.late).slice(0, 8),
      late: rows.filter((r) => r.late).slice(0, 8),
      lowStockProducts: products.filter((p) => (p.qty_available ?? 0) <= LOW_STOCK_QTY).slice(0, 8).map(productRow),
      movements: days,
    };
  });
  res.json({ success: true, data });
});

// ---------- Stock (products on hand) ----------

export const listStock = asyncHandler(async (req, res) => {
  await requireInventory();
  const { limit, pageNo, offset } = page(req);
  const domain = await storableDomain();
  const term = searchTerm(req);
  if (term) domain.push('|', '|', ['name', 'ilike', term], ['default_code', 'ilike', term], ['barcode', 'ilike', term]);
  const level = req.query.level;
  if (level === 'out') domain.push(['qty_available', '<=', 0]);
  if (level === 'low') domain.push(['qty_available', '>', 0], ['qty_available', '<=', LOW_STOCK_QTY]);
  if (level === 'in') domain.push(['qty_available', '>', 0]);
  if (req.query.category) domain.push(['categ_id', '=', Number(req.query.category)]);

  let total;
  let rows;
  if (req.query.sort === 'qty' || req.query.sort === '-qty') {
    // On-hand quantity is computed (not stored), so Odoo cannot sort by it: read the matches, sort here
    const all = await odoo('product.product', 'search_read', { domain, fields: PRODUCT_FIELDS });
    const dir = req.query.sort === 'qty' ? -1 : 1;
    all.sort((a, b) => dir * ((a.qty_available ?? 0) - (b.qty_available ?? 0)) || a.id - b.id);
    total = all.length;
    rows = all.slice(offset, offset + limit);
  } else {
    const order = req.query.sort === 'code' ? 'default_code asc' : 'name asc';
    total = await odoo('product.product', 'search_count', { domain });
    rows = await odoo('product.product', 'search_read', { domain, fields: PRODUCT_FIELDS, order, limit, offset });
  }
  res.json({ success: true, data: rows.map(productRow), pagination: paginate(pageNo, limit, total), lowStockQty: LOW_STOCK_QTY });
});

// Where a product is stored: quantity per internal location
export const getProductStock = asyncHandler(async (req, res) => {
  await requireInventory();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Product not found');
  const [product] = await odoo('product.product', 'search_read', { domain: [['id', '=', id]], fields: PRODUCT_FIELDS, limit: 1 });
  if (!product) throw ApiError.notFound('Product not found');
  const quantFields = await modelFields('stock.quant');
  const quants = await odoo('stock.quant', 'search_read', {
    domain: [['product_id', '=', id], ['location_id.usage', '=', 'internal']],
    fields: pick(quantFields, ['location_id', 'quantity', 'reserved_quantity', 'available_quantity']),
  });
  res.json({
    success: true,
    data: {
      ...productRow(product),
      locations: quants.map((q) => ({
        location: m2o(q.location_id),
        quantity: q.quantity || 0,
        reserved: q.reserved_quantity || 0,
        available: q.available_quantity ?? (q.quantity || 0) - (q.reserved_quantity || 0),
      })),
    },
  });
});

// ---------- Transfers (receipts, deliveries, internal) ----------

export const listTransfers = asyncHandler(async (req, res) => {
  await requireInventory();
  const { limit, pageNo, offset } = page(req);
  const pickingFields = await modelFields('stock.picking');
  const domain = [];
  if (TYPE_CODES.includes(req.query.type)) domain.push(['picking_type_code', '=', req.query.type]);
  const nowStr = odooDateTime(new Date());
  switch (req.query.status) {
    case 'ready': domain.push(['state', '=', 'assigned']); break;
    case 'waiting': domain.push(['state', 'in', ['confirmed', 'waiting']]); break;
    case 'late': domain.push(['state', 'in', OPEN_STATES], ['scheduled_date', '<', nowStr]); break;
    case 'done': domain.push(['state', '=', 'done']); break;
    case 'cancel': domain.push(['state', '=', 'cancel']); break;
    case 'draft': domain.push(['state', '=', 'draft']); break;
    case 'all': break;
    default: domain.push(['state', 'in', OPEN_STATES]); // open
  }
  const term = searchTerm(req);
  if (term) domain.push('|', '|', ['name', 'ilike', term], ['origin', 'ilike', term], ['partner_id.name', 'ilike', term]);
  const order = req.query.status === 'done' ? 'date_done desc' : 'scheduled_date asc';

  const total = await odoo('stock.picking', 'search_count', { domain });
  const rows = await odoo('stock.picking', 'search_read', { domain, fields: pick(pickingFields, PICKING_FIELDS), order, limit, offset });
  res.json({ success: true, data: rows.map(transferRow), pagination: paginate(pageNo, limit, total) });
});

export const getTransfer = asyncHandler(async (req, res) => {
  await requireInventory();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Transfer not found');
  const pickingFields = await modelFields('stock.picking');
  const [p] = await odoo('stock.picking', 'search_read', {
    domain: [['id', '=', id]],
    fields: pick(pickingFields, [...PICKING_FIELDS, 'move_ids', 'note']),
    limit: 1,
  });
  if (!p) throw ApiError.notFound('Transfer not found');
  const moveFields = await modelFields('stock.move');
  const moves = p.move_ids?.length
    ? await odoo('stock.move', 'search_read', {
        domain: [['id', 'in', p.move_ids]],
        fields: pick(moveFields, ['product_id', 'product_uom_qty', 'quantity', 'product_uom', 'state']),
      })
    : [];
  res.json({
    success: true,
    data: {
      ...transferRow(p),
      note: typeof p.note === 'string' ? p.note.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '',
      lines: moves.map((m) => ({
        id: m.id,
        product: m2o(m.product_id),
        demand: m.product_uom_qty ?? null,
        done: m.quantity ?? null,
        uom: m2o(m.product_uom),
        state: m.state,
      })),
    },
  });
});

// ---------- Locations ----------

export const listLocations = asyncHandler(async (req, res) => {
  await requireInventory();
  const locations = await odoo('stock.location', 'search_read', { domain: [['usage', '=', 'internal']], fields: ['complete_name', 'warehouse_id'], order: 'complete_name asc' });
  const quants = await odoo('stock.quant', 'search_read', { domain: [['location_id.usage', '=', 'internal']], fields: ['location_id', 'product_id', 'quantity'] });
  const stats = {};
  for (const q of quants) {
    const id = m2o(q.location_id)?.id;
    if (!id) continue;
    stats[id] ||= { quantity: 0, products: new Set() };
    stats[id].quantity += q.quantity || 0;
    if (q.quantity > 0) stats[id].products.add(m2o(q.product_id)?.id);
  }
  res.json({
    success: true,
    data: locations.map((l) => ({
      id: l.id,
      name: l.complete_name,
      warehouse: m2o(l.warehouse_id),
      quantity: stats[l.id]?.quantity || 0,
      products: stats[l.id]?.products.size || 0,
    })),
  });
});
