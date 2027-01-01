/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, expect, it } from "bun:test";
import {
  chatsAtom,
  chatsHasMoreAtom,
  chatsLoadedAtom,
  chatsTotalAtom,
  loadMoreChats,
  refreshChatSummary,
  refreshChats,
  removeChat,
} from "./chat";
import { appStore } from "./store";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
  appStore.set(chatsAtom, []);
  appStore.set(chatsTotalAtom, 0);
  appStore.set(chatsLoadedAtom, false);
  appStore.set(chatsHasMoreAtom, false);
});

it("keeps the cursor and the other rows when promoting or deleting a loaded chat", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (url: string) => {
    requests.push(url);
    if (url.endsWith("/b/summary")) return Response.json({ id: "b", updated_at: "4" });
    if (url.endsWith("/b")) return Response.json({ ok: true });
    const cursor = new URL(url, "http://localhost").searchParams.get("cursor");
    const id = cursor ?? "a";
    return Response.json({
      items: [{ id, updated_at: id === "a" ? "3" : "2" }],
      total: id === "c" ? 2 : 3,
      next_cursor: id === "a" ? "b" : id === "b" ? "c" : null,
    });
  }) as typeof fetch;
  await refreshChats();
  const first = appStore.get(chatsAtom)[0];
  await loadMoreChats();
  await refreshChatSummary("b");
  expect(appStore.get(chatsAtom)[1]).toBe(first);
  await removeChat("b");
  expect(appStore.get(chatsTotalAtom)).toBe(2);
  await loadMoreChats();
  expect(appStore.get(chatsAtom).map((row) => row.id)).toEqual(["a", "c"]);
  expect(appStore.get(chatsHasMoreAtom)).toBe(false);
  expect(requests).toHaveLength(5);
});

it("ignores a stale summary arriving after deletion", async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("/summary")) return pending;
    if (url.endsWith("/b")) return Response.json({ ok: true });
    return Response.json({ items: [{ id: "b" }], total: 1, next_cursor: null });
  }) as typeof fetch;
  await refreshChats();
  const updating = refreshChatSummary("b");
  await removeChat("b");
  resolve(Response.json({ id: "b" }));
  await updating;
  expect(appStore.get(chatsAtom)).toEqual([]);
  expect(appStore.get(chatsTotalAtom)).toBe(0);
});
