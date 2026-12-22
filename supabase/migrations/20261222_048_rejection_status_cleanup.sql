BEGIN;
CREATE FUNCTION public.schedule_rejection_expiry() RETURNS trigger
LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF NEW.kyc_status IS DISTINCT FROM 'rejected' THEN
    NEW.rejection_expires_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.rejection_expires_at := now() + interval '1 minute';
  ELSIF OLD.kyc_status IS DISTINCT FROM 'rejected' OR OLD.rejection_expires_at IS NULL THEN
    NEW.rejection_expires_at := now() + interval '1 minute';
  ELSE
    NEW.rejection_expires_at := OLD.rejection_expires_at;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER schedule_rejection_expiry BEFORE INSERT OR UPDATE OF kyc_status ON public.users
FOR EACH ROW EXECUTE FUNCTION public.schedule_rejection_expiry();
UPDATE public.users SET rejection_expires_at = now() + interval '1 minute'
WHERE kyc_status='rejected' AND rejection_expires_at IS NULL;
CREATE OR REPLACE FUNCTION public.expire_rejected_signups() RETURNS void
LANGUAGE sql SET search_path=public AS $$
  DELETE FROM public.users WHERE kyc_status='rejected' AND rejection_expires_at <= now();
$$;
COMMIT;
