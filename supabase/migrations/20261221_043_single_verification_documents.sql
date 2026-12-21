-- Keep verification material in one users column instead of parallel URL/path
-- columns. Preserve existing values before removing the duplicated columns.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS verification_documents JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE users
SET verification_documents = jsonb_build_object(
  'aadhaar_front', jsonb_build_object('url', aadhaar_front_url, 'path', aadhaar_front_path),
  'aadhaar_back', jsonb_build_object('url', aadhaar_back_url, 'path', aadhaar_back_path),
  'selfie', jsonb_build_object('url', selfie_url, 'path', selfie_path),
  'tools', jsonb_build_object('url', tools_photo_url, 'path', tools_photo_path)
)
WHERE verification_documents = '{}'::jsonb
  AND (aadhaar_front_url IS NOT NULL OR aadhaar_back_url IS NOT NULL OR selfie_url IS NOT NULL OR tools_photo_url IS NOT NULL
    OR aadhaar_front_path IS NOT NULL OR aadhaar_back_path IS NOT NULL OR selfie_path IS NOT NULL OR tools_photo_path IS NOT NULL);

ALTER TABLE users
  DROP COLUMN IF EXISTS aadhaar_front_url,
  DROP COLUMN IF EXISTS aadhaar_back_url,
  DROP COLUMN IF EXISTS selfie_url,
  DROP COLUMN IF EXISTS tools_photo_url,
  DROP COLUMN IF EXISTS aadhaar_front_path,
  DROP COLUMN IF EXISTS aadhaar_back_path,
  DROP COLUMN IF EXISTS selfie_path,
  DROP COLUMN IF EXISTS tools_photo_path;

NOTIFY pgrst, 'reload schema';
