-- Undo the second progress-note cleanup of 31 Dec 2026 (https://ampcode.com/threads/T-01a2cc7d-4a45-7112-88d3-53f340643964), approved by Sid.
-- It hid these 70 progress notes by setting deleted_at to 2026-12-31T16:00:00.083Z, a value no other write uses.
-- This brings back exactly those notes, and only while they still carry that value, so a later forget is left alone.
-- Run: npx wrangler d1 execute mcp-memory --remote --file undo-progress-cleanup-2.sql
UPDATE notes SET deleted_at = NULL
WHERE id IN (38, 46, 47, 51, 52, 55, 56, 85, 86, 110, 248, 259, 324, 382, 441, 444, 451, 456, 462, 466, 483, 554, 556, 558, 560, 578, 580, 612, 633, 652, 678, 683, 698, 705, 725, 743, 744, 749, 752, 787, 791, 797, 841, 842, 848, 854, 855, 857, 862, 863, 864, 928, 934, 939, 954, 966, 967, 970, 977, 979, 993, 994, 1001, 1002, 1014, 1022, 1053, 1060, 1062, 1063) AND deleted_at = '2026-12-31T16:00:00.083Z'
RETURNING id;
