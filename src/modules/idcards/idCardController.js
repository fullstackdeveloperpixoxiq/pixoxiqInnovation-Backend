import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { requireModel, pick, m2o, hrCall as odoo } from '../hr/hrOdoo.js';

// Employee ID cards (admin panel > ID Cards). Read only, live from Odoo Employees: the card
// template is filled in the browser. Only the fields printed on the card are sent, never
// private data such as identification_id (often a government ID number).

// Odoo sends images as base64 without a type; tell JPEG, PNG and SVG apart from the first bytes
const dataUrl = (b64) => {
  if (!b64) return null;
  const s = String(b64);
  const type = s.startsWith('/9j/') ? 'image/jpeg' : s.startsWith('PHN2') || s.startsWith('PD94') ? 'image/svg+xml' : 'image/png';
  return `data:${type};base64,${s}`;
};

const cardRow = (r, image) => ({
  id: r.id,
  name: r.name,
  idNumber: r.barcode || null,
  designation: r.job_title || m2o(r.job_id)?.name || null,
  department: m2o(r.department_id)?.name || null,
  photo: image ? dataUrl(r[image]) : null,
});

const BASE = ['name', 'barcode', 'job_title', 'job_id', 'department_id'];

// GET /api/id-cards/employees?search=&department=
export const listCardEmployees = asyncHandler(async (req, res) => {
  const fields = await requireModel('hr.employee', 'ID cards');
  const domain = [];
  const term = String(req.query.search || '').trim().slice(0, 80);
  if (term) domain.push('|', '|', ['name', 'ilike', term], ['barcode', 'ilike', term], ['job_title', 'ilike', term]);
  if (req.query.department) domain.push(['department_id', '=', Number(req.query.department)]);
  const rows = await odoo('hr.employee', 'search_read', { domain, fields: pick(fields, [...BASE, 'image_128']), order: 'name asc', limit: 500 });
  res.json({ success: true, data: rows.map((r) => cardRow(r, 'image_128')) });
});

// GET /api/id-cards/employees/:id  — one card with a print-quality photo
export const getCardEmployee = asyncHandler(async (req, res) => {
  const fields = await requireModel('hr.employee', 'ID cards');
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw ApiError.notFound('Employee not found');
  const image = fields.has('image_1024') ? 'image_1024' : 'image_512';
  const [r] = await odoo('hr.employee', 'search_read', { domain: [['id', '=', id]], fields: pick(fields, [...BASE, image]), limit: 1 });
  if (!r) throw ApiError.notFound('Employee not found');
  res.json({ success: true, data: cardRow(r, image) });
});
