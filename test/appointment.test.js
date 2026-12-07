// Integration tests for Phase 1B consultation booking.
//
// Runs the real Express app against a throwaway MongoDB and the fake Odoo 19 server
// (test/fakeOdoo.js, with appointment.type / appointment.slot / calendar.event /
// appointment.booking.line shaped like PIXOXIQ's Odoo). Emails go to a stubbed Resend API.
// It never talks to a real Odoo or sends real email.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createFakeOdoo } from './fakeOdoo.js';

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

const findMongod = () => {
  if (process.env.MONGOD_PATH) return process.env.MONGOD_PATH;
  if (process.platform === 'win32') {
    const root = 'C:\\Program Files\\MongoDB\\Server';
    if (fs.existsSync(root)) {
      for (const v of fs.readdirSync(root).sort().reverse()) {
        const exe = path.join(root, v, 'bin', 'mongod.exe');
        if (fs.existsSync(exe)) return exe;
      }
    }
  }
  return 'mongod';
};

let mongodProc = null;
let mongoDir = null;
let mongoUri = process.env.TEST_MONGO_URI;
if (!mongoUri) {
  const port = await freePort();
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-appointment-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_appointment_test`;
}

const ODOO_KEY = 'test-odoo-appointment-key-0123456789';
const fakeOdoo = createFakeOdoo({ apiKey: ODOO_KEY, db: 'pixoxiq-test' });
const odooPort = await freePort();
await new Promise((r) => fakeOdoo.server.listen(odooPort, '127.0.0.1', r));
process.env.ODOO_URL = `http://127.0.0.1:${odooPort}`;
process.env.ODOO_DB = 'pixoxiq-test';
process.env.ODOO_API_KEY = ODOO_KEY;
process.env.ODOO_TIMEOUT_MS = '300';
process.env.ODOO_RETRY_DELAY_MS = '10';
process.env.AI_ENCRYPTION_KEY = '33'.repeat(32);
process.env.MONGO_URI = mongoUri;
process.env.JWT_SECRET = 'test-secret-for-appointment-tests-only-0123456789';
process.env.NODE_ENV = 'test';
process.env.APPOINTMENT_TYPE_ID = '5';
process.env.APPOINTMENT_HR_USER_ID = '12';
process.env.APPOINTMENT_CEO_USER_ID = '2';
process.env.APPOINTMENT_RATE_LIMIT_PER_10_MIN = '1000';
process.env.EMAIL_PROVIDER = 'resend';
process.env.RESEND_API_KEY = 're_test_key';
process.env.EMAIL_FROM = 'noreply@example.test';
process.env.SITE_URL = 'https://site.example.test';

// Stubbed email provider: records every email, can be told to fail
const sentEmails = [];
let emailFailures = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://api.resend.com/')) {
    if (emailFailures > 0) {
      emailFailures -= 1;
      return new Response(JSON.stringify({ message: 'temporary failure' }), { status: 500 });
    }
    const body = JSON.parse(init.body);
    sentEmails.push({ to: body.to[0], subject: body.subject, html: body.html });
    return new Response(JSON.stringify({ id: `email-${sentEmails.length}` }), { status: 200 });
  }
  return realFetch(url, init);
};

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Message } = await import('../src/models/Message.js');
const { default: Appointment } = await import('../src/models/Appointment.js');
const { default: Admin } = await import('../src/models/Admin.js');
const { default: OdooConfig } = await import('../src/models/OdooConfig.js');
const { loadOdooConnection } = await import('../src/services/odoo.js');
const { hashToken, newReference } = await import('../src/services/enquiryValidation.js');
const { clearAvailabilityCache, resolvePending, syncAppointmentsFromOdoo } = await import('../src/services/appointments.js');
const { retryFailedNotifications } = await import('../src/services/appointmentNotify.js');
const { clearAppointmentCache } = await import('../src/services/appointmentOdoo.js');
const { zonedToUtc, partsIn, formatLocal, toOdoo, fromOdoo } = await import('../src/services/appointmentTime.js');

// ---------- Helpers ----------

let server;
let baseUrl;
let ipSeq = 0;
const nextIp = () => {
  ipSeq += 1;
  return `10.30.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
};

const IST = 'Asia/Kolkata';

const call = (p, { token, enquiryToken, method = 'GET', body, key } = {}) =>
  fetch(`${baseUrl}/api${p}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(enquiryToken && { 'X-Enquiry-Token': enquiryToken }),
      ...(key && { 'Idempotency-Key': key }),
      ...(body && { 'Content-Type': 'application/json' }),
      'X-Forwarded-For': nextIp(),
    },
    body: body && JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, body: await res.json() }));

const tokenFor = async (role) => {
  const admin = await Admin.create({ name: `${role} user`, email: `${role}-${crypto.randomUUID()}@example.com`, password: 'password123', role });
  return admin.generateToken();
};

let leadSeq = 900;
/** A website enquiry already synced to an Odoo lead; returns { message, token } */
const syncedEnquiry = async (over = {}) => {
  const token = crypto.randomBytes(24).toString('base64url');
  const leadId = (leadSeq += 1);
  fakeOdoo.state.leads.push({ id: leadId, name: `lead ${leadId}`, active: true });
  const message = await Message.create({
    reference: newReference(),
    name: 'Asha Menon',
    email: `asha.${crypto.randomUUID()}@example.com`,
    phone: '+91 98765 43210',
    company: 'Menon Retail',
    interest: 'OEM Manufacturing',
    message: 'We need 5,000 smart kitchen scales.',
    enquiryStatus: 'synced',
    odooId: leadId,
    accessTokenHash: hashToken(token),
    ...over,
  });
  return { message, token, leadId };
};

let adminToken;
let hrToken;
/** Synced enquiry approved for a consultation through the admin API; returns the link token */
const approvedEnquiry = async () => {
  const e = await syncedEnquiry();
  const res = await call(`/messages/${e.message.id}/review`, { token: adminToken, method: 'PATCH', body: { decision: 'approved', meetingEligible: true } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const linkToken = decodeURIComponent(new URL(res.body.bookingLink).hash.replace('#t=', ''));
  return { ...e, linkToken, bookingLink: res.body.bookingLink };
};

const availability = async (e, tok = e.linkToken) => call(`/public/enquiries/${e.message.reference}/appointments/availability`, { enquiryToken: tok });
const allSlots = (data) => data.days.flatMap((d) => d.slots.map((s) => s.start));
const book = (e, start, { key = crypto.randomUUID(), tok = e.linkToken } = {}) =>
  call(`/public/enquiries/${e.message.reference}/appointments`, { method: 'POST', enquiryToken: tok, key, body: { start } });
const eventsFor = (reference) => fakeOdoo.state.events.filter((ev) => ev.name.includes(`[${reference}]`));
const emailsTo = (to) => sentEmails.filter((m) => m.to === to);

/** First free start time offered to this customer */
const firstSlot = async (e, index = 0) => {
  clearAvailabilityCache();
  const res = await availability(e);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const slots = allSlots(res.body.data);
  assert.ok(slots.length > index, 'no free slots');
  return slots[index];
};

/** A confirmed-by-Odoo booking request ("requested") */
const requested = async () => {
  const e = await approvedEnquiry();
  const start = await firstSlot(e);
  const res = await book(e, start);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const appt = await Appointment.findOne({ reference: res.body.data.reference });
  return { e, start, appt };
};

// ---------- Lifecycle ----------

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([Message.init(), Appointment.init()]);
  await OdooConfig.create({ key: 'default' });
  await loadOdooConnection();
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  adminToken = await tokenFor('admin');
  hrToken = await tokenFor('hr');
});

// Each test starts with a free HR calendar
beforeEach(async () => {
  fakeOdoo.state.mode = 'ok';
  fakeOdoo.state.delayMs = 0;
  fakeOdoo.state.delayOnly = null;
  fakeOdoo.state.failEventCreate = false;
  fakeOdoo.state.events.length = 0;
  fakeOdoo.state.bookingLines.length = 0;
  fakeOdoo.state.calendarLeaves.length = 0;
  fakeOdoo.state.hrLeaves.length = 0;
  emailFailures = 0;
  await Appointment.deleteMany({});
  clearAvailabilityCache();
  clearAppointmentCache();
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise((r) => server?.close(r));
  await new Promise((r) => fakeOdoo.server.close(r));
  await mongoose.disconnect();
  if (mongodProc) {
    mongodProc.kill();
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(mongoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Tests ----------

describe('time zones', () => {
  test('Asia/Kolkata wall-clock times convert to and from UTC', () => {
    const start = zonedToUtc(2026, 12, 8, 9.5, IST);
    assert.equal(start.toISOString(), '2026-12-08T04:00:00.000Z');
    assert.equal(zonedToUtc(2026, 12, 9, 0, IST).toISOString(), '2026-12-08T18:30:00.000Z'); // local midnight
    const p = partsIn(new Date('2026-12-08T20:00:00Z'), IST); // 01:30 next day in India
    assert.deepEqual([p.d, p.weekday, p.hours], [9, 3, 1.5]);
    assert.equal(toOdoo(start), '2026-12-08 04:00:00');
    assert.equal(fromOdoo('2026-12-08 04:00:00').toISOString(), start.toISOString());
    assert.match(formatLocal(start, IST), /9:30.*IST/i);
  });
});

describe('customer authorization', () => {
  test('an enquiry that is not approved cannot see slots or book', async () => {
    const e = await syncedEnquiry();
    const state = await call(`/public/enquiries/${e.message.reference}/appointments`, { enquiryToken: e.token });
    assert.equal(state.status, 200);
    assert.equal(state.body.data.eligible, false);
    assert.equal((await availability(e, e.token)).status, 403);
    assert.equal((await book(e, new Date(Date.now() + 3 * 86400000).toISOString(), { tok: e.token })).status, 403);
    // Approved but not marked eligible: still no booking
    await call(`/messages/${e.message.id}/review`, { token: adminToken, method: 'PATCH', body: { decision: 'approved', meetingEligible: false } });
    assert.equal((await availability(e, e.token)).status, 403);
    assert.equal(fakeOdoo.state.events.length, 0);
  });

  test('a wrong token, or another customer\'s token, gets 404 and reveals nothing', async () => {
    const a = await approvedEnquiry();
    const b = await approvedEnquiry();
    assert.equal((await availability(a, 'not-the-token')).status, 404);
    assert.equal((await availability(a, b.linkToken)).status, 404);
    const res = await call(`/public/enquiries/${a.message.reference}/appointments`, { enquiryToken: b.token });
    assert.equal(res.status, 404);
    assert.equal((await book(a, await firstSlot(a), { tok: b.linkToken })).status, 404);
  });

  test('approval issues a personal booking link, emailed to the customer, accepted like the submission token', async () => {
    const e = await approvedEnquiry();
    assert.match(e.bookingLink, /^https:\/\/site\.example\.test\/appointment\?ref=PXQ-/);
    const mail = emailsTo(e.message.email);
    assert.equal(mail.length, 1);
    assert.ok(mail[0].html.includes(e.message.reference));
    const status = await call(`/public/enquiries/${e.message.reference}`, { enquiryToken: e.linkToken });
    assert.equal(status.status, 200);
    assert.equal(status.body.data.status, 'approved');
    assert.equal(status.body.data.booking.eligible, true);
    // The submission token keeps working too
    assert.equal((await availability(e, e.token)).status, 200);
  });

  test('an enquiry not yet in Odoo CRM cannot be approved for a consultation', async () => {
    const e = await syncedEnquiry({ odooId: null, enquiryStatus: 'pending_sync' });
    const res = await call(`/messages/${e.message.id}/review`, { token: adminToken, method: 'PATCH', body: { decision: 'approved', meetingEligible: true } });
    assert.equal(res.status, 409);
  });
});

describe('availability from Odoo', () => {
  test('follows the appointment type: weekdays, 09:00-13:00 / 14:00-18:00 IST, 2.5 h block, 24 h notice, 30 days', async () => {
    const e = await approvedEnquiry();
    const res = await availability(e);
    assert.equal(res.status, 200);
    const data = res.body.data;
    assert.equal(data.timeZone, IST);
    assert.equal(data.meetingMinutes, 60);
    const starts = allSlots(data).map((s) => new Date(s));
    assert.ok(starts.length > 20);
    const now = Date.now();
    for (const s of starts) {
      const p = partsIn(s, IST);
      assert.ok(p.weekday <= 5, `weekend slot ${s.toISOString()}`);
      const endHour = p.hours + 2.5;
      assert.ok((p.hours >= 9 && endHour <= 13) || (p.hours >= 14 && endHour <= 18), `outside hours ${s.toISOString()}`);
      assert.equal((p.hours * 60) % 30, 0);
      assert.ok(s.getTime() >= now + 24 * 3600000 - 5000, 'less than 24 h ahead');
      assert.ok(s.getTime() <= now + 30 * 86400000 + 5000, 'more than 30 days ahead');
    }
    // Labels are local IST times
    const times = new Set(data.days.flatMap((d) => d.slots.map((s) => s.time)));
    for (const t of times) assert.ok(['09:00', '09:30', '10:00', '10:30', '14:00', '14:30', '15:00', '15:30'].includes(t), t);
  });

  test('HR events (also ones made directly in Odoo), time off and public holidays remove overlapping slots', async () => {
    const e = await approvedEnquiry();
    const before = allSlots((await availability(e)).body.data);
    const target = new Date(before[0]);
    const { y, m, d } = partsIn(target, IST);

    // HR busy 10:00-11:00 that day -> every start whose 2.5 h block overlaps it disappears
    fakeOdoo.state.events.push({ id: 7001, name: 'Interview', start: toOdoo(zonedToUtc(y, m, d, 10, IST)), stop: toOdoo(zonedToUtc(y, m, d, 11, IST)), allday: false, show_as: 'busy', partner_ids: [37], user_id: [2, 'CEO'], appointment_status: false, active: true });
    // An event marked "free" and a cancelled appointment do not block
    fakeOdoo.state.events.push({ id: 7002, name: 'FYI', start: toOdoo(zonedToUtc(y, m, d, 14, IST)), stop: toOdoo(zonedToUtc(y, m, d, 18, IST)), allday: false, show_as: 'free', partner_ids: [37], active: true });
    fakeOdoo.state.events.push({ id: 7003, name: 'Old request', start: toOdoo(zonedToUtc(y, m, d, 14, IST)), stop: toOdoo(zonedToUtc(y, m, d, 16.5, IST)), allday: false, show_as: 'busy', partner_ids: [37], appointment_status: 'cancelled', active: true });
    clearAvailabilityCache();
    const dayKey = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const day = (await availability(e)).body.data.days.find((x) => x.date === dayKey);
    assert.deepEqual(day.slots.map((s) => s.time), ['14:00', '14:30', '15:00', '15:30']);

    // A company-wide holiday on the next working day removes the whole day
    const later = new Date(before.find((s) => partsIn(new Date(s), IST).d !== d));
    const lp = partsIn(later, IST);
    fakeOdoo.state.calendarLeaves.push({ id: 8001, name: 'Holiday', date_from: toOdoo(zonedToUtc(lp.y, lp.m, lp.d, 0, IST)), date_to: toOdoo(zonedToUtc(lp.y, lp.m, lp.d, 24, IST)), resource_id: false, calendar_id: false });
    // A holiday on another resource (a machine) does not affect HR
    fakeOdoo.state.calendarLeaves.push({ id: 8002, name: 'Machine service', date_from: toOdoo(zonedToUtc(y, m, d, 0, IST)), date_to: toOdoo(zonedToUtc(y, m, d, 24, IST)), resource_id: [342, 'Assembly Line 1'], calendar_id: [1, 'Standard'] });
    clearAvailabilityCache();
    const days = (await availability(e)).body.data.days;
    const laterKey = `${lp.y}-${String(lp.m).padStart(2, '0')}-${String(lp.d).padStart(2, '0')}`;
    assert.equal(days.find((x) => x.date === laterKey), undefined);
    assert.ok(days.find((x) => x.date === dayKey));
  });

  test('Odoo unreachable: 503 with no slots, never invented ones', async () => {
    const e = await approvedEnquiry();
    fakeOdoo.state.mode = 'down';
    clearAvailabilityCache();
    const res = await availability(e);
    assert.equal(res.status, 503);
    assert.equal(res.body.data, undefined);
    assert.equal(res.body.details.code, 'odoo_unavailable');
  });
});

describe('booking', () => {
  test('creates the Odoo appointment records (event, request status, booking line, CRM link) and notifies HR, CEO and customer once', async () => {
    const e = await approvedEnquiry();
    const start = await firstSlot(e);
    const sentBefore = sentEmails.length;
    const res = await book(e, start);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const view = res.body.data;
    assert.equal(view.status, 'requested');
    assert.match(view.label, /awaiting HR approval/);
    assert.equal(view.start, start);
    assert.equal(view.meetingMinutes, 60);
    assert.equal(new Date(view.end) - new Date(view.start), 60 * 60000);
    assert.ok(!/odoo|calendar\.event|leadId|eventId/i.test(JSON.stringify(res.body)), 'customer answer exposes Odoo details');

    const [ev] = eventsFor(view.reference);
    assert.ok(ev, 'no Odoo event');
    assert.deepEqual(ev.appointment_type_id[0], 5);
    assert.equal(ev.appointment_status, 'request');
    assert.equal(ev.opportunity_id[0], e.leadId);
    assert.equal(ev.user_id[0], 12);
    assert.deepEqual(ev.partner_ids, [37]); // HR attends; the CEO is notified, not invited
    assert.equal(ev.start, toOdoo(new Date(start)));
    assert.equal(fromOdoo(ev.stop) - fromOdoo(ev.start), 2.5 * 3600000); // internal block
    assert.equal(ev.show_as, 'busy');
    const lines = fakeOdoo.state.bookingLines.filter((l) => l.calendar_event_id[0] === ev.id);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].capacity_reserved, 1);
    assert.equal(lines[0].appointment_user_id[0], 12);

    const appt = await Appointment.findOne({ reference: view.reference });
    assert.equal(appt.odooEventId, ev.id);
    assert.equal(appt.verification.bookingLines, 1);
    assert.equal(appt.verification.capacityReserved, 1);
    assert.equal(appt.verification.opportunityLinked, true);
    assert.equal(appt.verification.appointmentTypeLinked, true);

    const mails = sentEmails.slice(sentBefore);
    assert.equal(mails.filter((m) => m.to === 'hr@example.test').length, 1);
    assert.equal(mails.filter((m) => m.to === 'ceo@example.test').length, 1);
    assert.equal(mails.filter((m) => m.to === e.message.email).length, 1);
    assert.ok(mails.find((m) => m.to === 'hr@example.test').html.includes('/appointments?id='));
    assert.ok(!mails.find((m) => m.to === e.message.email).html.includes('/odoo/'));

    // The booked block is no longer offered
    clearAvailabilityCache();
    const other = await approvedEnquiry();
    assert.ok(!allSlots((await availability(other)).body.data).includes(start));
    // Status lookups show it
    const state = await call(`/public/enquiries/${e.message.reference}/appointments`, { enquiryToken: e.linkToken });
    assert.equal(state.body.data.appointment.reference, view.reference);
  });

  test('a time that is not offered by Odoo is refused', async () => {
    const e = await approvedEnquiry();
    const start = new Date(await firstSlot(e));
    const bad = new Date(start.getTime() + 15 * 60000).toISOString(); // not on the 30-minute grid
    assert.equal((await book(e, bad)).status, 409);
    const sunday = (() => {
      const d = new Date(start);
      while (partsIn(d, IST).weekday !== 7) d.setTime(d.getTime() + 86400000);
      return d.toISOString();
    })();
    assert.equal((await book(e, sunday)).status, 409);
    assert.equal(fakeOdoo.state.events.length, 0);
  });

  test('the same request sent twice (retry, double click with one key) creates one booking', async () => {
    const e = await approvedEnquiry();
    const start = await firstSlot(e);
    const key = crypto.randomUUID();
    const [a, b] = await Promise.all([book(e, start, { key }), book(e, start, { key })]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal(a.body.data.reference, b.body.data.reference);
    const again = await book(e, start, { key });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(fakeOdoo.state.events.length, 1);
    // The same key for a different time is refused
    assert.equal((await book(e, await firstSlot(e, 3), { key })).status, 409);
  });

  test('one active booking per enquiry', async () => {
    const e = await approvedEnquiry();
    const [s1, s2] = [await firstSlot(e, 0), await firstSlot(e, 6)];
    const [a, b] = await Promise.all([book(e, s1), book(e, s2)]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(fakeOdoo.state.events.length, 1);
  });

  test('concurrent bookings of the same or overlapping times: exactly one wins, never a double booking', async () => {
    const people = await Promise.all([1, 2, 3, 4].map(() => approvedEnquiry()));
    const start = await firstSlot(people[0]);
    const overlapping = new Date(new Date(start).getTime() + 30 * 60000).toISOString();
    const results = await Promise.all([book(people[0], start), book(people[1], start), book(people[2], overlapping), book(people[3], start)]);
    const codes = results.map((r) => r.status).sort();
    assert.deepEqual(codes, [201, 409, 409, 409], JSON.stringify(results.map((r) => r.body.message)));
    const active = fakeOdoo.state.events.filter((ev) => ev.active !== false && ev.appointment_status !== 'cancelled');
    assert.equal(active.length, 1);
    assert.equal(await Appointment.countDocuments({ status: { $in: ['pending', 'requested', 'confirmed'] } }), 1);
  });

  test('another server booked an overlapping time at the same moment: the later event gives way', async () => {
    const e = await approvedEnquiry();
    const start = await firstSlot(e);
    // Simulate a parallel booking that reaches Odoo after our availability check: the fake
    // inserts an earlier-id event for the same time right before our create is applied.
    const realHandle = fakeOdoo.state;
    const s = new Date(start);
    realHandle.events.push({ id: 1, name: 'Parallel booking', start: toOdoo(s), stop: toOdoo(new Date(s.getTime() + 2.5 * 3600000)), allday: false, show_as: 'busy', partner_ids: [37], appointment_status: 'request', active: false });
    // inactive while availability is read, active once we create ours
    const origPush = realHandle.events.push.bind(realHandle.events);
    realHandle.events.push = (...rows) => {
      realHandle.events[0].active = true;
      return origPush(...rows);
    };
    try {
      const res = await book(e, start);
      assert.equal(res.status, 409);
      assert.equal(res.body.details.code, 'slot_unavailable');
    } finally {
      realHandle.events.push = origPush;
    }
    const ours = fakeOdoo.state.events.find((ev) => ev.id !== 1);
    assert.equal(ours.active, false);
    assert.equal(ours.appointment_status, 'cancelled');
    const appt = await Appointment.findOne({ enquiry: e.message._id });
    assert.equal(appt.status, 'failed');
    assert.equal(appt.slotKey, undefined);
  });

  test('Odoo timeout on create: the lost answer is recovered by finding the booking reference (no second event)', async () => {
    const e = await approvedEnquiry();
    const start = await firstSlot(e);
    fakeOdoo.state.delayMs = 600; // longer than ODOO_TIMEOUT_MS: the create is applied, the answer lost
    fakeOdoo.state.delayOnly = 'calendar.event.create';
    const res = await book(e, start);
    fakeOdoo.state.delayMs = 0;
    fakeOdoo.state.delayOnly = null;
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'requested');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(eventsFor(res.body.data.reference).length, 1);
  });

  test('Odoo slow on create and on lookup: pending, then resolved by the poll without a second event', async () => {
    const e = await approvedEnquiry();
    const start = await firstSlot(e);
    fakeOdoo.state.delayMs = 600;
    fakeOdoo.state.delayOnly = ['calendar.event.create'];
    // Once the create is applied, lookups of events become slow too (the marker search times out)
    const events = fakeOdoo.state.events;
    const origPush = events.push.bind(events);
    events.push = (...rows) => {
      fakeOdoo.state.delayOnly = ['calendar.event.create', 'calendar.event.search_read'];
      return origPush(...rows);
    };
    let res;
    try {
      res = await book(e, start);
    } finally {
      events.push = origPush;
      fakeOdoo.state.delayMs = 0;
      fakeOdoo.state.delayOnly = null;
    }
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'pending');
    assert.match(res.body.data.label, /processed/i);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(eventsFor(res.body.data.reference).length, 1);
    await Appointment.collection.updateOne({ reference: res.body.data.reference }, { $set: { nextResolveAt: new Date(0), createdAt: new Date(Date.now() - 60000) } });
    assert.equal(await resolvePending(), 1);
    const appt = await Appointment.findOne({ reference: res.body.data.reference });
    assert.equal(appt.status, 'requested');
    assert.equal(eventsFor(res.body.data.reference).length, 1);
    assert.equal(emailsTo(e.message.email).filter((m) => m.subject.includes(appt.reference)).length, 1);
  });

  test('Odoo outage on create: nothing is booked, the time is freed and booking can be retried', async () => {
    const e = await approvedEnquiry();
    const start = await firstSlot(e);
    fakeOdoo.state.failEventCreate = true;
    const res = await book(e, start);
    assert.equal(res.status, 503);
    const appt = await Appointment.findOne({ enquiry: e.message._id });
    assert.equal(appt.status, 'failed');
    fakeOdoo.state.failEventCreate = false;
    const retry = await book(e, start);
    assert.equal(retry.status, 201);
    assert.equal(fakeOdoo.state.events.length, 1);
  });
});

describe('HR management', () => {
  test('only HR may act; admins and superadmins can view; other roles cannot reach it', async () => {
    const { appt } = await requested();
    const superToken = await tokenFor('superadmin');
    const salesToken = await tokenFor('sales');
    assert.equal((await call('/appointments', { token: adminToken })).status, 200);
    assert.equal((await call(`/appointments/${appt.id}`, { token: superToken })).status, 200);
    assert.equal((await call('/appointments', { token: salesToken })).status, 403);
    assert.equal((await call('/appointments')).status, 401);
    assert.equal((await call(`/appointments/${appt.id}/approve`, { token: adminToken, method: 'POST' })).status, 403);
    assert.equal((await call(`/appointments/${appt.id}/approve`, { token: superToken, method: 'POST' })).status, 403);
    // HR cannot reach other admin areas
    assert.equal((await call('/messages', { token: hrToken })).status, 403);
  });

  test('HR sees website enquiries and approves them for a consultation; others cannot', async () => {
    const e = await syncedEnquiry();
    const list = await call(`/appointments/enquiries?q=${e.message.reference}`, { token: hrToken });
    assert.equal(list.status, 200);
    assert.equal(list.body.data.length, 1);
    const row = list.body.data[0];
    assert.equal(row.reference, e.message.reference);
    assert.equal(row.synced, true);
    assert.equal(row.odooId, undefined);
    assert.equal(row.accessTokenHash, undefined);
    assert.equal(row.appointment, null);
    const salesToken = await tokenFor('sales');
    assert.equal((await call('/appointments/enquiries', { token: salesToken })).status, 403);
    assert.equal((await call(`/appointments/enquiries/${e.message.id}/review`, { token: adminToken, method: 'PATCH', body: { decision: 'approved', meetingEligible: true } })).status, 403);
    const res = await call(`/appointments/enquiries/${e.message.id}/review`, { token: hrToken, method: 'PATCH', body: { decision: 'approved', meetingEligible: true } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.bookingLink, /\/appointment\?ref=/);
    const after = await call(`/appointments/enquiries?review=approved&q=${e.message.reference}`, { token: hrToken });
    assert.equal(after.body.data[0].review.meetingEligible, true);
  });

  test('list: search and filter by status, customer, enquiry reference and date', async () => {
    const { e, appt } = await requested();
    const byStatus = await call('/appointments?status=requested', { token: hrToken });
    assert.equal(byStatus.body.data.length, 1);
    assert.equal(byStatus.body.counts.requested, 1);
    assert.equal((await call(`/appointments?q=${e.message.reference}`, { token: hrToken })).body.data.length, 1);
    assert.equal((await call('/appointments?q=asha', { token: hrToken })).body.data.length, 1);
    assert.equal((await call('/appointments?q=nobody-like-this', { token: hrToken })).body.data.length, 0);
    const from = new Date(appt.start.getTime() + 86400000).toISOString();
    assert.equal((await call(`/appointments?from=${from}`, { token: hrToken })).body.data.length, 0);
    const detail = await call(`/appointments/${appt.id}`, { token: hrToken });
    assert.equal(detail.body.enquiry.reference, e.message.reference);
    assert.ok(detail.body.data.odooEventUrl.includes('/odoo/calendar.event/'));
    assert.ok(detail.body.data.history.length >= 2);
  });

  test('approve: Odoo "booked", customer sees Confirmed, customer and CEO notified', async () => {
    const { e, appt } = await requested();
    const res = await call(`/appointments/${appt.id}/approve`, { token: hrToken, method: 'POST' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'confirmed');
    assert.equal(fakeOdoo.state.events.find((ev) => ev.id === appt.odooEventId).appointment_status, 'booked');
    const state = await call(`/public/enquiries/${e.message.reference}/appointments`, { enquiryToken: e.linkToken });
    assert.equal(state.body.data.appointment.status, 'confirmed');
    assert.equal(emailsTo(e.message.email).filter((m) => /confirmed/i.test(m.subject)).length, 1);
    assert.equal(emailsTo('ceo@example.test').filter((m) => /confirmed/i.test(m.subject)).length >= 1, true);
    // Approving twice is refused, no second notification
    assert.equal((await call(`/appointments/${appt.id}/approve`, { token: hrToken, method: 'POST' })).status, 409);
    assert.equal(emailsTo(e.message.email).filter((m) => /confirmed/i.test(m.subject)).length, 1);
  });

  test('reject needs a reason, archives the Odoo event, frees the time and tells the customer why', async () => {
    const { e, start, appt } = await requested();
    assert.equal((await call(`/appointments/${appt.id}/reject`, { token: hrToken, method: 'POST', body: {} })).status, 400);
    const res = await call(`/appointments/${appt.id}/reject`, { token: hrToken, method: 'POST', body: { reason: 'Not a fit for a meeting yet' } });
    assert.equal(res.status, 200);
    const ev = fakeOdoo.state.events.find((x) => x.id === appt.odooEventId);
    assert.equal(ev.appointment_status, 'cancelled');
    assert.equal(ev.active, false);
    const state = await call(`/public/enquiries/${e.message.reference}/appointments`, { enquiryToken: e.linkToken });
    assert.equal(state.body.data.appointment.status, 'rejected');
    assert.equal(state.body.data.appointment.reason, 'Not a fit for a meeting yet');
    assert.ok(emailsTo(e.message.email).some((m) => /could not be accepted/i.test(m.subject) && m.html.includes('Not a fit')));
    clearAvailabilityCache();
    assert.ok(allSlots((await availability(e)).body.data).includes(start));
    // The customer may request another time
    assert.equal((await book(e, start)).status, 201);
  });

  test('reschedule: only to times Odoo offers, moves the Odoo event, customer and CEO notified once', async () => {
    const { e, appt } = await requested();
    const options = await call(`/appointments/${appt.id}/availability`, { token: hrToken });
    assert.equal(options.status, 200);
    const all = allSlots(options.body.data);
    assert.ok(all.includes(appt.start.toISOString()), 'own time is offered when rescheduling');
    const target = all.find((s) => new Date(s) - appt.start >= 86400000);
    assert.equal((await call(`/appointments/${appt.id}/reschedule`, { token: hrToken, method: 'POST', body: { start: '2020-01-01T04:00:00Z' } })).status, 409);
    const res = await call(`/appointments/${appt.id}/reschedule`, { token: hrToken, method: 'POST', body: { start: target, reason: 'HR travelling' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const ev = fakeOdoo.state.events.find((x) => x.id === appt.odooEventId);
    assert.equal(ev.start, toOdoo(new Date(target)));
    assert.equal(fromOdoo(ev.stop) - fromOdoo(ev.start), 2.5 * 3600000);
    const state = await call(`/public/enquiries/${e.message.reference}/appointments`, { enquiryToken: e.linkToken });
    assert.equal(state.body.data.appointment.start, target);
    assert.equal(state.body.data.appointment.rescheduled, true);
    assert.equal(emailsTo(e.message.email).filter((m) => /time has changed/i.test(m.subject)).length, 1);
    // The poll sees the same time in Odoo: no second notification
    await syncAppointmentsFromOdoo();
    assert.equal(emailsTo(e.message.email).filter((m) => /time has changed/i.test(m.subject)).length, 1);
  });

  test('cancel a confirmed appointment with a reason', async () => {
    const { e, appt } = await requested();
    await call(`/appointments/${appt.id}/approve`, { token: hrToken, method: 'POST' });
    assert.equal((await call(`/appointments/${appt.id}/cancel`, { token: hrToken, method: 'POST', body: { reason: 'x' } })).status, 400);
    const res = await call(`/appointments/${appt.id}/cancel`, { token: hrToken, method: 'POST', body: { reason: 'Customer asked to cancel' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'cancelled');
    assert.equal(fakeOdoo.state.events.find((x) => x.id === appt.odooEventId).active, false);
    assert.ok(emailsTo(e.message.email).some((m) => /cancelled/i.test(m.subject)));
    assert.ok(emailsTo('ceo@example.test').some((m) => /cancelled/i.test(m.subject)));
  });
});

describe('Odoo stays the source of truth', () => {
  test('changes HR makes directly in Odoo (approve, move, delete) reach the booking and the customer', async () => {
    const one = await requested();
    const ev1 = fakeOdoo.state.events.find((x) => x.id === one.appt.odooEventId);
    ev1.appointment_status = 'booked';
    const moved = new Date(one.appt.start.getTime() + 86400000);
    ev1.start = toOdoo(moved);
    ev1.stop = toOdoo(new Date(moved.getTime() + 2.5 * 3600000));
    const r1 = await syncAppointmentsFromOdoo();
    assert.equal(r1.changed, 1);
    let appt = await Appointment.findById(one.appt._id);
    assert.equal(appt.status, 'confirmed');
    assert.equal(appt.start.toISOString(), moved.toISOString());
    assert.ok(emailsTo(one.e.message.email).some((m) => /confirmed/i.test(m.subject)));
    assert.ok(emailsTo(one.e.message.email).some((m) => /time has changed/i.test(m.subject)));
    // Running the poll again changes and sends nothing
    const count = sentEmails.length;
    assert.equal((await syncAppointmentsFromOdoo()).changed, 0);
    assert.equal(sentEmails.length, count);

    // Event deleted in Odoo -> cancelled
    fakeOdoo.state.events.splice(fakeOdoo.state.events.indexOf(ev1), 1);
    await syncAppointmentsFromOdoo();
    appt = await Appointment.findById(one.appt._id);
    assert.equal(appt.status, 'cancelled');
    assert.equal(appt.activeKey, undefined);
    assert.ok(emailsTo(one.e.message.email).some((m) => /cancelled/i.test(m.subject)));
  });

  test('a failed notification is retried later and sent once', async () => {
    const e = await approvedEnquiry();
    const start = await firstSlot(e);
    emailFailures = 1; // the HR email (first) fails
    const res = await book(e, start);
    assert.equal(res.status, 201);
    let appt = await Appointment.findOne({ reference: res.body.data.reference });
    const hr = appt.notifications.find((n) => n.key === 'requested:hr');
    assert.equal(hr.status, 'failed');
    assert.equal(await retryFailedNotifications(), 1);
    appt = await Appointment.findById(appt._id);
    assert.equal(appt.notifications.find((n) => n.key === 'requested:hr').status, 'sent');
    assert.equal(await retryFailedNotifications(), 0);
    assert.equal(emailsTo('hr@example.test').filter((m) => m.subject.includes('New consultation request')).length >= 1, true);
  });
});
