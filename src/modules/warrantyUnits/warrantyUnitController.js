import Product from '../../models/Product.js';
import WarrantyRun from '../../models/WarrantyRun.js';
import WarrantyUnit from '../../models/WarrantyUnit.js';
import { usesPermissions } from '../../middleware/auth.js';
import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { buildListQuery, paginate } from '../../utils/queryBuilder.js';
import { cached, hrCall as odoo, requireModel } from '../hr/hrOdoo.js';
import { STATUSES, daysLeft, isDateKey, newCode, parseCode, statusFilter, statusOf, today, warrantyEndFor } from './warrantyDates.js';

// Warranty portal: a unique ID per product piece, and the warranty that starts on its sale date.
//
//   manager: creates IDs for a product + batch, prints them, records the dispatch, corrects mistakes
//   sales:   opens an ID (QR scan or typed) and starts its warranty with the sale date, once
//   public:  shop staff do the same without an account at pixoxiq.com/warranty (see the end of this file)
//
// Separate from modules/warranty, which reads Odoo serial numbers and counts from the delivery date.

const MAX_PER_RUN = 1000;

/** Superadmins, older admin accounts, and accounts with "Warranty IDs" ticked */
export const canManage = (admin) =>
  admin.role === 'superadmin' || (usesPermissions(admin) ? admin.permissions.includes('warrantyIds') : admin.role === 'admin');

export const manageOnly = (req, res, next) =>
  next(canManage(req.admin) ? undefined : ApiError.forbidden('Only a warranty manager can do this'));

const text = (value, max, name) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length > max) throw ApiError.badRequest(`${name} is too long`);
  return s;
};

const reasonFrom = (body) => {
  const reason = text(body?.reason, 300, 'Reason');
  if (reason.length < 3) throw ApiError.badRequest('Write the reason for this change');
  return reason;
};

// Customer details only for managers and for the person who entered them
const view = (unit, admin) => {
  const u = unit.toJSON();
  const day = today();
  const own = u.startedBy && String(u.startedBy) === String(admin._id);
  const full = canManage(admin) || own;
  return {
    id: u.id,
    code: u.code,
    run: u.run,
    productName: u.productName,
    sku: u.sku,
    batchNo: u.batchNo,
    warranty: u.warranty,
    dispatchDate: u.dispatchDate,
    dealer: u.dealer,
    referenceNo: u.referenceNo,
    saleDate: u.saleDate,
    warrantyEnd: u.warrantyEnd,
    startedAt: u.startedAt,
    status: statusOf(u, day),
    daysLeft: daysLeft(u, day),
    ...(full && { customerName: u.customerName, customerPhone: u.customerPhone, invoiceNo: u.invoiceNo, startedByName: u.startedByName }),
    ...(canManage(admin) && { history: u.history }),
  };
};

const findUnit = async (param) => {
  const code = parseCode(param);
  if (!code) throw ApiError.badRequest('Enter the full ID, for example PX-7K4M-92QD');
  const unit = await WarrantyUnit.findOne({ code });
  if (!unit) throw ApiError.notFound(`${code} is not a Pixoxiq warranty ID. Check the letters and numbers on the label.`);
  return unit;
};

const checkSaleDate = (saleDate, unit) => {
  if (!isDateKey(saleDate)) throw ApiError.badRequest('Choose the sale date');
  if (saleDate > today()) throw ApiError.badRequest('The sale date cannot be in the future');
  if (unit.dispatchDate && saleDate < unit.dispatchDate) {
    throw ApiError.badRequest(`The sale date cannot be before the dispatch date (${unit.dispatchDate})`);
  }
};

// ---------- Units (sales and managers) ----------

// GET /api/warranty-units?search=&status=&run=&page=&limit=
// Managers see every ID; sales accounts see the warranties they started themselves.
export const listUnits = asyncHandler(async (req, res) => {
  const scope = canManage(req.admin) ? {} : { startedBy: req.admin._id };
  const day = today();
  const status = STATUSES.includes(req.query.status) ? req.query.status : '';

  // An ID typed without dashes, or a scanned QR link, still finds its unit
  const code = parseCode(req.query.search);
  const search = code && (await WarrantyUnit.exists({ code })) ? code : req.query.search;
  const { filter, page, limit, skip } = buildListQuery({ ...req.query, search }, {
    searchFields: ['code', 'productName', 'sku', 'batchNo', 'dealer', 'referenceNo', 'customerName', 'customerPhone', 'invoiceNo'],
    filterFields: ['run'],
  });
  const where = { $and: [filter, scope, statusFilter(status, day)] };

  const [items, total, notStarted, active, out] = await Promise.all([
    WarrantyUnit.find(where).sort('-startedAt -createdAt code').skip(skip).limit(limit),
    WarrantyUnit.countDocuments(where),
    ...STATUSES.map((s) => WarrantyUnit.countDocuments({ $and: [scope, statusFilter(s, day)] })),
  ]);
  res.json({
    success: true,
    data: items.map((u) => view(u, req.admin)),
    counts: { not_started: notStarted, in: active, out },
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
  });
});

// GET /api/warranty-units/u/:code
export const getUnit = asyncHandler(async (req, res) => {
  res.json({ success: true, data: view(await findUnit(req.params.code), req.admin), today: today() });
});

// Starts the warranty of one ID. `by`: { id, name } of the account, or only the name of the shop.
const start = async (param, body = {}, by) => {
  const unit = await findUnit(param);
  const { saleDate } = body;
  checkSaleDate(saleDate, unit);
  const customerPhone = text(body.customerPhone, 20, 'Phone number');
  if (customerPhone && !/^\+?[0-9\s-]{7,20}$/.test(customerPhone)) throw ApiError.badRequest('Enter a valid phone number');

  // saleDate: null in the filter makes this work once only, even when two people submit together
  const started = await WarrantyUnit.findOneAndUpdate(
    { _id: unit._id, saleDate: null },
    {
      $set: {
        saleDate,
        warrantyEnd: warrantyEndFor(saleDate, unit.warranty),
        customerName: text(body.customerName, 100, 'Customer name'),
        customerPhone,
        invoiceNo: text(body.invoiceNo, 60, 'Invoice number'),
        startedBy: by.id || null,
        startedByName: by.name,
        startedAt: new Date(),
      },
      $push: { history: { action: 'started', byName: by.name, saleDate } },
    },
    { new: true }
  );
  if (!started) throw new ApiError(409, `The warranty of ${unit.code} was already started. Only Pixoxiq can change it.`);
  return started;
};

// POST /api/warranty-units/u/:code/start  { saleDate, customerName?, customerPhone?, invoiceNo? }
export const startWarranty = asyncHandler(async (req, res) => {
  const started = await start(req.params.code, req.body, { id: req.admin._id, name: req.admin.name });
  res.json({ success: true, message: 'Warranty started', data: view(started, req.admin) });
});

// PATCH /api/warranty-units/u/:code/sale-date  { saleDate, reason }  (manager)
export const correctSaleDate = asyncHandler(async (req, res) => {
  const unit = await findUnit(req.params.code);
  if (!unit.saleDate) throw ApiError.badRequest('The warranty of this ID has not started yet');
  const { saleDate } = req.body || {};
  checkSaleDate(saleDate, unit);
  const reason = reasonFrom(req.body);
  const updated = await WarrantyUnit.findOneAndUpdate(
    { _id: unit._id, saleDate: unit.saleDate },
    {
      $set: { saleDate, warrantyEnd: warrantyEndFor(saleDate, unit.warranty) },
      $push: { history: { action: 'corrected', byName: req.admin.name, saleDate, previousSaleDate: unit.saleDate, reason } },
    },
    { new: true }
  );
  if (!updated) throw new ApiError(409, 'This warranty was just changed by someone else. Open it again.');
  res.json({ success: true, message: 'Sale date corrected', data: view(updated, req.admin) });
});

// POST /api/warranty-units/u/:code/cancel  { reason }  (manager)
// Wrong ID entered, or the piece came back unsold: the ID can be started again later.
export const cancelWarranty = asyncHandler(async (req, res) => {
  const unit = await findUnit(req.params.code);
  if (!unit.saleDate) throw ApiError.badRequest('The warranty of this ID has not started yet');
  const reason = reasonFrom(req.body);
  const updated = await WarrantyUnit.findOneAndUpdate(
    { _id: unit._id, saleDate: unit.saleDate },
    {
      $set: { saleDate: null, warrantyEnd: null, customerName: '', customerPhone: '', invoiceNo: '', startedBy: null, startedByName: '', startedAt: null },
      $push: { history: { action: 'cancelled', byName: req.admin.name, previousSaleDate: unit.saleDate, reason } },
    },
    { new: true }
  );
  if (!updated) throw new ApiError(409, 'This warranty was just changed by someone else. Open it again.');
  res.json({ success: true, message: 'Warranty start cancelled', data: view(updated, req.admin) });
});

// ---------- Sets of IDs (managers) ----------

// GET /api/warranty-units/products: products an ID can be created for
export const listProducts = asyncHandler(async (req, res) => {
  const items = await Product.find({ isActive: true }).sort('order name').select('name sku warranty');
  res.json({ success: true, data: items });
});

// GET /api/warranty-units/customers: customer names from Odoo, suggested when IDs are created or dispatched
export const listCustomers = asyncHandler(async (req, res) => {
  const fields = await requireModel('res.partner', 'Customer list');
  const names = await cached('warrantyUnits:customers', 60_000, async () => {
    const partners = await odoo('res.partner', 'search_read', {
      // customer_rank comes with Odoo Invoicing; without it customers cannot be told apart from other contacts
      domain: fields.has('customer_rank') ? [['customer_rank', '>', 0]] : [],
      fields: ['name'],
      order: 'name',
      limit: 5000,
    });
    return [...new Set(partners.map((p) => (p.name || '').trim()).filter(Boolean))];
  });
  res.json({ success: true, data: names });
});

// GET /api/warranty-units/runs
export const listRuns = asyncHandler(async (req, res) => {
  const { items, pagination } = await paginate(WarrantyRun, { ...req.query, sort: undefined }, {
    searchFields: ['productName', 'sku', 'batchNo', 'dealer', 'referenceNo'],
    defaultSort: '-createdAt',
  });
  const started = await WarrantyUnit.aggregate([
    { $match: { run: { $in: items.map((r) => r._id) }, saleDate: { $ne: null } } },
    { $group: { _id: '$run', n: { $sum: 1 } } },
  ]);
  const byRun = new Map(started.map((s) => [String(s._id), s.n]));
  res.json({ success: true, data: items.map((r) => ({ ...r.toJSON(), started: byRun.get(r.id) || 0 })), pagination });
});

const findRun = async (id) => {
  const run = await WarrantyRun.findById(id);
  if (!run) throw ApiError.notFound('This set of IDs was not found');
  return run;
};

// GET /api/warranty-units/runs/:id: the set and all its IDs (for printing)
export const getRun = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  const units = await WarrantyUnit.find({ run: run._id }).sort('code').select('code').lean();
  res.json({ success: true, data: { ...run.toJSON(), codes: units.map((u) => u.code) } });
});

const dispatchFrom = (body) => {
  const dispatchDate = body?.dispatchDate || null;
  if (dispatchDate && !isDateKey(dispatchDate)) throw ApiError.badRequest('Enter a valid dispatch date');
  if (dispatchDate && dispatchDate > today()) throw ApiError.badRequest('The dispatch date cannot be in the future');
  return {
    dispatchDate,
    dealer: text(body?.dealer, 150, 'Customer name'),
    referenceNo: text(body?.referenceNo, 60, 'Invoice / PO number'),
  };
};

// The period entered for this set, or the product's own when none is sent
const warrantyFrom = (body, product) => {
  if (body.warranty === undefined) {
    if (!(product.warranty?.period > 0)) throw ApiError.badRequest(`"${product.name}" has no warranty period. Enter one.`);
    return { period: product.warranty.period, unit: product.warranty.unit };
  }
  const { period, unit } = body.warranty || {};
  if (!Number.isInteger(period) || period < 1 || period > 1200) throw ApiError.badRequest('Warranty must be a whole number from 1 to 1200');
  if (!['days', 'months', 'years'].includes(unit)) throw ApiError.badRequest('Choose days, months or years');
  return { period, unit };
};

// POST /api/warranty-units/runs  { productId, quantity, batchNo?, dispatchDate?, dealer?, referenceNo?, warranty?: { period, unit } }
export const createRun = asyncHandler(async (req, res) => {
  const quantity = Number(req.body?.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_PER_RUN) {
    throw ApiError.badRequest(`Quantity must be a whole number from 1 to ${MAX_PER_RUN}`);
  }
  if (typeof req.body.productId !== 'string' || !req.body.productId) throw ApiError.badRequest('Choose a product');
  const product = await Product.findById(req.body.productId);
  if (!product) throw ApiError.badRequest('Choose a product');

  const shared = {
    productName: product.name,
    sku: product.sku,
    batchNo: text(req.body.batchNo, 60, 'Batch number'),
    warranty: warrantyFrom(req.body, product),
    ...dispatchFrom(req.body),
  };
  const run = await WarrantyRun.create({ ...shared, product: product._id, quantity, createdBy: req.admin._id, createdByName: req.admin.name });
  try {
    // The unique index refuses an ID that already exists; the missing ones are then drawn again
    let missing = quantity;
    for (let attempt = 0; missing > 0; attempt += 1) {
      if (attempt === 5) throw new ApiError(500, 'Could not create the IDs, please try again');
      const docs = Array.from({ length: missing }, () => ({ ...shared, run: run._id, code: newCode() }));
      await WarrantyUnit.insertMany(docs, { ordered: false }).catch((err) => {
        if (err.code !== 11000) throw err;
      });
      missing = quantity - (await WarrantyUnit.countDocuments({ run: run._id }));
    }
  } catch (err) {
    // Never leave a half-made set behind
    await WarrantyUnit.deleteMany({ run: run._id });
    await run.deleteOne();
    throw err;
  }
  res.status(201).json({ success: true, message: `${quantity} warranty ID(s) created`, data: { ...run.toJSON(), started: 0 } });
});

// PATCH /api/warranty-units/runs/:id/dispatch  { dispatchDate, dealer, referenceNo }
export const setDispatch = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  const dispatch = dispatchFrom(req.body);
  if (dispatch.dispatchDate) {
    const early = await WarrantyUnit.findOne({ run: run._id, saleDate: { $ne: null, $lt: dispatch.dispatchDate } }).sort('saleDate');
    if (early) throw ApiError.badRequest(`${early.code} was already sold on ${early.saleDate}, before this dispatch date`);
  }
  run.set(dispatch);
  await run.save();
  await WarrantyUnit.updateMany({ run: run._id }, { $set: dispatch });
  res.json({ success: true, message: 'Dispatch saved', data: run });
});

// DELETE /api/warranty-units/runs/:id: only while no warranty in it was ever started
export const deleteRun = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  if (await WarrantyUnit.exists({ run: run._id, 'history.0': { $exists: true } })) {
    throw new ApiError(409, 'A warranty in this set was already started, so it cannot be deleted');
  }
  await WarrantyUnit.deleteMany({ run: run._id, saleDate: null });
  await run.deleteOne();
  res.json({ success: true, message: 'IDs deleted', data: { id: run.id } });
});

// ---------- Public page (pixoxiq.com/warranty, no login) ----------

// Anyone with the ID can read this, so no customer, shop, batch or dealer details
const publicView = (u) => ({
  code: u.code,
  productName: u.productName,
  sku: u.sku,
  warranty: { period: u.warranty.period, unit: u.warranty.unit },
  saleDate: u.saleDate,
  warrantyEnd: u.warrantyEnd,
  status: statusOf(u),
  daysLeft: daysLeft(u),
  today: today(),
});

// GET /api/public/warranty/:code
export const getPublicWarranty = asyncHandler(async (req, res) => {
  res.json({ success: true, data: publicView(await findUnit(req.params.code)) });
});

// POST /api/public/warranty/:code/start  { shopName, saleDate, customerName?, customerPhone?, invoiceNo? }
export const startPublicWarranty = asyncHandler(async (req, res) => {
  const shopName = text(req.body?.shopName, 100, 'Shop name');
  if (shopName.length < 2) throw ApiError.badRequest('Enter the shop or staff name');
  const started = await start(req.params.code, req.body, { name: `${shopName} (public page)` });
  res.json({ success: true, message: 'Warranty started', data: publicView(started) });
});
