/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, expect, it, mock, spyOn } from "bun:test";
import {
  chatGroupsAtom,
  chatIdAtom,
  chatTrackerAtom,
  chatTrackerErrorAtom,
  chatTrackerGeneratingAtom,
  chatTrackerRebuildAtom,
  clearAllTrackers,
  deleteMessageTracker,
  generateTracker,
} from "./chat";
import { clearNotices, noticesAtom } from "./notifications";
import { appStore } from "./store";

const originalFetch = globalThis.fetch;
const tracker = {
  enabled: true,
  chat_enabled: true,
  invisible: false,
  mechanism: "suvoj-tracker",
  render: null,
  snapshot: { message_id: "older", id: "old", schema_key: "default", created_at: "", data: {} },
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  appStore.set(chatIdAtom, null);
  appStore.set(chatTrackerAtom, null);
  appStore.set(chatTrackerErrorAtom, null);
  appStore.set(chatTrackerRebuildAtom, false);
  appStore.set(chatGroupsAtom, []);
  clearNotices();
});

it("rebuild leaves targeting to the server and marks only the returned swipe", async () => {
  appStore.set(chatIdAtom, "first");
  appStore.set(chatTrackerAtom, tracker);
  appStore.set(chatGroupsAtom, [
    {
      seq: 2,
      role: "assistant",
      name: null,
      active_id: "latest",
      variants: ["other", "latest"].map((id) => ({
        id,
        content: id,
        active: id === "latest",
        created_at: "",
        has_tracker: false,
      })),
    },
  ]);
  const result = { ...tracker, snapshot: { ...tracker.snapshot, message_id: "latest", id: "new" } };
  const fetchMock = mock(async (_url: string, _init: RequestInit) => Response.json(result));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const rebuilding = generateTracker("chronicle");
  expect(appStore.get(chatTrackerGeneratingAtom)).toBe(true);
  await Promise.all([rebuilding, generateTracker()]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("/api/chats/first/tracker/generate");
  expect(init.method).toBe("POST");
  expect(JSON.parse(String(init.body))).toEqual({ rebuild_from_chronicle: true });
  expect(appStore.get(chatTrackerAtom)).toEqual(result);
  expect(appStore.get(chatGroupsAtom)[0].variants.map((v) => v.has_tracker)).toEqual([false, true]);
  expect(appStore.get(noticesAtom)[0].kind).toBe("success");
  await generateTracker();
  expect(fetchMock.mock.calls[1][1].body).toBeUndefined();
});

it("clears all trackers and removes every transcript presence flag", async () => {
  appStore.set(chatIdAtom, "first");
  appStore.set(chatTrackerAtom, tracker);
  appStore.set(chatGroupsAtom, [
    {
      seq: 2,
      role: "assistant",
      name: null,
      active_id: "latest",
      variants: [
        {
          id: "latest",
          content: "hi",
          active: true,
          created_at: "",
          has_tracker: true,
        },
      ],
    },
  ]);
  const fetchMock = mock(async () => new Response(null, { status: 204 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  await clearAllTrackers();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/chats/first/tracker");
  expect(init.method).toBe("DELETE");
  expect(appStore.get(chatTrackerAtom)?.snapshot).toBeNull();
  expect(appStore.get(chatGroupsAtom)[0].variants[0].has_tracker).toBe(false);
});

it("deletes the selected message tracker and refreshes the displayed summary", async () => {
  appStore.set(chatIdAtom, "first");
  appStore.set(chatTrackerAtom, tracker);
  const fetchMock = mock(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    expect(url).toBe("/api/chats/first/tracker");
    return Response.json({ ...tracker, snapshot: null, render: null });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  await deleteMessageTracker("older");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/messages/older/tracker");
  expect(appStore.get(chatTrackerAtom)?.snapshot).toBeNull();
});

it("a failed rebuild keeps the displayed snapshot and retry mode", async () => {
  appStore.set(chatIdAtom, "first");
  appStore.set(chatTrackerAtom, tracker);
  globalThis.fetch = mock(async () =>
    Response.json({ error: "No Chronicle history" }, { status: 400 }),
  ) as unknown as typeof fetch;
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await generateTracker("chronicle");
  } finally {
    log.mockRestore();
  }
  expect(appStore.get(chatTrackerAtom)).toBe(tracker);
  expect(appStore.get(chatTrackerErrorAtom)).toBe("No Chronicle history");
  expect(appStore.get(chatTrackerGeneratingAtom)).toBe(false);
  expect(appStore.get(chatTrackerRebuildAtom)).toBe(true);
});
