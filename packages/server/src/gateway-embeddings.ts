/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  authHeadersFor,
  type Endpoint,
  ERROR_EXCERPT_CHARS,
  type GatewayDeps,
  GatewayError,
} from "./gateway-shared";

/**
 * OpenAI-compatible `/embeddings` client for Chronicle memory. Uses the same
 * endpoint/auth resolution as the chat gateway, with a short timeout so a
 * slow or unavailable embedding service never blocks generation (callers
 * fall back to FTS/importance/recency on failure).
 */

export interface EmbeddingOpts {
  /** Upstream endpoint resolved from the dedicated embedding profile. */
  endpoint?: Endpoint;
  /** Embedding model id (required by OpenAI-compatible endpoints). */
  model?: string;
  signal?: AbortSignal;
  /** Request timeout in milliseconds (default 3000). */
  timeoutMs?: number;
}

interface EmbeddingsResponse {
  data?: Array<{ embedding?: unknown; index?: unknown }>;
}

export function createEmbeddingsGateway(deps: GatewayDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function embeddings(
    input: string | string[],
    opts?: EmbeddingOpts,
  ): Promise<Float32Array[]> {
    const texts = Array.isArray(input) ? input : [input];
    if (texts.length === 0) {
      return [];
    }
    const endpoint = opts?.endpoint;
    if (endpoint === undefined) {
      throw new GatewayError("No embedding profile configured", 400);
    }
    const model = opts?.model;
    if (!model) {
      throw new GatewayError("No embedding model configured", 400);
    }
    const url = `${endpoint.baseUrl}/v1/embeddings`;
    const timeoutMs = opts?.timeoutMs ?? 3000;
    const controller = new AbortController();
    let timedOut = false;
    let rejectDeadline: ((err: Error) => void) | null = null;
    // Race every await against this deadline promise so even a fetch stub
    // that ignores AbortSignal cannot hang the caller past the timeout.
    const deadline = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectDeadline?.(new GatewayError(`POST ${url} timed out after ${timeoutMs}ms`, 504));
    }, timeoutMs);
    const onAbort = (): void => {
      controller.abort();
      rejectDeadline?.(new DOMException("Aborted", "AbortError"));
    };
    if (opts?.signal) {
      if (opts.signal.aborted) {
        clearTimeout(timer);
        throw new DOMException("Aborted", "AbortError");
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      let res: Response;
      let text: string;
      try {
        res = await Promise.race([
          fetchImpl(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...authHeadersFor(endpoint),
            },
            body: JSON.stringify({ model, input: texts }),
            signal: controller.signal,
          }),
          deadline,
        ]);
        text = await Promise.race([res.text(), deadline]);
      } catch (err) {
        if (err instanceof GatewayError) {
          throw err;
        }
        if (err instanceof DOMException && err.name === "AbortError") {
          throw err;
        }
        if (timedOut) {
          throw new GatewayError(`POST ${url} timed out after ${timeoutMs}ms`, 504);
        }
        throw new GatewayError(`POST ${url} failed: ${String(err)}`);
      }
      if (!res.ok) {
        throw new GatewayError(
          `POST ${url} failed (${res.status}): ${text.slice(0, ERROR_EXCERPT_CHARS)}`,
          res.status,
        );
      }
      let json: EmbeddingsResponse;
      try {
        json = JSON.parse(text) as EmbeddingsResponse;
      } catch {
        throw new GatewayError(
          `POST ${url} returned non-JSON response: ${text.slice(0, ERROR_EXCERPT_CHARS)}`,
          502,
        );
      }
      const rows = Array.isArray(json.data) ? json.data : [];
      const ordered = rows
        .map((row, fallbackIndex) => ({
          index: typeof row.index === "number" ? row.index : fallbackIndex,
          embedding: row.embedding,
        }))
        .sort((a, b) => a.index - b.index);
      if (ordered.length !== texts.length) {
        throw new GatewayError(
          `POST ${url} returned ${ordered.length} embeddings for ${texts.length} inputs`,
          502,
        );
      }
      return ordered.map((row) => {
        if (
          !Array.isArray(row.embedding) ||
          row.embedding.length === 0 ||
          !row.embedding.every((value) => typeof value === "number" && Number.isFinite(value))
        ) {
          throw new GatewayError(`POST ${url} returned a malformed embedding vector`, 502);
        }
        return new Float32Array(row.embedding as number[]);
      });
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", onAbort);
      // Swallow the deadline rejection if nothing awaited it any more.
      deadline.catch(() => {});
    }
  }

  return { embeddings };
}
