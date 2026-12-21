-- Application data stays in KYC until verified payment. A paid application is
-- finalized atomically into users + compatibility profile + operational rows.
ALTER TABLE public.kyc_verifications
  ALTER COLUMN full_name DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS tools_photo_url TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS tools_photo_path TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS submitted BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS education VARCHAR(150),
  ADD COLUMN IF NOT EXISTS password_hash TEXT,
  ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid',
  ADD COLUMN IF NOT EXISTS terms_accepted BOOLEAN NOT NULL DEFAULT FALSE;

-- Old pre-migration applicant rows were complete submissions.
UPDATE public.kyc_verifications SET submitted = TRUE WHERE submitted IS DISTINCT FROM TRUE;

ALTER TABLE public.kyc_verifications
  DROP CONSTRAINT IF EXISTS kyc_verifications_application_payment_status_check;
ALTER TABLE public.kyc_verifications
  ADD CONSTRAINT kyc_verifications_application_payment_status_check
  CHECK (payment_status IN ('unpaid', 'paid', 'failed', 'cancelled'));

CREATE TABLE IF NOT EXISTS public.payment_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  txnid TEXT NOT NULL UNIQUE,
  user_id UUID,
  application_id TEXT,
  role TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'subscription',
  amount NUMERIC(10, 2) NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'success', 'failed', 'cancelled')),
  mihpayid TEXT,
  mode TEXT,
  return_origin TEXT,
  raw_postback JSONB,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.payment_transactions
  ADD COLUMN IF NOT EXISTS application_id TEXT;
ALTER TABLE public.payment_transactions
  DROP CONSTRAINT IF EXISTS payment_transactions_application_id_fkey;
ALTER TABLE public.payment_transactions
  ADD CONSTRAINT payment_transactions_application_id_fkey
  FOREIGN KEY (application_id) REFERENCES public.kyc_verifications(id) ON DELETE SET NULL;
ALTER TABLE public.payment_transactions ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE public.payment_transactions ALTER COLUMN user_id TYPE UUID USING NULLIF(user_id::text, '')::uuid;
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.payment_transactions'::regclass AND contype = 'f'
      AND confrelid = 'public.users'::regclass
  LOOP
    EXECUTE format('ALTER TABLE public.payment_transactions DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
CREATE INDEX IF NOT EXISTS idx_payment_transactions_application_id
  ON public.payment_transactions(application_id);
ALTER TABLE public.kyc_verifications DROP CONSTRAINT IF EXISTS kyc_verifications_user_uuid_fkey;

INSERT INTO storage.buckets (id, name, public)
VALUES ('verification_docs', 'verification_docs', FALSE)
ON CONFLICT (id) DO UPDATE SET public = FALSE;

DROP POLICY IF EXISTS "verification docs service role manages" ON storage.objects;
CREATE POLICY "verification docs service role manages" ON storage.objects
  FOR ALL USING (bucket_id = 'verification_docs' AND auth.role() = 'service_role')
  WITH CHECK (bucket_id = 'verification_docs' AND auth.role() = 'service_role');

-- Keep the four document URL/path pairs in KYC only.
ALTER TABLE public.users DROP COLUMN IF EXISTS verification_documents;
ALTER TABLE public.users DROP COLUMN IF EXISTS aadhaar_front_url;
ALTER TABLE public.users DROP COLUMN IF EXISTS aadhaar_back_url;
ALTER TABLE public.users DROP COLUMN IF EXISTS selfie_url;
ALTER TABLE public.users DROP COLUMN IF EXISTS tools_photo_url;
ALTER TABLE public.users DROP COLUMN IF EXISTS aadhaar_front_path;
ALTER TABLE public.users DROP COLUMN IF EXISTS aadhaar_back_path;
ALTER TABLE public.users DROP COLUMN IF EXISTS selfie_path;
ALTER TABLE public.users DROP COLUMN IF EXISTS tools_photo_path;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT FALSE;

CREATE OR REPLACE FUNCTION public.complete_paid_kyc_application(
  p_application_id TEXT,
  p_txnid TEXT,
  p_mihpayid TEXT DEFAULT NULL,
  p_mode TEXT DEFAULT NULL,
  p_raw_postback JSONB DEFAULT '{}'::jsonb
) RETURNS TABLE(user_id UUID)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  a public.kyc_verifications%ROWTYPE;
  tx public.payment_transactions%ROWTYPE;
  v_user_id UUID;
  v_now TIMESTAMPTZ := now();
  v_due TIMESTAMPTZ;
  v_leads TEXT;
BEGIN
  SELECT * INTO a FROM public.kyc_verifications WHERE id = p_application_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Application not found'; END IF;
  SELECT * INTO tx FROM public.payment_transactions WHERE txnid = p_txnid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment transaction not found'; END IF;
  IF tx.application_id IS DISTINCT FROM a.id THEN RAISE EXCEPTION 'Payment does not belong to this application'; END IF;
  IF tx.status <> 'success' THEN RAISE EXCEPTION 'Payment is not successful'; END IF;
  IF a.status <> 'approved' OR NOT a.submitted OR a.password_hash IS NULL OR a.username IS NULL OR a.username = '' THEN
    RAISE EXCEPTION 'Application must be approved and registered before payment finalization';
  END IF;

  IF tx.user_id IS NOT NULL THEN RETURN QUERY SELECT tx.user_id; RETURN; END IF;
  IF EXISTS (SELECT 1 FROM public.users u WHERE u.phone = a.phone OR lower(u.username) = lower(a.username)) THEN
    RAISE EXCEPTION 'Phone or username already belongs to a user';
  END IF;

  v_user_id := gen_random_uuid();
  v_due := v_now + interval '1 month';
  v_leads := CASE a.role WHEN 'supplier' THEN 'deals_activated' WHEN 'partner' THEN 'leads_activated' ELSE 'active' END;

  INSERT INTO public.users (
    id, role, phone, username, password_hash, full_name, business_name, date_of_birth,
    age, partner_type, category_id, category_name, skill_level, has_team, team_members_count,
    has_tools, knows_work_completely, experience_years, education, design_software,
    shop_years, address, city, state, pincode, latitude, longitude, profile_photo_url,
    banner_url, reference_number, order_assign, kyc_status, kyc_approved_at
  ) VALUES (
    v_user_id, a.role, a.phone, a.username, a.password_hash, a.full_name, a.business_name,
    a.date_of_birth, a.age, a.partner_type, a.category_id, a.category_name, a.skill_level,
    a.has_team, a.team_members_count, a.has_tools, a.knows_work_completely,
    a.experience_years, COALESCE(a.education, a.courses_completed), a.design_software,
    a.shop_years, a.address, a.city, a.state, a.pincode, a.latitude, a.longitude,
    a.profile_photo_url, a.banner_url, a.reference_number, COALESCE(a.order_assign, FALSE),
    'approved', a.reviewed_at
  );
  UPDATE public.users SET verified = TRUE WHERE id = v_user_id;

  -- Compatibility anchor for existing joins; business data has one canonical
  -- copy in users. Profile remains only as the foreign-key anchor.
  INSERT INTO public.profiles(user_id, full_name, business_name, category_id, category_name, address, city, state, pincode, latitude, longitude, date_of_birth, age, profile_photo_url, banner_url, education, design_software, partner_type)
    VALUES (v_user_id, a.full_name, a.business_name, a.category_id, a.category_name, a.address, a.city, a.state, a.pincode, a.latitude, a.longitude, a.date_of_birth, a.age, a.profile_photo_url, a.banner_url, COALESCE(a.education, a.courses_completed), a.design_software, a.partner_type);
  INSERT INTO public.onboarding(user_id, ig_id, skill_level, payment_status, payment_due_date, last_paid_at, next_due_at, leads_status, terms_accepted)
    VALUES (v_user_id, a.ig_id, a.skill_level, 'paid', v_due, v_now, v_due, v_leads, a.terms_accepted);
  INSERT INTO public.dashboard(user_id, is_online) VALUES (v_user_id, TRUE);

  UPDATE public.payment_transactions
    SET user_id = v_user_id, status = 'success', mihpayid = COALESCE(p_mihpayid, mihpayid),
        mode = COALESCE(p_mode, mode), raw_postback = p_raw_postback,
        verified_at = v_now, updated_at = v_now
    WHERE txnid = p_txnid;
  DELETE FROM public.kyc_verifications WHERE id = a.id;
  RETURN QUERY SELECT v_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_paid_kyc_application(TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_paid_kyc_application(TEXT, TEXT, TEXT, TEXT, JSONB) TO service_role;

NOTIFY pgrst, 'reload schema';
