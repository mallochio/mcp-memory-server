-- Owner-only personal notes, dated decisions, and explicit replacements.
-- Existing rows stay shared: personal ownership comes only from the signed-in GitHub ID on new saves.

-- 'shared' notes are visible to every allowlisted user. 'personal' notes belong to owner_id, the numeric
-- GitHub ID that saved them, and only an app granted personal access at sign-in can see or change them.
ALTER TABLE notes ADD COLUMN scope TEXT NOT NULL DEFAULT 'shared' CHECK (scope IN ('shared', 'personal'));
ALTER TABLE notes ADD COLUMN owner_id INTEGER CHECK ((owner_id IS NULL) = (scope = 'shared'));

-- What kind of note it is. Logs rank below other notes with the same match.
ALTER TABLE notes ADD COLUMN kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'decision', 'preference', 'log'));

-- When the decision or fact became true (YYYY-MM-DD), kept apart from created_at, when it was saved.
ALTER TABLE notes ADD COLUMN decided_on TEXT
  CHECK (decided_on IS NULL OR decided_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]');

-- Where the note came from: a thread, commit, URL or document. Not indexed for search.
ALTER TABLE notes ADD COLUMN source TEXT NOT NULL DEFAULT '';

-- The note this one replaces. The replaced note stays readable but counts as superseded while this
-- note is active. The server only links notes in the same scope and owner.
ALTER TABLE notes ADD COLUMN supersedes INTEGER REFERENCES notes (id);

-- At most one active replacement per note, so a decision never forks into two current versions.
-- Forgetting the replacement makes the original current again; restoring the original does not.
CREATE UNIQUE INDEX notes_one_active_replacement ON notes (supersedes)
  WHERE supersedes IS NOT NULL AND deleted_at IS NULL;

-- list and cleanup read active notes per scope and owner, newest first.
CREATE INDEX notes_active_by_scope ON notes (scope, owner_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;
