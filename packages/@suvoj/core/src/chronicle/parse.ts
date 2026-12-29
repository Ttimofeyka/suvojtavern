/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { type ExtractionResult, extractionResultSchema } from "../schema/chronicle";
import { parseTrackerResponse } from "../tracker/parser";

/**
 * Parses one Chronicle extraction response. The model is asked for strict JSON
 * (optionally fenced); the tracker repair parser extracts the object, then
 * the extraction schema validates every field. Any failure throws — callers
 * retry and, after exhaustion, record a failure without touching stored
 * memory.
 */
export function parseExtractionResult(raw: string): ExtractionResult {
  const object = parseTrackerResponse(raw);
  return extractionResultSchema.parse(object);
}

/** Validation error message for a failed extraction attempt. */
export function extractionErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
