// Integration tests for production monitoring: Odoo attendance + assignments vs. kiosk reports ->
// alerts, spoken reminders and manager emails.
//
// Real Express app, throwaway MongoDB, fake Odoo. No email leaves the computer: calls to the email
// provider are caught below. Never touches a real Odoo or the .env database.

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-monitor-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_monitor_test`;
}

const ODOO_KEY = 'test-odoo-monitor-key-0123456789';
const fakeOdoo = createFakeOdoo({ apiKey: ODOO_KEY, db: 'pixoxiq-test' });
const odooPort = await freePort();
await new Promise((r) => fakeOdoo.server.listen(odooPort, '127.0.0.1', r));
Object.assign(process.env, {
  ODOO_URL: `http://127.0.0.1:${odooPort}`,
  ODOO_DB: 'pixoxiq-test',
  ODOO_API_KEY: ODOO_KEY,
  ODOO_TIMEOUT_MS: '300',
  ODOO_RETRY_DELAY_MS: '10',
  AI_ENCRYPTION_KEY: '33'.repeat(32),
  MONGO_URI: mongoUri,
  JWT_SECRET: 'test-secret-for-monitor-tests-0123456789',
  NODE_ENV: 'test',
  PRODUCTION_TIME_ZONE: 'Asia/Kolkata',
  EMAIL_PROVIDER: 'brevo',
  BREVO_API_KEY: 'not-a-real-key',
  EMAIL_FROM: 'kiosk@example.test',
});

const emails = [];
let emailDown = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const { hostname } = new URL(url);
  if (hostname === '127.0.0.1') return realFetch(url, options);
  assert.equal(hostname, 'api.brevo.com', `unexpected request to ${hostname}`);
  if (emailDown) return new Response('{"message":"down"}', { status: 503 });
  emails.push(JSON.parse(options.body));
  return new Response('{}', { status: 201 });
};

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Admin } = await import('../src/models/Admin.js');
const { default: OdooConfig } = await import('../src/models/OdooConfig.js');
const { default: ProductionAlert } = await import('../src/models/ProductionAlert.js');
const { default: ProductionAudit } = await import('../src/models/ProductionAudit.js');
const { default: ProductionEmployee } = await import('../src/models/ProductionEmployee.js');
const { default: ProductionEntry } = await import('../src/models/ProductionEntry.js');
const { default: ProductionMonitor } = await import('../src/models/ProductionMonitor.js');
const { default: ProductionSettings } = await import('../src/models/ProductionSettings.js');
const { loadOdooConnection } = await import('../src/services/odoo.js');
const { finishAnnouncement, monitorView, nextAnnouncement, periodAt, runMonitor } = await import('../src/services/productionMonitor.js');

// ---------- Helpers ----------

const RAVI = 501;
const MEERA = 502;
const ARJUN = 503;
const NOON = new Date('2026-12-24T06:30:00Z'); // 12:00 in Kolkata
const MIN = 60 * 1000;
const later = (minutes, from = NOON) => new Date(from.getTime() + minutes * MIN);
const { state: odoo } = fakeOdoo;
const order = (id) => odoo.workorders.find((w) => w.id === id);
const assign = (id, ...employees) => { order(id).employee_assigned_ids = employees; };
let seq = 0;
const attend = (id, checkIn, checkOut = false) => odoo.hrAttendances.push({ id: (seq += 1), employee_id: [id, odoo.employees.find((e) => e.id === id).name], check_in: checkIn, check_out: checkOut });
const MORNING = '2026-12-24 02:30:00'; // 08:00 in Kolkata
const report = async (odooEmployeeId, workorderId, quantity, at = NOON) => {
  const w = order(workorderId);
  const employee = await ProductionEmployee.findOne({ odooEmployeeId });
  return ProductionEntry.create({
    reference: `T-${(seq += 1)}`, employee: employee._id, odooEmployeeId, workorderId, productId: w.product_id[0], quantity, hourKey: 'x', day: '2026-12-24', periodStart: at, periodEnd: at,
  });
};
const settings = (monitor = {}, voice = {}) =>
  ProductionSettings.updateOne({}, { $set: Object.fromEntries([...Object.entries(monitor).map(([k, v]) => [`monitor.${k}`, v]), ...Object.entries(voice).map(([k, v]) => [`voice.${k}`, v])]) });
const check = async (now = NOON) => {
  const result = await runMonitor({ now });
  assert.equal(result.ok, true, result.error);
};
const open = async () => (await ProductionAlert.find({ status: 'open' }).sort('odooEmployeeId workorderId')).map((a) => `${a.employeeName}: ${a.productName} #${a.workorderId}`);
const statusOf = async (id, now = NOON) => (await monitorView('', { now })).rows.filter((r) => r.odooEmployeeId === id).map((r) => r.status);
const quietly = async (fn) => {
  const { error } = console;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
  }
};
let baseUrl;
let server;
let manager;
let hr;
const tablets = [];
const call = async (method, p, { token, device, session, body, key } = {}) => {
  const headers = { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...(device && { 'X-Kiosk-Device': device }), ...(session && { 'X-Kiosk-Session': session }), ...(key && { 'Idempotency-Key': key }) };
  const res = await fetch(`${baseUrl}/api${p}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const tokenFor = async (role) => (await Admin.create({ name: role, email: `${role}@example.test`, password: 'password123', role })).generateToken();

// ---------- Lifecycle ----------

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([ProductionAlert.init(), ProductionMonitor.init(), ProductionEntry.init()]);
  await OdooConfig.create({ key: 'default' });
  await loadOdooConnection();
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  [manager, hr] = [await tokenFor('production'), await tokenFor('hr')];
  await call('POST', '/production/employees/sync', { token: manager });
  for (const name of ['One', 'Two']) {
    const { data } = (await call('POST', '/production/devices', { token: manager, body: { name } })).body;
    tablets.push({ id: data.id, token: data.token });
  }
  await call('PUT', '/production/settings', { token: manager, body: { enabled: true } });
});

beforeEach(async () => {
  Object.assign(odoo, { mode: 'ok', hrAttendances: [] });
  odoo.calls.length = 0;
  odoo.productivity.length = 0;
  emails.length = 0;
  emailDown = false;
  for (const w of odoo.workorders) w.employee_assigned_ids = [];
  Object.assign(order(71), { state: 'ready' });
  Object.assign(order(67), { state: 'progress' });
  await Promise.all([ProductionAlert.deleteMany({}), ProductionAudit.deleteMany({}), ProductionEntry.deleteMany({}), ProductionMonitor.deleteMany({})]);
  await settings(
    { enabled: true, intervalMinutes: 5, graceMinutes: 60, shifts: [{ name: 'Day', start: '08:00', end: '17:00' }], managerUserIds: [] },
    { enabled: true, volume: 80, lang: 'en-IN', template: 'Attention. {employee}, {product} production quantity has not been entered.', repeatMinutes: 15, maxRepeats: 3 }
  );
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await new Promise((r) => fakeOdoo.server.close(r));
  await mongoose.disconnect();
  mongodProc?.kill();
});

// ---------- Tests ----------

describe('who is monitored', () => {
  test('a present employee without a report is flagged; absent and unassigned ones are not', async () => {
    assign(71, RAVI, MEERA);
    attend(RAVI, MORNING);
    attend(ARJUN, MORNING);
    await check();
    assert.deepEqual(await open(), ['Ravi Kumar: Smart Scale #71']);
    assert.deepEqual([await statusOf(RAVI), await statusOf(MEERA), await statusOf(ARJUN)], [['pending'], ['absent'], ['no_assignment']]);
    const { present, orders } = await monitorView('', { now: NOON });
    assert.equal(present, 2);
    assert.deepEqual(orders.filter((o) => !o.assigned).map((o) => o.workorderId), [67, 44, 70]); // for the manager, nobody is guessed
  });

  test('a report clears it, zero is a report, and another work order does not count', async () => {
    assign(71, RAVI, MEERA);
    assign(67, RAVI);
    assign(44, ARJUN);
    for (const id of [RAVI, MEERA, ARJUN]) attend(id, MORNING);
    await report(RAVI, 67, 5);
    await report(MEERA, 71, 0);
    await report(ARJUN, 44, 3); // part of the target
    await check();
    assert.deepEqual(await open(), ['Ravi Kumar: Smart Scale #71']);
    const { rows } = await monitorView('', { now: NOON });
    assert.deepEqual(rows.filter((r) => r.status === 'complete').map((r) => [r.odooEmployeeId, r.workorderId, r.quantity]).sort(), [[RAVI, 67, 5], [MEERA, 71, 0], [ARJUN, 44, 3]]);
    assert.equal(rows.find((r) => r.status === 'pending').quantity, null);
  });

  test('several assigned products are handled one by one', async () => {
    assign(67, RAVI);
    assign(44, RAVI);
    attend(RAVI, MORNING);
    await check();
    assert.deepEqual(await open(), ['Ravi Kumar: Earbuds #44', 'Ravi Kumar: Smart Scale #67']);
    await report(RAVI, 44, 1);
    await check();
    assert.deepEqual(await open(), ['Ravi Kumar: Smart Scale #67']);
  });

  test('attendance: several records, over midnight, checked out, forgotten and invalid', async () => {
    const people = [RAVI, MEERA, ARJUN];
    assign(71, ...people);
    attend(RAVI, MORNING, '2026-12-24 04:00:00');
    attend(RAVI, '2026-12-24 04:30:00'); // back since 10:00
    attend(MEERA, MORNING, '2026-12-24 06:00:00'); // left
    attend(ARJUN, '2026-12-22 03:00:00'); // never checked out
    await check();
    assert.deepEqual((await Promise.all(people.map((p) => statusOf(p)))).flat(), ['pending', 'left', 'unclear']);
    odoo.hrAttendances = [];
    attend(RAVI, '2026-12-23 20:00:00'); // 01:30 in Kolkata, still here
    attend(MEERA, '2026-12-24 09:00:00'); // in the future
    attend(ARJUN, '2026-12-24 05:00:00', '2026-12-24 04:00:00'); // out before in
    await check();
    assert.deepEqual((await Promise.all(people.map((p) => statusOf(p)))).flat(), ['pending', 'unclear', 'unclear']);
  });

  test('time to report counts from the check-in, and nothing is raised outside the shift', async () => {
    assign(71, RAVI);
    attend(RAVI, '2026-12-24 06:00:00'); // 11:30
    await check();
    assert.deepEqual(await statusOf(RAVI), ['not_due']);
    await check(later(31));
    assert.equal((await open()).length, 1);
    const evening = new Date('2026-12-24T12:00:00Z'); // 17:30
    await check(evening);
    assert.deepEqual(await open(), []);
    assert.equal((await ProductionAlert.findOne()).status, 'missed');
    assert.equal(await nextAnnouncement(tablets[0].id, { now: evening }), null);
  });

  test('a finished order (target reached) is not asked for', async () => {
    assign(71, RAVI, MEERA);
    attend(RAVI, MORNING);
    attend(MEERA, MORNING);
    await report(MEERA, 71, 20);
    await check();
    assert.deepEqual(await open(), []);
    assert.deepEqual(await statusOf(RAVI), ['target_reached']);
  });

  test('shifts: Kolkata time, over midnight, and the day the shift started', () => {
    const shifts = [{ name: 'Day', start: '08:00', end: '17:00' }, { name: 'Night', start: '22:00', end: '06:00' }];
    const at = (iso) => periodAt(new Date(iso), shifts)?.key;
    assert.equal(at('2026-12-24T02:29:00Z'), undefined); // 07:59
    assert.equal(at('2026-12-24T02:30:00Z'), '2026-12-24|Day');
    assert.equal(at('2026-12-24T11:30:00Z'), undefined); // 17:00
    assert.equal(at('2026-12-24T16:30:00Z'), '2026-12-24|Night');
    assert.equal(at('2026-12-24T20:00:00Z'), '2026-12-24|Night'); // 01:30 on the 25th
    assert.equal(periodAt(new Date('2026-12-24T20:00:00Z'), shifts).start.toISOString(), '2026-12-24T16:30:00.000Z');
    assert.equal(at('2026-12-25T00:30:00Z'), undefined); // 06:00
  });
});

describe('alerts over time', () => {
  test('repeated and simultaneous cycles make one alert', async () => {
    assign(71, RAVI);
    attend(RAVI, MORNING);
    await Promise.all([1, 2, 3].map(() => runMonitor({ now: NOON })));
    await check(later(5));
    assert.equal(await ProductionAlert.countDocuments(), 1);
    assert.equal(await ProductionAudit.countDocuments({ action: 'alert_created' }), 1);
  });

  test('checked out, reassigned and cancelled orders close the alert; coming back opens the same one', async () => {
    assign(71, RAVI);
    assign(67, MEERA);
    assign(44, ARJUN);
    for (const id of [RAVI, MEERA, ARJUN]) attend(id, MORNING);
    await check();
    assert.equal((await open()).length, 3);
    odoo.hrAttendances[0].check_out = '2026-12-24 06:31:00';
    assign(67); // Meera no longer assigned
    order(44).state = 'cancel';
    await check(later(5));
    assert.deepEqual((await ProductionAlert.find().sort('odooEmployeeId')).map((a) => [a.status, a.closeReason]), [['closed', 'left'], ['closed', 'assignment_ended'], ['closed', 'assignment_ended']]);
    order(44).state = 'ready';
    await check(later(10));
    assert.deepEqual(await open(), ['Arjun Das: Earbuds #44']);
    assert.equal(await ProductionAlert.countDocuments(), 3);
  });

  test('Odoo down: a warning, no new alerts, nobody turned absent, and old data is never announced', async () => {
    assign(71, RAVI);
    attend(RAVI, MORNING);
    await check();
    odoo.mode = 'down';
    const result = await quietly(() => runMonitor({ now: later(5) }));
    assert.equal(result.ok, false);
    assert.equal((await open()).length, 1);
    const view = await monitorView('', { now: later(12) });
    assert.ok(view.lastError);
    assert.equal(view.stale, true);
    assert.equal(view.lastSuccessAt.getTime(), NOON.getTime());
    assert.equal(await nextAnnouncement(tablets[0].id, { now: later(12) }), null);
    odoo.mode = 'ok';
    await check(later(15));
    assert.ok(await nextAnnouncement(tablets[0].id, { now: later(15) }));
  });

  test('while monitoring is off a check only refreshes the overview', async () => {
    await settings({ enabled: false, managerUserIds: [2] });
    assign(71, RAVI);
    attend(RAVI, MORNING);
    await check();
    assert.deepEqual(await statusOf(RAVI), ['pending']);
    assert.equal(await ProductionAlert.countDocuments(), 0);
    assert.equal(emails.length, 0);
  });

  test('attendance is only ever read', async () => {
    assign(71, RAVI);
    attend(RAVI, MORNING);
    const before = JSON.stringify(odoo.hrAttendances);
    await check();
    const calls = odoo.calls.filter((c) => c.startsWith('hr.attendance'));
    assert.ok(calls.length);
    assert.ok(calls.every((c) => c === 'hr.attendance.search_read'), calls.join());
    assert.ok(!odoo.calls.some((c) => /\.(create|write|unlink)$/.test(c)));
    assert.equal(JSON.stringify(odoo.hrAttendances), before);
  });
});

describe('spoken reminders', () => {
  const [one, two] = [() => tablets[0].id, () => tablets[1].id];
  const flagged = async () => {
    assign(71, RAVI);
    attend(RAVI, MORNING);
    await check();
  };

  test('the right name and product, without the product code', async () => {
    order(71).product_id = [900, '[SS-01] Smart Scale'];
    await flagged();
    order(71).product_id = [900, 'Smart Scale'];
    const a = await nextAnnouncement(one(), { now: NOON });
    assert.equal(a.text, 'Attention. Ravi Kumar, Smart Scale production quantity has not been entered.');
    assert.deepEqual([a.volume, a.lang], [0.8, 'en-IN']);
  });

  test('several tablets asking together: only one speaks, then the reminder policy applies', async () => {
    await flagged();
    const answers = await Promise.all([one(), two(), one(), two()].map((d) => nextAnnouncement(d, { now: NOON })));
    assert.equal(answers.filter(Boolean).length, 1);
    assert.equal(await nextAnnouncement(two(), { now: later(1) }), null);
    for (const [minute, expected] of [[15, true], [30, true], [45, false]]) {
      await check(later(minute));
      assert.equal(Boolean(await nextAnnouncement(two(), { now: later(minute) })), expected, `minute ${minute}`); // at most 3
    }
  });

  test('a tablet that lost its connection reports later, once; other tablets cannot answer for it', async () => {
    await flagged();
    const a = await nextAnnouncement(one(), { now: NOON });
    assert.equal(await finishAnnouncement(two(), a.id, { token: a.token, spoken: true }), false);
    assert.equal(await finishAnnouncement(one(), a.id, { token: a.token, spoken: true }), true);
    assert.equal(await finishAnnouncement(one(), a.id, { token: a.token, spoken: true }), false);
    assert.equal(await ProductionAudit.countDocuments({ action: 'alert_announced', outcome: 'ok' }), 1);
  });

  test('not spoken: tried again soon, but a broken tablet does not try for ever', async () => {
    await flagged();
    const attempt = async (reason) => {
      await ProductionAlert.updateMany({}, { $set: { 'voice.nextAt': NOON } });
      const a = await nextAnnouncement(one(), { now: NOON });
      if (a) await finishAnnouncement(one(), a.id, { token: a.token, spoken: false, reason });
      return Boolean(a);
    };
    for (let i = 0; i < 8; i += 1) assert.equal(await attempt('interrupted'), true);
    let tries = 0;
    while (await attempt('not supported')) tries += 1;
    assert.equal(tries, 7); // 4 free retries, then the 3 reminders are used up
  });

  test('not announced: reported in the meantime, or voice turned off', async () => {
    await flagged();
    await settings({}, { enabled: false });
    assert.equal(await nextAnnouncement(one(), { now: NOON }), null);
    await settings({}, { enabled: true });
    await report(RAVI, 71, 2); // after the last check
    assert.equal(await nextAnnouncement(one(), { now: NOON }), null);
    assert.equal((await ProductionAlert.findOne()).status, 'resolved');
  });
});

describe('manager emails', () => {
  test('nobody is assumed: no chosen manager, no email', async () => {
    assign(71, RAVI);
    attend(RAVI, MORNING);
    await check();
    assert.equal(emails.length, 0);
  });

  test('the chosen Odoo user gets each alert once, with the details', async () => {
    await settings({ managerUserIds: [12] });
    assign(71, RAVI, MEERA);
    attend(RAVI, MORNING);
    await check();
    await check(later(5));
    assert.deepEqual(emails.map((e) => e.to[0].email), ['hr@example.test']);
    for (const text of ['Ravi Kumar (ID EMP001)', 'Smart Scale', 'WH/MO/00043', '#71', 'Present', '2026-12-24, Day shift', '20 Units', 'None', 'Alert created']) assert.ok(emails[0].htmlContent.includes(text), text);
    attend(MEERA, MORNING);
    await check(later(10));
    assert.equal(emails.length, 2);
    assert.ok(!emails[1].htmlContent.includes('Ravi')); // only the new one
  });

  test('a failed email is tried again; a manager who already got it does not get it twice', async () => {
    await settings({ managerUserIds: [2, 12] });
    odoo.users.find((u) => u.id === 12).email = false; // one of two has no address
    assign(71, RAVI);
    attend(RAVI, MORNING);
    emailDown = true;
    await quietly(() => check());
    assert.equal(emails.length, 0);
    emailDown = false;
    await quietly(() => check(later(5)));
    odoo.users.find((u) => u.id === 12).email = 'hr@example.test';
    await check(later(10));
    await check(later(15));
    assert.deepEqual(emails.map((e) => e.to[0].email), ['ceo@example.test', 'hr@example.test']);
    assert.equal((await ProductionAlert.findOne()).notify.status, 'sent');
  });
});

describe('API', () => {
  test('from flagged to reported on the real kiosk API, with zero as the quantity', async () => {
    await settings({ graceMinutes: 0, shifts: [{ name: 'All day', start: '00:00', end: '00:00' }] });
    assign(71, MEERA);
    attend(MEERA, new Date(Date.now() - 60 * MIN).toISOString().replace('T', ' ').slice(0, 19));
    assert.equal((await call('POST', '/production/monitor/run', { token: manager })).status, 200);
    assert.equal((await call('GET', '/production/monitor/count', { token: manager })).body.data.open, 1);
    const [device, other] = tablets.map((t) => t.token);
    const { data: a } = (await call('POST', '/kiosk/announcements/next', { device })).body;
    assert.match(a.text, /Meera Nair, Smart Scale/);
    assert.equal((await call('POST', '/kiosk/announcements/next', { device: other })).body.data, null);
    assert.equal((await call('POST', `/kiosk/announcements/${a.id}/result`, { device, body: { token: a.token, spoken: true } })).body.data.accepted, true);

    const meera = await ProductionEmployee.findOne({ odooEmployeeId: MEERA });
    await call('PATCH', `/production/employees/${meera.id}`, { token: manager, body: { kioskEnabled: true, pin: '1397' } });
    const { sessionToken } = (await call('POST', '/kiosk/identify', { device, body: { employeeId: 'EMP002', pin: '1397' } })).body.data;
    const saved = await call('POST', '/kiosk/entries', { device, session: sessionToken, body: { workorderId: 71, quantity: '0' }, key: 'monitor-test-key-00000001' });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    // Resolved by the report itself, before the next check
    assert.equal((await call('GET', '/production/monitor/count', { token: manager })).body.data.open, 0);
    await call('POST', '/production/monitor/run', { token: manager });
    const { data } = (await call('GET', '/production/monitor', { token: manager })).body;
    assert.deepEqual(data.rows.filter((r) => r.odooEmployeeId === MEERA).map((r) => [r.status, r.quantity]), [['resolved', 0]]);
    assert.deepEqual([data.alerts[0].status, data.alerts[0].announced, data.alerts[0].tablet], ['resolved', 1, 'One']);

    // Cancelled by a manager: missing again
    await call('POST', `/production/entries/${(await ProductionEntry.findOne()).id}/void`, { token: manager, body: { reason: 'Wrong quantity' } });
    await call('POST', '/production/monitor/run', { token: manager });
    assert.equal((await call('GET', '/production/monitor/count', { token: manager })).body.data.open, 1);
    const history = (await call('GET', '/production/monitor/history', { token: manager })).body.data.map((h) => h.action);
    for (const action of ['alert_created', 'alert_announced', 'alert_resolved', 'alert_reopened']) assert.ok(history.includes(action), action);
  });

  test('only production managers and admins see it; unregistered tablets get nothing', async () => {
    for (const p of ['/production/monitor', '/production/monitor/count', '/production/monitor/history', '/production/monitor/managers']) {
      assert.equal((await call('GET', p, { token: hr })).status, 403, p);
      assert.equal((await call('GET', p)).status, 401, p);
    }
    assert.equal((await quietly(() => call('POST', '/kiosk/announcements/next', { device: 'kiosk_unknown' }))).status, 401);
    const { data } = (await call('GET', '/production/monitor/managers', { token: manager })).body;
    assert.deepEqual(data.map((u) => Object.keys(u)), [['id', 'name', 'hasEmail'], ['id', 'name', 'hasEmail']]);
  });

  test('settings are checked', async () => {
    const save = async (body) => (await quietly(() => call('PUT', '/production/settings', { token: manager, body }))).status;
    const shift = (name, start, end) => ({ name, start, end });
    for (const shifts of [[], [shift('A', '8:00', '17:00')], [shift('A', '08:00', '25:00')], [shift('', '08:00', '17:00')], [shift('A', '08:00', '17:00'), shift('B', '16:00', '23:00')], [shift('A', '22:00', '06:00'), shift('B', '05:00', '12:00')]]) {
      assert.equal(await save({ monitor: { shifts } }), 400, JSON.stringify(shifts));
    }
    assert.equal(await save({ voice: { volume: 200 } }), 400);
    assert.equal(await save({ voice: { template: 'no name in it' } }), 400);
    assert.equal(await save({ monitor: { intervalMinutes: 10, shifts: [shift('Day', '08:00', '17:00'), shift('Night', '22:00', '06:00')] }, voice: { lang: 'ml-IN', volume: 50 } }), 200);
    const { data } = (await call('GET', '/production/settings', { token: manager })).body;
    assert.deepEqual([data.monitor.intervalMinutes, data.monitor.shifts.length, data.voice.lang, data.voice.maxRepeats], [10, 2, 'ml-IN', 3]);
  });
});
