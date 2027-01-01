# Dashboard access and paid upgrades

Business ₹299, Property ₹449 and Both ₹699 provide 3 calendar months of access after live payment verification. An active single-plan account upgrades to Both for `(Both price − current plan price) × remaining duration / original duration`, rounded up to the next paisa. Upgrade preserves the original start and expiry. Expired accounts purchase a fresh 3-month cycle. Quotes are held for 15 minutes, or until the existing plan expires if sooner.

`dashboard_memberships` is the access source. Role, browser storage, `requested_dashboard_plan` and the old `payment_status` flag cannot grant paid dashboard access. Partner, architect and site-inspector roles stay ineligible. Supplier identity and its existing supplier subscription remain separate; the supplier panel remains reachable even when its own subscription requires renewal. Existing supplier feature payment rules still apply.

Interagood opens the free client panel and never requires a Business/Property payment. A normal client selecting a paid dashboard goes through its plan-specific signup and existing KYC flow. Same-account switching keeps sessions. The free client bridge uses the authenticated, approved account phone; unverified accounts use the existing client login instead of being allowed to claim an existing client by phone.

## Deployment order

1. Apply `supabase/migrations/20261231_062_dashboard_memberships.sql` in the Supabase SQL Editor. Do **not** rerun old migrations; the unrelated, locally modified `20261226_059_business_plan_role.sql` is not part of this change.
2. On the backend host, run `node scripts/import-dashboard-memberships.js` to report existing approved Business accounts. Run with `--apply` to import only matching historical payments after live gateway verification. Existing expiry is preserved. Accounts without a provable matching payment—including old ₹109/test activations—are reported for review, never silently granted Both or guessed from browser storage. Reconcile any real paid accounts reported for review before rollout.
3. Backend requires its existing Supabase settings and PayU merchant settings, `PAYU_MODE=live`, and the public HTTPS `API_PUBLIC_URL`/`APP_URL`. Dashboard payments deliberately ignore `PAYMENT_TEST_MODE` and frontend `payuTestMode`; test gateway responses cannot unlock access. No new secret is required.
4. Deploy backend, then frontend. PayU return URLs are included in every checkout order. For S2S notifications configure `/api/dashboard/payments/webhook` for these dashboard transactions; keep the existing subscription webhook for supplier/partner subscription payments.
5. Verify signup → KYC approval → checkout → payment return → switch on the deployed site. No real charge or live deployment was performed in the local workspace.

## API and persistence

- `GET /api/dashboard/access`: authenticated authoritative access, expiry, role and KYC status.
- `POST /api/dashboard/quote` with `plan`: KYC-approved account receives a persisted server-priced quote.
- `POST /api/dashboard/payments/init` with `txnid`: validates owner, quote expiry and current access before returning the gateway form.
- `GET /api/dashboard/payments/:txnid`: owner-only S2S verification fallback for delayed/missing return callbacks.
- `POST /api/dashboard/payments/return` and `/webhook`: signature and exact amount checks, then live S2S confirmation. The browser redirect never activates access.
- `POST /api/dashboard/interagood`: free client-session bridge, or a client-login requirement.
- Paid dashboard requests include `X-Dashboard-Scope: business|property`; the server checks current membership. Listings are separated by `dashboard_scope`; missing headers cannot make Business-role listings accessible. Public supplier listings exclude paid-dashboard posts.

`settle_dashboard_order` locks per account and settles payment plus entitlement atomically. A duplicate callback cannot extend expiry. Payments for stale/conflicting orders or upgrades received after the original plan expires are marked `review` without applying a different plan; support must review/refund these payments. The user sees the transaction reference and is told not to pay again.

The SQL fixture `tests/dashboard-memberships.sql` is for a **disposable test database only**. It verifies expiry, repeated callbacks, stale orders, supplier isolation and role restrictions. JavaScript checks: `node --test dashboard-access.test.js dashboard-payments.test.js`. Frontend: `node --test tests/dashboard-switch.test.cjs` in the frontend repository.
