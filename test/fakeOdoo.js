// Fake Odoo 19 server for integration tests: the JSON-2 API (/json/2/<model>/<method>) with
// the hr.applicant fields of a real Odoo 19 instance (no hr.candidate, no name/description).
// It never talks to a real Odoo.
import http from 'node:http';

export const createFakeOdoo = ({ apiKey, db }) => {
  const state = {
    mode: 'ok', // ok | down (HTTP 503) | denied (HTTP 403) | unauthorized (HTTP 401, bad API key)
    // Milliseconds to hold every JSON-2 answer. The call is still carried out first, so a client
    // timeout loses the response of a write that Odoo did apply (like a real slow Odoo).
    delayMs: 0,
    // When set (e.g. 'calendar.event.create' or a list), only those calls are delayed
    delayOnly: null,
    // ir.attachment create answers HTTP 500 while true
    failAttachments: false,
    calls: [],
    jobs: [
      { id: 7, name: 'React Developer', active: true },
      { id: 8, name: 'Node Developer', active: true },
      { id: 9, name: 'General Applications', active: true },
    ],
    applicants: [],
    attachments: [],
    sources: [],
    messages: [],
    leads: [],
    countries: [
      { id: 104, name: 'India', code: 'IN' },
      { id: 233, name: 'United States', code: 'US' },
      { id: 2, name: 'United Arab Emirates', code: 'AE' },
    ],
    partners: [
      { id: 601, name: 'City Mobiles', customer_rank: 2 },
      { id: 602, name: 'Metro Traders', customer_rank: 1 },
      { id: 603, name: 'City Mobiles', customer_rank: 1 },
      { id: 604, name: 'Parts Supplier', customer_rank: 0 },
    ],
    // Manufacturing (Odoo 19 mrp + mrp_workorder): ids and shapes as read from PIXOXIQ's Odoo
    employees: [
      { id: 501, name: 'Ravi Kumar', barcode: 'EMP001', department_id: [1, 'Production'], job_title: 'Operator', active: true },
      { id: 502, name: 'Meera Nair', barcode: 'EMP002', department_id: [1, 'Production'], job_title: 'Operator', active: true },
      { id: 503, name: 'Arjun Das', barcode: 'EMP003', department_id: [2, 'Packing'], job_title: 'Packer', active: true },
      { id: 504, name: 'Old Worker', barcode: 'EMP004', department_id: false, job_title: '', active: false },
    ],
    workcenters: [
      { id: 3, name: 'Assembly Line 1', employee_ids: [501, 502] },
      { id: 8, name: 'Packing Line 1', employee_ids: [503] },
      { id: 12, name: 'Printing Station', employee_ids: [] }, // every employee
    ],
    workorders: [
      { id: 67, name: 'Assembly', production_id: [40, 'WH/MO/00040'], workcenter_id: [3, 'Assembly Line 1'], operation_id: [11, 'Assemble PCB'], product_id: [900, 'Smart Scale'], state: 'progress', qty_production: 559, qty_produced: 0, qty_remaining: 559, product_uom_id: [1, 'Units'], employee_assigned_ids: [], date_start: false },
      { id: 44, name: 'Packing', production_id: [41, 'WH/MO/00041'], workcenter_id: [8, 'Packing Line 1'], operation_id: [12, 'Pack'], product_id: [901, 'Earbuds'], state: 'ready', qty_production: 100, qty_produced: 0, qty_remaining: 100, product_uom_id: [1, 'Units'], employee_assigned_ids: [], date_start: false },
      { id: 70, name: 'Printing', production_id: [42, 'WH/MO/00042'], workcenter_id: [12, 'Printing Station'], operation_id: [13, 'Print labels'], product_id: [902, 'Label'], state: 'ready', qty_production: 50, qty_produced: 0, qty_remaining: 50, product_uom_id: [1, 'Units'], employee_assigned_ids: [], date_start: false },
      { id: 71, name: 'Assembly (assigned)', production_id: [43, 'WH/MO/00043'], workcenter_id: [3, 'Assembly Line 1'], operation_id: [11, 'Assemble PCB'], product_id: [900, 'Smart Scale'], state: 'ready', qty_production: 20, qty_produced: 0, qty_remaining: 20, product_uom_id: [1, 'Units'], employee_assigned_ids: [502], date_start: false },
      { id: 60, name: 'Old', production_id: [30, 'WH/MO/00030'], workcenter_id: [3, 'Assembly Line 1'], operation_id: false, product_id: [900, 'Smart Scale'], state: 'done', qty_production: 10, qty_produced: 10, qty_remaining: 0, product_uom_id: [1, 'Units'], employee_assigned_ids: [], date_start: false },
    ],
    hrAttendances: [],
    productivity: [],
    losses: [
      { id: 1, name: 'Material Availability', loss_type: 'availability' },
      { id: 7, name: 'Fully Productive Time', loss_type: 'productive' },
    ],
    // Appointments (Odoo 19 appointment + calendar): ids and field names as read from PIXOXIQ's Odoo
    users: [
      { id: 2, name: 'Muhammed Musthafa', email: 'ceo@example.test', partner_id: [3, 'Muhammed Musthafa'], resource_calendar_id: [1, 'Standard 40 hours/week'] },
      { id: 12, name: 'Kavya VS', email: 'hr@example.test', partner_id: [37, 'Kavya VS'], resource_calendar_id: false },
    ],
    appointmentTypes: [
      {
        id: 5, name: 'PIXOXIQ Consultation', active: true, appointment_duration: 2.5, appointment_tz: 'Asia/Calcutta', min_schedule_hours: 24,
        max_schedule_days: 30, min_cancellation_hours: 24, slot_creation_interval: 0.5, staff_user_ids: [12], user_capacity: 1,
        slot_ids: [51, 52, 53, 54, 55, 56, 57, 58, 59, 60], work_hours_activated: false, schedule_based_on: 'users', lead_create: false,
        auto_confirm: false, has_payment_step: false,
      },
    ],
    // Monday-Friday 09:00-13:00 and 14:00-18:00 (weekday "1" = Monday)
    slots: [1, 2, 3, 4, 5].flatMap((d, i) => [
      { id: 51 + i * 2, slot_type: 'recurring', weekday: String(d), start_hour: 9, end_hour: 13, start_datetime: false, end_datetime: false, allday: false, restrict_to_user_ids: [] },
      { id: 52 + i * 2, slot_type: 'recurring', weekday: String(d), start_hour: 14, end_hour: 18, start_datetime: false, end_datetime: false, allday: false, restrict_to_user_ids: [] },
    ]),
    events: [],
    bookingLines: [],
    resources: [],
    calendarLeaves: [],
    hrLeaves: [],
    attendances: [],
    // calendar.event create answers HTTP 500 while true
    failEventCreate: false,
    nextId: 100,
  };

  const APPLICANT_FIELDS = ['partner_name', 'email_from', 'partner_phone', 'job_id', 'applicant_notes', 'linkedin_profile', 'stage_id', 'source_id', 'attachment_ids', 'active'];
  const fieldsOf = (model) =>
    ({
      'hr.applicant': APPLICANT_FIELDS,
      'hr.job': ['name', 'is_published', 'active', 'department_id', 'description'],
      'ir.attachment': ['name', 'datas', 'res_model', 'res_id', 'mimetype'],
      // Odoo 19 crm.lead (no `mobile` field any more)
      'crm.lead': ['name', 'contact_name', 'partner_name', 'email_from', 'phone', 'country_id', 'city', 'description', 'type', 'source_id', 'tag_ids', 'user_id', 'active'],
      'res.country': ['name', 'code'],
      'res.partner': ['name', 'customer_rank'],
      'hr.employee': ['name', 'barcode', 'pin', 'department_id', 'job_title', 'active', 'user_id', 'image_1920', 'image_128', 'write_date'],
      'mrp.workorder': ['name', 'production_id', 'workcenter_id', 'operation_id', 'product_id', 'state', 'qty_production', 'qty_produced', 'qty_producing', 'qty_remaining', 'product_uom_id', 'employee_ids', 'employee_assigned_ids', 'connected_employee_ids', 'date_start', 'time_ids'],
      'mrp.workcenter': ['name', 'code', 'employee_ids', 'company_id'],
      'mrp.workcenter.productivity': ['workorder_id', 'workcenter_id', 'employee_id', 'user_id', 'loss_id', 'loss_type', 'date_start', 'date_end', 'duration', 'description', 'company_id'],
      'mrp.workcenter.productivity.loss': ['name', 'loss_type', 'manual'],
      'calendar.event': ['name', 'description', 'start', 'stop', 'allday', 'start_date', 'stop_date', 'show_as', 'appointment_status', 'appointment_type_id', 'user_id', 'partner_ids', 'event_tz', 'opportunity_id', 'booking_line_ids', 'active'],
      'appointment.booking.line': ['calendar_event_id', 'appointment_user_id', 'capacity_reserved', 'capacity_used', 'appointment_type_id'],
    }[model]);

  // Minimal domain evaluation for the domains the integration uses
  const idOf = (v) => (Array.isArray(v) ? v[0] : v);
  const term = (rec, [field, op, value]) => {
    const raw = rec[field];
    const v = Array.isArray(raw) && raw.length === 2 && typeof raw[1] === 'string' ? raw[0] : raw; // many2one [id, name]
    if (op === '=') return value === false ? !v : v === value;
    if (op === '!=') return value === false ? Boolean(v) : v !== value;
    if (op === '=ilike') return String(v || '').toLowerCase() === String(value).toLowerCase();
    if (op === 'in') return Array.isArray(v) ? v.some((x) => value.includes(idOf(x))) : value.includes(v);
    if (op === 'ilike') return String(v || '').toLowerCase().includes(String(value).toLowerCase());
    if (op === '<') return v !== false && v != null && v < value;
    if (op === '>=') return v !== false && v != null && v >= value;
    if (op === '>') return v !== false && v != null && v > value;
    throw new Error(`fake odoo: unsupported operator ${op}`);
  };
  // Odoo domains in prefix notation: '|' / '&' take the next two expressions, the rest are ANDed
  const matches = (rec, domain = []) => {
    let i = 0;
    const expr = () => {
      const t = domain[i++];
      if (t === '|') return [expr(), expr()].some(Boolean);
      if (t === '&') return [expr(), expr()].every(Boolean);
      if (t === '!') return !expr();
      return term(rec, t);
    };
    let ok = true;
    while (i < domain.length) ok = expr() && ok;
    return ok;
  };

  const table = (model) => ({ 'hr.applicant': state.applicants, 'hr.job': state.jobs, 'ir.attachment': state.attachments, 'utm.source': state.sources, 'crm.lead': state.leads, 'res.country': state.countries,
      'res.partner': state.partners,
      'hr.employee': state.employees,
      'hr.attendance': state.hrAttendances,
      'mrp.workorder': state.workorders,
      'mrp.workcenter': state.workcenters,
      'mrp.workcenter.productivity': state.productivity,
      'mrp.workcenter.productivity.loss': state.losses,
      'res.users': state.users,
      'appointment.type': state.appointmentTypes,
      'appointment.slot': state.slots,
      'calendar.event': state.events,
      'appointment.booking.line': state.bookingLines,
      'resource.resource': state.resources,
      'resource.calendar.leaves': state.calendarLeaves,
      'hr.leave': state.hrLeaves,
      'resource.calendar.attendance': state.attendances,
    }[model]);
  // Archived records are hidden unless context.active_test is false (models with `active` only)
  const visible = (model, rows, p) => (model === 'calendar.event' && p.context?.active_test !== false ? rows.filter((r) => r.active !== false) : rows);
  const pick = (r, fields) => ({ id: r.id, ...Object.fromEntries((fields?.length ? fields : Object.keys(r)).map((f) => [f, r[f] ?? false])) });

  const handle = (model, method, p) => {
    if (method === 'fields_get') {
      const f = fieldsOf(model);
      if (!f) return { status: 404, body: { name: 'werkzeug.exceptions.NotFound', message: `the model '${model}' does not exist` } };
      return { body: Object.fromEntries(f.map((n) => [n, { type: 'char' }])) };
    }
    if (method === 'has_access') return { body: true };
    if (model === 'res.users' && method === 'search_count') return { body: 1 };
    const rows = table(model);
    if (!rows) return { status: 404, body: { message: `the model '${model}' does not exist` } };
    if (method === 'search_count') return { body: visible(model, rows, p).filter((r) => matches(r, p.domain)).length };
    if (method === 'search_read') {
      const found = visible(model, rows, p).filter((r) => matches(r, p.domain)).slice(0, p.limit || undefined);
      return { body: found.map((r) => ({ id: r.id, ...Object.fromEntries((p.fields || []).map((f) => [f, r[f] ?? false])) })) };
    }
    if (method === 'read') return { body: rows.filter((r) => p.ids.includes(r.id)).map((r) => pick(r, p.fields)) };
    if (model === 'calendar.event' && method === 'create') {
      if (state.failEventCreate) throw Object.assign(new Error('calendar error'), { status: 500 });
      const ids = p.vals_list.map((vals) => {
        const unknown = Object.keys(vals).filter((k) => !fieldsOf(model).includes(k));
        if (unknown.length) throw Object.assign(new Error(`Invalid field ${unknown.join(', ')} on model calendar.event`), { status: 422 });
        for (const req of ['name', 'start', 'stop']) if (!vals[req]) throw Object.assign(new Error(`Missing required field ${req}`), { status: 422 });
        if (vals.opportunity_id && !state.leads.some((l) => l.id === vals.opportunity_id)) throw Object.assign(new Error('Record does not exist (crm.lead)'), { status: 422 });
        const id = (state.nextId += 1);
        const { partner_ids: partners = [], booking_line_ids: lines = [], ...rest } = vals;
        const lineIds = lines.map(([, , lv]) => {
          const lid = (state.nextId += 1);
          state.bookingLines.push({ id: lid, calendar_event_id: [id, vals.name], appointment_user_id: [lv.appointment_user_id, 'user'], capacity_reserved: lv.capacity_reserved, capacity_used: lv.capacity_reserved, appointment_type_id: vals.appointment_type_id });
          return lid;
        });
        rows.push({ id, active: true, allday: false, show_as: 'busy', ...rest, appointment_type_id: vals.appointment_type_id ? [vals.appointment_type_id, 'type'] : false, user_id: vals.user_id ? [vals.user_id, 'user'] : false, opportunity_id: vals.opportunity_id ? [vals.opportunity_id, 'lead'] : false, partner_ids: partners.flatMap((c) => (c[0] === 6 ? c[2] : c[0] === 4 ? [c[1]] : [])), booking_line_ids: lineIds });
        return id;
      });
      return { body: ids };
    }
    if (method === 'create') {
      const ids = p.vals_list.map((vals) => {
        const id = (state.nextId += 1);
        if (model === 'hr.applicant') {
          const unknown = Object.keys(vals).filter((k) => !APPLICANT_FIELDS.includes(k));
          if (unknown.length) throw Object.assign(new Error(`Invalid field ${unknown.join(', ')} on model hr.applicant`), { status: 422 });
        }
        if (model === 'crm.lead') {
          const unknown = Object.keys(vals).filter((k) => !fieldsOf('crm.lead').includes(k));
          if (unknown.length) throw Object.assign(new Error(`Invalid field ${unknown.join(', ')} on model crm.lead`), { status: 422 });
          if (!vals.name) throw Object.assign(new Error('Missing required field name'), { status: 422 });
        }
        if (model === 'mrp.workcenter.productivity') {
          const unknown = Object.keys(vals).filter((k) => !fieldsOf(model).includes(k));
          if (unknown.length) throw Object.assign(new Error(`Invalid field ${unknown.join(', ')} on model ${model}`), { status: 422 });
          for (const req of ['workcenter_id', 'loss_id', 'date_start']) if (!vals[req]) throw Object.assign(new Error(`Missing required field ${req}`), { status: 422 });
          if (vals.employee_id && !state.employees.some((e) => e.id === vals.employee_id)) throw Object.assign(new Error('Record does not exist (hr.employee)'), { status: 422 });
          if (!state.workorders.some((w) => w.id === vals.workorder_id)) throw Object.assign(new Error('Record does not exist (mrp.workorder)'), { status: 422 });
        }
        if (model === 'ir.attachment') {
          if (state.failAttachments) throw Object.assign(new Error('attachment storage error'), { status: 500 });
          const { datas, ...rest } = vals;
          rows.push({ id, ...rest, size: Buffer.from(datas, 'base64').length });
        } else rows.push({ id, active: true, ...vals });
        return id;
      });
      return { body: ids };
    }
    if (method === 'write') {
      rows.filter((r) => p.ids.includes(r.id)).forEach((r) => Object.assign(r, p.vals));
      return { body: true };
    }
    if (method === 'message_post') {
      state.messages.push({ model, ids: p.ids, body: p.body });
      return { body: state.nextId++ };
    }
    return { status: 404, body: { message: `fake odoo: ${model}.${method} not implemented` } };
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/web/webclient/version_info') return send(200, { jsonrpc: '2.0', result: { server_version: '19.0+e', server_serie: '19.0' } });
      const m = req.url.match(/^\/json\/2\/([\w.]+)\/(\w+)$/);
      if (!m) return send(404, { message: 'Not Found' });
      const [, model, method] = m;
      state.calls.push(`${model}.${method}`);
      if (state.mode === 'down') return send(503, { message: 'Service Unavailable' });
      if (state.mode === 'unauthorized') return send(401, { name: 'werkzeug.exceptions.Unauthorized', message: 'Invalid apikey' });
      if (req.headers.authorization !== `bearer ${apiKey}` || req.headers['x-odoo-database'] !== db) return send(401, { message: 'Invalid apikey' });
      if (state.mode === 'denied' && ['create', 'write'].includes(method)) return send(403, { name: 'odoo.exceptions.AccessError', message: `You are not allowed to modify '${model}' records.` });
      try {
        const out = handle(model, method, JSON.parse(raw || '{}'));
        if (state.delayMs && (!state.delayOnly || [].concat(state.delayOnly).includes(`${model}.${method}`))) return setTimeout(() => !res.destroyed && send(out.status || 200, out.body), state.delayMs);
        return send(out.status || 200, out.body);
      } catch (err) {
        return send(err.status || 500, { message: err.message });
      }
    });
  });

  return { server, state };
};
