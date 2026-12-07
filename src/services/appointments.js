import crypto from 'crypto';
import env from '../config/env.js';
import Appointment, { ACTIVE_STATUSES } from '../models/Appointment.js';
import Message from '../models/Message.js';
import ApiError from '../utils/ApiError.js';
import { redact } from '../ai/redact.js';
import { isOdooEnabled } from './odoo.js';
import { classifyError } from './enquirySync.js';
import { hashToken, REFERENCE_PATTERN } from './enquiryValidation.js';
import {
  AppointmentConfigError,
  availableSlots,
  cancelEvent,
  conflictingEvents,
  createBookingEvent,
  eventValues,
  findEventByMarker,
  loadAppointmentType,
  loadUser,
  moveEvent,
  postEventNote,
  readEvents,
  setEventStatus,
  verifyBooking,
} from './appointmentOdoo.js';
import { notify, retryFailedNotifications } from './appointmentNotify.js';
import { formatLocal, fromOdoo, localDateKey, localTimeLabel } from './appointmentTime.js';

// Consultation booking workflow (Phase 1B). Odoo Calendar is the source of truth:
//  - slots offered are computed from live Odoo data (see appointmentOdoo.js)
//  - a booking is "requested" only once Odoo has stored it, "confirmed" only once Odoo says
//    "booked"; HR's changes made directly in Odoo are pulled back by the poll
//  - double booking: one booking at a time per HR calendar in this process (lock), unique slot /
//    enquiry / idempotency keys in MongoDB (across processes), the slot is re-read from Odoo just
//    before creating, and Odoo is checked again after creating (the later of two overlapping
//    events is cancelled)
//  - lost Odoo answers (timeouts): Odoo is searched for the booking reference before anything
//    is created again

const log = (...a) => console.log('[appointments]', ...a);
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RESOLVE_LIMIT = 3;

export const newAppointmentReference = (date = new Date()) =>
  `APT-${date.toISOString().slice(2, 10).replace(/-/g, '')}-${Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % 32]).join('')}`;

const safeError = (err) =>
  redact(String(err?.message || err), [env.odoo.apiKey])
    .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, '[email]')
    .slice(0, 500);

export const isBookingConfigured = () => isOdooEnabled() && Boolean(env.appointment.typeId);

// ---------- Customer access ----------

const tokenMatches = (hash, token) => {
  if (!hash) return false;
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(hashToken(token), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * The enquiry for a reference + token (the token returned at submission, or the booking link
 * token emailed on approval). Anything wrong -> 404, which does not reveal whether it exists.
 */
export const findEnquiryForCustomer = async (rawReference, token) => {
  const reference = String(rawReference || '').toUpperCase();
  if (!REFERENCE_PATTERN.test(reference) || !token || String(token).length > 200) throw ApiError.notFound('Enquiry not found');
  const message = await Message.findOne({ reference }).select('+accessTokenHash +bookingTokenHash');
  if (!message || !(tokenMatches(message.accessTokenHash, token) || tokenMatches(message.bookingTokenHash, token))) throw ApiError.notFound('Enquiry not found');
  return message;
};

/** Whether this enquiry may book: approved, marked eligible, and its CRM lead exists in Odoo */
export const bookingEligibility = (message) => {
  if (message.review?.decision !== 'approved' || !message.review?.meetingEligible) return { eligible: false, reason: 'not_approved' };
  if (!message.odooId) return { eligible: false, reason: 'not_synced' };
  if (!isBookingConfigured()) return { eligible: false, reason: 'not_configured' };
  return { eligible: true, reason: '' };
};

const LABELS = {
  pending: 'Being processed',
  requested: 'Requested – awaiting HR approval',
  confirmed: 'Confirmed',
  rejected: 'Not accepted',
  cancelled: 'Cancelled',
  failed: 'Could not be booked',
};

/** What a customer sees: no Odoo ids, no internal notes */
export const customerAppointmentView = (a) => {
  const rescheduled = a.history?.some((h) => h.action === 'rescheduled');
  const end = new Date(a.start.getTime() + a.meetingMinutes * 60000);
  return {
    reference: a.reference,
    status: a.status,
    label: a.status === 'confirmed' && rescheduled ? 'Confirmed – rescheduled' : LABELS[a.status],
    rescheduled: Boolean(rescheduled),
    start: a.start,
    end,
    meetingMinutes: a.meetingMinutes,
    timeZone: a.timeZone,
    dateLabel: formatLocal(a.start, a.timeZone),
    reason: ['rejected', 'cancelled'].includes(a.status) ? a.reason : '',
    updatedAt: a.updatedAt,
  };
};

export const latestAppointment = (enquiryId) => Appointment.findOne({ enquiry: enquiryId }).sort('-createdAt');

// ---------- Availability ----------

let publicCache = null; // { at, value }
const PUBLIC_CACHE_MS = 30 * 1000;
export const clearAvailabilityCache = () => {
  publicCache = null;
};

const groupSlots = (slots, tz) => {
  const days = new Map();
  for (const s of slots) {
    const date = localDateKey(s.start, tz);
    if (!days.has(date)) {
      days.set(date, {
        date,
        label: new Intl.DateTimeFormat('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(s.start),
        slots: [],
      });
    }
    days.get(date).slots.push({ start: s.start.toISOString(), time: localTimeLabel(s.start, tz) });
  }
  return [...days.values()];
};

const unavailable = (err) => {
  if (err instanceof AppointmentConfigError) {
    log('configuration problem:', err.message);
    return new ApiError(503, 'Online booking is temporarily unavailable. Please try again later or contact us.', { code: 'booking_unavailable' });
  }
  if (err instanceof ApiError) return err;
  log('Odoo unavailable:', safeError(err));
  return new ApiError(503, 'We cannot load available times right now. Please try again in a few minutes.', { code: 'odoo_unavailable' });
};

/** Available slots grouped by local day (live from Odoo, cached for 30 s) */
export const publicAvailability = async ({ excludeEventId = null, fresh = false } = {}) => {
  if (!isBookingConfigured()) throw new ApiError(503, 'Online booking is not available yet. Please contact us.', { code: 'booking_unavailable' });
  if (!excludeEventId && !fresh && publicCache && Date.now() - publicCache.at < PUBLIC_CACHE_MS) return publicCache.value;
  try {
    const { type, slots } = await availableSlots({ excludeEventId });
    const value = {
      timeZone: type.tz,
      meetingMinutes: env.appointment.meetingMinutes,
      minNoticeHours: Number(type.min_schedule_hours || 0),
      maxDays: Number(type.max_schedule_days || 0),
      days: groupSlots(slots, type.tz),
    };
    if (!excludeEventId) publicCache = { at: Date.now(), value };
    return value;
  } catch (err) {
    throw unavailable(err);
  }
};

// ---------- Locks ----------

const locks = new Map();
const withLock = async (key, fn) => {
  const prev = locks.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => {
    release = r;
  });
  const chain = prev.then(() => mine);
  locks.set(key, chain);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chain) locks.delete(key);
  }
};
const staffLock = (fn) => withLock(`staff:${env.appointment.hrUserId}`, fn);

const slotKeyOf = (staffId, start) => `${staffId}|${start.toISOString()}`;
const isDup = (err, field) => err?.code === 11000 && Object.keys(err.keyPattern || err.keyValue || {}).includes(field);

const historyEntry = (action, extra = {}) => ({ at: new Date(), action, ...extra });

const markFailed = async (doc, note, kind = '') => {
  await Appointment.updateOne(
    { _id: doc._id },
    {
      $set: { status: 'failed', odooError: note.slice(0, 500), odooErrorKind: kind, nextResolveAt: null },
      $unset: { slotKey: 1, activeKey: 1 },
      $push: { history: historyEntry('failed', { byLabel: 'system', from: doc.status, to: 'failed', note: note.slice(0, 1000) }) },
    }
  );
};

// ---------- Booking ----------

/**
 * After Odoo created (or we found) the event: check what Odoo stored, check for overlaps, then
 * mark the booking requested and notify HR, CEO and the customer.
 */
const finalizeCreated = async (doc, eventId, { type, staff }) => {
  await Appointment.updateOne({ _id: doc._id }, { $set: { odooEventId: eventId, odooError: '', odooErrorKind: '' } });

  // Another booking for an overlapping time may have been created at the same moment (another
  // server, or HR directly in Odoo). The earlier event keeps the time; ours gives way if later.
  try {
    const conflicts = await conflictingEvents({ type, staff, start: doc.start, stop: doc.stop, excludeEventId: eventId });
    if (conflicts.some((c) => !c.eventId || c.eventId < eventId)) {
      await cancelEvent(eventId);
      await markFailed(doc, 'The time was booked by someone else at the same moment', 'conflict');
      clearAvailabilityCache();
      throw new ApiError(409, 'Sorry, that time was just taken. Please choose another time.', { code: 'slot_unavailable' });
    }
    if (conflicts.length) {
      await Appointment.updateOne({ _id: doc._id }, { $push: { history: historyEntry('conflict', { byLabel: 'system', note: `Later overlapping Odoo event(s): ${conflicts.map((c) => c.eventId).join(', ')}` }) } });
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    log(`${doc.reference}: overlap check failed (${safeError(err)}), kept`);
  }

  let verification = {};
  try {
    const v = await verifyBooking(eventId, { leadId: doc.leadId, typeId: doc.appointmentTypeId });
    if (v) {
      verification = {
        'verification.bookingLines': v.bookingLines,
        'verification.capacityReserved': v.capacityReserved,
        'verification.opportunityLinked': v.opportunityLinked,
        'verification.appointmentTypeLinked': v.appointmentTypeLinked,
        'verification.checkedAt': new Date(),
        odooStatus: v.event.appointment_status || '',
      };
      if (!v.bookingLines || !v.opportunityLinked || !v.appointmentTypeLinked) log(`${doc.reference}: Odoo read-back incomplete`, JSON.stringify({ lines: v.bookingLines, lead: v.opportunityLinked, type: v.appointmentTypeLinked }));
    }
  } catch (err) {
    log(`${doc.reference}: read-back failed (${safeError(err)})`);
  }

  const updated = await Appointment.findOneAndUpdate(
    { _id: doc._id, status: 'pending' },
    {
      $set: { status: 'requested', odooSyncedAt: new Date(), nextResolveAt: null, ...verification },
      $push: { history: historyEntry('requested', { byLabel: 'Odoo', from: 'pending', to: 'requested', start: doc.start, note: `Odoo calendar event ${eventId}` }) },
    },
    { new: true }
  );
  clearAvailabilityCache();
  if (updated) {
    log(`${doc.reference} -> calendar.event #${eventId} (requested)`);
    await notify(updated, 'requested', ['hr', 'ceo', 'customer']);
    return updated;
  }
  return Appointment.findById(doc._id);
};

/** Creates the Odoo event for a pending booking. Never sends a second create blindly. */
const pushToOdoo = async (doc, ctx) => {
  const enquiry = await Message.findById(doc.enquiry).select('interest');
  let eventId;
  try {
    eventId = await createBookingEvent(eventValues({ appointment: doc, type: ctx.type, staff: ctx.staff, enquiry }));
  } catch (err) {
    const kind = classifyError(err);
    // The create may have reached Odoo even though the answer was lost: look for it first
    const found = await findEventByMarker(doc.reference).catch(() => null);
    if (found) eventId = found;
    else if (['timeout', 'unknown'].includes(kind) || (err.network && kind === 'unavailable' && !/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(String(err.code)))) {
      await Appointment.updateOne(
        { _id: doc._id },
        {
          $set: { odooError: safeError(err), odooErrorKind: kind, nextResolveAt: new Date(Date.now() + 60 * 1000) },
          $inc: { resolveAttempts: 1 },
          $push: { history: historyEntry('pending', { byLabel: 'system', note: `Odoo did not answer (${kind}); checking again shortly` }) },
        }
      );
      return Appointment.findById(doc._id);
    } else {
      await markFailed(doc, safeError(err), kind);
      throw new ApiError(kind === 'validation' ? 502 : 503, 'Your booking could not be completed right now. Please try again in a few minutes.', { code: 'odoo_error' });
    }
  }
  return finalizeCreated(doc, eventId, ctx);
};

/**
 * Customer booking. Returns { appointment, duplicate }. The appointment may be "pending" when
 * Odoo did not answer in time (the poll resolves it).
 */
export const bookAppointment = async ({ enquiry, start: rawStart, idempotencyKey, source = 'website', ip }) => {
  const { eligible, reason } = bookingEligibility(enquiry);
  if (!eligible) {
    if (reason === 'not_configured') throw new ApiError(503, 'Online booking is not available yet. Please contact us.', { code: 'booking_unavailable' });
    throw ApiError.forbidden('Booking opens once our team has approved your enquiry for a consultation.');
  }
  const start = new Date(rawStart);
  if (!rawStart || Number.isNaN(start.getTime())) throw ApiError.badRequest('Choose a date and time', { start: 'Required' });
  const payloadHash = sha(`${enquiry._id}|${start.toISOString()}`);

  const byKey = async () => {
    if (!idempotencyKey) return null;
    const prior = await Appointment.findOne({ idempotencyKey }).select('+payloadHash');
    if (!prior) return null;
    if (prior.payloadHash !== payloadHash) throw new ApiError(409, 'This booking key was already used for a different time. Please reload and try again.');
    return { appointment: prior, duplicate: true };
  };
  const earlier = await byKey();
  if (earlier) return earlier;

  return staffLock(async () => {
    const again = await byKey(); // a parallel request with the same key may have won
    if (again) return again;
    const active = await Appointment.findOne({ enquiry: enquiry._id, status: { $in: ACTIVE_STATUSES } });
    if (active) throw new ApiError(409, `You already have a consultation booking (${active.reference}).`, { code: 'already_booked' });

    let ctx;
    let slot;
    try {
      ctx = await availableSlots({}); // live from Odoo, just before booking
      slot = ctx.slots.find((s) => s.start.getTime() === start.getTime());
    } catch (err) {
      throw unavailable(err);
    }
    if (!slot) {
      clearAvailabilityCache();
      throw new ApiError(409, 'Sorry, that time is no longer available. Please choose another time.', { code: 'slot_unavailable' });
    }

    let doc;
    try {
      doc = await Appointment.create({
        reference: newAppointmentReference(),
        enquiry: enquiry._id,
        enquiryReference: enquiry.reference,
        customer: { name: enquiry.name, email: enquiry.email, phone: enquiry.phone || enquiry.whatsapp || '', company: enquiry.company || '' },
        leadId: enquiry.odooId,
        appointmentTypeId: ctx.type.id,
        staffUserId: ctx.staff.id,
        start: slot.start,
        stop: slot.stop,
        meetingMinutes: env.appointment.meetingMinutes,
        timeZone: ctx.type.tz,
        status: 'pending',
        source,
        slotKey: slotKeyOf(ctx.staff.id, slot.start),
        activeKey: String(enquiry._id),
        ...(idempotencyKey && { idempotencyKey }),
        payloadHash,
        ip,
        history: [historyEntry('created', { byLabel: source === 'chat' ? 'customer (assistant)' : 'customer', to: 'pending', start: slot.start })],
      });
    } catch (err) {
      if (idempotencyKey && isDup(err, 'idempotencyKey')) {
        const winner = await Appointment.findOne({ idempotencyKey });
        if (winner) return { appointment: winner, duplicate: true };
      }
      if (isDup(err, 'activeKey')) throw new ApiError(409, 'You already have a consultation booking.', { code: 'already_booked' });
      if (isDup(err, 'slotKey')) throw new ApiError(409, 'Sorry, that time was just taken. Please choose another time.', { code: 'slot_unavailable' });
      throw err;
    }
    const appointment = await pushToOdoo(doc, ctx);
    return { appointment, duplicate: false };
  });
};

/** Bookings whose Odoo outcome is unknown: find the event or (after checking) create it again */
export const resolvePending = async () => {
  const docs = await Appointment.find({ status: 'pending', $or: [{ nextResolveAt: null }, { nextResolveAt: { $lte: new Date() } }], createdAt: { $lte: new Date(Date.now() - 30 * 1000) } }).limit(20);
  let resolved = 0;
  for (const doc of docs) {
    await staffLock(async () => {
      const fresh = await Appointment.findOne({ _id: doc._id, status: 'pending' });
      if (!fresh) return;
      try {
        const type = await loadAppointmentType();
        const staff = await loadUser(fresh.staffUserId);
        const found = fresh.odooEventId || (await findEventByMarker(fresh.reference));
        if (found) {
          await finalizeCreated(fresh, found, { type, staff });
          resolved += 1;
          return;
        }
        if (fresh.resolveAttempts >= RESOLVE_LIMIT) {
          await markFailed(fresh, 'Odoo did not confirm the booking', 'timeout');
          return;
        }
        // Not in Odoo: create it again, only if the time is still free
        const ctx = await availableSlots({});
        if (!ctx.slots.some((s) => s.start.getTime() === fresh.start.getTime())) {
          await markFailed(fresh, 'The time is no longer available', 'conflict');
          return;
        }
        await pushToOdoo(fresh, ctx);
        resolved += 1;
      } catch (err) {
        if (err instanceof ApiError) return; // pushToOdoo already recorded the failure
        await Appointment.updateOne(
          { _id: fresh._id },
          { $set: { odooError: safeError(err), nextResolveAt: new Date(Date.now() + 2 * 60 * 1000) } }
        );
      }
    });
  }
  return resolved;
};

// ---------- HR management ----------

const adminLabel = (admin) => `${admin.role === 'hr' ? 'HR' : admin.role} (${admin.name || admin.email})`;

const loadManaged = async (id, allowed) => {
  const doc = await Appointment.findById(id);
  if (!doc) throw ApiError.notFound('Appointment not found');
  if (!allowed.includes(doc.status)) throw new ApiError(409, `This appointment is ${doc.status}; that action is not possible.`);
  if (!doc.odooEventId) throw new ApiError(409, 'This appointment is not in Odoo yet.');
  return doc;
};

const odooFailure = (err) => {
  if (err instanceof ApiError) return err;
  log('Odoo action failed:', safeError(err));
  return new ApiError(502, `Odoo did not accept the change: ${safeError(err).slice(0, 200)}`, { code: 'odoo_error' });
};

export const approveAppointment = (id, admin) =>
  staffLock(async () => {
    const doc = await loadManaged(id, ['requested']);
    try {
      await setEventStatus(doc.odooEventId, 'booked');
      const [ev] = await readEvents([doc.odooEventId]);
      if (!ev || ev.appointment_status !== 'booked') throw new Error('Odoo did not store the booked status');
    } catch (err) {
      throw odooFailure(err);
    }
    const updated = await Appointment.findOneAndUpdate(
      { _id: doc._id, status: 'requested' },
      {
        $set: { status: 'confirmed', odooStatus: 'booked', decidedBy: admin._id, decidedAt: new Date(), odooSyncedAt: new Date() },
        $push: { history: historyEntry('approved', { by: admin._id, byLabel: adminLabel(admin), from: 'requested', to: 'confirmed', start: doc.start }) },
      },
      { new: true }
    );
    postEventNote(doc.odooEventId, `Approved by ${adminLabel(admin)} in the PIXOXIQ admin panel`);
    await notify(updated, 'confirmed', ['customer', 'ceo']);
    return updated;
  });

const endAppointment = (id, admin, { reason, action, status, allowed }) =>
  staffLock(async () => {
    const text = String(reason || '').trim();
    if (text.length < 3) throw ApiError.badRequest('Please give a reason', { reason: 'Required' });
    const doc = await loadManaged(id, allowed);
    try {
      await cancelEvent(doc.odooEventId);
    } catch (err) {
      throw odooFailure(err);
    }
    const updated = await Appointment.findOneAndUpdate(
      { _id: doc._id, status: doc.status },
      {
        $set: { status, reason: text.slice(0, 1000), odooStatus: 'cancelled', decidedBy: admin._id, decidedAt: new Date(), odooSyncedAt: new Date() },
        $unset: { slotKey: 1, activeKey: 1 },
        $push: { history: historyEntry(action, { by: admin._id, byLabel: adminLabel(admin), from: doc.status, to: status, note: text.slice(0, 1000) }) },
      },
      { new: true }
    );
    clearAvailabilityCache();
    if (!updated) return Appointment.findById(doc._id);
    await notify(updated, status === 'rejected' ? 'rejected' : 'cancelled', ['customer', 'ceo']);
    return updated;
  });

export const rejectAppointment = (id, admin, reason) => endAppointment(id, admin, { reason, action: 'rejected', status: 'rejected', allowed: ['requested'] });
export const cancelAppointment = (id, admin, reason) => endAppointment(id, admin, { reason, action: 'cancelled', status: 'cancelled', allowed: ['requested', 'confirmed'] });

export const rescheduleAppointment = (id, admin, { start: rawStart, reason = '' }) =>
  staffLock(async () => {
    const doc = await loadManaged(id, ['requested', 'confirmed']);
    const start = new Date(rawStart);
    if (!rawStart || Number.isNaN(start.getTime())) throw ApiError.badRequest('Choose the new date and time', { start: 'Required' });
    if (start.getTime() === doc.start.getTime()) throw ApiError.badRequest('That is the current time of this appointment');
    let ctx;
    try {
      ctx = await availableSlots({ excludeEventId: doc.odooEventId });
    } catch (err) {
      throw unavailable(err);
    }
    const slot = ctx.slots.find((s) => s.start.getTime() === start.getTime());
    if (!slot) throw new ApiError(409, 'That time is not available in Odoo. Choose one of the available times.', { code: 'slot_unavailable' });
    try {
      await Appointment.updateOne({ _id: doc._id }, { $set: { slotKey: slotKeyOf(doc.staffUserId, slot.start) } });
    } catch (err) {
      if (isDup(err, 'slotKey')) throw new ApiError(409, 'That time was just booked. Choose another time.', { code: 'slot_unavailable' });
      throw err;
    }
    try {
      await moveEvent(doc.odooEventId, slot.start, slot.stop);
      const conflicts = await conflictingEvents({ type: ctx.type, staff: ctx.staff, start: slot.start, stop: slot.stop, excludeEventId: doc.odooEventId });
      if (conflicts.length) {
        await moveEvent(doc.odooEventId, doc.start, doc.stop);
        throw new ApiError(409, 'That time was just booked in Odoo. Choose another time.', { code: 'slot_unavailable' });
      }
    } catch (err) {
      await Appointment.updateOne({ _id: doc._id }, { $set: { slotKey: slotKeyOf(doc.staffUserId, doc.start) } }).catch(() => {});
      throw odooFailure(err);
    }
    const note = String(reason || '').trim().slice(0, 1000);
    const updated = await Appointment.findByIdAndUpdate(
      doc._id,
      {
        $set: { start: slot.start, stop: slot.stop, odooSyncedAt: new Date() },
        $push: { history: historyEntry('rescheduled', { by: admin._id, byLabel: adminLabel(admin), from: doc.start.toISOString(), to: slot.start.toISOString(), start: slot.start, note }) },
      },
      { new: true }
    );
    clearAvailabilityCache();
    postEventNote(doc.odooEventId, `Rescheduled by ${adminLabel(admin)}${note ? `: ${note}` : ''}`);
    await notify(updated, 'rescheduled', ['customer', 'ceo'], slot.start.toISOString());
    return updated;
  });

// ---------- Odoo -> PIXOXIQ ----------

/** Applies the current Odoo state of one event to its booking (changes HR made in Odoo) */
const applyOdooState = async (doc, ev) => {
  const base = { odooSyncedAt: new Date() };
  if (!ev || ev.active === false || ev.appointment_status === 'cancelled') {
    const updated = await Appointment.findOneAndUpdate(
      { _id: doc._id, status: doc.status },
      {
        $set: { ...base, status: 'cancelled', odooStatus: ev?.appointment_status || 'deleted', reason: doc.reason || 'Cancelled by our team' },
        $unset: { slotKey: 1, activeKey: 1 },
        $push: { history: historyEntry('cancelled', { byLabel: 'Odoo', from: doc.status, to: 'cancelled', note: ev ? 'Cancelled in Odoo' : 'Event deleted in Odoo' }) },
      },
      { new: true }
    );
    if (updated) await notify(updated, 'cancelled', ['customer', 'ceo']);
    return Boolean(updated);
  }
  let changed = false;
  let current = doc;
  const start = fromOdoo(ev.start);
  const stop = fromOdoo(ev.stop);
  if (start && stop && (start.getTime() !== doc.start.getTime() || stop.getTime() !== doc.stop.getTime())) {
    const set = { ...base, start, stop, slotKey: slotKeyOf(doc.staffUserId, start) };
    const push = { history: historyEntry('rescheduled', { byLabel: 'Odoo', from: doc.start.toISOString(), to: start.toISOString(), start, note: 'Time changed in Odoo' }) };
    current = await Appointment.findByIdAndUpdate(doc._id, { $set: set, $push: push }, { new: true }).catch(async (err) => {
      if (!isDup(err, 'slotKey')) throw err;
      const { slotKey, ...rest } = set;
      return Appointment.findByIdAndUpdate(doc._id, { $set: rest, $unset: { slotKey: 1 }, $push: push }, { new: true });
    });
    await notify(current, 'rescheduled', ['customer', 'ceo'], start.toISOString());
    changed = true;
  }
  const odooStatus = ev.appointment_status || '';
  if (['booked', 'attended', 'no_show'].includes(odooStatus) && current.status === 'requested') {
    current = await Appointment.findOneAndUpdate(
      { _id: doc._id, status: 'requested' },
      { $set: { ...base, status: 'confirmed', odooStatus, decidedAt: new Date() }, $push: { history: historyEntry('approved', { byLabel: 'Odoo', from: 'requested', to: 'confirmed', note: 'Approved in Odoo' }) } },
      { new: true }
    );
    if (current) await notify(current, 'confirmed', ['customer', 'ceo']);
    changed = true;
  } else if (odooStatus === 'request' && current.status === 'confirmed') {
    await Appointment.updateOne({ _id: doc._id }, { $set: { ...base, status: 'requested', odooStatus }, $push: { history: historyEntry('synced', { byLabel: 'Odoo', from: 'confirmed', to: 'requested', note: 'Set back to request in Odoo' }) } });
    changed = true;
  } else if (odooStatus !== current.odooStatus) {
    await Appointment.updateOne({ _id: doc._id }, { $set: { ...base, odooStatus } });
  } else {
    await Appointment.updateOne({ _id: doc._id }, { $set: base });
  }
  return changed;
};

/** Refreshes active bookings from Odoo; `ids` limits it to some bookings */
export const syncAppointmentsFromOdoo = async ({ ids = null } = {}) => {
  const filter = { status: { $in: ['requested', 'confirmed'] }, odooEventId: { $ne: null }, ...(ids && { _id: { $in: ids } }) };
  const docs = await Appointment.find(filter).limit(200);
  if (!docs.length) return { checked: 0, changed: 0 };
  const events = await readEvents(docs.map((d) => d.odooEventId));
  const byId = new Map(events.map((e) => [e.id, e]));
  let changed = 0;
  for (const doc of docs) if (await applyOdooState(doc, byId.get(doc.odooEventId))) changed += 1;
  if (changed) clearAvailabilityCache();
  return { checked: docs.length, changed };
};

export const runAppointmentSync = async () => {
  if (!isBookingConfigured()) return null;
  const out = {};
  out.pending = await resolvePending().catch((err) => ({ error: safeError(err) }));
  out.statuses = await syncAppointmentsFromOdoo().catch((err) => ({ error: safeError(err) }));
  out.notifications = await retryFailedNotifications().catch((err) => ({ error: safeError(err) }));
  return out;
};

export const startAppointmentSync = () => {
  const run = () => runAppointmentSync().catch((err) => console.error('[appointments] sync failed:', safeError(err)));
  setInterval(run, env.appointment.syncSeconds * 1000).unref();
};
