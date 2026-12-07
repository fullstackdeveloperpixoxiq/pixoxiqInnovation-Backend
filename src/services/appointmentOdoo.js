import env from '../config/env.js';
import { odooCall } from './odoo.js';
import { fromOdoo, localDays, normalizeTz, partsIn, toOdoo, zonedToUtc } from './appointmentTime.js';

// Odoo side of consultation booking. Field names and methods are the ones read from PIXOXIQ's
// Odoo 19 (fields_get), see the Phase 1B inspection report.
//
// Why availability is computed here: Odoo computes appointment slots in private methods
// (appointment.type._get_appointment_slots / _prepare_calendar_slots answer 403 over JSON-2) and
// in website controllers for published types only. So the same Odoo data those use is read
// through the public API (the type's rules and weekly slots, the staff user's busy calendar
// events, time off, working hours) and slots are built from it. Nothing is hardcoded: change
// the appointment type in Odoo and the offered slots follow.
//
// Bookings are created with the same records Odoo's own booking creates: a calendar.event with
// appointment_type_id, appointment_status and an appointment.booking.line reserving capacity.

const TYPE_FIELDS = [
  'name', 'active', 'appointment_duration', 'appointment_tz', 'min_schedule_hours', 'max_schedule_days', 'min_cancellation_hours',
  'slot_creation_interval', 'staff_user_ids', 'user_capacity', 'slot_ids', 'work_hours_activated', 'schedule_based_on', 'lead_create',
  'auto_confirm', 'has_payment_step',
];
const EVENT_FIELDS = ['name', 'start', 'stop', 'allday', 'start_date', 'stop_date', 'show_as', 'appointment_status', 'appointment_type_id', 'user_id', 'active'];

export class AppointmentConfigError extends Error {}

const CACHE_MS = 5 * 60 * 1000;
let typeCache = null; // { at, value }
const userCache = new Map(); // uid -> { at, value }

/** The PIXOXIQ Consultation appointment type and its weekly slots, checked against our rules */
export const loadAppointmentType = async ({ fresh = false } = {}) => {
  const typeId = env.appointment.typeId;
  if (!typeId) throw new AppointmentConfigError('Consultation booking is not configured (APPOINTMENT_TYPE_ID)');
  if (!fresh && typeCache && Date.now() - typeCache.at < CACHE_MS) return typeCache.value;
  const [type] = await odooCall('appointment.type', 'read', { ids: [typeId], fields: TYPE_FIELDS });
  if (!type || !type.active) throw new AppointmentConfigError(`Odoo appointment type ${typeId} does not exist or is archived`);
  if (type.schedule_based_on !== 'users') throw new AppointmentConfigError('The consultation appointment type must be booked by users');
  if (!type.staff_user_ids.includes(env.appointment.hrUserId)) throw new AppointmentConfigError('The HR user is not a staff member of the consultation appointment type');
  if (type.lead_create) throw new AppointmentConfigError('"Create Opportunity" must be off on the consultation type (the existing lead is linked instead)');
  if (type.has_payment_step) throw new AppointmentConfigError('The consultation type must not have an up-front payment step');
  const hours = Number(type.appointment_duration);
  if (!(hours >= env.appointment.minBlockHours && hours <= env.appointment.maxBlockHours)) {
    throw new AppointmentConfigError(`The consultation type duration must be ${env.appointment.minBlockHours}–${env.appointment.maxBlockHours} hours (it is ${hours})`);
  }
  const slots = type.slot_ids.length
    ? await odooCall('appointment.slot', 'read', { ids: type.slot_ids, fields: ['slot_type', 'weekday', 'start_hour', 'end_hour', 'start_datetime', 'end_datetime', 'allday', 'restrict_to_user_ids'] })
    : [];
  const value = { ...type, tz: normalizeTz(type.appointment_tz || env.appointment.timeZone), slots };
  typeCache = { at: Date.now(), value };
  return value;
};

/** res.users -> { id, name, email, partnerId, calendarId } (cached) */
export const loadUser = async (uid) => {
  const hit = userCache.get(uid);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const [u] = await odooCall('res.users', 'read', { ids: [uid], fields: ['name', 'email', 'partner_id', 'resource_calendar_id'] });
  if (!u) throw new AppointmentConfigError(`Odoo user ${uid} does not exist`);
  const value = { id: u.id, name: u.name, email: u.email || '', partnerId: u.partner_id?.[0], calendarId: u.resource_calendar_id?.[0] || null };
  userCache.set(uid, { at: Date.now(), value });
  return value;
};

export const clearAppointmentCache = () => {
  typeCache = null;
  userCache.clear();
};

const allDayBlock = (ev, tz) => {
  // All-day events block whole local days (start_date..stop_date inclusive)
  const [ys, ms, ds] = String(ev.start_date || toOdoo(fromOdoo(ev.start)).slice(0, 10)).split('-').map(Number);
  const [ye, me, de] = String(ev.stop_date || ev.start_date || toOdoo(fromOdoo(ev.stop)).slice(0, 10)).split('-').map(Number);
  return { start: zonedToUtc(ys, ms, ds, 0, tz), stop: zonedToUtc(ye, me, de, 24, tz) };
};

/**
 * Everything that makes the HR user unavailable between `from` and `to`, read from Odoo:
 *  - calendar events (busy) where HR is an attendee or the organizer, any appointment status
 *    except cancelled (requests hold their slot too); includes events made directly in Odoo
 *  - company-wide time off (public holidays) on HR's / the company's working calendar
 *  - time off of HR's resource, and HR's time-off requests (pending or approved)
 * Returns [{ start, stop, eventId? }] in UTC.
 */
export const loadBusy = async ({ type, from, to, staff }) => {
  const tz = type.tz;
  const window = [['start', '<', toOdoo(to)], ['stop', '>', toOdoo(from)]];
  const events = await odooCall('calendar.event', 'search_read', {
    domain: ['|', ['partner_ids', 'in', [staff.partnerId]], ['user_id', '=', staff.id], ...window],
    fields: EVENT_FIELDS,
  });
  const busy = events
    .filter((e) => e.show_as !== 'free' && e.appointment_status !== 'cancelled')
    .map((e) => ({ ...(e.allday ? allDayBlock(e, tz) : { start: fromOdoo(e.start), stop: fromOdoo(e.stop) }), eventId: e.id }));

  const leaves = await odooCall('resource.calendar.leaves', 'search_read', {
    domain: [['date_from', '<', toOdoo(to)], ['date_to', '>', toOdoo(from)]],
    fields: ['date_from', 'date_to', 'resource_id', 'calendar_id'],
  });
  const resources = await odooCall('resource.resource', 'search_read', { domain: [['user_id', '=', staff.id]], fields: ['id'] });
  const resourceIds = resources.map((r) => r.id);
  const calendarIds = [staff.calendarId].filter(Boolean);
  for (const l of leaves) {
    const resId = l.resource_id?.[0] || null;
    const calId = l.calendar_id?.[0] || null;
    const global = !resId && (!calId || !calendarIds.length || calendarIds.includes(calId));
    if (global || (resId && resourceIds.includes(resId))) busy.push({ start: fromOdoo(l.date_from), stop: fromOdoo(l.date_to) });
  }

  const timeOff = await odooCall('hr.leave', 'search_read', {
    domain: [['user_id', '=', staff.id], ['state', 'in', ['confirm', 'validate1', 'validate']], ['date_from', '<', toOdoo(to)], ['date_to', '>', toOdoo(from)]],
    fields: ['date_from', 'date_to'],
  });
  for (const l of timeOff) busy.push({ start: fromOdoo(l.date_from), stop: fromOdoo(l.date_to) });
  return busy;
};

/** HR's working hours by weekday (1..7) when the type uses "Employee Schedule" */
const loadWorkingHours = async (type, staff) => {
  if (!type.work_hours_activated || !staff.calendarId) return null;
  const rows = await odooCall('resource.calendar.attendance', 'search_read', {
    domain: [['calendar_id', '=', staff.calendarId]],
    fields: ['dayofweek', 'hour_from', 'hour_to'],
  });
  const byDay = new Map();
  for (const r of rows) {
    const weekday = Number(r.dayofweek) + 1; // Odoo: "0" = Monday
    if (!byDay.has(weekday)) byDay.set(weekday, []);
    byDay.get(weekday).push([Number(r.hour_from), Number(r.hour_to)]);
  }
  return byDay;
};

const overlaps = (a, b) => a.start < b.stop && b.start < a.stop;

/**
 * Bookable start times (UTC Dates) for the consultation type, by the type's rules:
 * weekly / one-off slots, "create slot every", schedule-before hours, schedule-not-after days,
 * staff restrictions, the staff user's working hours (if enabled) and busy times.
 * `excludeEventId`: ignore this event's own block (rescheduling it).
 */
export const computeSlots = ({ type, busy, workingHours, now = new Date(), excludeEventId = null, staffId }) => {
  const tz = type.tz;
  const durMs = Number(type.appointment_duration) * 3600000;
  const step = Number(type.slot_creation_interval) > 0 ? Number(type.slot_creation_interval) : 0.5;
  const earliest = new Date(now.getTime() + Number(type.min_schedule_hours || 0) * 3600000);
  const latest = new Date(now.getTime() + Number(type.max_schedule_days || 15) * 86400000);
  const blocking = busy.filter((b) => !excludeEventId || b.eventId !== excludeEventId);
  const forStaff = (s) => !s.restrict_to_user_ids?.length || s.restrict_to_user_ids.includes(staffId);
  const out = new Map();

  const consider = (start, local) => {
    const stop = new Date(start.getTime() + durMs);
    if (start < earliest || start > latest) return;
    if (workingHours) {
      const ranges = workingHours.get(local.weekday) || [];
      const s = partsIn(start, tz).hours;
      const e = s + durMs / 3600000;
      if (!ranges.some(([a, b]) => s >= a - 1e-9 && e <= b + 1e-9)) return;
    }
    if (blocking.some((b) => overlaps({ start, stop }, b))) return;
    out.set(start.getTime(), { start, stop });
  };

  const recurring = type.slots.filter((s) => s.slot_type !== 'unique' && forStaff(s));
  for (const day of localDays(now, latest, tz)) {
    for (const s of recurring.filter((x) => Number(x.weekday) === day.weekday)) {
      const from = s.allday ? 0 : Number(s.start_hour);
      const to = s.allday ? 24 : Number(s.end_hour);
      for (let h = from; h + durMs / 3600000 <= to + 1e-9; h += step) consider(zonedToUtc(day.y, day.m, day.d, h, tz), day);
    }
  }
  for (const s of type.slots.filter((x) => x.slot_type === 'unique' && forStaff(x))) {
    const a = fromOdoo(s.start_datetime);
    const b = fromOdoo(s.end_datetime);
    if (!a || !b) continue;
    for (let t = a.getTime(); t + durMs <= b.getTime(); t += step * 3600000) consider(new Date(t), partsIn(new Date(t), tz));
  }
  return [...out.values()].sort((x, y) => x.start - y.start);
};

/** Available slots, read live from Odoo */
export const availableSlots = async ({ now = new Date(), excludeEventId = null, fresh = false } = {}) => {
  const type = await loadAppointmentType({ fresh });
  const staff = await loadUser(env.appointment.hrUserId);
  const latest = new Date(now.getTime() + Number(type.max_schedule_days || 15) * 86400000 + Number(type.appointment_duration) * 3600000);
  const [busy, workingHours] = await Promise.all([loadBusy({ type, from: now, to: latest, staff }), loadWorkingHours(type, staff)]);
  return { type, staff, slots: computeSlots({ type, busy, workingHours, now, excludeEventId, staffId: staff.id }) };
};

/** Events (other than `excludeEventId`) that overlap [start, stop) for HR: double-booking check */
export const conflictingEvents = async ({ type, staff, start, stop, excludeEventId = null }) => {
  const busy = await loadBusy({ type, from: start, to: stop, staff });
  return busy.filter((b) => b.start < stop && start < b.stop && (!excludeEventId || b.eventId !== excludeEventId));
};

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** calendar.event values for a booking request (same records as Odoo's own booking) */
export const eventValues = ({ appointment, type, staff, enquiry }) => ({
  name: `[${appointment.reference}] Consultation – ${appointment.customer.name}${appointment.customer.company ? ` (${appointment.customer.company})` : ''}`.slice(0, 250),
  appointment_type_id: type.id,
  appointment_status: 'request',
  user_id: staff.id,
  partner_ids: [[6, 0, [staff.partnerId]]],
  start: toOdoo(appointment.start),
  stop: toOdoo(appointment.stop),
  event_tz: type.appointment_tz,
  show_as: 'busy',
  opportunity_id: appointment.leadId,
  booking_line_ids: [[0, 0, { appointment_user_id: staff.id, capacity_reserved: 1 }]],
  description: [
    `<p><b>Booking reference:</b> ${esc(appointment.reference)}<br/>`,
    `<b>Enquiry reference:</b> ${esc(appointment.enquiryReference)}<br/>`,
    `<b>Customer:</b> ${esc(appointment.customer.name)}${appointment.customer.company ? `, ${esc(appointment.customer.company)}` : ''}<br/>`,
    `<b>Email:</b> ${esc(appointment.customer.email)}<br/>`,
    appointment.customer.phone ? `<b>Phone:</b> ${esc(appointment.customer.phone)}<br/>` : '',
    `<b>Expected meeting duration:</b> about ${appointment.meetingMinutes} minutes (block reserved: ${Number(type.appointment_duration)} h)</p>`,
    enquiry?.interest ? `<p><b>Interest:</b> ${esc(enquiry.interest)}</p>` : '',
    '<p><small>Requested through the PIXOXIQ website. Awaiting HR approval.</small></p>',
  ].join(''),
});

/** Creates the booking event; returns its id */
export const createBookingEvent = async (values) => {
  const ids = await odooCall('calendar.event', 'create', { vals_list: [values] });
  return Array.isArray(ids) ? ids[0] : ids;
};

/** Event id carrying this booking reference (an earlier attempt may have created it) */
export const findEventByMarker = async (reference) => {
  const [ev] = await odooCall('calendar.event', 'search_read', {
    domain: [['name', 'ilike', `[${reference}]`]],
    fields: ['id'],
    limit: 1,
    context: { active_test: false },
  });
  return ev?.id || null;
};

/** Current state of booking events (archived ones too); missing ids were deleted in Odoo */
export const readEvents = async (ids) => {
  if (!ids.length) return [];
  return odooCall('calendar.event', 'search_read', {
    domain: [['id', 'in', ids]],
    fields: [...EVENT_FIELDS, 'opportunity_id', 'booking_line_ids'],
    context: { active_test: false },
  });
};

/** What Odoo actually stored for a booking: booking lines, capacity, CRM link */
export const verifyBooking = async (eventId, { leadId, typeId }) => {
  const [ev] = await readEvents([eventId]);
  if (!ev) return null;
  const lines = ev.booking_line_ids?.length
    ? await odooCall('appointment.booking.line', 'read', { ids: ev.booking_line_ids, fields: ['capacity_reserved', 'appointment_user_id', 'calendar_event_id'] })
    : [];
  return {
    event: ev,
    bookingLines: lines.length,
    capacityReserved: lines.reduce((n, l) => n + Number(l.capacity_reserved || 0), 0),
    opportunityLinked: (ev.opportunity_id?.[0] ?? ev.opportunity_id) === leadId,
    appointmentTypeLinked: (ev.appointment_type_id?.[0] ?? ev.appointment_type_id) === typeId,
  };
};

export const setEventStatus = (eventId, status) => odooCall('calendar.event', 'write', { ids: [eventId], vals: { appointment_status: status } });

/** Cancel / reject: status "cancelled" and archived, which frees the HR calendar slot */
export const cancelEvent = (eventId) => odooCall('calendar.event', 'write', { ids: [eventId], vals: { appointment_status: 'cancelled', active: false } });

export const moveEvent = (eventId, start, stop) => odooCall('calendar.event', 'write', { ids: [eventId], vals: { start: toOdoo(start), stop: toOdoo(stop) } });

/** Note in the event's chatter (history visible to HR / CEO in Odoo) */
export const postEventNote = (eventId, text) =>
  odooCall('calendar.event', 'message_post', { ids: [eventId], body: esc(text), message_type: 'comment', subtype_xmlid: 'mail.mt_note' }).catch(() => null);
