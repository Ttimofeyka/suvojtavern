/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type {
  ChronicleConfig,
  ChronicleDossier,
  ChronicleRecap,
  DossierFact,
  DossierPatchInput,
  DossierPatchOperationInput,
  ExtractionEvent,
  ExtractionResult,
} from "../schema/chronicle";
import { newId } from "../util";
import { applyDossierOperation, isNearDuplicate, normalizeText } from "./dedupe";

/**
 * Pure prompt/render helpers for Chronicle: extraction prompt rendering,
 * stable head recap block, and dynamic tail memory formatting.
 */

export interface ChronicleWindowMessage {
  seq: number;
  role: string;
  name: string | null;
  content: string;
}

export interface ChronicleExtractionPromptInput {
  messages: ReadonlyArray<ChronicleWindowMessage>;
  timeFrom: string;
  timeTo: string;
  timeLabel: string;
  timeGap: string | null;
  previousRecap: string | null;
  previousTimeLabel: string | null;
  previousTimeGap: string | null;
  dossiers: ReadonlyArray<ChronicleDossier>;
  threads?: string;
  playerName?: string;
}

const TEMPLATE_PLACEHOLDER_PATTERN =
  /\{\{(time_range|previous_time|previous_recap|dossiers|threads|story_txt|player_name)\}\}/g;

/**
 * Single-pass placeholder substitution: values are inserted verbatim and
 * never scanned again, so recap/dossier/message text that happens to contain
 * `{{story_txt}}` or `{{player_name}}` cannot corrupt the prompt.
 */
function renderTemplate(template: string, values: Record<string, string>): string {
  return template.replace(TEMPLATE_PLACEHOLDER_PATTERN, (match, key: string) => {
    const value = values[key];
    return value === undefined ? match : value;
  });
}

function renderDossierContext(dossiers: ReadonlyArray<ChronicleDossier>): string {
  if (dossiers.length === 0) {
    return "(none yet)";
  }
  return dossiers
    .slice(0, 30)
    .map((dossier) => {
      const facts = dossier.facts
        .filter((fact) => fact.status === "active")
        .map((fact) => fact.fact)
        .join("; ");
      const summary = dossier.summary.trim();
      const detail =
        summary && facts ? `${summary} | facts: ${facts}` : summary || facts || "(no facts yet)";
      return `- [${dossier.kind}] ${dossier.name}: ${detail}`;
    })
    .join("\n");
}

function renderStoryText(messages: ReadonlyArray<ChronicleWindowMessage>): string {
  return messages
    .map((message) => {
      const speaker = message.name ?? message.role;
      return `#${message.seq} ${speaker} (${message.role}): ${message.content}`;
    })
    .join("\n");
}

/** Renders the system + user messages for one extraction window. */
export function renderExtractionPrompt(
  config: ChronicleConfig,
  input: ChronicleExtractionPromptInput,
): { system: string; user: string } {
  const rangeParts = [`${input.timeFrom} -> ${input.timeTo}`];
  if (input.timeGap) {
    rangeParts.push(`gap: ${input.timeGap}`);
  }
  const timeRange = rangeParts.join(" | ");
  const previousTime = [
    input.previousTimeLabel ?? "unknown",
    input.previousTimeGap ? `gap since prior: ${input.previousTimeGap}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" | ");
  const values: Record<string, string> = {
    time_range: timeRange,
    previous_time: previousTime,
    previous_recap: input.previousRecap ?? "(none)",
    dossiers: renderDossierContext(input.dossiers),
    threads: input.threads || "(none)",
    story_txt: renderStoryText(input.messages),
  };
  if (input.playerName) {
    values.player_name = input.playerName;
  }
  const user = renderTemplate(config.extraction_user_prompt, values);
  return { system: config.extraction_system_prompt, user };
}

/** Renders the stable head recap block (absolute story labels only). */
export function renderHeadBlock(
  recaps: ReadonlyArray<
    Pick<ChronicleRecap, "seq_from" | "seq_to" | "time_label" | "time_gap" | "recap">
  >,
  config: Pick<ChronicleConfig, "head_template">,
): string {
  if (recaps.length === 0) {
    return "";
  }
  const body = [...recaps]
    .sort((a, b) => a.seq_from - b.seq_from)
    .map((recap) => {
      const label = recap.time_label?.trim() || "time unknown";
      const gap = recap.time_gap?.trim() ? ` (${recap.time_gap.trim()})` : "";
      return `[${label}${gap} | messages ${recap.seq_from}-${recap.seq_to}] ${recap.recap.trim()}`;
    })
    .join("\n\n");
  if (!config.head_template.includes("{{recaps}}")) {
    return `${config.head_template}\n${body}`;
  }
  return config.head_template.split("{{recaps}}").join(body);
}

/** Formats one retrieved event line for the dynamic tail. */
export function formatEventLine(
  event: {
    time_label: string | null;
    time_gap: string | null;
    summary: string;
    characters: string[];
    locations: string[];
    importance: number;
    should_persist: boolean;
    open_threads: string[];
    quotes: string[];
  },
  relativeAge: string,
): string {
  const time = event.time_label?.trim() || "time unknown";
  const gap = event.time_gap?.trim() ? `, ${event.time_gap.trim()}` : "";
  const tags: string[] = [];
  if (event.characters.length > 0) tags.push(`characters: ${event.characters.join(", ")}`);
  if (event.locations.length > 0) tags.push(`location: ${event.locations.join(", ")}`);
  if (event.should_persist) tags.push("persistent");
  if (event.open_threads.length > 0) tags.push(`open: ${event.open_threads.join("; ")}`);
  if (event.quotes.length > 0) tags.push(`quotes: ${event.quotes.slice(0, 2).join("; ")}`);
  const suffix = tags.length > 0 ? ` (${tags.join("; ")})` : "";
  return `- [${time}${gap} | ${relativeAge}] ${event.summary}${suffix}`;
}

/** Formats one dossier line for the dynamic tail. */
export function formatDossierLine(
  dossier: {
    kind: string;
    name: string;
    aliases: string[];
    summary: string;
    facts: Array<{ fact: string; status: string }>;
  },
  relativeAge: string | null,
): string {
  const facts = dossier.facts.filter((fact) => fact.status === "active").map((fact) => fact.fact);
  const summary = dossier.summary.trim();
  const factsText = facts.join("; ");
  const detail =
    summary && factsText ? `${summary} (facts: ${factsText})` : summary || factsText || "(none)";
  const alias = dossier.aliases.length > 0 ? ` (aka ${dossier.aliases.join(", ")})` : "";
  const age = relativeAge ? ` | last seen ${relativeAge}` : "";
  return `- [${dossier.kind}] ${dossier.name}${alias}${age}: ${detail}`;
}

/**
 * Normalizes extracted events against the window and resolved story time,
 * computing content hashes. Shared by extraction and tests.
 */
export function normalizeExtractedEvents(
  events: ReadonlyArray<ExtractionEvent>,
  window: {
    seqFrom: number;
    seqTo: number;
    timeFrom: string;
    timeTo: string;
    timeLabel: string;
    timeGap: string | null;
  },
): Array<ExtractionEvent & { source_seqs: number[] }> {
  return events.map((event) => {
    const seqs = event.source_seqs.filter((seq) => seq >= window.seqFrom && seq <= window.seqTo);
    return {
      ...event,
      source_seqs: seqs.length > 0 ? seqs : [window.seqFrom],
      time_from: event.time_from ?? window.timeFrom,
      time_to: event.time_to ?? window.timeTo,
      time_label: event.time_label ?? window.timeLabel,
      time_gap: event.time_gap ?? window.timeGap,
    };
  });
}

/**
 * Keep the legacy single-operation helper's destructive contract for callers
 * wanting just a live projection. Here, run it only against active versions:
 * archived facts must never absorb new evidence or match a later correction.
 */
function applyFactTransition(
  facts: DossierFact[],
  operation: DossierPatchOperationInput,
): DossierFact[] {
  const active = facts.filter((fact) => fact.status === "active");
  if (operation.op === "add") {
    const next = applyDossierOperation(active, operation);
    let index = 0;
    return facts
      .map((fact) => (fact.status === "active" ? (next[index++] ?? fact) : fact))
      .concat(next.slice(active.length));
  }
  const match = normalizeText(operation.match);
  if (!match) return facts;
  // Preserve the legacy whole-word phrase fallback without matching partial
  // names. Prefer an exact quotation when several facts contain that phrase.
  const matches = active.filter(
    (fact) =>
      isNearDuplicate(fact.fact, match) || ` ${normalizeText(fact.fact)} `.includes(` ${match} `),
  );
  const exact = matches.find((fact) => normalizeText(fact.fact) === match);
  const target = exact ?? matches[0];
  const evidence = {
    source_seqs: operation.source_seqs ?? [],
    source_event_ids: operation.source_event_ids ?? [],
  };
  if (
    operation.op === "update" &&
    (!target || normalizeText(target.fact) === normalizeText(operation.fact))
  ) {
    return applyFactTransition(facts, { op: "add", fact: operation.fact, ...evidence });
  }
  const status = operation.op === "update" ? "superseded" : (operation.status ?? "expired");
  const reason =
    operation.reason?.trim() ||
    (operation.op === "update" ? `Replaced by: ${operation.fact}` : "Removed by dossier patch");
  const lineage = target?.lineage_id ?? newId();
  for (const fact of matches) {
    if ((operation.op === "update" || exact) && fact !== target) continue;
    fact.lineage_id ??= fact === target ? lineage : newId();
    fact.status = status;
    fact.transitions = [...(fact.transitions ?? []), { status, reason, ...evidence }];
  }
  if (operation.op === "update") {
    facts.push({ fact: operation.fact, status: "active", lineage_id: lineage, ...evidence });
  }
  return facts;
}

/** Applies dossier patches to existing dossiers in memory (no persistence). */
export function applyDossierPatches(
  existing: ReadonlyArray<ChronicleDossier>,
  patches: ReadonlyArray<DossierPatchInput>,
  eventIdsBySeq?: ReadonlyMap<number, string[]>,
  windowSeq?: number,
): Array<{
  existingId: string | null;
  kind: ChronicleDossier["kind"];
  name: string;
  aliases: string[];
  summary: string;
  facts: ChronicleDossier["facts"];
}> {
  const byKey = new Map<
    string,
    {
      existingId: string | null;
      kind: ChronicleDossier["kind"];
      name: string;
      aliases: string[];
      summary: string;
      facts: ChronicleDossier["facts"];
    }
  >();
  const keyOf = (kind: string, name: string): string => `${kind}\u0000${name.toLowerCase()}`;
  for (const dossier of existing) {
    byKey.set(keyOf(dossier.kind, dossier.name), {
      existingId: dossier.id,
      kind: dossier.kind,
      name: dossier.name,
      aliases: [...dossier.aliases],
      summary: dossier.summary,
      facts: dossier.facts.map((fact) => ({ ...fact })),
    });
  }
  const touchedKeys = new Set<string>();
  for (const patch of patches) {
    const key = keyOf(patch.kind, patch.name);
    touchedKeys.add(key);
    const current = byKey.get(key) ?? {
      existingId: null,
      kind: patch.kind,
      name: patch.name,
      aliases: [],
      summary: "",
      facts: [],
    };
    if (patch.aliases) {
      current.aliases = [...new Set([...current.aliases, ...patch.aliases])];
    }
    if (patch.summary !== undefined && patch.summary.trim() !== "") {
      current.summary = patch.summary;
    }
    for (const operation of patch.operations ?? []) {
      // Old extraction templates supplied no evidence for removals. Tie those
      // changes to the window so invalidating it still undoes the transition.
      const seqs =
        operation.source_seqs?.length || operation.op === "add" || windowSeq === undefined
          ? (operation.source_seqs ?? [])
          : [windowSeq];
      current.facts = applyFactTransition(current.facts, {
        ...operation,
        source_seqs: [...new Set(seqs)].sort((a, b) => a - b),
        source_event_ids: [
          ...new Set([
            ...(operation.source_event_ids ?? []),
            ...seqs.flatMap((seq) => eventIdsBySeq?.get(seq) ?? []),
          ]),
        ],
      });
    }
    byKey.set(key, current);
  }
  return [...byKey.values()].filter((item) => touchedKeys.has(keyOf(item.kind, item.name)));
}

export type { ExtractionResult };
