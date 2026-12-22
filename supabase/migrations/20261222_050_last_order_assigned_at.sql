BEGIN;
ALTER TABLE public.users ADD COLUMN last_order_assigned_at timestamptz;
CREATE FUNCTION public.remember_last_order_assignment() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  UPDATE users SET last_order_assigned_at = NEW.assigned_at
  WHERE id = NEW.partner_id AND (last_order_assigned_at IS NULL OR last_order_assigned_at < NEW.assigned_at);
  RETURN NEW;
END $$;
CREATE TRIGGER remember_last_order_assignment AFTER INSERT OR UPDATE OF partner_id, assigned_at
ON public.order_assignments FOR EACH ROW WHEN (NEW.partner_id IS NOT NULL AND NEW.assigned_at IS NOT NULL)
EXECUTE FUNCTION public.remember_last_order_assignment();
UPDATE public.users u SET last_order_assigned_at = a.latest
FROM (SELECT partner_id, max(assigned_at) AS latest FROM public.order_assignments
      WHERE partner_id IS NOT NULL AND assigned_at IS NOT NULL GROUP BY partner_id) a
WHERE u.id = a.partner_id;
NOTIFY pgrst, 'reload schema';
COMMIT;
