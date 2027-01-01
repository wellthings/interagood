// Run on the backend host after applying the dashboard migration.
// Default is a read-only report. --apply verifies each historical payment with
// the live gateway before importing an entitlement; no browser plans are used.
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { verifyPayuTransaction, getPayuConfigSummary } from '../payu.js';
import { DASHBOARD_PLANS, addPlanMonths } from '../dashboard-access.js';

const apply = process.argv.includes('--apply');
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Configure Supabase on the backend host first.');
if (apply && getPayuConfigSummary().mode !== 'live') throw new Error('Live PayU verification is required to import paid access.');
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
function rows(result) { if (result.error) throw new Error(result.error.message); return result.data; }
let imported = 0, unresolved = 0;
for (let offset = 0; ; offset += 500) {
  const users = rows(await db.from('users').select('id').eq('role', 'business').eq('kyc_status', 'approved').range(offset, offset + 499));
  for (const user of users) {
    if (rows(await db.from('dashboard_memberships').select('user_id').eq('user_id', user.id).maybeSingle())) continue;
    const account = rows(await db.from('onboarding').select('payment_attempts, next_due_at, last_paid_at').eq('user_id', user.id).maybeSingle());
    const attempts = Object.entries(account?.payment_attempts || {}).filter(([, t]) => t.status === 'success')
      .sort(([, a], [, b]) => Date.parse(b.verified_at || b.created_at || 0) - Date.parse(a.verified_at || a.created_at || 0));
    const [txnid, tx] = attempts[0] || [];
    const plan = tx && Object.keys(DASHBOARD_PLANS).find((key) => DASHBOARD_PLANS[key].amountPaise === Math.round(Number(tx.amount) * 100));
    const starts = tx && (tx.verified_at || account.last_paid_at || tx.created_at);
    if (!tx || !plan || !Number.isFinite(Date.parse(starts))) {
      console.log(JSON.stringify({ user_id: user.id, status: 'needs_review', reason: 'No matching server-recorded plan payment' })); unresolved++; continue;
    }
    const expires = account.next_due_at || addPlanMonths(starts);
    if (!Number.isFinite(Date.parse(expires)) || Date.parse(expires) <= Date.parse(starts)) {
      console.log(JSON.stringify({ user_id: user.id, status: 'needs_review', reason: 'Invalid recorded plan dates' })); unresolved++; continue;
    }
    if (!apply) { console.log(JSON.stringify({ user_id: user.id, status: 'candidate', plan, expires_at: expires })); continue; }
    const verified = await verifyPayuTransaction(txnid);
    if (!verified.conclusive || !verified.verified || verified.amount == null || Math.round(Number(verified.amount) * 100) !== DASHBOARD_PLANS[plan].amountPaise) {
      console.log(JSON.stringify({ user_id: user.id, status: 'needs_review', reason: 'Live payment not confirmed' })); unresolved++; continue;
    }
    // Ignore a conflict: a newly completed purchase always takes precedence.
    rows(await db.from('dashboard_memberships').upsert({
      user_id: user.id, plan, status: Date.parse(expires) > Date.now() ? 'active' : 'expired',
      starts_at: starts, expires_at: expires, payment_reference: 'legacy:' + txnid,
    }, { onConflict: 'user_id', ignoreDuplicates: true }));
    imported++;
  }
  if (users.length < 500) break;
}
console.log(JSON.stringify({ mode: apply ? 'apply' : 'report', imported, unresolved }));
