-- Reports of the weekly dry-run sweep (src/sweep.ts): what it would supersede or flag, and what it
-- found. A report only describes notes; the sweep changes none of them. The newest few are kept.
CREATE TABLE sweep_reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  summary    TEXT NOT NULL,
  report     TEXT NOT NULL,
  details    TEXT NOT NULL
);
