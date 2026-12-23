BEGIN;
ALTER TABLE public.order_assignments ADD COLUMN client_confirmed_at timestamptz;
CREATE FUNCTION public.clear_assignment_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.partner_id IS DISTINCT FROM OLD.partner_id OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at THEN
    NEW.client_confirmed_at := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER clear_assignment_confirmation BEFORE UPDATE ON public.order_assignments
FOR EACH ROW EXECUTE FUNCTION public.clear_assignment_confirmation();

CREATE FUNCTION public.finish_confirmed_assignment(p_order uuid, p_assignment uuid, p_partner uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM 1 FROM cart_requests WHERE id = p_order AND status <> 'cancelled' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE order_assignments SET status = 'completed'
    WHERE id = p_assignment AND order_id = p_order AND partner_id = p_partner
      AND client_confirmed_at IS NOT NULL AND status IN ('assigned','in_progress','completed');
  IF NOT FOUND THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM order_assignments WHERE order_id = p_order AND status NOT IN ('completed','cancelled'))
    AND NOT EXISTS (SELECT 1 FROM order_items WHERE order_id = p_order AND assignment_id IS NULL) THEN
    UPDATE cart_requests SET status = 'closed' WHERE id = p_order;
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.finish_confirmed_assignment(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_confirmed_assignment(uuid,uuid,uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
