/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import type { ChronicleExtractionStatus } from "./api";
import {
  CHRONICLE_DEFAULTS,
  DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT,
  normalizeChronicleConfig,
} from "./config";
import { extractionStatusDetail, extractionStatusLabel } from "./status";

const baseStatus: ChronicleExtractionStatus = {
  state: "up_to_date",
  latest_seq: 10,
  last_processed_seq: 10,
  covered_to: 10,
  pending_windows: 0,
  pending_messages: 0,
  waiting_messages: 0,
  warmup_remaining: 0,
  failures: 0,
  last_updated_at: null,
  window_size: 10,
};

describe("Chronicle web config normalization", () => {
  it("fills complete defaults from empty/malformed input", () => {
    expect(normalizeChronicleConfig(undefined)).toEqual(CHRONICLE_DEFAULTS);
    expect(normalizeChronicleConfig("nope")).toEqual(CHRONICLE_DEFAULTS);
    const partial = normalizeChronicleConfig({
      extraction_window_size: 99,
      memory_budget_tokens: -5,
      min_similarity: 3,
      weights: { dense: 0.5 },
      dossier_kinds: ["npc", "bogus"],
    });
    expect(partial.extraction_window_size).toBe(20);
    expect(partial.memory_budget_tokens).toBe(0);
    expect(partial.min_similarity).toBe(1);
    expect(partial.weights.dense).toBe(0.5);
    expect(partial.weights.bm25).toBe(CHRONICLE_DEFAULTS.weights.bm25);
    expect(partial.dossier_kinds).toEqual(["npc"]);
  });

  it("keeps empty-meaningful strings and falls back on empty prompts", () => {
    const normalized = normalizeChronicleConfig({
      profile_id: "",
      extraction_system_prompt: "   ",
      head_template: "",
    });
    expect(normalized.profile_id).toBe("");
    expect(normalized.extraction_system_prompt).toBe(DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT);
    expect(normalized.head_template).toBe(CHRONICLE_DEFAULTS.head_template);
  });

  it("labels extraction status and detail for pending, repair and waiting states", () => {
    expect(extractionStatusLabel(baseStatus)).toBe("Up to date");
    expect(extractionStatusDetail(baseStatus)).toBe("processed 10/10");

    const catching = {
      ...baseStatus,
      state: "catching_up" as const,
      pending_windows: 2,
      pending_messages: 15,
    };
    expect(extractionStatusLabel(catching)).toBe("Updating · 2 windows pending");
    expect(extractionStatusDetail(catching)).toContain("15 msgs pending (2 windows)");

    const repair = {
      ...baseStatus,
      state: "needs_repair" as const,
      failures: 1,
    };
    expect(extractionStatusLabel(repair)).toBe("Needs repair · 1 failure");
    expect(extractionStatusDetail(repair)).toContain("1 failure to retry");

    const waiting = {
      ...baseStatus,
      state: "waiting" as const,
      waiting_messages: 4,
      window_size: 10,
    };
    expect(extractionStatusLabel(waiting)).toBe("Waiting · 4 msgs for next window");
    expect(extractionStatusDetail(waiting)).toContain("4 msgs waiting for next window (6 more)");
  });
});
