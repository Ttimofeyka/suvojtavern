/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type {
  ChronicleConfig,
  ChronicleDossier,
  ChronicleEvent,
  ChronicleRetrievalWeights,
} from "../schema/chronicle";
import { isNearDuplicate, tokenSet } from "./dedupe";
import { parseStoryDay } from "./time";

/**
 * Hybrid retrieval scoring: dense cosine + BM25/FTS5 + importance, persist,
 * recency (story-time age / seq distance), exact entity match and open-thread
 * boosts. Pure and deterministic so tests can pin the ordering.
 */

export interface RetrievalQuery {
  text: string;
  tokens: ReadonlySet<string>;
  characters: string[];
  locations: string[];
}

export interface RetrievalQueryInput {
  recentUser?: string | null;
  lastAssistant?: string | null;
  location?: string | null;
  cast?: ReadonlyArray<string>;
  extraKeywords?: ReadonlyArray<string>;
}

export function buildRetrievalQuery(input: RetrievalQueryInput): RetrievalQuery {
  const parts: string[] = [];
  if (input.recentUser) parts.push(input.recentUser);
  if (input.lastAssistant) parts.push(input.lastAssistant);
  if (input.location) parts.push(input.location);
  const characters = [...new Set((input.cast ?? []).filter((name) => name.trim() !== ""))];
  if (characters.length > 0) parts.push(characters.join(" "));
  if (input.extraKeywords && input.extraKeywords.length > 0) {
    parts.push(input.extraKeywords.join(" "));
  }
  const text = parts.join("\n");
  const locations = input.location?.trim() ? [input.location.trim()] : [];
  return { text, tokens: tokenSet(text), characters, locations };
}

function containsToken(query: RetrievalQuery, name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (normalized === "") {
    return false;
  }
  if (query.tokens.has(normalized)) {
    return true;
  }
  const nameTokens = tokenSet(normalized);
  if (nameTokens.size === 0) {
    return false;
  }
  for (const token of nameTokens) {
    if (token.length >= 3 && query.tokens.has(token)) {
      return true;
    }
  }
  return false;
}

function entityMatchScore(names: ReadonlyArray<string>, query: RetrievalQuery): number {
  for (const name of names) {
    if (containsToken(query, name)) {
      return 1;
    }
  }
  return 0;
}

function recencyScore(
  eventSeq: number,
  timeLabel: string | null,
  currentSeq: number,
  currentTimeLabel: string | null,
): number {
  const currentDay = parseStoryDay(currentTimeLabel);
  const eventDay = parseStoryDay(timeLabel);
  if (currentDay !== null && eventDay !== null) {
    const ageDays = Math.max(0, currentDay - eventDay);
    return Math.exp(-ageDays / 30);
  }
  const distance = Math.max(0, currentSeq - eventSeq);
  return 1 / (1 + distance / 200);
}

export function bm25Normalized(score: number | undefined | null): number {
  if (score === undefined || score === null || !Number.isFinite(score)) {
    return 0;
  }
  // SQLite bm25() returns a negative value where MORE NEGATIVE is better.
  // Map its magnitude monotonically into [0, 1) so stronger matches score
  // higher (never invert the ordering).
  const magnitude = Math.abs(score);
  return magnitude / (magnitude + 1);
}

function weightedScore(
  values: Record<keyof ChronicleRetrievalWeights, number>,
  weights: ChronicleRetrievalWeights,
): number {
  let totalWeight = 0;
  let sum = 0;
  for (const key of Object.keys(weights) as Array<keyof ChronicleRetrievalWeights>) {
    const weight = weights[key];
    totalWeight += weight;
    sum += weight * (values[key] ?? 0);
  }
  return totalWeight === 0 ? 0 : sum / totalWeight;
}

export interface ScoredEvent {
  event: ChronicleEvent;
  score: number;
  dense: number;
  bm25: number;
  entityMatch: number;
}

export interface ScoredDossier {
  dossier: ChronicleDossier;
  score: number;
  dense: number;
  bm25: number;
  entityMatch: number;
}

export function scoreEvent(
  event: ChronicleEvent,
  query: RetrievalQuery,
  opts: {
    dense?: number;
    bm25?: number;
    currentSeq: number;
    currentTimeLabel: string | null;
    config: ChronicleConfig;
  },
): ScoredEvent {
  const dense = opts.dense ?? 0;
  const bm25 = bm25Normalized(opts.bm25);
  const entityMatch = entityMatchScore(
    [...event.characters, ...event.locations, ...event.keywords],
    query,
  );
  const score = weightedScore(
    {
      dense,
      bm25,
      importance: event.importance / 10,
      persist: event.should_persist ? 1 : 0,
      recency: recencyScore(event.seq_to, event.time_label, opts.currentSeq, opts.currentTimeLabel),
      entity: entityMatch,
      open_thread: event.open_threads.length > 0 ? 1 : 0,
    },
    opts.config.weights,
  );
  return { event, score, dense, bm25, entityMatch };
}

export function eventQualifies(scored: ScoredEvent, config: ChronicleConfig): boolean {
  if (scored.event.importance < config.min_importance) {
    return false;
  }
  if (scored.dense > 0 && scored.dense >= config.min_similarity) {
    return true;
  }
  if (scored.bm25 > 0 || scored.entityMatch > 0 || scored.event.should_persist) {
    return true;
  }
  return false;
}

export function scoreDossier(
  dossier: ChronicleDossier,
  query: RetrievalQuery,
  opts: {
    dense?: number;
    bm25?: number;
    currentSeq: number;
    currentTimeLabel: string | null;
    config: ChronicleConfig;
  },
): ScoredDossier {
  const dense = opts.dense ?? 0;
  const bm25 = bm25Normalized(opts.bm25);
  const entityMatch = entityMatchScore([dossier.name, ...dossier.aliases], query);
  // A debt dossier is historical evidence, not proof of an outstanding debt.
  // Only explicit open threads on events receive the unresolved-work boost.
  const score = weightedScore(
    {
      dense,
      bm25,
      importance: 0.7,
      persist: dossier.status === "active" ? 1 : 0,
      recency: recencyScore(
        dossier.last_seen_seq ?? dossier.first_seen_seq ?? 0,
        dossier.last_seen_time ?? dossier.first_seen_time,
        opts.currentSeq,
        opts.currentTimeLabel,
      ),
      entity: entityMatch,
      open_thread: 0,
    },
    opts.config.weights,
  );
  return { dossier, score, dense, bm25, entityMatch };
}

export function dossierQualifies(scored: ScoredDossier, config: ChronicleConfig): boolean {
  if (scored.dense > 0 && scored.dense >= config.min_similarity) {
    return true;
  }
  if (scored.bm25 > 0 || scored.entityMatch > 0) {
    return true;
  }
  return false;
}

/**
 * Dedupes near-identical scored items, keeping the highest-scoring entry and
 * a deterministic order (score desc, then id asc).
 */
export function dedupeAndSort<T extends { score: number; id: string; text: string }>(
  items: ReadonlyArray<T>,
): T[] {
  const sorted = [...items].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const kept: T[] = [];
  for (const item of sorted) {
    if (kept.some((existing) => isNearDuplicate(existing.text, item.text))) {
      continue;
    }
    kept.push(item);
  }
  return kept;
}
