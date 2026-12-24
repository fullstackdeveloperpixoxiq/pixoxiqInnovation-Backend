// Integration tests for the home page "Our Process" section editor (/api/process, /api/public/process).
// Runs the real Express app against a throwaway MongoDB. Never touches the .env database.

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
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-process-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_process_test`;
}
process.env.MONGO_URI = mongoUri;
process.env.JWT_SECRET = 'test-secret-for-process-tests-only-0123456789';
process.env.AI_ENCRYPTION_KEY = '33'.repeat(32);
process.env.NODE_ENV = 'test';

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Admin } = await import('../src/models/Admin.js');

let server;
let baseUrl;
let token;
let ipSeq = 0;
const ip = () => `10.40.0.${(++ipSeq % 250) + 1}`;

const call = async (method, p, { body, auth = true, headers = {} } = {}) => {
  const isForm = body instanceof FormData;
  const res = await fetch(`${baseUrl}/api${p}`, {
    method,
    headers: { 'X-Forwarded-For': ip(), ...(auth && { Authorization: `Bearer ${token}` }), ...(body && !isForm && { 'Content-Type': 'application/json' }), ...headers },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
};
const upload = (data, name, type) => {
  const body = new FormData();
  body.append('file', new Blob([data], { type }), name);
  return call('POST', '/process/upload', { body });
};

const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(200, 7)]);

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const admin = await Admin.create({ name: 'Super', email: `super-${Date.now()}@example.com`, password: 'password123', role: 'superadmin' });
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

describe('our process section', () => {
  test('public endpoint returns the 12 default steps before anything is saved; admin API needs login', async () => {
    const pub = await call('GET', '/public/process', { auth: false });
    assert.equal(pub.status, 200);
    assert.equal(pub.body.data.steps.length, 12);
    assert.equal(pub.body.data.heading, 'From *Idea* to *Market*');
    assert.equal((await call('GET', '/process', { auth: false })).status, 401);
  });

  test('uploads an SVG and an MP4 (type checked from content), saves steps, serves them publicly', async () => {
    const svg = await upload(SVG, 'step.svg', 'image/svg+xml');
    assert.equal(svg.status, 201, JSON.stringify(svg.body));
    assert.equal(svg.body.data.type, 'svg');
    const mp4 = await upload(MP4, 'step.mp4', 'video/mp4');
    assert.equal(mp4.status, 201);
    assert.equal(mp4.body.data.type, 'video');
    // A text file renamed to .svg is refused
    assert.equal((await upload(Buffer.from('hello world, not an svg'), 'fake.svg', 'image/svg+xml')).status, 400);

    const { data } = (await call('GET', '/process')).body;
    const steps = data.steps.slice(0, 2).map((s) => ({ ...s }));
    steps[0].media = svg.body.data;
    steps[1].media = mp4.body.data;
    steps.push({ icon: 'Rocket', title: 'New step', description: 'Added', highlights: ['A', ' ', 'B'], media: { url: 'https://evil.example/x.svg', type: 'svg' } });
    const saved = await call('PUT', '/process', { body: { eyebrow: 'Process', heading: 'From *Idea* to *Shelf*', description: 'D', steps } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.data.steps.length, 3);
    assert.deepEqual(saved.body.data.steps[2].highlights, ['A', 'B']);
    // Outside media URLs are dropped
    assert.equal(saved.body.data.steps[2].media, null);

    const pub = (await call('GET', '/public/process', { auth: false })).body.data;
    assert.equal(pub.heading, 'From *Idea* to *Shelf*');
    assert.equal(pub.steps[0].media.type, 'svg');

    // The SVG is served sandboxed; the video answers byte-range requests
    const svgId = svg.body.data.url.split('/').pop();
    const svgFile = await call('GET', `/public/files/${svgId}`, { auth: false });
    assert.equal(svgFile.headers.get('content-type'), 'image/svg+xml');
    assert.match(svgFile.headers.get('content-security-policy'), /sandbox/);
    const mp4Id = mp4.body.data.url.split('/').pop();
    const part = await call('GET', `/public/files/${mp4Id}`, { auth: false, headers: { Range: 'bytes=0-9' } });
    assert.equal(part.status, 206);
    assert.equal(part.body.length, 10);
    assert.equal(part.headers.get('content-range'), `bytes 0-9/${MP4.length}`);
  });

  test('a step without a title is refused', async () => {
    const res = await call('PUT', '/process', { body: { heading: 'x', steps: [{ title: ' ' }] } });
    assert.equal(res.status, 400);
  });
});
