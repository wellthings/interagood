BEGIN;

-- Server-only persistent VAPID keys: created once by the backend after migration.
CREATE TABLE IF NOT EXISTS public.web_push_config (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  public_key text NOT NULL,
  private_key text NOT NULL
);
ALTER TABLE public.web_push_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.web_push_config FROM anon, authenticated;
GRANT ALL ON public.web_push_config TO service_role;

CREATE TABLE IF NOT EXISTS public.web_push_subscriptions (
  endpoint text PRIMARY KEY,
  client_id uuid REFERENCES public.clients(id) ON DELETE CASCADE,
  partner_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((client_id IS NOT NULL) <> (partner_id IS NOT NULL))
);
ALTER TABLE public.web_push_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.web_push_subscriptions FROM anon, authenticated;
GRANT ALL ON public.web_push_subscriptions TO service_role;
CREATE INDEX IF NOT EXISTS web_push_client_idx ON public.web_push_subscriptions(client_id);
CREATE INDEX IF NOT EXISTS web_push_partner_idx ON public.web_push_subscriptions(partner_id);

-- Only the server may call this, after checking ownership of every assignment.
CREATE OR REPLACE FUNCTION public.order_chat_summaries(assignment_ids uuid[], actor_role text)
RETURNS TABLE(assignment_id uuid, last_message jsonb, unread_count bigint)
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT a.id,
    (SELECT jsonb_build_object('id', m.id, 'message', m.message,
       'sender_role', m.sender_role, 'created_at', m.created_at)
     FROM public.order_messages m WHERE m.assignment_id = a.id
     ORDER BY m.created_at DESC, m.id DESC LIMIT 1),
    (SELECT count(*) FROM public.order_messages m
     WHERE m.assignment_id = a.id AND m.sender_role <> actor_role
       AND m.read_at IS NULL)
  FROM unnest(assignment_ids) AS a(id);
$$;
REVOKE ALL ON FUNCTION public.order_chat_summaries(uuid[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.order_chat_summaries(uuid[], text) TO service_role;
CREATE INDEX IF NOT EXISTS order_messages_unread_idx
  ON public.order_messages(assignment_id, sender_role) WHERE read_at IS NULL;

NOTIFY pgrst, 'reload schema';
COMMIT;
