/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Database } from "bun:sqlite";
import { applyDossierPatches } from "../chronicle/prompt";
import { parseStoryMinutes } from "../chronicle/time";
import { decodeVector, encodeVector } from "../chronicle/vector";
import { assignSql, stmt } from "../db/sql";
import {
  type ChronicleDossier,
  type ChronicleDossierInput,
  type ChronicleEvent,
  type ChronicleEventInput,
  type ChronicleFailure,
  type ChronicleFailureInput,
  type ChronicleRecap,
  type ChronicleState,
  chronicleDossierSchema,
  chronicleEventSchema,
  chronicleFailureInputSchema,
  chronicleFailureSchema,
  chronicleStateSchema,
  type DossierFact,
  type DossierPatchInput,
  dossierFactSchema,
  dossierInputSchema,
  eventInputSchema,
  type RecapInput,
  recapInputSchema,
  recapSchema,
  type SoftClock,
  softClockSchema,
} from "../schema/chronicle";
import { boolToInt, jsonOrNull, newId, nowIso, parseJson, parseJsonOr } from "../util";

interface RecapRow {
  id: string;
  chat_id: string;
  seq_from: number;
  seq_to: number;
  recap: string;
  time_from: string | null;
  time_to: string | null;
  time_label: string | null;
  time_gap: string | null;
  tokens: number;
  thread_updates: string;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  id: string;
  chat_id: string;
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

interface DossierRow {
  id: string;
  chat_id: string;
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

interface StateRow {
  chat_id: string;
  last_processed_seq: number | null;
  soft_clock: string | null;
  rebuild_status: string;
  rebuild_progress: string | null;
  updated_at: string;
}

interface FailureRow {
  id: string;
  chat_id: string;
  kind: string;
  seq_from: number | null;
  seq_to: number | null;
  raw_output: string | null;
  error: string;
  created_at: string;
}

function toRecap(row: RecapRow): ChronicleRecap {
  return recapSchema.parse({
    id: row.id,
    chat_id: row.chat_id,
    seq_from: row.seq_from,
    seq_to: row.seq_to,
    recap: row.recap,
    time_from: row.time_from,
    time_to: row.time_to,
    time_label: row.time_label,
    time_gap: row.time_gap,
    tokens: row.tokens,
    thread_updates: parseJsonOr(row.thread_updates, []),
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

function parseStringArray(value: string | null): string[] {
  const parsed = parseJsonOr<unknown>(value, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function toEvent(row: EventRow): ChronicleEvent {
  return chronicleEventSchema.parse({
    id: row.id,
    chat_id: row.chat_id,
    window_id: row.window_id,
    seq_from: row.seq_from,
    seq_to: row.seq_to,
    event_type: row.event_type,
    summary: row.summary,
    time_from: row.time_from,
    time_to: row.time_to,
    time_label: row.time_label,
    time_gap: row.time_gap,
    characters: parseStringArray(row.characters),
    locations: parseStringArray(row.locations),
    items: parseStringArray(row.items),
    concepts: parseStringArray(row.concepts),
    cause: row.cause,
    result: row.result,
    importance: row.importance,
    should_persist: row.should_persist === 1,
    open_threads: parseStringArray(row.open_threads),
    keywords: parseStringArray(row.keywords),
    quotes: parseStringArray(row.quotes),
    embedding: decodeVector(row.embedding),
    embedding_model: row.embedding_model,
    embedding_dim: row.embedding_dim,
    content_hash: row.content_hash,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

function toDossier(row: DossierRow): ChronicleDossier {
  const parsedFacts = parseJsonOr<unknown>(row.facts, []);
  const facts: DossierFact[] = [];
  if (Array.isArray(parsedFacts)) {
    for (const rawFact of parsedFacts) {
      const parsed = dossierFactSchema.safeParse(rawFact);
      if (parsed.success) {
        facts.push(parsed.data);
      }
    }
  }
  return chronicleDossierSchema.parse({
    id: row.id,
    chat_id: row.chat_id,
    kind: row.kind,
    name: row.name,
    aliases: parseStringArray(row.aliases),
    facts,
    summary: row.summary,
    first_seen_seq: row.first_seen_seq,
    last_seen_seq: row.last_seen_seq,
    first_seen_time: row.first_seen_time,
    last_seen_time: row.last_seen_time,
    embedding: decodeVector(row.embedding),
    embedding_model: row.embedding_model,
    embedding_dim: row.embedding_dim,
    status: row.status === "retired" ? "retired" : "active",
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

function liveDossier(dossier: ChronicleDossier): ChronicleDossier | null {
  const facts = dossier.facts.filter((fact) => fact.status === "active");
  if (facts.length === 0 && dossier.facts.length && !dossier.summary.trim()) return null;
  return { ...dossier, facts };
}

function toState(row: StateRow): ChronicleState {
  const rebuildStatus =
    row.rebuild_status === "running" ||
    row.rebuild_status === "paused" ||
    row.rebuild_status === "failed"
      ? row.rebuild_status
      : "idle";
  let rebuildProgress: Record<string, unknown> | null = null;
  if (row.rebuild_progress) {
    const parsed = parseJson<unknown>(row.rebuild_progress);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      rebuildProgress = parsed as Record<string, unknown>;
    }
  }
  return chronicleStateSchema.parse({
    chat_id: row.chat_id,
    last_processed_seq: row.last_processed_seq,
    soft_clock: row.soft_clock ? parseSoftClock(parseJson(row.soft_clock)) : null,
    rebuild_status: rebuildStatus,
    rebuild_progress: rebuildProgress,
    updated_at: row.updated_at,
  });
}

function toFailure(row: FailureRow): ChronicleFailure {
  return chronicleFailureSchema.parse({
    id: row.id,
    chat_id: row.chat_id,
    kind: row.kind,
    seq_from: row.seq_from,
    seq_to: row.seq_to,
    raw_output: row.raw_output,
    error: row.error,
    created_at: row.created_at,
  });
}

/** Compares two story-time labels; unparseable labels compare lexicographically. */
function compareStoryTimes(a: string, b: string): number {
  const aMinutes = parseStoryMinutes(a);
  const bMinutes = parseStoryMinutes(b);
  if (aMinutes !== null && bMinutes !== null) {
    return aMinutes - bMinutes;
  }
  return a.localeCompare(b);
}

function toRanges(seqs: number | readonly number[]): Array<[number, number]> {
  const list = (typeof seqs === "number" ? [seqs] : [...new Set(seqs)]).sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  for (const seq of list) {
    const last = ranges[ranges.length - 1];
    if (last && seq <= last[1] + 1) {
      last[1] = seq;
    } else {
      ranges.push([seq, seq]);
    }
  }
  return ranges;
}

function intersectingSql(ranges: ReadonlyArray<readonly [number, number]>): {
  where: string;
  params: number[];
} {
  const params: number[] = [];
  const where = ranges
    .map(([lo, hi]) => {
      params.push(lo, hi);
      return "(seq_to >= ? AND seq_from <= ?)";
    })
    .join(" OR ");
  return { where, params };
}

/** Builds a safe FTS5 OR-query from free text tokens. */
export function ftsQueryFromText(text: string, maxTerms = 12): string {
  // Query text is built from several lines (recent user message, last
  // assistant message, scene location, cast). Take tokens round-robin across
  // lines so a long first message cannot crowd out cast/location/assistant
  // terms, and skip repeated tokens.
  const lines = text
    .toLowerCase()
    .split(/\n+/)
    .map((line) => (line.match(/[\p{L}\p{N}]+/gu) ?? []).filter((token) => token.length >= 2));
  if (lines.every((tokens) => tokens.length === 0)) {
    return "";
  }
  const selected: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; selected.length < maxTerms; index++) {
    let progressed = false;
    for (const tokens of lines) {
      const token = tokens[index];
      if (token === undefined) {
        continue;
      }
      progressed = true;
      if (seen.has(token)) {
        continue;
      }
      seen.add(token);
      selected.push(token);
      if (selected.length >= maxTerms) {
        break;
      }
    }
    if (!progressed) {
      break;
    }
  }
  if (selected.length === 0) {
    return "";
  }
  return selected.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}

export interface ChronicleEventEmbeddingUpdate {
  id: string;
  vector: Float32Array | null;
  model: string | null;
  dim: number | null;
}

export interface ChronicleDossierEmbeddingUpdate {
  id: string;
  vector: Float32Array | null;
  model: string | null;
  dim: number | null;
}

export interface ChronicleWindowCommit {
  seq_from: number;
  seq_to: number;
  recap: Omit<RecapInput, "seq_from" | "seq_to">;
  events: Array<
    Omit<ChronicleEventInput, "window_id" | "seq_from" | "seq_to"> & {
      seq_from?: number;
      seq_to?: number;
    }
  >;
  threadUpdates?: ChronicleRecap["thread_updates"];
  dossierPatches: ReadonlyArray<DossierPatchInput>;
  soft_clock?: SoftClock | null;
  last_processed_seq?: number | null;
  /** When true, delete intersecting recaps (and their events) before writing. */
  replace?: boolean;
}

export interface ChronicleWindowCommitResult {
  recap: ChronicleRecap;
  events: ChronicleEvent[];
  dossiers: ChronicleDossier[];
}

/**
 * Chronicle persistence: per-chat state, prose recap windows, structured
 * events, dossiers, extraction failures, FTS5 search reads, and vector scans.
 * FTS tables are kept in sync by database triggers (migration 021), so every
 * write here is transactional with its search index.
 */
export class ChronicleRepository {
  constructor(private readonly db: Database) {}

  // --- State --------------------------------------------------------------

  getState(chatId: string): ChronicleState | null {
    const row = stmt<StateRow>(this.db, "SELECT * FROM chronicle_state WHERE chat_id = ?").get(
      chatId,
    );
    return row ? toState(row) : null;
  }

  private ensureState(chatId: string): void {
    stmt(
      this.db,
      `INSERT OR IGNORE INTO chronicle_state (chat_id, last_processed_seq, soft_clock, rebuild_status, rebuild_progress, updated_at)
       VALUES (?, NULL, NULL, 'idle', NULL, ?)`,
    ).run(chatId, nowIso());
  }

  updateState(
    chatId: string,
    patch: {
      last_processed_seq?: number | null;
      soft_clock?: SoftClock | null;
      rebuild_status?: ChronicleState["rebuild_status"];
      rebuild_progress?: Record<string, unknown> | null;
    },
  ): ChronicleState {
    this.ensureState(chatId);
    const set = assignSql([
      ["last_processed_seq", patch.last_processed_seq],
      [
        "soft_clock",
        patch.soft_clock === undefined
          ? undefined
          : patch.soft_clock === null
            ? null
            : jsonOrNull(patch.soft_clock),
      ],
      ["rebuild_status", patch.rebuild_status],
      [
        "rebuild_progress",
        patch.rebuild_progress === undefined
          ? undefined
          : patch.rebuild_progress === null
            ? null
            : jsonOrNull(patch.rebuild_progress),
      ],
      ["updated_at", nowIso()],
    ]);
    if (set) {
      stmt(this.db, `UPDATE chronicle_state SET ${set.assignments} WHERE chat_id = ?`).run(
        ...set.params,
        chatId,
      );
    }
    const state = this.getState(chatId);
    if (!state) {
      throw new Error(`chronicle state for ${chatId} missing after update`);
    }
    return state;
  }

  // --- Recaps -------------------------------------------------------------

  createRecap(chatId: string, input: RecapInput): ChronicleRecap {
    const data = recapInputSchema.parse(input);
    const id = newId();
    const ts = nowIso();
    stmt(
      this.db,
      `INSERT INTO chronicle_recaps (id, chat_id, seq_from, seq_to, recap, time_from, time_to, time_label, time_gap, tokens, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      chatId,
      data.seq_from,
      data.seq_to,
      data.recap,
      data.time_from,
      data.time_to,
      data.time_label,
      data.time_gap,
      data.tokens,
      ts,
      ts,
    );
    return this.getRecap(id) as ChronicleRecap;
  }

  getRecap(id: string): ChronicleRecap | null {
    const row = stmt<RecapRow>(this.db, "SELECT * FROM chronicle_recaps WHERE id = ?").get(id);
    return row ? toRecap(row) : null;
  }

  listRecaps(chatId: string): ChronicleRecap[] {
    return stmt<RecapRow>(
      this.db,
      "SELECT * FROM chronicle_recaps WHERE chat_id = ? ORDER BY seq_from, rowid",
    )
      .all(chatId)
      .map(toRecap);
  }

  listIntersectingRecaps(chatId: string, seqs: number | readonly number[]): ChronicleRecap[] {
    const ranges = toRanges(seqs);
    if (ranges.length === 0) {
      return [];
    }
    const { where, params } = intersectingSql(ranges);
    return stmt<RecapRow>(
      this.db,
      `SELECT * FROM chronicle_recaps WHERE chat_id = ? AND (${where}) ORDER BY seq_from, rowid`,
    )
      .all(chatId, ...params)
      .map(toRecap);
  }

  deleteIntersectingRecaps(chatId: string, seqs: number | readonly number[]): ChronicleRecap[] {
    const ranges = toRanges(seqs);
    if (ranges.length === 0) {
      return [];
    }
    const { where, params } = intersectingSql(ranges);
    return this.db.transaction((): ChronicleRecap[] => {
      const rows = stmt<RecapRow>(
        this.db,
        `SELECT * FROM chronicle_recaps WHERE chat_id = ? AND (${where}) ORDER BY seq_from, rowid`,
      )
        .all(chatId, ...params)
        .map(toRecap);
      if (rows.length > 0) {
        stmt(this.db, `DELETE FROM chronicle_recaps WHERE chat_id = ? AND (${where})`).run(
          chatId,
          ...params,
        );
      }
      return rows;
    })();
  }

  updateRecap(
    id: string,
    patch: Partial<
      Pick<ChronicleRecap, "recap" | "time_from" | "time_to" | "time_label" | "time_gap" | "tokens">
    >,
  ): ChronicleRecap | null {
    const current = this.getRecap(id);
    if (!current) {
      return null;
    }
    const set = assignSql([
      ["recap", patch.recap],
      ["time_from", patch.time_from],
      ["time_to", patch.time_to],
      ["time_label", patch.time_label],
      ["time_gap", patch.time_gap],
      ["tokens", patch.tokens],
      ["updated_at", nowIso()],
    ]);
    if (set) {
      stmt(this.db, `UPDATE chronicle_recaps SET ${set.assignments} WHERE id = ?`).run(
        ...set.params,
        id,
      );
    }
    return this.getRecap(id);
  }

  // --- Events -------------------------------------------------------------

  createEvent(chatId: string, input: ChronicleEventInput): ChronicleEvent {
    const data = eventInputSchema.parse(input);
    const id = newId();
    const ts = nowIso();
    stmt(
      this.db,
      `INSERT INTO chronicle_events (
        id, chat_id, window_id, seq_from, seq_to, event_type, summary,
        time_from, time_to, time_label, time_gap, characters, locations,
        items, concepts, cause, result, importance, should_persist,
        open_threads, keywords, quotes, embedding, embedding_model,
        embedding_dim, content_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      chatId,
      data.window_id,
      data.seq_from,
      data.seq_to,
      data.event_type,
      data.summary,
      data.time_from,
      data.time_to,
      data.time_label,
      data.time_gap,
      JSON.stringify(data.characters),
      JSON.stringify(data.locations),
      JSON.stringify(data.items),
      JSON.stringify(data.concepts),
      data.cause,
      data.result,
      data.importance,
      boolToInt(data.should_persist),
      JSON.stringify(data.open_threads),
      JSON.stringify(data.keywords),
      JSON.stringify(data.quotes),
      data.embedding ? encodeVector(data.embedding) : null,
      data.embedding_model,
      data.embedding_dim,
      data.content_hash,
      ts,
      ts,
    );
    return this.getEvent(id) as ChronicleEvent;
  }

  getEvent(id: string): ChronicleEvent | null {
    const row = stmt<EventRow>(this.db, "SELECT * FROM chronicle_events WHERE id = ?").get(id);
    return row ? toEvent(row) : null;
  }

  // The inspector needs the entire timeline to derive thread state and filter options,
  // but only the presence of a usable vector. SQLite can read BLOB lengths without
  // copying the vectors into JS. Mirror decodeVector's length check here.
  listEventDetails(chatId: string) {
    return stmt<EventRow & { bytes: number | null }>(
      this.db,
      `SELECT id, chat_id, window_id, seq_from, seq_to, event_type, summary,
              time_from, time_to, time_label, time_gap, characters, locations, items,
              concepts, cause, result, importance, should_persist, open_threads, keywords,
              quotes, NULL AS embedding, length(embedding) AS bytes, embedding_model,
              embedding_dim, content_hash, created_at, updated_at
       FROM chronicle_events WHERE chat_id = ? ORDER BY seq_from, rowid`,
    )
      .all(chatId)
      .map((row) => {
        const { embedding, ...event } = toEvent(row);
        return { ...event, has_embedding: !!row.bytes && row.bytes % 4 === 0 };
      });
  }

  listEvents(chatId: string): ChronicleEvent[] {
    return stmt<EventRow>(
      this.db,
      "SELECT * FROM chronicle_events WHERE chat_id = ? ORDER BY seq_from, rowid",
    )
      .all(chatId)
      .map(toEvent);
  }

  listEventsByWindow(chatId: string, windowId: string): ChronicleEvent[] {
    return stmt<EventRow>(
      this.db,
      "SELECT * FROM chronicle_events WHERE chat_id = ? AND window_id = ? ORDER BY seq_from, rowid",
    )
      .all(chatId, windowId)
      .map(toEvent);
  }

  listIntersectingEvents(chatId: string, seqs: number | readonly number[]): ChronicleEvent[] {
    const ranges = toRanges(seqs);
    if (ranges.length === 0) {
      return [];
    }
    const { where, params } = intersectingSql(ranges);
    return stmt<EventRow>(
      this.db,
      `SELECT * FROM chronicle_events WHERE chat_id = ? AND (${where}) ORDER BY seq_from, rowid`,
    )
      .all(chatId, ...params)
      .map(toEvent);
  }

  updateEvent(
    id: string,
    patch: Partial<
      Pick<
        ChronicleEvent,
        | "event_type"
        | "summary"
        | "time_from"
        | "time_to"
        | "time_label"
        | "time_gap"
        | "characters"
        | "locations"
        | "items"
        | "concepts"
        | "cause"
        | "result"
        | "importance"
        | "should_persist"
        | "open_threads"
        | "keywords"
        | "quotes"
        | "embedding"
        | "embedding_model"
        | "embedding_dim"
        | "content_hash"
      >
    >,
  ): ChronicleEvent | null {
    const current = this.getEvent(id);
    if (!current) {
      return null;
    }
    const set = assignSql([
      ["event_type", patch.event_type],
      ["summary", patch.summary],
      ["time_from", patch.time_from],
      ["time_to", patch.time_to],
      ["time_label", patch.time_label],
      ["time_gap", patch.time_gap],
      ["characters", patch.characters === undefined ? undefined : JSON.stringify(patch.characters)],
      ["locations", patch.locations === undefined ? undefined : JSON.stringify(patch.locations)],
      ["items", patch.items === undefined ? undefined : JSON.stringify(patch.items)],
      ["concepts", patch.concepts === undefined ? undefined : JSON.stringify(patch.concepts)],
      ["cause", patch.cause],
      ["result", patch.result],
      ["importance", patch.importance],
      [
        "should_persist",
        patch.should_persist === undefined ? undefined : boolToInt(patch.should_persist),
      ],
      [
        "open_threads",
        patch.open_threads === undefined ? undefined : JSON.stringify(patch.open_threads),
      ],
      ["keywords", patch.keywords === undefined ? undefined : JSON.stringify(patch.keywords)],
      ["quotes", patch.quotes === undefined ? undefined : JSON.stringify(patch.quotes)],
      [
        "embedding",
        patch.embedding === undefined
          ? undefined
          : patch.embedding === null
            ? null
            : encodeVector(patch.embedding),
      ],
      ["embedding_model", patch.embedding_model],
      ["embedding_dim", patch.embedding_dim],
      ["content_hash", patch.content_hash],
      ["updated_at", nowIso()],
    ]);
    if (set) {
      stmt(this.db, `UPDATE chronicle_events SET ${set.assignments} WHERE id = ?`).run(
        ...set.params,
        id,
      );
    }
    return this.getEvent(id);
  }

  deleteEvent(chatId: string, id: string): boolean {
    return (
      stmt(this.db, "DELETE FROM chronicle_events WHERE chat_id = ? AND id = ?").run(chatId, id)
        .changes > 0
    );
  }

  setEventEmbedding(
    id: string,
    vector: Float32Array | null,
    model: string | null,
    dim: number | null,
  ): void {
    stmt(
      this.db,
      "UPDATE chronicle_events SET embedding = ?, embedding_model = ?, embedding_dim = ?, updated_at = ? WHERE id = ?",
    ).run(vector ? encodeVector(vector) : null, model, dim, nowIso(), id);
  }

  listEventsNeedingEmbedding(chatId: string, model: string, dim: number): ChronicleEvent[] {
    return stmt<EventRow>(
      this.db,
      `SELECT * FROM chronicle_events
       WHERE chat_id = ?
         AND (embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?
              OR embedding_dim IS NULL OR (? > 0 AND embedding_dim != ?))
       ORDER BY seq_from, rowid`,
    )
      .all(chatId, model, dim, dim)
      .map(toEvent);
  }

  listEventVectors(
    chatId: string,
    model: string,
    dim: number,
  ): Array<{ id: string; vector: Float32Array }> {
    const rows = stmt<{ id: string; embedding: Uint8Array }>(
      this.db,
      `SELECT id, embedding FROM chronicle_events
       WHERE chat_id = ? AND embedding IS NOT NULL
         AND embedding_model = ? AND (? = 0 OR embedding_dim = ?)`,
    ).all(chatId, model, dim, dim);
    const out: Array<{ id: string; vector: Float32Array }> = [];
    for (const row of rows) {
      const vector = decodeVector(row.embedding);
      if (vector && (dim === 0 || vector.length === dim)) {
        out.push({ id: row.id, vector });
      }
    }
    return out;
  }

  searchEventsFts(
    chatId: string,
    query: string,
    limit = 50,
  ): Array<{ event: ChronicleEvent; score: number }> {
    const match = ftsQueryFromText(query);
    if (match === "") {
      return [];
    }
    const rows = stmt<EventRow & { fts_score: number }>(
      this.db,
      `SELECT e.*, bm25(chronicle_events_fts) AS fts_score
       FROM chronicle_events_fts
       JOIN chronicle_events e ON e.rowid = chronicle_events_fts.rowid
       WHERE chronicle_events_fts.chat_id = ? AND chronicle_events_fts MATCH ?
       ORDER BY fts_score
       LIMIT ?`,
    ).all(chatId, match, limit);
    return rows.map((row) => ({ event: toEvent(row), score: row.fts_score }));
  }

  // --- Dossiers -----------------------------------------------------------

  createDossier(chatId: string, input: ChronicleDossierInput): ChronicleDossier {
    const data = dossierInputSchema.parse(input);
    const id = newId();
    const ts = nowIso();
    stmt(
      this.db,
      `INSERT INTO chronicle_dossiers (
        id, chat_id, kind, name, aliases, facts, summary,
        first_seen_seq, last_seen_seq, first_seen_time, last_seen_time,
        embedding, embedding_model, embedding_dim, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      chatId,
      data.kind,
      data.name,
      JSON.stringify(data.aliases),
      JSON.stringify(data.facts),
      data.summary,
      data.first_seen_seq,
      data.last_seen_seq,
      data.first_seen_time,
      data.last_seen_time,
      data.embedding ? encodeVector(data.embedding) : null,
      data.embedding_model,
      data.embedding_dim,
      data.status,
      ts,
      ts,
    );
    return this.getDossier(id, true) as ChronicleDossier;
  }

  getDossier(id: string, includeHistory = false): ChronicleDossier | null {
    const row = stmt<DossierRow>(this.db, "SELECT * FROM chronicle_dossiers WHERE id = ?").get(id);
    if (!row) return null;
    const dossier = toDossier(row);
    return includeHistory ? dossier : liveDossier(dossier);
  }

  getDossierByKey(
    chatId: string,
    kind: string,
    name: string,
    includeHistory = false,
  ): ChronicleDossier | null {
    const row = stmt<DossierRow>(
      this.db,
      `SELECT * FROM chronicle_dossiers
       WHERE chat_id = ? AND kind = ? AND lower(name) = lower(?) LIMIT 1`,
    ).get(chatId, kind, name);
    if (!row) return null;
    const dossier = toDossier(row);
    return includeHistory ? dossier : liveDossier(dossier);
  }

  countDossiers(chatId: string): number {
    return (
      stmt<{ n: number }>(
        this.db,
        "SELECT count(*) AS n FROM chronicle_dossiers WHERE chat_id = ?",
      ).get(chatId)?.n ?? 0
    );
  }

  /** Inspector projection: all historical facts, no vectors (see listEventDetails). */
  listDossierDetails(chatId: string) {
    return stmt<DossierRow & { bytes: number | null }>(
      this.db,
      `SELECT id, chat_id, kind, name, aliases, facts, summary, first_seen_seq, last_seen_seq,
              first_seen_time, last_seen_time, NULL AS embedding, length(embedding) AS bytes,
              embedding_model, embedding_dim, status, created_at, updated_at
       FROM chronicle_dossiers WHERE chat_id = ? ORDER BY kind, name, rowid`,
    )
      .all(chatId)
      .map((row) => {
        const { embedding, ...dossier } = toDossier(row);
        return { ...dossier, has_embedding: !!row.bytes && row.bytes % 4 === 0 };
      });
  }

  /** Prompt and legacy callers see only live facts. Inspectors and writers opt into the audit trail. */
  listDossiers(chatId: string, includeHistory = false): ChronicleDossier[] {
    const dossiers = stmt<DossierRow>(
      this.db,
      "SELECT * FROM chronicle_dossiers WHERE chat_id = ? ORDER BY kind, name, rowid",
    )
      .all(chatId)
      .map(toDossier);
    return includeHistory
      ? dossiers
      : dossiers.map(liveDossier).filter((dossier) => dossier !== null);
  }

  updateDossier(
    id: string,
    patch: Partial<
      Pick<
        ChronicleDossier,
        | "kind"
        | "name"
        | "aliases"
        | "facts"
        | "summary"
        | "first_seen_seq"
        | "last_seen_seq"
        | "first_seen_time"
        | "last_seen_time"
        | "embedding"
        | "embedding_model"
        | "embedding_dim"
        | "status"
      >
    >,
  ): ChronicleDossier | null {
    const current = this.getDossier(id, true);
    if (!current) {
      return null;
    }
    const set = assignSql([
      ["kind", patch.kind],
      ["name", patch.name],
      ["aliases", patch.aliases === undefined ? undefined : JSON.stringify(patch.aliases)],
      ["facts", patch.facts === undefined ? undefined : JSON.stringify(patch.facts)],
      ["summary", patch.summary],
      ["first_seen_seq", patch.first_seen_seq],
      ["last_seen_seq", patch.last_seen_seq],
      ["first_seen_time", patch.first_seen_time],
      ["last_seen_time", patch.last_seen_time],
      [
        "embedding",
        patch.embedding === undefined
          ? undefined
          : patch.embedding === null
            ? null
            : encodeVector(patch.embedding),
      ],
      ["embedding_model", patch.embedding_model],
      ["embedding_dim", patch.embedding_dim],
      ["status", patch.status],
      ["updated_at", nowIso()],
    ]);
    if (set) {
      stmt(this.db, `UPDATE chronicle_dossiers SET ${set.assignments} WHERE id = ?`).run(
        ...set.params,
        id,
      );
    }
    return this.getDossier(id, true);
  }

  setDossierEmbedding(
    id: string,
    vector: Float32Array | null,
    model: string | null,
    dim: number | null,
  ): void {
    stmt(
      this.db,
      "UPDATE chronicle_dossiers SET embedding = ?, embedding_model = ?, embedding_dim = ?, updated_at = ? WHERE id = ?",
    ).run(vector ? encodeVector(vector) : null, model, dim, nowIso(), id);
  }

  listDossiersNeedingEmbedding(chatId: string, model: string, dim: number): ChronicleDossier[] {
    return stmt<DossierRow>(
      this.db,
      `SELECT * FROM chronicle_dossiers
       WHERE chat_id = ? AND status = 'active'
         AND (embedding IS NULL OR embedding_model IS NULL OR embedding_model != ?
              OR embedding_dim IS NULL OR (? > 0 AND embedding_dim != ?))
       ORDER BY kind, name, rowid`,
    )
      .all(chatId, model, dim, dim)
      .map(toDossier)
      .map(liveDossier)
      .filter((dossier) => dossier !== null);
  }

  listDossierVectors(
    chatId: string,
    model: string,
    dim: number,
  ): Array<{ id: string; vector: Float32Array }> {
    const rows = stmt<{ id: string; embedding: Uint8Array }>(
      this.db,
      `SELECT id, embedding FROM chronicle_dossiers
       WHERE chat_id = ? AND status = 'active' AND embedding IS NOT NULL
         AND embedding_model = ? AND (? = 0 OR embedding_dim = ?)`,
    ).all(chatId, model, dim, dim);
    const out: Array<{ id: string; vector: Float32Array }> = [];
    for (const row of rows) {
      const vector = decodeVector(row.embedding);
      if (vector && (dim === 0 || vector.length === dim)) {
        out.push({ id: row.id, vector });
      }
    }
    return out;
  }

  searchDossiersFts(
    chatId: string,
    query: string,
    limit = 50,
  ): Array<{ dossier: ChronicleDossier; score: number }> {
    const match = ftsQueryFromText(query);
    if (match === "") {
      return [];
    }
    const rows = stmt<DossierRow & { fts_score: number }>(
      this.db,
      `SELECT d.*, bm25(chronicle_dossiers_fts) AS fts_score
       FROM chronicle_dossiers_fts
       JOIN chronicle_dossiers d ON d.rowid = chronicle_dossiers_fts.rowid
       WHERE chronicle_dossiers_fts.chat_id = ? AND chronicle_dossiers_fts MATCH ?
       ORDER BY fts_score
       LIMIT ?`,
    ).all(chatId, match, limit);
    return rows.flatMap((row) => {
      const dossier = liveDossier(toDossier(row));
      return dossier ? [{ dossier, score: row.fts_score }] : [];
    });
  }

  // --- Failures -----------------------------------------------------------

  createFailure(chatId: string, input: ChronicleFailureInput): ChronicleFailure {
    const data = chronicleFailureInputSchema.parse(input);
    const id = newId();
    const ts = nowIso();
    stmt(
      this.db,
      `INSERT INTO chronicle_failures (id, chat_id, kind, seq_from, seq_to, raw_output, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, chatId, data.kind, data.seq_from, data.seq_to, data.raw_output, data.error, ts);
    const row = stmt<FailureRow>(this.db, "SELECT * FROM chronicle_failures WHERE id = ?").get(id);
    return toFailure(row as FailureRow);
  }

  countFailures(chatId: string): number {
    return (
      stmt<{ n: number }>(
        this.db,
        "SELECT count(*) AS n FROM chronicle_failures WHERE chat_id = ?",
      ).get(chatId)?.n ?? 0
    );
  }

  listFailureRanges(chatId: string) {
    return stmt<Pick<FailureRow, "seq_from" | "seq_to">>(
      this.db,
      "SELECT seq_from, seq_to FROM chronicle_failures WHERE chat_id = ? ORDER BY created_at, rowid",
    ).all(chatId);
  }

  listFailures(chatId: string): ChronicleFailure[] {
    return stmt<FailureRow>(
      this.db,
      "SELECT * FROM chronicle_failures WHERE chat_id = ? ORDER BY created_at, rowid",
    )
      .all(chatId)
      .map(toFailure);
  }

  deleteFailure(chatId: string, id: string): boolean {
    return (
      stmt(this.db, "DELETE FROM chronicle_failures WHERE chat_id = ? AND id = ?").run(chatId, id)
        .changes > 0
    );
  }

  // --- Window commits -----------------------------------------------------

  /**
   * Applies dossier patches inside an open transaction. Returns the updated
   * dossiers. New dossiers inherit first/last seen positions/time from the
   * window; existing ones widen their seen bounds.
   */
  private applyPatchesInTx(
    chatId: string,
    patches: ReadonlyArray<DossierPatchInput>,
    window: {
      seq_from: number;
      seq_to: number;
      time_from: string | null;
      time_to: string | null;
    },
    eventIdsBySeq: ReadonlyMap<number, string[]>,
  ): ChronicleDossier[] {
    if (patches.length === 0) {
      return [];
    }
    const existing = this.listDossiers(chatId, true);
    const planned = applyDossierPatches(existing, patches, eventIdsBySeq, window.seq_to);
    const touched: ChronicleDossier[] = [];
    const ts = nowIso();
    for (const item of planned) {
      const existingRow = item.existingId ? this.getDossier(item.existingId, true) : null;
      if (existingRow) {
        const firstSeq =
          existingRow.first_seen_seq === null
            ? window.seq_from
            : Math.min(existingRow.first_seen_seq, window.seq_from);
        const lastSeq =
          existingRow.last_seen_seq === null
            ? window.seq_to
            : Math.max(existingRow.last_seen_seq, window.seq_to);
        // Regenerating/backfilling an older window must not move seen bounds
        // backwards: compare parsed story-time labels when available.
        const firstTime =
          existingRow.first_seen_time === null
            ? window.time_from
            : window.time_from !== null &&
                compareStoryTimes(window.time_from, existingRow.first_seen_time) < 0
              ? window.time_from
              : existingRow.first_seen_time;
        const lastTime =
          existingRow.last_seen_time === null
            ? window.time_to
            : window.time_to !== null &&
                compareStoryTimes(window.time_to, existingRow.last_seen_time) > 0
              ? window.time_to
              : existingRow.last_seen_time;
        const changed =
          JSON.stringify(existingRow.facts) !== JSON.stringify(item.facts) ||
          existingRow.summary !== item.summary ||
          JSON.stringify(existingRow.aliases) !== JSON.stringify(item.aliases);
        stmt(
          this.db,
          `UPDATE chronicle_dossiers
           SET aliases = ?, facts = ?, summary = ?, first_seen_seq = ?, last_seen_seq = ?,
               first_seen_time = ?, last_seen_time = ?, status = 'active', updated_at = ?
               ${changed ? ", embedding = NULL, embedding_model = NULL, embedding_dim = NULL" : ""}
           WHERE id = ?`,
        ).run(
          JSON.stringify(item.aliases),
          JSON.stringify(item.facts),
          item.summary,
          firstSeq,
          lastSeq,
          firstTime,
          lastTime,
          ts,
          existingRow.id,
        );
        const updated = this.getDossier(existingRow.id, true);
        if (updated) {
          touched.push(updated);
        }
      } else {
        const id = newId();
        stmt(
          this.db,
          `INSERT INTO chronicle_dossiers (
            id, chat_id, kind, name, aliases, facts, summary,
            first_seen_seq, last_seen_seq, first_seen_time, last_seen_time,
            status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        ).run(
          id,
          chatId,
          item.kind,
          item.name,
          JSON.stringify(item.aliases),
          JSON.stringify(item.facts),
          item.summary,
          window.seq_from,
          window.seq_to,
          window.time_from,
          window.time_to,
          ts,
          ts,
        );
        const created = this.getDossier(id, true);
        if (created) {
          touched.push(created);
        }
      }
    }
    return touched;
  }

  /**
   * Roll back versions in reverse creation order. A lineage has at most one
   * live tip. Skipping lost intermediate versions lets A → B → C recover A
   * even when B's source disappeared before C's. Reusing a swipe position
   * never revives versions already marked source_lost.
   */
  private pruneDossierEvidenceInTx(chatId: string, invalidatedSeqs: ReadonlySet<number>): void {
    const existingEventIds = new Set(
      stmt<{ id: string }>(this.db, "SELECT id FROM chronicle_events WHERE chat_id = ?")
        .all(chatId)
        .map((row) => row.id),
    );
    const ts = nowIso();
    for (const dossier of this.listDossiers(chatId, true)) {
      let changed = false;
      const restore = new Map<string, Pick<DossierFact, "source_seqs" | "source_event_ids">>();
      for (const fact of [...dossier.facts].reverse()) {
        const last = fact.transitions?.at(-1);
        if (last?.source_lost) continue;
        const lineage = fact.lineage_id;
        const seqs = fact.source_seqs.filter((seq) => !invalidatedSeqs.has(seq));
        const ids = fact.source_event_ids.filter((id) => existingEventIds.has(id));
        if (
          seqs.length !== fact.source_seqs.length ||
          ids.length !== fact.source_event_ids.length
        ) {
          changed = true;
          if (!seqs.length && !ids.length) {
            const loss = {
              status: "invalidated" as const,
              reason: "Source window invalidated",
              source_lost: true,
              source_seqs: fact.source_seqs,
              source_event_ids: fact.source_event_ids,
            };
            if (lineage && fact.status !== "superseded") restore.set(lineage, loss);
            fact.status = "invalidated";
            fact.transitions = [...(fact.transitions ?? []), loss];
            continue;
          }
          fact.source_seqs = seqs;
          fact.source_event_ids = ids;
        }
        // A removal has its own evidence, independent of the original claim.
        // Legacy stale facts have no transition and must stay dormant.
        const retirementLost =
          last &&
          (fact.status === "expired" || fact.status === "invalidated") &&
          (last.source_seqs.length || last.source_event_ids.length) &&
          last.source_seqs.every((seq) => invalidatedSeqs.has(seq)) &&
          last.source_event_ids.every((id) => !existingEventIds.has(id));
        const rollback = retirementLost ? last : lineage && restore.get(lineage);
        if (!rollback) continue;
        changed = true;
        if (lineage) restore.delete(lineage);
        fact.status = "active";
        fact.transitions = [
          ...(fact.transitions ?? []),
          {
            status: "active",
            reason: "Restored after transition evidence was invalidated",
            source_seqs: rollback.source_seqs,
            source_event_ids: rollback.source_event_ids,
          },
        ];
      }
      if (!changed) continue;
      stmt(
        this.db,
        "UPDATE chronicle_dossiers SET facts = ?, embedding = NULL, embedding_model = NULL, embedding_dim = NULL, updated_at = ? WHERE id = ?",
      ).run(JSON.stringify(dossier.facts), ts, dossier.id);
    }
  }

  private commitWindowInTx(
    chatId: string,
    commit: ChronicleWindowCommit,
  ): ChronicleWindowCommitResult {
    if (!commit.replace) {
      // Concurrent extraction passes (post-response tail, rebuild, manual
      // regenerate) can race on the same uncovered range. Never insert a
      // duplicate/overlapping recap: the first committed window wins and the
      // later pass observes its stored result.
      const existing = this.listIntersectingRecaps(chatId, [commit.seq_from, commit.seq_to]);
      const recap = existing[0];
      if (recap) {
        return {
          recap,
          events: this.listEventsByWindow(chatId, recap.id),
          dossiers: [],
        };
      }
    }
    if (commit.replace) {
      const ranges = toRanges([commit.seq_from, commit.seq_to]);
      const { where, params } = intersectingSql(ranges);
      const replacedRecaps = stmt<RecapRow>(
        this.db,
        `SELECT * FROM chronicle_recaps WHERE chat_id = ? AND (${where}) ORDER BY seq_from, rowid`,
      )
        .all(chatId, ...params)
        .map(toRecap);
      const replacedRecapIds = new Set(replacedRecaps.map((recap) => recap.id));
      const deletedEvents = new Map<string, EventRow>();
      for (const row of stmt<EventRow>(
        this.db,
        `SELECT * FROM chronicle_events WHERE chat_id = ? AND (${where})`,
      ).all(chatId, ...params)) {
        deletedEvents.set(row.id, row);
      }
      if (replacedRecapIds.size > 0) {
        const ids = [...replacedRecapIds];
        const placeholders = ids.map(() => "?").join(", ");
        for (const row of stmt<EventRow>(
          this.db,
          `SELECT * FROM chronicle_events WHERE chat_id = ? AND window_id IN (${placeholders})`,
        ).all(chatId, ...ids)) {
          deletedEvents.set(row.id, row);
        }
      }
      stmt(this.db, `DELETE FROM chronicle_recaps WHERE chat_id = ? AND (${where})`).run(
        chatId,
        ...params,
      );
      stmt(this.db, `DELETE FROM chronicle_events WHERE chat_id = ? AND (${where})`).run(
        chatId,
        ...params,
      );
      const invalidated = new Set<number>();
      for (let seq = commit.seq_from; seq <= commit.seq_to; seq++) {
        invalidated.add(seq);
      }
      for (const recap of replacedRecaps) {
        for (let seq = recap.seq_from; seq <= recap.seq_to; seq++) {
          invalidated.add(seq);
        }
      }
      for (const event of deletedEvents.values()) {
        for (let seq = event.seq_from; seq <= event.seq_to; seq++) {
          invalidated.add(seq);
        }
      }
      this.pruneDossierEvidenceInTx(chatId, invalidated);
    }
    const recapInput = recapInputSchema.parse({
      ...commit.recap,
      seq_from: commit.seq_from,
      seq_to: commit.seq_to,
    });
    const recapId = newId();
    const ts = nowIso();
    stmt(
      this.db,
      `INSERT INTO chronicle_recaps (id, chat_id, seq_from, seq_to, recap, time_from, time_to, time_label, time_gap, tokens, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      recapId,
      chatId,
      recapInput.seq_from,
      recapInput.seq_to,
      recapInput.recap,
      recapInput.time_from,
      recapInput.time_to,
      recapInput.time_label,
      recapInput.time_gap,
      recapInput.tokens,
      ts,
      ts,
    );

    if (commit.threadUpdates?.length) {
      stmt(this.db, "UPDATE chronicle_recaps SET thread_updates = ? WHERE id = ?").run(
        JSON.stringify(commit.threadUpdates),
        recapId,
      );
    }
    const existingHashes = new Set(
      stmt<{ content_hash: string }>(
        this.db,
        "SELECT content_hash FROM chronicle_events WHERE chat_id = ?",
      )
        .all(chatId)
        .map((row) => row.content_hash),
    );
    const createdEvents: ChronicleEvent[] = [];
    const eventIdsBySeq = new Map<number, string[]>();
    for (const rawEvent of commit.events) {
      // A second loan can have exactly the same wording as a settled one.
      // Thread-bearing events are distinguished by their source position.
      if (!rawEvent.open_threads?.length && existingHashes.has(rawEvent.content_hash)) {
        continue;
      }
      existingHashes.add(rawEvent.content_hash);
      const seqFrom = rawEvent.seq_from ?? commit.seq_from;
      const seqTo = rawEvent.seq_to ?? commit.seq_to;
      const event = this.createEvent(chatId, {
        ...rawEvent,
        window_id: recapId,
        seq_from: seqFrom,
        seq_to: seqTo,
      });
      createdEvents.push(event);
      for (let seq = seqFrom; seq <= seqTo; seq++) {
        const ids = eventIdsBySeq.get(seq) ?? [];
        ids.push(event.id);
        eventIdsBySeq.set(seq, ids);
      }
    }

    const dossiers = this.applyPatchesInTx(
      chatId,
      commit.dossierPatches,
      {
        seq_from: commit.seq_from,
        seq_to: commit.seq_to,
        time_from: recapInput.time_from,
        time_to: recapInput.time_to,
      },
      eventIdsBySeq,
    );

    const statePatch: {
      last_processed_seq?: number | null;
      soft_clock?: SoftClock | null;
    } = {};
    if (commit.last_processed_seq !== undefined) {
      const maxRecap = stmt<{ max_seq: number | null }>(
        this.db,
        "SELECT MAX(seq_to) AS max_seq FROM chronicle_recaps WHERE chat_id = ?",
      ).get(chatId);
      const maxCovered = maxRecap?.max_seq ?? null;
      statePatch.last_processed_seq =
        maxCovered === null
          ? commit.last_processed_seq
          : commit.last_processed_seq === null
            ? maxCovered
            : Math.max(commit.last_processed_seq, maxCovered);
    }
    if (commit.soft_clock !== undefined) {
      statePatch.soft_clock = commit.soft_clock;
    }
    if (Object.keys(statePatch).length > 0) {
      this.updateState(chatId, statePatch);
    }
    // A successful extraction repairs any prior failure rows for this range:
    // a background retry or manual window retry clears the old failure.
    stmt(
      this.db,
      `DELETE FROM chronicle_failures
       WHERE chat_id = ? AND seq_from IS NOT NULL AND seq_to IS NOT NULL
         AND seq_from <= ? AND seq_to >= ?`,
    ).run(chatId, commit.seq_to, commit.seq_from);
    const recap = this.getRecap(recapId) as ChronicleRecap;
    return { recap, events: createdEvents, dossiers };
  }

  /** Transactionally writes one extraction window (recap + events + dossiers). */
  commitWindow(chatId: string, commit: ChronicleWindowCommit): ChronicleWindowCommitResult {
    return this.db.transaction(() => this.commitWindowInTx(chatId, commit))();
  }

  /** Deletes all Chronicle data of one chat (summaries/trim are untouched). */
  deleteAllByChat(chatId: string): {
    recaps: number;
    events: number;
    dossiers: number;
    failures: number;
  } {
    return this.db.transaction(() => {
      // Delete events before recaps: events reference recaps via
      // ON DELETE CASCADE, so deleting recaps first would remove the events
      // and make the returned event count zero.
      const events = stmt(this.db, "DELETE FROM chronicle_events WHERE chat_id = ?").run(
        chatId,
      ).changes;
      const recaps = stmt(this.db, "DELETE FROM chronicle_recaps WHERE chat_id = ?").run(
        chatId,
      ).changes;
      const dossiers = stmt(this.db, "DELETE FROM chronicle_dossiers WHERE chat_id = ?").run(
        chatId,
      ).changes;
      const failures = stmt(this.db, "DELETE FROM chronicle_failures WHERE chat_id = ?").run(
        chatId,
      ).changes;
      stmt(this.db, "DELETE FROM chronicle_state WHERE chat_id = ?").run(chatId);
      return { recaps, events, dossiers, failures };
    })();
  }

  /**
   * Removes every recap/event/failure intersecting `seqs` and strips the
   * invalidated evidence from dossier facts. Used by the message delete/edit/
   * swipe cascade; the affected positions become uncovered for re-extraction.
   */
  invalidateRanges(
    chatId: string,
    seqs: readonly number[],
  ): {
    deletedRecaps: ChronicleRecap[];
    deletedEventIds: string[];
    touchedDossiers: ChronicleDossier[];
  } {
    const ranges = toRanges(seqs);
    if (ranges.length === 0) {
      return { deletedRecaps: [], deletedEventIds: [], touchedDossiers: [] };
    }
    return this.db.transaction(() => {
      const { where, params } = intersectingSql(ranges);
      const deletedRecaps = stmt<RecapRow>(
        this.db,
        `SELECT * FROM chronicle_recaps WHERE chat_id = ? AND (${where}) ORDER BY seq_from, rowid`,
      )
        .all(chatId, ...params)
        .map(toRecap);
      const deletedEvents = new Map<string, EventRow>();
      for (const row of stmt<EventRow>(
        this.db,
        `SELECT * FROM chronicle_events WHERE chat_id = ? AND (${where})`,
      ).all(chatId, ...params)) {
        deletedEvents.set(row.id, row);
      }
      const deletedRecapIds = deletedRecaps.map((recap) => recap.id);
      if (deletedRecapIds.length > 0) {
        const placeholders = deletedRecapIds.map(() => "?").join(", ");
        for (const row of stmt<EventRow>(
          this.db,
          `SELECT * FROM chronicle_events WHERE chat_id = ? AND window_id IN (${placeholders})`,
        ).all(chatId, ...deletedRecapIds)) {
          deletedEvents.set(row.id, row);
        }
      }
      const deletedEventIds = new Set(deletedEvents.keys());
      if (deletedRecaps.length > 0) {
        stmt(this.db, `DELETE FROM chronicle_recaps WHERE chat_id = ? AND (${where})`).run(
          chatId,
          ...params,
        );
      }
      stmt(this.db, `DELETE FROM chronicle_events WHERE chat_id = ? AND (${where})`).run(
        chatId,
        ...params,
      );
      const invalidated = new Set(seqs);
      for (const recap of deletedRecaps) {
        for (let seq = recap.seq_from; seq <= recap.seq_to; seq++) {
          invalidated.add(seq);
        }
      }
      for (const event of deletedEvents.values()) {
        for (let seq = event.seq_from; seq <= event.seq_to; seq++) {
          invalidated.add(seq);
        }
      }
      this.pruneDossierEvidenceInTx(chatId, invalidated);
      const touchedDossiers = this.listDossiers(chatId);
      const minSeq = Math.min(...seqs);
      const state = this.getState(chatId);
      if (state && state.last_processed_seq !== null && state.last_processed_seq >= minSeq) {
        this.updateState(chatId, {
          last_processed_seq: minSeq > 1 ? minSeq - 1 : null,
        });
      }
      stmt(this.db, `DELETE FROM chronicle_failures WHERE chat_id = ? AND (${where})`).run(
        chatId,
        ...params,
      );
      return {
        deletedRecaps,
        deletedEventIds: [...deletedEventIds],
        touchedDossiers,
      };
    })();
  }
}

/** Formats a soft clock for storage, tolerating null. */
export function parseSoftClock(value: unknown): SoftClock | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = softClockSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
