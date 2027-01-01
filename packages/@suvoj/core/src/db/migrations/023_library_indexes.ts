/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Migration } from "../migrate";

export const migration023LibraryIndexes: Migration = {
  id: 23,
  name: "library_indexes",
  up(db) {
    // Keep the card's ordered, possibly repeated tags lossless. Only the search
    // index deduplicates them. Malformed legacy JSON must not block upgrades.
    const tags = (source: string) => `json_each(CASE WHEN json_valid(${source}.tags)
      THEN ${source}.tags ELSE '[]' END)`;
    db.exec(`
      CREATE INDEX idx_chats_updated_id ON chats(updated_at, id);
      CREATE INDEX idx_chats_character_updated_id ON chats(character_id, updated_at, id);
      CREATE INDEX idx_characters_created ON characters(created_at);
      CREATE INDEX idx_messages_active_chat_seq ON messages(chat_id, seq) WHERE active = 1;

      CREATE TABLE character_tags (
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY (character_id, tag)
      ) WITHOUT ROWID;
      INSERT OR IGNORE INTO character_tags
        SELECT c.id, t.value FROM characters c, ${tags("c")} t WHERE t.type = 'text';
      CREATE INDEX idx_character_tags_tag ON character_tags(tag, character_id);

      -- Invalidate across repositories and connections, but not on chat activity.
      CREATE TABLE character_list_revision (revision INTEGER NOT NULL);
      INSERT INTO character_list_revision VALUES (0);
      CREATE TRIGGER characters_list_insert AFTER INSERT ON characters BEGIN
        INSERT INTO character_tags
          SELECT DISTINCT NEW.id, value FROM ${tags("NEW")} WHERE type = 'text';
        UPDATE character_list_revision SET revision = revision + 1;
      END;
      CREATE TRIGGER characters_tags_update AFTER UPDATE OF tags ON characters
      WHEN NEW.tags <> OLD.tags BEGIN
        DELETE FROM character_tags WHERE character_id = NEW.id;
        INSERT INTO character_tags
          SELECT DISTINCT NEW.id, value FROM ${tags("NEW")} WHERE type = 'text';
      END;
      CREATE TRIGGER characters_list_update AFTER UPDATE OF name, tags ON characters
      WHEN NEW.name <> OLD.name OR NEW.tags <> OLD.tags BEGIN
        UPDATE character_list_revision SET revision = revision + 1;
      END;
      CREATE TRIGGER characters_list_delete AFTER DELETE ON characters BEGIN
        UPDATE character_list_revision SET revision = revision + 1;
      END;
    `);
  },
};
