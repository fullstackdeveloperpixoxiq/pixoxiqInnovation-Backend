import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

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
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-notification-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_notification_test`;
}
process.env.MONGO_URI = mongoUri;
process.env.JWT_SECRET = 'test-secret-for-notification-tests-only-0123456789';
process.env.AI_ENCRYPTION_KEY = '33'.repeat(32);
process.env.NODE_ENV = 'test';

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Admin } = await import('../src/models/Admin.js');

let server;
let baseUrl;

const { default: Testimonial } = await import('../src/models/Testimonial.js');
const { default: User } = await import('../src/models/User.js');
const { default: Message } = await import('../src/models/Message.js');
const { default: ProductionAlert } = await import('../src/models/ProductionAlert.js');
const { default: Subscriber } = await import('../src/models/Subscriber.js');

const call = async (admin, method = 'GET', path = '', body) => {
  const res = await fetch(`${baseUrl}/api/notifications${path}`, {
    method,
    headers: { Authorization: `Bearer ${admin.generateToken()}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const types = (r) => r.body.data.items.map((i) => i.type).sort();
const addAdmin = (role, extra = {}) =>
  Admin.create({ name: role, email: `${role}-${Math.random().toString(36).slice(2)}@test.local`, password: 'password123', role, ...extra });

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 20000 });
  await mongoose.connection.dropDatabase();
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  await Testimonial.create({ quote: 'Great work, thank you', name: 'Client', rating: 5, source: 'client' });
  await Testimonial.create({ quote: 'Typed in by an admin', name: 'Staff', rating: 5, source: 'admin' });
  await User.create({ name: 'Visitor', email: 'v@test.local', phone: '9999999999', password: 'password123' });
  await Message.create({ name: 'Buyer', email: 'b@test.local', message: 'Hello' });
  await Message.create({ name: 'Old', email: 'o@test.local', message: 'Old', createdAt: new Date(Date.now() - 40 * 86400000) });
  await Subscriber.create({ email: 'pending@test.local' });
  await Subscriber.create({ email: 's@test.local', status: 'subscribed', subscribedAt: new Date() });
});

after(async () => {
  server?.close();
  await mongoose.disconnect();
  if (mongodProc) {
    const exited = new Promise((r) => mongodProc.once('exit', r));
    mongodProc.kill();
    await exited;
    fs.rmSync(mongoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe('admin notifications', () => {
  test('superadmin sees recent activity of every kind', async () => {
    const r = await call(await addAdmin('superadmin'));
    assert.equal(r.status, 200);
    assert.deepEqual(types(r), ['message', 'registration', 'review', 'subscriber']);
    assert.equal(r.body.data.unread, 4);
  });

  test('marking as read is per account and keeps later activity unread', async () => {
    const [a, b] = [await addAdmin('superadmin'), await addAdmin('admin')];
    const { asOf } = (await call(a)).body.data;
    assert.equal((await call(a, 'POST', '/seen', { asOf })).status, 200);
    assert.equal((await call(a)).body.data.unread, 0);
    assert.equal((await call(b)).body.data.unread, 4);
    const late = await Message.create({ name: 'Late', email: 'l@test.local', message: 'Hi' });
    assert.equal((await call(a)).body.data.unread, 1);
    await late.deleteOne();
  });

  test('accounts only see sections they can open', async () => {
    assert.deepEqual(types(await call(await addAdmin('editor', { permissions: ['testimonials'] }))), ['review']);
    for (const role of ['hr', 'sales', 'production']) {
      const r = await call(await addAdmin(role));
      assert.equal(r.status, 200, role);
      assert.deepEqual(types(r), [], role);
    }
  });

  test('missing production reports show only while open, to accounts with Production', async () => {
    const alert = (key, status) => ProductionAlert.create({ key, status, periodKey: 'p', day: '2026-01-01', periodStart: new Date(), odooEmployeeId: 1, workorderId: 1, employeeName: 'Test worker', workorderName: 'Assembly' });
    await alert('a', 'open');
    await alert('b', 'resolved');
    const r = await call(await addAdmin('production'));
    assert.deepEqual(r.body.data.items.map((i) => [i.type, i.detail]), [['missingReport', 'Test worker · Assembly']]);
    assert.deepEqual(types(await call(await addAdmin('lead', { permissions: ['production'] }))), ['missingReport']);
    assert.deepEqual(types(await call(await addAdmin('hr'))), []);
    await ProductionAlert.deleteMany({});
  });

  test('needs a login', async () => {
    assert.equal((await fetch(`${baseUrl}/api/notifications`)).status, 401);
  });
});
