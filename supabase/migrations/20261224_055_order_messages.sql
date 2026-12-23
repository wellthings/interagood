-- In-app chat messages between client and partner for an assignment.
CREATE TABLE IF NOT EXISTS order_messages (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id UUID NOT NULL REFERENCES public.order_assignments(id) ON DELETE CASCADE,
  sender_id  UUID NOT NULL,
  sender_role TEXT NOT NULL CHECK (sender_role IN ('client','partner')),
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS order_messages_assignment_idx ON public.order_messages (assignment_id, created_at);
ALTER TABLE public.order_messages ENABLE ROW LEVEL SECURITY;
