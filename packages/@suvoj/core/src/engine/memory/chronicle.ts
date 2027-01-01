/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Repositories } from "../../repositories";
import type { ChronicleConfig } from "../../schema/chronicle";
import { chronicleConfigSchema } from "../../schema/chronicle";
import type { Message } from "../../schema/messages";

export {
  chronicleConfigSchema,
  DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT,
  DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT,
  DEFAULT_CHRONICLE_HEAD_TEMPLATE,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_QUERY_INSTRUCTION,
} from "../../schema/chronicle";

import { isNearDuplicate, normalizeText } from "../../chronicle/dedupe";
import { formatDossierLine, formatEventLine, renderHeadBlock } from "../../chronicle/prompt";
import {
  buildRetrievalQuery,
  dedupeAndSort,
  dossierQualifies,
  eventQualifies,
  scoreDossier,
  scoreEvent,
} from "../../chronicle/retrieval";
import { chronicleThreads, projectThreadState } from "../../chronicle/threads";
import {
  relativeAgeLabel,
  renderCurrentStoryTimeLine,
  resolveStoryTime,
} from "../../chronicle/time";
import { defaultVectorIndex, type VectorEntry } from "../../chronicle/vector";
import { countTokens, trimToBudget } from "../tokens";
import type { MemoryResult, MemoryStrategy } from "./index";

/**
 * Built-in strategy #3 — `chronicle` (Chronicle memory).
 *
 * Time-aware, structured, retrieval-driven long-term memory. Background
 * extraction (server-owned) stores prose recap windows, atomic events and
 * persistent dossiers. During prompt assembly:
 *
 * - Short chats / chats under the token-based live budget are untouched: the
 *   full history renders verbatim and NO memory block is injected.
 * - Over the live budget, keep a contiguous verbatim suffix regardless of
 *   extraction coverage. A STABLE HEAD block of strictly older recaps renders
 *   before the live conversation, preserving provider prefix caching.
 * - A DYNAMIC TAIL block renders after the live conversation: CURRENT STORY
 *   TIME plus retrieved old events/dossiers with story-relative ages and an
 *   optional bounded raw-message fallback. Everything volatile stays in the
 *   tail, so per-turn cache misses are confined to it.
 * - The memory block has its own token cap. When over budget, retrieved
 *   events drop first, then dossiers, then raw fallback, then the head block
 *   shrinks — live conversation is trimmed last.
 */

const MESSAGE_OVERHEAD_TOKENS = 4;

function messageTokens(message: Message): number {
  return countTokens(message.content) + MESSAGE_OVERHEAD_TOKENS;
}

interface HeadRecapView {
  id: string;
  seq_from: number;
  seq_to: number;
  time_label: string | null;
  time_gap: string | null;
  recap: string;
}

interface MemoryComponents {
  headRecaps: HeadRecapView[];
  headText: string;
  headTokens: number;
  eventLines: string[];
  dossierLines: string[];
  rawText: string | null;
  currentTimeLine: string | null;
}

function eventsBlock(lines: ReadonlyArray<string>): string {
  if (lines.length === 0) {
    return "";
  }
  return `PAST EVENTS (older events only — not the current scene):\n${lines.join("\n")}`;
}

function dossiersBlock(lines: ReadonlyArray<string>): string {
  if (lines.length === 0) {
    return "";
  }
  return `DOSSIERS (persistent facts from earlier in the story):\n${lines.join("\n")}`;
}

function rawBlock(lines: ReadonlyArray<string>): string | null {
  if (lines.length === 0) {
    return null;
  }
  return `RAW EXCERPTS FROM OLDER MESSAGES (past context only):\n${lines.join("\n")}`;
}

function recomputeHead(components: MemoryComponents, config: ChronicleConfig): void {
  components.headText = renderHeadBlock(components.headRecaps, config);
  components.headTokens = components.headText === "" ? 0 : countTokens(components.headText);
}

/**
 * Drops the lowest-priority memory piece (events → dossiers → raw → head →
 * current time line). Returns false when nothing remains to drop.
 */
function dropLowestMemoryPiece(components: MemoryComponents, config: ChronicleConfig): boolean {
  if (components.eventLines.length > 0) {
    components.eventLines.pop();
    return true;
  }
  if (components.dossierLines.length > 0) {
    components.dossierLines.pop();
    return true;
  }
  if (components.rawText !== null) {
    components.rawText = null;
    return true;
  }
  if (components.headRecaps.length > 0) {
    components.headRecaps.shift();
    recomputeHead(components, config);
    return true;
  }
  if (components.currentTimeLine !== null) {
    components.currentTimeLine = null;
    return true;
  }
  return false;
}

function buildTailText(components: MemoryComponents): string {
  const parts: string[] = [];
  if (components.currentTimeLine) {
    parts.push(components.currentTimeLine);
  }
  if (components.eventLines.length > 0) {
    parts.push(eventsBlock(components.eventLines));
  }
  if (components.dossierLines.length > 0) {
    parts.push(dossiersBlock(components.dossierLines));
  }
  if (components.rawText) {
    parts.push(components.rawText);
  }
  return parts.join("\n\n");
}

/** Reads the latest tracker snapshot's scene hints for the retrieval query. */
function trackerScene(
  repos: Repositories,
  chatId: string,
  currentSeq: number,
): { location: string | null; cast: string[] } {
  const snapshots = repos.trackers.listWithMessageSeq(chatId);
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const entry = snapshots[i];
    if (!entry || entry.seq > currentSeq) {
      continue;
    }
    const data = entry.snapshot.data;
    const location =
      typeof data.location === "string" && data.location.trim() !== ""
        ? data.location.trim()
        : null;
    const cast: string[] = [];
    if (Array.isArray(data.characters)) {
      for (const character of data.characters) {
        if (
          typeof character === "object" &&
          character !== null &&
          typeof (character as { name?: unknown }).name === "string"
        ) {
          cast.push((character as { name: string }).name);
        }
      }
    }
    if (Array.isArray(data.knownCast)) {
      for (const name of data.knownCast) {
        if (typeof name === "string") {
          cast.push(name);
        }
      }
    }
    if (location !== null || cast.length > 0) {
      return { location, cast };
    }
  }
  return { location: null, cast: [] };
}

function selectHeadRecaps(
  recaps: ReadonlyArray<HeadRecapView>,
  config: ChronicleConfig,
  headTokenBudget: number,
): HeadRecapView[] {
  if (recaps.length === 0 || headTokenBudget <= 0) {
    return [];
  }
  // Batched head refresh: only windows in completed batches enter the stable
  // head block, so adding a window within a batch never changes the cached
  // prefix. With the default batch size 1 every window is eligible. While
  // fewer than `batch` windows exist there is no completed batch yet, but
  // hiding covered messages without ANY head recap would silently drop them —
  // include the partial first batch until the first refresh boundary.
  const batch = config.head_refresh_windows;
  const eligibleCount =
    batch <= 1
      ? recaps.length
      : recaps.length < batch
        ? recaps.length
        : Math.floor(recaps.length / batch) * batch;
  const eligible = recaps.slice(0, eligibleCount);
  // Show the newest windows that fit the head budget (chronological output).
  const chosen: typeof eligible = [];
  let used = 0;
  for (let i = eligible.length - 1; i >= 0; i--) {
    const recap = eligible[i];
    if (!recap) {
      continue;
    }
    const label = recap.time_label?.trim() || "time unknown";
    const gap = recap.time_gap?.trim() ? ` (${recap.time_gap.trim()})` : "";
    const line = `[${label}${gap} | messages ${recap.seq_from}-${recap.seq_to}] ${recap.recap.trim()}`;
    const cost = countTokens(line) + 2;
    if (chosen.length > 0 && used + cost > headTokenBudget) {
      break;
    }
    chosen.push(recap);
    used += cost;
  }
  chosen.reverse();
  return chosen;
}

async function buildMemoryComponents(
  history: ReadonlyArray<Message>,
  liveStart: number,
  currentSeq: number,
  repos: Repositories,
  chatId: string,
  config: ChronicleConfig,
  memoryCap: number,
  embeddingModel: string,
  embedQueryFn?: (text: string) => Promise<Float32Array | null>,
): Promise<MemoryComponents> {
  // Filter before batching: windows still in live history must not trigger a
  // head refresh, even when the window straddles the live boundary.
  const windows = repos.chronicle.listRecaps(chatId);
  const recaps = windows.filter((recap) => recap.seq_to < liveStart);
  const events = repos.chronicle.listEvents(chatId);
  // A repayment in the live scene still closes an older retrieved debt.
  const allEvents = projectThreadState(events, chronicleThreads(events, windows, currentSeq));
  const allDossiers = repos.chronicle
    .listDossiers(chatId)
    .filter((dossier) => dossier.status === "active");
  const currentTime = resolveStoryTime(repos, chatId, currentSeq, config);
  const recentUser =
    [...history].reverse().find((message) => message.role === "user")?.content ?? "";
  const lastAssistant =
    [...history].reverse().find((message) => message.role === "assistant")?.content ?? "";
  const scene = trackerScene(repos, chatId, currentSeq);
  const query = buildRetrievalQuery({
    recentUser,
    lastAssistant,
    location: scene.location,
    cast: scene.cast,
  });
  let queryVector: Float32Array | null = null;
  if (embedQueryFn) {
    try {
      queryVector = await embedQueryFn(query.text);
    } catch {
      queryVector = null;
    }
  }

  // Stable head block: recent recaps, absolute labels only.
  const headBudget = Math.max(0, Math.floor(memoryCap * 0.5));
  const headRecaps = selectHeadRecaps(recaps, config, headBudget);
  const headById = new Map(headRecaps.map((recap) => [recap.id, normalizeText(recap.recap)]));
  const headText = renderHeadBlock(headRecaps, config);
  const headTokens = headText === "" ? 0 : countTokens(headText);

  const components: MemoryComponents = {
    headRecaps: [...headRecaps],
    headText,
    headTokens,
    eventLines: [],
    dossierLines: [],
    rawText: null,
    currentTimeLine: renderCurrentStoryTimeLine(currentTime),
  };
  let remaining = memoryCap - components.headTokens - countTokens(components.currentTimeLine ?? "");
  if (remaining < 0) {
    remaining = 0;
  }

  const ftsEvents = repos.chronicle.searchEventsFts(chatId, query.text, 100);
  const ftsDossiers = repos.chronicle.searchDossiersFts(chatId, query.text, 50);
  const bm25Events = new Map(ftsEvents.map((hit) => [hit.event.id, hit.score]));
  const bm25Dossiers = new Map(ftsDossiers.map((hit) => [hit.dossier.id, hit.score]));

  let denseEvents = new Map<string, number>();
  let denseDossiers = new Map<string, number>();
  if (queryVector) {
    const dim = queryVector.length;
    const eventVectors: VectorEntry[] = repos.chronicle
      .listEventVectors(chatId, embeddingModel, dim)
      .map((row) => ({ id: row.id, vector: row.vector }));
    const dossierVectors: VectorEntry[] = repos.chronicle
      .listDossierVectors(chatId, embeddingModel, dim)
      .map((row) => ({ id: row.id, vector: row.vector }));
    denseEvents = defaultVectorIndex.similarities(queryVector, eventVectors);
    denseDossiers = defaultVectorIndex.similarities(queryVector, dossierVectors);
  }

  const scoredEvents = allEvents
    .filter((event) => event.seq_to < liveStart)
    .map((event) =>
      scoreEvent(event, query, {
        dense: denseEvents.get(event.id) ?? 0,
        bm25: bm25Events.get(event.id),
        currentSeq,
        currentTimeLabel: currentTime.label,
        config,
      }),
    )
    .filter((scored) => eventQualifies(scored, config))
    .filter(({ event }) => {
      // A recap can omit the very detail the query needs. Suppress restatements
      // before top-k, but retain novel evidence even for a repeated summary.
      const recap = event.window_id && headById.get(event.window_id);
      if (!recap) return true;
      return [event.summary, ...event.quotes.slice(0, 2), ...event.open_threads].some((text) => {
        const detail = normalizeText(text);
        return (
          detail !== "" && !` ${recap} `.includes(` ${detail} `) && !isNearDuplicate(recap, detail)
        );
      });
    })
    .map((scored) => ({
      id: scored.event.id,
      score: scored.score,
      text: scored.event.summary,
      event: scored.event,
    }));

  const dedupedEvents = dedupeAndSort(scoredEvents).slice(0, config.retrieval_top_k);

  const scoredDossiers = allDossiers
    .map((dossier) =>
      scoreDossier(dossier, query, {
        dense: denseDossiers.get(dossier.id) ?? 0,
        bm25: bm25Dossiers.get(dossier.id),
        currentSeq,
        currentTimeLabel: currentTime.label,
        config,
      }),
    )
    .filter((scored) => dossierQualifies(scored, config))
    .map((scored) => ({
      id: scored.dossier.id,
      score: scored.score,
      text: `${scored.dossier.name} ${scored.dossier.summary} ${scored.dossier.facts
        .filter((fact) => fact.status === "active")
        .map((fact) => fact.fact)
        .join(" ")}`,
      dossier: scored.dossier,
    }));

  const dedupedDossiers = dedupeAndSort(scoredDossiers).slice(0, config.retrieval_top_k);

  const selectedEventSeqs: number[] = [];
  for (const item of dedupedEvents) {
    const line = formatEventLine(
      {
        time_label: item.event.time_label,
        time_gap: item.event.time_gap,
        summary: item.event.summary,
        characters: item.event.characters,
        locations: item.event.locations,
        importance: item.event.importance,
        should_persist: item.event.should_persist,
        open_threads: item.event.open_threads,
        quotes: item.event.quotes,
      },
      relativeAgeLabel(currentTime.label, item.event.time_label),
    );
    const cost = countTokens(line) + 1;
    if (cost > remaining) {
      continue;
    }
    components.eventLines.push(line);
    selectedEventSeqs.push(item.event.seq_to);
    remaining -= cost;
  }

  for (const item of dedupedDossiers) {
    const line = formatDossierLine(
      {
        kind: item.dossier.kind,
        name: item.dossier.name,
        aliases: item.dossier.aliases,
        summary: item.dossier.summary,
        facts: item.dossier.facts,
      },
      item.dossier.last_seen_time
        ? relativeAgeLabel(currentTime.label, item.dossier.last_seen_time)
        : null,
    );
    const cost = countTokens(line) + 1;
    if (cost > remaining) {
      continue;
    }
    components.dossierLines.push(line);
    remaining -= cost;
  }

  // Bounded raw fallback when structured events are thin or missing.
  if (
    config.raw_fallback_enabled &&
    config.raw_fallback_max_messages > 0 &&
    components.eventLines.length < config.raw_fallback_threshold &&
    remaining > 0
  ) {
    const hidden = history.filter((message) => message.seq < liveStart);
    if (hidden.length > 0) {
      const center =
        selectedEventSeqs[0] ??
        dedupedDossiers[0]?.dossier.last_seen_seq ??
        hidden[hidden.length - 1]?.seq ??
        currentSeq;
      const sorted = [...hidden].sort(
        (a, b) => Math.abs(a.seq - center) - Math.abs(b.seq - center) || a.seq - b.seq,
      );
      const chosen = sorted
        .slice(0, config.raw_fallback_max_messages)
        .sort((a, b) => a.seq - b.seq);
      const rawLines: string[] = [];
      let rawUsed = countTokens("RAW EXCERPTS FROM OLDER MESSAGES (past context only):\n");
      for (const message of chosen) {
        const speaker = message.name ?? message.role;
        const line = `#${message.seq} ${speaker}: ${message.content}`;
        const cost = countTokens(line) + 1;
        if (rawUsed + cost > remaining) {
          const left = remaining - rawUsed;
          if (left > 16 && rawLines.length === 0) {
            rawLines.push(trimToBudget(line, left));
          }
          break;
        }
        rawLines.push(line);
        rawUsed += cost;
      }
      const text = rawBlock(rawLines);
      if (text) {
        components.rawText = text;
      }
    }
  }

  return components;
}

export const chronicleStrategy: MemoryStrategy = {
  id: "chronicle",
  name: "Chronicle",
  configSchema: chronicleConfigSchema,
  apply: async (history, budget, ctx) => {
    const config = chronicleConfigSchema.parse(ctx.config);
    if (history.length === 0) {
      return { history: [] };
    }
    const repos = ctx.repos;
    // In auto mode reserve room for memory without letting a large memory cap
    // starve the live conversation on small contexts.
    const reserve = repos ? Math.min(config.memory_budget_tokens, Math.floor(budget / 2)) : 0;
    const liveBudget =
      config.live_budget_tokens > 0
        ? Math.min(config.live_budget_tokens, budget)
        : budget - reserve;

    // Protect the longest contiguous suffix first. Extraction can run right up
    // to the current turn; neither recaps nor retrieval may evict those turns.
    // As with trim, always retain the newest message even if oversized.
    let start = history.length;
    let liveTokens = 0;
    while (start > 0) {
      const message = history[start - 1];
      if (!message) break;
      const cost = messageTokens(message);
      if (start < history.length && liveTokens + cost > liveBudget) break;
      liveTokens += cost;
      start--;
    }
    const keptLive = history.slice(start);
    const result: MemoryResult = { history: keptLive };
    const memoryCap = Math.min(config.memory_budget_tokens, budget - liveTokens);
    if (!repos || start === 0 || memoryCap <= 0) return result;

    const currentSeq = history[history.length - 1]?.seq ?? 1;
    const components = await buildMemoryComponents(
      history,
      keptLive[0]?.seq ?? currentSeq,
      currentSeq,
      repos,
      ctx.chatId,
      config,
      memoryCap,
      ctx.embeddingModel ?? config.embedding_model,
      ctx.embedQueryFn,
    );

    // Headers, separators and custom templates can push the final rendering
    // over the estimate. Shrink memory only, never the protected suffix.
    let tailText = buildTailText(components);
    while (components.headTokens + countTokens(tailText) > memoryCap) {
      if (!dropLowestMemoryPiece(components, config)) break;
      tailText = buildTailText(components);
    }
    if (components.headText !== "" && components.headRecaps.length > 0) {
      result.summary = {
        seqFrom: Math.min(...components.headRecaps.map((recap) => recap.seq_from)),
        seqTo: Math.max(...components.headRecaps.map((recap) => recap.seq_to)),
        text: components.headText,
      };
    }
    if (tailText !== "") {
      result.tail = {
        seqFrom: keptLive[0]?.seq ?? history[history.length - 1]?.seq ?? 1,
        seqTo: keptLive[keptLive.length - 1]?.seq ?? history[history.length - 1]?.seq ?? 1,
        text: tailText,
      };
    }
    return result;
  },
};
