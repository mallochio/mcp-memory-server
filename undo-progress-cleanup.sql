-- Undo the progress-note cleanup of 31 Dec 2026 (https://ampcode.com/threads/T-01a2cc7d-4a45-7112-88d3-53f340643964).
-- It hid these 24 routine progress notes by setting deleted_at to 2026-12-31T15:00:00.024Z, a value no other write uses.
-- This brings back exactly those notes, and only while they still carry that value, so a later forget is left alone.
-- Run: npx wrangler d1 execute mcp-memory --remote --file undo-progress-cleanup.sql
UPDATE notes SET deleted_at = NULL
WHERE id IN (339, 340, 447, 474, 484, 496, 515, 552, 631, 634, 703, 709, 780, 783, 805, 825, 849, 850, 852, 853, 873, 919, 926, 974) AND deleted_at = '2026-12-31T15:00:00.024Z'
RETURNING id;
