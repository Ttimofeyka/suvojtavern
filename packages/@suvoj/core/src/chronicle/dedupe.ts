/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { DossierFact, DossierPatchOperationInput } from "../schema/chronicle";

/**
 * Normalization and near-duplicate checks for Chronicle memory. Facts and
 * events are deduplicated with a token Jaccard check so repeated extraction
 * windows do not accumulate restatements of the same fact.
 */

/** Lowercases, strips punctuation, collapses whitespace. */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Token set of normalized text (Unicode letters/numbers, length >= 2). */
export function tokenSet(text: string): Set<string> {
  const normalized = normalizeText(text);
  if (normalized === "") {
    return new Set();
  }
  return new Set(normalized.split(" ").filter((token) => token.length >= 2));
}

/** Jaccard similarity of two token sets, in [0, 1]. */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) {
    return 1;
  }
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let intersection = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) {
    if (large.has(token)) {
      intersection += 1;
    }
  }
  return intersection / (a.size + b.size - intersection);
}

/** True when two facts are near-duplicates (token Jaccard >= threshold). */
export function isNearDuplicate(a: string, b: string, threshold = 0.85): boolean {
  if (normalizeText(a) === normalizeText(b)) {
    return true;
  }
  return jaccard(tokenSet(a), tokenSet(b)) >= threshold;
}

/** Deterministic 32-bit FNV-1a hash rendered as hex. */
export function contentHash(...parts: Array<string | number | null | undefined>): string {
  const input = parts
    .map((part) => (part === null || part === undefined ? "" : String(part)))
    .join("\u0001");
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Content hash for an extracted event (summary + type, normalized). */
export function eventContentHash(eventType: string, summary: string): string {
  return contentHash(normalizeText(eventType), normalizeText(summary));
}

/** Merges two source seq lists, sorted and unique. */
function mergeSeqs(a: readonly number[], b: readonly number[]): number[] {
  return [...new Set([...a, ...b])].sort((x, y) => x - y);
}

function mergeIds(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

/** True when `needle` (normalized) appears in `haystack` (normalized) as whole words. */
function containsNormalizedPhrase(haystack: string, needle: string): boolean {
  if (needle === "") {
    return false;
  }
  return ` ${haystack} `.includes(` ${needle} `);
}

function matchesFact(fact: string, match: string): boolean {
  if (isNearDuplicate(fact, match)) {
    return true;
  }
  return containsNormalizedPhrase(normalizeText(fact), normalizeText(match));
}

/**
 * Applies one dossier patch operation to a mutable fact list. Returns the
 * updated list; duplicate adds merge source evidence instead of duplicating.
 */
export function applyDossierOperation(
  facts: readonly DossierFact[],
  operation: DossierPatchOperationInput,
): DossierFact[] {
  const next = facts.map((fact) => ({
    ...fact,
    source_seqs: [...fact.source_seqs],
    source_event_ids: [...fact.source_event_ids],
  }));
  if (operation.op === "add") {
    const existing = next.find((fact) => isNearDuplicate(fact.fact, operation.fact));
    if (existing) {
      existing.status = "active";
      existing.source_seqs = mergeSeqs(existing.source_seqs, operation.source_seqs ?? []);
      existing.source_event_ids = mergeIds(
        existing.source_event_ids,
        operation.source_event_ids ?? [],
      );
      return next;
    }
    next.push({
      fact: operation.fact,
      status: "active",
      source_seqs: [...new Set(operation.source_seqs)].sort((x, y) => x - y),
      source_event_ids: [...new Set(operation.source_event_ids ?? [])],
    });
    return next;
  }
  if (operation.op === "remove") {
    // A punctuation-only match normalizes to "" — never let that wipe every
    // fact via String.includes(""). Whole-word phrase matching also prevents
    // a short match like "Mira" from deleting unrelated facts ("Miracle").
    if (normalizeText(operation.match) === "") {
      return next;
    }
    return next.filter((fact) => !matchesFact(fact.fact, operation.match));
  }
  // update: find the matched fact (near-duplicate or whole-word phrase),
  // replace its text and refresh evidence; when nothing matches, add the
  // replacement.
  const index = next.findIndex((fact) => matchesFact(fact.fact, operation.match));
  if (index === -1) {
    next.push({
      fact: operation.fact,
      status: "active",
      source_seqs: [...new Set(operation.source_seqs)].sort((x, y) => x - y),
      source_event_ids: [...new Set(operation.source_event_ids ?? [])],
    });
    return next;
  }
  const current = next[index];
  if (current) {
    current.fact = operation.fact;
    current.status = "active";
    current.source_seqs = mergeSeqs(current.source_seqs, operation.source_seqs ?? []);
    current.source_event_ids = mergeIds(current.source_event_ids, operation.source_event_ids ?? []);
  }
  return next;
}

/** Deduplicates a list of extracted events by content hash, keeping the first. */
export function dedupeByHash<T extends { content_hash: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (seen.has(item.content_hash)) {
      continue;
    }
    seen.add(item.content_hash);
    out.push(item);
  }
  return out;
}
