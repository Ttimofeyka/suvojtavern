/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Dense-vector helpers and the `VectorIndex` seam.
 *
 * Vectors live in SQLite BLOBs as Float32Array bytes; retrieval scans the
 * chat's rows and computes cosine similarity in JS (hundreds to ~2,000 events
 * need no ANN index). Keeping the ranking behind this small interface lets a
 * future sqlite-vec/LanceDB backend replace the scan without touching callers.
 */

export function encodeVector(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

export function decodeVector(blob: Uint8Array | Buffer | null | undefined): Float32Array | null {
  if (!blob || blob.byteLength === 0 || blob.byteLength % 4 !== 0) {
    return null;
  }
  // Copy into a fresh buffer so a pooled/shared Buffer cannot alias.
  const bytes = new Uint8Array(blob);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface VectorEntry {
  id: string;
  vector: Float32Array;
}

export interface VectorSearchHit {
  id: string;
  similarity: number;
}

/** Pluggable vector index behind retrieval scoring. */
export interface VectorIndex {
  /** Returns cosine similarity per candidate id (0 when no vector). */
  similarities(query: Float32Array, entries: ReadonlyArray<VectorEntry>): Map<string, number>;
}

/** Default brute-force cosine scan over chat-scoped rows. */
export class SqliteVectorIndex implements VectorIndex {
  similarities(query: Float32Array, entries: ReadonlyArray<VectorEntry>): Map<string, number> {
    const out = new Map<string, number>();
    for (const entry of entries) {
      out.set(entry.id, Math.max(0, cosineSimilarity(query, entry.vector)));
    }
    return out;
  }
}

export const defaultVectorIndex: VectorIndex = new SqliteVectorIndex();
