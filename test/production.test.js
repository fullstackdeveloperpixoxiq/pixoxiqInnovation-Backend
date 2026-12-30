// Integration tests for Phase 2: shop floor kiosk -> Odoo Manufacturing.
//
// Real Express app, throwaway MongoDB, fake Odoo 19 (test/fakeOdoo.js) with the manufacturing
// models as read from PIXOXIQ's Odoo. Never touches a real Odoo or the .env database.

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
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-production-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_production_test`;
}

const ODOO_KEY = 'test-odoo-mrp-key-0123456789';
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
  JWT_SECRET: 'test-secret-for-production-tests-0123456789',
  NODE_ENV: 'test',
  KIOSK_IDENTIFY_PER_5_MIN: '100000',
  KIOSK_SUBMIT_PER_MIN: '100000',
});

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Admin } = await import('../src/models/Admin.js');
const { default: OdooConfig } = await import('../src/models/OdooConfig.js');
const { default: ProductionEntry } = await import('../src/models/ProductionEntry.js');
const { default: ProductionEmployee } = await import('../src/models/ProductionEmployee.js');
const { default: ProductionAudit } = await import('../src/models/ProductionAudit.js');
const { default: ProductionSettings } = await import('../src/models/ProductionSettings.js');
const { default: KioskDevice } = await import('../src/models/KioskDevice.js');
const { default: KioskSession } = await import('../src/models/KioskSession.js');
const { loadOdooConnection } = await import('../src/services/odoo.js');
const { retryPendingProduction, syncEntry, slotOf } = await import('../src/services/production.js');
const { clearTaskCache } = await import('../src/services/productionEntries.js');

// ---------- Helpers ----------

let server;
let baseUrl;
let manager; // production manager token
let ipSeq = 0;
const ip = () => `10.30.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
let keySeq = 0;
const newKey = () => `kiosk-key-${Date.now()}-${++keySeq}-xxxxxxxx`;

const call = async (method, p, { token, device, session, body, key } = {}) => {
  const headers = { 'X-Forwarded-For': ip() };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (device) headers['X-Kiosk-Device'] = device;
  if (session) headers['X-Kiosk-Session'] = session;
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${baseUrl}/api${p}`, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

const tokenFor = async (role) =>
  (await Admin.create({ name: `${role} user`, email: `${role}-${Date.now()}-${Math.random()}@example.com`, password: 'password123', role })).generateToken();

const PINS = { EMP001: '2580', EMP002: '1397', EMP003: '8642' };
const devices = [];
const signIn = async (badge, device = devices[0], pin = PINS[badge]) => call('POST', '/kiosk/identify', { device, body: { employeeId: badge, pin } });
const session = async (badge, device = devices[0]) => {
  const res = await signIn(badge, device);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { device, session: res.body.data.sessionToken };
};
const submit = (s, workorderId, quantity, key = newKey()) => call('POST', '/kiosk/entries', { ...s, body: { workorderId, quantity }, key });
const rowsFor = (ref) => fakeOdoo.state.productivity.filter((r) => String(r.description).includes(`[${ref}]`));
const empId = async (badge) => (await ProductionEmployee.findOne({ badge }))._id;
const done = (id) => fakeOdoo.state.workorders.find((w) => w.id === id).qty_produced;
const makeDue = (reference) => ProductionEntry.updateOne({ reference }, { $set: { 'odoo.nextRetryAt': new Date(Date.now() - 1000) } });

// ---------- Lifecycle ----------

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([ProductionEntry.init(), KioskSession.init()]);
  await OdooConfig.create({ key: 'default' });
  await loadOdooConnection();
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  // What a production manager does once in the admin panel
  manager = await tokenFor('production');
  assert.equal((await call('POST', '/production/employees/sync', { token: manager })).status, 200);
  const list = (await call('GET', '/production/employees', { token: manager })).body.data;
  for (const [badge, pin] of Object.entries(PINS)) {
    const e = list.find((x) => x.badge === badge);
    const res = await call('PATCH', `/production/employees/${e.id}`, { token: manager, body: { kioskEnabled: true, pin } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  for (const name of ['Assembly tablet', 'Packing tablet', 'Spare tablet']) {
    devices.push((await call('POST', '/production/devices', { token: manager, body: { name } })).body.data.token);
  }
  await call('PUT', '/production/settings', { token: manager, body: { enabled: true } });
});

beforeEach(async () => {
  fakeOdoo.state.mode = 'ok';
  fakeOdoo.state.delayMs = 0;
  // Each test starts with fresh reports (the hourly slot rule would otherwise carry over)
  await ProductionEntry.deleteMany({});
  fakeOdoo.state.productivity.length = 0;
  fakeOdoo.state.delayOnly = null;
  for (const w of fakeOdoo.state.workorders) if (w.state !== 'done') w.qty_produced = 0;
  await ProductionEmployee.updateMany({}, { $set: { failedPins: 0, lockedUntil: null } });
  await ProductionSettings.updateOne({ key: 'default' }, { $set: { enabled: true, requirePin: true, idleMinutes: 3, timeMode: 'marker', maxQuantityPerEntry: 10000 } });
  clearTaskCache();
});

after(async () => {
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

describe('employee identification', () => {
  test('employee ID + correct PIN signs in; the PIN is stored only as a hash', async () => {
    const res = await signIn('EMP001');
    assert.equal(res.status, 200);
    assert.equal(res.body.data.employee.name, 'Ravi Kumar');
    assert.ok(res.body.data.sessionToken);
    const stored = await ProductionEmployee.findOne({ badge: 'EMP001' }).select('+pinHash');
    assert.match(stored.pinHash, /^scrypt\$/);
    assert.ok(!stored.pinHash.includes(PINS.EMP001));
  });

  test('wrong PIN, unknown ID, archived or kiosk-disabled employee are refused with the same message', async () => {
    const wrong = await signIn('EMP001', devices[0], '9999');
    const unknown = await signIn('NOPE', devices[0], '1234');
    const archived = await signIn('EMP004', devices[0], '1234');
    for (const r of [wrong, unknown, archived]) {
      assert.equal(r.status, 401);
      assert.equal(r.body.message, 'Employee ID or PIN is not correct');
    }
    assert.ok(await ProductionAudit.exists({ action: 'login_failed' }));
  });

  test('five wrong PINs lock the employee, even parallel guesses; the correct PIN is then refused too', async () => {
    const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(() => signIn('EMP002', devices[0], '0001')));
    assert.ok(results.every((r) => [401, 423].includes(r.status)));
    const locked = await signIn('EMP002');
    assert.equal(locked.status, 423);
    // A manager unlocks
    const e = await ProductionEmployee.findOne({ badge: 'EMP002' });
    assert.equal((await call('PATCH', `/production/employees/${e.id}`, { token: manager, body: { unlock: true } })).status, 200);
    assert.equal((await signIn('EMP002')).status, 200);
  });

  test('only registered, active tablets can use the kiosk; the kiosk can be switched off', async () => {
    assert.equal((await call('POST', '/kiosk/identify', { body: { employeeId: 'EMP001', pin: PINS.EMP001 } })).status, 401);
    assert.equal((await signIn('EMP001', 'kiosk_not-a-real-token')).status, 401);
    await ProductionSettings.updateOne({ key: 'default' }, { $set: { enabled: false } });
    assert.equal((await signIn('EMP001')).status, 503);
  });

  test('managers can copy a tablet code again; it is stored encrypted and older tablets are saved on their next visit', async () => {
    const created = await call('POST', '/production/devices', { token: manager, body: { name: 'Copy tablet' } });
    const { id, token } = created.body.data;
    assert.ok(!('tokenHash' in created.body.data) && !('tokenEnc' in created.body.data));
    const path = `/production/devices/${id}/token`;
    const copy = () => call('GET', path, { token: manager });
    assert.equal((await copy()).body.data.token, token);
    assert.ok(await ProductionAudit.exists({ action: 'device_code_view', device: id }));
    assert.equal((await call('GET', path)).status, 401);
    assert.equal((await call('GET', path, { token: await tokenFor('hr') })).status, 403);
    assert.equal((await call('GET', path, { device: token })).status, 401);
    const stored = () => KioskDevice.findById(id).select('+tokenEnc');
    assert.ok(!(await stored()).tokenEnc.includes(token));
    const list = JSON.stringify((await call('GET', '/production/devices', { token: manager })).body);
    assert.ok(!list.includes(token) && !list.includes('tokenEnc'));
    // Registered before this existed: no saved copy until the tablet opens the kiosk
    await KioskDevice.updateOne({ _id: id }, { $unset: { tokenEnc: 1 } });
    assert.equal((await copy()).status, 409);
    assert.equal((await call('GET', '/kiosk/device', { device: token })).status, 200);
    for (let i = 0; i < 50 && !(await stored()).tokenEnc; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await copy()).body.data.token, token);
    await KioskDevice.deleteOne({ _id: id });
  });

  test('sessions end on logout, after the idle timeout, and are bound to their tablet', async () => {
    const s = await session('EMP001');
    assert.equal((await call('GET', '/kiosk/tasks', s)).status, 200);
    // Another tablet cannot use this session
    assert.equal((await call('GET', '/kiosk/tasks', { device: devices[1], session: s.session })).status, 401);
    // Idle timeout
    await KioskSession.updateMany({}, { $set: { idleUntil: new Date(Date.now() - 1000) } });
    assert.equal((await call('GET', '/kiosk/tasks', s)).status, 401);
    // Logout
    const s2 = await session('EMP001');
    assert.equal((await call('POST', '/kiosk/logout', s2)).status, 200);
    assert.equal((await call('GET', '/kiosk/tasks', s2)).status, 401);
  });
});

describe('assigned tasks', () => {
  test('each employee sees only open work orders at work centers they are allowed on', async () => {
    const ids = async (badge) => (await call('GET', '/kiosk/tasks', await session(badge))).body.data.map((t) => t.workorderId).sort((a, b) => a - b);
    assert.deepEqual(await ids('EMP001'), [67, 70]); // Assembly + Printing (open to all); not 71 (assigned to EMP002)
    assert.deepEqual(await ids('EMP002'), [67, 70, 71]);
    assert.deepEqual(await ids('EMP003'), [44, 70]); // Packing + Printing
    const [task] = (await call('GET', '/kiosk/tasks', await session('EMP001'))).body.data;
    assert.deepEqual(
      Object.keys(task).sort(),
      ['inProgress', 'left', 'myToday', 'order', 'product', 'reported', 'target', 'task', 'thisHour', 'uom', 'workcenter', 'workorder', 'workorderId'].sort()
    );
    assert.equal(task.product, 'Smart Scale');
    assert.equal(task.workcenter, 'Assembly Line 1');
  });
});

describe('quantity submission and Odoo attribution', () => {
  test('a valid report is confirmed only after Odoo creates the employee-attributed time record', async () => {
    const s = await session('EMP001');
    const res = await submit(s, 67, '25');
    assert.equal(res.status, 201);
    assert.equal(res.body.data.confirmed, true);
    assert.equal(res.body.data.status, 'synced');
    const { reference } = res.body.data;
    const [row] = rowsFor(reference);
    assert.equal(row.employee_id, 501); // Ravi Kumar, not the API user
    assert.equal(row.workorder_id, 67);
    assert.equal(row.workcenter_id, 3);
    assert.equal(row.loss_id, 7); // productive
    assert.equal(row.date_start, row.date_end); // marker mode: no extra duration / labour cost
    assert.match(row.description, /25 Units produced by Ravi Kumar/);
    const entry = await ProductionEntry.findOne({ reference });
    assert.equal(entry.odoo.productivityId, row.id);
    assert.equal(entry.employeeName, 'Ravi Kumar');
    assert.equal(entry.hourKey, slotOf().hourKey);
    assert.equal(done(67), 25);
    // Nothing that moves stock or closes the work order
    assert.ok(!fakeOdoo.state.calls.some((c) => /button_|record_production|stock\.|mrp\.production/.test(c)));
  });

  test('period mode records the time from the start of the hour', async () => {
    await ProductionSettings.updateOne({ key: 'default' }, { $set: { timeMode: 'period' } });
    const res = await submit(await session('EMP001'), 67, '5');
    const [row] = rowsFor(res.body.data.reference);
    assert.ok(row.date_start < row.date_end);
    assert.equal(row.date_start.slice(14), slotOf().hourStart.toISOString().slice(14, 19).replace('T', ' '));
  });

  test('invalid quantities are refused', async () => {
    const s = await session('EMP001');
    for (const qty of ['-3', 'abc', '1.2345', '', '1e3', '10001']) {
      const r = await submit(s, 67, qty);
      assert.equal(r.status, 400, `accepted ${qty}`);
    }
    const tooMany = await submit(s, 67, '560'); // only 559 to produce
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.body.message, /Only 559/);
    assert.equal((await call('POST', '/kiosk/entries', { ...s, body: { workorderId: 67, quantity: 1 } })).status, 400); // no submission key
    assert.equal(await ProductionEntry.countDocuments(), 0);
  });

  test('an employee cannot report on a task that is not theirs', async () => {
    const s = await session('EMP001');
    for (const wo of [44, 71, 60, 99999]) {
      const r = await submit(s, wo, '1');
      assert.equal(r.status, 403, `WO ${wo}`);
    }
    assert.equal(await ProductionEntry.countDocuments(), 0);
    assert.ok(await ProductionAudit.exists({ action: 'submit', outcome: 'refused' }));
    // No way to name another employee from the kiosk: the employee comes from the session only
    const r = await call('POST', '/kiosk/entries', { ...s, body: { workorderId: 67, quantity: 1, employeeId: String(await empId('EMP002')) }, key: newKey() });
    assert.equal(r.status, 201);
    assert.equal((await ProductionEntry.findOne({ reference: r.body.data.reference })).odooEmployeeId, 501);
  });
});

describe('duplicates and double counting', () => {
  test('the same submission key twice records once and sends one Odoo record', async () => {
    const s = await session('EMP001');
    const key = newKey();
    const a = await submit(s, 67, '12', key);
    const b = await submit(s, 67, '12', key);
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.equal(b.body.duplicate, true);
    assert.equal(b.body.data.reference, a.body.data.reference);
    assert.equal(await ProductionEntry.countDocuments(), 1);
    assert.equal(rowsFor(a.body.data.reference).length, 1);
    assert.equal((await submit(s, 67, '13', key)).status, 409); // same key, different report
  });

  test('a second report for the same task in the same hour is refused (no double counting)', async () => {
    const s = await session('EMP001');
    assert.equal((await submit(s, 67, '10')).status, 201);
    const again = await submit(s, 67, '10');
    assert.equal(again.status, 409);
    assert.match(again.body.message, /already reported 10/);
  });

  test('parallel submissions with one key create a single report', async () => {
    const s = await session('EMP001');
    const key = newKey();
    const results = await Promise.all([1, 2, 3, 4].map(() => submit(s, 67, '7', key)));
    assert.equal(new Set(results.map((r) => r.body.data.reference)).size, 1);
    assert.equal(await ProductionEntry.countDocuments(), 1);
    assert.equal(fakeOdoo.state.productivity.length, 1);
  });
});

describe('concurrent employees', () => {
  test('two employees on one work order at once: each report attributed to the right person', async () => {
    const [ravi, meera] = await Promise.all([session('EMP001', devices[0]), session('EMP002', devices[1])]);
    const [r1, r2] = await Promise.all([submit(ravi, 67, '30'), submit(meera, 67, '40')]);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(rowsFor(r1.body.data.reference)[0].employee_id, 501);
    assert.equal(rowsFor(r2.body.data.reference)[0].employee_id, 502);
  });

  test('concurrent reports cannot exceed the work order quantity together', async () => {
    const [ravi, meera] = await Promise.all([session('EMP001', devices[0]), session('EMP002', devices[1])]);
    const results = await Promise.all([submit(ravi, 70, '30'), submit(meera, 70, '30')]); // WO 70: 50 units
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 400]);
    const total = (await ProductionEntry.find({ workorderId: 70 })).reduce((s, e) => s + e.quantity, 0);
    assert.equal(total, 30);
  });
});

describe('Odoo unavailable and recovery', () => {
  test('Odoo down: report kept as pending (not confirmed), tasks served from the recent list, retry sends it once', async () => {
    const s = await session('EMP001');
    assert.equal((await call('GET', '/kiosk/tasks', s)).status, 200); // loads the list while Odoo is up
    fakeOdoo.state.mode = 'down';
    const tasks = await call('GET', '/kiosk/tasks', s);
    assert.equal(tasks.status, 200);
    assert.equal(tasks.body.stale, true);
    const res = await submit(s, 67, '15');
    assert.equal(res.status, 202);
    assert.equal(res.body.data.confirmed, false);
    assert.equal(res.body.data.status, 'pending');
    assert.match(res.body.message, /not confirmed/);
    const { reference } = res.body.data;

    await retryPendingProduction(); // not due yet
    fakeOdoo.state.mode = 'ok';
    await makeDue(reference);
    await retryPendingProduction();
    await retryPendingProduction();
    const entry = await ProductionEntry.findOne({ reference });
    assert.equal(entry.status, 'synced');
    assert.equal(rowsFor(reference).length, 1);
  });

  test('without any recent task list, nothing can be submitted while Odoo is down', async () => {
    const s = await session('EMP003');
    fakeOdoo.state.mode = 'down';
    assert.equal((await call('GET', '/kiosk/tasks', s)).status, 503);
    assert.equal((await submit(s, 44, '1')).status, 503);
  });

  test('timeout after Odoo saved the record: the retry links it, no duplicate', async () => {
    const s = await session('EMP001');
    await call('GET', '/kiosk/tasks', s);
    fakeOdoo.state.delayMs = 700; // longer than the client timeout; Odoo still saves it
    const res = await submit(s, 67, '9');
    assert.equal(res.status, 202);
    const { reference } = res.body.data;
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(rowsFor(reference).length, 1);
    fakeOdoo.state.delayMs = 0;
    await makeDue(reference);
    const entry = await ProductionEntry.findOne({ reference });
    const result = await syncEntry(entry._id);
    assert.equal(result.outcome, 'linked');
    assert.equal(rowsFor(reference).length, 1);
    assert.equal((await ProductionEntry.findOne({ reference })).status, 'synced');
  });

  test('Odoo refuses (access rights): report marked failed for a manager; manager retry after the fix', async () => {
    fakeOdoo.state.mode = 'denied';
    const res = await submit(await session('EMP001'), 67, '4');
    assert.equal(res.status, 202);
    assert.equal(res.body.data.status, 'failed');
    const entry = await ProductionEntry.findOne({ reference: res.body.data.reference });
    assert.equal(entry.odoo.errorKind, 'access');
    assert.ok(!entry.odoo.lastError.includes(ODOO_KEY));
    fakeOdoo.state.mode = 'ok';
    const retry = await call('POST', `/production/entries/${entry.id}/retry`, { token: manager });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.data.status, 'synced');
    assert.equal((await call('POST', `/production/entries/${entry.id}/retry`, { token: manager })).body.message, 'Already confirmed in Odoo');
    assert.equal(fakeOdoo.state.productivity.length, 1);
  });
});

describe("work order's quantity done in Odoo", () => {
  const find = (res) => ProductionEntry.findOne({ reference: res.body.data.reference });
  const voidIt = (entry) => call('POST', `/production/entries/${entry.id}/void`, { token: manager, body: { reason: 'Wrong quantity' } });

  test('reports add up, also when sent at the same moment and on top of what Odoo already has', async () => {
    fakeOdoo.state.workorders.find((w) => w.id === 67).qty_produced = 7;
    const [ravi, meera] = await Promise.all([session('EMP001', devices[0]), session('EMP002', devices[1])]);
    const results = await Promise.all([submit(ravi, 67, '20'), submit(meera, 67, '30.5')]);
    assert.deepEqual(results.map((r) => r.status), [201, 201]);
    assert.equal(done(67), 57.5);
  });

  test('a repeated submission is counted once', async () => {
    const s = await session('EMP001');
    const key = newKey();
    await submit(s, 67, '20', key);
    await submit(s, 67, '20', key);
    assert.equal(done(67), 20);
  });

  test('timeout after Odoo applied the write: the retry does not add it again; other reports wait for it', async () => {
    const [ravi, meera] = await Promise.all([session('EMP001', devices[0]), session('EMP002', devices[1])]);
    Object.assign(fakeOdoo.state, { delayMs: 700, delayOnly: 'mrp.workorder.write' });
    const res = await submit(ravi, 67, '9');
    assert.equal(res.body.data.status, 'pending');
    assert.equal(done(67), 9);
    fakeOdoo.state.delayMs = 0;
    const other = await submit(meera, 67, '4');
    assert.equal(other.body.data.status, 'pending');
    assert.equal(done(67), 9);
    for (const r of [res, other]) await makeDue(r.body.data.reference);
    await retryPendingProduction();
    assert.equal(done(67), 13);
    for (const r of [res, other]) {
      assert.equal((await find(r)).status, 'synced');
      assert.equal(rowsFor(r.body.data.reference).length, 1);
    }
  });

  test('a write that never reached the work order is sent again', async () => {
    const res = await submit(await session('EMP001'), 67, '9');
    const entry = await find(res);
    fakeOdoo.state.workorders.find((w) => w.id === 67).qty_produced = 0; // as if Odoo had not applied it
    await ProductionEntry.updateOne({ _id: entry._id }, { $set: { status: 'pending', 'odoo.qtyCounted': null, 'odoo.qtyFrom': 0, 'odoo.qtyTo': 9 } });
    assert.equal((await syncEntry(entry._id)).ok, true);
    assert.equal(done(67), 9);
  });

  test('changed in Odoo during an unconfirmed write: a manager checks it, and it is never added twice', async () => {
    const s = await session('EMP001');
    Object.assign(fakeOdoo.state, { delayMs: 700, delayOnly: 'mrp.workorder.write' });
    const res = await submit(s, 67, '9');
    fakeOdoo.state.delayMs = 0;
    fakeOdoo.state.workorders.find((w) => w.id === 67).qty_produced = 40;
    const entry = await find(res);
    assert.equal((await syncEntry(entry._id)).errorKind, 'validation');
    assert.match((await find(res)).odoo.lastError, /changed in Odoo/);
    assert.equal((await call('POST', `/production/entries/${entry.id}/retry`, { token: manager })).status, 200);
    assert.equal(done(67), 40);
  });

  test('never goes over the planned quantity', async () => {
    fakeOdoo.state.workorders.find((w) => w.id === 70).qty_produced = 45; // typed in Odoo by hand; plan is 50
    const res = await submit(await session('EMP001'), 70, '10');
    assert.equal(res.body.data.status, 'failed');
    assert.match((await find(res)).odoo.lastError, /45 of 50/);
    assert.equal(done(70), 45);
    assert.equal(rowsFor(res.body.data.reference).length, 1);
  });

  test('cancelling takes the quantity out once; with Odoo down it is taken out later', async () => {
    const [ravi, meera] = await Promise.all([session('EMP001', devices[0]), session('EMP002', devices[1])]);
    const [a, b] = [await find(await submit(ravi, 67, '100')), await find(await submit(meera, 67, '30'))];
    assert.match((await voidIt(a)).body.message, /100 was taken out/);
    assert.equal(done(67), 30);
    fakeOdoo.state.mode = 'down';
    assert.match((await voidIt(b)).body.message, /tried again automatically/);
    fakeOdoo.state.mode = 'ok';
    await retryPendingProduction();
    await retryPendingProduction();
    assert.equal(done(67), 0);
    assert.equal((await submit(ravi, 67, '10')).status, 201);
    assert.equal(done(67), 10);
  });

  test('reports from before this feature are left alone', async () => {
    const entry = await find(await submit(await session('EMP001'), 67, '50'));
    fakeOdoo.state.workorders.find((w) => w.id === 67).qty_produced = 0;
    await ProductionEntry.collection.updateOne({ _id: entry._id }, { $unset: { 'odoo.qtyCounted': 1, 'odoo.qtyFrom': 1, 'odoo.qtyTo': 1 } });
    await retryPendingProduction();
    assert.equal((await voidIt(entry)).status, 200);
    assert.equal(done(67), 0);
  });
});

describe('manager actions and access control', () => {
  test('production API: 401 without login, 403 for HR and sales; production managers cannot reach other admin APIs', async () => {
    const [hr, sales] = await Promise.all([tokenFor('hr'), tokenFor('sales')]);
    assert.equal((await call('GET', '/production/overview')).status, 401);
    assert.equal((await call('GET', '/production/overview', { token: hr })).status, 403);
    assert.equal((await call('GET', '/production/overview', { token: sales })).status, 403);
    assert.equal((await call('GET', '/messages', { token: manager })).status, 403);
    assert.equal((await call('GET', '/production/overview', { token: await tokenFor('admin') })).status, 200);
    // Kiosk session tokens are not admin tokens
    const s = await session('EMP001');
    assert.equal((await call('GET', '/production/overview', { token: s.session })).status, 401);
  });

  test('manager report on behalf needs a reason, is marked approved, and still checks the assignment', async () => {
    const meera = String(await empId('EMP002'));
    assert.equal((await call('POST', '/production/entries', { token: manager, body: { employeeId: meera, workorderId: 71, quantity: 5 } })).status, 400);
    assert.equal((await call('POST', '/production/entries', { token: manager, body: { employeeId: meera, workorderId: 44, quantity: 5, reason: 'Tablet was down' } })).status, 403);
    const ok = await call('POST', '/production/entries', { token: manager, body: { employeeId: meera, workorderId: 71, quantity: 5, reason: 'Tablet was down at 10:00' } });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.data.source, 'manager');
    assert.ok(ok.body.data.approvedBy);
    const [row] = rowsFor(ok.body.data.reference);
    assert.equal(row.employee_id, 502);
    assert.match(row.description, /entered by a manager/);
  });

  test('voiding a report frees the hour for a corrected one and says when Odoo must be corrected too', async () => {
    const s = await session('EMP001');
    const first = await submit(s, 67, '100');
    const entry = await ProductionEntry.findOne({ reference: first.body.data.reference });
    assert.equal((await call('POST', `/production/entries/${entry.id}/void`, { token: manager, body: {} })).status, 400);
    const voided = await call('POST', `/production/entries/${entry.id}/void`, { token: manager, body: { reason: 'Typed 100 instead of 10' } });
    assert.equal(voided.status, 200);
    assert.equal(voided.body.data.odooRecordToCorrect, entry.odoo.productivityId);
    assert.equal((await submit(s, 67, '10')).status, 201);
  });

  test('dashboard totals match the reports (per employee, per task, per hour, by status)', async () => {
    const ravi = await session('EMP001', devices[0]);
    const meera = await session('EMP002', devices[1]);
    const arjun = await session('EMP003', devices[2]);
    await submit(ravi, 67, '20');
    await submit(ravi, 70, '5');
    await submit(meera, 67, '30');
    fakeOdoo.state.mode = 'down';
    await submit(arjun, 44, '8'); // Arjun's tasks were not loaded before: refused, not counted
    await call('GET', '/kiosk/tasks', meera);
    fakeOdoo.state.mode = 'ok';
    await call('GET', '/kiosk/tasks', meera);
    fakeOdoo.state.mode = 'down';
    await submit(meera, 71, '3'); // pending
    fakeOdoo.state.mode = 'ok';

    const { body } = await call('GET', '/production/overview', { token: manager });
    const d = body.data;
    assert.equal(d.totals.quantity, 58);
    assert.equal(d.totals.reports, 4);
    assert.equal(d.totals.synced, 3);
    assert.equal(d.totals.pending, 1);
    assert.deepEqual(Object.fromEntries(d.byEmployee.map((e) => [e.name, e.quantity])), { 'Meera Nair': 33, 'Ravi Kumar': 25 });
    assert.equal(d.byTask.find((t) => t.workorderId === 67).quantity, 50);
    assert.equal(d.byHour.reduce((s, h) => s + h.quantity, 0), 58);
    const wo67 = d.workorders.find((w) => w.workorderId === 67);
    assert.equal(wo67.reported, 50);
    assert.equal(wo67.target, 559);
    assert.deepEqual(wo67.employees.sort(), ['Meera Nair', 'Ravi Kumar']);
    const issues = await call('GET', '/production/entries?status=issues', { token: manager });
    assert.equal(issues.body.pagination.total, 1);
  });
});
