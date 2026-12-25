/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { summariesConfigSchema } from "../../engine/memory/summaries";
import type { Migration } from "../migrate";
import { stmt } from "../sql";

/**
 * 015 — upgrade persisted summary prompts from the unbudgeted labeled format
 * to the word-budgeted, deduplicated format shipped with this build.
 *
 * Same rules as migration 014: rewrite only prompts that still match the
 * previous shipped defaults; preserve any user-appended suffix on the system
 * prompt (newline-delimited) so custom policy clauses survive; leave
 * hand-edited prompts untouched; never throw on corrupt/missing rows.
 */

/** The previous shipped summary system prompt — frozen historical copy. */
export const PREVIOUS_DEFAULT_SUMMARY_SYSTEM_PROMPT =
  "You are a precise narrative archivist. Produce a compact, high-density record of the passage as the requested labeled sections, preserving exact quotes, names, numbers, environment details, and unresolved threads. Output only the requested sections, no preamble, no markdown fences, no commentary.";

/** The previous shipped summary user prompt — frozen historical copy. */
export const PREVIOUS_DEFAULT_SUMMARY_USER_PROMPT = `<player_name>{{player_name}}</player_name>
<prior_context>{{context_str}}</prior_context>
<passage_in_question>{{story_txt}}</passage_in_question>

You are a narrative archivist. Produce a compact, high-density record of <passage_in_question> that continues from <prior_context>. Preserve facts; never invent. Speaker lines are formatted "Name: content".

Output EXACTLY these labeled sections (omit a section only if truly empty):

EVENTS: 2-5 sentences of what happened, in order, with names, locations, times, and concrete objects. Include decisions, who made them, why, and immediate consequences.

ENVIRONMENT: 1-2 sentences with the concrete scene details at the key moment: location, time/lighting, weather, sounds, smells, notable objects, and who was present. No generic mood words.

QUOTES: Up to 3 verbatim lines from the passage, each formatted as
  Speaker: "exact wording"
Copy them character-for-character. Prefer promises, threats, orders, plans, names, numbers, and emotionally decisive lines. Never paraphrase inside quotes. Omit if no line matters.

RELATIONSHIPS & STATE: Relationship shifts and significant NPC mood/state changes with causes.

OPEN THREADS: Unresolved promises, goals, plans, mysteries, or threats that later scenes must remember.

RULES:
- Preserve exact proper nouns, numbers, item names, titles, and dates.
- Never invent; if unsure, omit rather than guess.
- IGNORE <details> and <summary> blocks only if they contain out-of-character technical data.
- If nothing new happened, output exactly: [NO SIGNIFICANT CONTENT]
- Output only the labeled sections; no preamble, no markdown fences, no commentary.`;

/** True for plain JSON objects. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const migration015BudgetedSummaryPrompts: Migration = {
  id: 15,
  name: "budgeted_summary_prompts",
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
      if (systemPrompt === PREVIOUS_DEFAULT_SUMMARY_SYSTEM_PROMPT) {
        next.system_prompt = defaults.system_prompt;
        changed = true;
      } else if (systemPrompt.startsWith(`${PREVIOUS_DEFAULT_SUMMARY_SYSTEM_PROMPT}\n`)) {
        next.system_prompt =
          defaults.system_prompt +
          systemPrompt.slice(PREVIOUS_DEFAULT_SUMMARY_SYSTEM_PROMPT.length);
        changed = true;
      }
    }
    if (summaries.user_prompt === PREVIOUS_DEFAULT_SUMMARY_USER_PROMPT) {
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
