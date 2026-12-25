/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { summariesConfigSchema } from "../../engine/memory/summaries";
import type { Migration } from "../migrate";
import { stmt } from "../sql";

/**
 * 014 — upgrade persisted summary prompts to the quote-extractive, labeled
 * format shipped with this build.
 *
 * The memory prompts live in the `memory_config` settings blob, which the
 * preset version gate never touches. Existing installs keep the old
 * "single paragraph, paraphrase dialogue" prompt forever unless they press
 * "Reset to default" — so this rewrites the two prompt fields while they are
 * still recognizably the old shipped defaults:
 *
 * - `user_prompt` is rewritten only when byte-identical to the old default;
 * - `system_prompt` is rewritten when identical to the old default OR when it
 *   starts with the old default followed by a newline — the suffix is a
 *   user-added instruction (e.g. a content policy) and is preserved verbatim;
 * - any other value is a hand-edited prompt and is left untouched.
 *
 * Every other key of `memory_config` (and other strategies' configs) is
 * preserved. A missing/corrupt row is a no-op: a migration must never make
 * startup throw.
 */

/** The old shipped summary system prompt — frozen historical copy. */
export const LEGACY_DEFAULT_SUMMARY_SYSTEM_PROMPT =
  "You are a precise narrative-state tracker. Condense the core plot progression, changing dynamics, character motivations, and situational context into a single, high-density line. Output only this summary line, no preamble, no commentary, no markdown.";

/** The old shipped summary user prompt — frozen historical copy. */
export const LEGACY_DEFAULT_SUMMARY_USER_PROMPT = `<player_name>{{player_name}}</player_name>
<prior_context>{{context_str}}</prior_context>
<passage_in_question>{{story_txt}}</passage_in_question>

You are a Narrative Compression Specialist. Your task is to condense the <passage_in_question> into a dense, coherent summary that seamlessly continues from <prior_context>.

CRITICAL FILTERING RULES:
1. IGNORE all <details> and <summary>blocks. Do not summarize technical data or hidden mechanics.
2. IGNORE empty passages or repetitive sensory details already present in <prior_context>.

SUMMARIZATION PRIORITIES (Preserve in this order):
1. PLOT & ACTION: Key physical events, decisions made, and their immediate consequences.
2. RELATIONSHIP SHIFTS: Any change in relationships between NPCs including love, hate, friendship and other specifics.
3. CHARACTER STATE: Significant changes in NPC mood or revealed motivations.
4. ATMOSPHERIC ANCHORS: 2-3 most distinctive sensory details (smell, sound, lighting) that define the scene's tone. Avoid generic descriptions.
5. DIALOGUE ESSENCE: Paraphrase key exchanges. Preserve direct quotes ONLY if they reveal character voice or contain critical information.

OUTPUT GUIDELINES:
- Write as a single, fluid paragraph (not bullet points).
- Target length: 50-100 words for standard passages; up to 175 words for complex scenes.
- Use specific names, locations, and time references.
- Maintain the original narrative tone (e.g., gritty, romantic, tense).
- If the passage contains no significant new information, output exactly: [NO SIGNIFICANT CONTENT]

Output only the summary text. No preamble, no markdown, no commentary.`;

/** True for plain JSON objects. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const migration014MemoryPromptDefaults: Migration = {
  id: 14,
  name: "memory_prompt_defaults",
  up: (db) => {
    const row = stmt<{ value: string }>(
      db,
      "SELECT value FROM settings WHERE key = 'memory_config'",
    ).get();
    if (row === null) {
      return;
    }
    let config: unknown;
    try {
      config = JSON.parse(row.value);
    } catch {
      // A corrupt row is left to the app's own schema fallback.
      return;
    }
    if (!isRecord(config) || !isRecord(config.summaries)) {
      return;
    }
    const summaries = config.summaries;
    const defaults = summariesConfigSchema.parse({});
    const next: Record<string, unknown> = { ...summaries };
    let changed = false;

    const systemPrompt = summaries.system_prompt;
    if (typeof systemPrompt === "string") {
      if (systemPrompt === LEGACY_DEFAULT_SUMMARY_SYSTEM_PROMPT) {
        next.system_prompt = defaults.system_prompt;
        changed = true;
      } else if (systemPrompt.startsWith(`${LEGACY_DEFAULT_SUMMARY_SYSTEM_PROMPT}\n`)) {
        next.system_prompt =
          defaults.system_prompt + systemPrompt.slice(LEGACY_DEFAULT_SUMMARY_SYSTEM_PROMPT.length);
        changed = true;
      }
    }
    if (summaries.user_prompt === LEGACY_DEFAULT_SUMMARY_USER_PROMPT) {
      next.user_prompt = defaults.user_prompt;
      changed = true;
    }
    if (!changed) {
      return;
    }
    stmt(db, "UPDATE settings SET value = ? WHERE key = 'memory_config'").run(
      JSON.stringify({ ...config, summaries: next }),
    );
  },
};
