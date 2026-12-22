BEGIN;
LOCK TABLE public.profiles, public.payment_transactions, public.onboarding, public.users IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS email varchar(150),
  ADD COLUMN IF NOT EXISTS restricted_until timestamptz,
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'unpaid';
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.profiles p LEFT JOIN public.users u ON u.id=p.user_id
    WHERE u.id IS NULL OR p.kyc_status IS DISTINCT FROM 'approved' OR u.kyc_status IS DISTINCT FROM 'approved')
  THEN RAISE EXCEPTION 'Reconcile unmatched or unapproved profiles before removing profiles'; END IF;
END $$;
UPDATE public.users u SET restricted_until=p.restricted_until, email=coalesce(u.email,p.email)
FROM public.profiles p WHERE p.user_id=u.id;
UPDATE public.users u SET payment_status=o.payment_status FROM public.onboarding o WHERE o.user_id=u.id;

ALTER TABLE public.onboarding DROP CONSTRAINT onboarding_user_id_fkey,
  ADD FOREIGN KEY(user_id) REFERENCES public.users(id) ON DELETE CASCADE;
ALTER TABLE public.dashboard DROP CONSTRAINT dashboard_user_id_fkey,
  ADD FOREIGN KEY(user_id) REFERENCES public.users(id) ON DELETE CASCADE;

-- Keep gateway attempts for callback retries, without a separate transactions table.
REVOKE ALL ON public.onboarding FROM PUBLIC, anon, authenticated;
ALTER TABLE public.onboarding ADD COLUMN payment_attempts jsonb NOT NULL DEFAULT '{}';
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.payment_transactions t LEFT JOIN public.onboarding o ON o.user_id=t.user_id WHERE o.user_id IS NULL)
  THEN RAISE EXCEPTION 'Unassigned historical payment: reconcile the owner before applying this migration'; END IF;
END $$;
UPDATE public.onboarding o SET payment_attempts=a.attempts
FROM (SELECT user_id,jsonb_object_agg(txnid,to_jsonb(t)) AS attempts
      FROM public.payment_transactions t GROUP BY user_id) a WHERE a.user_id=o.user_id;
CREATE INDEX onboarding_payment_keys ON public.onboarding USING gin(payment_attempts);

CREATE FUNCTION public.save_account_payment(p_user uuid,p_txnid text,p_data jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  UPDATE onboarding SET payment_attempts=jsonb_set(payment_attempts,ARRAY[p_txnid],
    coalesce(payment_attempts->p_txnid,'{}'::jsonb) || p_data)
  WHERE user_id=p_user;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment account missing'; END IF;
END $$;
CREATE FUNCTION public.read_account_payment(p_txnid text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  SELECT payment_attempts->p_txnid FROM onboarding WHERE payment_attempts ? p_txnid;
$$;
REVOKE ALL ON FUNCTION public.save_account_payment(uuid,text,jsonb), public.read_account_payment(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.save_account_payment(uuid,text,jsonb), public.read_account_payment(text) TO service_role;

CREATE FUNCTION public.sync_account_payment_status() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  UPDATE users SET payment_status=NEW.payment_status WHERE id=NEW.user_id;
  RETURN NEW;
END $$;
CREATE TRIGGER sync_account_payment_status AFTER INSERT OR UPDATE OF payment_status ON public.onboarding
FOR EACH ROW EXECUTE FUNCTION public.sync_account_payment_status();

CREATE FUNCTION public.approve_account_kyc(p_id text,p_reference text,p_assign boolean,p_version timestamptz)
RETURNS uuid LANGUAGE plpgsql SET search_path=public AS $$
DECLARE k kyc_verifications%ROWTYPE;
BEGIN
  SELECT * INTO STRICT k FROM kyc_verifications WHERE id=p_id AND submitted AND status='pending' FOR UPDATE;
  IF k.updated_at IS DISTINCT FROM p_version OR nullif(trim(p_reference),'') IS NULL THEN
    RAISE EXCEPTION 'Refresh the verification request before approval';
  END IF;
  UPDATE users SET
    full_name=k.full_name,
    business_name=k.business_name,
    date_of_birth=k.date_of_birth,
    age=k.age,
    partner_type=k.partner_type,
    category_id=k.category_id,
    category_name=k.category_name,
    skill_level=k.skill_level,
    has_team=k.has_team,
    team_members_count=k.team_members_count,
    has_tools=k.has_tools,
    knows_work_completely=k.knows_work_completely,
    experience_years=k.experience_years,
    design_software=k.design_software,
    shop_years=k.shop_years,
    address=k.address,
    city=k.city,
    state=k.state,
    pincode=k.pincode,
    latitude=k.latitude,
    longitude=k.longitude,
    profile_photo_url=k.profile_photo_url,
    banner_url=k.banner_url,
    education=coalesce(nullif(k.education,''), k.courses_completed),
    reference_number=p_reference, order_assign=p_assign, kyc_status='approved',
    kyc_rejection_reason=NULL, kyc_approved_at=now(), verified=true, updated_at=now()
  WHERE id=k.user_uuid AND role=k.role;
  IF NOT FOUND THEN RAISE EXCEPTION 'Registered account missing'; END IF;
  UPDATE onboarding SET skill_level=k.skill_level WHERE user_id=k.user_uuid;
  DELETE FROM kyc_verifications WHERE id=k.id;
  RETURN k.user_uuid;
END $$;
REVOKE ALL ON FUNCTION public.approve_account_kyc(text,text,boolean,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.approve_account_kyc(text,text,boolean,timestamptz) TO service_role;

DROP FUNCTION IF EXISTS public.complete_paid_kyc_application(text,text,text,text,jsonb);
DROP TABLE public.profiles;
DROP TABLE public.payment_transactions;
NOTIFY pgrst,'reload schema';
COMMIT;
