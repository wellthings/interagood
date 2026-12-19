ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS kyc_rejection_reason TEXT;

NOTIFY pgrst, 'reload schema';
