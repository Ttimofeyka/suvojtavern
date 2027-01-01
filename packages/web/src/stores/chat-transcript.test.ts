/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, expect, it } from "bun:test";
import type { MessageGroup } from "../lib/api-chats";
import {
  activateVariant,
  chatGroupsAtom,
  chatHasOlderAtom,
  chatIdAtom,
  chatSummariesAtom,
  chatTrackerAtom,
  continueMessage,
  editMessage,
  enterDeleteFrom,
  performDeleteFrom,
  regenerate,
  removeMessage,
  sendMessage,
} from "./chat";
import { appStore } from "./store";

const originalFetch = globalThis.fetch;
const originalFrame = globalThis.requestAnimationFrame;
const group = (seq: number, id: string): MessageGroup => ({
  seq,
  role: "assistant",
  name: null,
  active_id: id,
  variants: [{ id, active: true, content: id, created_at: "", has_tracker: false }],
});
const first = group(8, "first");
const last = group(10, "last");
const sibling = { ...last.variants[0], id: "alt", active: false, has_tracker: true };
const tail = { ...last, variants: [...last.variants, sibling] };
const transcriptReads: string[] = [];
const done = (id: string) =>
  new Response(`data: ${JSON.stringify({ type: "done", message_id: id, content: "final" })}\n\n`);

function serve(handler: (url: string) => Response | Promise<Response> | undefined) {
  globalThis.fetch = (async (url: string) => {
    if (url.includes("/messages?")) transcriptReads.push(url);
    if (url.endsWith("/summaries")) return Response.json([]);
    if (url.endsWith("/tracker")) return Response.json(null);
    return handler(url) ?? Response.json({ ok: true });
  }) as typeof fetch;
}

beforeEach(() => {
  globalThis.requestAnimationFrame = (callback) => {
    queueMicrotask(() => callback(performance.now()));
    return 1;
  };
  transcriptReads.length = 0;
  appStore.set(chatIdAtom, "chat");
  appStore.set(chatGroupsAtom, [first, tail]);
  appStore.set(chatHasOlderAtom, true);
  appStore.set(chatSummariesAtom, []);
});

afterEach(() => {
  globalThis.requestAnimationFrame = originalFrame;
  globalThis.fetch = originalFetch;
  appStore.set(chatGroupsAtom, []);
  appStore.set(chatIdAtom, null);
  appStore.set(chatHasOlderAtom, false);
  appStore.set(chatTrackerAtom, null);
});

it("appends the saved turn and reads only the persisted assistant group", async () => {
  const reply = group(12, "reply");
  serve((url) => {
    if (url.endsWith("/messages")) return Response.json({ id: "user", seq: 11, role: "user" });
    if (url.endsWith("/generate")) return done("reply");
    if (url.endsWith("?limit=1")) return Response.json([reply]);
  });
  await sendMessage("hello");
  const rows = appStore.get(chatGroupsAtom);
  expect(rows.map((row) => row.active_id)).toEqual(["first", "last", "user", "reply"]);
  expect(rows[0]).toBe(first);
  expect(rows[1]).toBe(tail);
  expect(transcriptReads).toEqual(["/api/chats/chat/messages?limit=1"]);
});

it("replaces only the tail on regenerate and continue, preserving server tracker flags", async () => {
  const reply = {
    ...tail,
    active_id: sibling.id,
    variants: [
      { ...last.variants[0], active: false },
      { ...sibling, active: true },
    ],
  };
  serve((url) => (url.endsWith("/generate") ? done(sibling.id) : Response.json([reply])));
  await regenerate();
  expect(appStore.get(chatGroupsAtom)[1]).toEqual(reply);
  reply.variants[1].content = "extended";
  reply.variants[1].has_tracker = false;
  await continueMessage();
  expect(appStore.get(chatGroupsAtom)[0]).toBe(first);
  expect(appStore.get(chatGroupsAtom)[1]).toEqual(reply);
  expect(transcriptReads).toEqual(Array(2).fill("/api/chats/chat/messages?limit=1"));
});

it("recovers the loaded range when the done id no longer matches the tail", async () => {
  const newer = group(12, "external");
  serve((url) => {
    if (url.endsWith("/generate")) return done("reply");
    if (url.endsWith("?limit=1")) return Response.json([newer]);
    return Response.json([first, tail, group(11, "reply"), newer]);
  });
  await sendMessage("");
  expect(transcriptReads.at(-1)).toBe("/api/chats/chat/messages?from=8");
  expect(appStore.get(chatGroupsAtom)).toHaveLength(4);
});

it("edits one swipe and deletes a whole position without fetching the transcript", async () => {
  serve((url) => {
    if (url.endsWith("/alt")) {
      return Response.json({ id: "alt", chat_id: "chat", seq: 10, content: "stored edit" });
    }
  });
  await activateVariant("alt");
  expect(appStore.get(chatGroupsAtom)[1]?.active_id).toBe("alt");
  const other = appStore.get(chatGroupsAtom)[1]?.variants[0];
  expect(await editMessage("alt", "edit")).toBe(true);
  const edited = appStore.get(chatGroupsAtom)[1];
  expect(edited?.variants[0]).toBe(other);
  expect(edited?.variants[1]?.content).toBe("stored edit");
  expect(edited?.variants[1]?.has_tracker).toBe(false);
  await removeMessage("alt");
  expect(appStore.get(chatGroupsAtom)).toHaveLength(1);
  expect(appStore.get(chatGroupsAtom)[0]).toBe(first);
  expect(transcriptReads).toEqual([]);
});

it("trims by seq and restores an older page after deleting the last visible group", async () => {
  serve((url) => {
    if (url.endsWith("/delete-from")) return Response.json({ deleted: 2 });
    if (url.includes("?from=")) return Response.json([]);
    if (url.includes("?limit=")) return Response.json([group(3, "older")]);
  });
  enterDeleteFrom(10);
  await performDeleteFrom();
  expect(appStore.get(chatGroupsAtom)[0]).toBe(first);
  expect(transcriptReads).toEqual([]);
  await removeMessage("first");
  expect(appStore.get(chatGroupsAtom)[0]?.seq).toBe(3);
  expect(appStore.get(chatHasOlderAtom)).toBe(false);
});

it("never reopens a chat after a late delete", async () => {
  const pending = Promise.withResolvers<Response>();
  serve((url) => (url.endsWith("/last") ? pending.promise : undefined));
  const deleting = removeMessage("last");
  appStore.set(chatIdAtom, "second");
  const switched = [group(10, "second")];
  appStore.set(chatGroupsAtom, switched);
  pending.resolve(Response.json({ ok: true }));
  await deleting;
  expect(appStore.get(chatIdAtom)).toBe("second");
  expect(appStore.get(chatGroupsAtom)).toBe(switched);
  expect(transcriptReads).toEqual([]);
});
