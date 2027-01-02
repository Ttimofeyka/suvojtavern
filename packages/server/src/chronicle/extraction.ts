/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  type ChronicleConfig,
  type ChronicleEventInput,
  type ChronicleRecap,
  type ChronicleWindowCommitResult,
  chronicleConfigSchema,
  chronicleThreads,
  engine,
  eventContentHash,
  extractionErrorMessage,
  type Message,
  nextSoftClock,
  normalizeExtractedEvents,
  type Profile,
  parseExtractionResult,
  renderExtractionPrompt,
  resolveWindowTime,
  threadContext,
} from "@suvoj/core";
import type { Endpoint } from "../gateway";
import { resolveEndpoint } from "../gateway";
import { resolveSummarizerProfile } from "../profiles";
import type { Gateway, Repos } from "../routes-deps";
import {
  dossierEmbeddingText,
  makeEmbedTextsFn,
  reembedChronicleVectors,
  resolveChronicleEmbedding,
} from "./embedding";
import { withChronicleChatLock } from "./lock";

/**
 * Chronicle background extraction service: window discovery over uncovered
 * messages, strict-JSON extraction with retries and failure recording,
 * transactional recap/event/dossier writes, and best-effort embeddings.
 */

export interface ChronicleWindow {
  seq_from: number;
  seq_to: number;
  messages: Message[];
}

/** Resolves the Chronicle strategy config exactly like generation would. */
export function chronicleConfigFor(repos: Repos, presetId?: string): ChronicleConfig {
  const preset = engine.loadPreset(repos, presetId);
  const memory = engine.resolveMemorySettings(repos, preset);
  return chronicleConfigSchema.parse(memory.strategy === "chronicle" ? memory.config : {});
}

function isCoveredByRecaps(
  recaps: ReadonlyArray<{ seq_from: number; seq_to: number }>,
  seq: number,
): boolean {
  return recaps.some((recap) => recap.seq_from <= seq && seq <= recap.seq_to);
}

/**
 * Uncovered message windows, oldest first. A position is covered iff a recap
 * row spans it; uncovered messages chunk into consecutive groups of
 * `extraction_window_size`. `fullOnly` (background mode) drops a trailing
 * partial chunk at the chat tail, while a reopened partial range in the
 * middle of an already-covered history is still extracted. `ignoreWarmup`
 * bypasses the `extract_min_messages` warmup (manual rebuild/regenerate).
 */
export function uncoveredChronicleWindows(
  repos: Repos,
  chatId: string,
  config: ChronicleConfig,
  opts?: { fullOnly?: boolean; ignoreWarmup?: boolean },
): ChronicleWindow[] {
  const history = repos.messages.listActive(chatId);
  if (history.length === 0) {
    return [];
  }
  if (!opts?.ignoreWarmup && history.length < config.extract_min_messages) {
    return [];
  }
  const recaps = repos.chronicle.listRecaps(chatId);
  const uncovered = history.filter((message) => !isCoveredByRecaps(recaps, message.seq));
  if (uncovered.length === 0) {
    return [];
  }
  const size = config.extraction_window_size;
  const windows: ChronicleWindow[] = [];
  let current: Message[] = [];
  const flush = (): void => {
    const first = current[0];
    const last = current[current.length - 1];
    if (first && last) {
      windows.push({ seq_from: first.seq, seq_to: last.seq, messages: current });
    }
    current = [];
  };
  for (const message of uncovered) {
    const previous = current[current.length - 1];
    if (previous) {
      if (current.length >= size) {
        flush();
      } else {
        // Do not span a covered recap range between two uncovered islands.
        const coveredBetween = recaps.some(
          (recap) => recap.seq_from <= message.seq - 1 && recap.seq_to >= previous.seq + 1,
        );
        if (coveredBetween) {
          flush();
        }
      }
    }
    current.push(message);
  }
  flush();
  if (opts?.fullOnly) {
    const lastWindow = windows[windows.length - 1];
    const tailSeq = history[history.length - 1]?.seq;
    if (lastWindow && lastWindow.messages.length < size && lastWindow.seq_to === tailSeq) {
      windows.pop();
    }
  }
  return windows;
}

/** True when a background pass has at least one full uncovered window. */
export function hasChronicleWork(
  repos: Repos,
  chatId: string,
  config: ChronicleConfig,
  opts?: { fullOnly?: boolean },
): boolean {
  return (
    uncoveredChronicleWindows(repos, chatId, config, {
      fullOnly: opts?.fullOnly ?? true,
    }).length > 0
  );
}

export interface ChronicleExtractionOpts {
  /** Memory LLM connection profile; omitted resolves the config's profile. */
  profile?: Profile | null;
  /** Upstream of `profile` (resolved by caller); omitted resolves lazily. */
  endpoint?: Endpoint;
  signal?: AbortSignal;
  /** Replace intersecting existing recap/events only AFTER extraction succeeds. */
  replace?: boolean;
}

export interface ChronicleEstimate {
  messages: number;
  uncovered_messages: number;
  windows: number;
  estimated_calls: number;
  estimated_tokens: number;
}

export interface ChronicleExtractionStatus {
  state: "up_to_date" | "catching_up" | "needs_repair" | "warming_up" | "waiting";
  latest_seq: number | null;
  last_processed_seq: number | null;
  covered_to: number | null;
  pending_windows: number;
  pending_messages: number;
  waiting_messages: number;
  warmup_remaining: number;
  failures: number;
  last_updated_at: string | null;
  window_size: number;
}

/**
 * User-facing summary of automatic background extraction: whether the chat
 * is caught up, catching up, waiting for warmup/next window, or has failures.
 * Mirrors the exact rules of the post-response pipeline (full windows only,
 * extract_min_messages warmup) so the panel never claims "up to date" while
 * the background still has work.
 */
export function chronicleExtractionStatus(
  repos: Repos,
  chatId: string,
  config: ChronicleConfig,
): ChronicleExtractionStatus {
  const history = repos.messages.listActive(chatId);
  const recaps = repos.chronicle.listRecaps(chatId);
  const failureCount = repos.chronicle.countFailures(chatId);
  const state = repos.chronicle.getState(chatId);
  const latestSeq = history[history.length - 1]?.seq ?? null;
  const coveredTo = recaps.length > 0 ? Math.max(...recaps.map((recap) => recap.seq_to)) : null;
  const pending = uncoveredChronicleWindows(repos, chatId, config, { fullOnly: true });
  const pendingMessages = pending.reduce((sum, window) => sum + window.messages.length, 0);
  const allUncovered = uncoveredChronicleWindows(repos, chatId, config, {
    fullOnly: false,
    ignoreWarmup: true,
  });
  const allUncoveredMessages = allUncovered.reduce(
    (sum, window) => sum + window.messages.length,
    0,
  );
  const waitingMessages = Math.max(0, allUncoveredMessages - pendingMessages);
  const warmupRemaining = Math.max(0, config.extract_min_messages - history.length);
  let extractionState: ChronicleExtractionStatus["state"];
  if (failureCount > 0) {
    extractionState = "needs_repair";
  } else if (pending.length > 0) {
    extractionState = "catching_up";
  } else if (history.length > 0 && warmupRemaining > 0) {
    extractionState = "warming_up";
  } else if (history.length > 0 && waitingMessages > 0) {
    extractionState = "waiting";
  } else {
    extractionState = "up_to_date";
  }
  let lastUpdated = "";
  for (const recap of recaps) {
    if (recap.updated_at > lastUpdated) {
      lastUpdated = recap.updated_at;
    }
  }
  return {
    state: extractionState,
    latest_seq: latestSeq,
    last_processed_seq: state?.last_processed_seq ?? coveredTo,
    covered_to: coveredTo,
    pending_windows: pending.length,
    pending_messages: pendingMessages,
    waiting_messages: waitingMessages,
    warmup_remaining: warmupRemaining,
    failures: failureCount,
    last_updated_at: lastUpdated || state?.updated_at || null,
    window_size: config.extraction_window_size,
  };
}

/** Cost/time estimate for the manual rebuild panel (no network call). */
export function estimateChronicleRebuild(
  repos: Repos,
  chatId: string,
  config: ChronicleConfig,
): ChronicleEstimate {
  const history = repos.messages.listActive(chatId);
  const windows = uncoveredChronicleWindows(repos, chatId, config, {
    fullOnly: false,
    ignoreWarmup: true,
  });
  const uncoveredMessages = windows.reduce((sum, window) => sum + window.messages.length, 0);
  const estimatedTokens = windows.reduce(
    (sum, window) =>
      sum +
      window.messages.reduce(
        (windowSum, message) => windowSum + engine.countTokens(message.content),
        0,
      ),
    0,
  );
  return {
    messages: history.length,
    uncovered_messages: uncoveredMessages,
    windows: windows.length,
    estimated_calls: windows.length,
    estimated_tokens: estimatedTokens,
  };
}

function extractionSampling(
  profile: Profile | null | undefined,
  config: ChronicleConfig,
): Record<string, unknown> {
  const sampling: Record<string, unknown> = {
    ...(profile?.sampling ?? {}),
    temperature: 0.2,
    // Chat Completions exposes one combined cap. Even profiles with effort
    // set to off may use models with mandatory reasoning (off omits the field).
    max_tokens: config.extraction_max_tokens + config.extraction_reasoning_tokens,
  };
  delete sampling.stream;
  return sampling;
}

/**
 * True when the window still matches the chat's current active transcript:
 * the chat exists and every message in the range has the same identity and
 * content that the extraction prompt saw. Used to reject a stale commit after
 * an edit/delete/swipe landed while the background LLM call was in flight.
 */
function windowIsCurrent(repos: Repos, chatId: string, window: ChronicleWindow): boolean {
  if (!repos.chats.get(chatId)) {
    return false;
  }
  const current = repos.messages
    .listActive(chatId)
    .filter((message) => message.seq >= window.seq_from && message.seq <= window.seq_to);
  if (current.length !== window.messages.length) {
    return false;
  }
  return current.every((message, index) => {
    const source = window.messages[index];
    return (
      source !== undefined &&
      message.id === source.id &&
      message.seq === source.seq &&
      message.role === source.role &&
      message.name === source.name &&
      message.content === source.content
    );
  });
}

/**
 * Extracts ONE window: calls the memory profile, retries malformed output,
 * records a failure after exhaustion without touching stored memory, embeds
 * events best-effort, and commits recap + events + dossier patches in one
 * transaction. Returns null on failure.
 */
export async function extractChronicleWindow(
  repos: Repos,
  gateway: Gateway,
  chatId: string,
  window: ChronicleWindow,
  config: ChronicleConfig,
  opts?: ChronicleExtractionOpts,
): Promise<ChronicleWindowCommitResult | null> {
  if (window.messages.length === 0) {
    return null;
  }
  const recaps = repos.chronicle.listRecaps(chatId);
  const previousRecap = recaps.filter((recap) => recap.seq_to < window.seq_from).at(-1) ?? null;
  const dossiers = repos.chronicle
    .listDossiers(chatId)
    .filter((dossier) => dossier.status === "active");
  const timeRange = resolveWindowTime(repos, chatId, window.seq_from, window.seq_to, config);
  const threads = chronicleThreads(repos.chronicle.listEvents(chatId), recaps, window.seq_from - 1);
  const prompt = renderExtractionPrompt(config, {
    threads: threadContext(threads, window.messages.map((m) => m.content).join("\n")),
    messages: window.messages.map((message) => ({
      seq: message.seq,
      role: message.role,
      name: message.name,
      content: message.content,
    })),
    timeFrom: timeRange.time_from,
    timeTo: timeRange.time_to,
    timeLabel: timeRange.time_label,
    timeGap: timeRange.time_gap,
    previousRecap: previousRecap?.recap ?? null,
    previousTimeLabel: previousRecap?.time_label ?? null,
    previousTimeGap: previousRecap?.time_gap ?? null,
    dossiers,
  });

  const profile =
    opts?.profile !== undefined ? opts.profile : resolveSummarizerProfile(repos, config.profile_id);
  let endpoint = opts?.endpoint;
  if (endpoint === undefined && profile) {
    try {
      endpoint = await resolveEndpoint(repos, profile);
    } catch {
      endpoint = undefined;
    }
  }
  const sampling = extractionSampling(profile, config);
  const attempts = 1 + config.retry_attempts;
  let parsed: ReturnType<typeof parseExtractionResult> | null = null;
  let lastRaw: string | null = null;
  let lastError = "Extraction failed";
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts?.signal?.aborted) {
      return null;
    }
    // A later transport failure must not be paired with an earlier attempt's output.
    lastRaw = null;
    let finishReason: string | undefined;
    let usage: Record<string, unknown> | undefined;
    try {
      const completion = await gateway.chatCompletion(
        [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        sampling,
        {
          model: profile?.model || undefined,
          endpoint,
          signal: opts?.signal,
        },
      );
      lastRaw = completion.content;
      finishReason = completion.finishReason;
      usage = completion.usage;
      if (!lastRaw.trim()) {
        throw new Error(
          completion.reasoning
            ? "The extraction model returned reasoning but no JSON answer. Try reducing reasoning effort."
            : "The extraction model returned an empty answer. Check the Chronicle connection profile and provider logs.",
        );
      }
      const result = parseExtractionResult(lastRaw);
      for (const update of result.thread_updates) {
        if (
          !threads.some((thread) => thread.id === update.thread_id) ||
          !window.messages.some((message) => message.seq === update.seq)
        ) {
          throw new Error("Thread change needs a known thread and an in-window message");
        }
      }
      parsed = result;
      break;
    } catch (err) {
      if (opts?.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        return null;
      }
      lastError = extractionErrorMessage(err);
      if (finishReason) lastError += ` (finish_reason: ${finishReason})`;
      if (finishReason === "length") {
        const details = usage?.completion_tokens_details as Record<string, unknown> | undefined;
        const reported =
          typeof usage?.completion_tokens === "number"
            ? `Provider reported ${usage.completion_tokens} completion tokens${typeof details?.reasoning_tokens === "number" ? ` (${details.reasoning_tokens} reasoning)` : ""}.`
            : "Provider did not report completion token usage.";
        lastError += ` Output truncated (requested ${sampling.max_tokens} tokens including reasoning; received ${lastRaw?.length ?? 0} answer characters). ${reported} Check the provider's output cap or rebuild with a smaller extraction window.`;
      }
    }
  }
  if (!parsed) {
    // A failed call for a window that was edited/deleted/swiped in flight is
    // stale too: do not record a failure for it (and never insert an orphan
    // failure row after the chat disappeared).
    if (opts?.signal?.aborted || !windowIsCurrent(repos, chatId, window)) {
      return null;
    }
    repos.chronicle.createFailure(chatId, {
      kind: "extraction",
      seq_from: window.seq_from,
      seq_to: window.seq_to,
      raw_output: lastRaw,
      error: lastError,
    });
    return null;
  }

  const allowedKinds = new Set(config.dossier_kinds);
  const dossierPatches = parsed.dossier_patches
    .filter((patch) => allowedKinds.has(patch.kind))
    .map((patch) => ({
      ...patch,
      // Never trust model-generated event IDs or references outside the
      // passage, including changes that only retire an older fact.
      operations: patch.operations.map((operation) => ({
        ...operation,
        source_seqs: operation.source_seqs.filter((seq) =>
          window.messages.some((m) => m.seq === seq),
        ),
        source_event_ids: [],
      })),
    }));
  const normalizedEvents = normalizeExtractedEvents(parsed.events, {
    seqFrom: window.seq_from,
    seqTo: window.seq_to,
    timeFrom: timeRange.time_from,
    timeTo: timeRange.time_to,
    timeLabel: timeRange.time_label,
    timeGap: timeRange.time_gap,
  });

  const embeddingCtx = resolveChronicleEmbedding(repos, config);
  const embedFn = makeEmbedTextsFn(repos, gateway, config, { signal: opts?.signal });
  let eventVectors: Array<Float32Array | null> = normalizedEvents.map(() => null);
  if (embedFn && normalizedEvents.length > 0) {
    eventVectors = await embedFn(
      normalizedEvents.map((event) => event.summary),
      { signal: opts?.signal },
    );
  }

  const eventInputs: ChronicleEventInput[] = normalizedEvents.map((event, index) => {
    const vector = eventVectors[index] ?? null;
    return {
      seq_from: Math.min(...event.source_seqs),
      seq_to: Math.max(...event.source_seqs),
      event_type: event.event_type,
      summary: event.summary,
      time_from: event.time_from ?? timeRange.time_from,
      time_to: event.time_to ?? timeRange.time_to,
      time_label: event.time_label ?? timeRange.time_label,
      time_gap: event.time_gap ?? timeRange.time_gap,
      characters: event.characters,
      locations: event.locations,
      items: event.items,
      concepts: event.concepts,
      cause: event.cause ?? null,
      result: event.result ?? null,
      importance: event.importance,
      should_persist: event.should_persist,
      open_threads: event.open_threads,
      keywords: event.keywords,
      quotes: event.quotes,
      embedding: vector,
      embedding_model: vector && embeddingCtx ? embeddingCtx.model : null,
      embedding_dim: vector ? vector.length : null,
      content_hash: eventContentHash(event.event_type, event.summary),
    };
  });

  if (opts?.signal?.aborted || !windowIsCurrent(repos, chatId, window)) {
    return null;
  }

  const state = repos.chronicle.getState(chatId);
  // Re-extracting an older window must not rewind the persisted soft clock.
  const storedSoftSeq = state?.soft_clock?.last_seq;
  const advanceSoftClock = typeof storedSoftSeq !== "number" || window.seq_to >= storedSoftSeq;
  const softClock = advanceSoftClock
    ? nextSoftClock(window.seq_to, config, state, timeRange.to.label, timeRange.to.confidence, {
        repos,
        chatId,
      })
    : undefined;
  const lastProcessed =
    state?.last_processed_seq === null || state?.last_processed_seq === undefined
      ? window.seq_to
      : Math.max(state.last_processed_seq, window.seq_to);

  // Re-check right before the synchronous commit: edits/deletes/swipes or a
  // clear-all may have landed while the LLM/embedding calls were in flight.
  // The check and commit have no await between them, so no invalidation can
  // interleave; a changed window stays uncovered for the next pass.
  if (opts?.signal?.aborted || !windowIsCurrent(repos, chatId, window)) {
    return null;
  }
  const committed = repos.chronicle.commitWindow(chatId, {
    seq_from: window.seq_from,
    seq_to: window.seq_to,
    recap: {
      recap: parsed.recap,
      time_from: timeRange.time_from,
      time_to: timeRange.time_to,
      time_label: timeRange.time_label,
      time_gap: timeRange.time_gap,
      tokens: engine.countTokens(parsed.recap),
    },
    events: eventInputs,
    threadUpdates: parsed.thread_updates,
    dossierPatches,
    soft_clock: softClock,
    last_processed_seq: lastProcessed,
    replace: opts?.replace ?? false,
  });

  // Dossier embeddings are best-effort after the transactional commit; the
  // rows stay searchable via FTS even when the embedding service is down.
  if (embedFn && committed.dossiers.length > 0) {
    const vectors = await embedFn(committed.dossiers.map(dossierEmbeddingText), {
      signal: opts?.signal,
    });
    for (let i = 0; i < committed.dossiers.length; i++) {
      const dossier = committed.dossiers[i];
      const vector = vectors[i];
      if (!dossier || !vector || !embeddingCtx) {
        continue;
      }
      const current = repos.chronicle.getDossier(dossier.id);
      if (!current || dossierEmbeddingText(current) !== dossierEmbeddingText(dossier)) {
        continue;
      }
      repos.chronicle.setDossierEmbedding(dossier.id, vector, embeddingCtx.model, vector.length);
    }
  }
  return committed;
}

/**
 * Processes pending full windows oldest-first (capped per call). Stops on the
 * first failure so a broken upstream does not burst; the next background pass
 * retries. Re-embeds stale vectors best-effort after progress.
 */
export async function processChroniclePending(
  repos: Repos,
  gateway: Gateway,
  chatId: string,
  config: ChronicleConfig,
  opts?: ChronicleExtractionOpts & { fullOnly?: boolean; ignoreWarmup?: boolean },
): Promise<ChronicleRecap[]> {
  return withChronicleChatLock(chatId, async () => {
    const windows = uncoveredChronicleWindows(repos, chatId, config, {
      fullOnly: opts?.fullOnly ?? true,
      ignoreWarmup: opts?.ignoreWarmup,
    }).slice(0, config.max_windows_per_run);
    if (windows.length === 0) {
      return [];
    }
    const created: ChronicleRecap[] = [];
    let profile = opts?.profile;
    let endpoint = opts?.endpoint;
    for (const window of windows) {
      if (opts?.signal?.aborted) {
        break;
      }
      if (profile === undefined) {
        profile = resolveSummarizerProfile(repos, config.profile_id);
      }
      if (endpoint === undefined && profile) {
        try {
          endpoint = await resolveEndpoint(repos, profile);
        } catch {
          endpoint = undefined;
        }
      }
      const result = await extractChronicleWindow(repos, gateway, chatId, window, config, {
        profile,
        endpoint,
        signal: opts?.signal,
        replace: false,
      });
      if (!result) {
        break;
      }
      created.push(result.recap);
    }
    if (created.length > 0) {
      try {
        await reembedChronicleVectors(repos, gateway, chatId, config, {
          signal: opts?.signal,
          limit: 50,
        });
      } catch {
        // Embedding refresh is best-effort background work.
      }
    }
    return created;
  });
}

/** Regenerates one exact message range, replacing intersecting windows only after success. */
export async function regenerateChronicleWindow(
  repos: Repos,
  gateway: Gateway,
  chatId: string,
  config: ChronicleConfig,
  range: { seq_from: number; seq_to: number },
  opts?: ChronicleExtractionOpts,
): Promise<ChronicleWindowCommitResult | null> {
  return withChronicleChatLock(chatId, async () => {
    // A regenerated range that overlaps existing recap windows replaces those
    // whole windows; widen to their bounds so coverage outside the requested
    // range is never dropped.
    let seqFrom = range.seq_from;
    let seqTo = range.seq_to;
    for (const recap of repos.chronicle.listIntersectingRecaps(chatId, [
      range.seq_from,
      range.seq_to,
    ])) {
      seqFrom = Math.min(seqFrom, recap.seq_from);
      seqTo = Math.max(seqTo, recap.seq_to);
    }
    const messages = repos.messages
      .listActive(chatId)
      .filter((message) => message.seq >= seqFrom && message.seq <= seqTo);
    if (messages.length === 0) {
      return null;
    }
    const first = messages[0];
    const last = messages[messages.length - 1];
    if (!first || !last) {
      return null;
    }
    return extractChronicleWindow(
      repos,
      gateway,
      chatId,
      { seq_from: first.seq, seq_to: last.seq, messages },
      config,
      { ...opts, replace: true },
    );
  });
}
