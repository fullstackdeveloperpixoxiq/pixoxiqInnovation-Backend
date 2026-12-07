import env from '../config/env.js';
import Appointment from '../models/Appointment.js';
import { isEmailConfigured, sendEmail } from './emailService.js';
import { loadUser } from './appointmentOdoo.js';
import { formatLocal } from './appointmentTime.js';

// Booking notifications (email through the existing Resend / Brevo service).
//
// Each notification has a key (event + recipient role [+ version]) recorded on the appointment
// before it is sent, with an atomic "only if not there yet" update: a retry, a second worker or
// the Odoo poll seeing the same change never sends it twice. Failed sends are retried by the
// poll (up to MAX_ATTEMPTS). Customers never receive Odoo ids or internal links.

const MAX_ATTEMPTS = 5;
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const recipientEmail = async (role, appt) => {
  if (role === 'customer') return appt.customer.email;
  if (role === 'hr') return env.appointment.hrEmail || (await loadUser(env.appointment.hrUserId)).email;
  return env.appointment.ceoEmail || (await loadUser(env.appointment.ceoUserId)).email;
};

const when = (appt) => formatLocal(appt.start, appt.timeZone);
const adminLink = (appt) => `${env.adminUrl}/appointments?id=${appt.id}`;
const customerLink = (appt) => `${env.siteUrl}/appointment?ref=${encodeURIComponent(appt.enquiryReference)}`;

const layout = (title, rows, footer = '') =>
  `<div style="font-family:Arial,sans-serif;max-width:560px">` +
  `<h2 style="color:#111">${esc(title)}</h2>` +
  `<table style="border-collapse:collapse">${rows
    .filter(([, v]) => v)
    .map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#555">${esc(k)}</td><td style="padding:4px 0"><b>${esc(v)}</b></td></tr>`)
    .join('')}</table>${footer}</div>`;

const internalRows = (appt) => [
  ['Booking', appt.reference],
  ['Enquiry', appt.enquiryReference],
  ['Customer', `${appt.customer.name}${appt.customer.company ? ` (${appt.customer.company})` : ''}`],
  ['Email', appt.customer.email],
  ['Phone', appt.customer.phone],
  ['Requested time', when(appt)],
  ['Meeting', `about ${appt.meetingMinutes} minutes`],
  ['Status', appt.status],
  ['Reason', appt.reason],
];

/** Subject + html for one notification */
const compose = (event, role, appt) => {
  const button = (href, label) => `<p><a href="${esc(href)}" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;text-decoration:none;border-radius:6px">${esc(label)}</a></p>`;
  if (role === 'customer') {
    const base = [
      ['Booking reference', appt.reference],
      ['Enquiry reference', appt.enquiryReference],
      ['Date and time', when(appt)],
      ['Expected duration', `about ${appt.meetingMinutes} minutes`],
    ];
    const footer = button(customerLink(appt), 'View your booking');
    const text = {
      requested: ['We received your consultation request', 'Your request is awaiting confirmation by our team. We will email you as soon as it is confirmed.'],
      confirmed: ['Your consultation is confirmed', 'We look forward to meeting you.'],
      rejected: ['Your consultation request could not be accepted', appt.reason ? `Reason: ${appt.reason}` : 'Please contact us to find another time.'],
      rescheduled: ['Your consultation time has changed', 'Here is the new date and time.'],
      cancelled: ['Your consultation was cancelled', appt.reason ? `Reason: ${appt.reason}` : 'Please contact us if you would like a new appointment.'],
    }[event];
    return { subject: `PIXOXIQ – ${text[0]} (${appt.reference})`, html: layout(text[0], base, `<p>${esc(text[1])}</p>${footer}`) };
  }
  const titles = {
    requested: role === 'hr' ? 'New consultation request – action needed' : 'New consultation requested',
    confirmed: 'Consultation confirmed',
    rejected: 'Consultation request rejected',
    rescheduled: 'Consultation rescheduled',
    cancelled: 'Consultation cancelled',
  };
  const footer = role === 'hr' && event === 'requested' ? button(adminLink(appt), 'Review the request') : `<p><a href="${esc(adminLink(appt))}">Open in the admin panel</a></p>`;
  return { subject: `${titles[event]}: ${appt.customer.name} – ${when(appt)}`, html: layout(titles[event], internalRows(appt), footer) };
};

const deliver = async (apptId, key, event, role) => {
  const appt = await Appointment.findById(apptId);
  if (!appt) return;
  try {
    const to = await recipientEmail(role, appt);
    if (!to) throw new Error(`no email address for ${role}`);
    const { subject, html } = compose(event, role, appt);
    await sendEmail({ to, subject, html });
    await Appointment.updateOne({ _id: apptId, 'notifications.key': key }, { $set: { 'notifications.$.status': 'sent', 'notifications.$.at': new Date(), 'notifications.$.error': '' } });
  } catch (err) {
    await Appointment.updateOne(
      { _id: apptId, 'notifications.key': key },
      { $set: { 'notifications.$.status': 'failed', 'notifications.$.at': new Date(), 'notifications.$.error': String(err.message).replace(/[^\s@]+@[^\s@]+/g, '[email]').slice(0, 300) } }
    );
  }
};

/**
 * Sends `event` (requested / confirmed / rejected / rescheduled / cancelled) to `roles` once.
 * `version` distinguishes repeated events of the same kind (e.g. each reschedule).
 */
export const notify = async (appt, event, roles, version = '') => {
  for (const role of roles) {
    const key = `${event}:${role}${version ? `:${version}` : ''}`;
    const configured = isEmailConfigured();
    const claimed = await Appointment.updateOne(
      { _id: appt._id, 'notifications.key': { $ne: key } },
      { $push: { notifications: { key, role, status: configured ? 'sending' : 'skipped', attempts: configured ? 1 : 0, at: new Date(), error: configured ? '' : 'email not configured' } } }
    );
    if (!claimed.modifiedCount || !configured) continue; // already handled, or nothing to send with
    await deliver(appt._id, key, event, role);
  }
};

/** Retries failed notifications (called by the appointment poll) */
export const retryFailedNotifications = async () => {
  if (!isEmailConfigured()) return 0;
  const docs = await Appointment.find({ notifications: { $elemMatch: { status: 'failed', attempts: { $lt: MAX_ATTEMPTS } } } }).limit(50);
  let retried = 0;
  for (const doc of docs) {
    for (const n of doc.notifications.filter((x) => x.status === 'failed' && x.attempts < MAX_ATTEMPTS)) {
      const claimed = await Appointment.updateOne(
        { _id: doc._id, notifications: { $elemMatch: { key: n.key, status: 'failed' } } },
        { $set: { 'notifications.$.status': 'sending' }, $inc: { 'notifications.$.attempts': 1 } }
      );
      if (!claimed.modifiedCount) continue;
      await deliver(doc._id, n.key, n.key.split(':')[0], n.role);
      retried += 1;
    }
  }
  return retried;
};
