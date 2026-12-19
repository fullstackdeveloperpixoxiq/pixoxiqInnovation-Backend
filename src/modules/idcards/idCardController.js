import crypto from 'crypto';
import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { requireModel, pick, m2o, hrCall as odoo } from '../hr/hrOdoo.js';
import IdCard from '../../models/IdCard.js';

// Employee ID cards (admin panel > ID Cards). Employee details are read live from Odoo Employees
// and the card template is filled in the browser. Only the fields printed on the card are sent,
// never private data such as identification_id (often a government ID number).
//
// Card state lives in MongoDB (models/IdCard.js). Effective status of a card:
//   not_issued  no card record yet
//   active      issued, not revoked, not expired, employee still active in Odoo
//   revoked     revoked by an admin
//   expired     past its "valid until" date
//   left        the employee is archived in Odoo (left the company): the card is invalid

// Odoo sends images as base64 without a type; tell JPEG, PNG and SVG apart from the first bytes
const dataUrl = (b64) => {
  if (!b64) return null;
  const s = String(b64);
  const type = s.startsWith('/9j/') ? 'image/jpeg' : s.startsWith('PHN2') || s.startsWith('PD94') ? 'image/svg+xml' : 'image/png';
  return `data:${type};base64,${s}`;
};

const cardStatus = (card, employeeActive) => {
  if (!card) return 'not_issued';
  if (card.status === 'revoked') return 'revoked';
  if (employeeActive === false) return 'left';
  if (card.validUntil && card.validUntil < new Date()) return 'expired';
  return 'active';
};

const cardView = (card) =>
  card && {
    version: card.version,
    issuedAt: card.issuedAt,
    validUntil: card.validUntil,
    revokedReason: card.revokedReason,
    history: [...card.history].reverse().slice(0, 30),
  };

const cardRow = (r, image, card) => ({
  id: r.id,
  name: r.name,
  idNumber: r.barcode || null,
  designation: r.job_title || m2o(r.job_id)?.name || null,
  department: m2o(r.department_id)?.name || null,
  employeeActive: r.active !== false,
  photo: image ? dataUrl(r[image]) : null,
  status: cardStatus(card, r.active),
  card: cardView(card),
});

const BASE = ['name', 'barcode', 'job_title', 'job_id', 'department_id', 'active'];
// Archived employees are listed too, so their cards show as "left"
const ALL = { active_test: false };

const readEmployee = async (id, image) => {
  const fields = await requireModel('hr.employee', 'ID cards');
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Employee not found');
  const [r] = await odoo('hr.employee', 'search_read', {
    domain: [['id', '=', id]],
    fields: pick(fields, [...BASE, ...(image ? [image] : [])]),
    limit: 1,
    context: ALL,
  });
  if (!r) throw ApiError.notFound('Employee not found');
  return { r, fields };
};

// GET /api/id-cards/employees?search=&status=
export const listCardEmployees = asyncHandler(async (req, res) => {
  const fields = await requireModel('hr.employee', 'ID cards');
  const cards = await IdCard.find().lean();
  const byEmp = new Map(cards.map((c) => [c.odooEmployeeId, c]));

  // Active employees, plus archived ones that still have a card record
  const domain = ['|', ['active', '=', true], ['id', 'in', cards.map((c) => c.odooEmployeeId)]];
  const term = String(req.query.search || '').trim().slice(0, 80);
  if (term) domain.push('|', '|', ['name', 'ilike', term], ['barcode', 'ilike', term], ['job_title', 'ilike', term]);
  const rows = await odoo('hr.employee', 'search_read', { domain, fields: pick(fields, [...BASE, 'image_128']), order: 'name asc', limit: 500, context: ALL });

  const all = rows.map((r) => cardRow(r, 'image_128', byEmp.get(r.id)));
  const counts = { all: all.length, active: 0, not_issued: 0, revoked: 0, expired: 0, left: 0 };
  for (const e of all) counts[e.status] += 1;
  const status = req.query.status in counts && req.query.status !== 'all' ? req.query.status : '';
  res.json({ success: true, data: status ? all.filter((e) => e.status === status) : all, counts });
});

// GET /api/id-cards/employees/:id  — one card with a print-quality photo
export const getCardEmployee = asyncHandler(async (req, res) => {
  const fields = await requireModel('hr.employee', 'ID cards');
  const image = fields.has('image_1024') ? 'image_1024' : 'image_512';
  const id = Number(req.params.id);
  const { r } = await readEmployee(id, image);
  res.json({ success: true, data: cardRow(r, image, await IdCard.findOne({ odooEmployeeId: id })) });
});

// ---------- Admin actions ----------

const reasonOf = (req, required) => {
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (required && !reason) throw ApiError.badRequest('Enter a reason');
  return reason;
};

const dateOf = (v) => {
  if (v === null || v === '' || v === undefined) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest('Invalid date');
  d.setUTCHours(23, 59, 59, 999); // valid through the whole day
  return d;
};

const respond = async (res, id, message) => {
  const { r } = await readEmployee(id);
  res.json({ success: true, message, data: cardRow(r, null, await IdCard.findOne({ odooEmployeeId: id })) });
};

// POST /api/id-cards/employees/:id/issue   { validUntil? }
export const issueCard = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { r } = await readEmployee(id);
  if (r.active === false) throw ApiError.badRequest('This employee is archived in Odoo');
  if (await IdCard.exists({ odooEmployeeId: id })) throw ApiError.badRequest('A card is already issued. Use reissue instead.');
  await IdCard.create({
    odooEmployeeId: id,
    employeeName: r.name,
    validUntil: dateOf(req.body?.validUntil),
    history: [{ action: 'issued', by: req.admin?.name || '' }],
  });
  await respond(res, id, 'ID card issued');
});

const findCard = async (id) => {
  const card = await IdCard.findOne({ odooEmployeeId: id });
  if (!card) throw ApiError.notFound('No card issued for this employee');
  return card;
};

// POST /api/id-cards/employees/:id/revoke   { reason }
export const revokeCard = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const card = await findCard(id);
  if (card.status === 'revoked') throw ApiError.badRequest('The card is already revoked');
  const reason = reasonOf(req, true);
  card.status = 'revoked';
  card.revokedReason = reason;
  card.history.push({ action: 'revoked', reason, by: req.admin?.name || '' });
  await card.save();
  await respond(res, id, 'ID card revoked');
});

// POST /api/id-cards/employees/:id/reactivate   { reason? }
export const reactivateCard = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const card = await findCard(id);
  if (card.status !== 'revoked') throw ApiError.badRequest('The card is not revoked');
  card.status = 'active';
  card.revokedReason = '';
  card.history.push({ action: 'reactivated', reason: reasonOf(req), by: req.admin?.name || '' });
  await card.save();
  await respond(res, id, 'ID card reactivated');
});

// POST /api/id-cards/employees/:id/reissue   { reason, validUntil? }
// Lost or damaged card: new version and new token, so the old printed card no longer verifies
export const reissueCard = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const card = await findCard(id);
  const reason = reasonOf(req, true);
  card.version += 1;
  card.status = 'active';
  card.revokedReason = '';
  card.issuedAt = new Date();
  card.token = crypto.randomBytes(12).toString('base64url');
  if (req.body?.validUntil !== undefined) card.validUntil = dateOf(req.body.validUntil);
  card.history.push({ action: 'reissued', reason, by: req.admin?.name || '' });
  await card.save();
  await respond(res, id, `ID card reissued (version ${card.version})`);
});

// PATCH /api/id-cards/employees/:id/expiry   { validUntil: 'YYYY-MM-DD' | null }
export const setExpiry = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const card = await findCard(id);
  card.validUntil = dateOf(req.body?.validUntil);
  card.history.push({ action: 'expiry', reason: card.validUntil ? `Valid until ${card.validUntil.toISOString().slice(0, 10)}` : 'No expiry', by: req.admin?.name || '' });
  await card.save();
  await respond(res, id, 'Expiry date saved');
});
