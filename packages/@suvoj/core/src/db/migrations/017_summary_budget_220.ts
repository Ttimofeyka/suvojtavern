/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { summariesConfigSchema } from "../../engine/memory/summaries";
import type { Migration } from "../migrate";
import { stmt } from "../sql";

/**
 * 017 — raise the shipped summary word budgets from 200 to 220 words and
 * widen QUOTES to 50 words with named speakers. The system prompt is
 * unchanged, so only a stored `user_prompt` still byte-identical to the
 * 200-word default is rewritten; hand-edited prompts are left alone.
 */

/** The previous (200-word) shipped user prompt — frozen historical copy. */
export const PREVIOUS_BUDGETED_SUMMARY_USER_PROMPT_200 = `<player_name>{{player_name}}</player_name>
<prior_context>{{context_str}}</prior_context>
<passage_in_question>{{story_txt}}</passage_in_question>

You are a narrative archivist. Produce a compact, high-density record of <passage_in_question> that continues from <prior_context>. Preserve facts; never invent. Speaker lines are formatted "Name: content".

Output EXACTLY these labeled sections (omit a section only if truly empty). Respect the word budget for each section and the TOTAL budget of 200 words:

EVENTS (<=60 words): state-changing beats in order - decisions, revelations, consequences. No atmospheric retelling.

ENVIRONMENT (<=25 words): only decision-relevant details (location, time/lighting, exits, key objects, present people). Omit if unchanged from <prior_context>.

QUOTES (<=40 words total): 1-3 short verbatim spoken lines that matter later (promises, threats, orders, plans, names, numbers). Copy them character-for-character; never paraphrase inside quotes; no long speeches; no narration.

RELATIONSHIPS & STATE (<=30 words): only new shifts and their causes.

OPEN THREADS (<=30 words): only NEW, CHANGED, or RESOLVED threads since <prior_context>. Do not repeat unchanged threads.

DEDUPLICATION:
- Write each fact once, in its most specific section.
- QUOTES holds the exact line; EVENTS may refer to the fact without re-quoting it.
- RELATIONSHIPS & STATE states only the delta, not a retelling of events.
- ENVIRONMENT describes only what affects the next decision/action.
- OPEN THREADS lists only unresolved items not already closed.

RULES:
- Preserve exact proper nouns, numbers, item names, titles, and dates.
- Never invent; if unsure, omit rather than guess.
- IGNORE <details> and <summary> blocks only if they contain out-of-character technical data.
- If nothing new happened, output exactly: [NO SIGNIFICANT CONTENT]
- TOTAL budget is a hard cap of 200 words. If over, remove detail - never remove exact quotes, proper nouns, numbers, or decisions.
- Output only the labeled sections; no preamble, no markdown fences, no commentary.`;

/** True for plain JSON objects. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const migration017SummaryBudget220: Migration = {
  id: 17,
  name: "summary_budget_220",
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
    if (summaries.user_prompt !== PREVIOUS_BUDGETED_SUMMARY_USER_PROMPT_200) {
      return;
    }
    const defaults = summariesConfigSchema.parse({});
    stmt(db, "UPDATE settings SET value = ? WHERE key = 'memory_config'").run(
      JSON.stringify({
        ...config,
        summaries: { ...summaries, user_prompt: defaults.user_prompt },
      }),
    );
  },
};
