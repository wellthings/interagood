import crypto from 'node:crypto';
import { DASHBOARD_PLANS, quoteDashboardPlan } from './dashboard-access.js';
import * as payuGateway from './payu.js';

export function registerDashboardPayments(app, deps) {
  const { isPayuConfigured, getPayuConfigSummary, buildPayuOrder, verifyPayuHash, verifyPayuTransaction } = deps.gateway || payuGateway;
  const { supabase, auth, wrap, db, HttpError, getUser, requireApprovedKyc, resolveReturnOrigin, publicApi, getAccess } = deps;
  const readOrder = async (txnid) => db(await supabase.from('dashboard_plan_orders').select('*').eq('txnid', txnid).maybeSingle());
  const assertOwner = (order, id) => {
    if (!order || order.user_id !== id) throw new HttpError(404, 'Payment not found for this account');
  };
  const requirePurchaser = async (id) => {
    const user = await getUser(id);
    if (!['business', 'supplier'].includes(user.role)) throw new HttpError(403, 'Business and Property plans are unavailable for this role.');
    await requireApprovedKyc(user.id);
    return user;
  };
  const settle = async (order, verification) => {
    // No access is granted on a redirect, test-mode flag or inconclusive gateway response.
    if (getPayuConfigSummary().mode !== 'live') throw new HttpError(503, 'Live payment verification is required.');
    if (!verification.conclusive || !verification.verified || verification.amount == null ||
        Math.round(Number(verification.amount) * 100) !== order.amount_paise) return { status: 'pending' };
    await requirePurchaser(order.user_id);
    return db(await supabase.rpc('settle_dashboard_order', {
      p_txnid: order.txnid, p_gateway_reference: String(verification.mihpayid || order.txnid),
    }));
  };

  app.post('/api/dashboard/quote', auth, wrap(async (req, res) => {
    const user = await requirePurchaser(req.auth.sub);
    const membership = db(await supabase.from('dashboard_memberships').select('*').eq('user_id', user.id).maybeSingle());
    let quote;
    try { quote = quoteDashboardPlan(user, membership, req.body?.plan); }
    catch (e) { throw new HttpError(400, e.message); }
    const returnOrigin = resolveReturnOrigin(req.get('origin'));
    const pending = db(await supabase.from('dashboard_plan_orders').select('*')
      .eq('user_id', user.id).eq('status', 'pending').eq('plan', quote.plan)
      .gt('quote_expires_at', new Date().toISOString()).order('created_at', { ascending: false }).limit(1));
    let order = pending.find((o) => o.source_reference === quote.source_reference && o.kind === quote.kind);
    if (!order) order = db(await supabase.from('dashboard_plan_orders').insert({
      txnid: 'dash' + crypto.randomUUID().replaceAll('-', ''), user_id: user.id,
      ...quote, return_origin: returnOrigin,
    }).select('*').single());
    res.set('Cache-Control', 'no-store').json({ success: true, quote: {
      txnid: order.txnid, plan: order.plan, name: DASHBOARD_PLANS[order.plan].name,
      kind: order.kind, amount: order.amount_paise / 100,
      expires_at: order.expires_at, quote_expires_at: order.quote_expires_at, months: 3,
    } });
  }));

  app.post('/api/dashboard/payments/init', auth, wrap(async (req, res) => {
    if (!isPayuConfigured()) throw new HttpError(503, 'Payment gateway is not configured.');
    if (getPayuConfigSummary().mode !== 'live') {
      throw new HttpError(503, 'Live payments must be enabled before purchasing dashboard access.');
    }
    const user = await requirePurchaser(req.auth.sub);
    const order = await readOrder(String(req.body?.txnid || ''));
    assertOwner(order, user.id);
    if (order.status !== 'pending' || Date.parse(order.quote_expires_at) <= Date.now()) {
      throw new HttpError(409, 'This quote has expired or was already paid. Refresh to get a new quote.');
    }
    const access = await getAccess(user);
    if ((order.kind === 'upgrade' && access.plan !== order.source_plan) ||
        (order.kind === 'purchase' && access.plan)) throw new HttpError(409, 'Your plan changed. Refresh to get a new quote.');
    const base = publicApi || `${req.protocol}://${req.get('host')}`;
    const payment = buildPayuOrder({
      txnid: order.txnid, amount: (order.amount_paise / 100).toFixed(2),
      productinfo: `Interagood ${DASHBOARD_PLANS[order.plan].name} ${order.kind === 'upgrade' ? 'prorated upgrade' : '3 months'}`,
      firstname: String(user.full_name || user.username || 'Member').slice(0, 60),
      email: user.email || `${user.phone}@interagood.in`, phone: String(user.phone),
      udf1: user.id, udf2: order.return_origin, udf3: order.plan, udf4: 'dashboard',
      surl: `${base}/api/dashboard/payments/return`, furl: `${base}/api/dashboard/payments/return`,
    });
    res.json({ success: true, order: payment });
  }));

  const callback = async (req) => {
    if (!isPayuConfigured()) throw new HttpError(503, 'Payment gateway is not configured.');
    const body = req.body || {};
    if (!verifyPayuHash(body)) throw new HttpError(400, 'Invalid payment signature');
    const order = await readOrder(String(body.txnid || ''));
    if (!order || body.udf1 !== order.user_id) throw new HttpError(400, 'Unknown payment');
    if (Math.round(Number(body.amount) * 100) !== order.amount_paise) throw new HttpError(400, 'Payment amount mismatch');
    let result = { status: order.status };
    if (order.status !== 'success') {
      const verification = await verifyPayuTransaction(order.txnid);
      result = await settle(order, verification);
      // Failed/cancelled callbacks never overwrite successful settlement.
      if (result.status === 'pending' && ['failure', 'failed', 'cancelled', 'usercancelled'].includes(String(body.status).toLowerCase())) {
        const status = /cancel/.test(body.status) ? 'cancelled' : 'failed';
        db(await supabase.from('dashboard_plan_orders').update({ status }).eq('txnid', order.txnid).eq('status', 'pending'));
        result = { status };
      }
    }
    return { order, result };
  };
  app.post('/api/dashboard/payments/return', wrap(async (req, res) => {
    const { order } = await callback(req);
    res.redirect(`${order.return_origin}/dashboard-switch.html?txnid=${encodeURIComponent(order.txnid)}`);
  }));
  app.post('/api/dashboard/payments/webhook', wrap(async (req, res) => {
    const { result } = await callback(req);
    res.json({ success: result.status === 'success', status: result.status });
  }));
  app.get('/api/dashboard/payments/:txnid', auth, wrap(async (req, res) => {
    const order = await readOrder(req.params.txnid);
    assertOwner(order, req.auth.sub);
    let result = { status: order.status };
    if (!['success', 'review'].includes(order.status)) {
      result = await settle(order, await verifyPayuTransaction(order.txnid));
      if (result.status === 'pending' && ['failed', 'cancelled'].includes(order.status)) result.status = order.status;
    }
    const user = await getUser(req.auth.sub);
    res.set('Cache-Control', 'no-store').json({ success: true, status: result.status, access: await getAccess(user) });
  }));
}
