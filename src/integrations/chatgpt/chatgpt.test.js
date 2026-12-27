import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:27017/gazelle-test';
process.env.JWT_SECRET ||= 'test-secret-for-gazelle-read-api';

const API_KEY = 'test-read-only-key-0123456789abcdef';
process.env.GAZELLE_READ_API_KEY = API_KEY;

let server;
let base;
let lastOrderQuery;
const grants = [];
const admin = { _id: '507f1f77bcf86cd799439011', role: 'admin', isActive: true, passwordHash: '' };

function chain(value) {
  const q = {
    select() { return q; },
    sort() { return q; },
    skip() { return q; },
    limit() { return q; },
    populate() { return q; },
    lean() { return q; },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
  return q;
}

before(async () => {
  const bcrypt = (await import('bcrypt')).default;
  admin.passwordHash = await bcrypt.hash('test-password', 4);
  const Order = (await import('../../models/Order.js')).default;
  const Product = (await import('../../models/Product.js')).default;
  const Variant = (await import('../../models/Variant.js')).default;
  const History = (await import('../../models/OrderStatusHistory.js')).default;
  const User = (await import('../../models/User.js')).default;
  const Grant = (await import('../../models/ChatGptGrant.js')).default;

  const order = {
    _id: '507f1f77bcf86cd799439012',
    shopifyOrderName: 'M-1564',
    internalStatus: 'pending_refund',
    isReturnOrder: true,
    shippingMethod: 'turuq',
    paymentMethod: 'cod',
    totalSellingPrice: 500,
    refundAmount: 500,
    shippingAddress: { city: 'Cairo', fullName: 'Private Customer', phone: '01000000000', line1: 'Private address' },
    items: [],
    bostaReturnItems: [],
  };
  Order.find = (query) => { lastOrderQuery = query; return chain([order]); };
  Order.countDocuments = async () => 1;
  Order.aggregate = async () => [{ _id: 'pending_refund', count: 1, totalSellingPrice: 500, refundAmount: 500 }];
  History.find = () => chain([]);
  Product.find = () => chain([]);
  Variant.find = () => chain([]);
  Variant.countDocuments = async () => 0;
  User.findById = () => chain(admin);
  User.findOne = async () => admin;

  const matches = (g, f) => Object.entries(f).every(([k, v]) => {
    if (k === 'expiresAt' && v?.$gt) return g.expiresAt > v.$gt;
    return String(g[k]) === String(v);
  });
  Grant.create = async (data) => {
    const g = { ...data, _id: String(grants.length + 1), used: false };
    grants.push(g);
    return g;
  };
  Grant.findOne = (f) => chain(grants.find((g) => matches(g, f)) || null);
  Grant.findOneAndUpdate = (f, update) => {
    const g = grants.find((x) => matches(x, f));
    if (g) Object.assign(g, update.$set);
    return chain(g || null);
  };
  Grant.deleteMany = async (f) => {
    for (let i = grants.length - 1; i >= 0; i -= 1) {
      if (matches(grants[i], f)) grants.splice(i, 1);
    }
  };

  const { createApp } = await import('../../app.js');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

const get = (path, token = API_KEY, options = {}) => fetch(base + path, {
  ...options,
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) },
});

test('read API requires authentication and rejects writes', async () => {
  assert.equal((await get('/api/v1/read/orders', null)).status, 401);
  assert.equal((await get('/api/v1/read/orders', 'wrong')).status, 401);
  assert.equal((await get('/api/v1/read/orders', API_KEY, { method: 'POST' })).status, 405);
  assert.equal((await get('/api/v1/read/orders', API_KEY, { method: 'DELETE' })).status, 405);
  const spec = await (await get('/api/v1/read/openapi.json', null)).json();
  assert.deepEqual(Object.keys(spec.paths), ['/orders', '/orders/{orderNumber}', '/orders-summary', '/inventory']);
});

test('read API filters orders and excludes customer personal data', async () => {
  const res = await get('/api/v1/read/orders?status=pending_refund&from=2026-12-01&to=2026-12-01');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.data[0].orderNumber, 'M-1564');
  assert.equal(data.pagination.total, 1);
  assert.doesNotMatch(JSON.stringify(data), /Private Customer|01000000000|Private address/);
  assert.deepEqual(lastOrderQuery.$and[0], { internalStatus: { $in: ['pending_refund'] } });
  const range = lastOrderQuery.$and[1].placedAt;
  assert.equal(range.$gte.toISOString(), '2026-11-30T22:00:00.000Z');
  assert.equal(range.$lt.toISOString(), '2026-12-01T22:00:00.000Z');

  assert.equal((await get('/api/v1/read/orders?limit=101')).status, 400);
  assert.equal((await get('/api/v1/read/orders?status=unknown')).status, 400);
  assert.equal((await get('/api/v1/read/orders?from=2026-02-30')).status, 400);
  assert.equal((await get('/api/v1/read/orders?unknown=1')).status, 400);
  assert.equal((await get('/api/v1/read/orders/M-1564')).status, 200);
  assert.equal((await get('/api/v1/read/orders-summary')).status, 200);
  assert.equal((await get('/api/v1/read/inventory?stock=low_stock')).status, 200);
});

test('ChatGPT OAuth login connects to read-only MCP tools', async () => {
  const unauth = await get('/mcp', null, { method: 'POST' });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate'), /oauth-protected-resource/);

  const metadata = await (await get('/.well-known/oauth-authorization-server', null)).json();
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const bad = await fetch(metadata.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://example.com/callback'] }),
  });
  assert.equal(bad.status, 400);

  const registered = await fetch(metadata.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json();

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'test-state',
    resource: `${base}/mcp`,
    scope: 'gazelle:read',
  });
  const page = await fetch(`${metadata.authorization_endpoint}?${params}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  const request = /name="request" value="([^"]+)"/.exec(html)[1];
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)[1];
  const cookie = page.headers.get('set-cookie').split(';')[0];

  const login = (password) => fetch(metadata.authorization_endpoint, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({ request, csrf, email: 'admin@example.com', password, decision: 'allow' }),
  });
  assert.equal((await login('wrong')).status, 401);
  admin.role = 'stock_manager';
  assert.equal((await login('test-password')).status, 401);
  admin.role = 'admin';
  const approved = await login('test-password');
  assert.equal(approved.status, 302);
  const callback = new URL(approved.headers.get('location'));
  assert.equal(callback.searchParams.get('state'), 'test-state');
  assert.equal(callback.searchParams.get('iss'), base);

  const token = (body) => fetch(metadata.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, resource: `${base}/mcp`, ...body }),
  });
  const exchange = {
    grant_type: 'authorization_code',
    code: callback.searchParams.get('code'),
    redirect_uri: redirectUri,
    code_verifier: verifier,
  };
  const issued = await token(exchange);
  assert.equal(issued.status, 200);
  const tokens = await issued.json();

  const mcp = async (method, params = {}) => {
    const res = await get('/mcp', tokens.access_token, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return res.json();
  };
  assert.equal((await mcp('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
  const tools = (await mcp('tools/list')).result.tools;
  assert.equal(tools.length, 4);
  assert.ok(tools.every((t) => t.annotations.readOnlyHint));
  const called = await mcp('tools/call', { name: 'list_orders', arguments: { status: 'pending_refund' } });
  assert.equal(called.result.structuredContent.data[0].orderNumber, 'M-1564');
  assert.equal((await get('/api/v1/orders', tokens.access_token)).status, 401);

  admin.isActive = false;
  assert.equal((await get('/api/v1/read/orders', tokens.access_token)).status, 401);
  admin.isActive = true;

  const refreshed = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })).status, 400);
});
