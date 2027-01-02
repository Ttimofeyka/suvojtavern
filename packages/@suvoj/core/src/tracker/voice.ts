/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { TrackerData } from "./registry";

/** A literal quoted phrase — invalid in a stable style summary. */
const QUOTED_PHRASE = /(?:'[^'\n]+'|"[^"\n]+"|“[^”\n]+”|‘[^’\n]+’)/;

/** Relationship/addressee-specific phrasing such as "addresses X as ...". */
const ADDRESSEE_PHRASE =
  /\b(?:addressing|addresses?|calls?|called|calling|refers?|referred|referring|greets?|greeted|greeting)\b[^,;]*\b(?:as|to|by|with)\b/i;

function cleanVoice(voice: string): string {
  const sections = voice
    .split(";")
    .map((section) =>
      section
        .split(",")
        .filter((clause) => !QUOTED_PHRASE.test(clause) && !ADDRESSEE_PHRASE.test(clause))
        .join(",")
        .trim(),
    )
    .filter((section) => section.length > 0);
  return sections.join("; ").replace(/\s+/g, " ").trim() || "unknown";
}

/**
 * Enforces the tracker's voice-field contract after model output is parsed:
 * voice carries stable speaking style only, never a quoted phrase, addressee,
 * or relationship-specific habit. Prompt rules alone are not reliable enough.
 */
export function sanitizeTrackerVoices(data: TrackerData): TrackerData {
  const characters = data.characters;
  if (!Array.isArray(characters)) {
    return data;
  }
  return {
    ...data,
    characters: characters.map((item) => {
      if (typeof item !== "object" || item === null) {
        return item;
      }
      const { voice } = item as { voice?: unknown };
      if (typeof voice !== "string") {
        return item;
      }
      return { ...item, voice: cleanVoice(voice) };
    }),
  };
}
