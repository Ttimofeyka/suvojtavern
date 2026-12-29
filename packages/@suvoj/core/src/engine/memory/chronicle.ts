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

import { formatDossierLine, formatEventLine, renderHeadBlock } from "../../chronicle/prompt";
import {
  buildRetrievalQuery,
  dedupeAndSort,
  dossierQualifies,
  eventQualifies,
  scoreDossier,
  scoreEvent,
} from "../../chronicle/retrieval";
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
 * - Over the live budget, messages covered by recap windows are hidden and a
 *   STABLE HEAD block (recent recaps, absolute story labels only) renders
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
  /** Recap window id per eventLines entry (null for manual/orphan events). */
  eventWindowIds: Array<string | null>;
  eventsTokens: number;
  dossierLines: string[];
  dossiersTokens: number;
  rawText: string | null;
  /** Message seqs represented by the raw fallback excerpt. */
  rawSeqs: number[];
  rawTokens: number;
  currentTimeLine: string | null;
  currentTimeTokens: number;
}

function tokensOfBlock(text: string): number {
  return text === "" ? 0 : countTokens(text);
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

function recomputeEvents(components: MemoryComponents): void {
  components.eventsTokens = tokensOfBlock(eventsBlock(components.eventLines));
}

function recomputeDossiers(components: MemoryComponents): void {
  components.dossiersTokens = tokensOfBlock(dossiersBlock(components.dossierLines));
}

function memoryTokensOf(components: MemoryComponents): number {
  return (
    components.headTokens +
    components.eventsTokens +
    components.dossiersTokens +
    components.rawTokens +
    components.currentTimeTokens
  );
}

/**
 * Drops the lowest-priority memory piece (events → dossiers → raw → head →
 * current time line). Returns false when nothing remains to drop.
 */
function dropLowestMemoryPiece(components: MemoryComponents, config: ChronicleConfig): boolean {
  if (components.eventLines.length > 0) {
    components.eventLines.pop();
    components.eventWindowIds.pop();
    recomputeEvents(components);
    return true;
  }
  if (components.dossierLines.length > 0) {
    components.dossierLines.pop();
    recomputeDossiers(components);
    return true;
  }
  if (components.rawText !== null) {
    components.rawText = null;
    components.rawSeqs = [];
    components.rawTokens = 0;
    return true;
  }
  if (components.headRecaps.length > 0) {
    components.headRecaps.shift();
    recomputeHead(components, config);
    return true;
  }
  if (components.currentTimeLine !== null) {
    components.currentTimeLine = null;
    components.currentTimeTokens = 0;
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

function trimHistoryToBudget(
  history: ReadonlyArray<Message>,
  budget: number,
  floor = 1,
): Message[] {
  if (history.length === 0) {
    return [];
  }
  const costs = history.map(messageTokens);
  let total = costs.reduce((sum, value) => sum + value, 0);
  let start = 0;
  const maxDrop = Math.max(0, history.length - Math.max(1, floor));
  while (total > budget && start < maxDrop) {
    total -= costs[start] ?? 0;
    start += 1;
  }
  return history.slice(start);
}

async function buildMemoryComponents(
  history: ReadonlyArray<Message>,
  live: ReadonlyArray<Message>,
  currentSeq: number,
  repos: Repositories,
  chatId: string,
  config: ChronicleConfig,
  memoryCap: number,
  embeddingModel: string,
  embedQueryFn?: (text: string) => Promise<Float32Array | null>,
): Promise<{ components: MemoryComponents; selectedEventSeqs: number[] }> {
  const recaps = repos.chronicle.listRecaps(chatId);
  const allEvents = repos.chronicle.listEvents(chatId);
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
  const headIds = new Set(headRecaps.map((recap) => recap.id));
  const headText = renderHeadBlock(headRecaps, config);
  const headTokens = headText === "" ? 0 : countTokens(headText);

  const components: MemoryComponents = {
    headRecaps: [...headRecaps],
    headText,
    headTokens,
    eventLines: [],
    eventWindowIds: [],
    eventsTokens: 0,
    dossierLines: [],
    dossiersTokens: 0,
    rawText: null,
    rawSeqs: [],
    rawTokens: 0,
    currentTimeLine: renderCurrentStoryTimeLine(currentTime),
    currentTimeTokens: countTokens(renderCurrentStoryTimeLine(currentTime)),
  };
  let remaining = memoryCap - components.headTokens - components.currentTimeTokens;
  if (remaining < 0) {
    remaining = 0;
  }

  // Retrieval candidates: exclude events in the head windows and events
  // touching the live window.
  const liveSeqs = new Set(live.map((message) => message.seq));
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
    .filter((event) => {
      if (event.window_id && headIds.has(event.window_id)) {
        return false;
      }
      for (let seq = event.seq_from; seq <= event.seq_to; seq++) {
        if (liveSeqs.has(seq)) {
          return false;
        }
      }
      return true;
    })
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
    components.eventWindowIds.push(item.event.window_id);
    selectedEventSeqs.push(item.event.seq_to);
    remaining -= cost;
    components.eventsTokens = tokensOfBlock(eventsBlock(components.eventLines));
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
    components.dossiersTokens = tokensOfBlock(dossiersBlock(components.dossierLines));
  }

  // Bounded raw fallback when structured events are thin or missing.
  if (
    config.raw_fallback_enabled &&
    config.raw_fallback_max_messages > 0 &&
    components.eventLines.length < config.raw_fallback_threshold &&
    remaining > 0
  ) {
    const hidden = history.filter((message) => !liveSeqs.has(message.seq));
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
      const rawSeqs: number[] = [];
      let rawUsed = countTokens("RAW EXCERPTS FROM OLDER MESSAGES (past context only):\n");
      for (const message of chosen) {
        const speaker = message.name ?? message.role;
        const line = `#${message.seq} ${speaker}: ${message.content}`;
        const cost = countTokens(line) + 1;
        if (rawUsed + cost > remaining) {
          const left = remaining - rawUsed;
          if (left > 16 && rawLines.length === 0) {
            rawLines.push(trimToBudget(line, left));
            rawSeqs.push(message.seq);
          }
          break;
        }
        rawLines.push(line);
        rawSeqs.push(message.seq);
        rawUsed += cost;
      }
      const text = rawBlock(rawLines);
      if (text) {
        components.rawText = text;
        components.rawSeqs = rawSeqs;
        components.rawTokens = countTokens(text);
      }
    }
  }

  return { components, selectedEventSeqs };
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
    const costs = history.map(messageTokens);
    const totalHistoryTokens = costs.reduce((sum, value) => sum + value, 0);

    let memoryCap = Math.min(config.memory_budget_tokens, Math.max(0, budget));
    let liveBudget =
      config.live_budget_tokens > 0
        ? Math.min(config.live_budget_tokens, Math.max(0, budget))
        : Math.max(0, budget - memoryCap);
    if (config.live_budget_tokens === 0 && liveBudget === 0 && budget > 0) {
      // A budget smaller than the memory cap has no room for memory: give
      // the whole budget to live history instead of trimming everything.
      liveBudget = budget;
      memoryCap = 0;
    }

    // Short chat / under live budget: prompt behavior is completely
    // unchanged — all messages verbatim, no memory block.
    if (totalHistoryTokens <= liveBudget) {
      return { history: [...history] };
    }

    const repos = ctx.repos;
    if (!repos) {
      return { history: trimHistoryToBudget(history, liveBudget) };
    }

    const chatId = ctx.chatId;
    const recaps = repos.chronicle.listRecaps(chatId);
    const isCovered = (seq: number): boolean =>
      recaps.some((recap) => recap.seq_from <= seq && seq <= recap.seq_to);
    const live = history.filter((message) => !isCovered(message.seq));
    const liveCosts = live.map(messageTokens);
    const liveTokens = liveCosts.reduce((sum, value) => sum + value, 0);

    if (memoryCap === 0) {
      // Memory cap disabled: still hide covered messages? Without a memory
      // block that would drop information silently, so trim the raw history
      // instead — the caller opted out of injected memory.
      return { history: trimHistoryToBudget(history, liveBudget) };
    }

    const currentSeq = history[history.length - 1]?.seq ?? 1;
    const embeddingModel = ctx.embeddingModel ?? config.embedding_model;

    const { components } = await buildMemoryComponents(
      history,
      live,
      currentSeq,
      repos,
      chatId,
      config,
      memoryCap,
      embeddingModel,
      ctx.embedQueryFn,
    );

    // Overflow order: drop lowest-scored retrieved events → dossiers → raw
    // fallback → shrink the stable head block → only then trim live chat.
    // A live window over its own budget is trimmed in the last-resort step
    // below; it is NOT a reason to discard memory, because dropping memory
    // can never reduce `liveTokens`.
    while (
      memoryTokensOf(components) > 0 &&
      (memoryTokensOf(components) > memoryCap || liveTokens + memoryTokensOf(components) > budget)
    ) {
      if (!dropLowestMemoryPiece(components, config)) {
        break;
      }
    }

    // Coverage invariant: never hide a message unless its recap window is
    // actually represented in the prompt (head recap, a rendered event from
    // that window, or a raw excerpt containing it). Overflow can drop the
    // head block or batching can leave a window out of the head; messages of
    // unrepresented windows return to the live history instead of vanishing.
    const representedRecapIds = new Set<string>();
    for (const recap of components.headRecaps) {
      representedRecapIds.add(recap.id);
    }
    for (const windowId of components.eventWindowIds) {
      if (windowId) {
        representedRecapIds.add(windowId);
      }
    }
    for (const seq of components.rawSeqs) {
      const recap = recaps.find((row) => row.seq_from <= seq && seq <= row.seq_to);
      if (recap) {
        representedRecapIds.add(recap.id);
      }
    }
    const finalLive = history.filter(
      (message) =>
        !recaps.some(
          (recap) =>
            representedRecapIds.has(recap.id) &&
            recap.seq_from <= message.seq &&
            message.seq <= recap.seq_to,
        ),
    );
    const finalLiveCosts = finalLive.map(messageTokens);
    const finalLiveTokens = finalLiveCosts.reduce((sum, value) => sum + value, 0);

    // Last resort: trim oldest live messages until the live window fits its
    // token budget and the remaining memory fits the overall prompt budget.
    const memoryTokens = memoryTokensOf(components);
    const allowedLive = Math.max(0, Math.min(liveBudget, budget - memoryTokens));
    let start = 0;
    let keptLiveTokens = finalLiveTokens;
    // Keep at least the newest live message: trimming the entire live window
    // would drop the current turn from the prompt.
    const maxDrop = Math.max(0, finalLive.length - 1);
    while (start < maxDrop && keptLiveTokens > allowedLive) {
      keptLiveTokens -= finalLiveCosts[start] ?? 0;
      start += 1;
    }
    const keptLive = start === 0 ? finalLive : finalLive.slice(start);

    const tailText = buildTailText(components);
    const result: MemoryResult = { history: keptLive };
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
