/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import { sanitizeTrackerVoices } from "./voice";

describe("sanitizeTrackerVoices", () => {
  it("strips addressee phrases while preserving the general style", () => {
    expect(
      sanitizeTrackerVoices({
        characters: [
          {
            name: "XGaster",
            voice:
              "Calm, formal and measured; precise declarative sentences and clinical vocabulary, addressing allies as 'my friend'",
          },
          {
            name: "Ink",
            voice: "Dry, laconic, painterly phrasing; says 'my friend' to XGaster",
          },
        ],
      }),
    ).toEqual({
      characters: [
        {
          name: "XGaster",
          voice: "Calm, formal and measured; precise declarative sentences and clinical vocabulary",
        },
        { name: "Ink", voice: "Dry, laconic, painterly phrasing" },
      ],
    });
  });

  it("uses unknown when only transient speech details were present", () => {
    expect(
      sanitizeTrackerVoices({
        characters: [{ name: "Ink", voice: "Addresses XGaster as 'my friend'" }],
      }),
    ).toEqual({ characters: [{ name: "Ink", voice: "unknown" }] });
  });

  it("leaves stable style descriptions and non-character fields untouched", () => {
    const data = {
      location: "Tavern",
      characters: [{ name: "Mira", voice: "Dry, clipped, swears like a sailor" }],
    };
    expect(sanitizeTrackerVoices(data)).toEqual(data);
  });
});
