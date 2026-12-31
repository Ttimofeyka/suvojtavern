/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  type ChronicleConfig,
  type ChronicleDossier,
  type ChronicleEvent,
  DEFAULT_EMBEDDING_MODEL,
} from "@suvoj/core";
import type { Endpoint } from "../gateway";
import { resolveEndpoint } from "../gateway";
import { resolveEmbeddingProfile } from "../profiles";
import type { Gateway, Repos } from "../routes-deps";

/**
 * Chronicle embedding client helpers. Embeddings run through a dedicated
 * connection profile (OpenAI-compatible `/embeddings`); query-side calls
 * prepend the configured task instruction (required by Harrier models),
 * document-side calls do not. Every helper degrades to `null` on failure or
 * timeout so retrieval falls back to FTS/importance/recency and generation
 * never waits beyond the configured timeout.
 */

export interface ChronicleEmbeddingContext {
  profile: NonNullable<ReturnType<typeof resolveEmbeddingProfile>>;
  model: string;
  dim: number;
  timeoutMs: number;
  instruction: string;
}

export function resolveChronicleEmbedding(
  repos: Repos,
  config: ChronicleConfig,
): ChronicleEmbeddingContext | null {
  const profile = resolveEmbeddingProfile(repos, config.embedding_profile_id);
  if (!profile) {
    return null;
  }
  const model = profile.model || config.embedding_model || DEFAULT_EMBEDDING_MODEL;
  if (!model) {
    return null;
  }
  return {
    profile,
    model,
    dim: config.embedding_dim,
    timeoutMs: config.embedding_timeout_ms,
    instruction: config.embedding_query_instruction,
  };
}

export type EmbedTextsFn = (
  texts: ReadonlyArray<string>,
  opts?: { signal?: AbortSignal; query?: boolean },
) => Promise<Array<Float32Array | null>>;

/**
 * Builds a batch document/query embedding bridge for one chat config. Returns
 * undefined when no dedicated embedding profile is configured. Failures
 * (including timeout) resolve to all-null vectors — never throw.
 */
export function makeEmbedTextsFn(
  repos: Repos,
  gateway: Gateway,
  config: ChronicleConfig,
  opts?: { signal?: AbortSignal },
): EmbedTextsFn | undefined {
  const ctx = resolveChronicleEmbedding(repos, config);
  if (!ctx) {
    return undefined;
  }
  let endpointPromise: Promise<Endpoint> | null = null;
  const endpoint = (): Promise<Endpoint> => {
    endpointPromise ??= resolveEndpoint(repos, ctx.profile);
    return endpointPromise;
  };
  return async (texts, callOpts) => {
    if (texts.length === 0) {
      return [];
    }
    const inputs =
      callOpts?.query && ctx.instruction.trim() !== ""
        ? texts.map((text) => `${ctx.instruction}\n${text}`)
        : [...texts];
    try {
      const resolved = await endpoint();
      const vectors = await gateway.embeddings(inputs, {
        endpoint: resolved,
        model: ctx.model,
        timeoutMs: ctx.timeoutMs,
        signal: callOpts?.signal ?? opts?.signal,
      });
      return vectors.map((vector) => {
        if (ctx.dim > 0 && vector.length !== ctx.dim) {
          return null;
        }
        return vector;
      });
    } catch {
      return texts.map(() => null);
    }
  };
}

/**
 * Query-embedding bridge passed into prompt assembly. Returns null on any
 * failure or timeout; the caller falls back to FTS retrieval.
 */
export function makeQueryEmbedFn(
  repos: Repos,
  gateway: Gateway,
  config: ChronicleConfig,
  opts?: { signal?: AbortSignal },
): ((text: string) => Promise<Float32Array | null>) | undefined {
  const embed = makeEmbedTextsFn(repos, gateway, config, opts);
  if (!embed) {
    return undefined;
  }
  return async (text: string) => {
    const [vector] = await embed([text], { query: true, signal: opts?.signal });
    return vector ?? null;
  };
}

/** True when the chat has events/dossiers missing or stale embedding vectors. */
export function hasStaleChronicleVectors(
  repos: Repos,
  chatId: string,
  config: ChronicleConfig,
): boolean {
  const ctx = resolveChronicleEmbedding(repos, config);
  if (!ctx) {
    return false;
  }
  if (repos.chronicle.listEventsNeedingEmbedding(chatId, ctx.model, ctx.dim).length > 0) {
    return true;
  }
  return repos.chronicle.listDossiersNeedingEmbedding(chatId, ctx.model, ctx.dim).length > 0;
}

/** Effective embedding model id (undefined when embeddings are disabled). */
export function effectiveEmbeddingModel(repos: Repos, config: ChronicleConfig): string | undefined {
  const ctx = resolveChronicleEmbedding(repos, config);
  return ctx?.model;
}

function eventEmbeddingText(event: ChronicleEvent): string {
  return [event.summary, ...event.keywords, ...event.characters, ...event.locations].join(" ");
}

function dossierEmbeddingText(dossier: ChronicleDossier): string {
  const facts = dossier.facts
    .filter((fact) => fact.status === "active")
    .map((fact) => fact.fact)
    .join("; ");
  return [dossier.kind, dossier.name, ...dossier.aliases, dossier.summary, facts]
    .filter((part) => part.trim() !== "")
    .join(" | ");
}

/**
 * Re-embeds stale/missing event and dossier vectors (model or dimension
 * changed, or the row has no embedding yet). Bounded per call; failures are
 * ignored and retried on a later pass. Returns the number of vectors updated.
 */
export async function reembedChronicleVectors(
  repos: Repos,
  gateway: Gateway,
  chatId: string,
  config: ChronicleConfig,
  opts?: { signal?: AbortSignal; limit?: number },
): Promise<number> {
  const ctx = resolveChronicleEmbedding(repos, config);
  if (!ctx) {
    return 0;
  }
  const embed = makeEmbedTextsFn(repos, gateway, config, opts);
  if (!embed) {
    return 0;
  }
  const limit = opts?.limit ?? 100;
  const events = repos.chronicle
    .listEventsNeedingEmbedding(chatId, ctx.model, ctx.dim)
    .slice(0, limit);
  const dossiers = repos.chronicle
    .listDossiersNeedingEmbedding(chatId, ctx.model, ctx.dim)
    .slice(0, Math.max(0, limit - events.length));
  let updated = 0;
  if (events.length > 0) {
    const vectors = await embed(events.map(eventEmbeddingText), { signal: opts?.signal });
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      const vector = vectors[i];
      if (!event || !vector) {
        continue;
      }
      // An edit can clear the embedding while the HTTP call is in flight; only
      // write the vector when the row still carries the text it was built from.
      const current = repos.chronicle.getEvent(event.id);
      if (!current || eventEmbeddingText(current) !== eventEmbeddingText(event)) {
        continue;
      }
      repos.chronicle.setEventEmbedding(event.id, vector, ctx.model, vector.length);
      updated += 1;
    }
  }
  if (dossiers.length > 0) {
    const vectors = await embed(dossiers.map(dossierEmbeddingText), { signal: opts?.signal });
    for (let i = 0; i < dossiers.length; i++) {
      const dossier = dossiers[i];
      const vector = vectors[i];
      if (!dossier || !vector) {
        continue;
      }
      // Same guard for dossier patches landing during the embedding call.
      const current = repos.chronicle.getDossier(dossier.id);
      if (!current || dossierEmbeddingText(current) !== dossierEmbeddingText(dossier)) {
        continue;
      }
      repos.chronicle.setDossierEmbedding(dossier.id, vector, ctx.model, vector.length);
      updated += 1;
    }
  }
  return updated;
}

export { dossierEmbeddingText, eventEmbeddingText };
