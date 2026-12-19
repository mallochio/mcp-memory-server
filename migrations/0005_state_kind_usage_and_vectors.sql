-- Adds the 'state' kind, a narrower index trigger, an index for list, usage counts, and note embeddings.

-- SQLite cannot change a CHECK constraint, so allowing kind 'state' means rebuilding the table.
-- Every row keeps its id, so supersedes links and the full-text index (keyed by rowid) stay valid.
-- D1 always enforces foreign keys; deferring them lets the old table be dropped mid-migration.
PRAGMA defer_foreign_keys = true;

CREATE TABLE notes_new (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  topic        TEXT NOT NULL,
  text         TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by   TEXT,
  deleted_at   TEXT,
  created_with TEXT,
  project      TEXT NOT NULL DEFAULT '',
  tags         TEXT NOT NULL DEFAULT '[]',
  scope        TEXT NOT NULL DEFAULT 'shared' CHECK (scope IN ('shared', 'personal')),
  owner_id     INTEGER CHECK ((owner_id IS NULL) = (scope = 'shared')),
  -- 'state' is how things stand now ("as of" notes): true when saved, expected to change.
  kind         TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'decision', 'preference', 'state', 'log')),
  decided_on   TEXT CHECK (decided_on IS NULL OR decided_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  source       TEXT NOT NULL DEFAULT '',
  supersedes   INTEGER REFERENCES notes_new (id)
);

INSERT INTO notes_new (id, topic, text, created_at, created_by, deleted_at, created_with, project, tags,
                       scope, owner_id, kind, decided_on, source, supersedes)
SELECT id, topic, text, created_at, created_by, deleted_at, created_with, project, tags,
       scope, owner_id, kind, decided_on, source, supersedes
FROM notes;

-- Dropping the table drops its triggers and indexes without firing the triggers.
DROP TABLE notes;
ALTER TABLE notes_new RENAME TO notes;

CREATE UNIQUE INDEX notes_one_active_replacement ON notes (supersedes)
  WHERE supersedes IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX notes_active_by_scope ON notes (scope, owner_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

-- list reads active notes newest first across scopes. Without this it read and sorted every note
-- to return one page.
CREATE INDEX notes_active_newest ON notes (created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts (rowid, topic, text, project, tags)
  VALUES (new.id, new.topic, new.text, new.project, new.tags);
END;

CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts (notes_fts, rowid, topic, text, project, tags)
  VALUES ('delete', old.id, old.topic, old.text, old.project, old.tags);
END;

-- Only changes to indexed columns re-index a note. forget, restore, and supersede touch other
-- columns, and before this they rewrote the note's index entry every time.
CREATE TRIGGER notes_au AFTER UPDATE OF topic, text, project, tags ON notes BEGIN
  INSERT INTO notes_fts (notes_fts, rowid, topic, text, project, tags)
  VALUES ('delete', old.id, old.topic, old.text, old.project, old.tags);
  INSERT INTO notes_fts (rowid, topic, text, project, tags)
  VALUES (new.id, new.topic, new.text, new.project, new.tags);
END;

INSERT INTO notes_fts (notes_fts) VALUES ('rebuild');

-- How often recall returned a note or get read it, and when it last happened. cleanup_report lists
-- notes nobody has used for a long time; nothing is ever forgotten automatically.
-- No foreign key on purpose, here and below: notes are never hard-deleted, and a reference would
-- block the next rebuild of notes.
CREATE TABLE note_usage (
  note_id      INTEGER PRIMARY KEY,
  uses         INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT NOT NULL
);

-- One embedding per note for the semantic half of recall: base64 of the vector's components scaled
-- to signed bytes. model names the Workers AI model, so changing models re-embeds notes over time.
CREATE TABLE note_vectors (
  note_id INTEGER PRIMARY KEY,
  model   TEXT NOT NULL,
  vector  TEXT NOT NULL
);
