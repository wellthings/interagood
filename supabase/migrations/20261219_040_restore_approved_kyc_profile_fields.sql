-- KYC approval stores the complete non-photo business profile on profiles.
-- These fields were moved away by migration 028, but approved profile/admin
-- views need them to remain durable on the profile row.
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS has_tools BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS knows_work_completely BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS skill_level TEXT;

NOTIFY pgrst, 'reload schema';
