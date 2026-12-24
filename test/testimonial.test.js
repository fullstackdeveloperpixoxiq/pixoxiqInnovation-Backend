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
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-testimonial-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_testimonial_test`;
}
process.env.MONGO_URI = mongoUri;
process.env.JWT_SECRET = 'test-secret-for-testimonial-tests-only-0123456789';
process.env.AI_ENCRYPTION_KEY = '33'.repeat(32);
process.env.NODE_ENV = 'test';

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Admin } = await import('../src/models/Admin.js');

let server;
let baseUrl;
let token;
let ipSeq = 0;
const ip = () => `10.41.0.${(++ipSeq % 250) + 1}`;

const { default: Testimonial } = await import('../src/models/Testimonial.js');
const { default: StoredFile } = await import('../src/models/StoredFile.js');
const { importOriginalTestimonials } = await import('../src/controllers/testimonialController.js');

const call = async (method, p, { body, auth = token, from = ip() } = {}) => {
  const isForm = body instanceof FormData;
  const res = await fetch(`${baseUrl}/api${p}`, {
    method,
    headers: { 'X-Forwarded-For': from, ...(auth && { Authorization: `Bearer ${auth}` }), ...(body && !isForm && { 'Content-Type': 'application/json' }) },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const form = (fields, photo) => {
  const f = new FormData();
  Object.entries(fields).forEach(([k, v]) => f.append(k, v));
  if (photo) f.append('photo', new Blob([photo], { type: 'image/png' }), 'p.png');
  return f;
};
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
const REVIEW = { quote: 'Great work on our prototype.', name: 'Test Client', designation: 'CEO', company: 'Test Co', email: 'client@example.com', rating: '4', consent: 'true' };

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const admin = await Admin.create({ name: 'Super', email: 'super@example.com', password: 'password123', role: 'superadmin' });
  token = admin.generateToken();
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await mongoose.disconnect();
  if (mongodProc) {
    mongodProc.kill();
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(mongoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe('testimonials', () => {
  let link;
  let reviewId;

  test('the original reviews are imported once and stay deleted', async () => {
    await Promise.all([importOriginalTestimonials(), importOriginalTestimonials()]);
    const pub = await call('GET', '/public/testimonials', { auth: null });
    assert.equal(pub.body.data.length, 4);
    assert.equal(pub.body.data[0].name, 'Product Manager');
    assert.equal((await call('DELETE', `/testimonials/${pub.body.data[0].id}`)).status, 200);
    await importOriginalTestimonials();
    assert.equal(await Testimonial.countDocuments(), 3);
  });

  test('admin API needs login and the section permission', async () => {
    assert.equal((await call('GET', '/testimonials', { auth: null })).status, 401);
    const make = async (email, permissions) => (await Admin.create({ name: 'Staff', email, password: 'password123', role: 'admin', permissions })).generateToken();
    assert.equal((await call('GET', '/testimonials', { auth: await make('a@example.com', ['services']) })).status, 403);
    assert.equal((await call('GET', '/testimonials', { auth: await make('b@example.com', ['testimonials']) })).status, 200);
  });

  test('a client review stays private until an admin publishes it; email is never public', async () => {
    const { url } = (await call('GET', '/testimonials/review-link')).body.data;
    link = `/public/review/${url.split('/review/')[1]}`;
    assert.equal((await call('GET', link, { auth: null })).status, 200);
    assert.equal((await call('POST', link, { auth: null, body: form({ ...REVIEW, status: 'published', source: 'admin' }, PNG) })).status, 201);

    const list = (await call('GET', '/testimonials?status=pending')).body;
    assert.equal(list.counts.pending, 1);
    reviewId = list.data[0].id;
    assert.equal(list.data[0].source, 'client');
    assert.equal(list.data[0].email, 'client@example.com');
    assert.equal((await call('GET', '/public/testimonials', { auth: null })).body.data.length, 3);

    assert.equal((await call('PATCH', `/testimonials/${reviewId}/status`, { body: { status: 'published' } })).status, 200);
    const [first] = (await call('GET', '/public/testimonials', { auth: null })).body.data;
    assert.equal(first.name, 'Test Client');
    assert.equal(first.rating, 4);
    assert.ok(first.photoUrl);
    assert.equal('email' in first, false);

    await call('PATCH', `/testimonials/${reviewId}/status`, { body: { status: 'hidden' } });
    assert.equal((await call('GET', '/public/testimonials', { auth: null })).body.data.length, 3);
  });

  test("staff cannot change a client's words or rating", async () => {
    const res = await call('PUT', `/testimonials/${reviewId}`, { body: form({ quote: 'Changed by staff member', rating: '5', company: 'Test Company' }) });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.quote, REVIEW.quote);
    assert.equal(res.body.data.rating, 4);
    assert.equal(res.body.data.company, 'Test Company');
  });

  test('invalid reviews are refused and leave no photo', async () => {
    const files = await StoredFile.countDocuments();
    const total = await Testimonial.countDocuments();
    for (const bad of [{ consent: 'false' }, { rating: '9' }, { rating: '' }, { quote: 'short' }, { email: 'nope' }, { company: ' ' }, { name: '' }]) {
      const res = await call('POST', link, { auth: null, body: form({ ...REVIEW, ...bad }, PNG) });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.ok(res.body.details[Object.keys(bad)[0]], JSON.stringify(res.body));
    }
    assert.equal((await call('POST', link, { auth: null, body: form(REVIEW, Buffer.from('not really an image')) })).status, 400);
    assert.equal(await StoredFile.countDocuments(), files);
    assert.equal(await Testimonial.countDocuments(), total);
  });

  test('a review is never dropped when the browser fills an extra field', async () => {
    assert.equal((await call('POST', link, { auth: null, body: form({ ...REVIEW, name: 'Autofill Client', website: 'https://example.com' }) })).status, 201);
    const saved = await Testimonial.findOne({ name: 'Autofill Client' });
    assert.equal(saved?.status, 'pending');
    await saved.deleteOne();
  });

  test('admin adds, edits and deletes; deleting removes the photo', async () => {
    const add = await call('POST', '/testimonials', { body: form({ quote: 'Added by an admin here', name: 'Someone', rating: '5' }, PNG) });
    assert.equal(add.status, 201, JSON.stringify(add.body));
    assert.equal(add.body.data.status, 'published');
    const edit = await call('PUT', `/testimonials/${add.body.data.id}`, { body: form({ quote: 'Edited by an admin here', removePhoto: 'true' }) });
    assert.equal(edit.body.data.quote, 'Edited by an admin here');
    assert.equal(edit.body.data.photoUrl, null);
    assert.equal((await call('DELETE', `/testimonials/${add.body.data.id}`)).status, 200);
    await call('DELETE', `/testimonials/${reviewId}`);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await StoredFile.countDocuments({ purpose: 'testimonial/photo' }), 0);
  });

  test('resetting the link stops the old one; submissions are rate limited', async () => {
    const fresh = (await call('POST', '/testimonials/review-link/reset')).body.data.url;
    assert.equal((await call('GET', link, { auth: null })).status, 404);
    assert.equal((await call('POST', link, { auth: null, body: form(REVIEW) })).status, 404);
    const next = `/public/review/${fresh.split('/review/')[1]}`;
    const codes = [];
    for (let i = 0; i < 11; i += 1) codes.push((await call('POST', next, { auth: null, from: '10.99.0.1', body: form(REVIEW) })).status);
    assert.equal(codes[9], 201);
    assert.equal(codes[10], 429);
  });
});
