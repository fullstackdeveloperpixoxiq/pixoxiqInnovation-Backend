// Integration tests for the warranty portal API (/api/warranty-units): real Express app, throwaway MongoDB.

import { after, before, describe, test } from 'node:test';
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
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-warranty-test-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_warranty_test`;
}
process.env.MONGO_URI = mongoUri;
process.env.JWT_SECRET = 'test-secret-for-warranty-tests-only-0123456789';
process.env.AI_ENCRYPTION_KEY = '33'.repeat(32);
process.env.NODE_ENV = 'test';

const ODOO_KEY = 'test-odoo-warranty-key-0123456789';
const fakeOdoo = createFakeOdoo({ apiKey: ODOO_KEY, db: 'pixoxiq-test' });
const odooPort = await freePort();
await new Promise((r) => fakeOdoo.server.listen(odooPort, '127.0.0.1', r));
Object.assign(process.env, { ODOO_URL: `http://127.0.0.1:${odooPort}`, ODOO_DB: 'pixoxiq-test', ODOO_API_KEY: ODOO_KEY, ODOO_RETRY_DELAY_MS: '10' });

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Admin } = await import('../src/models/Admin.js');
const { default: Product } = await import('../src/models/Product.js');
const { default: WarrantyUnit } = await import('../src/models/WarrantyUnit.js');
const { default: WarrantyRun } = await import('../src/models/WarrantyRun.js');
const { isDateKey, newCode, parseCode, statusOf, today, warrantyEndFor } = await import('../src/modules/warrantyUnits/warrantyDates.js');

let server;
let baseUrl;
let manager;
let sales;
let otherSales;
let product;

const call = async (method, p, { body, auth = manager } = {}) => {
  const res = await fetch(`${baseUrl}/api/warranty-units${p}`, {
    method,
    headers: { ...(auth && { Authorization: `Bearer ${auth}` }), ...(body && { 'Content-Type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const account = async (email, permissions, role = 'Sales staff') =>
  (await Admin.create({ name: email.split('@')[0], email, password: 'password123', role, permissions })).generateToken();
const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

const createRun = async (extra = {}) => {
  const res = await call('POST', '/runs', { body: { productId: product.id, quantity: 3, batchNo: 'B-12', ...extra } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const { codes } = (await call('GET', `/runs/${res.body.data.id}`)).body.data;
  return { id: res.body.data.id, codes };
};

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([WarrantyUnit.syncIndexes(), WarrantyRun.syncIndexes()]);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  [manager, sales, otherSales] = await Promise.all([
    account('manager@example.com', ['warrantyIds']),
    account('sales@example.com', ['warrantyPortal']),
    account('other@example.com', ['warrantyPortal']),
  ]);
  product = await Product.create({ name: 'Earphone X', sku: 'EPX-1', warranty: { period: 6, unit: 'months' } });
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

describe('warranty dates and IDs', () => {
  test('the last covered day follows the calendar', () => {
    assert.equal(warrantyEndFor('2026-12-24', { period: 6, unit: 'months' }), '2027-06-24');
    assert.equal(warrantyEndFor('2026-08-31', { period: 6, unit: 'months' }), '2027-02-28');
    assert.equal(warrantyEndFor('2028-02-29', { period: 1, unit: 'years' }), '2029-02-28');
    assert.equal(warrantyEndFor('2026-12-24', { period: 10, unit: 'days' }), '2027-01-03');
  });

  test('in warranty on the last day, out of warranty the day after', () => {
    const unit = { saleDate: '2026-12-24', warrantyEnd: '2027-06-24' };
    assert.equal(statusOf(unit, '2027-06-24'), 'in');
    assert.equal(statusOf(unit, '2027-06-25'), 'out');
    assert.equal(statusOf({ saleDate: null }, '2027-06-25'), 'not_started');
  });

  test('"today" is the date in India, not in UTC', () => {
    assert.equal(today(new Date('2026-12-24T18:29:00Z')), '2026-12-24');
    assert.equal(today(new Date('2026-12-24T18:31:00Z')), '2026-12-25');
  });

  test('impossible dates are refused', () => {
    assert.equal(isDateKey('2026-02-28'), true);
    for (const bad of ['2026-02-30', '2026-13-01', '24-12-2026', '', null, { $ne: null }]) assert.equal(isDateKey(bad), false);
  });

  test('an ID is read however it was typed or scanned', () => {
    const code = newCode();
    assert.match(code, /^PX-[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    const body = code.slice(3);
    for (const input of [code, code.toLowerCase(), code.replace(/-/g, ' '), body, body.replace('-', ''), `https://www.pixoxiq.com/department/warranty/u/${code}`, `https://www.pixoxiq.com/department/warranty/u/${code}/?x=1`]) {
      assert.equal(parseCode(input), code, input);
    }
    for (const bad of ['', 'PX-7K4M', 'hello', null, undefined]) assert.equal(parseCode(bad), null);
  });
});

describe('access', () => {
  test('login and a warranty section are needed', async () => {
    assert.equal((await call('GET', '', { auth: null })).status, 401);
    const other = await account('services@example.com', ['services', 'warranty']);
    assert.equal((await call('GET', '', { auth: other })).status, 403);
    assert.equal((await call('GET', '', { auth: sales })).status, 200);
  });

  test('sales accounts cannot create, print, dispatch, correct, cancel or delete', async () => {
    const run = await createRun();
    const reason = 'Trying to change it';
    const attempts = [
      ['GET', '/products'],
      ['GET', '/runs'],
      ['GET', `/runs/${run.id}`],
      ['POST', '/runs', { productId: product.id, quantity: 1 }],
      ['PATCH', `/runs/${run.id}/dispatch`, { dealer: 'X' }],
      ['DELETE', `/runs/${run.id}`],
      ['PATCH', `/u/${run.codes[0]}/sale-date`, { saleDate: today(), reason }],
      ['POST', `/u/${run.codes[0]}/cancel`, { reason }],
    ];
    for (const [method, p, body] of attempts) assert.equal((await call(method, p, { body, auth: sales })).status, 403, `${method} ${p}`);
  });

  test('superadmins and older admin accounts manage; the older sales role is kept out', async () => {
    assert.equal((await call('GET', '/runs', { auth: await account('super@example.com', undefined, 'superadmin') })).status, 200);
    assert.equal((await call('GET', '/runs', { auth: await account('old@example.com', undefined, 'admin') })).status, 200);
    assert.equal((await call('GET', '', { auth: await account('oldsales@example.com', undefined, 'sales') })).status, 403);
  });
});

describe('customer list', () => {
  test('managers get each Odoo customer once, without suppliers; sales accounts get nothing', async () => {
    assert.equal((await call('GET', '/customers', { auth: sales })).status, 403);
    const res = await call('GET', '/customers');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data, ['City Mobiles', 'Metro Traders']);
  });
});

describe('creating IDs', () => {
  test('one different ID per piece, carrying SKU, batch and warranty period', async () => {
    const run = await createRun({ quantity: 250 });
    assert.equal(new Set(run.codes).size, 250);
    const { body } = await call('GET', `/u/${run.codes[0]}`);
    assert.equal(body.data.status, 'not_started');
    assert.equal(body.data.sku, 'EPX-1');
    assert.equal(body.data.batchNo, 'B-12');
    assert.deepEqual(body.data.warranty, { period: 6, unit: 'months' });
  });

  test('a set takes its own warranty period and invoice / PO number', async () => {
    const plain = await Product.create({ name: 'Charger', sku: 'CH-1' });
    const run = await createRun({ productId: plain.id, quantity: 1, dealer: 'City Mobiles', referenceNo: 'PO-55', warranty: { period: 2, unit: 'years' } });
    const { data } = (await call('GET', `/u/${run.codes[0]}`)).body;
    assert.deepEqual(data.warranty, { period: 2, unit: 'years' });
    assert.equal(data.referenceNo, 'PO-55');
    assert.equal((await call('GET', '/runs?search=PO-55')).body.data.length, 1);
    const started = await call('POST', `/u/${run.codes[0]}/start`, { body: { saleDate: '2026-01-10' }, auth: sales });
    assert.equal(started.body.data.warrantyEnd, '2028-01-10');
  });

  test('bad input creates nothing', async () => {
    const before_ = await WarrantyUnit.countDocuments();
    const noWarranty = await Product.create({ name: 'Cable', sku: 'CB-1' });
    for (const bad of [{ quantity: 0 }, { quantity: 1001 }, { quantity: 1.5 }, { quantity: 'x' }, { productId: '' }, { productId: { $ne: null } }, { productId: noWarranty.id }, { dispatchDate: '2026-02-30' }, { dispatchDate: addDays(today(), 1) }, { batchNo: 'x'.repeat(61) }, { referenceNo: 'x'.repeat(61) }, { warranty: null }, { warranty: { period: 0, unit: 'months' } }, { warranty: { period: 1.5, unit: 'months' } }, { warranty: { period: 6, unit: 'weeks' } }]) {
      const res = await call('POST', '/runs', { body: { productId: product.id, quantity: 2, ...bad } });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    assert.equal(await WarrantyUnit.countDocuments(), before_);
  });

  test('changing the product later does not change pieces already labelled', async () => {
    const p = await Product.create({ name: 'Speaker', sku: 'SP-1', warranty: { period: 1, unit: 'years' } });
    const run = await createRun({ productId: p.id, quantity: 1 });
    p.warranty.period = 3;
    await p.save();
    const res = await call('POST', `/u/${run.codes[0]}/start`, { body: { saleDate: '2026-01-10' }, auth: sales });
    assert.equal(res.body.data.warrantyEnd, '2027-01-10');
  });

  test('a set can be deleted until a warranty in it was started', async () => {
    const unused = await createRun();
    assert.equal((await call('DELETE', `/runs/${unused.id}`)).status, 200);
    assert.equal((await call('GET', `/u/${unused.codes[0]}`)).status, 404);

    const used = await createRun();
    await call('POST', `/u/${used.codes[0]}/start`, { body: { saleDate: today() } });
    assert.equal((await call('DELETE', `/runs/${used.id}`)).status, 409);
    await call('POST', `/u/${used.codes[0]}/cancel`, { body: { reason: 'Wrong ID entered' } });
    assert.equal((await call('DELETE', `/runs/${used.id}`)).status, 409);
    assert.equal((await call('GET', `/u/${used.codes[1]}`)).status, 200);
  });
});

describe('starting a warranty', () => {
  test('starts from the sale date and only once', async () => {
    const { codes } = await createRun();
    const saleDate = addDays(today(), -3);
    const res = await call('POST', `/u/${codes[0].toLowerCase()}/start`, { body: { saleDate, customerName: 'Anu', customerPhone: '+91 98470 00000', invoiceNo: 'INV-7' }, auth: sales });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'in');
    assert.equal(res.body.data.warrantyEnd, warrantyEndFor(saleDate, { period: 6, unit: 'months' }));

    for (const auth of [sales, manager]) {
      assert.equal((await call('POST', `/u/${codes[0]}/start`, { body: { saleDate: today() }, auth })).status, 409);
    }
    assert.equal((await call('GET', `/u/${codes[0]}`)).body.data.saleDate, saleDate);
    assert.equal((await call('GET', `/u/${codes[1]}`)).body.data.status, 'not_started');
  });

  test('two people submitting together: one wins', async () => {
    const { codes } = await createRun({ quantity: 1 });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => call('POST', `/u/${codes[0]}/start`, { body: { saleDate: addDays(today(), -i) }, auth: i % 2 ? sales : otherSales })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
    assert.equal((await call('GET', `/u/${codes[0]}`)).body.data.history.length, 1);
  });

  test('a wrong date, phone or ID is refused', async () => {
    const dispatchDate = addDays(today(), -5);
    const { codes } = await createRun({ dispatchDate, dealer: 'City Mobiles' });
    for (const body of [{}, { saleDate: '' }, { saleDate: addDays(today(), 1) }, { saleDate: addDays(dispatchDate, -1) }, { saleDate: { $gt: '' } }, { saleDate: today(), customerPhone: 'call me' }]) {
      assert.equal((await call('POST', `/u/${codes[0]}/start`, { body, auth: sales })).status, 400, JSON.stringify(body));
    }
    assert.equal((await call('GET', '/u/PX-2222-2222', { auth: sales })).status, 404);
    assert.equal((await call('GET', '/u/abc', { auth: sales })).status, 400);
    assert.equal((await call('POST', `/u/${codes[0]}/start`, { body: { saleDate: dispatchDate }, auth: sales })).status, 200);
  });

  test('an old sale shows out of warranty', async () => {
    const { codes } = await createRun();
    const saleDate = addDays(today(), -400);
    const res = await call('POST', `/u/${codes[0]}/start`, { body: { saleDate }, auth: sales });
    assert.equal(res.body.data.status, 'out');
    assert.ok(res.body.data.daysLeft < 0);
    const list = await call('GET', `?status=out&search=${codes[0]}`);
    assert.equal(list.body.data.length, 1);
    assert.equal((await call('GET', `?status=in&search=${codes[0]}`)).body.data.length, 0);
  });
});

describe('public page', () => {
  const pub = async (method, p, body, from = '10.42.0.1') => {
    const res = await fetch(`${baseUrl}/api/public/warranty/${p}`, { method, headers: { 'X-Forwarded-For': from, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };

  test('shop staff start a warranty without an account, once, and no private details come back', async () => {
    const { codes } = await createRun({ dealer: 'Secret Dealer', referenceNo: 'PO-SECRET' });
    assert.equal((await pub('GET', codes[0])).body.data.status, 'not_started');
    for (const bad of [{ saleDate: today() }, { shopName: 'City', saleDate: addDays(today(), 1) }, { shopName: { $ne: 1 }, saleDate: today() }]) {
      assert.equal((await pub('POST', `${codes[0]}/start`, bad)).status, 400, JSON.stringify(bad));
    }
    const body = { shopName: 'City Mobiles', saleDate: today(), customerName: 'Anu', customerPhone: '9847000000', invoiceNo: 'INV-9' };
    const res = await pub('POST', `${codes[0]}/start`, body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.status, 'in');
    assert.equal((await pub('POST', `${codes[0]}/start`, body)).status, 409);
    const seen = JSON.stringify([res.body, (await pub('GET', codes[0])).body]);
    for (const secret of ['Anu', '9847000000', 'INV-9', 'City Mobiles', 'Secret Dealer', 'PO-SECRET', 'B-12']) assert.equal(seen.includes(secret), false, secret);
    const { data } = (await call('GET', `/u/${codes[0]}`)).body;
    assert.equal(data.startedByName, 'City Mobiles (public page)');
    assert.equal(data.customerName, 'Anu');
  });

  test('unknown IDs are refused and guessing is rate limited', async () => {
    assert.equal((await pub('GET', 'PX-2222-2222')).status, 404);
    const codes = [];
    for (let i = 0; i < 121; i += 1) codes.push((await pub('GET', 'PX-2222-2222', undefined, '10.42.0.9')).status);
    assert.equal(codes[119], 404);
    assert.equal(codes[120], 429);
  });
});

describe('corrections and dispatch', () => {
  test('a manager corrects or cancels with a reason, and the history keeps it', async () => {
    const { codes } = await createRun();
    const url = `/u/${codes[0]}`;
    assert.equal((await call('PATCH', `${url}/sale-date`, { body: { saleDate: today(), reason: 'Too early' } })).status, 400);
    await call('POST', `${url}/start`, { body: { saleDate: today(), customerName: 'Anu' }, auth: sales });
    assert.equal((await call('PATCH', `${url}/sale-date`, { body: { saleDate: addDays(today(), -1) } })).status, 400);

    const fixed = await call('PATCH', `${url}/sale-date`, { body: { saleDate: addDays(today(), -1), reason: 'Bill shows yesterday' } });
    assert.equal(fixed.body.data.warrantyEnd, warrantyEndFor(addDays(today(), -1), { period: 6, unit: 'months' }));

    const cancelled = await call('POST', `${url}/cancel`, { body: { reason: 'Customer returned it' } });
    assert.equal(cancelled.body.data.status, 'not_started');
    assert.equal(cancelled.body.data.customerName, '');
    assert.equal((await call('POST', `${url}/start`, { body: { saleDate: today() }, auth: sales })).status, 200);
    assert.deepEqual((await call('GET', url)).body.data.history.map((h) => h.action), ['started', 'corrected', 'cancelled', 'started']);
  });

  test('dispatch is saved on every ID and cannot be after a sale', async () => {
    const run = await createRun();
    const sold = addDays(today(), -4);
    await call('POST', `/u/${run.codes[0]}/start`, { body: { saleDate: sold } });
    assert.equal((await call('PATCH', `/runs/${run.id}/dispatch`, { body: { dispatchDate: today(), dealer: 'City Mobiles' } })).status, 400);
    assert.equal((await call('PATCH', `/runs/${run.id}/dispatch`, { body: { dispatchDate: sold, dealer: 'City Mobiles', referenceNo: 'INV-88' } })).status, 200);
    const { data } = (await call('GET', `/u/${run.codes[2]}`)).body;
    assert.equal(data.dispatchDate, sold);
    assert.equal(data.dealer, 'City Mobiles');
    assert.equal(data.referenceNo, 'INV-88');
  });
});

describe('lists', () => {
  test('sales accounts list only their own sales and see only their own customers', async () => {
    const { codes } = await createRun();
    await call('POST', `/u/${codes[0]}/start`, { body: { saleDate: today(), customerName: 'Private Person', customerPhone: '9847000000' }, auth: sales });

    const mine = await call('GET', `?search=${codes[0]}`, { auth: sales });
    assert.equal(mine.body.data[0].customerName, 'Private Person');
    assert.equal('history' in mine.body.data[0], false);
    assert.equal((await call('GET', `?search=${codes[0]}`, { auth: otherSales })).body.data.length, 0);
    assert.equal((await call('GET', '?status=not_started', { auth: otherSales })).body.data.length, 0);

    const seen = (await call('GET', `/u/${codes[0]}`, { auth: otherSales })).body.data;
    assert.equal(seen.status, 'in');
    assert.equal('customerName' in seen || 'customerPhone' in seen, false);
  });

  test('managers filter by set, search and page; the set list counts started IDs', async () => {
    const run = await createRun({ quantity: 30, batchNo: 'LIST-1' });
    await call('POST', `/u/${run.codes[3]}/start`, { body: { saleDate: today() } });
    const page2 = await call('GET', `?run=${run.id}&limit=20&page=2`);
    assert.equal(page2.body.pagination.total, 30);
    assert.equal(page2.body.data.length, 10);
    assert.equal((await call('GET', `?run=${run.id}&status=in`)).body.data[0].code, run.codes[3]);
    assert.equal((await call('GET', '?search=list-1&limit=5')).body.pagination.total, 30);
    assert.equal((await call('GET', `?search=${encodeURIComponent(run.codes[3].replace(/-/g, ''))}`)).body.data.length, 1);
    const [row] = (await call('GET', '/runs?search=LIST-1')).body.data;
    assert.equal(row.quantity, 30);
    assert.equal(row.started, 1);
  });
});
