/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ChronicleEventDto } from "./api";

/** Story-day bucket label for an event time label (`Day 12` or raw/unknown). */
export function dayKey(label: string | null | undefined): string {
  if (!label) {
    return "Time unknown";
  }
  const match = /\bDay\s+(\d+)\b/i.exec(label);
  return match?.[1] ? `Day ${match[1]}` : label;
}

/** Groups events chronologically into story-day buckets. */
export function groupEventsByDay(
  events: ReadonlyArray<ChronicleEventDto>,
): Array<{ day: string; events: ChronicleEventDto[] }> {
  const sorted = [...events].sort((a, b) => a.seq_from - b.seq_from || a.id.localeCompare(b.id));
  const groups: Array<{ day: string; events: ChronicleEventDto[] }> = [];
  for (const event of sorted) {
    const day = dayKey(event.time_label);
    const last = groups[groups.length - 1];
    if (last && last.day === day) {
      last.events.push(event);
    } else {
      groups.push({ day, events: [event] });
    }
  }
  return groups;
}
