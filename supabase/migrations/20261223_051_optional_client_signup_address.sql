ALTER TABLE public.clients ALTER COLUMN location_name DROP NOT NULL;
NOTIFY pgrst, 'reload schema';
