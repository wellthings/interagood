BEGIN;
CREATE TABLE public.assignment_video_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id uuid NOT NULL REFERENCES public.order_assignments(id) ON DELETE CASCADE,
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  partner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  caller text NOT NULL CHECK(caller IN ('client','partner')),
  status text NOT NULL DEFAULT 'ringing' CHECK(status IN ('ringing','active','ended')),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '45 seconds')
);
ALTER TABLE public.assignment_video_calls ENABLE ROW LEVEL SECURITY;
CREATE UNIQUE INDEX video_call_client_busy ON public.assignment_video_calls(client_id) WHERE status <> 'ended';
CREATE UNIQUE INDEX video_call_partner_busy ON public.assignment_video_calls(partner_id) WHERE status <> 'ended';
CREATE INDEX video_call_expiry ON public.assignment_video_calls(expires_at) WHERE status <> 'ended';
NOTIFY pgrst,'reload schema';
COMMIT;
