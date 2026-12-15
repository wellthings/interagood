-- Store each cart order item's estimate description and permit New/Repairing changes.
ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS estimate_description TEXT;
