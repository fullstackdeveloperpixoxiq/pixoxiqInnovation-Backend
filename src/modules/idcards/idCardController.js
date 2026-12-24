import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { requireModel, pick, m2o, hrCall as odoo } from '../hr/hrOdoo.js';
import IdCard from '../../models/IdCard.js';

// Employee ID cards (admin panel > ID Cards). Employee details are read live from Odoo Employees
// and the card template is filled in the browser. Besides the printed fields, only the employment
// status an admin needs here is sent (departure, contract type and end), never private data such
// as identification_id (often a government ID number).
//
// A card is active unless an admin switched it off (models/IdCard.js, stored as "revoked") or the
// employee is archived in Odoo (resigned or left), which always makes it inactive.

// Odoo sends images as base64 without a type; tell JPEG, PNG and SVG apart from the first bytes
const dataUrl = (b64) => {
  if (!b64) return null;
  const s = String(b64);
  const type = s.startsWith('/9j/') ? 'image/jpeg' : s.startsWith('PHN2') || s.startsWith('PD94') ? 'image/svg+xml' : 'image/png';
  return `data:${type};base64,${s}`;
};

const cardStatus = (card, employeeActive) => (employeeActive === false || card?.status === 'revoked' ? 'inactive' : 'active');

const cardRow = (r, image, card) => ({
  id: r.id,
  name: r.name,
  idNumber: r.barcode || null,
  designation: r.job_title || m2o(r.job_id)?.name || null,
  department: m2o(r.department_id)?.name || null,
  employeeActive: r.active !== false,
  departureReason: m2o(r.departure_reason_id)?.name || null,
  departureDate: r.departure_date || null,
  contractType: m2o(r.contract_type_id)?.name || null,
  contractEnd: r.contract_date_end || null,
  photo: image ? dataUrl(r[image]) : null,
  status: cardStatus(card, r.active),
});

const BASE = ['name', 'barcode', 'job_title', 'job_id', 'department_id', 'active', 'departure_reason_id', 'departure_date', 'contract_type_id', 'contract_date_end'];
// Archived employees are read too, so people who left show as inactive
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

  const domain = [['active', 'in', [true, false]]];
  const term = String(req.query.search || '').trim().slice(0, 80);
  if (term) domain.push('|', '|', ['name', 'ilike', term], ['barcode', 'ilike', term], ['job_title', 'ilike', term]);
  const rows = await odoo('hr.employee', 'search_read', { domain, fields: pick(fields, [...BASE, 'image_128']), order: 'name asc', limit: 500, context: ALL });

  const all = rows.map((r) => cardRow(r, 'image_128', byEmp.get(r.id)));
  const counts = { active: 0, inactive: 0 };
  for (const e of all) counts[e.status] += 1;
  const status = req.query.status === 'inactive' ? 'inactive' : 'active';
  res.json({ success: true, data: all.filter((e) => e.status === status), counts });
});

// GET /api/id-cards/employees/:id  — one card with a print-quality photo
export const getCardEmployee = asyncHandler(async (req, res) => {
  const fields = await requireModel('hr.employee', 'ID cards');
  const image = fields.has('image_1024') ? 'image_1024' : 'image_512';
  const id = Number(req.params.id);
  const { r } = await readEmployee(id, image);
  res.json({ success: true, data: cardRow(r, image, await IdCard.findOne({ odooEmployeeId: id })) });
});

// PATCH /api/id-cards/employees/:id/status   { active: true | false }
export const setCardStatus = asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { active } = req.body || {};
  if (typeof active !== 'boolean') throw ApiError.badRequest('active must be true or false');
  const { r } = await readEmployee(id);
  // Odoo is the authority on employment: the switch does not apply to someone archived there
  if (r.active === false) throw ApiError.badRequest('This employee has left the company (archived in Odoo)');

  let card = await IdCard.findOne({ odooEmployeeId: id });
  if (cardStatus(card) !== (active ? 'active' : 'inactive')) {
    card = card || new IdCard({ odooEmployeeId: id, employeeName: r.name });
    card.status = active ? 'active' : 'revoked';
    card.history.push({ action: active ? 'reactivated' : 'revoked', by: req.admin?.name || '' });
    await card.save();
  }
  res.json({ success: true, message: `ID card is ${active ? 'active' : 'inactive'}`, data: cardRow(r, null, card) });
});

// GET /api/public/id-card/:number  — an employee opens their own card by ID number (no login).
// Sends only what is printed on the card. An inactive card (switched off, or the employee left)
// is refused without any employee details.
export const getPublicIdCard = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const number = String(req.params.number || '').trim();
  const notFound = () => ApiError.notFound('No employee found with this ID number. Check the number and try again.');
  if (!/^[A-Za-z0-9_-]{1,30}$/.test(number)) throw notFound();

  const fields = await requireModel('hr.employee', 'ID cards');
  const image = fields.has('image_1024') ? 'image_1024' : 'image_512';
  const [r] = await odoo('hr.employee', 'search_read', {
    domain: [['barcode', '=', number], ['active', 'in', [true, false]]],
    fields: pick(fields, [...BASE, image]),
    order: 'active desc, id desc', // a current employee wins if a number was ever reused
    limit: 1,
    context: ALL,
  });
  if (!r) throw notFound();
  const card = cardRow(r, image, await IdCard.findOne({ odooEmployeeId: r.id }));
  if (card.status !== 'active') throw ApiError.forbidden('This ID card is not active. Please contact HR.');
  const { name, idNumber, designation, department, photo } = card;
  res.json({ success: true, data: { name, idNumber, designation, department, photo } });
});
