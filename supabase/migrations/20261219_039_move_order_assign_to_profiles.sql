ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS order_assign BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'kyc_verifications' AND column_name = 'order_assign'
  ) THEN
    UPDATE profiles AS p
    SET order_assign = k.order_assign
    FROM kyc_verifications AS k
    WHERE k.user_uuid = p.user_id
      AND k.status = 'approved'
      AND k.order_assign IS NOT NULL;

    ALTER TABLE kyc_verifications DROP COLUMN order_assign;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
