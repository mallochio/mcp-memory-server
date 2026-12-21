-- Bind ?1 = report id, ?2 = older note id, ?3 = newer note id.
-- Only unlink the exact recorded pair while both endpoints are still active and the tip is current.
UPDATE notes AS n SET supersedes = NULL
WHERE n.id = ?3 AND n.supersedes = ?2 AND n.deleted_at IS NULL AND n.scope = 'shared'
  AND NOT EXISTS (SELECT 1 FROM notes WHERE supersedes = n.id AND deleted_at IS NULL)
  AND EXISTS (SELECT 1 FROM notes WHERE id = ?2 AND deleted_at IS NULL AND scope = 'shared' AND project = n.project)
  AND EXISTS (SELECT 1 FROM sweep_reports r, json_each(r.details, '$.applied') a
              WHERE r.id = ?1 AND a.value ->> 'reason' IN ('duplicate', 'replaced')
                AND a.value ->> 'older' = ?2 AND a.value ->> 'newer' = ?3)
RETURNING id;
