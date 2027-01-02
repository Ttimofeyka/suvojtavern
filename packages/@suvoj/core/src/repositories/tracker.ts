/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Database } from "bun:sqlite";
import { stmt } from "../db/sql";
import {
  parseTrackerSnapshot,
  type TrackerSnapshot,
  type TrackerSnapshotInput,
  type TrackerSnapshotRow,
  trackerSnapshotInputSchema,
} from "../schema/tracker";
import { jsonOrNull, newId, nowIso } from "../util";

/**
 * Tracker snapshot persistence (the Suvoj Tracker surface). Snapshots form a
 * per-chat monotonic chain: `create` computes `seq` as the chat's current
 * max + 1 inside the INSERT itself (a single atomic statement, so
 * concurrent writers serialize through SQLite's write lock — no read-then-
 * write race).
 *
 * A snapshot attaches to ONE message row via `message_id` (nullable for
 * legacy/manual runs). A chat position can hold several sibling swipes, so
 * "the tracker of a message" is per swipe ROW, not per position: the
 * SELECTED swipe is the `messages.active = 1` row, and the swipe-aware reads
 * ({@link listForActiveMessages}, {@link listForMessagesBefore}) resolve the
 * newest snapshot attached to that row. `prune` retains the newest snapshot
 * per swipe row for the chat's whole history — no position window — so
 * undoing any run of messages can still fall back to a surviving tracker.
 */
export class TrackerRepository {
  constructor(private readonly db: Database) {}

  create(chatId: string, input: TrackerSnapshotInput): TrackerSnapshot {
    const data = trackerSnapshotInputSchema.parse(input);
    const id = newId();
    stmt(
      this.db,
      `INSERT INTO tracker_snapshots (id, chat_id, message_id, seq, data, schema_key, created_at)
       VALUES (?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM tracker_snapshots WHERE chat_id = ?), ?, ?, ?)`,
    ).run(id, chatId, data.message_id, chatId, jsonOrNull(data.data), data.schema_key, nowIso());
    const created = this.get(id);
    if (!created) {
      throw new Error(`tracker snapshot ${id} missing after insert`);
    }
    return created;
  }

  get(id: string): TrackerSnapshot | null {
    const row = stmt<TrackerSnapshotRow>(
      this.db,
      "SELECT * FROM tracker_snapshots WHERE id = ?",
    ).get(id);
    return row ? parseTrackerSnapshot(row) : null;
  }

  /** Snapshots of a chat, oldest → newest. */
  listByChat(chatId: string): TrackerSnapshot[] {
    return stmt<TrackerSnapshotRow>(
      this.db,
      "SELECT * FROM tracker_snapshots WHERE chat_id = ? ORDER BY seq, rowid",
    )
      .all(chatId)
      .map(parseTrackerSnapshot);
  }

  /**
   * Swipe-aware injection read: the newest snapshot attached to the SELECTED
   * (active) swipe of each of the chat's newest `limit` POSITIONS, oldest →
   * newest. A position with several swipes contributes only its active row's
   * newest snapshot; positions whose active row has no snapshot are skipped.
   *
   * `limit` pages from the newest position down, so it bounds how many
   * positions (not raw snapshots) are injected. `limit` ≤ 0 → [].
   */
  listForActiveMessages(chatId: string, limit: number): TrackerSnapshot[] {
    if (limit <= 0) {
      return [];
    }
    return (
      stmt<TrackerSnapshotRow>(
        this.db,
        `SELECT t.* FROM tracker_snapshots t
       JOIN messages m ON m.id = t.message_id AND m.chat_id = t.chat_id
       WHERE t.chat_id = ? AND m.active = 1
         AND t.id = (SELECT t2.id FROM tracker_snapshots t2
                     WHERE t2.message_id = t.message_id AND t2.chat_id = t.chat_id
                     ORDER BY t2.seq DESC, t2.rowid DESC LIMIT 1)
       ORDER BY m.seq DESC, t.rowid DESC
       LIMIT ?`,
      )
        .all(chatId, limit)
        // The query pages newest-position-first so LIMIT keeps the newest
        // positions; reverse back into prompt (oldest → newest) order.
        .reverse()
        .map(parseTrackerSnapshot)
    );
  }

  /**
   * Snapshots joined with the chat position of their message, oldest first:
   * used by Chronicle story-time resolution to find the nearest tracker
   * snapshot at or before a message seq. Only snapshots attached to the
   * selected (active) swipe are returned, and orphaned snapshots are skipped.
   */
  listWithMessageSeq(chatId: string): Array<{ snapshot: TrackerSnapshot; seq: number }> {
    return stmt<TrackerSnapshotRow & { message_seq: number }>(
      this.db,
      `SELECT t.*, m.seq AS message_seq FROM tracker_snapshots t
       JOIN messages m ON m.id = t.message_id AND m.chat_id = t.chat_id
       WHERE t.chat_id = ? AND m.active = 1
       ORDER BY m.seq, t.seq, t.rowid`,
    )
      .all(chatId)
      .map((row) => ({
        snapshot: parseTrackerSnapshot(row),
        seq: row.message_seq,
      }));
  }

  /**
   * Swipe-aware generation read: the same active-swipe selection as
   * {@link listForActiveMessages}, restricted to positions strictly BEFORE
   * `seq` — the "previous trackers" handed to the tracker model. Restricting
   * by POSITION excludes the target message's whole sibling group, since
   * every swipe of it shares the same `seq`. `limit` ≤ 0 → [].
   */
  listForMessagesBefore(chatId: string, seq: number, limit: number): TrackerSnapshot[] {
    if (limit <= 0) {
      return [];
    }
    return stmt<TrackerSnapshotRow>(
      this.db,
      `SELECT t.* FROM tracker_snapshots t
       JOIN messages m ON m.id = t.message_id AND m.chat_id = t.chat_id
       WHERE t.chat_id = ? AND m.active = 1 AND m.seq < ?
         AND t.id = (SELECT t2.id FROM tracker_snapshots t2
                     WHERE t2.message_id = t.message_id AND t2.chat_id = t.chat_id
                     ORDER BY t2.seq DESC, t2.rowid DESC LIMIT 1)
       ORDER BY m.seq DESC, t.rowid DESC
       LIMIT ?`,
    )
      .all(chatId, seq, limit)
      .reverse()
      .map(parseTrackerSnapshot);
  }

  /**
   * The distinct `message_id`s of a chat's snapshots (null ids excluded) —
   * the membership test behind each variant's `has_tracker` flag. Returns a
   * Set so the messages list flags N variants from ONE query; a per-variant
   * existence probe would read the table once per row.
   */
  listTrackedMessageIds(chatId: string, windowIds?: string[]): Set<string> {
    // For a one-position reply refresh don't materialize every snapshot id in
    // a long chat. Drive the indexed existence checks from the requested ids.
    if (windowIds) {
      const hits = stmt<{ message_id: string }>(
        this.db,
        `SELECT value AS message_id FROM json_each(?) ids WHERE EXISTS (
           SELECT 1 FROM tracker_snapshots t WHERE t.message_id = ids.value AND t.chat_id = ?
         )`,
      ).all(JSON.stringify(windowIds), chatId);
      return new Set(hits.map((row) => row.message_id));
    }
    const rows = stmt<{ message_id: string }>(
      this.db,
      `SELECT DISTINCT message_id FROM tracker_snapshots
       WHERE chat_id = ? AND message_id IS NOT NULL`,
    ).all(chatId);
    return new Set(rows.map((row) => row.message_id));
  }

  /** Reconciliation cadence counts selected positions, not writes or the
   * configurable prompt window. Avoid loading the entire snapshot history. */
  countTrackedBefore(chatId: string, seq: number): number {
    return (
      stmt<{ total: number }>(
        this.db,
        `SELECT count(DISTINCT m.seq) AS total
      FROM messages m JOIN tracker_snapshots t ON m.id = t.message_id AND m.chat_id = t.chat_id
      WHERE m.chat_id = ? AND m.active = 1 AND m.seq < ?`,
      ).get(chatId, seq)?.total ?? 0
    );
  }

  /** The newest selected-swipe snapshot of a schema strictly before a position. */
  getPreviousForMessage(chatId: string, seq: number, schemaKey: string): TrackerSnapshot | null {
    const row = stmt<TrackerSnapshotRow>(
      this.db,
      `SELECT t.* FROM tracker_snapshots t JOIN messages m
         ON m.id = t.message_id AND m.chat_id = t.chat_id
       WHERE t.chat_id = ? AND m.active = 1 AND m.seq < ? AND t.schema_key = ?
         AND t.id = (SELECT t2.id FROM tracker_snapshots t2
           WHERE t2.message_id = t.message_id AND t2.chat_id = t.chat_id
           ORDER BY t2.seq DESC, t2.rowid DESC LIMIT 1)
       ORDER BY m.seq DESC, t.seq DESC LIMIT 1`,
    ).get(chatId, seq, schemaKey);
    return row ? parseTrackerSnapshot(row) : null;
  }

  /** The newest snapshot attached to one message row, or null when it has none. */
  getForMessage(messageId: string): TrackerSnapshot | null {
    const row = stmt<TrackerSnapshotRow>(
      this.db,
      `SELECT * FROM tracker_snapshots WHERE message_id = ?
       ORDER BY seq DESC, rowid DESC LIMIT 1`,
    ).get(messageId);
    return row ? parseTrackerSnapshot(row) : null;
  }

  /** Deletes every snapshot attached to one message row; returns the count. */
  deleteForMessage(messageId: string): number {
    return stmt(this.db, "DELETE FROM tracker_snapshots WHERE message_id = ?").run(messageId)
      .changes;
  }

  /**
   * Deletes every snapshot attached to ANY of `messageIds` — the batch form
   * of {@link deleteForMessage}, used by the deletion cascade so a bulk
   * delete costs one statement rather than one per removed row. An empty
   * list is a no-op: SQLite has no empty `IN ()` list.
   */
  deleteForMessages(messageIds: readonly string[]): number {
    if (messageIds.length === 0) {
      return 0;
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    return stmt(this.db, `DELETE FROM tracker_snapshots WHERE message_id IN (${placeholders})`).run(
      ...messageIds,
    ).changes;
  }

  deleteByChat(chatId: string): number {
    return stmt(this.db, "DELETE FROM tracker_snapshots WHERE chat_id = ?").run(chatId).changes;
  }

  /**
   * Swipe-aware retention. Keeps the newest snapshot attached to EACH swipe
   * row of the chat, deleting everything else:
   *
   * - rows with no `message_id` (legacy/manual runs) go;
   * - rows whose message no longer exists go (the deletion cascade normally
   *   removes those a microtask after the message delete; this is the
   *   safety net for any writer that bypassed it);
   * - within one `message_id`, only the newest snapshot survives: a swipe's
   *   current tracker, not its regeneration history.
   *
   * Retention is deliberately NOT position-bounded. Undo (`delete-from`) can
   * reach back arbitrarily far, and the panel/prompt recover by falling back
   * to the newest surviving snapshot; a position window would have pruned
   * exactly the snapshot a deep undo needs, leaving the empty state. One JSON
   * row per swipe is cheap next to losing state on undo.
   *
   * @returns the number of snapshots deleted.
   */
  prune(chatId: string): number {
    return stmt(
      this.db,
      `DELETE FROM tracker_snapshots
       WHERE chat_id = ?
         AND (
           message_id IS NULL
           OR message_id NOT IN (SELECT id FROM messages WHERE chat_id = ?)
           OR id NOT IN (
             SELECT t2.id FROM tracker_snapshots t2
             WHERE t2.chat_id = ?
               AND t2.id = (
                 SELECT t3.id FROM tracker_snapshots t3
                 WHERE t3.message_id = t2.message_id AND t3.chat_id = t2.chat_id
                 ORDER BY t3.seq DESC, t3.rowid DESC LIMIT 1
               )
           )
         )`,
    ).run(chatId, chatId, chatId).changes;
  }
}
