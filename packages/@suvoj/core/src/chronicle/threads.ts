/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ChronicleEvent, ChronicleRecap, ThreadUpdate } from "../schema/chronicle";
import { contentHash, tokenSet } from "./dedupe";

export interface ChronicleThread {
  id: string;
  event_id: string;
  title: string;
  status: ThreadUpdate["status"];
  history: [ThreadUpdate, ...ThreadUpdate[]];
}

// Derive the opening from the original event, including pre-lifecycle data.
// Re-extracting identical evidence must not strand subsequent transitions
// simply because the replacement event has a different database UUID.
export function chronicleThreads(
  events: readonly Pick<
    ChronicleEvent,
    "id" | "seq_from" | "seq_to" | "open_threads" | "summary"
  >[],
  recaps: readonly ChronicleRecap[],
  through = Infinity,
): ChronicleThread[] {
  const threads = new Map<string, ChronicleThread>();
  for (const event of events) {
    if (event.seq_to > through) continue;
    for (const raw of event.open_threads) {
      const title = raw.trim();
      if (!title) continue;
      const id = `${event.seq_from}-${contentHash(title.toLowerCase())}`;
      threads.set(id, {
        id,
        event_id: event.id,
        title,
        status: "open",
        history: [{ thread_id: id, seq: event.seq_to, status: "open", reason: event.summary }],
      });
    }
  }
  const updates = recaps.flatMap((recap) =>
    recap.thread_updates.filter(
      (update) =>
        update.seq >= recap.seq_from && update.seq <= recap.seq_to && update.seq <= through,
    ),
  );
  for (const update of updates.sort((a, b) => a.seq - b.seq)) {
    const thread = threads.get(update.thread_id);
    if (!thread || update.seq <= thread.history[0].seq || thread.status === update.status) continue;
    thread.status = update.status;
    thread.history.push(update);
  }
  return [...threads.values()];
}

/** Closed threads remain candidates: the passage may overturn a previous resolution. */
export function threadContext(threads: ChronicleThread[], passage: string): string {
  const tokens = tokenSet(passage);
  return threads
    .map((thread) => {
      const last = thread.history.at(-1) ?? thread.history[0];
      const overlap = [...tokenSet(thread.title)].filter((token) => tokens.has(token)).length;
      return {
        score: overlap * 2 + Number(thread.status === "open"),
        seq: last.seq,
        text: `${thread.id} [${thread.status}] ${thread.title.slice(0, 200)}${thread.history.length > 1 ? ` — ${last.reason.slice(0, 160)}` : ""}`,
      };
    })
    .sort((a, b) => b.score - a.score || b.seq - a.seq)
    .slice(0, 30)
    .map((item) => item.text)
    .join("\n");
}

/** Score against current state, not the historical event's original flags. */
export function projectThreadState(
  events: ChronicleEvent[],
  threads: ChronicleThread[],
): ChronicleEvent[] {
  const byEvent = new Map<string, ChronicleThread[]>();
  for (const thread of threads) {
    const group = byEvent.get(thread.event_id) ?? [];
    group.push(thread);
    byEvent.set(thread.event_id, group);
  }
  return events.map((event) => {
    const group = byEvent.get(event.id);
    if (!group?.some((thread) => thread.history.length > 1)) return event;
    const open = group.filter((thread) => thread.status === "open");
    const changes = group
      .filter((thread) => thread.history.length > 1)
      .map((thread) => {
        const last = thread.history.at(-1) ?? thread.history[0];
        const status = last.status === "open" ? "reopened" : last.status;
        return `${thread.title} — ${status} (#${last.seq}): ${last.reason}`;
      });
    return {
      ...event,
      open_threads: open.map((thread) => thread.title),
      should_persist: event.should_persist && open.length > 0,
      summary: `${event.summary} [Latest thread status: ${changes.join("; ")}]`,
    };
  });
}
