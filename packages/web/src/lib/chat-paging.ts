/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ChatSummaryInfo } from "./api-chats";

/** Retained search hits and chats promoted during a page request may occur
 * again. Never let a stale page replace their newer summaries. */
export function mergeChatPages(
  existing: ChatSummaryInfo[],
  incoming: ChatSummaryInfo[],
): ChatSummaryInfo[] {
  const seen = new Set(existing.map((chat) => chat.id));
  const appended = incoming.filter((chat) => !seen.has(chat.id));
  // A retained search hit can be older than the entire incoming page.
  const result = existing.concat(appended);
  if ((existing.at(-1)?.updated_at ?? "") < (appended[0]?.updated_at ?? "")) {
    result.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }
  return result;
}

/** Most mutations promote one row. Keep unrelated object identities intact,
 * even when responses for two different chats land in reverse order. */
export function upsertChat(rows: ChatSummaryInfo[], next: ChatSummaryInfo): ChatSummaryInfo[] {
  const result = rows.filter((row) => row.id !== next.id);
  const index = result.findIndex(
    (row) =>
      row.updated_at < next.updated_at || (row.updated_at === next.updated_at && row.id < next.id),
  );
  result.splice(index < 0 ? result.length : index, 0, next);
  return result;
}
