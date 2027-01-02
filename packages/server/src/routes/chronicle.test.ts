/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import { createRepositories, migrations, openDatabase, runMigrations } from "@suvoj/core";
import { createApp } from "../app";
import { waitForChronicleBackground } from "../chronicle/background";

const sse = (text: string, finishReason?: string): Response =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: finishReason }] })}\n\n`,
          ),
        );
        c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        c.close();
      },
    }),
  );

const extractionJson = JSON.stringify({
  events: [
    {
      event_type: "event",
      summary: "Mira took the silver key.",
      characters: ["Mira"],
      keywords: ["silver", "key"],
      importance: 8,
      source_seqs: [1, 2],
    },
  ],
  recap: "Mira takes the silver key.",
  dossier_patches: [
    {
      kind: "npc",
      name: "Mira",
      operations: [{ op: "add", fact: "Mira has the silver key.", source_seqs: [1] }],
    },
  ],
});

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function setup(opts?: {
  extraction?: string;
  finishReason?: string;
  /** Parks the Chronicle extraction call until resolved. */
  extractionGate?: Promise<void>;
  /** Fires once the Chronicle extraction request has actually started. */
  onExtractionStarted?: () => void;
  /** Response body for a tracker generation call. */
  tracker?: string;
  /** Parks the tracker generation call until resolved. */
  trackerGate?: Promise<void>;
  /** Fires once the tracker generation request has actually started. */
  onTrackerStarted?: () => void;
}) {
  const db = openDatabase(":memory:");
  runMigrations(db, migrations);
  const repos = createRepositories(db);
  repos.profiles.create(
    { name: "Test", base_url: "https://api.example", model: "test-model" },
    { is_default: true },
  );
  const bodies: Record<string, unknown>[] = [];
  const trackerResponse =
    opts?.tracker ??
    JSON.stringify({
      story_time: "Day 2, morning",
      time_confidence: "exact",
      time_since_last: "1 day",
    });
  const fetchImpl = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      if (init?.body) {
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push(parsed);
        const promptText = JSON.stringify(parsed.messages ?? "");
        if (promptText.includes("Scene Tracker Assistant")) {
          opts?.onTrackerStarted?.();
          if (opts?.trackerGate) {
            await opts.trackerGate;
          }
          return sse(trackerResponse);
        }
        if (promptText.includes("chronicle archivist")) {
          opts?.onExtractionStarted?.();
          if (opts?.extractionGate) {
            await opts.extractionGate;
          }
          return sse(opts?.extraction ?? extractionJson, opts?.finishReason);
        }
      }
      return sse("Generated reply.");
    },
    { preconnect: () => {} },
  );
  const app = createApp(db, { fetchImpl, pluginsDir: null });
  const character = repos.characters.create({ name: "Hero" });
  const chat = repos.chats.create({ character_id: character.id });
  for (let i = 1; i <= 10; i++) {
    repos.messages.insertMessage(chat.id, {
      role: i % 2 ? "user" : "assistant",
      content: `Message ${i}`,
    });
  }
  return { app, repos, chatId: chat.id, bodies };
}

describe("Chronicle routes", () => {
  it("pages events from the newest end, preserving order, global facets and coverage", async () => {
    const { app, repos, chatId } = await setup();
    const url = `/api/chats/${chatId}/chronicle`;
    for (let seq = 1; seq <= 23; seq++) {
      repos.chronicle.createEvent(chatId, {
        seq_from: seq,
        seq_to: seq,
        summary: `Event ${seq}`,
        content_hash: `hash-${seq}`,
        characters: [seq === 1 ? "Ana" : "Mira"],
        locations: [seq === 2 ? "Bay" : "Hill"],
        importance: seq === 3 ? 2 : 9,
        quotes: seq <= 4 ? ["Лунный свет"] : [],
        embedding: seq === 4 ? new Float32Array([1, 0]) : null,
        open_threads: seq === 1 ? ["Hidden treasure"] : [],
      });
    }
    repos.chronicle.createRecap(chatId, { seq_from: 1, seq_to: 5, recap: "The escape" });
    const get = async (query: string) =>
      (await (await app.request(url + query)).json()) as {
        events: { seq_from: number; has_embedding: boolean }[];
        pagination: { page: number; pages: number; total: number };
      };
    const legacy = await get("");
    expect(legacy.events).toHaveLength(23);
    expect(legacy).not.toHaveProperty("pagination");
    const first = await get("?section=events&page=0");
    expect(first.events).toEqual(legacy.events.slice(3));
    expect(first).toMatchObject({
      recaps: [],
      threads: [],
      dossiers: [],
      failures: [],
      coverage: { windows: 1, covered_from: 1, covered_to: 5 },
      pagination: {
        page: 1,
        pages: 2,
        total: 23,
        characters: ["Ana", "Mira"],
        locations: ["Bay", "Hill"],
        counts: { events: 23, threads: 1, recaps: 1, dossiers: 0, failures: 0 },
      },
    });
    const last = await get("?section=events&page=99");
    expect(last.pagination.page).toBe(2);
    expect(last.events).toEqual(legacy.events.slice(0, 3));
    const filtered = await get(
      "?section=events&q=ННЫЙ&character=Mira&location=Hill&min_importance=8",
    );
    expect(filtered.pagination).toMatchObject({ total: 1, counts: { events: 23 } });
    expect(filtered.events).toMatchObject([{ seq_from: 4, has_embedding: true }]);
    expect(filtered.events[0]).not.toHaveProperty("embedding");
    expect((await get("?section=events&q=none&page=2")).pagination).toMatchObject({
      page: 1,
      pages: 1,
      total: 0,
    });
    expect((await app.request(`${url}?section=invalid`)).status).toBe(400);
  });

  it("searches each section independently and lists lightweight retry ranges", async () => {
    const { app, repos, chatId } = await setup();
    const url = `/api/chats/${chatId}/chronicle`;
    const range = { seq_from: 1, seq_to: 5 };
    repos.chronicle.createEvent(chatId, {
      ...range,
      summary: "The beginning",
      content_hash: "hash",
      open_threads: ["Mystery"],
    });
    repos.chronicle.createRecap(chatId, { ...range, recap: "The escape" });
    repos.chronicle.createDossier(chatId, {
      kind: "npc",
      name: "Mira",
      facts: [{ fact: "Lost key", status: "expired" }],
    });
    const failure = repos.chronicle.createFailure(chatId, {
      ...range,
      error: "Parse",
      raw_output: "Malformed",
    });
    for (const [section, q] of [
      ["threads", "YST"],
      ["recaps", "esc"],
      ["dossiers", "key"],
      ["failures", "form"],
    ] as const) {
      for (const needle of [q, "absent"]) {
        const response = await app.request(`${url}?section=${section}&q=${needle}`);
        const data = (await response.json()) as Record<string, unknown>;
        const total = Number(needle === q);
        expect(data[section]).toHaveLength(total);
        expect(data.events).toEqual([]);
        expect(data.pagination).toMatchObject({
          total,
          counts: { events: 1, threads: 1, recaps: 1, dossiers: 1, failures: 1 },
        });
      }
    }
    expect(await (await app.request(`${url}/failures`)).json()).toEqual([failure]);
    expect(await (await app.request(`${url}/failures?ranges=1`)).json()).toEqual([range]);
  });

  it("exposes config endpoints and stores memory_config.chronicle", async () => {
    const { app, repos } = await setup();
    repos.settings.set("memory_config", { summaries: { chunk_size: 4 } });
    const getRes = await app.request("/api/chronicle/config");
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { config: Record<string, unknown> };
    expect(getBody.config.extraction_window_size).toBe(10);

    const putRes = await app.request(
      "/api/chronicle/config",
      jsonInit("PUT", { extraction_window_size: 12, memory_budget_tokens: 4000 }),
    );
    expect(putRes.status).toBe(200);
    const raw = repos.settings.get<Record<string, unknown>>("memory_config");
    expect((raw?.summaries as Record<string, unknown> | undefined)?.chunk_size).toBe(4);
    expect((raw?.chronicle as Record<string, unknown> | undefined)?.extraction_window_size).toBe(
      12,
    );
  });

  it("reports empty model output and the finish reason in rebuild progress", async () => {
    const { app, repos, chatId, bodies } = await setup({ extraction: "", finishReason: "length" });
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        retry_attempts: 0,
        extraction_max_tokens: 12128,
        extraction_reasoning_tokens: 4096,
      },
    });
    const url = `/api/chats/${chatId}/chronicle`;
    await app.request(`${url}/rebuild`, jsonInit("POST", { action: "start" }));
    for (
      let i = 0;
      i < 100 && repos.chronicle.getState(chatId)?.rebuild_status === "running";
      i++
    ) {
      await Bun.sleep(5);
    }
    const res = await app.request(`${url}/status`);
    const status = (await res.json()) as { status: string; progress: { last_error: string } };
    expect(status.status).toBe("failed");
    expect(repos.chronicle.listFailures(chatId)[0]?.error).toBe(status.progress.last_error);
    expect(status.progress.last_error).toContain("empty answer");
    expect(status.progress.last_error).toContain("finish_reason: length");
    expect(bodies[0]?.max_tokens).toBe(16224);
    expect(status.progress.last_error).toContain("16224 tokens");
    expect(status.progress.last_error).not.toContain("tracker");
    expect(status.progress.last_error).toContain("did not report completion token usage");
  });

  it("rebuilds, lists, edits, regenerates, deletes events and clears chat data", async () => {
    const { app, repos, chatId } = await setup();
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        extract_min_messages: 5,
        retry_attempts: 0,
        max_windows_per_run: 10,
      },
    });

    const startRes = await app.request(
      `/api/chats/${chatId}/chronicle/rebuild`,
      jsonInit("POST", { action: "start" }),
    );
    expect(startRes.status).toBe(200);
    // Poll until the background rebuild finishes.
    let status: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      const statusRes = await app.request(`/api/chats/${chatId}/chronicle/status`);
      status = (await statusRes.json()) as Record<string, unknown>;
      if (status.status === "idle" && status.progress) {
        break;
      }
      await Bun.sleep(5);
    }
    expect(status.status).toBe("idle");

    const listRes = await app.request(`/api/chats/${chatId}/chronicle`);
    expect(listRes.status).toBe(200);
    const payload = (await listRes.json()) as {
      recaps: Array<{ seq_from: number; seq_to: number }>;
      events: Array<{ id: string; summary: string; has_embedding: boolean }>;
      dossiers: Array<{ name: string }>;
      failures: unknown[];
      current_story_time: { label: string };
      extraction_status: {
        state: string;
        pending_windows: number;
        last_processed_seq: number | null;
        latest_seq: number | null;
      };
    };
    expect(payload.recaps.length).toBe(2);
    expect(payload.events.length).toBe(1);
    expect(payload.dossiers[0]?.name).toBe("Mira");
    expect(payload.failures).toEqual([]);
    expect(payload.current_story_time.label).toContain("Day");
    expect(payload.extraction_status.state).toBe("up_to_date");
    expect(payload.extraction_status.pending_windows).toBe(0);
    expect(payload.extraction_status.last_processed_seq).toBe(10);
    expect(payload.extraction_status.latest_seq).toBe(10);

    const eventId = payload.events[0]?.id ?? "";
    const patchRes = await app.request(
      `/api/chats/${chatId}/chronicle/events/${eventId}`,
      jsonInit("PATCH", { summary: "Mira hid the silver key.", importance: 9 }),
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { summary: string; importance: number };
    expect(patched.summary).toBe("Mira hid the silver key.");
    expect(patched.importance).toBe(9);
    expect(repos.chronicle.searchEventsFts(chatId, "hid", 10)).toHaveLength(1);

    // Editing embedding-relevant fields clears the stale vector.
    repos.chronicle.setEventEmbedding(eventId, new Float32Array([1, 0]), "test-embed", 2);
    const charPatch = await app.request(
      `/api/chats/${chatId}/chronicle/events/${eventId}`,
      jsonInit("PATCH", { characters: ["Mira", "Guard"], keywords: ["silver", "hidden"] }),
    );
    expect(charPatch.status).toBe(200);
    const charPatched = (await charPatch.json()) as { has_embedding: boolean };
    expect(charPatched.has_embedding).toBe(false);
    expect(repos.chronicle.getEvent(eventId)?.embedding).toBeNull();

    const regenRes = await app.request(
      `/api/chats/${chatId}/chronicle/regenerate`,
      jsonInit("POST", { seq_from: 1, seq_to: 5 }),
    );
    expect(regenRes.status).toBe(200);

    const afterRegen = (await (await app.request(`/api/chats/${chatId}/chronicle`)).json()) as {
      events: Array<{ id: string }>;
    };
    const currentEventId = afterRegen.events[0]?.id ?? "";
    const deleteEventRes = await app.request(
      `/api/chats/${chatId}/chronicle/events/${currentEventId}`,
      { method: "DELETE" },
    );
    expect(deleteEventRes.status).toBe(200);

    const failuresRes = await app.request(`/api/chats/${chatId}/chronicle/failures`);
    expect(failuresRes.status).toBe(200);

    const clearRes = await app.request(`/api/chats/${chatId}/chronicle`, {
      method: "DELETE",
    });
    expect(clearRes.status).toBe(200);
    expect(repos.chronicle.listRecaps(chatId)).toEqual([]);
    expect(repos.chronicle.listDossiers(chatId)).toEqual([]);
  });

  it("reports extraction status and repairs failures on successful regenerate", async () => {
    const { app, repos, chatId } = await setup();
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        extract_min_messages: 5,
        retry_attempts: 0,
      },
    });
    repos.chronicle.createFailure(chatId, {
      kind: "extraction",
      seq_from: 1,
      seq_to: 5,
      raw_output: "{",
      error: "Unterminated string",
    });

    const before = (await (await app.request(`/api/chats/${chatId}/chronicle`)).json()) as {
      extraction_status: {
        state: string;
        pending_windows: number;
        pending_messages: number;
        failures: number;
        latest_seq: number | null;
      };
      failures: unknown[];
    };
    expect(before.extraction_status.state).toBe("needs_repair");
    expect(before.extraction_status.failures).toBe(1);
    expect(before.extraction_status.pending_windows).toBe(2);
    expect(before.extraction_status.pending_messages).toBe(10);
    expect(before.extraction_status.latest_seq).toBe(10);

    const retry = await app.request(
      `/api/chats/${chatId}/chronicle/regenerate`,
      jsonInit("POST", { seq_from: 1, seq_to: 5 }),
    );
    expect(retry.status).toBe(200);
    expect(repos.chronicle.listFailures(chatId)).toEqual([]);

    const after = (await (await app.request(`/api/chats/${chatId}/chronicle`)).json()) as {
      extraction_status: { state: string; pending_windows: number; failures: number };
    };
    expect(after.extraction_status.failures).toBe(0);
    expect(after.extraction_status.pending_windows).toBe(1);
    expect(after.extraction_status.state).toBe("catching_up");

    const statusRes = await app.request(`/api/chats/${chatId}/chronicle/status`);
    const statusBody = (await statusRes.json()) as {
      extraction_status: { state: string; pending_windows: number };
    };
    expect(statusBody.extraction_status.state).toBe("catching_up");
    expect(statusBody.extraction_status.pending_windows).toBe(1);
  });

  it("pauses, resumes, and cancels a rebuild", async () => {
    const { app, repos, chatId } = await setup();
    repos.settings.set("memory_config", {
      chronicle: { extraction_window_size: 5, extract_min_messages: 5 },
    });
    const start = await app.request(
      `/api/chats/${chatId}/chronicle/rebuild`,
      jsonInit("POST", { action: "start" }),
    );
    expect(start.status).toBe(200);
    const pause = await app.request(
      `/api/chats/${chatId}/chronicle/rebuild`,
      jsonInit("POST", { action: "pause" }),
    );
    expect(pause.status).toBe(200);
    const pauseBody = (await pause.json()) as { status: string };
    expect(["paused", "idle"]).toContain(pauseBody.status);
    const resume = await app.request(
      `/api/chats/${chatId}/chronicle/rebuild`,
      jsonInit("POST", { action: "resume" }),
    );
    expect(resume.status).toBe(200);
    const cancel = await app.request(
      `/api/chats/${chatId}/chronicle/rebuild`,
      jsonInit("POST", { action: "cancel" }),
    );
    expect(cancel.status).toBe(200);
    const cancelBody = (await cancel.json()) as { status: string };
    expect(cancelBody.status).toBe("idle");
  });

  it("reconciles an orphaned running rebuild status after restart", async () => {
    const { app, repos, chatId } = await setup();
    repos.chronicle.updateState(chatId, {
      rebuild_status: "running",
      rebuild_progress: { phase: "running", completed_windows: 1 },
    });
    const res = await app.request(`/api/chats/${chatId}/chronicle/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      progress: { phase?: string; interrupted?: boolean } | null;
    };
    expect(body.status).toBe("idle");
    expect(body.progress?.phase).toBe("interrupted");
    expect(body.progress?.interrupted).toBe(true);
    expect(repos.chronicle.getState(chatId)?.rebuild_status).toBe("idle");
  });

  it("runs background extraction detached from the reply stream", async () => {
    const { app, repos, chatId, bodies } = await setup();
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        extract_min_messages: 5,
        retry_attempts: 0,
        max_windows_per_run: 10,
      },
    });
    // A real user send persists the user turn before generation starts; that
    // user turn is what arms the post-response Chronicle pass.
    repos.messages.insertMessage(chatId, { role: "user", content: "Next turn" });
    const res = await app.request(`/api/chats/${chatId}/generate`, jsonInit("POST", {}));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"done"');
    // The pass is detached: wait for it explicitly before asserting its rows.
    await waitForChronicleBackground();
    expect(repos.chronicle.listRecaps(chatId).length).toBeGreaterThan(0);
    expect(repos.chronicle.listEvents(chatId).length).toBeGreaterThan(0);
    // Generation request + extraction request(s) were all captured.
    expect(bodies.length).toBeGreaterThanOrEqual(2);
  });

  it("closes the reply stream while Chronicle extraction is still in flight", async () => {
    let releaseExtraction = (): void => {};
    const extractionGate = new Promise<void>((resolve) => {
      releaseExtraction = resolve;
    });
    let markExtractionStarted = (): void => {};
    const extractionStarted = new Promise<void>((resolve) => {
      markExtractionStarted = resolve;
    });
    const { app, repos, chatId } = await setup({
      extractionGate,
      onExtractionStarted: markExtractionStarted,
    });
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        extract_min_messages: 5,
        retry_attempts: 0,
        max_windows_per_run: 10,
      },
    });
    repos.messages.insertMessage(chatId, { role: "user", content: "Next turn" });
    const res = await app.request(`/api/chats/${chatId}/generate`, jsonInit("POST", {}));
    expect(res.status).toBe(200);
    const textPromise = res.text();
    await extractionStarted;

    // The extraction call is parked, yet the reply stream must still finish.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("reply stream waited for Chronicle extraction")),
        1000,
      );
    });
    let text: string;
    try {
      text = await Promise.race([textPromise, timeout]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
    expect(text).toContain('"type":"done"');
    expect(repos.chronicle.listRecaps(chatId)).toEqual([]);

    releaseExtraction();
    await waitForChronicleBackground();
    expect(repos.chronicle.listRecaps(chatId).length).toBeGreaterThan(0);
  });

  it("drops an extraction whose window changed while the call was in flight", async () => {
    let releaseExtraction = (): void => {};
    const extractionGate = new Promise<void>((resolve) => {
      releaseExtraction = resolve;
    });
    let markExtractionStarted = (): void => {};
    const extractionStarted = new Promise<void>((resolve) => {
      markExtractionStarted = resolve;
    });
    const { app, repos, chatId } = await setup({
      extractionGate,
      onExtractionStarted: markExtractionStarted,
    });
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        extract_min_messages: 5,
        retry_attempts: 0,
        max_windows_per_run: 10,
      },
    });
    repos.messages.insertMessage(chatId, { role: "user", content: "Next turn" });
    const res = await app.request(`/api/chats/${chatId}/generate`, jsonInit("POST", {}));
    const textPromise = res.text();
    await extractionStarted;

    const edited = repos.messages.listActive(chatId).find((message) => message.seq === 3);
    if (!edited) {
      throw new Error("expected message at seq 3");
    }
    repos.messages.editMessageContent(edited.id, "Edited while extracting");
    releaseExtraction();
    await textPromise;
    await waitForChronicleBackground();

    expect(repos.chronicle.listRecaps(chatId)).toEqual([]);
    expect(repos.chronicle.listFailures(chatId)).toEqual([]);
  });

  it("cancels in-flight background extraction when Chronicle data is cleared", async () => {
    let releaseExtraction = (): void => {};
    const extractionGate = new Promise<void>((resolve) => {
      releaseExtraction = resolve;
    });
    let markExtractionStarted = (): void => {};
    const extractionStarted = new Promise<void>((resolve) => {
      markExtractionStarted = resolve;
    });
    const { app, repos, chatId } = await setup({
      extractionGate,
      onExtractionStarted: markExtractionStarted,
    });
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        extract_min_messages: 5,
        retry_attempts: 0,
        max_windows_per_run: 10,
      },
    });
    repos.messages.insertMessage(chatId, { role: "user", content: "Next turn" });
    const res = await app.request(`/api/chats/${chatId}/generate`, jsonInit("POST", {}));
    const textPromise = res.text();
    await extractionStarted;

    const clear = await app.request(`/api/chats/${chatId}/chronicle`, { method: "DELETE" });
    expect(clear.status).toBe(200);
    releaseExtraction();
    await textPromise;
    await waitForChronicleBackground();

    expect(repos.chronicle.listRecaps(chatId)).toEqual([]);
  });

  it("cancels an in-flight rebuild when the chat is deleted", async () => {
    let releaseExtraction = (): void => {};
    const extractionGate = new Promise<void>((resolve) => {
      releaseExtraction = resolve;
    });
    let markExtractionStarted = (): void => {};
    const extractionStarted = new Promise<void>((resolve) => {
      markExtractionStarted = resolve;
    });
    const { app, repos, chatId } = await setup({
      extractionGate,
      onExtractionStarted: markExtractionStarted,
    });
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        extract_min_messages: 5,
        retry_attempts: 0,
      },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const start = await app.request(
        `/api/chats/${chatId}/chronicle/rebuild`,
        jsonInit("POST", { action: "start" }),
      );
      expect(start.status).toBe(200);
      await extractionStarted;
      const del = await app.request(`/api/chats/${chatId}`, { method: "DELETE" });
      expect(del.status).toBe(200);
      releaseExtraction();
      await Bun.sleep(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      releaseExtraction();
    }
  });

  it("defers swiped/regenerated window re-extraction until the next user turn", async () => {
    const { app, repos, chatId, bodies } = await setup();
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 5,
        extract_min_messages: 5,
        retry_attempts: 0,
        max_windows_per_run: 10,
      },
    });
    // Normal user turn: extracts the 1–5 and 6–10 windows after the reply.
    repos.messages.insertMessage(chatId, { role: "user", content: "Turn 11" });
    const first = await app.request(`/api/chats/${chatId}/generate`, jsonInit("POST", {}));
    expect(first.status).toBe(200);
    await first.text();
    await waitForChronicleBackground();
    expect(repos.chronicle.listRecaps(chatId)).toHaveLength(2);

    // Simulate a swipe/edit invalidating the window containing message 10.
    repos.chronicle.invalidateRanges(chatId, [10]);
    const callsBeforeSwipe = bodies.length;
    const swipe = await app.request(
      `/api/chats/${chatId}/generate`,
      jsonInit("POST", { regenerate: true }),
    );
    expect(swipe.status).toBe(200);
    await swipe.text();
    // Only the main generation call happened; no Chronicle extraction.
    const extractionCallsAfterSwipe = bodies
      .slice(callsBeforeSwipe)
      .filter((body) => JSON.stringify(body.messages ?? "").includes("chronicle archivist"));
    expect(extractionCallsAfterSwipe).toHaveLength(0);
    expect(repos.chronicle.listRecaps(chatId)).toHaveLength(1);

    // The next real user turn picks up the dirty window once.
    repos.messages.insertMessage(chatId, { role: "user", content: "Turn after swipe" });
    const next = await app.request(`/api/chats/${chatId}/generate`, jsonInit("POST", {}));
    expect(next.status).toBe(200);
    await next.text();
    await waitForChronicleBackground();
    expect(repos.chronicle.listRecaps(chatId)).toHaveLength(2);
  });

  it("waits for the after_reply tracker snapshot before resolving story time", async () => {
    let releaseTracker = (): void => {};
    const trackerGate = new Promise<void>((resolve) => {
      releaseTracker = resolve;
    });
    let markTrackerStarted = (): void => {};
    const trackerStarted = new Promise<void>((resolve) => {
      markTrackerStarted = resolve;
    });
    let extractionStarted = false;
    const { app, repos, chatId } = await setup({
      trackerGate,
      onTrackerStarted: markTrackerStarted,
      onExtractionStarted: () => {
        extractionStarted = true;
      },
    });
    repos.settings.set("tracker_config", { enabled: true, auto_mode: "after_reply" });
    repos.settings.set("memory_strategy", "chronicle");
    repos.settings.set("memory_config", {
      chronicle: {
        extraction_window_size: 6,
        extract_min_messages: 5,
        retry_attempts: 0,
        max_windows_per_run: 10,
      },
    });
    const seq10 = repos.messages.listActive(chatId).find((message) => message.seq === 10);
    if (!seq10) {
      throw new Error("expected message at seq 10");
    }
    repos.trackers.create(chatId, {
      message_id: seq10.id,
      data: { story_time: "Day 1, morning", time_confidence: "exact" },
    });
    repos.messages.insertMessage(chatId, { role: "user", content: "Turn 11" });

    const res = await app.request(`/api/chats/${chatId}/generate`, jsonInit("POST", {}));
    expect(res.status).toBe(200);
    const textPromise = res.text();
    await trackerStarted;
    // Give any incorrectly early Chronicle request time to appear before the
    // tracker response is released.
    await Bun.sleep(20);
    const startedBeforeTrackerFinished = extractionStarted;
    releaseTracker();
    const text = await textPromise;
    expect(startedBeforeTrackerFinished).toBe(false);
    expect(text).toContain('"type":"done"');
    await waitForChronicleBackground();
    const latest = repos.chronicle
      .listRecaps(chatId)
      .sort((a, b) => a.seq_to - b.seq_to)
      .at(-1);
    expect(latest?.seq_from).toBe(7);
    expect(latest?.seq_to).toBe(12);
    expect(latest?.time_to).toBe("Day 2, morning");
  });
});
