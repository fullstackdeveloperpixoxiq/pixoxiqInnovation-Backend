import crypto from 'crypto';
import env from '../config/env.js';
import ProductionAlert from '../models/ProductionAlert.js';
import ProductionAudit from '../models/ProductionAudit.js';
import ProductionEmployee from '../models/ProductionEmployee.js';
import ProductionEntry from '../models/ProductionEntry.js';
import ProductionMonitor from '../models/ProductionMonitor.js';
import ProductionSettings from '../models/ProductionSettings.js';
import { escapeHtml, isEmailConfigured, sendEmail } from './emailService.js';
import { isOdooEnabled, odooCall } from './odoo.js';
import { audit, openWorkorders, reportedTotals, safeError, slotOf } from './production.js';

// Production monitoring: which employees who are at work now have not reported a quantity for the
// work orders assigned to them?
//
//  Read:  hr.attendance (who is checked in; READ ONLY, nothing is ever written to it),
//         mrp.workorder.employee_assigned_ids (the only assignment used: a work center's "employees
//         with access" is a permission, not an assignment), hr.employee, res.users.
//  Write: alerts in MongoDB only.
//
// Every Odoo read of a cycle must succeed before an alert is touched. When one fails, alerts stay
// as they are, announcements stop once the data is too old, and the dashboard shows the failure.

const MINUTE = 60 * 1000;
const LEASE_MS = 5 * MINUTE;
// An attendance still open after this long is a forgotten check-out, not a person at work
const MAX_ATTENDANCE_MS = 16 * 60 * MINUTE;
const MAX_NOTIFY_ATTEMPTS = 10;
const MAX_VOICE_FAILURES = 5;
const m2o = (v) => (Array.isArray(v) ? { id: v[0], name: v[1] } : { id: null, name: '' });
const odooDate = (d) => d.toISOString().replace('T', ' ').slice(0, 19);
const fromOdooDate = (s) => (s ? new Date(`${String(s).replace(' ', 'T')}Z`) : null);
const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// ---------- Shifts ----------

/** The shift running at `now` (factory time zone) or null. End at or before start = ends the next day. */
export const periodAt = (now, shifts) => {
  const { hourKey, hourStart } = slotOf(now);
  const hour = Number(hourKey.slice(11));
  // shortcut: assumes no clock change during a shift (none in India), use a date library if the time zone changes
  const midnight = hourStart.getTime() - hour * 60 * MINUTE;
  const minute = (now.getTime() - midnight) / MINUTE;
  for (const s of shifts) {
    const from = minutesOf(s.start);
    const to = minutesOf(s.end) + (minutesOf(s.end) <= from ? 1440 : 0);
    for (const offset of [0, -1440]) {
      if (minute < from + offset || minute >= to + offset) continue;
      const start = new Date(midnight + (from + offset) * MINUTE);
      const { day } = slotOf(start);
      return { key: `${day}|${s.name}`, day, shift: s.name, start, end: new Date(midnight + (to + offset) * MINUTE) };
    }
  }
  return null;
};

// ---------- Odoo reads ----------

/**
 * Attendance per employee: present | left | unclear. An employee who is not in the map is absent.
 * The latest record decides, so several records in a day and shifts over midnight both work.
 */
export const readAttendance = async (now, since) => {
  const rows = await odooCall('hr.attendance', 'search_read', {
    domain: ['|', ['check_out', '=', false], ['check_out', '>=', odooDate(since)]],
    fields: ['employee_id', 'check_in', 'check_out'],
  });
  const result = new Map();
  for (const row of rows) {
    const { id, name } = m2o(row.employee_id);
    if (!id) continue;
    const checkIn = fromOdooDate(row.check_in);
    const checkOut = fromOdooDate(row.check_out);
    const valid = checkIn && checkIn <= now && (!checkOut || checkOut >= checkIn);
    const previous = result.get(id);
    if (previous?.checkIn && (!valid || previous.checkIn > checkIn)) continue;
    let state = 'unclear';
    if (valid && checkOut && checkOut <= now) state = 'left';
    else if (valid && now - checkIn < MAX_ATTENDANCE_MS) state = 'present';
    result.set(id, { state, name, checkIn: valid ? checkIn : null, checkOut });
  }
  return result;
};

/** Everything one cycle needs. Throws when any part cannot be read. */
const collect = async (now, period, settings) => {
  const [workorders, attendance] = await Promise.all([openWorkorders(), readAttendance(now, period.start)]);
  const ids = [...new Set([...attendance.keys(), ...workorders.flatMap((w) => w.assignedEmployeeIds)])];
  const [people, kiosk] = await Promise.all([
    ids.length ? odooCall('hr.employee', 'search_read', { domain: [['id', 'in', ids]], fields: ['name', 'barcode', 'active'], context: { active_test: false } }) : [],
    ProductionEmployee.find({ odooEmployeeId: { $in: ids } }).select('odooEmployeeId kioskEnabled').lean(),
  ]);
  const kioskOn = new Set(kiosk.filter((e) => e.kioskEnabled).map((e) => e.odooEmployeeId));
  // Our own reports last, so one that arrives while Odoo answers still counts
  const [entries, totals] = await Promise.all([
    ProductionEntry.find({ odooEmployeeId: { $in: ids }, status: { $ne: 'voided' }, periodEnd: { $gte: period.start, $lte: now } }).select('odooEmployeeId workorderId productId quantity createdAt').lean(),
    reportedTotals(workorders.map((w) => w.workorderId)),
  ]);

  const rows = [];
  for (const person of people.filter((p) => p.active !== false)) {
    const at = attendance.get(person.id);
    const base = {
      odooEmployeeId: person.id,
      employeeName: person.name,
      badge: person.barcode || '',
      attendance: at?.state || 'absent',
      checkIn: at?.checkIn || null,
      kioskEnabled: kioskOn.has(person.id),
    };
    const assigned = workorders.filter((w) => w.assignedEmployeeIds.includes(person.id));
    if (!assigned.length) {
      rows.push({ ...base, status: base.attendance === 'present' ? 'no_assignment' : base.attendance });
      continue;
    }
    for (const w of assigned) {
      const mine = entries.filter((e) => e.odooEmployeeId === person.id && e.workorderId === w.workorderId && e.productId === w.product.id);
      const reportedOnOrder = totals.get(w.workorderId) || 0;
      const dueAt = at?.checkIn && new Date(Math.max(period.start, at.checkIn) + settings.monitor.graceMinutes * MINUTE);
      let status = 'pending';
      if (base.attendance !== 'present') status = base.attendance;
      else if (mine.length) status = 'complete';
      // The kiosk accepts no more than the target, so nothing can be reported any more
      else if (reportedOnOrder >= w.qtyToProduce) status = 'target_reached';
      else if (period.outside || now < dueAt) status = 'not_due';
      rows.push({
        ...base,
        status,
        dueAt,
        workorderId: w.workorderId,
        workorderName: w.workorderName,
        productionName: w.production.name,
        productId: w.product.id,
        productName: w.product.name,
        uom: w.uom,
        target: w.qtyToProduce,
        reportedOnOrder,
        // null = nothing reported, 0 = the employee reported zero
        quantity: mine.length ? mine.reduce((s, e) => s + e.quantity, 0) : null,
      });
    }
  }
  const orders = workorders.map((w) => ({
    workorderId: w.workorderId,
    workorderName: w.workorderName,
    productionName: w.production.name,
    productName: w.product.name,
    workcenterName: w.workcenter.name,
    uom: w.uom,
    target: w.qtyToProduce,
    reported: totals.get(w.workorderId) || 0,
    assigned: w.assignedEmployeeIds.length,
  }));
  return { rows, orders, present: [...attendance.values()].filter((a) => a.state === 'present').length };
};

// ---------- Alerts ----------

const alertAudit = (action, alert, more = {}) =>
  audit({ action, detail: `${alert.employeeName}: ${alert.productName}, ${alert.productionName} ${alert.workorderName} (${alert.periodKey})`.slice(0, 500), ...more });

const resolve = async (alert, quantity) => {
  const { modifiedCount } = await ProductionAlert.updateOne(
    { _id: alert._id, status: 'open' },
    { $set: { status: 'resolved', closeReason: '', quantity, resolvedAt: new Date(), 'voice.token': null } }
  );
  if (modifiedCount) await alertAudit('alert_resolved', alert);
};

/** Reported quantity for an alert since its shift started, or null when there is no report */
const reportedFor = async (alert) => {
  const entries = await ProductionEntry.find({
    odooEmployeeId: alert.odooEmployeeId, workorderId: alert.workorderId, productId: alert.productId, status: { $ne: 'voided' }, periodEnd: { $gte: alert.periodStart },
  }).select('quantity').lean();
  return entries.length ? entries.reduce((s, e) => s + e.quantity, 0) : null;
};

/** Called for every saved report. Never throws: an alert problem must not affect the report. */
export const resolveForEntry = async (entry) => {
  try {
    const alerts = await ProductionAlert.find({ status: 'open', odooEmployeeId: entry.odooEmployeeId, workorderId: entry.workorderId, productId: entry.productId, periodStart: { $lte: entry.periodEnd } });
    for (const alert of alerts) await resolve(alert, await reportedFor(alert));
  } catch (err) {
    console.error('[monitor] alert not resolved, the next check will do it:', err.message);
  }
};

const updateAlerts = async (now, period, rows) => {
  await ProductionAlert.updateMany({ status: 'open', periodKey: { $ne: period.key } }, { $set: { status: 'missed', 'voice.token': null } });
  if (period.outside) return;
  const keyOf = (r) => `${period.key}|${r.odooEmployeeId}|${r.workorderId}`;
  const byKey = new Map(rows.filter((r) => r.workorderId).map((r) => [keyOf(r), r]));

  for (const [key, r] of byKey) {
    if (r.status !== 'pending') continue;
    const details = {
      employeeName: r.employeeName, badge: r.badge, workorderName: r.workorderName, productionName: r.productionName, productId: r.productId, productName: r.productName, uom: r.uom, target: r.target,
    };
    const { upsertedCount } = await ProductionAlert.updateOne(
      { key },
      { $set: details, $setOnInsert: { periodKey: period.key, day: period.day, shift: period.shift, periodStart: period.start, odooEmployeeId: r.odooEmployeeId, workorderId: r.workorderId, 'voice.nextAt': now } },
      { upsert: true }
    );
    const label = { ...details, periodKey: period.key };
    if (upsertedCount) await alertAudit('alert_created', label);
    else {
      // The report was cancelled, or the employee came back
      const { modifiedCount } = await ProductionAlert.updateOne({ key, status: { $ne: 'open' } }, { $set: { status: 'open', closeReason: '', quantity: null, resolvedAt: null, 'voice.nextAt': now } });
      if (modifiedCount) await alertAudit('alert_reopened', label);
    }
  }

  for (const alert of await ProductionAlert.find({ status: 'open', periodKey: period.key })) {
    const row = byKey.get(alert.key);
    if (row?.status === 'pending') continue;
    if (row?.status === 'complete') {
      await resolve(alert, row.quantity);
      continue;
    }
    const closeReason = row?.status || 'assignment_ended'; // reassigned, finished or cancelled in Odoo
    await ProductionAlert.updateOne({ _id: alert._id, status: 'open' }, { $set: { status: 'closed', closeReason, 'voice.token': null } });
    await alertAudit('alert_closed', alert, { outcome: closeReason });
  }
};

// ---------- Manager notifications ----------

/** Odoo users a manager can be chosen from (internal users only) */
export const listOdooManagers = async (ids) => {
  const users = await odooCall('res.users', 'search_read', { domain: [['share', '=', false], ...(ids ? [['id', 'in', ids]] : [])], fields: ['name', 'email', 'login'] });
  return users.map((u) => ({ id: u.id, name: u.name, email: [u.email, u.login].find((v) => /^\S+@\S+\.\S+$/.test(v || '')) || '' }));
};

const compose = (alerts) => {
  const time = (d) => new Intl.DateTimeFormat('en-IN', { timeZone: env.production.timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(d);
  const cards = alerts.map((a) => [
    ['Employee', `${a.employeeName} (ID ${a.badge || `Odoo ${a.odooEmployeeId}`})`],
    ['Product', a.productName],
    ['Work order', `${a.productionName} · ${a.workorderName} (#${a.workorderId})`],
    ['Attendance', 'Present (checked in in Odoo)'],
    ['Reporting date', `${a.day}${a.shift ? `, ${a.shift} shift` : ''}`],
    ['Target of the work order', a.target ? `${a.target} ${a.uom}` : 'Not set'],
    ['Quantity entered', 'None'],
    ['Status', 'Production report missing'],
    ['Alert created', time(a.createdAt)],
  ]);
  const link = `${env.adminUrl}/production?tab=monitoring`;
  const subject = `Missing production report${alerts.length === 1 ? `: ${alerts[0].employeeName}` : `s: ${alerts.length}`}`.replace(/[\r\n]+/g, ' ');
  return {
    subject,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px"><h2>Production quantity not entered</h2>${cards
      .map((rows) => `<table style="border-collapse:collapse;margin:0 0 20px">${rows.map(([k, v]) => `<tr><td style="padding:3px 12px 3px 0;color:#555">${k}</td><td><b>${escapeHtml(v)}</b></td></tr>`).join('')}</table>`)
      .join('')}<p><a href="${escapeHtml(link)}">Open production monitoring</a></p></div>`,
    text: `${cards.map((rows) => rows.map(([k, v]) => `${k}: ${v}`).join('\n')).join('\n\n')}\n\n${link}`,
  };
};

/** One email per manager with all new alerts. Failed ones are tried again in the next cycles. */
const notifyManagers = async (period, { managerUserIds }) => {
  if (period.outside || !managerUserIds.length || !isEmailConfigured()) return;
  const alerts = [];
  for (const alert of await ProductionAlert.find({ status: 'open', periodKey: period.key, 'notify.status': 'pending' })) {
    const quantity = await reportedFor(alert);
    if (quantity === null) alerts.push(alert);
    else await resolve(alert, quantity);
  }
  if (!alerts.length) return;
  let error = '';
  try {
    const managers = await listOdooManagers(managerUserIds);
    if (managers.length < managerUserIds.length) error = 'A chosen manager no longer exists in Odoo';
    for (const user of managers) {
      const mine = alerts.filter((a) => !a.notify.sentTo.includes(user.id));
      if (!mine.length) continue;
      try {
        if (!user.email) throw new Error(`${user.name} has no email address in Odoo`);
        await sendEmail({ to: user.email, ...compose(mine) });
        await ProductionAlert.updateMany({ _id: { $in: mine.map((a) => a._id) } }, { $addToSet: { 'notify.sentTo': user.id } });
        for (const a of mine) await alertAudit('alert_notified', a, { odooId: user.id });
      } catch (err) {
        error = safeError(err).slice(0, 300);
      }
    }
  } catch (err) {
    error = safeError(err).slice(0, 300);
  }
  const ids = alerts.map((a) => a._id);
  if (!error) await ProductionAlert.updateMany({ _id: { $in: ids } }, { $set: { 'notify.status': 'sent', 'notify.sentAt': new Date(), 'notify.lastError': '' } });
  else {
    console.error('[monitor] manager notification failed:', error);
    await ProductionAlert.updateMany({ _id: { $in: ids } }, { $inc: { 'notify.attempts': 1 }, $set: { 'notify.lastError': error } });
    const { modifiedCount } = await ProductionAlert.updateMany({ _id: { $in: ids }, 'notify.attempts': { $gte: MAX_NOTIFY_ATTEMPTS } }, { $set: { 'notify.status': 'failed' } });
    if (modifiedCount) await audit({ action: 'alert_notified', outcome: 'failed', detail: `${modifiedCount} alert(s): ${error}` });
  }
};

// ---------- Cycle ----------

const claimCycle = async (now) => {
  try {
    return await ProductionMonitor.findOneAndUpdate(
      { key: 'default', $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] },
      { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS), lastAttemptAt: now } },
      { upsert: true, new: true }
    );
  } catch (err) {
    if (err.code === 11000) return null; // another server or request is running it
    throw err;
  }
};

/**
 * One monitoring cycle. Never throws for Odoo problems: returns { ok, error }.
 * While monitoring is turned off it only refreshes the overview (no alerts, voice or email).
 */
export const runMonitor = async ({ now = new Date() } = {}) => {
  const state = await claimCycle(now);
  if (!state) return { ok: false, busy: true };
  const done = { leaseUntil: null };
  try {
    if (!isOdooEnabled()) throw new Error('Odoo is not configured');
    const settings = await ProductionSettings.get();
    // Outside the shifts: show today's overview, raise nothing
    const { day, hourKey, hourStart } = slotOf(now);
    const period = periodAt(now, settings.monitor.shifts) || { key: `${day}|`, day, shift: '', start: new Date(hourStart - Number(hourKey.slice(11)) * 60 * MINUTE), outside: true };
    const data = await collect(now, period, settings);
    if (settings.monitor.enabled) {
      await updateAlerts(now, period, data.rows);
      await notifyManagers(period, settings.monitor);
    }
    Object.assign(done, { lastSuccessAt: now, lastError: '', snapshot: { ...data, period } });
    return { ok: true };
  } catch (err) {
    done.lastError = safeError(err);
    console.error('[monitor] cycle failed, no alerts were changed from it:', done.lastError);
    if (!state.lastError) await audit({ action: 'monitor_failed', outcome: 'failed', detail: done.lastError });
    return { ok: false, error: done.lastError };
  } finally {
    await ProductionMonitor.updateOne({ key: 'default' }, { $set: done });
  }
};

const isStale = (state, settings, now) => !state?.lastSuccessAt || now - state.lastSuccessAt > (2 * settings.monitor.intervalMinutes + 1) * MINUTE;

/** Runs a cycle when the last one is older than `maxAgeMs` (scheduler, and a kiosk being opened) */
export const runMonitorIfDue = async (maxAgeMs) => {
  const settings = await ProductionSettings.get();
  if (!settings.monitor.enabled) return;
  const state = await ProductionMonitor.findOne({ key: 'default' }).select('lastAttemptAt').lean();
  if (!state?.lastAttemptAt || Date.now() - state.lastAttemptAt >= (maxAgeMs ?? settings.monitor.intervalMinutes * MINUTE)) await runMonitor();
};

export const startProductionMonitor = () => {
  setInterval(() => runMonitorIfDue().catch((err) => console.error('[monitor] failed:', err.message)), 30 * 1000).unref();
};

// ---------- Voice announcements ----------
// This is the one queue for all tablets. A tablet takes one alert at a time and the reminder is
// counted when it is taken, so two tablets, or a tablet that loses its connection while speaking,
// can never announce the same reminder twice.

// Odoo names products "[CODE] Name"; the code is not worth reading out
const spoken = (name) => String(name).replace(/^\s*\[[^\]]*\]\s*/, '').trim();

export const nextAnnouncement = async (deviceId, { now = new Date() } = {}) => {
  const settings = await ProductionSettings.get();
  const { monitor, voice } = settings;
  const period = periodAt(now, monitor.shifts);
  if (!monitor.enabled || !voice.enabled || !period) return null;
  if (isStale(await ProductionMonitor.findOne({ key: 'default' }).lean(), settings, now)) return null;
  for (;;) {
    const token = crypto.randomBytes(16).toString('hex');
    const alert = await ProductionAlert.findOneAndUpdate(
      { status: 'open', periodKey: period.key, 'voice.nextAt': { $lte: now }, 'voice.count': { $lt: voice.maxRepeats } },
      { $inc: { 'voice.count': 1 }, $set: { 'voice.nextAt': new Date(now.getTime() + voice.repeatMinutes * MINUTE), 'voice.token': token, 'voice.device': deviceId } },
      { new: true, sort: { 'voice.nextAt': 1, _id: 1 } }
    );
    if (!alert) return null;
    const quantity = await reportedFor(alert);
    if (quantity !== null) {
      await resolve(alert, quantity);
      continue;
    }
    const words = { employee: alert.employeeName, product: spoken(alert.productName) };
    return { id: alert.id, token, volume: voice.volume / 100, lang: voice.lang, text: voice.template.replace(/\{(employee|product)\}/g, (_, k) => words[k]) };
  }
};

/** The tablet says whether it was really spoken. Not spoken = tried again soon, on any tablet. */
export const finishAnnouncement = async (deviceId, id, { token, spoken: done, reason }) => {
  const filter = { _id: id, 'voice.token': String(token || 'none'), 'voice.device': deviceId };
  if (done === true) {
    const alert = await ProductionAlert.findOneAndUpdate(filter, { $set: { 'voice.token': null, 'voice.lastSpokenAt': new Date(), 'voice.failures': 0 } });
    if (alert) await alertAudit('alert_announced', alert, { device: deviceId });
    return Boolean(alert);
  }
  const interrupted = reason === 'interrupted'; // an employee started to use the tablet
  const alert = await ProductionAlert.findOne(filter);
  if (!alert) return false;
  const retry = interrupted || alert.voice.failures + 1 < MAX_VOICE_FAILURES;
  await ProductionAlert.updateOne(filter, {
    $set: { 'voice.token': null, ...(retry && { 'voice.nextAt': new Date(Date.now() + MINUTE) }) },
    $inc: { ...(retry && { 'voice.count': -1 }), ...(!interrupted && { 'voice.failures': 1 }) },
  });
  if (!interrupted) await alertAudit('alert_announced', alert, { device: deviceId, outcome: 'failed' });
  return true;
};

// ---------- Dashboard ----------

export const monitorView = async (day, { now = new Date() } = {}) => {
  const settings = await ProductionSettings.get();
  const state = await ProductionMonitor.findOne({ key: 'default' }).lean();
  const snapshot = state?.snapshot;
  const period = periodAt(now, settings.monitor.shifts);
  // A night shift belongs to the day it started
  const currentDay = period?.day || slotOf(now).day;
  const shownDay = day || currentDay;
  const live = shownDay === currentDay && snapshot?.period.day === currentDay;
  const alerts = await ProductionAlert.find({ day: shownDay }).sort('-createdAt').limit(500).populate('voice.device', 'name').lean();
  const resolved = new Set(alerts.filter((a) => a.status === 'resolved').map((a) => a.key));
  return {
    day: shownDay,
    currentDay,
    enabled: settings.monitor.enabled,
    voiceEnabled: settings.voice.enabled,
    managersChosen: settings.monitor.managerUserIds.length,
    emailConfigured: isEmailConfigured(),
    inShift: period?.shift || '',
    lastSuccessAt: state?.lastSuccessAt || null,
    lastError: state?.lastError || '',
    stale: isStale(state, settings, now),
    present: live ? snapshot.present : null,
    rows: live ? snapshot.rows.map((r) => (r.status === 'complete' && resolved.has(`${snapshot.period.key}|${r.odooEmployeeId}|${r.workorderId}`) ? { ...r, status: 'resolved' } : r)) : [],
    orders: live ? snapshot.orders : [],
    alerts: alerts.map(({ _id, __v, key, voice, notify, ...a }) => ({
      id: String(_id),
      ...a,
      announced: voice.count,
      lastSpokenAt: voice.lastSpokenAt || null,
      tablet: voice.device?.name || '',
      notified: notify.status,
      notifiedAt: notify.sentAt || null,
      notifyError: notify.lastError,
    })),
  };
};

export const openAlertCount = async () => {
  const settings = await ProductionSettings.get();
  const period = settings.monitor.enabled && periodAt(new Date(), settings.monitor.shifts);
  return period ? ProductionAlert.countDocuments({ status: 'open', periodKey: period.key }) : 0;
};

export const alertHistory = () =>
  ProductionAudit.find({ action: /^(alert|monitor)_/ }).sort('-createdAt').limit(200).populate('device', 'name');
