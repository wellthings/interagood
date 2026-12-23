ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS profile_photo_url text;
NOTIFY pgrst,'reload schema';
