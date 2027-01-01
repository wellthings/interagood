-- Run in a disposable database after the migration and a minimal existing-schema fixture.
INSERT INTO users(id, role, kyc_status) VALUES
 ('00000000-0000-0000-0000-000000000001','business','approved'),
 ('00000000-0000-0000-0000-000000000002','supplier','approved'),
 ('00000000-0000-0000-0000-000000000003','partner','approved');
INSERT INTO onboarding(user_id, payment_status) SELECT id, 'unpaid' FROM users;
INSERT INTO dashboard(user_id, is_online) SELECT id, false FROM users;
INSERT INTO dashboard_plan_orders(txnid,user_id,plan,kind,amount_paise,quote_expires_at,return_origin) VALUES
 ('purchase','00000000-0000-0000-0000-000000000001','business','purchase',29900,now()+interval '15 minutes','https://interagood.in'),
 ('supplier','00000000-0000-0000-0000-000000000002','property','purchase',44900,now()+interval '15 minutes','https://interagood.in'),
 ('forbidden','00000000-0000-0000-0000-000000000003','both','purchase',69900,now()+interval '15 minutes','https://interagood.in');
DO $$ DECLARE original_expiry timestamptz; original_start timestamptz; result jsonb;
BEGIN
  result := settle_dashboard_order('purchase','gateway-1');
  IF result->>'status' <> 'success' THEN RAISE EXCEPTION 'purchase failed'; END IF;
  SELECT expires_at, starts_at INTO original_expiry, original_start FROM dashboard_memberships WHERE payment_reference='purchase';
  IF original_expiry <> ((original_start AT TIME ZONE 'UTC' + interval '3 months') AT TIME ZONE 'UTC') THEN RAISE EXCEPTION 'wrong duration'; END IF;
  PERFORM settle_dashboard_order('purchase','gateway-1');
  IF (SELECT expires_at FROM dashboard_memberships WHERE payment_reference='purchase') <> original_expiry THEN RAISE EXCEPTION 'retry extended expiry'; END IF;
  INSERT INTO dashboard_plan_orders(txnid,user_id,plan,kind,source_plan,source_reference,amount_paise,starts_at,expires_at,quote_expires_at,return_origin)
   VALUES('upgrade','00000000-0000-0000-0000-000000000001','both','upgrade','business','purchase',20000,original_start,original_expiry,now()+interval '15 minutes','https://interagood.in'),
   ('racing-upgrade','00000000-0000-0000-0000-000000000001','both','upgrade','business','purchase',20000,original_start,original_expiry,now()+interval '15 minutes','https://interagood.in');
  PERFORM settle_dashboard_order('upgrade','gateway-2');
  IF (SELECT plan FROM dashboard_memberships WHERE payment_reference='upgrade') <> 'both' THEN RAISE EXCEPTION 'upgrade not applied'; END IF;
  IF (SELECT expires_at FROM dashboard_memberships WHERE payment_reference='upgrade') <> original_expiry THEN RAISE EXCEPTION 'upgrade changed expiry'; END IF;
  result := settle_dashboard_order('racing-upgrade','gateway-3');
  IF result->>'status' <> 'review' THEN RAISE EXCEPTION 'stale checkout not caught'; END IF;
  PERFORM settle_dashboard_order('supplier','gateway-4');
  IF (SELECT payment_status FROM onboarding WHERE user_id='00000000-0000-0000-0000-000000000002') <> 'unpaid' THEN RAISE EXCEPTION 'supplier subscription changed'; END IF;
  result := settle_dashboard_order('forbidden','gateway-5');
  IF result->>'status' <> 'review' THEN RAISE EXCEPTION 'restricted role allowed'; END IF;
  IF EXISTS (SELECT 1 FROM dashboard_memberships WHERE user_id='00000000-0000-0000-0000-000000000003') THEN RAISE EXCEPTION 'restricted role membership created'; END IF;
END $$;
SELECT 'PASS: purchase, calendar months, duplicate callback, upgrade expiry, stale order, supplier isolation, restricted role';
