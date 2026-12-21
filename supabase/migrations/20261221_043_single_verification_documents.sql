-- Historical filename retained because deployed databases have already applied
-- this migration. Document URLs and storage paths now stay only in KYC.
ALTER TABLE users DROP COLUMN IF EXISTS verification_documents;
ALTER TABLE users DROP COLUMN IF EXISTS aadhaar_front_url;
ALTER TABLE users DROP COLUMN IF EXISTS aadhaar_back_url;
ALTER TABLE users DROP COLUMN IF EXISTS selfie_url;
ALTER TABLE users DROP COLUMN IF EXISTS tools_photo_url;
ALTER TABLE users DROP COLUMN IF EXISTS aadhaar_front_path;
ALTER TABLE users DROP COLUMN IF EXISTS aadhaar_back_path;
ALTER TABLE users DROP COLUMN IF EXISTS selfie_path;
ALTER TABLE users DROP COLUMN IF EXISTS tools_photo_path;
NOTIFY pgrst, 'reload schema';
