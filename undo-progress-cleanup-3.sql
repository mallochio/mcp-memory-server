-- Undo the third progress-note cleanup of 31 Dec 2026 (https://ampcode.com/threads/T-01a2cc7d-4a45-7112-88d3-53f340643964), approved by Sid.
-- It hid 69 notes, 13 progress chains back to their first note, by setting deleted_at to 2026-12-31T17:00:00.069Z, a value no other write uses.
-- This brings back exactly those notes, and only while they still carry that value, so a later forget is left alone.
-- Run: npx wrangler d1 execute mcp-memory --remote --file undo-progress-cleanup-3.sql
UPDATE notes SET deleted_at = NULL
WHERE id IN (436, 437, 442, 450, 457, 629, 630, 632, 635, 641, 662, 665, 666, 676, 681, 708, 758, 768, 781, 785, 786, 794, 799, 801, 806, 807, 813, 819, 820, 823, 828, 829, 833, 834, 835, 843, 880, 956, 984, 988, 989, 992, 996, 998, 999, 1000, 1003, 1007, 1008, 1010, 1012, 1013, 1015, 1017, 1018, 1020, 1023, 1025, 1026, 1027, 1028, 1029, 1030, 1031, 1032, 1033, 1034, 1041, 1068) AND deleted_at = '2026-12-31T17:00:00.069Z'
RETURNING id;
