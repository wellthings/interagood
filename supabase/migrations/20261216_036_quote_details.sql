ALTER TABLE cart_requests
  ADD COLUMN IF NOT EXISTS quote_details JSONB;
