ALTER TABLE kyc_verifications
  ADD COLUMN IF NOT EXISTS order_assign BOOLEAN NOT NULL DEFAULT FALSE;

NOTIFY pgrst, 'reload schema';
