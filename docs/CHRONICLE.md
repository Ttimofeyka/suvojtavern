# Chronicle Memory

Chronicle is the third built-in memory strategy (`trim`, `summaries`, `chronicle`).
It is a time-aware, structured, retrieval-driven long-term memory system built on
SQLite only (FTS5/BM25 + Float32 BLOB embeddings with brute-force cosine).

## Behavior

- **Short chats stay unchanged.** When the full history fits the token-based live
  budget (the default for chats below ~100 messages), no memory block is injected
  and the prompt renders all messages verbatim.
- **Time-aware.** The default tracker schema/prompt carries `story_time`,
  `time_since_last`, and `time_confidence`. When the tracker is disabled or the
  story never states time, a deterministic soft clock advances by
  `soft_clock_minutes_per_turn` and labels are marked approximate (`~Day N, …`).
- **Structured extraction.** After replies land, a detached per-chat background
  pass processes uncovered full windows oldest-first through one memory LLM
  profile. It is not part of the awaited generation tail, so the reply's
  `done` event and stream close immediately; overlapping triggers coalesce
  into at most one follow-up pass. It returns strict JSON: atomic events, a
  short prose recap, and dossier add/remove/update patches. Malformed output is
  retried (`retry_attempts`), then recorded in `chronicle_failures`; writes are
  transactional per window and failures never corrupt existing memory. A
  window edited/deleted/swiped while its extraction is in flight is rejected
  at commit time and stays uncovered for the next pass.
- **Retrieval.** Prompt assembly hides recap-covered messages once the live
  budget is exceeded and injects:
  1. a **stable head block** (recent recap windows, absolute story labels only,
     refreshed per `head_refresh_windows`);
  2. the live conversation;
  3. a **dynamic tail block** (`CURRENT STORY TIME`, retrieved old events and
     dossiers with story-relative ages, bounded raw-message fallback);
  4. the existing tracker tail.

  Retrieval is hybrid: FTS5/BM25 + dense cosine embeddings + importance,
  persist, recency, entity and open-thread boosts. If the dedicated embedding
  profile is missing, slow, or fails, retrieval falls back to FTS + importance +
  recency without blocking generation.
- **Budgets.** `memory_budget_tokens` caps the memory block (default 8K, 0–20K).
  `live_budget_tokens` is a token-based live window cap (0 = auto, filling the
  context budget minus the memory cap). When over budget, the lowest-scored
  retrieved events drop first, then dossiers, then raw fallback, then the head
  block shrinks — live chat is trimmed last.
- **Cascades.** Deleting a message position, editing/continuing a message, or
  switching a swipe invalidates every intersecting Chronicle window/event,
  strips dossier facts sourced only from it, and leaves the position uncovered
  for re-extraction. Deleting a chat cascades all Chronicle rows.

## Database (migration 021)

- `chronicle_state` — per-chat last processed seq, soft clock, rebuild status/progress.
- `chronicle_recaps` — one prose recap per processed window; defines coverage.
- `chronicle_events` — atomic events with time fields, entities, importance,
  open threads, quotes, content hash, embedding BLOB/model/dim.
- `chronicle_dossiers` — persistent entity/topic dossiers (`npc`, `relationship`,
  `promise_debt`, `timeline`, `location`, `faction`, `item`).
- `chronicle_failures` — raw malformed/failed extraction outputs.
- `chronicle_events_fts` / `chronicle_dossiers_fts` — FTS5 virtual tables kept in
  sync by triggers inside the same transaction as every write.

## Embedding setup

Configure a dedicated connection profile (OpenAI-compatible `/v1/embeddings`)
and select it as `embedding_profile_id` in Chronicle settings. Recommended model:
`microsoft/harrier-oss-v1-0.6b` (1024d); lightweight option:
`harrier-oss-v1-270m` (640d). Query-side calls prepend
`embedding_query_instruction`; document-side calls do not. Vectors store their
model and dimension; rows with stale model/dimension are ignored until a
background re-embed refreshes them.

## API

- `GET /api/chats/:id/chronicle` — state, current story time, coverage, recaps,
  events, dossiers, failures, estimate, rebuild status.
- `GET /api/chats/:id/chronicle/status` — polled rebuild status + estimate.
- `PATCH /api/chats/:id/chronicle/events/:eventId` — edit event fields (explicit
  PATCH schema; text changes clear the stale embedding and recompute hash).
- `DELETE /api/chats/:id/chronicle/events/:eventId` — delete one event.
- `POST /api/chats/:id/chronicle/regenerate` — regenerate one window
  (`recap_id` or `seq_from`/`seq_to`); replacement happens only after success.
- `POST /api/chats/:id/chronicle/rebuild` — `{ action: start | pause | resume | cancel }`.
- `DELETE /api/chats/:id/chronicle` — delete all Chronicle data for the chat
  (summaries/trim data untouched).
- `GET /api/chats/:id/chronicle/failures` — raw failure list.
- `GET/PUT /api/chronicle/config` — Chronicle config (`memory_config.chronicle`).

## UI

- Settings → Memory & tracking → Chronicle exposes extraction/clock/budget/
  retrieval/profile/embedding/prompt knobs.
- Chat drawer → Chronicle tab shows story time, timeline grouped by story day,
  search/filter, inline edit/delete, recap-window regeneration, dossiers, and
  failures.
- The temporary rebuild panel shows cost/time estimates, progress, pause/resume/
  cancel, delete-all-data, and failure inspection. It is isolated under
  `packages/web/src/features/chronicle/` for later removal.

## Export / import

Chronicle data is intentionally not auto-migrated or auto-converted from
existing chats, and the SillyTavern chat JSONL export stays the source
transcript only. To move memory to another chat, use the manual rebuild panel
after importing the transcript; existing `summaries` export/import is unchanged.
