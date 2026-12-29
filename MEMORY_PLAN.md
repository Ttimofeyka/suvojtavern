# SuvojTavern Chronicle Memory Plan

Planning document for the next-generation long-term memory system (#1 story time, #2 structured events/dossiers, #3 retrieval). **No implementation has started yet.**

## 1. Summary

Add a third built-in memory strategy, **`chronicle`**, alongside `trim` and `summaries`:

- **Time-aware:** a tracker-maintained story clock (with a soft approximate fallback) stamps messages, recaps, events, and dossiers.
- **Structured:** background extraction produces atomic events plus short prose recaps and persistent entity/topic dossiers.
- **Retrieval-driven:** recent memory is always injected; older events/dossiers are retrieved per turn using SQLite FTS5/BM25 plus dense embeddings (SQLite BLOB vectors, no external vector DB).
- **Non-destructive:** existing `summaries` data, UI, and strategy stay intact. Existing chats are migrated only via a manual, per-chat rebuild panel.

### Locked decisions

| Topic                   | Decision                                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Strategy                | New built-in `chronicle` strategy; do not rewrite `summaries`                                                                          |
| Story time source       | Tracker-maintained clock + soft approximate fallback when time is unstated                                                             |
| Time detail             | Relative story clock and gaps between events; absolute dates only when prose states them                                               |
| Event schema            | Rich EventBase-style events                                                                                                            |
| Prose recaps            | Keep both structured events and prose recaps                                                                                           |
| Dossiers                | Full dossiers (NPC, relationships, promises/debts, timeline; extensible)                                                               |
| Retrieval               | SQLite FTS5/BM25 + hybrid dense embeddings                                                                                             |
| Embedding storage       | SQLite BLOB vectors; brute-force cosine; **no external vector DB**                                                                     |
| Embedding profile       | Dedicated embedding connection profile (OpenAI-compatible `/embeddings`)                                                               |
| Embedding model         | Recommend `microsoft/harrier-oss-v1-0.6b` (1024d), `270m` fallback option                                                              |
| Memory LLM routing      | One memory profile for extraction/recaps/dossiers; tracker keeps its own profile                                                       |
| Retrieval timing        | Pre-injected every turn; no LLM router/planner in v1                                                                                   |
| Raw fallback            | Bounded raw-message fallback when events are thin                                                                                      |
| Extra AI calls          | Background only after replies; never block generation                                                                                  |
| UI                      | Timeline/event browser + temporary polished rebuild panel + settings                                                                   |
| Existing chats          | No automatic migration; manual rebuild per chat                                                                                        |
| Safety                  | Strict JSON validation + retry; store raw failures; transactional writes                                                               |
| Prompt cache            | Stable head recap block (absolute time labels, batched updates) + dynamic tail block (current time, relative ages, retrieved memories) |
| Context/budget          | Token-based live window; separate memory cap; memory shrinks before live chat                                                          |
| Short chats (<100 msgs) | Prompt unchanged: all messages verbatim, no memory block injected                                                                      |

## 2. Goals and non-goals

### Goals

1. Fix temporal reasoning in long chats: the model knows the current story time, when each past event happened, and how much time passed between events.
2. Preserve detail at 250–1,000+ turns: old events are stored once and retrieved by relevance instead of repeatedly compressed.
3. Maintain long-term state: NPC dossiers, relationships, promises/debts, and timeline facts survive across hundreds of turns.
4. Keep prompt usage predictable: memory uses a configurable cap and does not crowd out live conversation.
5. Preserve prompt caching: dynamic per-turn memory stays out of the cached prefix.
6. Work well with a 100–120K context setup and long messages.

### Non-goals for this plan

- External vector database (Qdrant, LanceDB, etc.) — SQLite only for now, behind a small `VectorIndex` seam.
- Cross-chat/shared character memory.
- Automatic lorebook creation/modification.
- Per-message summarization.
- LLM query planner/router or model tool-call memory search (future option).
- Higher-level narrative consolidation tiers (#4, future work).
- Full entity/dossier editor UI in v1 (dossiers are auto-maintained; read-only inspection is optional).
- Automatic conversion/backfill of existing chats.

## 3. User-visible behavior

### In roleplay

- A `CURRENT STORY TIME` line appears in the prompt (from the latest tracker snapshot, or soft clock fallback).
- Memory blocks show story-time labels such as `Day 12, evening` and relative ages such as `~5 days ago`; gaps like `3 days later` are preserved.
- When the story never states time, labels are marked approximate rather than inventing exact dates.
- Recent recaps/events are always present; relevant older events and dossiers are retrieved each turn.
- Old memory is explicitly labelled as past events, preventing old time-of-day/weather/location from leaking into the current scene.
- For chats below the live budget (including all <100-message chats), no memory block is injected and all messages stay verbatim.

### Budget behavior

- Context is layered: response reserve → preset/card/lorebook/tracker → live chat → memory block.
- The memory block has its own configurable cap (default **8K tokens**, range 0–20K).
- Live window is **token-based**, not message-count-based (long messages make message counts misleading).
- When over budget, retrieved memory/dossiers/raw fallback are dropped first; live chat is trimmed last.
- Recommended starting values for a 100–120K context:
  - `context_size`: 100–120K
  - `max_tokens`: 4–8K
  - `memory_budget_tokens`: 8K
  - `live_budget_tokens`: ~70–80K or “auto” (fill remaining)
  - extraction window: 10–20 messages

### UI

- New strategy option: **Chronicle** (alongside Trim / Layered Summaries).
- **Chronicle panel** (per chat):
  - current story time + time span covered,
  - event timeline grouped by story day/time gap,
  - search/filter by character, location, importance,
  - view/edit/delete event, regenerate a window,
  - raw extraction failure list.
- **Temporary rebuild panel** (per chat, designed to be removed later):
  - cost/time estimate before starting,
  - progress by message range,
  - pause/resume/cancel,
  - delete all Chronicle data for the chat,
  - failure inspection.
- **Settings**:
  - story clock behavior (soft clock step),
  - extraction window size / warmup,
  - live budget and memory budget,
  - retrieval weights, thresholds, top-K, raw fallback cap,
  - memory profile (LLM) and dedicated embedding profile,
  - extraction prompt and head-refresh batching.
- Existing Summaries UI remains unchanged.

## 4. Architecture

### 4.1 Strategy wiring

- Register `chronicle` as a built-in memory strategy in `packages/@suvoj/core/src/engine/memory/`.
- Add `chronicle` to:
  - `BUILTIN_MEMORY_STRATEGY_IDS`,
  - `BUILTIN_CONFIG_SCHEMAS` and the global override whitelist in `engine/memory/resolve.ts` (currently only `trim | summaries`),
  - reserved-id checks for plugins if needed,
  - preset/settings UI strategy lists.
- New core modules:
  - `schema/chronicle.ts` — zod schemas for config, events, recaps, dossiers, state, patches.
  - `repositories/chronicle.ts` (or split events/recaps/dossiers/state) — CRUD, coverage queries, cascade, FTS sync, vector scan.
  - `engine/memory/chronicle.ts` — prompt assembly, budget, retrieval orchestration, injection layout.
  - `chronicle/` helpers — time resolution, extraction prompt/parsing, dedupe/normalization, retrieval scoring, soft clock.
- Server modules:
  - extraction/rebuild background queue in `packages/server/src/routes/` or a `chronicle` service,
  - routes for chronicle data, rebuild job, failures, timeline edits,
  - embedding client using the gateway/profile resolution.
- Web modules:
  - Chronicle panel + rebuild panel isolated in one feature folder for easy later removal,
  - settings controls.

### 4.2 Database tables (migration `021+`)

All tables chat-scoped with `ON DELETE CASCADE` where appropriate. JSON columns store structured arrays/objects.

#### `chronicle_state`

Per-chat state:

- `chat_id` PK
- `last_processed_seq`
- `soft_clock` JSON (`minutes_elapsed`, `last_known_label`, `confidence`)
- `rebuild_status` (`idle | running | paused | failed`)
- `rebuild_progress` JSON
- `updated_at`

#### `chronicle_recaps`

Prose recap per processed window; also defines coverage.

- `id`, `chat_id`
- `seq_from`, `seq_to`
- `recap` (prose text)
- `time_from`, `time_to`, `time_label`, `time_gap`
- `tokens`
- `created_at`, `updated_at`

#### `chronicle_events`

Atomic events extracted from windows.

- `id`, `chat_id`, optional `window_id`
- `seq_from`, `seq_to` (source message range)
- `event_type`
- `summary`
- `time_from`, `time_to`, `time_label`, `time_gap`
- `characters` JSON, `locations` JSON, `items` JSON, `concepts` JSON
- `cause`, `result`
- `importance` (1–10)
- `should_persist` boolean
- `open_threads` JSON
- `keywords` JSON
- `quotes` JSON (short verbatim quotes)
- `embedding` BLOB (Float32Array), `embedding_model`, `embedding_dim`
- `content_hash` for dedupe
- `created_at`, `updated_at`

#### `chronicle_dossiers`

Persistent entity/topic state files.

- `id`, `chat_id`
- `kind` (`npc | relationship | promise_debt | timeline | location | faction | item`)
- `name` / `key`
- `aliases` JSON
- `facts` JSON (array of canonical facts with status/evidence seqs/source event IDs)
- `summary` text
- `first_seen_seq`, `last_seen_seq`, `first_seen_time`, `last_seen_time`
- `embedding` BLOB, `embedding_model`, `embedding_dim`
- `status` (`active | retired`)
- `created_at`, `updated_at`

#### `chronicle_failures`

Raw malformed/failed extraction outputs for inspection.

- `id`, `chat_id`, `kind`, `seq_from`, `seq_to`, `raw_output`, `error`, `created_at`

#### FTS5

- `chronicle_events_fts`: indexes event `summary`, `characters`, `locations`, `items`, `keywords`, `open_threads`, `cause`, `result`.
- `chronicle_dossiers_fts`: indexes dossier `name`, `aliases`, `summary`, `facts`.
- Verified working in Bun's bundled SQLite (`bun:sqlite` supports FTS5 + `bm25()`).
- Keep FTS in sync transactionally in the repository (app-managed or triggers).

#### Vector storage

- Vectors stored as `Float32Array` BLOBs on the event/dossier rows.
- Retrieval scans rows for the chat and computes cosine similarity in JS; no ANN index needed at 500–1,000 turns (hundreds to ~2,000 events).
- A small `VectorIndex` seam keeps a future LanceDB/sqlite-vec backend possible without changing callers.
- Store embedding model + dimension with every vector; on model change, ignore stale vectors and re-embed in background.

## 5. Story time (#1)

### Tracker clock

Extend the default tracker schema and prompt with a compact time block:

- `story_time`: relative label, e.g. `Day 12, evening` (absolute dates only if explicitly stated in prose).
- `time_since_last`: gap since previous snapshot, e.g. `same evening`, `~2 hours`, `3 days`.
- `time_confidence`: `exact | approximate | unknown`.

Rules:

- Copy the previous time unless the scene shows time passing.
- Never invent exact dates.
- If time is unstated, advance a soft clock using a configurable step (default ~10 minutes per turn or scene-based) and mark `approximate`.
- Keep tracker's existing profile and run modes; no other tracker redesign.

### Resolution and stamping

- Store time in tracker snapshots (already JSON; no snapshot schema migration required).
- Helper resolves story time at any message `seq` from the nearest tracker snapshot at/before that seq.
- If tracker is disabled, Chronicle maintains its own soft clock in `chronicle_state`.
- Every recap and event stores `time_from`, `time_to`, `time_label`, and `time_gap`.
- Extraction prompt receives the window's resolved time range and the previous window's time label/gap to fill missing relative durations.

### Injection

- Head stable block uses absolute-ish story labels only (`Day 12, evening`).
- Tail dynamic block starts with `CURRENT STORY TIME: ...` and renders retrieved memories with relative ages (`~5 days ago`) computed against current story time, not real `created_at`.

## 6. Extraction pipeline (#2)

### Background processing

- Runs after a reply lands, like the current post-response summarization, or via manual rebuild.
- One memory profile handles extraction/recap/dossier calls.
- Never blocks generation.
- Processes completed windows oldest-first with per-call caps and catch-up across turns.
- Extraction starts early (default after a full window, e.g. 10 messages) so timeline and story time are populated before the live budget is exceeded; prompt injection/hiding still waits until live budget is exceeded.
- `extract_min_messages` configurable (can defer extraction for short chats if desired).

### Window extraction call

One structured call per window returns strict JSON:

```json
{
  "events": [
    {
      "event_type": "item_acquired",
      "summary": "...",
      "time_label": "Day 12, evening",
      "time_from": "...",
      "time_to": "...",
      "characters": [],
      "locations": [],
      "items": [],
      "concepts": [],
      "cause": "...",
      "result": "...",
      "importance": 6,
      "should_persist": false,
      "open_threads": [],
      "keywords": [],
      "quotes": [],
      "source_seqs": [101, 102]
    }
  ],
  "recap": "Short prose recap of this window...",
  "dossier_patches": [
    {
      "kind": "npc",
      "name": "Mira",
      "operations": [
        { "op": "add", "fact": "...", "source_seqs": [101] },
        { "op": "remove", "match": "..." },
        { "op": "update", "match": "...", "fact": "..." }
      ]
    }
  ]
}
```

Rules:

- Preserve exact names, numbers, items, titles, dates/durations, and short verbatim quotes.
- Output 0–N events; filler scenes may produce none.
- Same language as the chat for human-readable values; JSON keys stay English.
- No invented facts; use `unknown`/omit rather than guess.
- Include prior window recap + relevant dossier summaries as context so extraction emits deltas, not rewrites.
- Dossier patches use add/remove/update and supersede stale facts; canonical facts are deduped with normalized near-duplicate checks (token/Jaccard-style).
- Source seq ranges are stored internally for cascade invalidation.

### Validation and failure handling

- Validate with zod; on malformed output retry (configurable, default 2 retries), then record in `chronicle_failures` and leave existing memory untouched.
- Writes are transactional per window (recap + events + dossier patches + FTS sync).
- No partial overwrite on failure.
- Manual regenerate window/edit event/delete event supported via routes/UI.

### Coverage and cascades

- A processed window covers its `[seq_from, seq_to]` range; covered messages are hidden once older than the live window.
- Message delete/edit/swipe invalidation:
  - windows intersecting affected seqs are removed,
  - their events/recaps and FTS entries are deleted,
  - dossier facts sourced only from invalidated seqs/events are removed or marked stale,
  - affected positions become uncovered and are re-extracted by the next background run.
- Chat deletion cascades all Chronicle rows.
- Add repository tests mirroring summary-cascade behavior.

### Prose recaps

- Kept alongside events for recent continuity and as coverage rows.
- Written in the same extraction call or derived from events; stored per window.
- Head recap block shows the newest windows; older recaps can be retrieved if useful.

## 7. Retrieval (#3)

### Per-turn query

No LLM call. Built from:

- recent user message,
- last assistant message,
- current tracker location and present cast (when available),
- extracted names/keywords for the FTS query.

Embedding query uses the dedicated embedding profile with a task instruction (required by Harrier), e.g. “Given a roleplay memory query, retrieve relevant past events”.

### Hybrid scoring

Candidates: active events + dossiers for the current chat, excluding live-window messages and events already in the recent block.

Configurable score (normalized):

- dense cosine similarity,
- BM25/FTS5 score,
- importance boost,
- `should_persist` boost,
- recency decay using story-time age / seq distance,
- exact character/location/name match boost,
- open-thread boost.

Then:

- apply minimum importance/similarity thresholds,
- dedupe near-identical events/dossiers,
- sort deterministically (score desc, tie-break seq/id),
- pack into the memory token cap (e.g. ~4–6K of the 8K cap),
- optional bounded raw fallback (default max 3–5 messages around best hit) when events are thin or missing.

### Fallback

- If embedding endpoint fails/times out, retrieval falls back to FTS5 + importance + recency; generation never waits on embeddings beyond a short timeout.
- Query embedding is the only blocking non-LLM call in prompt assembly.

### Injection layout and prompt cache

Prompt layout:

1. **Canon prefix** — preset/system/card/lorebook (unchanged, cached).
2. **Head stable block** — recent recaps with absolute story-time labels only; refreshed per window or batched (`head_refresh_windows`), no relative ages or volatile macros.
3. **Live chat history** — unchanged messages.
4. **Tail dynamic block** — `CURRENT STORY TIME`, retrieved old events/dossiers with relative ages, bounded raw fallback.
5. **Tracker tail** — existing tracker state.

This keeps per-turn cache misses confined to the tail (new message + dynamic memory + tracker) rather than invalidating the whole conversation prefix. Head block breaks only at window/batch boundaries, similar to or better than current summaries.

## 8. Budget model

Prompt budget = `context_size - max_tokens`.

Reservations/behavior:

- Memory block cap: `memory_budget_tokens` (default 8K, configurable 0–20K).
- Live window: token-based `live_budget_tokens` (default ~70–80K for a 100–120K context, or auto).
- Hiding/extraction trigger: live history exceeds live budget, not a fixed message count (`summarize_after` equivalent replaced by token threshold).
- Overflow order: drop lowest-scored retrieved events → drop dossiers → drop raw fallback → shrink recent head block → only then trim oldest live messages.
- Short chats / chats under live budget: memory block is 0 tokens; no hiding; prompt behavior identical to today.
- No memory block injected just because a message counter passed 100.

## 9. Embedding setup

- Dedicated connection profile in Settings for embeddings (base URL, API key, model, dimension, query instruction, timeout).
- OpenAI-compatible `/embeddings` request; reuse existing profile/endpoint/auth resolution helpers.
- Recommended default model: `microsoft/harrier-oss-v1-0.6b` (1024d, 32K context, multilingual incl. Russian/English/CJK, MTEB v2 69.0, MIT).
- Fallback/lightweight option: `harrier-oss-v1-270m` (640d).
- Query side must include the task instruction; document side does not.
- Store `embedding_model` + `embedding_dim` with vectors; changing model triggers background re-embed of existing events/dossiers (old vectors ignored meanwhile).
- No external vector DB; brute-force cosine over chat-scoped rows.

## 10. API and routes (planned)

- `GET /api/chats/:id/chronicle` — state, timeline summary, events, dossiers (read-only), failures.
- `PATCH /api/chats/:id/chronicle/events/:eventId` — edit event summary/fields.
- `DELETE /api/chats/:id/chronicle/events/:eventId` — delete event.
- `POST /api/chats/:id/chronicle/regenerate` — regenerate one window.
- `POST /api/chats/:id/chronicle/rebuild` — start/pause/resume/cancel rebuild.
- `DELETE /api/chats/:id/chronicle` — delete all chronicle data for chat.
- `GET /api/chats/:id/chronicle/failures` — raw failure list.
- Settings endpoints for chronicle config and embedding profile.
- Progress via existing SSE/status mechanism or polled rebuild status.

## 11. Implementation phases

### Phase 1 — Foundation, story time, extraction, dossiers

Scope:

- Migration(s) for Chronicle tables + FTS5.
- Schemas/repositories/state/coverage/cascade/FTS sync.
- `chronicle` strategy registration, config schema, resolve whitelist.
- Tracker story-time schema/prompt extension + soft clock fallback + time resolution helper.
- Background extraction pipeline: window processing, strict JSON validation/retries, recap/event/dossier writes, dedupe/supersede, failures table.
- Basic prompt injection (head recent block + time labels; no retrieval yet).
- Token-based live budget and memory cap; short-chat no-op behavior.

Acceptance criteria:

- Switching a chat to Chronicle does not mutate existing summaries; switching back works.
- New messages are processed in background without blocking generation.
- Each recap/event has story-time fields; soft clock marks approximate when unknown.
- Malformed model output retries then logs a failure without corrupting existing memory.
- Deleting/editing a message cascades Chronicle data and re-opens its range.
- Short chats (<100 messages / under live budget) render byte-identical history with no memory block.
- Core/server tests are hermetic (`:memory:` DB, `pluginsDir: null`, stubbed gateway).

### Phase 2 — Retrieval, embeddings, budgets, prompt cache

Scope:

- Dedicated embedding profile + OpenAI-compatible embeddings client with timeout/fallback.
- Vector BLOB storage + cosine scan behind `VectorIndex` seam.
- Hybrid retrieval scoring (FTS5/BM25 + cosine + importance/recency/entity boosts), thresholds, token packing.
- Bounded raw-message fallback.
- Tail dynamic block injection + head stable block batching + deterministic ordering.
- Full budget behavior: memory cap, live token budget, overflow priority (memory shrinks before live).
- Retrieval tests and prompt-layout/cache tests.

Acceptance criteria:

- Relevant old events/dossiers are injected per turn without any blocking LLM call.
- If embedding endpoint is unavailable/slow, retrieval falls back to FTS and generation proceeds.
- Dynamic per-turn content appears only in the tail block; head block changes only at window/batch boundaries.
- At long chats, injected memory stays under cap and live chat is not trimmed before memory is dropped.
- Vector model/dim changes are detected; stale vectors are ignored/re-embedded in background.

### Phase 3 — UI, manual rebuild, polish, docs

Scope:

- Chronicle panel: story-time header, timeline grouped by day/gap, search/filter, edit/delete/regenerate, failure list.
- Temporary rebuild panel: cost/time estimate, progress, pause/resume/cancel, delete chat data, failure inspection; isolated for easy removal later.
- Settings UI for clock, budgets, retrieval, extraction prompt, memory profile, embedding profile.
- Rebuild/backfill background job for existing chats (from raw messages; no automatic migration).
- Docs (`docs/CHRONICLE.md`), export/import considerations, final tests/typechecks/lint.

Acceptance criteria:

- User can rebuild an existing long chat from the panel with visible progress and stop/resume.
- Timeline correctly groups events by story time/gaps and supports edit/delete/regenerate.
- Deleting chronicle data restores the chat to pre-Chronicle behavior (summaries/trim unaffected).
- Settings expose all knobs with sensible defaults and validation.
- `bun test`, per-package typechecks, `bun run lint` pass; migration tests cover upgrade path.

## 12. Testing plan

- Core: schema parsing, time resolution, soft clock, extraction prompt rendering, JSON validation/retry, dedupe/supersede, retrieval scoring, budget overflow order, prompt layout/cache stability.
- DB: migrations, coverage queries, FTS5 sync, vector scan, cascade on delete/edit/swipe, chat deletion.
- Server: background queue caps, failure recording, routes, rebuild pause/resume/cancel, embedding timeout fallback, no generation blocking.
- Web: panel state, rebuild progress, timeline grouping; note web tests run under `bun test` but are not typechecked by `tsc`.
- Hermetic only: `openDatabase(":memory:")` + `runMigrations`; stubbed gateway/embeddings; `pluginsDir: null` in `createApp` tests.

## 13. Risks and mitigations

| Risk                                        | Mitigation                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Extraction hallucination/wrong facts        | Strict JSON validation, retries, source seq refs, dedupe/supersede, manual edit/delete/regenerate |
| Embedding service latency/downtime          | Short timeout + FTS5/importance fallback; never block generation                                  |
| Prompt cache breakage                       | Head stable block with absolute labels + batched refresh; all dynamic content at tail             |
| Memory crowding out live chat               | Dedicated memory cap; overflow drops memory before live messages                                  |
| Short chats paying cost/behavior changes    | No injection/hiding until live budget exceeded; configurable extraction warmup                    |
| Model/dimension changes                     | Store model+dim; ignore/re-embed stale vectors in background                                      |
| Native/Bun SQLite surprises                 | FTS5 verified in Bun SQLite; no extra native dependencies                                         |
| Complexity/regression in existing summaries | New strategy + tables; existing summaries untouched; clean rollback                               |
| Rebuild cost on huge chats                  | Panel shows estimate; batched/pausable/resumable background job                                   |

## 14. Quality and cost expectations

- **Time coherence:** major improvement; relative ages/gaps and current time fix “when” confusion and stale time-of-day leakage. Accuracy limited to approximate when story never states time.
- **Long-chat recall:** major improvement; old detail is stored once and retrieved instead of re-compressed 3→1 repeatedly.
- **Prompt tokens/turn:** lower at long chats (fixed memory cap vs growing recap block); short chats unchanged.
- **Background memory tokens:** roughly 1.5–2.5× current summarization spend due to richer structured output/dossiers; no promotion re-summarization calls.
- **Per-turn latency:** no blocking LLM call; one small query embedding call with FTS fallback.
- **Rebuild:** one-time background cost per existing chat, estimated in panel.
- **Prompt caching:** per-turn misses confined to tail; head changes only on window/batch boundaries.

## 15. Open defaults to confirm during implementation

- Extraction window size (default 10 messages; range 5–20).
- Extraction warmup/min messages (default 10; can defer for short chats).
- Live budget default (70–80K for 100–120K context, or auto).
- Memory cap default 8K (range 0–20K).
- Head refresh batching (default every window or every N windows).
- Retrieval weights/thresholds/top-K defaults; raw fallback cap (default 5).
- Soft clock minutes-per-turn default (~10) and whether scene-based inference is used.
- Dossier kinds enabled by default (all full dossier kinds vs subset).
- Embedding profile default endpoint/model and query instruction wording.

## 16. Repository conventions for implementation

- New `.ts/.tsx/.css/.html` files start with the MPL-2.0 Exhibit A header.
- ESM, no file extensions in relative imports, `import type` for type-only imports.
- Zod v4; request bodies via `parseJsonBody`; explicit PATCH schemas (no `.partial()` with defaults).
- Snake_case JSON responses matching DB columns; errors `{ error, details? }`.
- Migrations numbered after `020_summary_budget_310`; add migration tests.
- Entry modules import-side-effect-free (`if (import.meta.main)`).
- Hermetic tests; `pluginsDir: null` in app tests.
- Core has no HTTP/DOM deps; server owns gateway/embedding calls.
- Web: React 19, Jotai atoms on shared store, icons only from `ui/icons.tsx`, no hardcoded colors.
