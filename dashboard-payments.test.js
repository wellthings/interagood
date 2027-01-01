import test from 'node:test';
import assert from 'node:assert/strict';
import { registerDashboardPayments } from './dashboard-payments.js';

function fixture({ amount = 299, verified = true, conclusive = true, mode = 'live', signature = true } = {}) {
  const routes = {}, order = { txnid: 'dash123', user_id: 'buyer', plan: 'business', kind: 'purchase', amount_paise: 29900, status: 'pending', quote_expires_at: new Date(Date.now() + 600000).toISOString(), return_origin: 'https://interagood.in' };
  let settled = 0, body;
  const gateway = {
    isPayuConfigured: () => true, getPayuConfigSummary: () => ({ mode }),
    verifyPayuHash: () => signature,
    verifyPayuTransaction: async () => ({ amount, verified, conclusive, mihpayid: 'gateway-id' }),
    buildPayuOrder: (fields) => ({ action: 'https://secure.payu.in/_payment', fields }),
  };
  const query = { select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: order }) };
  class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
  registerDashboardPayments({ get: (url, ...handlers) => routes['GET ' + url] = handlers.at(-1), post: (url, ...handlers) => routes['POST ' + url] = handlers.at(-1) }, {
    auth() {}, wrap: (fn) => fn, db: (result) => result.data, HttpError, gateway,
    supabase: { from: () => query, rpc: async () => { settled++; order.status = 'success'; return { data: { status: 'success' } }; } },
    getUser: async (id) => ({ id, role: 'business', phone: '9999999999', username: 'Buyer' }),
    requireApprovedKyc: async () => {}, resolveReturnOrigin: () => order.return_origin,
    publicApi: 'https://api.example.test', getAccess: async () => ({ plan: null }),
  });
  return { order, routes, get settled() { return settled; }, get body() { return body; },
    req: { auth: { sub: 'buyer' }, params: { txnid: 'dash123' }, body: { txnid: 'dash123', udf1: 'buyer', amount: '299.00', status: 'success' }, get: () => 'https://interagood.in' },
    res: { set() { return this; }, json(data) { body = data; }, redirect(url) { body = url; } },
  };
}

test('only verified, exact-amount live payments settle; repeats do not settle again', async () => {
  const f = fixture();
  await f.routes['GET /api/dashboard/payments/:txnid'](f.req, f.res);
  assert.equal(f.body.status, 'success'); assert.equal(f.settled, 1);
  await f.routes['GET /api/dashboard/payments/:txnid'](f.req, f.res);
  assert.equal(f.settled, 1);
  for (const options of [{ amount: 1 }, { amount: null }, { verified: false }, { conclusive: false }]) {
    const bad = fixture(options);
    await bad.routes['GET /api/dashboard/payments/:txnid'](bad.req, bad.res);
    assert.equal(bad.settled, 0); assert.equal(bad.body.status, 'pending');
  }
});
test('test mode, forged callbacks and another account cannot activate access', async () => {
  const testMode = fixture({ mode: 'test' });
  await assert.rejects(testMode.routes['POST /api/dashboard/payments/init'](testMode.req, testMode.res), { status: 503 });
  await assert.rejects(testMode.routes['GET /api/dashboard/payments/:txnid'](testMode.req, testMode.res), { status: 503 });
  const bad = fixture({ signature: false });
  await assert.rejects(bad.routes['POST /api/dashboard/payments/return'](bad.req, bad.res), { status: 400 });
  const other = fixture(); other.req.auth.sub = 'other';
  await assert.rejects(other.routes['GET /api/dashboard/payments/:txnid'](other.req, other.res), { status: 404 });
  assert.equal(other.settled + bad.settled + testMode.settled, 0);
});
test('checkout uses stored price and rejects expired quotes', async () => {
  const f = fixture(); f.req.body.amount = '1';
  await f.routes['POST /api/dashboard/payments/init'](f.req, f.res);
  assert.equal(f.body.order.fields.amount, '299.00');
  f.order.quote_expires_at = new Date(0).toISOString();
  await assert.rejects(f.routes['POST /api/dashboard/payments/init'](f.req, f.res), { status: 409 });
});
