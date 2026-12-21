-- Approved business and verification data becomes durable on users only after
-- payment succeeds. profiles remains a compatibility mirror for existing app
-- queries while the user table is the canonical source for the account.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS full_name VARCHAR(120),
  ADD COLUMN IF NOT EXISTS business_name VARCHAR(150),
  ADD COLUMN IF NOT EXISTS date_of_birth DATE,
  ADD COLUMN IF NOT EXISTS age INTEGER,
  ADD COLUMN IF NOT EXISTS partner_type VARCHAR(20),
  ADD COLUMN IF NOT EXISTS category_id INTEGER,
  ADD COLUMN IF NOT EXISTS category_name VARCHAR(120),
  ADD COLUMN IF NOT EXISTS skill_level VARCHAR(30),
  ADD COLUMN IF NOT EXISTS has_team BOOLEAN,
  ADD COLUMN IF NOT EXISTS team_members_count INTEGER,
  ADD COLUMN IF NOT EXISTS has_tools BOOLEAN,
  ADD COLUMN IF NOT EXISTS knows_work_completely BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS experience_years INTEGER,
  ADD COLUMN IF NOT EXISTS education VARCHAR(150),
  ADD COLUMN IF NOT EXISTS design_software VARCHAR(120),
  ADD COLUMN IF NOT EXISTS shop_years INTEGER,
  ADD COLUMN IF NOT EXISTS address TEXT,
  ADD COLUMN IF NOT EXISTS city VARCHAR(80),
  ADD COLUMN IF NOT EXISTS state VARCHAR(80),
  ADD COLUMN IF NOT EXISTS pincode VARCHAR(20),
  ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS profile_photo_url TEXT,
  ADD COLUMN IF NOT EXISTS banner_url TEXT,
  ADD COLUMN IF NOT EXISTS reference_number VARCHAR(80),
  ADD COLUMN IF NOT EXISTS order_assign BOOLEAN,
  ADD COLUMN IF NOT EXISTS kyc_status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS kyc_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS kyc_rejection_reason TEXT;

-- Backfill the canonical user columns for accounts that already had a profile.
UPDATE users AS u
SET full_name = COALESCE(u.full_name, p.full_name),
    business_name = COALESCE(u.business_name, p.business_name),
    date_of_birth = COALESCE(u.date_of_birth, p.date_of_birth),
    age = COALESCE(u.age, p.age),
    partner_type = COALESCE(u.partner_type, p.partner_type),
    category_id = COALESCE(u.category_id, p.category_id),
    category_name = COALESCE(u.category_name, p.category_name),
    skill_level = COALESCE(u.skill_level, p.skill_level),
    has_team = COALESCE(u.has_team, p.has_team),
    team_members_count = COALESCE(u.team_members_count, p.team_members_count),
    has_tools = COALESCE(u.has_tools, p.has_tools),
    knows_work_completely = COALESCE(u.knows_work_completely, p.knows_work_completely),
    experience_years = COALESCE(u.experience_years, p.experience_years),
    education = COALESCE(u.education, p.education),
    design_software = COALESCE(u.design_software, p.design_software),
    shop_years = COALESCE(u.shop_years, p.shop_years),
    address = COALESCE(u.address, p.address),
    city = COALESCE(u.city, p.city),
    state = COALESCE(u.state, p.state),
    pincode = COALESCE(u.pincode, p.pincode),
    latitude = COALESCE(u.latitude, p.latitude),
    longitude = COALESCE(u.longitude, p.longitude),
    profile_photo_url = COALESCE(u.profile_photo_url, p.profile_photo_url),
    banner_url = COALESCE(u.banner_url, p.banner_url),
    reference_number = COALESCE(u.reference_number, p.reference_number),
    order_assign = COALESCE(u.order_assign, p.order_assign),
    kyc_status = COALESCE(u.kyc_status, p.kyc_status),
    kyc_approved_at = COALESCE(u.kyc_approved_at, p.kyc_approved_at),
    kyc_rejection_reason = COALESCE(u.kyc_rejection_reason, p.kyc_rejection_reason)
FROM profiles AS p
WHERE p.user_id = u.id;

NOTIFY pgrst, 'reload schema';
