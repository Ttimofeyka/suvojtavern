/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { z } from "zod";

/**
 * Chronicle memory strategy schemas: configuration, story time, structured
 * events, prose recaps, dossiers, extraction payloads and failure records.
 *
 * Everything persisted in the `chronicle_*` tables is described here; the
 * repository boundary parses JSON columns through these schemas so malformed
 * historical rows degrade predictably instead of crashing prompt assembly.
 */

export const chronicleDossierKindSchema = z.enum([
  "npc",
  "relationship",
  "promise_debt",
  "timeline",
  "location",
  "faction",
  "item",
]);
export type ChronicleDossierKind = z.infer<typeof chronicleDossierKindSchema>;

export const CHRONICLE_DOSSIER_KINDS = chronicleDossierKindSchema.options;

export const DEFAULT_EMBEDDING_MODEL = "microsoft/harrier-oss-v1-0.6b";
export const DEFAULT_EMBEDDING_QUERY_INSTRUCTION =
  "Given a roleplay memory query, retrieve relevant past events";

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

const chronicleRetrievalWeightsSchema = z.object({
  dense: z.number().min(0).max(10).default(0.35),
  bm25: z.number().min(0).max(10).default(0.25),
  importance: z.number().min(0).max(10).default(0.12),
  persist: z.number().min(0).max(10).default(0.08),
  recency: z.number().min(0).max(10).default(0.1),
  entity: z.number().min(0).max(10).default(0.07),
  open_thread: z.number().min(0).max(10).default(0.03),
});
export type ChronicleRetrievalWeights = z.infer<typeof chronicleRetrievalWeightsSchema>;

export const chronicleConfigSchema = z.object({
  /** Messages per extraction window (5–20). */
  extraction_window_size: z.number().int().min(5).max(20).default(10),
  /** Warmup: extraction waits until the chat has at least this many messages. */
  extract_min_messages: z.number().int().min(1).default(10),
  /** Malformed-output retries before recording a failure. */
  retry_attempts: z.number().int().min(0).max(5).default(2),
  /** Max extraction windows processed per background pass. */
  max_windows_per_run: z.number().int().min(1).max(50).default(4),
  /** Memory block cap in tokens (0 disables injection; max 20K). */
  memory_budget_tokens: z.number().int().min(0).max(20000).default(8000),
  /** Token-based live window cap; 0 = auto (fill budget minus memory cap). */
  live_budget_tokens: z.number().int().min(0).max(1_000_000).default(0),
  /** Refresh the stable head block every N recap windows. */
  head_refresh_windows: z.number().int().min(1).max(20).default(1),
  /** Soft clock minutes advanced per turn when story time is unstated. */
  soft_clock_minutes_per_turn: z.number().int().min(0).max(1440).default(10),
  /** Use scene-based soft clock inference when time is unstated. */
  soft_clock_scene_based: z.boolean().default(true),
  /** Max retrieved events/dossiers considered for the tail block. */
  retrieval_top_k: z.number().int().min(0).max(50).default(12),
  /** Minimum importance (1–10) for retrieval candidates. */
  min_importance: z.number().int().min(1).max(10).default(3),
  /** Minimum similarity threshold (0–1) for a candidate to qualify. */
  min_similarity: z.number().min(0).max(1).default(0.25),
  weights: chronicleRetrievalWeightsSchema.prefault({}),
  /** Bounded raw-message fallback when retrieved events are thin. */
  raw_fallback_enabled: z.boolean().default(true),
  raw_fallback_max_messages: z.number().int().min(0).max(20).default(5),
  raw_fallback_threshold: z.number().int().min(0).max(20).default(2),
  /** Connection profile for the extraction LLM (empty = default profile). */
  profile_id: z.string().default(""),
  /** Dedicated embedding connection profile (empty = embeddings disabled). */
  embedding_profile_id: z.string().default(""),
  /** Embedding model override (profile.model wins when set). */
  embedding_model: z.string().default(DEFAULT_EMBEDDING_MODEL),
  /** Expected embedding dimension; 0 = detect from the first response. */
  embedding_dim: z.number().int().min(0).max(8192).default(0),
  embedding_query_instruction: z.string().default(DEFAULT_EMBEDDING_QUERY_INSTRUCTION),
  embedding_timeout_ms: z.number().int().min(100).max(60000).default(3000),
  /** Enabled dossier kinds (all full kinds by default). */
  dossier_kinds: z.array(chronicleDossierKindSchema).default([...CHRONICLE_DOSSIER_KINDS]),
  extraction_system_prompt: z.string().default(DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT),
  extraction_user_prompt: z.string().default(DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT),
  head_template: z.string().default(DEFAULT_CHRONICLE_HEAD_TEMPLATE),
  /** Extraction response token cap. */
  extraction_max_tokens: z.number().int().min(128).max(32768).default(2048),
  /** Optional headroom for providers that bill thinking against the same output cap. */
  extraction_reasoning_tokens: z.number().int().min(0).max(32768).default(0),
});
export type ChronicleConfig = z.infer<typeof chronicleConfigSchema>;

/** Story time block stored inside tracker snapshots (already JSON). */
export const storyTimeConfidenceSchema = z.enum(["exact", "approximate", "unknown"]);
export type StoryTimeConfidence = z.infer<typeof storyTimeConfidenceSchema>;

export const trackerStoryTimeSchema = z.object({
  story_time: z.string().optional(),
  time_since_last: z.string().optional(),
  time_confidence: storyTimeConfidenceSchema.optional(),
});
export type TrackerStoryTime = z.infer<typeof trackerStoryTimeSchema>;

/** Soft clock persisted in chronicle_state.soft_clock. */
export const softClockSchema = z.object({
  minutes_elapsed: z.number().min(0).default(0),
  last_known_label: z.string().nullable().default(null),
  confidence: storyTimeConfidenceSchema.default("approximate"),
  /** Optional last processed position the minutes correspond to. */
  last_seq: z.number().int().min(0).optional(),
  /** Scene transitions already included in `minutes_elapsed` (scene mode). */
  scene_transitions: z.number().int().min(0).optional(),
});
export type SoftClock = z.infer<typeof softClockSchema>;

export const threadUpdateSchema = z
  .object({
    thread_id: z.string().trim().min(1),
    status: z.enum(["open", "resolved", "failed", "abandoned"]),
    seq: z.number().int().positive(),
    reason: z.string().trim().min(1),
  })
  .strict();
export type ThreadUpdate = z.infer<typeof threadUpdateSchema>;

export const recapInputSchema = z.object({
  seq_from: z.number().int().min(1),
  seq_to: z.number().int().min(1),
  recap: z.string(),
  time_from: z.string().nullable().default(null),
  time_to: z.string().nullable().default(null),
  time_label: z.string().nullable().default(null),
  time_gap: z.string().nullable().default(null),
  tokens: z.number().int().min(0).default(0),
});
export type RecapInput = z.input<typeof recapInputSchema>;

export const recapSchema = recapInputSchema.extend({
  thread_updates: z.array(threadUpdateSchema).default([]),
  id: z.string(),
  chat_id: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ChronicleRecap = z.infer<typeof recapSchema>;

export const eventInputSchema = z.object({
  window_id: z.string().nullable().default(null),
  seq_from: z.number().int().min(1),
  seq_to: z.number().int().min(1),
  event_type: z.string().default("event"),
  summary: z.string().min(1),
  time_from: z.string().nullable().default(null),
  time_to: z.string().nullable().default(null),
  time_label: z.string().nullable().default(null),
  time_gap: z.string().nullable().default(null),
  characters: z.array(z.string()).default([]),
  locations: z.array(z.string()).default([]),
  items: z.array(z.string()).default([]),
  concepts: z.array(z.string()).default([]),
  cause: z.string().nullable().default(null),
  result: z.string().nullable().default(null),
  importance: z.number().int().min(1).max(10).default(5),
  should_persist: z.boolean().default(false),
  open_threads: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  quotes: z.array(z.string()).default([]),
  embedding: z
    .custom<Float32Array>((value) => value instanceof Float32Array)
    .nullable()
    .default(null),
  embedding_model: z.string().nullable().default(null),
  embedding_dim: z.number().int().nullable().default(null),
  content_hash: z.string(),
});
export type ChronicleEventInput = z.input<typeof eventInputSchema>;

export const chronicleEventSchema = eventInputSchema.extend({
  id: z.string(),
  chat_id: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ChronicleEvent = z.infer<typeof chronicleEventSchema>;

const factStatusSchema = z.enum(["active", "superseded", "expired", "invalidated"]);

export const dossierFactSchema = z.object({
  fact: z.string().min(1),
  // Legacy stale facts were never injected. Treat them as expired, not live.
  status: z
    .union([factStatusSchema, z.literal("stale").transform(() => "expired" as const)])
    .default("active"),
  lineage_id: z.string().optional(),
  // Append-only audit trail. Transition evidence is not evidence for the old fact.
  transitions: z
    .array(
      z.object({
        status: factStatusSchema,
        reason: z.string(),
        source_seqs: z.array(z.number().int()),
        source_event_ids: z.array(z.string()),
        // A retracted source must never come back merely because its seq is reused.
        source_lost: z.boolean().optional(),
      }),
    )
    .optional(),
  source_seqs: z.array(z.number().int()).default([]),
  source_event_ids: z.array(z.string()).default([]),
});
export type DossierFact = z.infer<typeof dossierFactSchema>;

export const dossierInputSchema = z.object({
  kind: chronicleDossierKindSchema,
  name: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  facts: z.array(dossierFactSchema).default([]),
  summary: z.string().default(""),
  first_seen_seq: z.number().int().nullable().default(null),
  last_seen_seq: z.number().int().nullable().default(null),
  first_seen_time: z.string().nullable().default(null),
  last_seen_time: z.string().nullable().default(null),
  embedding: z
    .custom<Float32Array>((value) => value instanceof Float32Array)
    .nullable()
    .default(null),
  embedding_model: z.string().nullable().default(null),
  embedding_dim: z.number().int().nullable().default(null),
  status: z.enum(["active", "retired"]).default("active"),
});
export type ChronicleDossierInput = z.input<typeof dossierInputSchema>;

export const chronicleDossierSchema = dossierInputSchema.extend({
  id: z.string(),
  chat_id: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ChronicleDossier = z.infer<typeof chronicleDossierSchema>;

export const chronicleStateSchema = z.object({
  chat_id: z.string(),
  last_processed_seq: z.number().int().nullable().default(null),
  soft_clock: softClockSchema.nullable().default(null),
  rebuild_status: z.enum(["idle", "running", "paused", "failed"]).default("idle"),
  rebuild_progress: z.record(z.string(), z.unknown()).nullable().default(null),
  updated_at: z.string(),
});
export type ChronicleState = z.infer<typeof chronicleStateSchema>;

export const chronicleFailureInputSchema = z.object({
  kind: z.string().default("extraction"),
  seq_from: z.number().int().nullable().default(null),
  seq_to: z.number().int().nullable().default(null),
  raw_output: z.string().nullable().default(null),
  error: z.string(),
});
export type ChronicleFailureInput = z.input<typeof chronicleFailureInputSchema>;

export const chronicleFailureSchema = chronicleFailureInputSchema.extend({
  id: z.string(),
  chat_id: z.string(),
  created_at: z.string(),
});
export type ChronicleFailure = z.infer<typeof chronicleFailureSchema>;

// --- Extraction output (strict JSON validation) ---------------------------

/**
 * Quotes must carry speaker attribution: `Speaker: "exact wording"`. This is
 * enforced on extraction output only (stored legacy rows stay parseable).
 */
const attributedQuoteSchema = z
  .string()
  .min(1)
  .refine((value) => /^[^:\n]{1,80}:\s*\S/.test(value.trim()), {
    message: 'Quote must be formatted as Speaker: "exact wording"',
  });

export const extractionEventSchema = z
  .object({
    event_type: z.string().min(1).default("event"),
    summary: z.string().min(1),
    time_label: z.string().nullable().optional(),
    time_from: z.string().nullable().optional(),
    time_to: z.string().nullable().optional(),
    time_gap: z.string().nullable().optional(),
    characters: z.array(z.string()).default([]),
    locations: z.array(z.string()).default([]),
    items: z.array(z.string()).default([]),
    concepts: z.array(z.string()).default([]),
    cause: z.string().nullable().optional(),
    result: z.string().nullable().optional(),
    importance: z.number().int().min(1).max(10).default(5),
    should_persist: z.boolean().default(false),
    open_threads: z.array(z.string()).default([]),
    keywords: z.array(z.string()).default([]),
    quotes: z.array(attributedQuoteSchema).default([]),
    source_seqs: z.array(z.number().int()).default([]),
  })
  .strict();
export type ExtractionEvent = z.infer<typeof extractionEventSchema>;

const dossierPatchOperationSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("add"),
      fact: z.string().min(1),
      source_seqs: z.array(z.number().int()).default([]),
      source_event_ids: z.array(z.string()).default([]),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove"),
      match: z.string().min(1),
      status: z.enum(["expired", "invalidated"]).optional(),
      reason: z.string().optional(),
      source_seqs: z.array(z.number().int()).default([]),
      source_event_ids: z.array(z.string()).default([]),
    })
    .strict(),
  z
    .object({
      op: z.literal("update"),
      reason: z.string().optional(),
      match: z.string().min(1),
      fact: z.string().min(1),
      source_seqs: z.array(z.number().int()).default([]),
      source_event_ids: z.array(z.string()).default([]),
    })
    .strict(),
]);
export type DossierPatchOperation = z.infer<typeof dossierPatchOperationSchema>;
export type DossierPatchOperationInput = z.input<typeof dossierPatchOperationSchema>;

export const dossierPatchSchema = z
  .object({
    kind: chronicleDossierKindSchema,
    name: z.string().min(1),
    aliases: z.array(z.string()).optional(),
    summary: z.string().optional(),
    operations: z.array(dossierPatchOperationSchema).default([]),
  })
  .strict();
export type DossierPatch = z.infer<typeof dossierPatchSchema>;
export type DossierPatchInput = z.input<typeof dossierPatchSchema>;

export const extractionResultSchema = z
  .object({
    events: z.array(extractionEventSchema).default([]),
    recap: z.string(),
    dossier_patches: z.array(dossierPatchSchema).default([]),
    thread_updates: z.array(threadUpdateSchema).default([]),
  })
  .strict();
export type ExtractionResult = z.infer<typeof extractionResultSchema>;
