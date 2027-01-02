/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import { normalizeTrackerConfig } from "./tracker-config";
import { changedSnapshotFields } from "./tracker-display";

describe("tracker generation settings", () => {
  it("normalizes supported modes and safe defaults", () => {
    expect(
      normalizeTrackerConfig({
        generation_mode: "adaptive",
        full_refresh_interval: 0,
        retry_full: false,
      }),
    ).toMatchObject({
      generation_mode: "adaptive",
      full_refresh_interval: 0,
      retry_full: false,
    });
    expect(
      normalizeTrackerConfig({ generation_mode: "unsupported", full_refresh_interval: -1 }),
    ).toMatchObject({
      generation_mode: "full",
      full_refresh_interval: 20,
    });
  });

  it("lists nested and named-character leaf changes, including additions", () => {
    expect(
      changedSnapshotFields(
        {
          location: "new",
          meta: { mood: "calm", weather: "rain" },
          characters: [{ name: "Mira", outfit: "red" }],
        },
        {
          location: "old",
          meta: { mood: "tense", weather: "rain" },
          characters: [
            { name: "Mira", outfit: "blue" },
            { name: "Kael", outfit: "coat" },
          ],
        },
      ),
    ).toEqual([
      { path: "characters[Kael].name", current: undefined, previous: "Kael" },
      { path: "characters[Kael].outfit", current: undefined, previous: "coat" },
      { path: "characters[Mira].outfit", current: "red", previous: "blue" },
      { path: "location", current: "new", previous: "old" },
      { path: "meta.mood", current: "calm", previous: "tense" },
    ]);
  });
});
