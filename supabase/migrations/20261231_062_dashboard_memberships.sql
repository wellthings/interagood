BEGIN;

-- Separate from supplier/partner subscriptions: purchasing a Business plan
-- must never replace a supplier's role or supplier subscription.
CREATE TABLE IF NOT EXISTS public.dashboard_memberships (
  user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (plan IN ('business', 'property', 'both')),
  status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'cancelled')),
  starts_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  payment_reference TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (expires_at > starts_at)
);
ALTER TABLE public.dashboard_memberships ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dashboard_memberships FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.dashboard_memberships TO service_role;

-- Browser-selected plans are preferences only, never paid access grants.
-- Existing accounts are deliberately not inferred to have paid for Both.
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS requested_dashboard_plan TEXT
  CHECK (requested_dashboard_plan IN ('business', 'property', 'both'));

CREATE TABLE IF NOT EXISTS public.dashboard_plan_orders (
  txnid TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (plan IN ('business', 'property', 'both')),
  kind TEXT NOT NULL CHECK (kind IN ('purchase', 'upgrade')),
  source_plan TEXT,
  source_reference TEXT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  starts_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  quote_expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'success', 'failed', 'cancelled', 'review')),
  return_origin TEXT NOT NULL,
  gateway_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS dashboard_plan_orders_user ON public.dashboard_plan_orders(user_id, created_at);
ALTER TABLE public.dashboard_plan_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dashboard_plan_orders FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.dashboard_plan_orders TO service_role;

-- Serialize settlement per account; retries cannot extend validity or apply an
-- old upgrade to a newer membership. Conflicting paid orders require review.
CREATE OR REPLACE FUNCTION public.settle_dashboard_order(p_txnid TEXT, p_gateway_reference TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE o dashboard_plan_orders%ROWTYPE; m dashboard_memberships%ROWTYPE;
  account_role TEXT; account_kyc TEXT; start_time TIMESTAMPTZ; end_time TIMESTAMPTZ;
BEGIN
  SELECT * INTO o FROM dashboard_plan_orders WHERE txnid = p_txnid;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown dashboard order'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(o.user_id::text, 0));
  SELECT * INTO o FROM dashboard_plan_orders WHERE txnid = p_txnid FOR UPDATE;
  IF o.status = 'success' THEN RETURN jsonb_build_object('status', 'success'); END IF;
  IF o.status = 'review' THEN RETURN jsonb_build_object('status', 'review'); END IF;
  SELECT role, kyc_status INTO account_role, account_kyc FROM users WHERE id = o.user_id;
  SELECT * INTO m FROM dashboard_memberships WHERE user_id = o.user_id FOR UPDATE;
  IF account_role NOT IN ('business', 'supplier') OR account_kyc IS DISTINCT FROM 'approved' OR
     m.payment_reference IS DISTINCT FROM o.source_reference OR
     (o.kind = 'upgrade' AND (m.plan IS DISTINCT FROM o.source_plan OR m.expires_at <= now())) OR
     (o.kind = 'purchase' AND m.status = 'active' AND m.expires_at > now()) THEN
    UPDATE dashboard_plan_orders SET status = 'review', gateway_reference = p_gateway_reference, paid_at = now() WHERE txnid = p_txnid;
    RETURN jsonb_build_object('status', 'review');
  END IF;
  IF o.kind = 'upgrade' THEN
    start_time := m.starts_at; end_time := m.expires_at;
  ELSE
    start_time := now(); end_time := (start_time AT TIME ZONE 'UTC' + INTERVAL '3 months') AT TIME ZONE 'UTC';
  END IF;
  INSERT INTO dashboard_memberships(user_id, plan, status, starts_at, expires_at, payment_reference)
    VALUES(o.user_id, o.plan, 'active', start_time, end_time, p_txnid)
    ON CONFLICT(user_id) DO UPDATE SET plan = EXCLUDED.plan, status = 'active',
      starts_at = EXCLUDED.starts_at, expires_at = EXCLUDED.expires_at,
      payment_reference = EXCLUDED.payment_reference, updated_at = now();
  UPDATE dashboard_plan_orders SET status = 'success', gateway_reference = p_gateway_reference,
    paid_at = now(), starts_at = start_time, expires_at = end_time WHERE txnid = p_txnid;
  IF account_role = 'business' THEN
    UPDATE onboarding SET payment_status = 'paid', last_paid_at = now(),
      next_due_at = end_time, payment_due_date = end_time, terms_accepted = true,
      leads_status = 'leads_activated' WHERE user_id = o.user_id;
    UPDATE dashboard SET is_online = true WHERE user_id = o.user_id;
  END IF;
  RETURN jsonb_build_object('status', 'success', 'plan', o.plan, 'expires_at', end_time);
END $$;
REVOKE ALL ON FUNCTION public.settle_dashboard_order(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_dashboard_order(TEXT, TEXT) TO service_role;

ALTER TABLE public.product_listings ADD COLUMN IF NOT EXISTS dashboard_scope TEXT
  CHECK (dashboard_scope IN ('business', 'property'));
UPDATE public.product_listings SET dashboard_scope = CASE WHEN category = 'Property' THEN 'property' ELSE 'business' END
WHERE role = 'business' AND dashboard_scope IS NULL;
CREATE INDEX IF NOT EXISTS product_listings_dashboard_scope ON public.product_listings(user_id, dashboard_scope);
NOTIFY pgrst, 'reload schema';
COMMIT;
