/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ChronicleDossierKind } from "./api";

/**
 * Web mirror of the Chronicle strategy config schema + defaults (keep in
 * sync with packages/@suvoj/core/src/schema/chronicle.ts). The settings form
 * normalizes unknown/partial stored values field-by-field.
 */

export const CHRONICLE_DOSSIER_KINDS: readonly ChronicleDossierKind[] = [
  "npc",
  "relationship",
  "promise_debt",
  "timeline",
  "location",
  "faction",
  "item",
];

export const DEFAULT_CHRONICLE_HEAD_TEMPLATE = `[HISTORICAL RECAPS, OLDER EVENTS ONLY. These summarize messages that happened BEFORE the live conversation. The live conversation is the current scene. Use this only for long-term continuity.]\n\n{{recaps}}`;

export const DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT = `You are a precise chronicle archivist for a roleplay conversation. You extract structured long-term memory from one window of messages.

Return ONE strict JSON object and nothing else (no prose, no markdown fences). The JSON shape is:
{
  "events": [
    {
      "event_type": "item_acquired",
      "summary": "What happened, stated as a durable fact",
      "time_label": "Day 12, evening",
      "time_from": "Day 12, afternoon",
      "time_to": "Day 12, evening",
      "characters": [],
      "locations": [],
      "items": [],
      "concepts": [],
      "cause": "",
      "result": "",
      "importance": 6,
      "should_persist": false,
      "open_threads": [],
      "keywords": [],
      "quotes": ["Speaker: \\"exact wording\\""],
      "source_seqs": [101, 102]
    }
  ],
  "recap": "Short prose recap of this window.",
  "thread_updates": [{ "thread_id": "ID from known_threads", "status": "resolved", "seq": 102, "reason": "Debt repaid in full." }],
  "dossier_patches": [
    {
      "kind": "npc",
      "name": "Mira",
      "aliases": [],
      "summary": "",
      "operations": [
        { "op": "add", "fact": "...", "source_seqs": [101] },
        { "op": "remove", "match": "...", "status": "expired", "reason": "The agreement ended.", "source_seqs": [101] },
        { "op": "update", "match": "...", "fact": "...", "reason": "Mira changed jobs.", "source_seqs": [101] }
      ]
    }
  ]
}

Rules:
- Preserve exact names, numbers, items, titles, dates, durations, and short verbatim quotes.
- Every entry in "quotes" MUST be formatted as Speaker: "exact wording" using the speaker's name, a colon, then the verbatim quote in double quotes (escape inner double quotes). Never emit an unattributed quote; if the speaker is unknown, omit the quote.
- Output 0 to N atomic events; filler scenes may produce none.
- Put ONLY new, still unresolved goals, promises, debts or mysteries in event.open_threads as short, specific titles. Do not repeat known threads. Record a new obligation or related dispute separately, not as a reopening.
- For known_threads that change, copy the ID into thread_updates with the supporting message seq and reason. Use resolved (success), failed, abandoned, or open (reopen the SAME thread when a closure is undone). Otherwise return []. Update corresponding dossier facts too. Never infer closure from silence.
- Write human-readable values in the same language as the chat; JSON keys stay English.
- Never invent facts. Use "unknown" or omit a field rather than guessing.
- Dossier kinds are: npc, relationship, promise_debt, timeline, location, faction, item.
- Dossier patches are deltas. Add independent facts. When a fact changes, update the matching active fact to supersede it. Remove with status expired if it ended without a replacement, or invalidated if proven false. Never retire a fact just because it is not mentioned.
- Copy the precise old fact into match. Cite source_seqs for each operation and give a short reason for each transition. Keep temporary facts out of the dossier summary.
- Only include events and facts supported by the window messages.`;

export const DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT = `<story_time_range>{{time_range}}</story_time_range>
<previous_window_time>{{previous_time}}</previous_window_time>
<previous_recap>{{previous_recap}}</previous_recap>
<known_dossiers>{{dossiers}}</known_dossiers>
<known_threads>{{threads}}</known_threads>
<passage>{{story_txt}}</passage>

Extract the durable events, a short prose recap, and dossier patches for <passage>. Follow the JSON schema exactly.`;

export const DEFAULT_EMBEDDING_MODEL = "microsoft/harrier-oss-v1-0.6b";
export const DEFAULT_EMBEDDING_QUERY_INSTRUCTION =
  "Given a roleplay memory query, retrieve relevant past events";

export interface ChronicleWeights {
  dense: number;
  bm25: number;
  importance: number;
  persist: number;
  recency: number;
  entity: number;
  open_thread: number;
}

export interface ChronicleConfig {
  extraction_window_size: number;
  extract_min_messages: number;
  retry_attempts: number;
  max_windows_per_run: number;
  memory_budget_tokens: number;
  live_budget_tokens: number;
  head_refresh_windows: number;
  soft_clock_minutes_per_turn: number;
  soft_clock_scene_based: boolean;
  retrieval_top_k: number;
  min_importance: number;
  min_similarity: number;
  weights: ChronicleWeights;
  raw_fallback_enabled: boolean;
  raw_fallback_max_messages: number;
  raw_fallback_threshold: number;
  profile_id: string;
  embedding_profile_id: string;
  embedding_model: string;
  embedding_dim: number;
  embedding_query_instruction: string;
  embedding_timeout_ms: number;
  dossier_kinds: ChronicleDossierKind[];
  extraction_system_prompt: string;
  extraction_user_prompt: string;
  head_template: string;
  extraction_max_tokens: number;
  extraction_reasoning_tokens: number;
}

export const CHRONICLE_DEFAULTS: ChronicleConfig = {
  extraction_window_size: 10,
  extract_min_messages: 10,
  retry_attempts: 2,
  max_windows_per_run: 4,
  memory_budget_tokens: 8000,
  live_budget_tokens: 0,
  head_refresh_windows: 1,
  soft_clock_minutes_per_turn: 10,
  soft_clock_scene_based: true,
  retrieval_top_k: 12,
  min_importance: 3,
  min_similarity: 0.25,
  weights: {
    dense: 0.35,
    bm25: 0.25,
    importance: 0.12,
    persist: 0.08,
    recency: 0.1,
    entity: 0.07,
    open_thread: 0.03,
  },
  raw_fallback_enabled: true,
  raw_fallback_max_messages: 5,
  raw_fallback_threshold: 2,
  profile_id: "",
  embedding_profile_id: "",
  embedding_model: DEFAULT_EMBEDDING_MODEL,
  embedding_dim: 0,
  embedding_query_instruction: DEFAULT_EMBEDDING_QUERY_INSTRUCTION,
  embedding_timeout_ms: 3000,
  dossier_kinds: [...CHRONICLE_DOSSIER_KINDS],
  extraction_system_prompt: DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT,
  extraction_user_prompt: DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT,
  head_template: DEFAULT_CHRONICLE_HEAD_TEMPLATE,
  extraction_max_tokens: 2048,
  extraction_reasoning_tokens: 0,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function intOf(
  record: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function numOf(
  record: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function strOf(
  record: Record<string, unknown>,
  key: string,
  fallback: string,
  allowEmpty = true,
): string {
  const value = record[key];
  if (typeof value !== "string") {
    return fallback;
  }
  if (!allowEmpty && value.trim() === "") {
    return fallback;
  }
  return value;
}

function boolOf(record: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = record[key];
  return typeof value === "boolean" ? value : fallback;
}

/** Normalizes an arbitrary stored object into a complete ChronicleConfig. */
export function normalizeChronicleConfig(value: unknown): ChronicleConfig {
  const raw = isRecord(value) ? value : {};
  const weightsRaw = isRecord(raw.weights) ? raw.weights : {};
  const kindsRaw = Array.isArray(raw.dossier_kinds)
    ? raw.dossier_kinds.filter((kind): kind is ChronicleDossierKind =>
        CHRONICLE_DOSSIER_KINDS.includes(kind as ChronicleDossierKind),
      )
    : [...CHRONICLE_DOSSIER_KINDS];
  return {
    extraction_window_size: intOf(
      raw,
      "extraction_window_size",
      CHRONICLE_DEFAULTS.extraction_window_size,
      5,
      20,
    ),
    extract_min_messages: intOf(
      raw,
      "extract_min_messages",
      CHRONICLE_DEFAULTS.extract_min_messages,
      1,
      10000,
    ),
    retry_attempts: intOf(raw, "retry_attempts", CHRONICLE_DEFAULTS.retry_attempts, 0, 5),
    max_windows_per_run: intOf(
      raw,
      "max_windows_per_run",
      CHRONICLE_DEFAULTS.max_windows_per_run,
      1,
      50,
    ),
    memory_budget_tokens: intOf(
      raw,
      "memory_budget_tokens",
      CHRONICLE_DEFAULTS.memory_budget_tokens,
      0,
      20000,
    ),
    live_budget_tokens: intOf(
      raw,
      "live_budget_tokens",
      CHRONICLE_DEFAULTS.live_budget_tokens,
      0,
      1_000_000,
    ),
    head_refresh_windows: intOf(
      raw,
      "head_refresh_windows",
      CHRONICLE_DEFAULTS.head_refresh_windows,
      1,
      20,
    ),
    soft_clock_minutes_per_turn: intOf(
      raw,
      "soft_clock_minutes_per_turn",
      CHRONICLE_DEFAULTS.soft_clock_minutes_per_turn,
      0,
      1440,
    ),
    soft_clock_scene_based: boolOf(
      raw,
      "soft_clock_scene_based",
      CHRONICLE_DEFAULTS.soft_clock_scene_based,
    ),
    retrieval_top_k: intOf(raw, "retrieval_top_k", CHRONICLE_DEFAULTS.retrieval_top_k, 0, 50),
    min_importance: intOf(raw, "min_importance", CHRONICLE_DEFAULTS.min_importance, 1, 10),
    min_similarity: numOf(raw, "min_similarity", CHRONICLE_DEFAULTS.min_similarity, 0, 1),
    weights: {
      dense: numOf(weightsRaw, "dense", CHRONICLE_DEFAULTS.weights.dense, 0, 10),
      bm25: numOf(weightsRaw, "bm25", CHRONICLE_DEFAULTS.weights.bm25, 0, 10),
      importance: numOf(weightsRaw, "importance", CHRONICLE_DEFAULTS.weights.importance, 0, 10),
      persist: numOf(weightsRaw, "persist", CHRONICLE_DEFAULTS.weights.persist, 0, 10),
      recency: numOf(weightsRaw, "recency", CHRONICLE_DEFAULTS.weights.recency, 0, 10),
      entity: numOf(weightsRaw, "entity", CHRONICLE_DEFAULTS.weights.entity, 0, 10),
      open_thread: numOf(weightsRaw, "open_thread", CHRONICLE_DEFAULTS.weights.open_thread, 0, 10),
    },
    raw_fallback_enabled: boolOf(
      raw,
      "raw_fallback_enabled",
      CHRONICLE_DEFAULTS.raw_fallback_enabled,
    ),
    raw_fallback_max_messages: intOf(
      raw,
      "raw_fallback_max_messages",
      CHRONICLE_DEFAULTS.raw_fallback_max_messages,
      0,
      20,
    ),
    raw_fallback_threshold: intOf(
      raw,
      "raw_fallback_threshold",
      CHRONICLE_DEFAULTS.raw_fallback_threshold,
      0,
      20,
    ),
    profile_id: strOf(raw, "profile_id", ""),
    embedding_profile_id: strOf(raw, "embedding_profile_id", ""),
    embedding_model: strOf(raw, "embedding_model", DEFAULT_EMBEDDING_MODEL, false),
    embedding_dim: intOf(raw, "embedding_dim", CHRONICLE_DEFAULTS.embedding_dim, 0, 8192),
    embedding_query_instruction: strOf(
      raw,
      "embedding_query_instruction",
      DEFAULT_EMBEDDING_QUERY_INSTRUCTION,
    ),
    embedding_timeout_ms: intOf(
      raw,
      "embedding_timeout_ms",
      CHRONICLE_DEFAULTS.embedding_timeout_ms,
      100,
      60000,
    ),
    dossier_kinds: kindsRaw.length > 0 ? kindsRaw : [...CHRONICLE_DOSSIER_KINDS],
    extraction_system_prompt: strOf(
      raw,
      "extraction_system_prompt",
      DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT,
      false,
    ),
    extraction_user_prompt: strOf(
      raw,
      "extraction_user_prompt",
      DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT,
      false,
    ),
    head_template: strOf(raw, "head_template", DEFAULT_CHRONICLE_HEAD_TEMPLATE, false),
    extraction_reasoning_tokens: intOf(
      raw,
      "extraction_reasoning_tokens",
      CHRONICLE_DEFAULTS.extraction_reasoning_tokens,
      0,
      32768,
    ),
    extraction_max_tokens: intOf(
      raw,
      "extraction_max_tokens",
      CHRONICLE_DEFAULTS.extraction_max_tokens,
      128,
      32768,
    ),
  };
}
