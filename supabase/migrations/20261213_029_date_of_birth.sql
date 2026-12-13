-- Add Aadhaar date of birth to all business profiles.
-- Age is derived in application code and stored as a persisted convenience value.

ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS date_of_birth DATE;

ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS age INTEGER;

DO $$
BEGIN
  ALTER TABLE profiles
    ADD CONSTRAINT profiles_age_check CHECK (age IS NULL OR (age >= 18 AND age <= 120));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
