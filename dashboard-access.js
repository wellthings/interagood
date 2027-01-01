// Paid dashboard access is independent of a supplier's existing subscription.
// Only a server-verified membership can grant Business or Property access.
export const DASHBOARD_PLANS = Object.freeze({
  business: Object.freeze({ name: 'Business', amountPaise: 29900, months: 3 }),
  property: Object.freeze({ name: 'Property', amountPaise: 44900, months: 3 }),
  both: Object.freeze({ name: 'Both', amountPaise: 69900, months: 3 }),
});

export function dashboardAccess(user, membership, now = Date.now()) {
  const eligible = ['business', 'supplier'].includes(user?.role);
  const restrictedRole = ['partner', 'architect', 'site_inspector'].includes(user?.role);
  const starts = Date.parse(membership?.starts_at);
  const expires = Date.parse(membership?.expires_at);
  const active = eligible && user?.kyc_status === 'approved' && membership?.status === 'active' &&
    Number.isFinite(starts) && Number.isFinite(expires) &&
    starts <= now && expires > now && !!DASHBOARD_PLANS[membership?.plan];
  return {
    interagood: !restrictedRole,
    supplier: user?.role === 'supplier',
    business: active && ['business', 'both'].includes(membership.plan),
    property: active && ['property', 'both'].includes(membership.plan),
    eligible,
    plan: active ? membership.plan : null,
    expires_at: Number.isFinite(expires) ? membership.expires_at : null,
    registration_required: !user,
  };
}

// Calendar-month validity, clamped at month end (Jan 31 -> Apr 30).
export function addPlanMonths(value, months = 3) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid plan start date');
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.toISOString();
}

export function quoteDashboardPlan(user, membership, requestedPlan, now = Date.now()) {
  if (!['business', 'supplier'].includes(user?.role)) throw new Error('This account cannot purchase Business or Property access.');
  if (!Object.hasOwn(DASHBOARD_PLANS, requestedPlan)) throw new Error('Select a valid plan.');
  const access = dashboardAccess(user, membership, now);
  if (access.plan) {
    if (access.plan === 'both' || access.plan === requestedPlan) throw new Error('This dashboard is already included in your active plan.');
    const fullDifference = DASHBOARD_PLANS.both.amountPaise - DASHBOARD_PLANS[access.plan].amountPaise;
    const duration = Date.parse(membership.expires_at) - Date.parse(membership.starts_at);
    const remaining = Date.parse(membership.expires_at) - now;
    return {
      kind: 'upgrade', plan: 'both', source_plan: access.plan,
      source_reference: membership.payment_reference,
      amount_paise: Math.max(1, Math.ceil(fullDifference * Math.min(1, remaining / duration))),
      starts_at: membership.starts_at, expires_at: membership.expires_at,
      quote_expires_at: new Date(Math.min(now + 15 * 60_000, Date.parse(membership.expires_at))).toISOString(),
    };
  }
  return {
    kind: 'purchase', plan: requestedPlan, source_plan: null,
    source_reference: membership?.payment_reference || null,
    amount_paise: DASHBOARD_PLANS[requestedPlan].amountPaise,
    starts_at: null, expires_at: null,
    quote_expires_at: new Date(now + 15 * 60_000).toISOString(),
  };
}
