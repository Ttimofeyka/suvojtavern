/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { stat } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import type { RouteDeps } from "../routes-deps";

const BLOBS_PREFIX = "/blobs/";

/**
 * Validators derived from the file's own metadata: blobs are written once
 * under a fresh UUID and never overwritten, so size + mtime uniquely identify
 * their bytes. Kept weak-form-free (strong quoted tag) since the body is
 * byte-identical for the file's lifetime.
 */
function blobValidators(info: { size: number; mtimeMs: number }): {
  etag: string;
  lastModified: string;
} {
  const mtimeMs = Math.floor(info.mtimeMs);
  return {
    etag: `"${info.size.toString(16)}-${mtimeMs.toString(16)}"`,
    lastModified: new Date(mtimeMs).toUTCString(),
  };
}

/** True when an If-None-Match header matches the blob's strong ETag. */
function matchesEtag(header: string | undefined, etag: string): boolean {
  if (header === undefined) {
    return false;
  }
  return header.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === "*" || trimmed === etag || trimmed === `W/${etag}`;
  });
}

/**
 * Serves the blob store (`data/blobs/<uuid>.webp` — where core's `saveBlob`
 * writes every persisted image) with path-traversal protection.
 *
 * Blob filenames are fresh UUIDs and never overwritten (`saveBlob`), so a URL
 * always maps to the same bytes and can be cached for a year as immutable.
 * `private` keeps shared/LAN proxies from storing authenticated responses.
 */
export function blobsRoutes(deps: RouteDeps): Hono {
  const app = new Hono();
  const blobsDir = path.resolve(deps.dataDir ?? "data", "blobs");

  app.get("/blobs/*", async (c) => {
    const raw = c.req.path.slice(BLOBS_PREFIX.length);
    let rel: string;
    try {
      rel = decodeURIComponent(raw);
    } catch {
      return c.json({ error: "Invalid blob path" }, 400);
    }
    if (rel === "" || rel.startsWith("/") || rel.includes("..") || rel.includes("\\")) {
      return c.json({ error: "Invalid blob path" }, 400);
    }
    const resolved = path.resolve(blobsDir, rel);
    if (resolved !== blobsDir && !resolved.startsWith(`${blobsDir}${path.sep}`)) {
      return c.json({ error: "Invalid blob path" }, 400);
    }
    const info = await stat(resolved).catch(() => null);
    if (info === null || !info.isFile()) {
      return c.json({ error: "Blob not found" }, 404);
    }
    const { etag, lastModified } = blobValidators(info);
    const headers: Record<string, string> = {
      "Content-Type": "image/webp",
      "Cache-Control": "private, max-age=31536000, immutable",
      ETag: etag,
      "Last-Modified": lastModified,
    };
    if (matchesEtag(c.req.header("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(Bun.file(resolved), { headers });
  });

  return app;
}
