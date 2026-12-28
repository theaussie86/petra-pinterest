---
status: accepted
---

# Bulk chat images: paired by order, duplicates found by content hash

`create_pins_from_chat_images` creates up to 10 pins from chat images in one call (WEI-207). The images are one top-level array `image_files`, listed in `_meta["openai/fileParams"]`. The metadata is a second array `pins`. Image n belongs to entry n. Lists of different length are refused and nothing is created.

## Why

- **Order is the only key available.** The Apps SDK documents file params as top-level fields holding a file object or an array of them, so a file cannot sit inside its metadata entry. `file_name` is optional and `file_id` is unknown to the model, so neither can link an image to its text.
- **Wrong pairs are possible, so a human checks.** Pinfinity cannot see whether ChatGPT kept the order. The tool never schedules, and the result names title and image URL per position. The user approves before `schedule_pins`.
- **Duplicates are found by content.** `pins.image_sha256` holds the SHA-256 of the file. An image whose hash already backs a pin of the same blog project (not `deleted`) is skipped and the existing pin is reported. The same batch can be sent again after a partial failure. Of two equal images in one call the earlier entry wins.
- **Single tools store the hash but never refuse.** They stay the way to create a second pin with the same image on purpose. That is why the index is not unique.

## Exception to ADR-0006

Bulk tools default to dry-run. This one does not: the download links are short-lived and only the host can set them, so a preview would hand over every file twice. The call creates unscheduled pins only and is safe to repeat.

## Limits

- 10 images per call, because the host may time out. Can go up later.
- 3 images at a time. A burst of 10 parallel uploads drained the DB pool on 2026-11-16 (WEI-69).

- 20 seconds per image download. A hanging download becomes an error for that image instead of blocking the call.

## Considered options

- **`pins[].image_file` (rejected).** Nested file params are not documented.
- **Pairing by `file_name` (rejected).** ChatGPT may omit it.
- **All or nothing (rejected).** One expired link would discard nine good images.

## Consequences

- Pins from the UI and pins older than migration 00046 have no hash and are not recognised.
- The duplicate check is a read before the insert. Two calls with the same batch running at the same moment can still create doubles.
- Migration 00046 must be applied for any MCP pin creation to work, since every MCP insert writes the column.
