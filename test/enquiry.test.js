// Integration tests for Phase 1 website enquiries -> Odoo CRM leads.
//
// Runs the real Express app against a throwaway MongoDB and a fake Odoo 19 JSON-2 server
// (test/fakeOdoo.js), so requests go through the same routes, validation, rate limits, sync
// worker and Odoo client as in production. It never talks to a real Odoo or the .env database.
//
//   npm test

import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createFakeOdoo } from './fakeOdoo.js';

// ---------- Environment (must be set before the app is imported) ----------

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
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-enquiry-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_enquiry_test`;
}

const ODOO_KEY = 'test-odoo-crm-key-0123456789';
const fakeOdoo = createFakeOdoo({ apiKey: ODOO_KEY, db: 'pixoxiq-test' });
const odooPort = await freePort();
await new Promise((r) => fakeOdoo.server.listen(odooPort, '127.0.0.1', r));
process.env.ODOO_URL = `http://127.0.0.1:${odooPort}`;
process.env.ODOO_DB = 'pixoxiq-test';
process.env.ODOO_API_KEY = ODOO_KEY;
process.env.ODOO_TIMEOUT_MS = '300';
process.env.ODOO_RETRY_DELAY_MS = '10';
process.env.AI_ENCRYPTION_KEY = '22'.repeat(32);
process.env.MONGO_URI = mongoUri;
process.env.JWT_SECRET = 'test-secret-for-enquiry-tests-only-0123456789';
process.env.NODE_ENV = 'test';
process.env.ENQUIRY_RATE_LIMIT_PER_10_MIN = '5';
process.env.ENQUIRY_EMAIL_LIMIT_PER_HOUR = '3';
process.env.ENQUIRY_MIN_FILL_SECONDS = '3';

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Message } = await import('../src/models/Message.js');
const { default: EnquirySyncLog } = await import('../src/models/EnquirySyncLog.js');
const { default: StoredFile } = await import('../src/models/StoredFile.js');
const { default: Admin } = await import('../src/models/Admin.js');
const { default: OdooConfig } = await import('../src/models/OdooConfig.js');
const { loadOdooConnection } = await import('../src/services/odoo.js');
const { syncEnquiry, retryPendingEnquiries } = await import('../src/services/enquirySync.js');
const { validateEnquiry } = await import('../src/services/enquiryValidation.js');

// ---------- Helpers ----------

let server;
let baseUrl;
let ipSeq = 0;
const nextIp = () => {
  ipSeq += 1;
  return `10.20.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
};
let emailSeq = 0;
const uniqueEmail = () => `customer${++emailSeq}.${Date.now()}@example.com`;

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);

const validFields = (over = {}) => ({
  name: 'Asha Menon',
  company: 'Menon Retail Pvt Ltd',
  email: uniqueEmail(),
  phone: '+91 98765 43210',
  country: 'India',
  interest: 'OEM Manufacturing',
  message: 'We need 5,000 units of a smart kitchen scale with our branding.\nPlease share a quote.',
  ...over,
});

/** POST /api/public/enquiries as multipart (like the website) */
const submit = async (fields, { files = [], key, ip = nextIp(), path: p = '/api/public/enquiries' } = {}) => {
  const body = new FormData();
  Object.entries(fields).forEach(([k, v]) => v !== undefined && body.append(k, v));
  files.forEach(({ data, name, type }) => body.append('attachments', new Blob([data], { type }), name));
  const headers = { 'X-Forwarded-For': ip };
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(`${baseUrl}${p}`, { method: 'POST', body, headers });
  return { status: res.status, body: await res.json() };
};

const waitFor = async (check, { timeout = 5000, label = 'condition' } = {}) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** Waits until a failed attempt is fully recorded (record updated and attempt logged) */
const waitForFailure = async (reference) => {
  const doc = await waitFor(async () => {
    const d = await byRef(reference);
    return d?.odooError && (await EnquirySyncLog.exists({ enquiry: d._id, outcome: 'failed' })) && d;
  }, { label: 'recorded failure' });
  return doc;
};
const byRef = (reference) => Message.findOne({ reference }).select('+odooFiles');
const leadsFor = (reference) => fakeOdoo.state.leads.filter((l) => l.name.includes(`[${reference}]`));
/** Makes a failed enquiry due for its next automatic retry now */
const makeDue = (reference) => Message.updateOne({ reference }, { $set: { odooNextRetryAt: new Date(Date.now() - 1000) } });

const tokenFor = async (role) => {
  const admin = await Admin.create({ name: `${role} user`, email: `${role}-${Date.now()}-${Math.random()}@example.com`, password: 'password123', role });
  return admin.generateToken();
};
const api = (p, { token, method = 'GET', body } = {}) =>
  fetch(`${baseUrl}/api${p}`, {
    method,
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { 'Content-Type': 'application/json' }), 'X-Forwarded-For': nextIp() },
    body: body && JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, body: await res.json() }));

// ---------- Lifecycle ----------

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  await Message.init();
  await OdooConfig.create({ key: 'default' });
  await loadOdooConnection();
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  fakeOdoo.state.mode = 'ok';
  fakeOdoo.state.delayMs = 0;
  fakeOdoo.state.failAttachments = false;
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

describe('valid enquiry submission', () => {
  test('is stored, answered with a reference, and created as an Odoo CRM lead with mapped fields', async () => {
    const fields = validFields();
    const res = await submit(fields, { files: [{ data: PDF, name: 'brief.pdf', type: 'application/pdf' }, { data: PNG, name: 'sketch.png', type: 'image/png' }] });

    assert.equal(res.status, 201);
    assert.match(res.body.data.reference, /^PXQ-\d{6}-[0-9A-Z]{6}$/);
    assert.equal(res.body.data.status, 'received');
    assert.ok(res.body.data.accessToken);
    // No internal Odoo ids or sync details in the customer's answer
    const text = JSON.stringify(res.body);
    assert.ok(!/odoo/i.test(text), 'response mentions Odoo');

    const { reference } = res.body.data;
    const doc = await waitFor(async () => {
      const d = await byRef(reference);
      return d?.enquiryStatus === 'synced' && !d.odooFilesPending && d;
    }, { label: 'sync' });

    const [lead] = leadsFor(reference);
    assert.equal(doc.odooId, lead.id);
    assert.equal(lead.contact_name, 'Asha Menon');
    assert.equal(lead.partner_name, 'Menon Retail Pvt Ltd');
    assert.equal(lead.email_from, fields.email);
    assert.equal(lead.phone, '+919876543210');
    assert.equal(lead.country_id, 104); // India in res.country
    assert.equal(lead.type, 'lead');
    assert.match(lead.name, /OEM Manufacturing/);
    assert.match(lead.description, new RegExp(reference));
    assert.match(lead.description, /smart kitchen scale/);
    // Attachments went to the lead, once each
    const files = fakeOdoo.state.attachments.filter((a) => a.res_model === 'crm.lead' && a.res_id === lead.id);
    assert.deepEqual(files.map((f) => f.name).sort(), ['brief.pdf', 'sketch.png']);

    const logs = await EnquirySyncLog.find({ enquiry: doc._id }).lean();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].outcome, 'created');
    assert.equal(logs[0].leadId, lead.id);
    // The sync log holds no personal data
    assert.ok(!JSON.stringify(logs).includes(fields.email));
  });

  test('the old /contact endpoint and `whatsapp` field still work', async () => {
    const { phone, ...rest } = validFields();
    const res = await submit({ ...rest, whatsapp: phone }, { path: '/api/public/contact' });
    assert.equal(res.status, 201);
    assert.ok(res.body.data.id);
    const doc = await byRef(res.body.data.reference);
    assert.equal(doc.phone, '+919876543210');
  });
});

describe('missing and invalid fields', () => {
  test('required fields are reported per field and nothing is stored', async () => {
    const before = await Message.countDocuments();
    const res = await submit({ company: 'X' });
    assert.equal(res.status, 400);
    for (const field of ['name', 'email', 'phone', 'country', 'interest', 'message']) assert.ok(res.body.details[field], `no error for ${field}`);
    assert.equal(await Message.countDocuments(), before);
  });

  test('invalid email, phone, country, name and too-short message are rejected', async () => {
    const cases = [
      [{ email: 'not-an-email' }, 'email'],
      [{ email: 'a@b' }, 'email'],
      [{ phone: '12345' }, 'phone'],
      [{ phone: '+91 abc 12345' }, 'phone'],
      [{ phone: '1234567890123456' }, 'phone'],
      [{ country: '12345' }, 'country'],
      [{ name: '<script>' }, 'name'],
      [{ message: 'hi' }, 'message'],
      [{ message: 'x'.repeat(5001) }, 'message'],
      [{ company: 'c'.repeat(121) }, 'company'],
    ];
    for (const [over, field] of cases) {
      const res = await submit(validFields(over));
      assert.equal(res.status, 400, `${JSON.stringify(over).slice(0, 60)} accepted`);
      assert.ok(res.body.details[field], `no ${field} error for ${JSON.stringify(over).slice(0, 60)}`);
    }
  });

  test('values are sanitised on the server (tags and control characters removed)', () => {
    const { data } = validateEnquiry(validFields({ company: 'Acme <b>Corp</b>\u0000', message: 'Hello <img src=x onerror=alert(1)> team,\r\n\r\n\r\n\r\nplease call.' }));
    assert.equal(data.company, 'Acme Corp');
    assert.equal(data.message, 'Hello team,\n\nplease call.');
  });
});

describe('duplicate submissions', () => {
  test('the same Idempotency-Key returns the original enquiry; one record, one lead', async () => {
    const fields = validFields();
    const key = `key-${Date.now()}-aaaaaaaaaaaa`;
    const first = await submit(fields, { key });
    const second = await submit(fields, { key });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.data.reference, first.body.data.reference);
    assert.equal(second.body.data.accessToken, undefined); // the token is only shown once
    assert.equal(await Message.countDocuments({ email: fields.email }), 1);
    await waitFor(async () => (await byRef(first.body.data.reference))?.enquiryStatus === 'synced', { label: 'sync' });
    assert.equal(leadsFor(first.body.data.reference).length, 1);
  });

  test('concurrent requests with the same key create a single enquiry', async () => {
    const fields = validFields();
    const key = `key-${Date.now()}-concurrent00`;
    const results = await Promise.all([1, 2, 3, 4].map(() => submit(fields, { key })));
    const refs = new Set(results.map((r) => r.body.data.reference));
    assert.equal(refs.size, 1);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 201]);
    assert.equal(await Message.countDocuments({ email: fields.email }), 1);
  });

  test('reusing a key for a different enquiry is refused (409)', async () => {
    const key = `key-${Date.now()}-different00`;
    await submit(validFields(), { key });
    const res = await submit(validFields({ message: 'A completely different enquiry text here.' }), { key });
    assert.equal(res.status, 409);
  });

  test('an identical enquiry resent without a key within 10 minutes is not stored twice', async () => {
    const fields = validFields();
    const a = await submit(fields);
    const b = await submit(fields);
    assert.equal(b.status, 200);
    assert.equal(b.body.data.reference, a.body.data.reference);
    assert.equal(await Message.countDocuments({ email: fields.email }), 1);
  });

  test('a malformed Idempotency-Key is rejected', async () => {
    const res = await submit(validFields(), { key: 'short' });
    assert.equal(res.status, 400);
  });
});

describe('Odoo failures', () => {
  test('authentication failure: enquiry kept, marked Sync Failed, no secret in errors or logs', async () => {
    fakeOdoo.state.mode = 'unauthorized';
    const res = await submit(validFields());
    assert.equal(res.status, 201); // the customer's enquiry is still accepted
    const { reference } = res.body.data;
    const doc = await waitFor(async () => {
      const d = await byRef(reference);
      return d?.enquiryStatus === 'sync_failed' && d;
    }, { label: 'sync_failed' });
    assert.equal(doc.odooId, null);
    assert.match(doc.odooError, /401/);
    assert.ok(doc.odooNextRetryAt, 'no retry scheduled (fixing credentials should self-heal)');
    const entry = await waitFor(() => EnquirySyncLog.findOne({ enquiry: doc._id }).lean(), { label: 'sync log' });
    assert.equal(entry.errorKind, 'auth');
    assert.ok(!JSON.stringify(entry).includes(ODOO_KEY));
    assert.ok(!doc.odooError.includes(ODOO_KEY));
    assert.equal(leadsFor(reference).length, 0);
  });

  test('unavailable Odoo: Pending Odoo Sync, then a safe retry creates exactly one lead', async () => {
    fakeOdoo.state.mode = 'down';
    const { body } = await submit(validFields());
    const { reference } = body.data;
    await waitForFailure(reference);
    let doc = await byRef(reference);
    assert.equal(doc.enquiryStatus, 'pending_sync');
    assert.ok(doc.odooNextRetryAt > new Date());

    // Not due yet: the scheduler leaves it alone
    await retryPendingEnquiries();
    assert.equal(leadsFor(reference).length, 0);

    fakeOdoo.state.mode = 'ok';
    await makeDue(reference);
    await retryPendingEnquiries();
    await retryPendingEnquiries(); // a second run must not push it again
    doc = await byRef(reference);
    assert.equal(doc.enquiryStatus, 'synced');
    assert.equal(doc.odooError, '');
    assert.equal(leadsFor(reference).length, 1);
    const outcomes = (await EnquirySyncLog.find({ enquiry: doc._id }).sort('createdAt').lean()).map((l) => l.outcome);
    assert.deepEqual(outcomes, ['failed', 'created']);
  });

  test('timeout after Odoo created the lead: the retry links that lead instead of creating a duplicate', async () => {
    fakeOdoo.state.delayMs = 700; // longer than ODOO_TIMEOUT_MS (300): the create runs, the answer is lost
    const { body } = await submit(validFields());
    const { reference } = body.data;
    const failed = await waitFor(async () => {
      const d = await byRef(reference);
      return d?.odooError && d;
    }, { label: 'timeout' });
    assert.equal(failed.enquiryStatus, 'pending_sync');
    const log = await waitFor(() => EnquirySyncLog.findOne({ enquiry: failed._id }).lean(), { label: 'sync log' });
    assert.equal(log.errorKind, 'timeout');
    // The write was not resent by the client's network retry
    await waitFor(() => leadsFor(reference).length === 1, { label: 'lead in odoo' });

    fakeOdoo.state.delayMs = 0;
    await makeDue(reference);
    const result = await syncEnquiry(failed._id);
    assert.equal(result.outcome, 'linked');
    const doc = await byRef(reference);
    assert.equal(doc.enquiryStatus, 'synced');
    assert.equal(doc.odooId, leadsFor(reference)[0].id);
    assert.equal(leadsFor(reference).length, 1);
  });

  test('concurrent sync workers never create two leads (lease)', async () => {
    fakeOdoo.state.mode = 'down';
    const { body } = await submit(validFields());
    const { reference } = body.data;
    await waitForFailure(reference);
    fakeOdoo.state.mode = 'ok';
    fakeOdoo.state.delayMs = 50;
    const doc = await byRef(reference);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => syncEnquiry(doc._id)));
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(leadsFor(reference).length, 1);
  });

  test('attachment failure after the lead exists: stays synced, files retried, no second lead or file', async () => {
    fakeOdoo.state.failAttachments = true;
    const { body } = await submit(validFields(), { files: [{ data: PDF, name: 'spec.pdf', type: 'application/pdf' }] });
    const { reference } = body.data;
    const doc = await waitForFailure(reference);
    assert.equal(doc.enquiryStatus, 'synced');
    assert.ok(doc.odooId);
    assert.equal(doc.odooFilesPending, true);

    fakeOdoo.state.failAttachments = false;
    await makeDue(reference);
    await retryPendingEnquiries();
    await retryPendingEnquiries();
    const done = await byRef(reference);
    assert.equal(done.odooFilesPending, false);
    assert.equal(leadsFor(reference).length, 1);
    assert.equal(fakeOdoo.state.attachments.filter((a) => a.res_id === done.odooId).length, 1);
  });
});

describe('access control', () => {
  test('customer status lookup needs the reference and its own access token', async () => {
    const a = await submit(validFields());
    const b = await submit(validFields());
    const get = (ref, token) =>
      fetch(`${baseUrl}/api/public/enquiries/${ref}`, { headers: { ...(token && { 'X-Enquiry-Token': token }), 'X-Forwarded-For': nextIp() } }).then(async (r) => ({ status: r.status, body: await r.json() }));

    assert.equal((await get(a.body.data.reference)).status, 404);
    assert.equal((await get(a.body.data.reference, b.body.data.accessToken)).status, 404); // another customer's token
    assert.equal((await get(a.body.data.reference, 'x'.repeat(32))).status, 404);
    const ok = await get(a.body.data.reference, a.body.data.accessToken);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.reference, a.body.data.reference);
    assert.ok(!/odoo|email|phone/i.test(JSON.stringify(ok.body)), 'status lookup exposes internal or personal data');
  });

  test('admin enquiry endpoints: 401 without login, 403 for sales and HR accounts, allowed for admins', async () => {
    const { body } = await submit(validFields());
    const doc = await byRef(body.data.reference);
    const [sales, hr, admin] = await Promise.all([tokenFor('sales'), tokenFor('hr'), tokenFor('admin')]);

    for (const [p, method] of [['/messages', 'GET'], [`/messages/${doc.id}`, 'GET'], [`/messages/${doc.id}/odoo-retry`, 'POST']]) {
      assert.equal((await api(p, { method })).status, 401, `${method} ${p} without login`);
      assert.equal((await api(p, { method, token: sales })).status, 403, `${method} ${p} as sales`);
      assert.equal((await api(p, { method, token: hr })).status, 403, `${method} ${p} as hr`);
    }
    const list = await api(`/messages?search=${body.data.reference}`, { token: admin });
    assert.equal(list.status, 200);
    assert.equal(list.body.data[0].reference, body.data.reference);
    // Secrets of the record are never returned, even to admins
    assert.ok(!('accessTokenHash' in list.body.data[0]) && !('idempotencyKey' in list.body.data[0]));
  });

  test('admin manual retry is idempotent, and Under Review survives later syncs', async () => {
    fakeOdoo.state.mode = 'down';
    const { body } = await submit(validFields());
    const { reference } = body.data;
    const doc = await waitForFailure(reference);
    const admin = await tokenFor('admin');

    const review = await api(`/messages/${doc.id}`, { method: 'PATCH', token: admin, body: { enquiryStatus: 'under_review' } });
    assert.equal(review.status, 200);
    assert.equal((await api(`/messages/${doc.id}`, { method: 'PATCH', token: admin, body: { enquiryStatus: 'synced' } })).status, 400);

    fakeOdoo.state.mode = 'ok';
    const retry = await api(`/messages/${doc.id}/odoo-retry`, { method: 'POST', token: admin });
    assert.equal(retry.status, 200);
    const again = await api(`/messages/${doc.id}/odoo-retry`, { method: 'POST', token: admin });
    assert.equal(again.status, 200);
    assert.match(again.body.message, /Already synced/);
    assert.equal(leadsFor(reference).length, 1);

    const fresh = await byRef(reference);
    assert.equal(fresh.enquiryStatus, 'under_review');
    assert.ok(fresh.odooId);
    const detail = await api(`/messages/${doc.id}`, { token: admin });
    assert.ok(detail.body.syncLog.some((l) => l.trigger === 'manual' && l.outcome === 'created'));
  });
});

describe('rate limiting and spam protection', () => {
  test('more than 5 enquiries from one IP in 10 minutes get 429', async () => {
    const ip = nextIp();
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await submit(validFields({ message: `Enquiry number ${i} about OEM units.` }), { ip })).status);
    assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
  });

  test('more than 3 enquiries per email per hour get 429, whatever the IP', async () => {
    const email = uniqueEmail();
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await submit(validFields({ email, message: `Different enquiry ${i} about ODM.` }))).status);
    assert.deepEqual(statuses, [201, 201, 201, 429]);
  });

  test('honeypot and too-fast submissions are answered but not stored', async () => {
    const before = await Message.countDocuments();
    assert.equal((await submit(validFields({ website: 'http://spam.example' }))).status, 201);
    assert.equal((await submit(validFields({ formStartedAt: String(Date.now()) }))).status, 201);
    assert.equal(await Message.countDocuments(), before);
    // A normal fill time is accepted
    assert.equal((await submit(validFields({ formStartedAt: String(Date.now() - 20000) }))).status, 201);
  });
});

describe('attachment validation', () => {
  test('a file whose content is not PDF/JPG/PNG/WEBP is rejected even with a PDF name and type', async () => {
    const files = await StoredFile.countDocuments();
    const res = await submit(validFields(), { files: [{ data: Buffer.from('MZ\x90\x00 not really a pdf'), name: 'invoice.pdf', type: 'application/pdf' }] });
    assert.equal(res.status, 400);
    assert.equal(await StoredFile.countDocuments(), files);
  });

  test('disallowed type, files over 5 MB and more than 3 files are rejected', async () => {
    assert.equal((await submit(validFields(), { files: [{ data: Buffer.from('a,b'), name: 'data.csv', type: 'text/csv' }] })).status, 400);
    const big = Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024 + 10)]);
    assert.equal((await submit(validFields(), { files: [{ data: big, name: 'big.pdf', type: 'application/pdf' }] })).status, 400);
    const four = [1, 2, 3, 4].map((i) => ({ data: PDF, name: `f${i}.pdf`, type: 'application/pdf' }));
    assert.equal((await submit(validFields(), { files: four })).status, 400);
  });
});
