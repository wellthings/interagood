ALTER TABLE public.assignment_video_calls ADD COLUMN IF NOT EXISTS media_type text NOT NULL DEFAULT 'video' CHECK (media_type IN ('audio', 'video'));
NOTIFY pgrst, 'reload schema';
