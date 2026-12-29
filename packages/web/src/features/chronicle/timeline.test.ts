/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import type { ChronicleEventDto } from "./api";
import { dayKey, groupEventsByDay } from "./timeline";

function event(overrides: Partial<ChronicleEventDto>): ChronicleEventDto {
  return {
    id: "e",
    chat_id: "c",
    window_id: null,
    seq_from: 1,
    seq_to: 1,
    event_type: "event",
    summary: "s",
    time_from: null,
    time_to: null,
    time_label: null,
    time_gap: null,
    characters: [],
    locations: [],
    items: [],
    concepts: [],
    cause: null,
    result: null,
    importance: 5,
    should_persist: false,
    open_threads: [],
    keywords: [],
    quotes: [],
    has_embedding: false,
    content_hash: "h",
    created_at: "t",
    updated_at: "t",
    ...overrides,
  };
}

describe("Chronicle timeline grouping", () => {
  it("extracts story day keys and falls back for unknown labels", () => {
    expect(dayKey("Day 12, evening")).toBe("Day 12");
    expect(dayKey("~Day 3, morning")).toBe("Day 3");
    expect(dayKey("sometime later")).toBe("sometime later");
    expect(dayKey(null)).toBe("Time unknown");
  });

  it("groups events chronologically by story day", () => {
    const groups = groupEventsByDay([
      event({ id: "b", seq_from: 5, time_label: "Day 2, morning" }),
      event({ id: "a", seq_from: 1, time_label: "Day 1, evening" }),
      event({ id: "c", seq_from: 8, time_label: "Day 2, evening" }),
      event({ id: "d", seq_from: 10, time_label: null }),
    ]);
    expect(groups.map((group) => group.day)).toEqual(["Day 1", "Day 2", "Time unknown"]);
    expect(groups[1]?.events.map((item) => item.id)).toEqual(["b", "c"]);
  });
});
