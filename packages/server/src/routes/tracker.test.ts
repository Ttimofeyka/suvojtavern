/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from "bun:test";
import { createRepositories, migrations, openDatabase, runMigrations, tracker } from "@suvoj/core";
import { createApp } from "../app";

/**
 * Tracker REST routes (the Suvoj Tracker surface). The fake gateway answers
 * every chat-completions call with a fenced JSON block (the shape the
 * built-in mechanism asks for); per-test `respond` overrides decide
 * failures.
 */

const TRACKER_JSON = {
  time: "10:00:00; 01/01/2026 (Thursday)",
  location: "The tavern, back room",
};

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

/** The happy-path upstream reply: one fenced tracker JSON block. */
const trackerReply = (): Response =>
  sse(`\`\`\`json\n${JSON.stringify(TRACKER_JSON, null, 2)}\n\`\`\``);

const jsonInit = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** A two-top-level-field schema used by the split-generation tests. */
const SPLIT_SCHEMA = {
  type: "object",
  properties: { time: { type: "string" }, place: { type: "string" } },
  required: ["time", "place"],
};

/** Small strict schema used by delta integration tests. */
const DELTA_SCHEMA = {
  type: "object",
  properties: { location: { type: "string" } },
  required: ["location"],
};

const deltaTrackerConfig = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  generation_mode: "delta",
  schema_presets: {
    delta: { name: "Delta", schema: DELTA_SCHEMA, html: "", css: "" },
  },
  active_schema_key: "delta",
  ...overrides,
});

/** A tracker config whose active `split` preset assigns `place` to request 2. */
const splitTrackerConfig = (preset: Record<string, unknown> = {}): Record<string, unknown> => ({
  active_schema_key: "split",
  schema_presets: {
    split: { name: "Split", schema: SPLIT_SCHEMA, html: "", css: "", ...preset },
  },
});

/** The part number a captured request BODY carries, from the PART header. */
function partOfBody(body: Record<string, unknown>): number {
  const messages = (body.messages as Array<{ content?: string }> | undefined) ?? [];
  const text = messages.map((message) => message.content ?? "").join("\n");
  if (text.includes("**GENERATION PART 2 OF 2:**")) {
    return 2;
  }
  if (text.includes("**GENERATION PART 1 OF 2:**")) {
    return 1;
  }
  return 0;
}

/** The part number a live fetch request carries (reads its init body). */
function partOf(init?: RequestInit): number {
  return partOfBody(JSON.parse(String(init?.body)) as Record<string, unknown>);
}

/** The final (JSON-prompt) message content of a captured request body. */
function lastMessage(body: Record<string, unknown>): string {
  const messages = (body.messages as Array<{ content: string }> | undefined) ?? [];
  return messages.at(-1)?.content ?? "";
}

interface SetupOpts {
  /** Per-call upstream responses (call 1 is the first request). `init` carries
   *  the captured request body, so a test can answer order-independently. */
  respond?: (call: number, init?: RequestInit) => Response;
  /** Stored under the `tracker_config` settings key before the app builds. */
  trackerConfig?: Record<string, unknown>;
  /** User messages seeded after the greeting (default 2). */
  userMessages?: number;
  /** Whether a default connection profile exists (default true). */
  profiles?: boolean;
}

/**
 * Fresh app over a migrated in-memory db. The app is built through the REAL
 * composition root (`createApp`), so the message-deletion → tracker cascade
 * is wired exactly as in production; `pluginsDir: null` keeps plugin
 * discovery off (hermetic, matching index.test.ts). The test's `repos` set
 * wraps the same db handle, so it seeds and asserts against what the routes
 * see.
 */
async function setup(opts: SetupOpts = {}) {
  const db = openDatabase(":memory:");
  runMigrations(db, migrations);
  const repos = createRepositories(db);
  if (opts.profiles !== false) {
    repos.profiles.create(
      { name: "Default", model: "tracker-model", base_url: "https://api.example" },
      { is_default: true },
    );
  }
  // The default config is disabled — these tests exercise the tracker
  // surface, so enable it unless a test overrides it.
  repos.settings.set("tracker_config", { enabled: true, ...opts.trackerConfig });

  const bodies: Record<string, unknown>[] = [];
  let calls = 0;
  const fetchImpl = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      calls += 1;
      return opts.respond ? opts.respond(calls, init) : trackerReply();
    },
    { preconnect: () => {} },
  );
  const app = createApp(db, { fetchImpl, pluginsDir: null });

  const characterId = repos.characters.create({ name: "Aria", first_mes: "Hello!" }).id;
  const chatRes = await app.request("/api/chats", jsonInit("POST", { character_id: characterId }));
  expect(chatRes.status).toBe(201);
  const chatId = ((await chatRes.json()) as { chat: { id: string } }).chat.id;
  for (let i = 1; i <= (opts.userMessages ?? 2); i++) {
    const res = await app.request(
      `/api/chats/${chatId}/messages`,
      jsonInit("POST", { role: "user", content: `Message ${i}` }),
    );
    expect(res.status).toBe(201);
  }
  return { app, repos, bodies, chatId };
}

afterEach(() => {
  // The tracker mechanism registry is process-global and shared across test
  // files: always drop the fixture registered by the empty-plan test, even
  // when the test fails mid-way.
  tracker.unregisterTrackerMechanism("empty-plan");
});

/** Drops every active message of the chat (leaves it with zero messages). */
function emptyChat(repos: ReturnType<typeof createRepositories>, chatId: string): void {
  for (const message of repos.messages.listActive(chatId)) {
    repos.messages.deleteMessage(message.id);
  }
}

/**
 * Lets the composition root's microtask-batched tracker cascade pass run:
 * the pass was queued before this promise's resolution, so it always lands
 * first.
 */
const flushCascade = async (): Promise<void> => {
  await new Promise<void>((resolve) => queueMicrotask(resolve));
};

describe("tracker delta integration", () => {
  it("uses delta only from the latest same-schema selected position", async () => {
    const { app, bodies, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig(),
      respond: (_call, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return lastMessage(body).includes("TRACKER DELTA")
          ? sse('```json\n{"update":{"location":"market"}}\n```')
          : sse('```json\n{"location":"tavern"}\n```');
      },
    });
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    await app.request(
      `/api/chats/${chatId}/messages`,
      jsonInit("POST", { role: "user", content: "next" }),
    );
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(bodies).toHaveLength(2);
    expect(lastMessage(bodies[1] ?? {})).toContain("TRACKER DELTA");
    expect(repos.trackers.listByChat(chatId).at(-1)?.data).toEqual({ location: "market" });
  });

  it("uses all prior tracked positions for adaptive refresh intervals", async () => {
    const { app, bodies, chatId } = await setup({
      trackerConfig: deltaTrackerConfig({
        generation_mode: "adaptive",
        full_refresh_interval: 2,
        include_last_trackers: 1,
      }),
      respond: (_call, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return lastMessage(body).includes("TRACKER DELTA")
          ? sse('```json\n{"update":{"location":"market"}}\n```')
          : sse('```json\n{"location":"tavern"}\n```');
      },
    });
    for (let i = 0; i < 3; i++) {
      if (i > 0) {
        await app.request(
          `/api/chats/${chatId}/messages`,
          jsonInit("POST", { role: "user", content: `next ${i}` }),
        );
      }
      expect(
        (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
      ).toBe(200);
    }
    expect(bodies).toHaveLength(3);
    expect(lastMessage(bodies[1] ?? {})).toContain("TRACKER DELTA");
    expect(lastMessage(bodies[2] ?? {})).not.toContain("TRACKER DELTA");
  });

  it("skips delta when the latest prior snapshot has a different schema", async () => {
    const { app, bodies, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig(),
      respond: () => sse('```json\n{"location":"tavern"}\n```'),
    });
    const [first, previous] = repos.messages.listActive(chatId);
    if (!first || !previous) throw new Error("expected prior positions");
    repos.trackers.create(chatId, {
      message_id: first.id,
      data: { location: "old" },
      schema_key: "delta",
    });
    repos.trackers.create(chatId, {
      message_id: previous.id,
      data: { location: "new" },
      schema_key: "other",
    });
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(lastMessage(bodies[0] ?? {})).not.toContain("TRACKER DELTA");
  });

  it("retries malformed delta once as full and persists only the valid full result", async () => {
    const { app, bodies, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig(),
      respond: (call, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (call === 1) return sse('```json\n{"location":"tavern"}\n```');
        if (lastMessage(body).includes("TRACKER DELTA")) return sse("not a patch");
        return sse('```json\n{"location":"full retry"}\n```');
      },
    });
    await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    await app.request(
      `/api/chats/${chatId}/messages`,
      jsonInit("POST", { role: "user", content: "next" }),
    );
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(bodies).toHaveLength(3);
    expect(repos.trackers.listByChat(chatId).at(-1)?.data).toEqual({ location: "full retry" });
  });

  it("leaves the target intact if both a delta and its full retry fail validation", async () => {
    const { app, bodies, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig(),
      respond: (call) => sse(call === 1 ? '{"update":{"location":false}}' : "{}"),
    });
    for (const message of repos.messages.listActive(chatId)) {
      repos.trackers.create(chatId, {
        message_id: message.id,
        data: { location: message.id },
        schema_key: "delta",
      });
    }
    const before = repos.trackers.listByChat(chatId);
    const response = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(response.status).toBe(502);
    expect(bodies).toHaveLength(2);
    expect(lastMessage(bodies[0] ?? {})).toContain("TRACKER DELTA");
    expect(lastMessage(bodies[1] ?? {})).not.toContain("TRACKER DELTA");
    expect(repos.trackers.listByChat(chatId)).toEqual(before);
  });

  it("refreshes after a large gap even with Chronicle and scheduled refreshes disabled", async () => {
    const { app, bodies, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig({
        generation_mode: "adaptive",
        full_refresh_interval: 0,
        use_chronicle: false,
        chronicle_gap_threshold: 2,
      }),
      respond: () => sse('{"location":"new"}'),
    });
    const first = repos.messages.listActive(chatId)[0];
    if (!first) throw new Error("expected greeting");
    repos.trackers.create(chatId, {
      message_id: first.id,
      data: { location: "old" },
      schema_key: "delta",
    });
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(lastMessage(bodies[0] ?? {})).not.toContain("TRACKER DELTA");
  });

  it("does not retry delta parsing when retry_full is disabled", async () => {
    const { app, bodies, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig({ retry_full: false }),
      respond: (call, init) => {
        if (call === 1) return sse('```json\n{"location":"tavern"}\n```');
        return lastMessage(JSON.parse(String(init?.body)) as Record<string, unknown>).includes(
          "TRACKER DELTA",
        )
          ? sse("not a patch")
          : sse('```json\n{"location":"unexpected"}\n```');
      },
    });
    await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    await app.request(
      `/api/chats/${chatId}/messages`,
      jsonInit("POST", { role: "user", content: "next" }),
    );
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(502);
    expect(bodies).toHaveLength(2);
    expect(repos.trackers.listByChat(chatId)).toHaveLength(1);
  });

  it("keeps delta bases isolated from sibling swipes", async () => {
    const { app, bodies, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig(),
      respond: () => sse('```json\n{"location":"tavern"}\n```'),
    });
    const tail = repos.messages.listActive(chatId).at(-1);
    if (!tail) throw new Error("expected tail");
    repos.trackers.create(chatId, {
      message_id: tail.id,
      data: { location: "root" },
      schema_key: "delta",
    });
    const sibling = repos.messages.addVariant(chatId, tail.id, "alternate", "user");
    repos.messages.setActiveVariant(sibling.id);
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(lastMessage(bodies[0] ?? {})).not.toContain("TRACKER DELTA");
  });

  it("force_full bypasses delta selection", async () => {
    const { app, bodies, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig(),
      respond: () => sse('```json\n{"location":"tavern"}\n```'),
    });
    const previous = repos.messages.listActive(chatId).at(-2);
    if (!previous) throw new Error("expected previous");
    repos.trackers.create(chatId, {
      message_id: previous.id,
      data: { location: "root" },
      schema_key: "delta",
    });
    expect(
      (
        await app.request(
          `/api/chats/${chatId}/tracker/generate`,
          jsonInit("POST", { force_full: true }),
        )
      ).status,
    ).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(lastMessage(bodies[0] ?? {})).not.toContain("TRACKER DELTA");
  });

  it("returns previous_data from the prior same-schema selected position", async () => {
    const { app, repos, chatId } = await setup({
      trackerConfig: deltaTrackerConfig(),
      respond: (call) =>
        sse(`\`\`\`json\n${JSON.stringify({ location: call === 1 ? "first" : "second" })}\n\`\`\``),
    });
    const first = repos.messages.listActive(chatId).at(-1);
    await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    await app.request(
      `/api/chats/${chatId}/messages`,
      jsonInit("POST", { role: "user", content: "next" }),
    );
    const second = repos.messages.listActive(chatId).at(-1);
    await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    const body = (await (await app.request(`/api/messages/${second?.id}/tracker`)).json()) as {
      previous_data: unknown;
    };
    expect(body.previous_data).toEqual({ location: "first" });
    expect(first).toBeDefined();
  });
});

describe("GET /api/chats/:id/tracker", () => {
  it("reports the disabled state with no snapshot and no render", async () => {
    const { app, chatId } = await setup({ trackerConfig: { enabled: false } });
    const res = await app.request(`/api/chats/${chatId}/tracker`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: false,
      chat_enabled: true,
      invisible: false,
      mechanism: "suvoj-tracker",
      snapshot: null,
      previous_data: null,
      render: null,
    });
  });

  it("returns the default render without a snapshot on an enabled empty chat", async () => {
    const { app, repos, chatId } = await setup({ userMessages: 0 });
    emptyChat(repos, chatId);
    const res = await app.request(`/api/chats/${chatId}/tracker`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      enabled: boolean;
      snapshot: unknown;
      render: { html: string; css: string };
    };
    expect(body.enabled).toBe(true);
    expect(body.snapshot).toBeNull();
    expect(body.render.html).toBe(tracker.DEFAULT_TRACKER_HTML);
    expect(body.render.css).toBe(tracker.DEFAULT_TRACKER_CSS);
  });

  it("returns the selected swipe's snapshot once one exists", async () => {
    const { app, repos, chatId } = await setup();
    // A manual run attaches to the current tail's active message, not null.
    const tailId = repos.messages.listActive(chatId).at(-1)?.id ?? null;
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    const res = await app.request(`/api/chats/${chatId}/tracker`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      snapshot: { id: string; message_id: string | null; schema_key: string; data: unknown };
    };
    expect(body.snapshot).toMatchObject({
      message_id: tailId,
      schema_key: "default",
      data: TRACKER_JSON,
    });
    expect(typeof body.snapshot.id).toBe("string");
  });

  it("404s for an unknown chat", async () => {
    const { app } = await setup();
    expect((await app.request("/api/chats/nope/tracker")).status).toBe(404);
  });
});

describe("POST /api/chats/:id/tracker/generate", () => {
  it("recovers historical context and can rebuild without feeding back stale snapshots", async () => {
    const { app, repos, chatId, bodies } = await setup({
      trackerConfig: { include_last_messages: 1 },
    });
    const path = `/api/chats/${chatId}/tracker/generate`;
    const chat = repos.chats.get(chatId);
    if (!chat) throw new Error("Expected seeded chat");
    repos.characters.update(chat.character_id, {
      description: "Starts melting with glitches where the legs were.",
      scenario: "Melting opening scene.",
    });
    repos.settings.set("memory_strategy", "chronicle");
    const active = repos.messages.listActive(chatId);
    const first = active[0];
    const tail = active.at(-1);
    if (!first || !tail) throw new Error("Expected seeded messages");
    repos.chronicle.createEvent(chatId, {
      seq_from: first.seq,
      seq_to: first.seq,
      summary: "Aria married Martin in June.",
      characters: ["Aria", "Martin"],
      importance: 10,
      content_hash: "marriage",
    });
    expect((await app.request(path, { method: "POST" })).status).toBe(200);
    const messages = bodies[0]?.messages as { content: string }[];
    const history = messages.find((m) => m.content.startsWith("Historical memory"));
    expect(history?.content).toContain("Aria married Martin in June.");
    const earlier = repos.trackers.create(chatId, {
      message_id: first.id,
      data: {
        status: "mistakenly single",
        characters: [{ name: "Aria", voice: "Dry, clipped phrasing; says 'my friend' to Martin" }],
      },
      schema_key: "default",
    });
    const res = await app.request(path, jsonInit("POST", { rebuild_from_chronicle: true }));
    expect(res.status).toBe(200);
    const prompt = JSON.stringify(bodies[1]);
    expect(prompt).toContain("Aria married Martin in June.");
    expect(JSON.stringify(bodies[0])).toContain("Starts melting with glitches");
    expect(prompt).not.toContain("Starts melting with glitches");
    expect(prompt).not.toContain("Melting opening scene");
    expect(prompt).toContain("Rebuild the tracker from scratch");
    expect(prompt).toContain("Known stable speech styles");
    expect(prompt).toContain("Dry, clipped phrasing");
    expect(prompt).toContain("for every present character");
    expect(prompt).toContain("Message 2");
    expect(prompt).not.toContain("mistakenly single");
    expect(prompt).not.toContain("Message 1");
    expect(repos.trackers.getForMessage(first.id)?.id).toBe(earlier.id);
    expect(repos.trackers.getForMessage(tail.id)?.data).toEqual(TRACKER_JSON);
    expect(repos.trackers.listByChat(chatId)).toHaveLength(2);
  });

  it("strips quoted addressee details from generated voices before persisting", async () => {
    const { app, repos, chatId } = await setup({
      respond: () =>
        sse(
          `\`\`\`json\n${JSON.stringify({
            ...TRACKER_JSON,
            characters: [
              {
                name: "XGaster",
                voice:
                  "Calm, formal and measured; precise declarative sentences, addressing allies as 'my friend'",
              },
            ],
          })}\n\`\`\``,
        ),
    });
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, jsonInit("POST", {}));
    expect(res.status).toBe(200);
    const snapshot = repos.trackers.getForMessage(
      repos.messages.listActive(chatId).at(-1)?.id ?? "",
    );
    expect((snapshot?.data.characters as { voice: string }[] | undefined)?.[0]?.voice).toBe(
      "Calm, formal and measured; precise declarative sentences",
    );
  });

  it("keeps Chronicle out of the tracker profile when opted out, even on rebuild", async () => {
    const { app, repos, chatId, bodies } = await setup({ trackerConfig: { use_chronicle: false } });
    repos.settings.set("memory_strategy", "chronicle");
    repos.chronicle.createEvent(chatId, {
      seq_from: 1,
      seq_to: 1,
      summary: "Aria knows the vault code.",
      importance: 10,
      content_hash: "vault",
    });
    const path = `/api/chats/${chatId}/tracker/generate`;
    expect((await app.request(path, { method: "POST" })).status).toBe(200);
    const res = await app.request(path, jsonInit("POST", { rebuild_from_chronicle: true }));
    expect(res.status).toBe(400);
    expect(bodies).toHaveLength(1);
    expect(JSON.stringify(bodies)).not.toContain("vault code");
  });

  it("does not overwrite the current tracker on an invalid or history-free rebuild", async () => {
    const { app, repos, chatId, bodies } = await setup();
    const path = `/api/chats/${chatId}/tracker/generate`;
    expect((await app.request(path, { method: "POST" })).status).toBe(200);
    const before = repos.trackers.listByChat(chatId);
    for (const value of [true, "yes"]) {
      const res = await app.request(path, jsonInit("POST", { rebuild_from_chronicle: value }));
      expect(res.status).toBe(400);
    }
    expect(bodies).toHaveLength(1);
    expect(repos.trackers.listByChat(chatId)).toEqual(before);
  });

  it("generates and persists one snapshot per tracked position", async () => {
    const { app, repos, bodies, chatId } = await setup();
    for (let i = 0; i < 3; i++) {
      // Each run attaches to the current tail, so advance the chat between
      // runs: three runs span three POSITIONS.
      if (i > 0) {
        const added = await app.request(
          `/api/chats/${chatId}/messages`,
          jsonInit("POST", { role: "user", content: `Message ${i + 2}` }),
        );
        expect(added.status).toBe(201);
      }
      const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        enabled: boolean;
        snapshot: { data: unknown } | null;
        render: { html: string };
      };
      // The POST response carries the same GET shape, fresh snapshot included:
      expect(body.enabled).toBe(true);
      expect(body.snapshot?.data).toEqual(TRACKER_JSON);
      expect(body.render.html).toBe(tracker.DEFAULT_TRACKER_HTML);
    }
    // Retention keeps the newest snapshot per swipe row for the whole chat,
    // so every tracked position survives (no position window).
    expect(repos.trackers.listByChat(chatId)).toHaveLength(3);

    // The upstream call: the tracker system prompt + the windowed chat
    // history (all of it by default), on the tracker profile with the 0.3
    // temperature guard and the max_tokens override.
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toMatchObject({
      model: "tracker-model",
      temperature: 0.3,
      max_tokens: 8192,
    });
    const messages = (bodies[0]?.messages as { role: string; content: string }[]) ?? [];
    expect(messages.some((m) => m.content.includes("Scene Tracker Assistant"))).toBe(true);
    expect(messages.some((m) => m.content.includes("Hello!"))).toBe(true);
    expect(messages.some((m) => m.content.includes("Message 2"))).toBe(true);
    // The second call carries the previous POSITION's snapshot along
    // (include_last_trackers); the target's own group is always excluded.
    const messages2 = (bodies[1]?.messages as { content: string }[]) ?? [];
    expect(messages2.some((m) => m.content.includes("Previous tracker snapshot"))).toBe(true);
  });

  it("splits generation across parallel requests and merges the parts", async () => {
    const { app, repos, bodies, chatId } = await setup({
      trackerConfig: splitTrackerConfig({ parts: { count: 2, fields: { place: 2 } } }),
      // Order-independent: answer from the PART header in each request body.
      respond: (_call, init) => {
        const part = partOf(init);
        return sse(
          part === 2
            ? '```json\n{"place": "The market"}\n```'
            : '```json\n{"time": "11:30:00"}\n```',
        );
      },
    });

    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(200);

    // Exactly two upstream requests, one per part.
    expect(bodies).toHaveLength(2);
    // Each request's JSON prompt is scoped to its own part's field only.
    const byPart = new Map(bodies.map((body) => [partOfBody(body), lastMessage(body)]));
    expect(byPart.get(1)).toContain("**GENERATION PART 1 OF 2:**");
    expect(byPart.get(1)).toContain('"time"');
    expect(byPart.get(1)).not.toContain('"place"');
    expect(byPart.get(2)).toContain("**GENERATION PART 2 OF 2:**");
    expect(byPart.get(2)).toContain('"place"');
    expect(byPart.get(2)).not.toContain('"time"');

    // The persisted snapshot is the MERGED object of both parts.
    const rows = repos.trackers.listByChat(chatId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data).toEqual({ time: "11:30:00", place: "The market" });
    expect(rows[0]?.schema_key).toBe("split");
  });

  it("fails atomically when one split part is unparseable", async () => {
    const { app, repos, bodies, chatId } = await setup({
      trackerConfig: splitTrackerConfig({ parts: { count: 2, fields: { place: 2 } } }),
      // Part 1 succeeds; part 2 (the second field) answers garbage.
      respond: (_call, init) =>
        partOf(init) === 2 ? sse("not json at all") : sse('```json\n{"time": "11:30:00"}\n```'),
    });

    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Failed to parse tracker response");
    // Both requests ran, but nothing was persisted (no partial snapshot).
    expect(bodies).toHaveLength(2);
    expect(repos.trackers.listByChat(chatId)).toEqual([]);
  });

  it("keeps a single request when the preset configures no split", async () => {
    // An explicit preset with no `parts` still resolves to one whole-schema
    // request (the default-config happy path above covers the built-in too).
    const { app, repos, bodies, chatId } = await setup({
      trackerConfig: splitTrackerConfig(),
    });
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(partOfBody(bodies[0] ?? {})).toBe(0); // no PART header on a whole-schema prompt
    expect(lastMessage(bodies[0] ?? {})).toContain('"time"');
    expect(lastMessage(bodies[0] ?? {})).toContain('"place"');
    expect(repos.trackers.listForActiveMessages(chatId, 1).at(-1)?.data).toEqual(TRACKER_JSON);
  });

  it("fails with 502 and persists nothing when a mechanism resolves an empty plan", async () => {
    // A custom mechanism that declares the multi-request pair but resolves no
    // request — the service's contract guard must refuse to persist an empty
    // snapshot. Registered by hand: the registry is process-global, so the
    // afterEach hook removes it again.
    tracker.registerTrackerMechanism({
      id: "empty-plan",
      name: "Empty Plan",
      buildGenerationMessages: () => [],
      parseResponse: () => ({}),
      buildGenerationRequests: () => [],
      parseResponses: () => ({}),
    });
    const { app, repos, bodies, chatId } = await setup({
      trackerConfig: { mechanism: "empty-plan" },
    });
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("produced no generation requests");
    // No upstream call and no snapshot — the guard fires before either.
    expect(bodies).toHaveLength(0);
    expect(repos.trackers.listByChat(chatId)).toEqual([]);
  });

  it("falls back to the built-in suvoj-tracker mechanism when the configured one is unknown", async () => {
    const { app, repos, chatId } = await setup({ trackerConfig: { mechanism: "ghost" } });
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(repos.trackers.listForActiveMessages(chatId, 1).at(-1)?.data).toEqual(TRACKER_JSON);
  });

  it("maps an unparseable tracker response to 502 and persists nothing", async () => {
    const { app, repos, chatId } = await setup({ respond: () => sse("not json at all") });
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Failed to parse tracker response");
    expect(repos.trackers.listByChat(chatId)).toEqual([]);
  });

  it("is a 400 on an empty chat (nothing to track yet)", async () => {
    const { app, repos, chatId } = await setup({ userMessages: 0 });
    emptyChat(repos, chatId);
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "No messages to track yet" });
  });

  it("is a 400 when the tracker is disabled", async () => {
    const { app, chatId } = await setup({ trackerConfig: { enabled: false } });
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Tracker is disabled" });
  });

  it("is a 400 when no connection profile exists", async () => {
    const { app, chatId } = await setup({ profiles: false });
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "No connection profile configured" });
  });

  it("maps an unconfigured profile (empty base_url) to a 400, not a 502", async () => {
    // `resolveEndpoint`'s "no endpoint configured" is a client configuration
    // error, so it must not be reported as a bogus upstream 502.
    const { app, repos, chatId } = await setup();
    const profile = repos.profiles.list()[0];
    if (!profile) throw new Error("expected a seeded default profile");
    repos.profiles.update(profile.id, { base_url: "" });

    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "No endpoint configured for this profile" });
  });

  it("404s for an unknown chat", async () => {
    const { app } = await setup();
    expect((await app.request("/api/chats/nope/tracker/generate", { method: "POST" })).status).toBe(
      404,
    );
  });
});

describe("PUT /api/chats/:id/tracker/enabled", () => {
  it("flips this chat's switch and reports it in the summary payload", async () => {
    const { app, repos, chatId } = await setup();
    const off = await app.request(
      `/api/chats/${chatId}/tracker/enabled`,
      jsonInit("PUT", { enabled: false }),
    );
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ enabled: true, chat_enabled: false });
    expect(repos.chats.get(chatId)?.tracker_enabled).toBe(false);

    const on = await app.request(
      `/api/chats/${chatId}/tracker/enabled`,
      jsonInit("PUT", { enabled: true }),
    );
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ enabled: true, chat_enabled: true });
    expect(repos.chats.get(chatId)?.tracker_enabled).toBe(true);
  });

  it("blocks generation for a chat switched off, without touching other chats", async () => {
    const { app, chatId } = await setup();
    await app.request(`/api/chats/${chatId}/tracker/enabled`, jsonInit("PUT", { enabled: false }));
    const res = await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Tracker is disabled for this chat" });
  });

  it("400s on a malformed body and 404s for an unknown chat", async () => {
    const { app, chatId } = await setup();
    expect(
      (
        await app.request(
          `/api/chats/${chatId}/tracker/enabled`,
          jsonInit("PUT", { enabled: "yes" }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await app.request("/api/chats/nope/tracker/enabled", jsonInit("PUT", { enabled: true })))
        .status,
    ).toBe(404);
  });
});

describe("DELETE /api/chats/:id/tracker", () => {
  it("drops every snapshot (204) and GET reflects the empty state", async () => {
    const { app, repos, chatId } = await setup();
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    const del = await app.request(`/api/chats/${chatId}/tracker`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe("");
    expect(repos.trackers.listByChat(chatId)).toEqual([]);

    const body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: unknown;
      render: { html: string };
    };
    expect(body.snapshot).toBeNull();
    expect(body.render.html).toBe(tracker.DEFAULT_TRACKER_HTML);
  });

  it("404s for an unknown chat", async () => {
    const { app } = await setup();
    expect((await app.request("/api/chats/nope/tracker", { method: "DELETE" })).status).toBe(404);
  });
});

describe("DELETE /api/messages/:id/tracker", () => {
  it("deletes only that message's tracker (204), leaving other swipes intact", async () => {
    const { app, repos, chatId } = await setup();
    // Track the tail, advance the chat, track again: two positions carry a
    // snapshot (retention keeps one per tracked position, so both survive).
    const early = repos.messages.listActive(chatId).at(-1);
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          `/api/chats/${chatId}/messages`,
          jsonInit("POST", { role: "user", content: "Message 3" }),
        )
      ).status,
    ).toBe(201);
    const later = repos.messages.listActive(chatId).at(-1);
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(repos.trackers.listByChat(chatId)).toHaveLength(2);

    const del = await app.request(`/api/messages/${early?.id}/tracker`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe("");
    // Only the early message's snapshot is gone; the later one survives.
    expect(repos.trackers.getForMessage(early?.id ?? "")).toBeNull();
    expect(repos.trackers.getForMessage(later?.id ?? "")?.data).toEqual(TRACKER_JSON);

    // The selected-swipe summary still reports the surviving tracker.
    const body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: { message_id: string } | null;
    };
    expect(body.snapshot?.message_id).toBe(later?.id);
  });

  it("is an idempotent 204 for an unknown message and deletes nothing", async () => {
    const { app, repos, chatId } = await setup();
    // Seed one snapshot so "deletes nothing" is observable.
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(repos.trackers.listByChat(chatId)).toHaveLength(1);

    const del = await app.request("/api/messages/nope/tracker", { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe("");
    // The unknown id has no snapshots to strand; the chat's own survive.
    expect(repos.trackers.listByChat(chatId)).toHaveLength(1);
  });

  it("is a 204 for a message that was already deleted (stale-client case)", async () => {
    const { app, repos, chatId } = await setup();
    const tail = repos.messages.listActive(chatId).at(-1);
    if (!tail) {
      throw new Error("expected a tail message");
    }
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);

    // Delete the message through the real route: the cascade drops its
    // snapshot a microtask later. A stale client then targeting that dead id
    // must get a harmless no-op, not a 404.
    expect((await app.request(`/api/messages/${tail.id}`, { method: "DELETE" })).status).toBe(200);
    await flushCascade();
    expect(repos.trackers.getForMessage(tail.id)).toBeNull();

    const del = await app.request(`/api/messages/${tail.id}/tracker`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect(await del.text()).toBe("");
  });
});

describe("GET /api/messages/:id/tracker", () => {
  it("returns the row's newest snapshot and the active preset's render", async () => {
    const { app, repos, chatId } = await setup();
    const tail = repos.messages.listActive(chatId).at(-1);
    if (!tail) {
      throw new Error("expected a tail message");
    }
    // Two snapshots on the same ROW: the newest (later seq) must win.
    repos.trackers.create(chatId, {
      message_id: tail.id,
      data: { time: "09:00:00" },
      schema_key: "default",
    });
    repos.trackers.create(chatId, {
      message_id: tail.id,
      data: { time: "11:00:00" },
      schema_key: "default",
    });

    const res = await app.request(`/api/messages/${tail.id}/tracker`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      snapshot: { id: string; message_id: string | null; schema_key: string; data: unknown } | null;
      render: { html: string; css: string } | null;
    };
    expect(body.snapshot).toMatchObject({
      message_id: tail.id,
      schema_key: "default",
      data: { time: "11:00:00" },
    });
    expect(typeof body.snapshot?.id).toBe("string");
    expect(body.render).toEqual({
      html: tracker.DEFAULT_TRACKER_HTML,
      css: tracker.DEFAULT_TRACKER_CSS,
    });
  });

  it("is `{ snapshot: null, render: null }` for an untracked or unknown id", async () => {
    const { app, repos, chatId } = await setup();
    const untracked = repos.messages.listActive(chatId).at(-1);
    if (!untracked) {
      throw new Error("expected a tail message");
    }
    for (const id of [untracked.id, "nope"]) {
      const res = await app.request(`/api/messages/${id}/tracker`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ snapshot: null, previous_data: null, render: null });
    }
  });

  it("stays readable when the tracker is disabled (snapshot created directly)", async () => {
    // The flag is per-row persisted data, not a live setting: disabling the
    // tracker must not hide a snapshot that was already generated.
    const { app, repos, chatId } = await setup({ trackerConfig: { enabled: false } });
    const tail = repos.messages.listActive(chatId).at(-1);
    if (!tail) {
      throw new Error("expected a tail message");
    }
    repos.trackers.create(chatId, {
      message_id: tail.id,
      data: TRACKER_JSON,
      schema_key: "default",
    });

    const res = await app.request(`/api/messages/${tail.id}/tracker`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      snapshot: { data: unknown } | null;
      render: { html: string } | null;
    };
    expect(body.snapshot?.data).toEqual(TRACKER_JSON);
    expect(body.render?.html).toBe(tracker.DEFAULT_TRACKER_HTML);
  });
});

describe("message-deletion → tracker cascade through createApp", () => {
  it("delete-from drops the removed position's snapshot and keeps the survivor", async () => {
    const { app, repos, chatId } = await setup();
    // Track the tail, advance the chat, track again: two positions carry a
    // snapshot (retention keeps one per tracked position, so both survive).
    const first = repos.messages.listActive(chatId).at(-1);
    if (!first) {
      throw new Error("expected a tail message");
    }
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    const added = await app.request(
      `/api/chats/${chatId}/messages`,
      jsonInit("POST", { role: "user", content: "Message 3" }),
    );
    expect(added.status).toBe(201);
    const second = repos.messages.listActive(chatId).at(-1);
    if (!second) {
      throw new Error("expected a new tail message");
    }
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(repos.trackers.listByChat(chatId)).toHaveLength(2);

    // Bulk-delete the newer position. Its snapshot was attached to a row
    // that is now gone, so the cascade (one microtask later) must take it.
    const res = await app.request(
      `/api/chats/${chatId}/messages/delete-from`,
      jsonInit("POST", { from_seq: second.seq }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, deleted: 1 });
    await flushCascade();

    // Only the surviving position's tracker remains, and no row points at a
    // missing message (the migration has no FK, so nothing else would catch
    // a dangling id).
    const rows = repos.trackers.listByChat(chatId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message_id).toBe(first.id);
    for (const row of rows) {
      if (row.message_id !== null) {
        expect(repos.messages.get(row.message_id)).not.toBeNull();
      }
    }

    // The summary payload reports the survivor, not the deleted position.
    const body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: { message_id: string } | null;
    };
    expect(body.snapshot?.message_id).toBe(first.id);
  });
});

describe("tracker panel fallback", () => {
  it("falls back to the previous turn's tracker after the trailing reply is deleted", async () => {
    const { app, repos, chatId } = await setup({ userMessages: 0 });
    const post = (role: "user" | "assistant", content: string) =>
      app.request(`/api/chats/${chatId}/messages`, jsonInit("POST", { role, content }));

    // The default after_reply cadence tracks assistant replies only, so build
    // two turns by hand and track each assistant reply (the tail at the time).
    expect((await post("user", "U1")).status).toBe(201);
    expect((await post("assistant", "A1")).status).toBe(201);
    const a1 = repos.messages.listActive(chatId).at(-1);
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(repos.trackers.getForMessage(a1?.id ?? "")?.message_id).toBe(a1?.id);

    expect((await post("user", "U2")).status).toBe(201);
    expect((await post("assistant", "A2")).status).toBe(201);
    const a2 = repos.messages.listActive(chatId).at(-1);
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(repos.trackers.getForMessage(a2?.id ?? "")?.message_id).toBe(a2?.id);

    // Retention keeps the newest snapshot per tracked position, so BOTH A1's
    // and A2's trackers survive.
    expect(repos.trackers.listByChat(chatId)).toHaveLength(2);

    // Delete the trailing reply: its snapshot goes with it a microtask later.
    expect((await app.request(`/api/messages/${a2?.id}`, { method: "DELETE" })).status).toBe(200);
    await flushCascade();
    expect(repos.trackers.getForMessage(a2?.id ?? "")).toBeNull();

    // The panel surfaces A1's surviving tracker — never the deleted A2's id.
    const body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: { message_id: string | null } | null;
    };
    expect(body.snapshot).not.toBeNull();
    expect(body.snapshot?.message_id).toBe(a1?.id);

    // A1's row is the single survivor after the cascade.
    const rows = repos.trackers.listByChat(chatId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message_id).toBe(a1?.id);
  });

  it("keeps the surviving tracker after undoing several messages past the tracked tail", async () => {
    // An undo of more than one turn leaves the tail untracked several
    // positions after the newest snapshot. The panel must still surface it:
    // the same read feeds the prompt, so blanking the card would show "no
    // tracker" while the model keeps receiving that state.
    const { app, repos, chatId } = await setup({ userMessages: 0 });
    const post = (role: "user" | "assistant", content: string) =>
      app.request(`/api/chats/${chatId}/messages`, jsonInit("POST", { role, content }));

    expect((await post("user", "U1")).status).toBe(201);
    expect((await post("assistant", "A1")).status).toBe(201);
    const a1 = repos.messages.listActive(chatId).at(-1);
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);

    // Two more untracked turns after the tracked reply, then undo all four
    // trailing messages: the chat ends at A1.
    expect((await post("user", "U2")).status).toBe(201);
    expect((await post("assistant", "A2")).status).toBe(201);
    expect((await post("user", "U3")).status).toBe(201);
    expect((await post("assistant", "A3")).status).toBe(201);
    const u2 = repos.messages.listActive(chatId).find((message) => message.content === "U2");
    if (!u2) {
      throw new Error("expected U2");
    }
    const del = await app.request(
      `/api/chats/${chatId}/messages/delete-from`,
      jsonInit("POST", { from_seq: u2.seq }),
    );
    expect(del.status).toBe(200);
    await flushCascade();

    // A1 is the tail now; its tracker is 3 positions back but still selected.
    expect(repos.trackers.listForActiveMessages(chatId, 1).at(-1)?.message_id).toBe(a1?.id);
    const body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: { message_id: string | null } | null;
    };
    expect(body.snapshot?.message_id).toBe(a1?.id);
  });

  it("keeps trackers from every depth after a bulk delete", async () => {
    // Retention is not position-bounded: deleting many tracked turns must
    // still leave the panel (and prompt) the newest surviving snapshot,
    // however far back it sits. With the old two-position window both kept
    // snapshots were inside the deleted range, so the card went empty.
    const { app, repos, chatId } = await setup({ userMessages: 0 });
    const post = (role: "user" | "assistant", content: string) =>
      app.request(`/api/chats/${chatId}/messages`, jsonInit("POST", { role, content }));

    for (let turn = 1; turn <= 5; turn++) {
      expect((await post("user", `U${turn}`)).status).toBe(201);
      expect((await post("assistant", `A${turn}`)).status).toBe(201);
      expect(
        (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
      ).toBe(200);
    }
    expect(repos.trackers.listByChat(chatId)).toHaveLength(5);

    const a2 = repos.messages.listActive(chatId).find((message) => message.content === "A2");
    const u3 = repos.messages.listActive(chatId).find((message) => message.content === "U3");
    if (!a2 || !u3) {
      throw new Error("expected A2 and U3");
    }

    // Undo from U3: remove U3..A5 (six messages). A1 and A2 survive, and A2's
    // tracker is the newest one below the deleted range.
    const del = await app.request(
      `/api/chats/${chatId}/messages/delete-from`,
      jsonInit("POST", { from_seq: u3.seq }),
    );
    expect(del.status).toBe(200);
    await flushCascade();

    expect(repos.trackers.listByChat(chatId)).toHaveLength(2);
    const body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: { message_id: string | null } | null;
    };
    expect(body.snapshot?.message_id).toBe(a2.id);
  });

  it("shows the newest tracker when the tail is a user message", async () => {
    // before_reply/manual runs attach to a user tail; an assistant reply that
    // followed it is deleted, so the user message becomes the tail again. The
    // panel must show the newest snapshot the prompt is fed.
    const { app, repos, chatId } = await setup({ userMessages: 0 });
    const post = (role: "user" | "assistant", content: string) =>
      app.request(`/api/chats/${chatId}/messages`, jsonInit("POST", { role, content }));

    expect((await post("user", "U1")).status).toBe(201);
    expect((await post("assistant", "A1")).status).toBe(201);
    const a1 = repos.messages.listActive(chatId).at(-1);
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect((await post("user", "U2")).status).toBe(201);

    // U2 is the tail and carries no snapshot; A1's is the newest active one.
    let body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: { message_id: string | null } | null;
    };
    expect(body.snapshot?.message_id).toBe(a1?.id);

    // Deleting A1's position leaves U2 as the tail with nothing to show.
    expect((await app.request(`/api/messages/${a1?.id}`, { method: "DELETE" })).status).toBe(200);
    await flushCascade();
    body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: { message_id: string | null } | null;
    };
    expect(body.snapshot).toBeNull();
  });

  it("is empty when no active row carries a snapshot", async () => {
    const { app, repos, chatId } = await setup({ userMessages: 0 });
    const post = (role: "user" | "assistant", content: string) =>
      app.request(`/api/chats/${chatId}/messages`, jsonInit("POST", { role, content }));

    // A tracked assistant reply, then a newer turn generated with the tracker
    // switched off: the only snapshot sits on an older position and the panel
    // reports it (it is still what injection reads), never the empty state.
    expect((await post("user", "U1")).status).toBe(201);
    expect((await post("assistant", "A1")).status).toBe(201);
    expect(
      (await app.request(`/api/chats/${chatId}/tracker/generate`, { method: "POST" })).status,
    ).toBe(200);
    expect(repos.trackers.listByChat(chatId)).toHaveLength(1);

    // Delete the tracked reply: its snapshot goes with it, leaving the
    // untracked user message as the tail — the panel is genuinely empty.
    const a1 = repos.messages.listActive(chatId).find((message) => message.content === "A1");
    if (!a1) {
      throw new Error("expected A1");
    }
    expect((await app.request(`/api/messages/${a1.id}`, { method: "DELETE" })).status).toBe(200);
    await flushCascade();

    const body = (await (await app.request(`/api/chats/${chatId}/tracker`)).json()) as {
      snapshot: { message_id: string | null } | null;
    };
    expect(body.snapshot).toBeNull();
  });
});
