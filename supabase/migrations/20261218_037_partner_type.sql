ALTER TABLE profiles ADD COLUMN IF NOT EXISTS partner_type TEXT;

DO $$ BEGIN
  ALTER TABLE profiles ADD CONSTRAINT profiles_partner_type_check
    CHECK (partner_type IS NULL OR partner_type IN ('carigar', 'helper'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE kyc_verifications ADD COLUMN IF NOT EXISTS partner_type VARCHAR(20);
ALTER TABLE kyc_verifications ADD COLUMN IF NOT EXISTS tools_photo_url TEXT DEFAULT '';
ALTER TABLE kyc_verifications ADD COLUMN IF NOT EXISTS tools_photo_path TEXT DEFAULT '';
ALTER TABLE kyc_verifications ALTER COLUMN tools_photo_url DROP NOT NULL;
ALTER TABLE kyc_verifications ALTER COLUMN tools_photo_path DROP NOT NULL;
