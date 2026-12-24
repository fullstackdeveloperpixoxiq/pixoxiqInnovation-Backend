import env from '../config/env.js';
import Appointment, { APPOINTMENT_STATUSES } from '../models/Appointment.js';
import Message from '../models/Message.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import { odooRecordUrl } from '../services/odoo.js';
import { validIdempotencyKey } from '../services/enquiryValidation.js';
import {
  approveAppointment,
  bookAppointment,
  bookingEligibility,
  cancelAppointment,
  customerAppointmentView,
  findEnquiryForCustomer,
  latestAppointment,
  publicAvailability,
  rejectAppointment,
  rescheduleAppointment,
  syncAppointmentsFromOdoo,
} from '../services/appointments.js';
import { formatLocal } from '../services/appointmentTime.js';

// ---------- Public (enquiry reference + X-Enquiry-Token) ----------

const customer = (req) => findEnquiryForCustomer(req.params.reference, req.get('X-Enquiry-Token') || '');

/** Booking state for the customer's enquiry: eligibility + their latest appointment */
export const bookingState = async (message) => {
  const { eligible, reason } = bookingEligibility(message);
  const latest = await latestAppointment(message._id);
  return { eligible, reason, appointment: latest ? customerAppointmentView(latest) : null };
};

export const getCustomerAppointments = asyncHandler(async (req, res) => {
  const message = await customer(req);
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await bookingState(message) });
});

export const getCustomerAvailability = asyncHandler(async (req, res) => {
  const message = await customer(req);
  const { eligible, reason } = bookingEligibility(message);
  if (!eligible) {
    if (reason === 'not_configured') throw new ApiError(503, 'Online booking is not available yet. Please contact us.', { code: 'booking_unavailable' });
    throw ApiError.forbidden('Booking opens once our team has approved your enquiry for a consultation.');
  }
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await publicAvailability() });
});

export const createCustomerAppointment = asyncHandler(async (req, res) => {
  const message = await customer(req);
  const rawKey = req.get('Idempotency-Key');
  const idempotencyKey = validIdempotencyKey(rawKey);
  if (rawKey && !idempotencyKey) throw ApiError.badRequest('Invalid Idempotency-Key header');
  const source = req.body?.source === 'chat' ? 'chat' : 'website';
  const { appointment, duplicate } = await bookAppointment({ enquiry: message, start: req.body?.start, idempotencyKey, source, ip: req.ip });
  const pending = appointment.status === 'pending';
  res.status(duplicate ? 200 : pending ? 202 : 201).json({
    success: !['failed'].includes(appointment.status),
    message: pending
      ? 'Your request is being processed. Check the status again in a minute.'
      : 'Your consultation request was sent. It is awaiting confirmation by our team.',
    duplicate,
    data: customerAppointmentView(appointment),
  });
});

// ---------- Admin panel (HR manages; admins and superadmins can view) ----------

export const requireManager = (req, res, next) => {
  if (!req.sectionAccess && !env.appointment.managerRoles.includes(req.admin.role)) return next(ApiError.forbidden('Only HR can manage consultation bookings'));
  next();
};

const adminView = (a) => {
  const json = a.toJSON();
  delete json.ip;
  return {
    ...json,
    startLabel: formatLocal(a.start, a.timeZone),
    odooEventUrl: odooRecordUrl('calendar.event', a.odooEventId),
    odooLeadUrl: odooRecordUrl('crm.lead', a.leadId),
  };
};

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const listAppointments = asyncHandler(async (req, res) => {
  const { status, from, to, q } = req.query;
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const filter = {};
  if (status) {
    const list = String(status).split(',').filter((s) => APPOINTMENT_STATUSES.includes(s));
    if (list.length) filter.status = { $in: list };
  }
  if (from || to) {
    filter.start = {};
    if (from && !Number.isNaN(new Date(from).getTime())) filter.start.$gte = new Date(from);
    if (to && !Number.isNaN(new Date(to).getTime())) filter.start.$lte = new Date(to);
  }
  if (q && String(q).trim()) {
    const re = new RegExp(escapeRegex(String(q).trim().slice(0, 100)), 'i');
    filter.$or = [{ reference: re }, { enquiryReference: re }, { 'customer.name': re }, { 'customer.email': re }, { 'customer.company': re }];
  }
  const sort = filter.status?.$in?.every((s) => ['requested', 'confirmed', 'pending'].includes(s)) ? 'start' : '-start';
  const [items, total, grouped] = await Promise.all([
    Appointment.find(filter).sort(sort).skip((page - 1) * limit).limit(limit),
    Appointment.countDocuments(filter),
    Appointment.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);
  const counts = Object.fromEntries(APPOINTMENT_STATUSES.map((s) => [s, 0]));
  grouped.forEach((g) => {
    counts[g._id] = g.count;
  });
  res.json({ success: true, data: items.map(adminView), pagination: { page, limit, total, pages: Math.ceil(total / limit) }, counts });
});

export const getAppointment = asyncHandler(async (req, res) => {
  const appt = await Appointment.findById(req.params.id).populate('history.by', 'name role').populate('decidedBy', 'name role');
  if (!appt) throw ApiError.notFound('Appointment not found');
  const enquiry = await Message.findById(appt.enquiry).select('reference name email phone whatsapp company country interest message enquiryStatus review createdAt odooId');
  res.json({
    success: true,
    data: adminView(appt),
    enquiry: enquiry && { ...enquiry.toJSON(), odooUrl: odooRecordUrl('crm.lead', enquiry.odooId) },
  });
});

/** Times HR can move this appointment to (live from Odoo, its own block excluded) */
export const getRescheduleOptions = asyncHandler(async (req, res) => {
  const appt = await Appointment.findById(req.params.id);
  if (!appt) throw ApiError.notFound('Appointment not found');
  res.json({ success: true, data: await publicAvailability({ excludeEventId: appt.odooEventId }) });
});

export const syncAppointment = asyncHandler(async (req, res) => {
  const appt = await Appointment.findById(req.params.id);
  if (!appt) throw ApiError.notFound('Appointment not found');
  try {
    await syncAppointmentsFromOdoo({ ids: [appt._id] });
  } catch {
    throw new ApiError(503, 'Odoo cannot be reached right now');
  }
  res.json({ success: true, data: adminView(await Appointment.findById(appt._id)) });
});

export const approve = asyncHandler(async (req, res) => {
  const appt = await approveAppointment(req.params.id, req.admin);
  res.json({ success: true, message: 'Appointment confirmed in Odoo', data: adminView(appt) });
});

export const reject = asyncHandler(async (req, res) => {
  const appt = await rejectAppointment(req.params.id, req.admin, req.body?.reason);
  res.json({ success: true, message: 'Appointment rejected', data: adminView(appt) });
});

export const cancel = asyncHandler(async (req, res) => {
  const appt = await cancelAppointment(req.params.id, req.admin, req.body?.reason);
  res.json({ success: true, message: 'Appointment cancelled', data: adminView(appt) });
});

export const reschedule = asyncHandler(async (req, res) => {
  const appt = await rescheduleAppointment(req.params.id, req.admin, { start: req.body?.start, reason: req.body?.reason });
  res.json({ success: true, message: 'Appointment rescheduled in Odoo', data: adminView(appt) });
});

// Website enquiries for HR (read only, no attachments or internal notes): what the customer
// asked for, the review decision and the latest consultation booking of each enquiry.
const ENQUIRY_FIELDS = 'reference name email phone whatsapp company country interest message enquiryStatus odooId review.decision review.meetingEligible review.reason review.decidedAt bookingTokenIssuedAt createdAt';
export const listEnquiries = asyncHandler(async (req, res) => {
  const filter = { reference: { $type: 'string' } };
  const { review, q } = req.query;
  if (['pending', 'approved', 'rejected'].includes(review)) filter['review.decision'] = review;
  if (typeof q === 'string' && q.trim()) {
    const re = new RegExp(escapeRegex(q.trim().slice(0, 80)), 'i');
    filter.$or = [{ reference: re }, { name: re }, { email: re }, { company: re }, { interest: re }];
  }
  const items = await Message.find(filter).select(ENQUIRY_FIELDS).sort('-createdAt').limit(200).lean();
  const latest = await Appointment.aggregate([
    { $match: { enquiry: { $in: items.map((m) => m._id) } } },
    { $sort: { createdAt: -1 } },
    { $group: { _id: '$enquiry', id: { $first: '$_id' }, status: { $first: '$status' }, start: { $first: '$start' }, reference: { $first: '$reference' } } },
  ]);
  const byEnquiry = new Map(latest.map((a) => [String(a._id), { _id: a.id, status: a.status, start: a.start, reference: a.reference }]));
  res.json({
    success: true,
    data: items.map((m) => ({ ...m, synced: Boolean(m.odooId), odooId: undefined, appointment: byEnquiry.get(String(m._id)) || null })),
    bookingConfigured: Boolean(env.appointment.typeId),
  });
});
