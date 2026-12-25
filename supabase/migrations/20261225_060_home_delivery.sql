BEGIN;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS home_delivery boolean NOT NULL DEFAULT false;
ALTER TABLE public.kyc_verifications ADD COLUMN IF NOT EXISTS home_delivery boolean NOT NULL DEFAULT false;

-- Preserve the home delivery flag in the same approval transaction before the KYC record is cleared.
CREATE OR REPLACE FUNCTION public.approve_account_kyc(p_id text,p_reference text,p_assign boolean,p_version timestamptz)
RETURNS uuid LANGUAGE plpgsql SET search_path=public AS $$
DECLARE k kyc_verifications%ROWTYPE;
BEGIN
  SELECT * INTO STRICT k FROM kyc_verifications WHERE id=p_id AND submitted AND status='pending' FOR UPDATE;
  IF k.updated_at IS DISTINCT FROM p_version OR nullif(trim(p_reference),'') IS NULL THEN
    RAISE EXCEPTION 'Refresh the verification request before approval';
  END IF;
  UPDATE users SET
    supplier_tags=k.supplier_tags,
    home_delivery=k.home_delivery,
    gender=k.gender,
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
NOTIFY pgrst,'reload schema';
COMMIT;
