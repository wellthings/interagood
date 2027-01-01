import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardAccess, addPlanMonths } from './dashboard-access.js';

const now = Date.parse('2026-12-31T12:00:00Z');
const paid = (plan) => ({ plan, status: 'active', starts_at: '2026-12-01T12:00:00Z', expires_at: '2027-03-01T12:00:00Z' });

test('a paid single plan never grants the other dashboard', () => {
  for (const role of ['business', 'supplier']) {
    const business = dashboardAccess({ role, kyc_status: 'approved' }, paid('business'), now);
    assert.equal(business.business, true);
    assert.equal(business.property, false);
    const property = dashboardAccess({ role, kyc_status: 'approved' }, paid('property'), now);
    assert.equal(property.business, false);
    assert.equal(property.property, true);
    const both = dashboardAccess({ role, kyc_status: 'approved' }, paid('both'), now);
    assert.equal(both.business && both.property, true);
  }
});

test('expiry, pending payments and browser-selected plans do not grant access', () => {
  const user = { role: 'business', kyc_status: 'approved', selected_plan: 'both', payment_status: 'paid' };
  for (const membership of [null, { ...paid('both'), status: 'pending' },
    { ...paid('both'), expires_at: new Date(now).toISOString() },
    { ...paid('both'), starts_at: '2027-01-01T00:00:00Z' },
    { ...paid('both'), expires_at: null }]) {
    const access = dashboardAccess(user, membership, now);
    assert.equal(access.business || access.property, false);
    assert.equal(access.interagood, true);
  }
});

test('supplier dashboard and free services survive paid plan expiry', () => {
  const access = dashboardAccess({ role: 'supplier' }, null, now);
  assert.equal(access.supplier && access.interagood, true);
  assert.equal(access.business || access.property, false);
});

test('restricted roles and clients cannot use business memberships', () => {
  for (const role of ['partner', 'architect', 'site_inspector', 'client']) {
    const access = dashboardAccess({ role, kyc_status: 'approved' }, paid('both'), now);
    assert.equal(access.business || access.property || access.eligible, false);
  }
  assert.equal(dashboardAccess(null, null, now).registration_required, true);
});
test('partner, architect and site inspector cannot access free InteraGood services', () => {
  for (const role of ['partner', 'architect', 'site_inspector']) {
    const access = dashboardAccess({ role, kyc_status: 'approved' }, paid('both'), now);
    assert.equal(access.interagood, false);
    assert.equal(access.eligible, false);
  }
});

test('three-month validity clamps month ends and preserves time', () => {
  assert.equal(addPlanMonths('2027-01-31T12:34:56Z'), '2027-04-30T12:34:56.000Z');
  assert.equal(addPlanMonths('2027-11-30T12:34:56Z'), '2028-02-29T12:34:56.000Z');
});

const { quoteDashboardPlan } = await import('./dashboard-access.js');
const buyer = { role: 'business', kyc_status: 'approved' };
test('half-period upgrades charge only half the difference and keep expiry', () => {
  const membership = { ...paid('business'), payment_reference: 'paid1' };
  const midpoint = (Date.parse(membership.starts_at) + Date.parse(membership.expires_at)) / 2;
  const quote = quoteDashboardPlan(buyer, membership, 'property', midpoint);
  assert.equal(quote.plan, 'both');
  assert.equal(quote.amount_paise, 20000);
  assert.equal(quote.expires_at, membership.expires_at);
  assert.equal(quote.source_reference, 'paid1');
  assert.equal(quoteDashboardPlan(buyer, { ...membership, plan: 'property' }, 'business', midpoint).amount_paise, 12500);
});
test('expired plans renew at full price, duplicate purchases are refused', () => {
  assert.equal(quoteDashboardPlan(buyer, paid('business'), 'property', Date.parse('2027-03-02')).amount_paise, 44900);
  assert.equal(quoteDashboardPlan(buyer, null, 'both', now).amount_paise, 69900);
  assert.throws(() => quoteDashboardPlan(buyer, paid('business'), 'business', now));
  assert.throws(() => quoteDashboardPlan(buyer, paid('both'), 'property', now));
  assert.throws(() => quoteDashboardPlan({ role: 'partner' }, null, 'business', now));
});
test('revoked KYC removes paid dashboard access', () => {
  const access = dashboardAccess({ role: 'business', kyc_status: 'rejected' }, paid('both'), now);
  assert.equal(access.business || access.property, false);
  assert.equal(access.interagood, true);
});
