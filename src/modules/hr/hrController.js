// HR portal API (Phase 1): capabilities, dashboard, employees, departments. Read only.
// All data is read live from Odoo through hrOdoo.js; nothing is copied into MongoDB.
import asyncHandler from '../../utils/asyncHandler.js';
import ApiError from '../../utils/ApiError.js';
import {
  capabilities,
  requireModel,
  modelFields,
  pick,
  firstField,
  m2o,
  hrCall,
  cached,
  odooDateTime,
} from './hrOdoo.js';

const ALL = { active_test: false }; // include archived (inactive) records
const DAY = 24 * 60 * 60 * 1000;

// Joining date field differs by Odoo version
const JOIN_FIELDS = ['first_contract_date', 'contract_date_start', 'date_start'];

const EMPLOYEE_FIELDS = [
  'name', 'barcode', 'identification_id', 'work_email', 'work_phone', 'mobile_phone', 'department_id',
  'job_id', 'job_title', 'parent_id', 'coach_id', 'work_location_id', 'active', 'employee_type',
  'hr_presence_state', 'image_128', 'create_date', ...JOIN_FIELDS,
];

const toEmployee = (r, joinField) => ({
  id: r.id,
  employeeId: r.barcode || r.identification_id || null,
  name: r.name,
  photo: r.image_128 ? `data:image/png;base64,${r.image_128}` : null,
  email: r.work_email || null,
  phone: r.work_phone || r.mobile_phone || null,
  mobile: r.mobile_phone || null,
  department: m2o(r.department_id),
  job: m2o(r.job_id),
  jobTitle: r.job_title || m2o(r.job_id)?.name || null,
  manager: m2o(r.parent_id),
  coach: m2o(r.coach_id),
  workLocation: m2o(r.work_location_id),
  active: r.active !== false,
  employeeType: r.employee_type || null,
  presence: r.hr_presence_state || null,
  joiningDate: (joinField && r[joinField]) || null,
});

export const getCapabilities = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await capabilities() });
});

// ---------- Dashboard ----------

const upcoming = (records, field, days) => {
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return records
    .filter((r) => r[field])
    .map((r) => {
      const [y, m, d] = r[field].slice(0, 10).split('-').map(Number);
      let next = Date.UTC(now.getUTCFullYear(), m - 1, d);
      if (next < today) next = Date.UTC(now.getUTCFullYear() + 1, m - 1, d);
      return { id: r.id, name: r.name, date: new Date(next).toISOString().slice(0, 10), inDays: Math.round((next - today) / DAY), years: new Date(next).getUTCFullYear() - y };
    })
    .filter((x) => x.inDays <= days && (field !== 'join' || x.years > 0))
    .sort((a, b) => a.inDays - b.inDays)
    .slice(0, 8);
};

export const getDashboard = asyncHandler(async (req, res) => {
  const data = await cached('dashboard', 60 * 1000, async () => {
    const emp = await requireModel('hr.employee', 'Employees');
    const joinField = firstField(emp, JOIN_FIELDS);
    const caps = await capabilities();
    const now = new Date();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    // Private fields (birthday) can be blocked for the API user: then read without them
    let hasBirthday = emp.has('birthday');
    const readPeople = (withBirthday) =>
      hrCall('hr.employee', 'search_read', {
        domain: [],
        fields: pick(emp, ['name', 'department_id', withBirthday && 'birthday', joinField].filter(Boolean)),
      });
    const [total, active, people] = await Promise.all([
      hrCall('hr.employee', 'search_count', { domain: [], context: ALL }),
      hrCall('hr.employee', 'search_count', { domain: [] }),
      readPeople(hasBirthday).catch((err) => {
        if (!hasBirthday) throw err;
        hasBirthday = false;
        return readPeople(false);
      }),
    ]);

    const since = new Date(now.getTime() - 30 * DAY).toISOString().slice(0, 10);
    const newJoinings = joinField
      ? people.filter((p) => p[joinField] && p[joinField] >= since).length
      : null;

    const byDept = {};
    for (const p of people) {
      const d = m2o(p.department_id)?.name || 'No department';
      byDept[d] = (byDept[d] || 0) + 1;
    }

    const out = {
      employees: { total, active, inactive: total - active, newJoinings, newJoiningsWindowDays: 30 },
      departments: Object.entries(byDept).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      birthdays: hasBirthday ? upcoming(people, 'birthday', 30) : null,
      anniversaries: joinField ? upcoming(people.map((p) => ({ ...p, join: p[joinField] })), 'join', 30) : null,
      leave: null,
      attendance: null,
    };

    if (caps.leave) {
      const nowStr = odooDateTime(now);
      const [onLeave, pending] = await Promise.all([
        hrCall('hr.leave', 'search_read', { domain: [['state', '=', 'validate'], ['date_from', '<=', nowStr], ['date_to', '>=', nowStr]], fields: ['employee_id'] }),
        hrCall('hr.leave', 'search_count', { domain: [['state', 'in', ['confirm', 'validate1']]] }),
      ]);
      out.leave = { onLeaveToday: new Set(onLeave.map((l) => m2o(l.employee_id)?.id)).size, pendingRequests: pending };
    }

    if (caps.attendance) {
      const rows = await hrCall('hr.attendance', 'search_read', { domain: [['check_in', '>=', odooDateTime(dayStart)]], fields: ['employee_id'] });
      const present = new Set(rows.map((r) => m2o(r.employee_id)?.id)).size;
      const onLeave = out.leave?.onLeaveToday || 0;
      out.attendance = { present, notCheckedIn: Math.max(0, active - present - onLeave) };
    }
    return out;
  });
  res.json({ success: true, data });
});

// ---------- Employees ----------

const SORTS = {
  name: 'name asc',
  '-name': 'name desc',
  department: 'department_id asc, name asc',
  newest: 'create_date desc',
};

export const listEmployees = asyncHandler(async (req, res) => {
  const fields = await requireModel('hr.employee', 'Employees');
  const joinField = firstField(fields, JOIN_FIELDS);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const search = String(req.query.search || '').trim().slice(0, 100);
  const status = ['active', 'inactive', 'all'].includes(req.query.status) ? req.query.status : 'active';

  const domain = [];
  if (search) {
    const terms = [['name', 'ilike', search]];
    if (fields.has('work_email')) terms.push(['work_email', 'ilike', search]);
    if (fields.has('barcode')) terms.push(['barcode', 'ilike', search]);
    if (fields.has('job_title')) terms.push(['job_title', 'ilike', search]);
    domain.push(...Array(terms.length - 1).fill('|'), ...terms);
  }
  const departmentId = parseInt(req.query.department, 10);
  if (departmentId) domain.push(['department_id', '=', departmentId]);
  if (status === 'inactive') domain.push(['active', '=', false]);
  const context = status === 'active' ? {} : ALL;

  let order = SORTS[req.query.sort] || SORTS.name;
  if (req.query.sort === 'joining' && joinField) order = `${joinField} desc`;

  const [records, total] = await Promise.all([
    hrCall('hr.employee', 'search_read', { domain, fields: pick(fields, EMPLOYEE_FIELDS), limit, offset: (page - 1) * limit, order, context }),
    hrCall('hr.employee', 'search_count', { domain, context }),
  ]);
  res.json({
    success: true,
    data: records.map((r) => toEmployee(r, joinField)),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
  });
});

export const getEmployee = asyncHandler(async (req, res) => {
  const fields = await requireModel('hr.employee', 'Employees');
  const id = parseInt(req.params.id, 10);
  if (!id) throw ApiError.badRequest('Invalid employee id');
  const joinField = firstField(fields, JOIN_FIELDS);
  const base = pick(fields, [...EMPLOYEE_FIELDS, 'resource_calendar_id', 'tz', 'image_512', 'company_id']);
  const read = (extra) => hrCall('hr.employee', 'search_read', { domain: [['id', '=', id]], fields: [...base, ...extra], limit: 1, context: ALL });
  // Private fields can be blocked for the API user: then show the profile without them
  const [r] = await read(pick(fields, ['birthday', 'gender'])).catch(() => read([]));
  if (!r) throw ApiError.notFound('Employee not found in Odoo');

  const employee = {
    ...toEmployee(r, joinField),
    photo: r.image_512 ? `data:image/png;base64,${r.image_512}` : toEmployee(r, joinField).photo,
    birthday: r.birthday || null,
    gender: r.gender || null,
    workingSchedule: m2o(r.resource_calendar_id),
    timezone: r.tz || null,
    company: m2o(r.company_id),
  };

  // Direct reports (people whose manager is this employee)
  const reports = await hrCall('hr.employee', 'search_read', { domain: [['parent_id', '=', id]], fields: pick(fields, ['name', 'job_title', 'image_128']), limit: 50 });
  employee.directReports = reports.map((x) => ({ id: x.id, name: x.name, jobTitle: x.job_title || null, photo: x.image_128 ? `data:image/png;base64,${x.image_128}` : null }));
  res.json({ success: true, data: employee });
});

// ---------- Departments ----------

export const listDepartments = asyncHandler(async (req, res) => {
  const fields = await requireModel('hr.department', 'Departments');
  const records = await hrCall('hr.department', 'search_read', {
    domain: [],
    fields: pick(fields, ['name', 'complete_name', 'manager_id', 'parent_id', 'total_employee', 'company_id', 'color']),
    // complete_name is not stored in every Odoo version, so sort in JS instead of SQL
    order: 'name asc',
  });
  records.sort((a, b) => String(a.complete_name || a.name).localeCompare(String(b.complete_name || b.name)));
  // total_employee is computed by Odoo; count ourselves when the field is missing
  let counts = null;
  if (!fields.has('total_employee') && (await modelFields('hr.employee'))) {
    const people = await hrCall('hr.employee', 'search_read', { domain: [], fields: ['department_id'] });
    counts = {};
    for (const p of people) {
      const d = m2o(p.department_id)?.id;
      if (d) counts[d] = (counts[d] || 0) + 1;
    }
  }
  res.json({
    success: true,
    data: records.map((d) => ({
      id: d.id,
      name: d.complete_name || d.name,
      shortName: d.name,
      manager: m2o(d.manager_id),
      parent: m2o(d.parent_id),
      employees: d.total_employee ?? counts?.[d.id] ?? 0,
    })),
  });
});
