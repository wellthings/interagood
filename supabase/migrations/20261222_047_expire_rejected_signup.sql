BEGIN;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS rejection_expires_at timestamptz;
CREATE INDEX IF NOT EXISTS users_rejection_expiry ON public.users(rejection_expires_at) WHERE rejection_expires_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.expire_rejected_signups() RETURNS void
LANGUAGE sql SET search_path=public AS $$
 DELETE FROM users u WHERE u.rejection_expires_at <= now()
   AND u.role IN ('partner','supplier','architect') AND u.kyc_status='rejected'
   AND u.kyc_approved_at IS NULL AND u.payment_status='unpaid'
   AND NOT EXISTS (SELECT FROM onboarding o WHERE o.user_id=u.id AND (o.last_paid_at IS NOT NULL OR o.payment_status='paid' OR o.payment_attempts <> '{}'::jsonb))
   AND NOT EXISTS (SELECT FROM kyc_verifications k WHERE k.user_uuid=u.id);
$$;
REVOKE ALL ON FUNCTION public.expire_rejected_signups() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.expire_rejected_signups() TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
