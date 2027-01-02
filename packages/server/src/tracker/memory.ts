/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  type ChronicleDossier,
  chronicle,
  chronicleConfigSchema,
  engine,
  type TrackerConfig,
} from "@suvoj/core";
import { effectiveEmbeddingModel, makeQueryEmbedFn } from "../chronicle/embedding";
import type { RouteDeps } from "../routes-deps";

// Dossiers are mutable, unlike recap windows. Never render today's summary or
// aliases for an older target. Only individually dated facts can survive that
// cut, including a fact whose retirement demonstrably happened later.
function throughTarget(dossier: ChronicleDossier, target: number, historical: boolean) {
  if (dossier.status !== "active" || (dossier.first_seen_seq ?? 0) > target) return null;
  const redact = (dossier.last_seen_seq ?? (historical ? Infinity : target)) > target;
  const facts = dossier.facts.filter((fact) => {
    if (redact && !fact.source_seqs.length) return false;
    if (fact.source_seqs.some((seq) => seq > target)) return false;
    if (fact.status === "active") return true;
    const transition = fact.transitions?.[0];
    return (
      transition &&
      !transition.source_lost &&
      transition.source_seqs.length > 0 &&
      transition.source_seqs.every((seq) => seq > target)
    );
  });
  const summary = redact ? "" : dossier.summary;
  if (!facts.length && !summary.trim()) return null;
  return {
    ...dossier,
    summary,
    aliases: redact ? [] : dossier.aliases,
    last_seen_seq: redact ? null : dossier.last_seen_seq,
    last_seen_time: redact ? null : dossier.last_seen_time,
    facts: facts.map((fact) => ({ ...fact, status: "active" as const })),
    redact,
  };
}

/** Tracker requests have their own small history window, so they need recall
 * even when the main prompt still fits the whole chat. No extraction or writes. */
export async function retrieveTrackerMemory(
  { repos, gateway }: Pick<RouteDeps, "repos" | "gateway">,
  chatId: string,
  targetSeq: number,
  previousSeq: number | null,
  config: TrackerConfig,
  signal?: AbortSignal,
  presetId?: string,
): Promise<string> {
  if (!config.use_chronicle) return "";
  const memory = engine.resolveMemorySettings(repos, engine.loadPreset(repos, presetId));
  if (memory.strategy !== "chronicle") return "";
  const settings = chronicleConfigSchema.parse(memory.config);
  const cold = previousSeq === null || config.chronicle_mode === "always_extended";
  const catchup = !cold && targetSeq - previousSeq >= config.chronicle_gap_threshold;
  const budget = Math.min(
    settings.memory_budget_tokens,
    cold
      ? config.chronicle_cold_tokens
      : catchup
        ? config.chronicle_catchup_tokens
        : config.chronicle_normal_tokens,
  );
  if (!budget) return "";

  const active = repos.messages.listActive(chatId);
  const history = active.filter((message) => message.seq <= targetSeq);
  const historical = history.length < active.length;
  const store = repos.chronicle;
  const windows = store.listRecaps(chatId);
  const past = store.listEvents(chatId).filter((event) => event.seq_to <= targetSeq);
  const threads = chronicle.chronicleThreads(past, windows, targetSeq);
  const events = chronicle.projectThreadState(past, threads);
  // A closure lives on the opening event, which can predate the gap.
  const changedThreads = new Set(
    threads
      .filter((thread) => catchup && thread.history.some((update) => update.seq > previousSeq))
      .map((thread) => thread.event_id),
  );
  const dossiers = store
    .listDossiers(chatId, true)
    .filter((item) => settings.dossier_kinds.includes(item.kind))
    .map((item) => throughTarget(item, targetSeq, historical))
    .filter((item) => item !== null);

  // Query with the selected prior swipe only. In particular the just-sent
  // user message in after_user_message mode must not reach the embedder.
  const scene =
    previousSeq === null
      ? null
      : repos.trackers.listForMessagesBefore(chatId, targetSeq, 1)[0]?.data;
  const cast: string[] = [];
  if (Array.isArray(scene?.characters)) {
    for (const item of scene.characters) {
      if (typeof item?.name === "string") cast.push(item.name);
    }
  }
  const query = chronicle.buildRetrievalQuery({
    recentUser: history.findLast((message) => message.role === "user")?.content,
    lastAssistant: history.findLast((message) => message.role === "assistant")?.content,
    location: typeof scene?.location === "string" ? scene.location : null,
    cast,
  });
  const model = effectiveEmbeddingModel(repos, settings);
  const hasVectors = [...events, ...dossiers].some(
    (item) => item.embedding && item.embedding_model === model,
  );
  const vector =
    hasVectors && settings.retrieval_top_k && query.text
      ? await makeQueryEmbedFn(repos, gateway, settings, { signal })?.(query.text)
      : null;
  signal?.throwIfAborted();
  const eventHits = new Map(
    store.searchEventsFts(chatId, query.text, 100).map((hit) => [hit.event.id, hit.score]),
  );
  const dossierHits = new Map(
    store.searchDossiersFts(chatId, query.text, 50).map((hit) => [hit.dossier.id, hit.score]),
  );
  const time = typeof scene?.story_time === "string" ? scene.story_time : null;
  function scores(
    item: { embedding_model: string | null; embedding: Float32Array | null },
    bm25?: number,
  ) {
    return {
      currentSeq: targetSeq,
      currentTimeLabel: time,
      config: settings,
      bm25,
      dense:
        vector && item.embedding && item.embedding_model === model
          ? Math.max(0, chronicle.cosineSimilarity(vector, item.embedding))
          : 0,
    };
  }

  const candidates = events.flatMap((event) => {
    const scored = chronicle.scoreEvent(event, query, scores(event, eventHits.get(event.id)));
    // Without a baseline, similarity ranks evidence but doesn't gate it. A
    // changed subject likewise mustn't hide updates in the missing interval.
    const missed = catchup && (event.seq_to > previousSeq || changedThreads.has(event.id));
    if (
      event.importance < settings.min_importance ||
      (!cold &&
        !missed &&
        !event.open_threads.length &&
        !chronicle.eventQualifies(scored, settings))
    )
      return [];
    return [
      {
        id: event.id,
        score: scored.score + Number(missed),
        text: event.summary,
        fallback: [],
        line: `[#${event.seq_from}–${event.seq_to}] ${chronicle.formatEventLine(event, chronicle.relativeAgeLabel(time, event.time_label))}`,
      },
    ];
  });
  const facts = dossiers.flatMap((item) => {
    const opts = scores(item, dossierHits.get(item.id));
    // Indexes describe the current version, not the projected historical one.
    const scored = chronicle.scoreDossier(
      item,
      query,
      item.redact ? { ...opts, dense: 0, bm25: undefined } : opts,
    );
    const missed = catchup && (item.last_seen_seq ?? item.first_seen_seq ?? 0) > previousSeq;
    if (!cold && !missed && !chronicle.dossierQualifies(scored, settings)) return [];
    // Legacy dossiers can mark both an initial condition and its resolution
    // active. Keep source positions visible and don't let a long dossier drop
    // out of the normal budget entirely: fall back to newest whole facts.
    const dated = item.facts
      .map(({ fact, source_seqs }) => {
        const seq = Math.max(0, ...source_seqs);
        return { seq, fact: seq ? `[#${seq}] ${fact}` : fact, status: "active" };
      })
      .sort((a, b) => b.seq - a.seq);
    // Undated dossier summaries describe the current mutable version and can
    // lag behind dated facts (e.g. still calling a restored NPC "melting").
    // Keep them only when no dated fact is available to replace them.
    const hasDatedFacts = dated.some(({ seq }) => seq > 0);
    const line = chronicle.formatDossierLine(
      { ...item, summary: hasDatedFacts ? "" : item.summary, facts: dated },
      null,
    );
    const fallback = dated.map(({ fact }) => `- [${item.kind}] ${item.name}: ${fact}`);
    return [{ id: item.id, score: scored.score + Number(missed), text: line, line, fallback }];
  });

  // Keep complete evidence lines: cutting through a correction could invert
  // its meaning. Count separators too, and try shorter items if one won't fit.
  let result = "";
  function add(line: string) {
    const next = result ? `${result}\n${line}` : line;
    if (engine.countTokens(next) > budget) return false;
    result = next;
    return true;
  }
  for (const item of chronicle
    .dedupeAndSort([...facts, ...candidates])
    .slice(0, settings.retrieval_top_k)) {
    if (!add(item.line)) {
      for (const fact of item.fallback) {
        if (!add(fact)) break;
      }
    }
  }
  if (cold || catchup) {
    for (const window of windows.reverse()) {
      if (window.seq_to > targetSeq || (catchup && window.seq_to <= previousSeq)) continue;
      if (window.recap.trim())
        add(`- [Recap #${window.seq_from}–${window.seq_to}] ${window.recap.trim()}`);
    }
  }
  return result;
}
