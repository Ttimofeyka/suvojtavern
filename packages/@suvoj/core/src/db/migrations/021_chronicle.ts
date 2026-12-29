/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Migration } from "../migrate";

/**
 * 021 — Chronicle memory tables, FTS5 indexes, and sync triggers.
 *
 * All Chronicle rows are chat-scoped and cascade with the chat. Events carry
 * an optional `window_id` pointing at the prose recap row of the extraction
 * window that produced them (deleting a recap window cascades its events).
 * FTS5 virtual tables mirror the searchable columns; triggers keep them in
 * sync transactionally inside every INSERT/UPDATE/DELETE, so the repository
 * never has to remember a second write path. Embeddings are raw Float32Array
 * BLOBs stored on the row (model + dimension alongside for staleness checks).
 */
export const migration021Chronicle: Migration = {
  id: 21,
  name: "chronicle",
  up: (db) => {
    db.exec(`
      CREATE TABLE chronicle_state (
        chat_id TEXT PRIMARY KEY NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        last_processed_seq INTEGER,
        soft_clock TEXT,
        rebuild_status TEXT NOT NULL DEFAULT 'idle',
        rebuild_progress TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE chronicle_recaps (
        id TEXT PRIMARY KEY NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        seq_from INTEGER NOT NULL,
        seq_to INTEGER NOT NULL,
        recap TEXT NOT NULL,
        time_from TEXT,
        time_to TEXT,
        time_label TEXT,
        time_gap TEXT,
        tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_chronicle_recaps_chat ON chronicle_recaps (chat_id, seq_from, seq_to);

      CREATE TABLE chronicle_events (
        id TEXT PRIMARY KEY NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        window_id TEXT REFERENCES chronicle_recaps(id) ON DELETE CASCADE,
        seq_from INTEGER NOT NULL,
        seq_to INTEGER NOT NULL,
        event_type TEXT NOT NULL DEFAULT 'event',
        summary TEXT NOT NULL,
        time_from TEXT,
        time_to TEXT,
        time_label TEXT,
        time_gap TEXT,
        characters TEXT NOT NULL DEFAULT '[]',
        locations TEXT NOT NULL DEFAULT '[]',
        items TEXT NOT NULL DEFAULT '[]',
        concepts TEXT NOT NULL DEFAULT '[]',
        cause TEXT,
        result TEXT,
        importance INTEGER NOT NULL DEFAULT 5,
        should_persist INTEGER NOT NULL DEFAULT 0,
        open_threads TEXT NOT NULL DEFAULT '[]',
        keywords TEXT NOT NULL DEFAULT '[]',
        quotes TEXT NOT NULL DEFAULT '[]',
        embedding BLOB,
        embedding_model TEXT,
        embedding_dim INTEGER,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_chronicle_events_chat ON chronicle_events (chat_id, seq_from, seq_to);
      CREATE INDEX idx_chronicle_events_window ON chronicle_events (window_id);
      CREATE INDEX idx_chronicle_events_hash ON chronicle_events (chat_id, content_hash);

      CREATE TABLE chronicle_dossiers (
        id TEXT PRIMARY KEY NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        aliases TEXT NOT NULL DEFAULT '[]',
        facts TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '',
        first_seen_seq INTEGER,
        last_seen_seq INTEGER,
        first_seen_time TEXT,
        last_seen_time TEXT,
        embedding BLOB,
        embedding_model TEXT,
        embedding_dim INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (chat_id, kind, name)
      );
      CREATE INDEX idx_chronicle_dossiers_chat ON chronicle_dossiers (chat_id, kind, name);

      CREATE TABLE chronicle_failures (
        id TEXT PRIMARY KEY NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        seq_from INTEGER,
        seq_to INTEGER,
        raw_output TEXT,
        error TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_chronicle_failures_chat ON chronicle_failures (chat_id, created_at);

      CREATE VIRTUAL TABLE chronicle_events_fts USING fts5(
        chat_id UNINDEXED,
        summary,
        characters,
        locations,
        items,
        keywords,
        open_threads,
        cause,
        result,
        tokenize='unicode61'
      );

      CREATE VIRTUAL TABLE chronicle_dossiers_fts USING fts5(
        chat_id UNINDEXED,
        name,
        aliases,
        summary,
        facts,
        tokenize='unicode61'
      );

      CREATE TRIGGER chronicle_events_fts_ai AFTER INSERT ON chronicle_events BEGIN
        INSERT INTO chronicle_events_fts(
          rowid, chat_id, summary, characters, locations, items, keywords,
          open_threads, cause, result
        ) VALUES (
          new.rowid, new.chat_id, new.summary, new.characters, new.locations,
          new.items, new.keywords, new.open_threads, coalesce(new.cause, ''),
          coalesce(new.result, '')
        );
      END;

      CREATE TRIGGER chronicle_events_fts_ad AFTER DELETE ON chronicle_events BEGIN
        DELETE FROM chronicle_events_fts WHERE rowid = old.rowid;
      END;

      CREATE TRIGGER chronicle_events_fts_au AFTER UPDATE ON chronicle_events BEGIN
        DELETE FROM chronicle_events_fts WHERE rowid = old.rowid;
        INSERT INTO chronicle_events_fts(
          rowid, chat_id, summary, characters, locations, items, keywords,
          open_threads, cause, result
        ) VALUES (
          new.rowid, new.chat_id, new.summary, new.characters, new.locations,
          new.items, new.keywords, new.open_threads, coalesce(new.cause, ''),
          coalesce(new.result, '')
        );
      END;

      CREATE TRIGGER chronicle_dossiers_fts_ai AFTER INSERT ON chronicle_dossiers BEGIN
        INSERT INTO chronicle_dossiers_fts(
          rowid, chat_id, name, aliases, summary, facts
        ) VALUES (
          new.rowid, new.chat_id, new.name, new.aliases, new.summary, new.facts
        );
      END;

      CREATE TRIGGER chronicle_dossiers_fts_ad AFTER DELETE ON chronicle_dossiers BEGIN
        DELETE FROM chronicle_dossiers_fts WHERE rowid = old.rowid;
      END;

      CREATE TRIGGER chronicle_dossiers_fts_au AFTER UPDATE ON chronicle_dossiers BEGIN
        DELETE FROM chronicle_dossiers_fts WHERE rowid = old.rowid;
        INSERT INTO chronicle_dossiers_fts(
          rowid, chat_id, name, aliases, summary, facts
        ) VALUES (
          new.rowid, new.chat_id, new.name, new.aliases, new.summary, new.facts
        );
      END;
    `);
  },
};
