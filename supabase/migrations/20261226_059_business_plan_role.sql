-- 059 Business plan signup role (Business, Property and Both plans share the business profile flow)
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE public.users
  ADD CONSTRAINT users_role_check
  CHECK (role IN ('partner', 'supplier', 'architect', 'site_inspector', 'admin', 'business'));

ALTER TABLE public.kyc_verifications DROP CONSTRAINT IF EXISTS kyc_verifications_role_check;
ALTER TABLE public.kyc_verifications
  ADD CONSTRAINT kyc_verifications_role_check
  CHECK (role IN ('partner', 'supplier', 'architect', 'business'));

NOTIFY pgrst, 'reload schema';
