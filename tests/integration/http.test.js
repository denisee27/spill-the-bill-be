// Router wiring and permission smoke test against the real Express app.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import '../helpers/env.js';
import { resetDb, createUser, createListing, prisma } from '../helpers/harness.js';
import { signToken } from '../../src/infra/security/jwt.js';

let server, base, buyer, seller, admin, product;
const tokens = {};

const call = async (method, path, { as, body, headers = {} } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${tokens[as] ?? as}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
};

before(async () => {
  await resetDb();
  buyer = await createUser();
  seller = await createUser({ seller: true });
  admin = await createUser({ admin: true });
  product = await createListing(seller);
  tokens.buyer = signToken({ id: buyer.id, role: 'USER' });
  tokens.seller = signToken({ id: seller.id, role: 'USER' });
  tokens.admin = signToken({ id: admin.id, role: 'ADMIN' });
  tokens.half = signToken({ id: admin.id, role: 'ADMIN', pending2fa: true }, '5m');
  const { default: app } = await import('../../src/server.js');
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await prisma.$disconnect();
});

describe('public endpoints', () => {
  test('config exposes flags and fees, never secrets', async () => {
    const r = await call('GET', '/config');
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.json);
    assert.ok(!/server[_-]?key|SB-Mid-server/i.test(text));
    assert.equal(r.json.data.features.jastip, false);
  });

  test('browse, detail, categories, profile', async () => {
    assert.equal((await call('GET', '/products')).json.data.total, 1);
    assert.equal((await call('GET', `/products/${product.slug}`)).json.data.id, product.id);
    assert.ok((await call('GET', '/categories')).json.data.length > 0);
    assert.equal((await call('GET', `/profiles/${seller.username}`)).json.data.username, seller.username);
    assert.equal((await call('GET', '/profiles/nobody_here')).status, 404);
    assert.equal((await call('GET', '/products/not-a-uuid/reviews')).status, 400);
  });

  test('uploaded media can be embedded from another origin (frontend on a different host)', async () => {
    const fs = await import('fs/promises');
    const path = await import('path');
    const dir = path.resolve(process.env.UPLOAD_DIR, 'media');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'corp-check.webp'), Buffer.from('RIFF0000WEBP'));
    const res = await fetch(`${base.replace('/api/v1', '')}/uploads/media/corp-check.webp`, { headers: { origin: 'http://localhost:5173' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    // the API itself keeps helmet's stricter default
    assert.equal((await fetch(`${base}/config`)).headers.get('cross-origin-resource-policy'), 'same-origin');
  });

  test('legacy modules are off by default', async () => {
    assert.equal((await call('GET', '/events')).status, 404);
    assert.equal((await call('GET', '/members')).status, 404);
    assert.equal((await call('GET', '/vouchers')).status, 404);
  });

  test('payment webhook rejects forged notifications', async () => {
    const r = await call('POST', '/payments/midtrans/notification', { body: { order_id: 'x-y', status_code: '200', gross_amount: '1000.00', signature_key: 'forged', transaction_status: 'settlement' } });
    assert.ok([400, 403].includes(r.status), `got ${r.status}`);
  });
});

describe('authentication & roles', () => {
  const PRIVATE = ['/me/seller', '/cart', '/orders', '/offers', '/wallet', '/notifications', '/cases', '/favorites', '/addresses', '/checkout/pending'];

  test('private endpoints need a session', async () => {
    for (const path of PRIVATE) assert.equal((await call('GET', path)).status, 401, path);
  });

  test('a half-finished 2FA login is not a session', async () => {
    assert.equal((await call('GET', '/me/seller', { as: 'half' })).status, 401);
    assert.equal((await call('GET', '/admin/metrics', { as: 'half' })).status, 401);
  });

  test('signed-in users reach their own data', async () => {
    for (const path of PRIVATE) {
      const r = await call('GET', path, { as: 'buyer' });
      assert.equal(r.status, 200, `${path} → ${r.status} ${JSON.stringify(r.json)}`);
    }
  });

  test('admin endpoints are for superadmins only', async () => {
    for (const path of ['/admin/metrics', '/admin/users', '/admin/listings', '/admin/orders', '/admin/cases', '/admin/withdrawals', '/admin/settings', '/admin/transactions']) {
      assert.equal((await call('GET', path, { as: 'buyer' })).status, 403, path);
      const r = await call('GET', path, { as: 'admin' });
      assert.equal(r.status, 200, `${path} → ${r.status} ${JSON.stringify(r.json)}`);
    }
  });

  test('sellers manage only their own listings', async () => {
    assert.equal((await call('PATCH', `/products/${product.id}`, { as: 'buyer', body: { price: 1000 } })).status, 403);
    assert.equal((await call('PATCH', `/products/${product.id}/status`, { as: 'seller', body: { status: 'INACTIVE' } })).status, 200);
    assert.equal((await call('GET', `/products/${product.id}`)).status, 404);
    assert.equal((await call('PATCH', `/products/${product.id}/status`, { as: 'seller', body: { status: 'ACTIVE' } })).status, 200);
  });

  test('offers and cart over HTTP', async () => {
    const o = await call('POST', '/offers', { as: 'buyer', body: { productId: product.id, amount: 60000 } });
    assert.equal(o.status, 201, JSON.stringify(o.json));
    const id = o.json.data.id;
    assert.equal((await call('GET', `/offers/${id}`, { as: 'admin' })).status, 403);
    const r = await call('POST', `/offers/${id}/respond`, { as: 'seller', body: { action: 'COUNTER', amount: 90000 } });
    assert.equal(r.json.data.status, 'PENDING_BUYER');
    const add = await call('POST', '/cart/items', { as: 'buyer', body: { productId: product.id, quantity: 1 } });
    assert.ok([200, 201].includes(add.status), JSON.stringify(add.json));
    assert.equal((await call('GET', '/cart/count', { as: 'buyer' })).json.data.count ?? (await call('GET', '/cart/count', { as: 'buyer' })).json.data, 1);
    const own = await call('POST', '/cart/items', { as: 'seller', body: { productId: product.id, quantity: 1 } });
    assert.equal(own.status, 400);
  });

  test('unknown routes return 404 JSON', async () => {
    const r = await call('GET', '/nope');
    assert.equal(r.status, 404);
    assert.equal(r.json.success, false);
  });
});
