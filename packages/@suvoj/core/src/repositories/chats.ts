/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Database, SQLQueryBindings } from "bun:sqlite";
import { assignSql, stmt } from "../db/sql";
import { type Chat, type ChatInput, chatInputSchema, type ForkChatOptions } from "../schema/chats";
import { type DossierFact, dossierFactSchema } from "../schema/chronicle";
import { newId, nowIso, parseJson, parseJsonOr } from "../util";

interface ChatRow {
  id: string;
  character_id: string;
  persona_id: string | null;
  title: string | null;
  created_at: string;
  updated_at: string;
  branch_root_id: string | null;
  active_branch: string | null;
  tracker_enabled: number;
}

interface ChatListOptions {
  characterId?: string;
  search?: string;
  limit?: number;
  offset?: number;
  cursor?: Pick<Chat, "updated_at" | "id">;
}

interface ChatSummaryRow extends ChatRow {
  character_name: string | null;
  character_avatar_path: string | null;
  message_count: number;
  preview_bytes: Uint8Array | null;
}

const PREVIEW_MAX = 200;
const previewDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

// Page before joining or probing messages. The two active-only probes can count
// index entries and seek straight to the chosen swipe at the highest seq.
// SQLite text substr stops at NUL and counts code points, not JS UTF-16 units.
// Read at most three UTF-8 bytes per unit plus one unit of lookahead, then
// apply the original slice in JS. A partial trailing code point is past the cap.
const SUMMARY_SQL = `SELECT page.*, ch.name AS character_name, ch.avatar_path AS character_avatar_path,
    (SELECT count(*) FROM messages WHERE chat_id = page.id AND active = 1) AS message_count,
    (SELECT substr(CAST(content AS BLOB), 1, ${3 * (PREVIEW_MAX + 1)}) FROM messages
     WHERE chat_id = page.id AND active = 1 ORDER BY seq DESC LIMIT 1) AS preview_bytes
  FROM page LEFT JOIN characters ch ON ch.id = page.character_id`;

function toChatSummary(row: ChatSummaryRow) {
  const text = row.preview_bytes === null ? null : previewDecoder.decode(row.preview_bytes);
  return {
    ...toChat(row),
    character_name: row.character_name ?? "Unknown character",
    character_avatar_path: row.character_avatar_path,
    message_count: row.message_count,
    last_preview:
      text !== null && text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}...` : text,
  };
}

/** Message columns needed when copying history during a fork. */
interface MessageCopyRow {
  id: string;
  seq: number;
  role: string;
  name: string | null;
  content: string;
  metadata: string | null;
  created_at: string;
}

/** Tracker columns copied for a forked chat (one newest snapshot per message). */
interface TrackerCopyRow {
  message_id: string;
  seq: number;
  data: string;
  schema_key: string;
  created_at: string;
}

/** Summary (layered memory) columns needed when copying memories during a fork. */
interface SummaryCopyRow {
  level: number;
  seq_from: number;
  seq_to: number;
  summary: string;
  tokens: number | null;
  created_at: string;
}

interface ChronicleStateCopyRow {
  last_processed_seq: number | null;
  soft_clock: string | null;
}

interface ChronicleRecapCopyRow {
  id: string;
  seq_from: number;
  seq_to: number;
  recap: string;
  time_from: string | null;
  time_to: string | null;
  time_label: string | null;
  time_gap: string | null;
  tokens: number;
  created_at: string;
  updated_at: string;
}

interface ChronicleEventCopyRow {
  id: string;
  window_id: string | null;
  seq_from: number;
  seq_to: number;
  event_type: string;
  summary: string;
  time_from: string | null;
  time_to: string | null;
  time_label: string | null;
  time_gap: string | null;
  characters: string;
  locations: string;
  items: string;
  concepts: string;
  cause: string | null;
  result: string | null;
  importance: number;
  should_persist: number;
  open_threads: string;
  keywords: string;
  quotes: string;
  embedding: Uint8Array | null;
  embedding_model: string | null;
  embedding_dim: number | null;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

interface ChronicleDossierCopyRow {
  id: string;
  kind: string;
  name: string;
  aliases: string;
  facts: string;
  summary: string;
  first_seen_seq: number | null;
  last_seen_seq: number | null;
  first_seen_time: string | null;
  last_seen_time: string | null;
  embedding: Uint8Array | null;
  embedding_model: string | null;
  embedding_dim: number | null;
  status: string;
  created_at: string;
  updated_at: string;
}

/** Copies chat-scoped variables (macro state + lorebook timed state). */
function copyChatVariables(db: Database, parentId: string, childId: string): void {
  const rows = stmt<{ key: string; value: string }>(
    db,
    "SELECT key, value FROM variables WHERE scope = 'chat' AND scope_id = ?",
  ).all(parentId);
  const insert = stmt(
    db,
    "INSERT INTO variables (scope, scope_id, key, value) VALUES ('chat', ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(childId, row.key, row.value);
  }
}

/** Keeps a soft clock only when it does not describe post-fork turns. */
function softClockAtFork(raw: string | null, forkSeq: number): string | null {
  if (raw === null) {
    return null;
  }
  const parsed = parseJson<Record<string, unknown>>(raw);
  if (parsed !== null && typeof parsed === "object") {
    const lastSeq = parsed.last_seq;
    if (typeof lastSeq === "number" && lastSeq > forkSeq) {
      return null;
    }
  }
  return raw;
}

/**
 * Copies Chronicle memory through the fork point. Only recaps/events fully
 * contained in the prefix are copied (crossing windows may describe future
 * turns); dossier facts whose evidence lies past the fork are dropped and
 * their event ids are remapped to the freshly inserted events.
 */
function copyForkChronicle(
  db: Database,
  parentId: string,
  childId: string,
  forkSeq: number,
  ts: string,
): void {
  const recaps = stmt<ChronicleRecapCopyRow>(
    db,
    `SELECT id, seq_from, seq_to, recap, time_from, time_to, time_label, time_gap,
            tokens, created_at, updated_at
     FROM chronicle_recaps
     WHERE chat_id = ? AND seq_to <= ?
     ORDER BY seq_from, rowid`,
  ).all(parentId, forkSeq);
  const recapIdMap = new Map<string, string>();
  const insertRecap = stmt(
    db,
    `INSERT INTO chronicle_recaps (id, chat_id, seq_from, seq_to, recap, time_from, time_to,
                                    time_label, time_gap, tokens, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let maxCopiedRecapSeq: number | null = null;
  for (const row of recaps) {
    const copyId = newId();
    recapIdMap.set(row.id, copyId);
    maxCopiedRecapSeq =
      maxCopiedRecapSeq === null ? row.seq_to : Math.max(maxCopiedRecapSeq, row.seq_to);
    insertRecap.run(
      copyId,
      childId,
      row.seq_from,
      row.seq_to,
      row.recap,
      row.time_from,
      row.time_to,
      row.time_label,
      row.time_gap,
      row.tokens,
      row.created_at,
      row.updated_at,
    );
  }

  const events = stmt<ChronicleEventCopyRow>(
    db,
    `SELECT id, window_id, seq_from, seq_to, event_type, summary, time_from, time_to,
            time_label, time_gap, characters, locations, items, concepts, cause, result,
            importance, should_persist, open_threads, keywords, quotes, embedding,
            embedding_model, embedding_dim, content_hash, created_at, updated_at
     FROM chronicle_events
     WHERE chat_id = ? AND seq_to <= ?
     ORDER BY seq_from, rowid`,
  ).all(parentId, forkSeq);
  const eventIdMap = new Map<string, string>();
  const insertEvent = stmt(
    db,
    `INSERT INTO chronicle_events (id, chat_id, window_id, seq_from, seq_to, event_type, summary,
                                    time_from, time_to, time_label, time_gap, characters, locations,
                                    items, concepts, cause, result, importance, should_persist,
                                    open_threads, keywords, quotes, embedding, embedding_model,
                                    embedding_dim, content_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of events) {
    const copyId = newId();
    eventIdMap.set(row.id, copyId);
    insertEvent.run(
      copyId,
      childId,
      row.window_id === null ? null : (recapIdMap.get(row.window_id) ?? null),
      row.seq_from,
      row.seq_to,
      row.event_type,
      row.summary,
      row.time_from,
      row.time_to,
      row.time_label,
      row.time_gap,
      row.characters,
      row.locations,
      row.items,
      row.concepts,
      row.cause,
      row.result,
      row.importance,
      row.should_persist,
      row.open_threads,
      row.keywords,
      row.quotes,
      row.embedding,
      row.embedding_model,
      row.embedding_dim,
      row.content_hash,
      row.created_at,
      row.updated_at,
    );
  }

  const dossiers = stmt<ChronicleDossierCopyRow>(
    db,
    `SELECT id, kind, name, aliases, facts, summary, first_seen_seq, last_seen_seq,
            first_seen_time, last_seen_time, embedding, embedding_model, embedding_dim,
            status, created_at, updated_at
     FROM chronicle_dossiers
     WHERE chat_id = ?
     ORDER BY rowid`,
  ).all(parentId);
  const insertDossier = stmt(
    db,
    `INSERT INTO chronicle_dossiers (id, chat_id, kind, name, aliases, facts, summary,
                                      first_seen_seq, last_seen_seq, first_seen_time,
                                      last_seen_time, embedding, embedding_model, embedding_dim,
                                      status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of dossiers) {
    if (row.first_seen_seq !== null && row.first_seen_seq > forkSeq) {
      continue;
    }
    const updatedAfterFork = row.last_seen_seq !== null && row.last_seen_seq > forkSeq;
    const rawFacts = parseJsonOr<unknown>(row.facts, []);
    const parsedFacts = Array.isArray(rawFacts) ? rawFacts : [];
    const facts: DossierFact[] = [];
    let factsChanged = false;
    for (const rawFact of parsedFacts) {
      const parsedFact = dossierFactSchema.safeParse(rawFact);
      if (!parsedFact.success) {
        factsChanged = true;
        continue;
      }
      const fact = parsedFact.data;
      if (fact.source_seqs.some((seq) => seq > forkSeq)) {
        factsChanged = true;
        continue;
      }
      if (fact.source_event_ids.some((id) => !eventIdMap.has(id))) {
        factsChanged = true;
        continue;
      }
      const hasEvidence = fact.source_seqs.length > 0 || fact.source_event_ids.length > 0;
      if (updatedAfterFork && !hasEvidence) {
        factsChanged = true;
        continue;
      }
      facts.push({
        ...fact,
        source_event_ids: fact.source_event_ids.map((id) => eventIdMap.get(id) as string),
      });
    }
    const summary = updatedAfterFork ? "" : row.summary;
    const summaryChanged = summary !== row.summary;
    if (facts.length === 0 && summary.trim() === "") {
      continue;
    }
    const staleEmbedding = factsChanged || summaryChanged || updatedAfterFork;
    insertDossier.run(
      newId(),
      childId,
      row.kind,
      row.name,
      row.aliases,
      JSON.stringify(facts),
      summary,
      row.first_seen_seq,
      row.last_seen_seq === null ? null : Math.min(row.last_seen_seq, forkSeq),
      row.first_seen_time,
      updatedAfterFork ? null : row.last_seen_time,
      staleEmbedding ? null : row.embedding,
      staleEmbedding ? null : row.embedding_model,
      staleEmbedding ? null : row.embedding_dim,
      row.status,
      row.created_at,
      row.updated_at,
    );
  }

  const state = stmt<ChronicleStateCopyRow>(
    db,
    "SELECT last_processed_seq, soft_clock FROM chronicle_state WHERE chat_id = ?",
  ).get(parentId);
  if (state) {
    const lastProcessed =
      maxCopiedRecapSeq !== null
        ? maxCopiedRecapSeq
        : state.last_processed_seq !== null && state.last_processed_seq <= forkSeq
          ? state.last_processed_seq
          : null;
    stmt(
      db,
      `INSERT INTO chronicle_state (chat_id, last_processed_seq, soft_clock, rebuild_status,
                                     rebuild_progress, updated_at)
       VALUES (?, ?, ?, 'idle', NULL, ?)`,
    ).run(childId, lastProcessed, softClockAtFork(state.soft_clock, forkSeq), ts);
  }
}

function toChat(row: ChatRow): Chat {
  return {
    id: row.id,
    character_id: row.character_id,
    persona_id: row.persona_id,
    title: row.title,
    created_at: row.created_at,
    updated_at: row.updated_at,
    branch_root_id: row.branch_root_id,
    active_branch: row.active_branch,
    // SQLite stores the flag as 0/1; the schema type is a boolean.
    tracker_enabled: row.tracker_enabled !== 0,
  };
}

/**
 * Builds the shared `WHERE` clause and bound params for the list/count pair.
 * Factored out deliberately: `list` and `count` MUST see the same filter, or
 * page `total` would disagree with the returned rows.
 */
function chatFilter(characterId?: string, search?: string, cursor?: ChatListOptions["cursor"]) {
  const conditions: string[] = [];
  const params: SQLQueryBindings[] = [];
  if (characterId !== undefined) {
    conditions.push("character_id = ?");
    params.push(characterId);
  }
  if (search?.trim()) {
    // Match literal substrings (including % and _) before paging the chats.
    conditions.push(
      "character_id IN (SELECT id FROM characters WHERE instr(lower(name), lower(?)) > 0)",
    );
    params.push(search.trim());
  }
  if (cursor) {
    conditions.push("(updated_at, id) < (?, ?)");
    params.push(cursor.updated_at, cursor.id);
  }
  return { where: conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "", params };
}

function chatPage({ characterId, search, cursor, limit, offset = 0 }: ChatListOptions) {
  const { where, params } = chatFilter(characterId, search, cursor);
  let sql = `SELECT * FROM chats${where} ORDER BY updated_at DESC, id DESC`;
  if (limit !== undefined) {
    sql += " LIMIT ?";
    params.push(limit);
    if (offset > 0) {
      sql += " OFFSET ?";
      params.push(offset);
    }
  }
  return { sql, params };
}

/**
 * Chats, including branching.
 *
 * Branching semantics (see also the migration's schema comments):
 * - a chat forked from a message stores that message's id in
 *   `branch_root_id` — the fork point inside the *parent* chat;
 * - the parent's `active_branch` holds the id of the child chat currently
 *   followed from it. Forking again from the same parent overwrites the
 *   pointer (older children are kept, just no longer marked active).
 */
export class ChatsRepository {
  constructor(private readonly db: Database) {}

  create(input: ChatInput): Chat {
    const data = chatInputSchema.parse(input);
    const id = newId();
    const ts = nowIso();
    stmt(
      this.db,
      `INSERT INTO chats (id, character_id, persona_id, title, created_at, updated_at, branch_root_id, active_branch)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(id, data.character_id, data.persona_id, data.title, ts, ts);
    return {
      id,
      character_id: data.character_id,
      persona_id: data.persona_id,
      title: data.title,
      created_at: ts,
      updated_at: ts,
      branch_root_id: null,
      active_branch: null,
      // The column default (1) — new chats track like every existing one.
      tracker_enabled: true,
    };
  }

  get(id: string): Chat | null {
    const row = stmt<ChatRow>(this.db, "SELECT * FROM chats WHERE id = ?").get(id);
    return row ? toChat(row) : null;
  }

  /** Chats of a character, most recently updated first (id breaks ms ties). */
  listByCharacter(characterId: string): Chat[] {
    return this.list({ characterId });
  }

  /** Both list views use the same stable order for offset and cursor paging. */
  list(options: ChatListOptions = {}): Chat[] {
    const { sql, params } = chatPage(options);
    return stmt<ChatRow>(this.db, sql)
      .all(...params)
      .map(toChat);
  }

  listSummaries(options: ChatListOptions) {
    const { sql, params } = chatPage(options);
    return stmt<ChatSummaryRow>(
      this.db,
      `WITH page AS (${sql}) ${SUMMARY_SQL} ORDER BY page.updated_at DESC, page.id DESC`,
    )
      .all(...params)
      .map(toChatSummary);
  }

  getSummary(id: string) {
    const row = stmt<ChatSummaryRow>(
      this.db,
      `WITH page AS (SELECT * FROM chats WHERE id = ?) ${SUMMARY_SQL}`,
    ).get(id);
    return row ? toChatSummary(row) : null;
  }

  /**
   * Number of chats matching the same filter as {@link list}, ignoring paging.
   * Shares {@link chatFilter} so `total` can never drift from the rows the same
   * query would return.
   */
  count(characterId?: string, search?: string): number {
    const { where, params } = chatFilter(characterId, search);
    const row = stmt<{ n: number }>(this.db, `SELECT COUNT(*) AS n FROM chats${where}`).get(
      ...params,
    );
    return row?.n ?? 0;
  }

  /**
   * Chat counts per character id, in one grouped query. Listing characters
   * would otherwise call {@link listByCharacter} once per character (an
   * N+1 that scales with the whole library); this collapses it to a single
   * scan. Characters with zero chats are simply absent from the map.
   */
  countsByCharacter(): Map<string, number> {
    const rows = stmt<{ character_id: string; n: number }>(
      this.db,
      "SELECT character_id, COUNT(*) AS n FROM chats GROUP BY character_id",
    ).all();
    return new Map(rows.map((row) => [row.character_id, row.n]));
  }

  update(
    id: string,
    patch: Partial<Pick<Chat, "title" | "persona_id" | "active_branch" | "tracker_enabled">>,
  ): Chat | null {
    const current = this.get(id);
    if (!current) {
      return null;
    }
    const set = assignSql([
      ["title", patch.title],
      ["persona_id", patch.persona_id],
      ["active_branch", patch.active_branch],
      [
        "tracker_enabled",
        patch.tracker_enabled === undefined ? undefined : patch.tracker_enabled ? 1 : 0,
      ],
    ]);
    if (!set) {
      return current;
    }
    stmt(this.db, `UPDATE chats SET ${set.assignments}, updated_at = ? WHERE id = ?`).run(
      ...set.params,
      nowIso(),
      id,
    );
    return this.get(id);
  }

  /**
   * Deletes a chat; its messages and summaries cascade. Branch back-references
   * (a parent's `active_branch`, a child's `branch_root_id`) and this chat's
   * scoped variables are cleared explicitly — the former are plain text ids
   * with no FK, and the polymorphic variable table cannot cascade.
   */
  delete(id: string): boolean {
    return this.db.transaction((): boolean => {
      if (this.get(id) === null) {
        return false;
      }
      stmt(this.db, "UPDATE chats SET active_branch = NULL WHERE active_branch = ?").run(id);
      stmt(
        this.db,
        "UPDATE chats SET branch_root_id = NULL WHERE branch_root_id IN (SELECT id FROM messages WHERE chat_id = ?)",
      ).run(id);
      stmt(this.db, "DELETE FROM variables WHERE scope = 'chat' AND scope_id = ?").run(id);
      return stmt(this.db, "DELETE FROM chats WHERE id = ?").run(id).changes > 0;
    })();
  }

  /**
   * Forks a chat at `fromMessageId`, atomically:
   *
   * - the new chat copies the parent's character and persona (unless
   *   overridden by `options`), gets a fresh id, and records the fork point
   *   message id in `branch_root_id`;
   * - every *active* message of the parent with `seq <=` the fork point's
   *   `seq` is copied with a new id but the same `seq`, `content`, `metadata`
   *   and `created_at`. Inactive swipes are not copied; copies always have
   *   `variant_of = null` and `active = 1`, so the forked chat starts with
   *   one clean, active history;
   * - the newest tracker snapshot attached to each copied active message is
   *   copied too (fresh snapshot ids, message ids remapped to the copies), so
   *   the fork inherits the parent's scene state at the fork point;
   * - the parent's layered memories (summaries) are copied too, with fresh
   *   ids, only when their whole range fits inside the fork prefix
   *   (`seq_to <=` the fork point's `seq`). A summary crossing the fork point
   *   is dropped: its text may describe future turns that do not exist in the
   *   branch, so clamping its range would leak them into the fork;
   * - chat-scoped variables (macro state and lorebook timed state) are copied
   *   and Chronicle memory through the fork point is cloned with fresh row ids
   *   and remapped event/window references;
   * - the parent's `active_branch` is set to the new chat id and the parent
   *   gets its `updated_at` bumped.
   *
   * If the fork point message is itself an inactive swipe, only the active
   * messages up to its position are copied.
   */
  forkChat(fromMessageId: string, options: ForkChatOptions = {}): Chat {
    const fork = this.db.transaction((): Chat => {
      const source = stmt<{ chat_id: string; seq: number }>(
        this.db,
        "SELECT chat_id, seq FROM messages WHERE id = ?",
      ).get(fromMessageId);
      if (!source) {
        throw new Error(`fork point message ${fromMessageId} not found`);
      }
      const parent = this.get(source.chat_id);
      if (!parent) {
        throw new Error(`parent chat ${source.chat_id} not found`);
      }
      const id = newId();
      const ts = nowIso();
      const personaId = options.persona_id === undefined ? parent.persona_id : options.persona_id;
      const title =
        options.title ?? (parent.title === null ? "Chat (branch)" : `${parent.title} (branch)`);
      stmt(
        this.db,
        `INSERT INTO chats (id, character_id, persona_id, title, created_at, updated_at, branch_root_id, active_branch, tracker_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run(
        id,
        parent.character_id,
        personaId,
        title,
        ts,
        ts,
        fromMessageId,
        parent.tracker_enabled ? 1 : 0,
      );
      const history = stmt<MessageCopyRow>(
        this.db,
        `SELECT id, seq, role, name, content, metadata, created_at FROM messages
         WHERE chat_id = ? AND active = 1 AND seq <= ?
         ORDER BY seq`,
      ).all(parent.id, source.seq);
      const insertCopy = stmt(
        this.db,
        `INSERT INTO messages (id, chat_id, seq, role, name, content, variant_of, active, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)`,
      );
      const messageIdMap = new Map<string, string>();
      for (const row of history) {
        const copyId = newId();
        messageIdMap.set(row.id, copyId);
        insertCopy.run(
          copyId,
          id,
          row.seq,
          row.role,
          row.name,
          row.content,
          row.metadata,
          row.created_at,
        );
      }
      // Copy each copied row's newest tracker snapshot. Inactive swipes are
      // not copied, so only snapshots attached to the active history rows
      // above participate; message ids are remapped to the fresh copies.
      const trackers = stmt<TrackerCopyRow>(
        this.db,
        `SELECT t.message_id, t.seq, t.data, t.schema_key, t.created_at FROM tracker_snapshots t
         JOIN messages m ON m.id = t.message_id AND m.chat_id = t.chat_id
         WHERE t.chat_id = ? AND m.active = 1 AND m.seq <= ?
           AND t.id = (SELECT t2.id FROM tracker_snapshots t2
                       WHERE t2.message_id = t.message_id AND t2.chat_id = t.chat_id
                       ORDER BY t2.seq DESC, t2.rowid DESC LIMIT 1)
         ORDER BY m.seq, t.seq, t.rowid`,
      ).all(parent.id, source.seq);
      const insertTrackerCopy = stmt(
        this.db,
        `INSERT INTO tracker_snapshots (id, chat_id, message_id, seq, data, schema_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of trackers) {
        const copyMessageId = messageIdMap.get(row.message_id);
        if (!copyMessageId) {
          continue;
        }
        insertTrackerCopy.run(
          newId(),
          id,
          copyMessageId,
          row.seq,
          row.data,
          row.schema_key,
          row.created_at,
        );
      }

      copyChatVariables(this.db, parent.id, id);
      copyForkChronicle(this.db, parent.id, id, source.seq, ts);

      const memories = stmt<SummaryCopyRow>(
        this.db,
        `SELECT level, seq_from, seq_to, summary, tokens, created_at FROM summaries
         WHERE chat_id = ? AND seq_to <= ?
         ORDER BY level, seq_from, rowid`,
      ).all(parent.id, source.seq);
      const insertMemoryCopy = stmt(
        this.db,
        `INSERT INTO summaries (id, chat_id, level, seq_from, seq_to, summary, tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of memories) {
        insertMemoryCopy.run(
          newId(),
          id,
          row.level,
          row.seq_from,
          row.seq_to,
          row.summary,
          row.tokens,
          row.created_at,
        );
      }
      stmt(this.db, "UPDATE chats SET active_branch = ?, updated_at = ? WHERE id = ?").run(
        id,
        ts,
        parent.id,
      );
      return {
        id,
        character_id: parent.character_id,
        persona_id: personaId,
        title,
        created_at: ts,
        updated_at: ts,
        branch_root_id: fromMessageId,
        active_branch: null,
        // A fork inherits its parent's per-chat tracker switch.
        tracker_enabled: parent.tracker_enabled,
      };
    });
    return fork();
  }
}
