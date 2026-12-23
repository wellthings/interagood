BEGIN;
ALTER TABLE public.cart_requests ADD COLUMN order_code text NOT NULL
  DEFAULT ('O' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,12)) || lpad(floor(random()*100)::int::text,2,'0')),
  ADD CONSTRAINT cart_requests_order_code_unique UNIQUE(order_code),
  ADD CONSTRAINT cart_requests_order_code_format CHECK(order_code ~ '^O[A-Z0-9]{12}[0-9]{2}$');
CREATE TABLE public.order_assignment_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES public.cart_requests(id) ON DELETE CASCADE,
  assignment_id uuid NOT NULL, member_id uuid NOT NULL, member_name text, member_role text,
  work_type text, assigned_at timestamptz NOT NULL
);
ALTER TABLE public.order_assignment_history ENABLE ROW LEVEL SECURITY;
CREATE INDEX order_assignment_history_order_idx ON public.order_assignment_history(order_id,assigned_at);
CREATE FUNCTION public.log_order_assignment() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.partner_id IS NOT DISTINCT FROM NEW.partner_id AND OLD.assigned_at IS NOT DISTINCT FROM NEW.assigned_at THEN RETURN NEW; END IF;
  END IF;
  INSERT INTO order_assignment_history(order_id,assignment_id,member_id,member_name,member_role,work_type,assigned_at)
  SELECT NEW.order_id,NEW.id,NEW.partner_id,coalesce(nullif(full_name,''),username),role,NEW.work_type,NEW.assigned_at FROM users WHERE id=NEW.partner_id;
  RETURN NEW;
END $$;
CREATE TRIGGER log_order_assignment AFTER INSERT OR UPDATE OF partner_id, assigned_at ON public.order_assignments
FOR EACH ROW WHEN(NEW.partner_id IS NOT NULL AND NEW.assigned_at IS NOT NULL) EXECUTE FUNCTION public.log_order_assignment();
INSERT INTO public.order_assignment_history(order_id,assignment_id,member_id,member_name,member_role,work_type,assigned_at)
SELECT a.order_id,a.id,a.partner_id,coalesce(nullif(u.full_name,''),u.username),u.role,a.work_type,a.assigned_at
FROM public.order_assignments a LEFT JOIN public.users u ON a.partner_id=u.id WHERE a.partner_id IS NOT NULL AND a.assigned_at IS NOT NULL;
NOTIFY pgrst,'reload schema';
COMMIT;
