// Integration tests for the kiosk face login.
//
// Real Express app, throwaway MongoDB, fake Odoo and a fake face
// engine (test/fakeFaceEngine.js): no real Odoo, no .env database, no pictures of real people.

import { registerHooks } from 'node:module';
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-face-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_face_test`;
}

const ODOO_KEY = 'test-odoo-face-key-0123456789';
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
  JWT_SECRET: 'test-secret-for-face-tests-0123456789',
  NODE_ENV: 'test',
  KIOSK_IDENTIFY_PER_5_MIN: '100000',
  KIOSK_FACE_FAILS_PER_5_MIN: '100000',
});

registerHooks({
  resolve: (specifier, context, next) => (specifier.endsWith('face/engine.js') ? { url: new URL('./fakeFaceEngine.js', import.meta.url).href, shortCircuit: true } : next(specifier, context)),
});
const { photo } = await import('./fakeFaceEngine.js');
const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: env } = await import('../src/config/env.js');
const { SECTION_KEYS } = await import('../src/config/sections.js');
const { default: Admin } = await import('../src/models/Admin.js');
const { default: OdooConfig } = await import('../src/models/OdooConfig.js');
const { default: FaceChallenge } = await import('../src/models/FaceChallenge.js');
const { default: FaceProfile } = await import('../src/models/FaceProfile.js');
const { default: KioskSession } = await import('../src/models/KioskSession.js');
const { default: ProductionAudit } = await import('../src/models/ProductionAudit.js');
const { default: ProductionEmployee } = await import('../src/models/ProductionEmployee.js');
const { default: ProductionEntry } = await import('../src/models/ProductionEntry.js');
const { default: ProductionSettings } = await import('../src/models/ProductionSettings.js');
const { loadOdooConnection } = await import('../src/services/odoo.js');
const { refreshAllProfiles, refreshProfile } = await import('../src/services/faceLogin.js');
const { seal, unseal } = await import('../src/services/faceService.js');

// ---------- Helpers ----------

let server;
let baseUrl;
let hr;
let manager;
const devices = [];
const raw = async (method, p, { token, device, session, body, key } = {}) => {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (device) headers['X-Kiosk-Device'] = device;
  if (session) headers['X-Kiosk-Session'] = session;
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${baseUrl}/api${p}`, { method, headers, body: body && JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
};
const tokenFor = async (role) => (await Admin.create({ name: `${role} user`, email: `${role}-${Math.random()}@example.com`, password: 'password123', role })).generateToken();

const RAVI = 501;
const MEERA = 502;
const odooEmployee = (id) => fakeOdoo.state.employees.find((e) => e.id === id);
let clock = 0;
const setPhoto = (id, image) => Object.assign(odooEmployee(id), { image_1920: image, write_date: `2026-12-24 10:00:${String((clock += 1)).padStart(2, '0')}` });
const mongoId = async (odooEmployeeId) => (await ProductionEmployee.findOne({ odooEmployeeId })).id;
const enroll = async (id, body = { consent: true, note: 'Signed form, HR file' }, token = hr) => raw('POST', `/face-access/${await mongoId(id)}/enroll`, { token, body });
const record = async (id, frames, body = { consent: true, note: 'Signed form, HR file' }, token = hr) => raw('POST', `/face-access/${await mongoId(id)}/record`, { token, body: { ...body, frames } });
const access = async (id) => {
  const employeeId = await mongoId(id);
  return (await raw('GET', '/face-access', { token: hr })).body.data.employees.find((e) => e.id === employeeId);
};

const challenge = async (device = devices[0]) => (await raw('POST', '/kiosk/face/challenge', { device })).body.data;
// What an honest tablet sends: three pictures of the person facing the camera
const film = (looks, front = {}) => [1, 2, 3].map(() => photo({ looks, ...front }));
const showFace = async (looks, { device = devices[0], front } = {}) => {
  const { challengeId } = await challenge(device);
  return raw('POST', '/kiosk/face/identify', { device, body: { challengeId, frames: film(looks, front) } });
};
const refused = (res, reason, status = 401) => {
  assert.equal(res.status, status, res.text);
  assert.equal(res.body.details.reason, reason);
  assert.equal(res.body.data, undefined);
};
const quietly = async (fn) => {
  const { error } = console;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
  }
};

// ---------- Lifecycle ----------

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([ProductionEntry.init(), KioskSession.init(), FaceProfile.init()]);
  await OdooConfig.create({ key: 'default' });
  await loadOdooConnection();
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  [hr, manager] = [await tokenFor('hr'), await tokenFor('production')];
  await raw('POST', '/production/employees/sync', { token: manager });
  for (const name of ['One', 'Two']) devices.push((await raw('POST', '/production/devices', { token: manager, body: { name: `Tablet ${name}` } })).body.data.token);
});

beforeEach(async () => {
  fakeOdoo.state.mode = 'ok';
  fakeOdoo.state.calls.length = 0;
  fakeOdoo.state.productivity.length = 0;
  for (const id of [RAVI, MEERA, 503]) Object.assign(odooEmployee(id), { active: true });
  setPhoto(RAVI, photo({ looks: { ravi: 1 } }));
  setPhoto(MEERA, photo({ looks: { meera: 1 } }));
  setPhoto(503, false);
  await Promise.all([FaceProfile.deleteMany({}), ProductionEntry.deleteMany({}), ProductionAudit.deleteMany({}), KioskSession.deleteMany({})]);
  await ProductionEmployee.updateMany({ odooEmployeeId: { $in: [RAVI, MEERA, 503] } }, { $set: { kioskEnabled: true, odooActive: true } });
  const saved = await raw('PUT', '/production/settings', { token: manager, body: { enabled: true, faceLogin: true } });
  assert.equal(saved.body.data.faceLogin, true);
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

describe('recognition', () => {
  test('an enrolled employee is signed in as themselves, sees their own tasks and their report carries their name', async () => {
    assert.equal((await enroll(RAVI)).body.data.status, 'ready');
    await enroll(MEERA);
    const res = await showFace({ ravi: 1, stranger: 0.5 });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.body.data).sort(), ['employee', 'idleSeconds', 'sessionToken']);
    assert.deepEqual(res.body.data.employee, { name: 'Ravi Kumar', firstName: 'Ravi' });
    const s = { device: devices[0], session: res.body.data.sessionToken };
    const tasks = (await raw('GET', '/kiosk/tasks', s)).body.data.map((t) => t.workorderId).sort((a, b) => a - b);
    assert.deepEqual(tasks, [67, 70]); // 71 is assigned to Meera
    assert.equal((await raw('POST', '/kiosk/entries', { ...s, key: 'face-report-key-000000001', body: { workorderId: 71, quantity: '1' } })).status, 403);
    assert.equal((await raw('POST', '/kiosk/entries', { ...s, key: 'face-report-key-000000002', body: { workorderId: 67, quantity: '5' } })).status, 201);
    assert.equal(fakeOdoo.state.productivity[0].employee_id, RAVI);
    assert.match((await ProductionAudit.findOne({ action: 'login' })).detail, /^face/);
  });

  test('strangers, weak matches and faces like two employees are refused', async () => {
    refused(await showFace({ ravi: 1 }), 'not_recognized'); // nobody enrolled
    await enroll(RAVI);
    await enroll(MEERA);
    refused(await showFace({ stranger: 1 }), 'not_recognized');
    refused(await showFace({ ravi: 0.45, stranger: 1 }), 'not_recognized'); // similarity 0.41
    refused(await showFace({ ravi: 1, meera: 0.95 }), 'ambiguous');
    assert.equal(await KioskSession.countDocuments(), 0);
    assert.equal(await ProductionAudit.countDocuments({ action: 'face_failed' }), 4);
    assert.ok(await ProductionAudit.exists({ detail: 'best match 0.41, needs 0.5' })); // for HR, not in the reply
  });

  test('two employees with the same photo: neither can sign in and HR is told', async () => {
    setPhoto(MEERA, odooEmployee(RAVI).image_1920);
    await enroll(RAVI);
    await enroll(MEERA);
    refused(await showFace({ ravi: 1 }), 'ambiguous');
    assert.equal((await access(RAVI)).looksLike, 'Meera Nair');
  });

  test('several faces, no face, a printed photo, a face turned away and a swapped person are refused', async () => {
    await enroll(RAVI);
    const attempt = async (edit) => {
      const { challengeId } = await challenge();
      const frames = film({ ravi: 1 });
      return raw('POST', '/kiosk/face/identify', { device: devices[0], body: { challengeId, frames: edit(frames) } });
    };
    refused(await attempt((f) => [photo({ looks: { ravi: 1 } }, { looks: { meera: 1 } }), ...f.slice(1)]), 'multiple_faces');
    refused(await attempt((f) => [photo(), ...f.slice(1)]), 'no_face');
    refused(await attempt(() => film({ ravi: 1 }, { live: 0.1 })), 'not_live');
    refused(await attempt((f) => [f[0], f[1], photo({ looks: { ravi: 1 }, turn: 0.6 })]), 'no_face');
    refused(await attempt((f) => [f[0], f[1], photo({ looks: { stranger: 1 } })]), 'not_live');
    assert.equal((await attempt((f) => [f[0], f[1], photo({ looks: { ravi: 1 }, live: 0.5 })])).status, 200); // one weak picture
    refused(await attempt((f) => f.slice(0, 1)), 'bad_frames', 400);
    refused(await attempt(() => 'x'), 'bad_frames', 400);
  });
});

describe('early Odoo check', () => {
  const asked = () => fakeOdoo.state.calls.filter((c) => c === 'hr.employee.search_read').length;

  test('Odoo is asked once per sign-in, and not at all for a printed photo or a stranger', async () => {
    await enroll(RAVI);
    await enroll(MEERA);
    let before_ = asked();
    assert.equal((await showFace({ ravi: 1 })).status, 200);
    assert.equal(asked() - before_, 1);
    before_ = asked();
    refused(await showFace({ ravi: 1 }, { front: { live: 0.1 } }), 'not_live');
    refused(await showFace({ stranger: 1 }), 'not_recognized');
    assert.equal(asked(), before_);
  });

  test('a first picture that looks like someone else does not decide who signs in', async () => {
    await enroll(RAVI);
    await enroll(MEERA);
    const { challengeId } = await challenge();
    const frames = [photo({ looks: { meera: 1, ravi: 0.75 } }), ...film({ ravi: 1, meera: 0.1 }).slice(1)];
    const res = await raw('POST', '/kiosk/face/identify', { device: devices[0], body: { challengeId, frames } });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.employee.firstName, 'Ravi');
  });
});

describe('forged requests', () => {
  test('an employee ID or a claimed match from the tablet is ignored', async () => {
    await enroll(RAVI);
    const claim = { employeeId: 'EMP001', odooEmployeeId: RAVI, matched: true, score: 1 };
    refused(await raw('POST', '/kiosk/face/identify', { device: devices[0], body: claim }), 'expired');
    const { challengeId } = await challenge();
    refused(await raw('POST', '/kiosk/face/identify', { device: devices[0], body: { ...claim, challengeId, frames: film({ stranger: 1 }) } }), 'not_recognized');
  });

  test('a challenge works once, on its own tablet, for a short time', async () => {
    await enroll(RAVI);
    const { challengeId } = await challenge();
    const body = { challengeId, frames: film({ ravi: 1 }) };
    refused(await raw('POST', '/kiosk/face/identify', { device: devices[1], body }), 'expired');
    const both = await Promise.all([1, 2].map(() => raw('POST', '/kiosk/face/identify', { device: devices[0], body })));
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 401]); // replay
    const late = await challenge();
    await FaceChallenge.updateOne({ _id: late.challengeId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    refused(await raw('POST', '/kiosk/face/identify', { device: devices[0], body: { challengeId: late.challengeId, frames: film({ ravi: 1 }) } }), 'expired');
    assert.equal((await raw('POST', '/kiosk/face/challenge', { device: 'kiosk_not-registered' })).status, 401);
  });

  test('a template copied onto another employee in the database is rejected', async () => {
    await enroll(RAVI);
    await enroll(MEERA);
    const { template } = await FaceProfile.findOne({ odooEmployeeId: RAVI });
    await FaceProfile.updateOne({ odooEmployeeId: MEERA }, { $set: { template } });
    refused(await quietly(() => showFace({ ravi: 1 })), 'unavailable', 503);
    assert.equal((await raw('GET', '/face-access', { token: hr })).status, 200); // HR can still repair it
  });
});

describe('Odoo is the authority', () => {
  test('missing or unusable photos are reported and do not enable face login', async () => {
    const status = async (image) => {
      setPhoto(503, image);
      return (await enroll(503)).body.data.status;
    };
    assert.equal((await access(503)).hasPhoto, false);
    assert.equal(await status(false), 'no_photo');
    assert.equal(await status(Buffer.from('<svg/>').toString('base64')), 'no_photo');
    assert.equal(await status(photo()), 'no_face');
    assert.equal(await status(photo({ looks: { arjun: 1 } }, { looks: { ravi: 1 } })), 'multiple_faces');
    assert.equal(await status(photo({ looks: { arjun: 1 }, width: 20 })), 'low_quality');
    assert.equal((await FaceProfile.findOne()).template, null);
    assert.equal(await status(photo({ looks: { arjun: 1 } })), 'ready');
  });

  test('a photo changed in Odoo takes effect at the next sign-in; a removed photo stops face login', async () => {
    await enroll(RAVI);
    setPhoto(RAVI, photo({ looks: { arjun: 1 } }));
    refused(await showFace({ ravi: 1 }), 'not_recognized');
    assert.equal((await showFace({ arjun: 1 })).status, 200);
    setPhoto(RAVI, false);
    await refreshAllProfiles();
    refused(await showFace({ arjun: 1 }), 'not_recognized');
    assert.equal((await access(RAVI)).status, 'no_photo');
  });

  test('archived in Odoo: refused at once, signed out, template deleted, consent needed again', async () => {
    await enroll(RAVI);
    const s = { device: devices[0], session: (await showFace({ ravi: 1 })).body.data.sessionToken };
    odooEmployee(RAVI).active = false;
    refused(await showFace({ ravi: 1 }, { device: devices[1] }), 'not_allowed', 403);
    assert.equal((await raw('GET', '/kiosk/tasks', s)).status, 401);
    const row = await FaceProfile.findOne().lean();
    assert.deepEqual([row.template, row.photoHash, row.consentAt, row.status], [null, null, null, 'inactive']);
  });

  test('Odoo down: recently confirmed employees can sign in, older ones must use their PIN', async () => {
    await enroll(RAVI);
    fakeOdoo.state.mode = 'down';
    await quietly(async () => {
      assert.equal((await showFace({ ravi: 1 })).status, 200);
      await FaceProfile.updateMany({}, { $set: { checkedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) } });
      refused(await showFace({ ravi: 1 }), 'unavailable', 503);
      assert.equal((await enroll(MEERA)).status, 502);
      assert.equal((await access(MEERA)).hasPhoto, null);
    });
  });
});

describe('face recorded with the camera', () => {
  test('an employee without an Odoo photo is recorded by HR and can sign in', async () => {
    const res = await record(503, film({ arjun: 1 }));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.status, 'ready');
    const row = await access(503);
    assert.deepEqual([row.hasPhoto, row.status, row.source, row.enabled], [false, 'ready', 'camera', true]);
    assert.equal((await showFace({ arjun: 1 })).status, 200);
    assert.equal(await ProductionAudit.countDocuments({ action: 'face_record', outcome: 'ok' }), 1);
  });

  test('an old Odoo photo is replaced, and no Odoo sync, photo change or refresh brings it back', async () => {
    setPhoto(RAVI, photo({ looks: { ravi: 0.3, stranger: 1 } }));
    await enroll(RAVI);
    refused(await showFace({ ravi: 1 }), 'not_recognized');
    assert.equal((await record(RAVI, film({ ravi: 1 }))).status, 200);
    for (const image of [photo({ looks: { stranger: 1 } }), false]) {
      setPhoto(RAVI, image);
      await refreshAllProfiles({ force: true });
      assert.equal((await raw('POST', `/face-access/${await mongoId(RAVI)}/refresh`, { token: hr })).body.data.status, 'ready');
      assert.equal((await showFace({ ravi: 1 })).status, 200);
    }
    refused(await showFace({ stranger: 1 }), 'not_recognized');
  });

  test('a photo refresh that was already running does not overwrite the recorded face', async () => {
    await enroll(RAVI);
    const stale = await FaceProfile.findOne({ odooEmployeeId: RAVI }).lean();
    setPhoto(RAVI, photo({ looks: { stranger: 1 } }));
    await record(RAVI, film({ ravi: 1 }));
    assert.equal(await refreshProfile(stale, { force: true }), null);
    assert.equal((await showFace({ ravi: 1 })).status, 200);
  });

  test('unusable pictures are refused without signing HR out, and the earlier face keeps working', async () => {
    await enroll(RAVI);
    const cases = [
      ['not_live', film({ ravi: 1 }, { live: 0.1 })],
      ['no_face', film({ ravi: 1 }, { turn: 0.6 })],
      ['no_face', film({ ravi: 1 }, { width: 40 })],
      ['multiple_faces', [1, 2, 3].map(() => photo({ looks: { ravi: 1 } }, { looks: { arjun: 1 } }))],
      ['not_live', [...film({ ravi: 1 }).slice(1), photo({ looks: { arjun: 1 } })]],
      ['bad_frames', undefined],
    ];
    for (const [reason, frames] of cases) {
      assert.equal((await record(RAVI, frames)).status, 422, reason);
      assert.equal((await ProductionAudit.findOne({ action: 'face_record' }).sort('-_id')).outcome, reason);
    }
    assert.equal((await access(RAVI)).source, 'odoo');
    assert.equal((await showFace({ ravi: 1 })).status, 200);
  });

  test('a face that belongs to another employee is refused and HR is told whose it is', async () => {
    await enroll(RAVI);
    const res = await record(503, film({ ravi: 1 }));
    assert.equal(res.status, 409);
    assert.match(res.body.message, /Ravi Kumar/);
    assert.equal(await FaceProfile.countDocuments({ odooEmployeeId: 503 }), 0);
    assert.equal((await record(RAVI, film({ ravi: 1 }))).status, 200); // their own face is fine
  });

  test('needs consent, HR access and an employee who is active in Odoo', async () => {
    assert.equal((await record(503, film({ arjun: 1 }), { consent: false, note: 'Signed form' })).status, 400);
    assert.equal((await record(503, film({ arjun: 1 }), { consent: true, note: '' })).status, 400);
    assert.equal((await record(503, film({ arjun: 1 }), undefined, manager)).status, 403);
    assert.equal((await record(503, film({ arjun: 1 }), undefined, null)).status, 401);
    fakeOdoo.state.mode = 'down';
    assert.equal((await quietly(() => record(503, film({ arjun: 1 })))).status, 502);
    fakeOdoo.state.mode = 'ok';
    odooEmployee(503).active = false;
    assert.equal((await record(503, film({ arjun: 1 }))).status, 400);
    assert.equal(await FaceProfile.countDocuments(), 0);
  });

  test('archived in Odoo: the recorded face is deleted too', async () => {
    await record(503, film({ arjun: 1 }));
    odooEmployee(503).active = false;
    await refreshAllProfiles();
    const row = await FaceProfile.findOne().lean();
    assert.deepEqual([row.template, row.consentAt, row.status], [null, null, 'inactive']);
  });

  test('recording again keeps the HR and kiosk switches; a new face model asks for a new recording', async () => {
    await record(503, film({ arjun: 1 }));
    const id = await mongoId(503);
    await raw('PATCH', `/face-access/${id}`, { token: hr, body: { enabled: false } });
    await raw('PATCH', `/production/employees/${id}`, { token: manager, body: { kioskEnabled: false } });
    await record(503, film({ arjun: 1 }));
    const row = await access(503);
    assert.deepEqual([row.enabled, row.kioskEnabled], [false, false]);
    await FaceProfile.updateOne({}, { $set: { modelVersion: 'older' } });
    await refreshAllProfiles();
    assert.equal((await access(503)).status, 'outdated');
  });

  test('the template is encrypted, the pictures are not stored and nothing is written to Odoo', async () => {
    const frames = film({ arjun: 1 });
    const res = await record(503, frames);
    const row = await FaceProfile.findOne().lean();
    assert.match(row.template, /^v1:/);
    const list = await raw('GET', '/face-access', { token: hr });
    for (const { text } of [res, list]) assert.ok(!text.includes(row.template));
    assert.ok(!JSON.stringify([row, await ProductionAudit.find().lean()]).includes(frames[0]));
    for (const c of fakeOdoo.state.calls) assert.match(c, /^hr\.employee\.(search_read|fields_get)$/);
  });
});

describe('consent, privacy and HR controls', () => {
  test('no photo is read before consent is recorded', async () => {
    assert.equal((await enroll(RAVI, { consent: false, note: 'Signed form' })).status, 400);
    assert.equal((await enroll(RAVI, { consent: true, note: '' })).status, 400);
    assert.equal((await raw('POST', `/face-access/${await mongoId(RAVI)}/refresh`, { token: hr })).status, 400);
    await raw('POST', '/face-access/refresh', { token: hr });
    assert.equal(await FaceProfile.countDocuments(), 0);
  });

  test('HR can turn face login off and on, and delete everything when consent is withdrawn', async () => {
    await enroll(RAVI);
    const id = await mongoId(RAVI);
    assert.equal((await raw('PATCH', `/face-access/${id}`, { token: hr, body: { enabled: false } })).status, 200);
    refused(await showFace({ ravi: 1 }), 'not_allowed', 403);
    await raw('PATCH', `/face-access/${id}`, { token: hr, body: { enabled: true } });
    const s = { device: devices[0], session: (await showFace({ ravi: 1 })).body.data.sessionToken };
    assert.equal((await raw('DELETE', `/face-access/${id}`, { token: hr })).status, 200);
    assert.equal(await FaceProfile.countDocuments(), 0);
    assert.equal((await raw('GET', '/kiosk/tasks', s)).status, 401);
    refused(await showFace({ ravi: 1 }), 'not_recognized');
  });

  test('a production manager can stop kiosk access but cannot touch face data; nobody else can either', async () => {
    await enroll(RAVI);
    await raw('PATCH', `/production/employees/${await mongoId(RAVI)}`, { token: manager, body: { kioskEnabled: false } });
    refused(await showFace({ ravi: 1 }), 'not_allowed', 403);
    assert.equal((await raw('GET', '/face-access', {})).status, 401);
    for (const role of ['production', 'sales', 'admin']) {
      const token = await tokenFor(role);
      assert.equal((await raw('GET', '/face-access', { token })).status, 403, role);
      assert.equal((await enroll(RAVI, undefined, token)).status, 403, role);
    }
    assert.equal((await raw('GET', '/face-access', { token: await tokenFor('superadmin') })).status, 200);
  });

  test('templates are encrypted and never leave the server; no picture is stored or logged', async () => {
    await enroll(RAVI);
    const image = odooEmployee(RAVI).image_1920;
    const signIn = await showFace({ ravi: 1 });
    await showFace({ stranger: 1 });
    const row = await FaceProfile.findOne().lean();
    assert.match(row.template, /^v1:/);
    const replies = [signIn, await raw('GET', '/face-access', { token: hr }), await raw('GET', '/face-access/events', { token: hr }), await raw('GET', '/production/employees', { token: manager }), await raw('GET', '/production/audit', { token: manager })];
    for (const { text } of replies) for (const secret of [row.template, row.photoHash, image]) assert.ok(!text.includes(secret));
    assert.ok(!JSON.stringify([row, await ProductionAudit.find().lean()]).includes(image));
  });

  test('face login never writes to Odoo and never touches attendance', async () => {
    await enroll(RAVI);
    const s = { device: devices[0], session: (await showFace({ ravi: 1 })).body.data.sessionToken };
    await raw('POST', '/kiosk/logout', s);
    assert.ok(fakeOdoo.state.calls.length);
    for (const c of fakeOdoo.state.calls) assert.match(c, /^hr\.employee\.(search_read|fields_get)$/);
  });
});

describe('recognition service on the factory network', () => {
  const SERVICE_KEY = '44'.repeat(32);
  const syncToken = crypto.createHmac('sha256', Buffer.from(SERVICE_KEY, 'hex')).update('face-service-sync').digest('hex');
  beforeEach(() => Object.assign(env.face, { serviceUrl: 'https://192.168.1.50:8443', serviceKey: SERVICE_KEY }));
  after(() => Object.assign(env.face, { serviceUrl: '', serviceKey: '' }));

  const templates = async (version = '') => {
    const res = await raw('GET', `/face-service/templates?version=${version}`, { token: syncToken });
    assert.equal(res.status, 200, res.text);
    return unseal('templates', res.body.data.sealed);
  };
  const verify = (challengeId, result, device = devices[0]) => raw('POST', '/kiosk/face/verify', { device, body: { challengeId, result, elapsedMs: 700 } });
  // What the service answers after recognising this person
  const recognised = async (id, extra = {}) => {
    const { challengeId } = await challenge();
    const person = (await templates()).people.find((p) => p.id === id);
    return [challengeId, seal('result', { cid: challengeId, id, v: person?.v, score: 0.8, ms: { total: 60 }, ...extra })];
  };

  test('a sealed answer signs the employee in; the time taken is recorded; pictures are not accepted here', async () => {
    await enroll(RAVI);
    assert.equal((await raw('GET', '/kiosk/device', { device: devices[0] })).body.data.faceService, 'https://192.168.1.50:8443');
    const { challengeId, ticket } = await challenge();
    assert.equal(unseal('ticket', ticket).id, challengeId);
    const res = await verify(...(await recognised(RAVI)));
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.data.employee.name, 'Ravi Kumar');
    const login = await ProductionAudit.findOne({ action: 'login' });
    assert.ok(login.durationMs >= 700 && login.durationMs < 5000);
    assert.match(login.detail, /^face \(match 0\.80; service ms: .*total 60\)$/);
    assert.equal((await showFace({ ravi: 1 })).status, 409);
  });

  test('forged, replayed, borrowed and mislabelled answers are refused', async () => {
    await enroll(RAVI);
    const [id, result] = await recognised(RAVI);
    const flipped = `${result.slice(0, 30)}${result[30] === 'A' ? 'B' : 'A'}${result.slice(31)}`;
    for (const bad of [undefined, 'x', JSON.stringify({ cid: id, id: RAVI }), flipped, seal('ticket', unseal('result', result))]) {
      refused(await verify((await challenge()).challengeId, bad), 'bad_frames', 400);
    }
    refused(await verify((await challenge()).challengeId, result), 'bad_frames', 400); // made for another attempt
    refused(await verify(id, result, devices[1]), 'expired');
    const both = await Promise.all([verify(id, result), verify(id, result)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 401]);
  });

  test('refusals of the service are shown and logged; unknown ones never sign anyone in', async () => {
    await enroll(RAVI);
    const refusal = async (reason) => {
      const { challengeId } = await challenge();
      return verify(challengeId, seal('result', { cid: challengeId, id: RAVI, reason, detail: 'live score 0.20' }));
    };
    refused(await refusal('not_live'), 'not_live');
    refused(await refusal('ambiguous'), 'ambiguous');
    refused(await quietly(() => refusal('constructor')), 'unavailable', 503);
    assert.ok(await ProductionAudit.exists({ outcome: 'not_live', detail: 'live score 0.20' }));
    assert.equal(await KioskSession.countDocuments(), 0);
  });

  test('disabled, withdrawn or re-photographed employees are refused even if the service has old templates', async () => {
    await enroll(RAVI);
    const id = await mongoId(RAVI);
    const [first, second, third] = [await recognised(RAVI), await recognised(RAVI), await recognised(RAVI)];
    await raw('PATCH', `/face-access/${id}`, { token: hr, body: { enabled: false } });
    refused(await verify(...first), 'not_allowed', 403);
    await raw('PATCH', `/face-access/${id}`, { token: hr, body: { enabled: true } });
    setPhoto(RAVI, photo({ looks: { arjun: 1 } }));
    await refreshAllProfiles();
    refused(await verify(...second), 'not_recognized');
    await raw('DELETE', `/face-access/${id}`, { token: hr });
    refused(await verify(...third), 'not_recognized');
  });

  test('Odoo is asked right after a quick sign-in: an archived employee is signed out', async () => {
    await enroll(RAVI);
    odooEmployee(RAVI).active = false;
    const res = await verify(...(await recognised(RAVI)));
    assert.equal(res.status, 200, res.text);
    const s = { device: devices[0], session: res.body.data.sessionToken };
    let status = 200;
    for (let i = 0; i < 100 && status === 200; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      status = (await raw('GET', '/kiosk/tasks', s)).status;
    }
    assert.equal(status, 401);
    // Not checked recently: Odoo is asked first
    await enroll(MEERA);
    const answer = await recognised(MEERA);
    await FaceProfile.updateMany({}, { $set: { checkedAt: new Date(Date.now() - 20 * 60 * 1000) } });
    odooEmployee(MEERA).active = false;
    refused(await verify(...answer), 'not_allowed', 403);
  });

  test('templates go only to the service, sealed, and only when something changed', async () => {
    await enroll(RAVI);
    for (const token of [undefined, 'wrong', hr]) assert.equal((await raw('GET', '/face-service/templates', { token })).status, 401);
    assert.equal((await raw('GET', '/face-service/templates', { device: devices[0] })).status, 401);
    const { version, people, limits } = await templates();
    assert.deepEqual(people.map((p) => p.id), [RAVI]);
    assert.equal(Buffer.from(people[0].t, 'base64').length, 16); // 4 numbers in the fake engine
    assert.equal(limits.threshold, env.face.threshold);
    const res = await raw('GET', '/face-service/templates', { token: syncToken });
    assert.ok(!res.text.includes(people[0].t));
    assert.deepEqual(await templates(version), { unchanged: true });
    await enroll(MEERA);
    assert.equal((await templates(version)).people.length, 2);
    env.face.serviceUrl = '';
    assert.equal((await raw('GET', '/face-service/templates', { token: syncToken })).status, 401);
  });
});

describe('sessions and fallback', () => {
  test('the next employee replaces the previous session; logout and the idle limit end it', async () => {
    await enroll(RAVI);
    await enroll(MEERA);
    const ravi = { device: devices[0], session: (await showFace({ ravi: 1 })).body.data.sessionToken };
    const meera = { device: devices[0], session: (await showFace({ meera: 1 })).body.data.sessionToken };
    assert.equal((await raw('GET', '/kiosk/tasks', ravi)).status, 401);
    assert.equal((await raw('GET', '/kiosk/tasks', meera)).status, 200);
    await raw('POST', '/kiosk/logout', meera);
    assert.equal((await raw('GET', '/kiosk/tasks', meera)).status, 401);
    const again = { device: devices[0], session: (await showFace({ meera: 1 })).body.data.sessionToken };
    await KioskSession.updateMany({}, { $set: { idleUntil: new Date(Date.now() - 1000) } });
    assert.equal((await raw('GET', '/kiosk/tasks', again)).status, 401);
  });

  test('HR sees the small Odoo photo, other roles do not', async () => {
    const jpeg = Buffer.from('ffd8ffe000104a46494600010100', 'hex').toString('base64');
    odooEmployee(RAVI).image_128 = jpeg;
    odooEmployee(MEERA).image_128 = Buffer.from('<?xml version="1.0"?><svg/>').toString('base64');
    const ravi = await access(RAVI);
    assert.deepEqual([ravi.hasPhoto, ravi.photo], [true, `data:image/jpeg;base64,${jpeg}`]);
    const meera = await access(MEERA);
    assert.deepEqual([meera.hasPhoto, meera.photo], [false, null]);
    const other = await raw('GET', '/face-access', { token: manager });
    assert.equal(other.status, 403);
    assert.ok(!other.text.includes(jpeg));
  });

  test('accounts with ticked sections need the Kiosk Face Login tick', async () => {
    const account = async (permissions) => (await Admin.create({ name: 'Ticks', email: `ticks-${Math.random()}@example.com`, password: 'password123', role: 'hr', permissions })).generateToken();
    const others = await account(SECTION_KEYS.filter((k) => k !== 'faceLogin'));
    assert.equal((await raw('GET', '/face-access', { token: others })).status, 403);
    assert.equal((await enroll(RAVI, undefined, others)).status, 403);
    const ticked = await account(['faceLogin']);
    assert.equal((await raw('GET', '/face-access', { token: ticked })).status, 200);
    assert.equal((await enroll(RAVI, undefined, ticked)).body.data.status, 'ready');
    assert.equal((await raw('GET', '/production/monitor', { token: ticked })).status, 403);
  });

  test('enrolling turns the kiosk on; a manager can still turn it off', async () => {
    await ProductionEmployee.updateOne({ odooEmployeeId: RAVI }, { $set: { kioskEnabled: false } });
    await enroll(RAVI);
    assert.equal((await access(RAVI)).kioskEnabled, true);
    assert.equal((await showFace({ ravi: 1 })).status, 200);
    const id = await mongoId(RAVI);
    await raw('PATCH', `/production/employees/${id}`, { token: manager, body: { kioskEnabled: false } });
    await raw('POST', `/face-access/${id}/refresh`, { token: hr });
    assert.equal((await access(RAVI)).kioskEnabled, false);
  });

  test('ID + PIN works without consent, with face login off and without an encryption key', async () => {
    await raw('PATCH', `/production/employees/${await mongoId(RAVI)}`, { token: manager, body: { pin: '2580' } });
    const pin = () => raw('POST', '/kiosk/identify', { device: devices[0], body: { employeeId: 'EMP001', pin: '2580' } });
    assert.equal((await pin()).status, 200);
    await ProductionSettings.updateOne({}, { $set: { faceLogin: false } });
    assert.equal((await raw('GET', '/kiosk/device', { device: devices[0] })).body.data.faceLogin, false);
    assert.equal((await raw('POST', '/kiosk/face/challenge', { device: devices[0] })).status, 503);
    assert.equal((await pin()).status, 200);
    await ProductionSettings.updateOne({}, { $set: { faceLogin: true } });
    const { encryptionKey } = env.ai;
    env.ai.encryptionKey = '';
    assert.equal((await raw('GET', '/kiosk/device', { device: devices[0] })).body.data.faceLogin, false);
    assert.equal((await pin()).status, 200);
    env.ai.encryptionKey = encryptionKey;
    assert.equal((await raw('GET', '/kiosk/device', { device: devices[0] })).body.data.faceLogin, true);
  });
});
