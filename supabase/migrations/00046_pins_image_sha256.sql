-- ============================================================================
-- Migration: Content hash of pin images (WEI-207, ADR-0011)
-- ============================================================================
-- The MCP tool `create_pins_from_chat_images` skips an image whose content
-- already backs a pin of the same blog project, so ChatGPT can send the same
-- batch again. The MCP pin tools store the SHA-256 of the file here.
--
-- NULL for UI uploads and for every pin created before this migration: those
-- pins are never found as duplicates. No backfill.
--
-- Not unique on purpose: `create_pin` and `create_pin_from_chat_image` may
-- create a second pin with the same image.
--
-- Additive and nullable, so it is safe to apply BEFORE the app deploy. The new
-- app code writes the column on every MCP pin insert, so until this migration
-- is applied those inserts fail.

BEGIN;

ALTER TABLE public.pins
  ADD COLUMN IF NOT EXISTS image_sha256 TEXT;

COMMENT ON COLUMN public.pins.image_sha256 IS
  'Hex SHA-256 of the image file, set by the MCP pin tools for duplicate detection (ADR-0011). NULL for UI uploads and older pins.';

CREATE INDEX IF NOT EXISTS pins_project_image_sha256_idx
  ON public.pins (blog_project_id, image_sha256)
  WHERE image_sha256 IS NOT NULL;

COMMIT;
