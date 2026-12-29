/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import { createRepositories, migrations, openDatabase, runMigrations } from "@suvoj/core";
import { createApp } from "../app";

const sse = (text: string): Response =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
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

async function setup(opts?: { extraction?: string }) {
  const db = openDatabase(":memory:");
  runMigrations(db, migrations);
  const repos = createRepositories(db);
  repos.profiles.create(
    { name: "Test", base_url: "https://api.example", model: "test-model" },
    { is_default: true },
  );
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      if (init?.body) {
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push(parsed);
        if (JSON.stringify(parsed.messages ?? "").includes("chronicle archivist")) {
          return sse(opts?.extraction ?? extractionJson);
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

  it("runs background extraction in the post-response tail without blocking the reply", async () => {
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
    expect(repos.chronicle.listRecaps(chatId).length).toBeGreaterThan(0);
    expect(repos.chronicle.listEvents(chatId).length).toBeGreaterThan(0);
    // Generation request + extraction request(s) were all captured.
    expect(bodies.length).toBeGreaterThanOrEqual(2);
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
    expect(repos.chronicle.listRecaps(chatId)).toHaveLength(2);
  });
});
