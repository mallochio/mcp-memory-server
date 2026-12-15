-- Project and tag fields, indexed by the same FTS5 table.
ALTER TABLE notes ADD COLUMN project TEXT NOT NULL DEFAULT '';
ALTER TABLE notes ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';

-- Rebuild the external-content index with the two new searchable columns.
DROP TRIGGER notes_ai;
DROP TRIGGER notes_ad;
DROP TRIGGER notes_au;
DROP TABLE notes_fts;

CREATE VIRTUAL TABLE notes_fts USING fts5(
  topic,
  text,
  project,
  tags,
  content = 'notes',
  content_rowid = 'id',
  tokenize = 'porter unicode61 remove_diacritics 2'
);

INSERT INTO notes_fts(notes_fts) VALUES ('rebuild');

CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts (rowid, topic, text, project, tags)
  VALUES (new.id, new.topic, new.text, new.project, new.tags);
END;

CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts (notes_fts, rowid, topic, text, project, tags)
  VALUES ('delete', old.id, old.topic, old.text, old.project, old.tags);
END;

CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
  INSERT INTO notes_fts (notes_fts, rowid, topic, text, project, tags)
  VALUES ('delete', old.id, old.topic, old.text, old.project, old.tags);
  INSERT INTO notes_fts (rowid, topic, text, project, tags)
  VALUES (new.id, new.topic, new.text, new.project, new.tags);
END;
