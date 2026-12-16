ALTER TABLE public.order_items
  DROP CONSTRAINT IF EXISTS order_items_requirement_type_check;

ALTER TABLE public.order_items
  ADD CONSTRAINT order_items_requirement_type_check
  CHECK (requirement_type IN ('new', 'repair', 'renovation', 'full_interior'));
