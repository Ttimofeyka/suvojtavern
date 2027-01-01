/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { beforeEach, describe, expect, it } from "bun:test";
import {
  chronicleConfigSchema,
  chronicleThreads,
  createRepositories,
  engine,
  migrations,
  openDatabase,
  projectThreadState,
  type Repositories,
  runMigrations,
} from "@suvoj/core";
import { createGateway } from "../gateway";
import type { Gateway } from "../routes-deps";
import { makeQueryEmbedFn, reembedChronicleVectors } from "./embedding";
import {
  chronicleExtractionStatus,
  estimateChronicleRebuild,
  processChroniclePending,
  regenerateChronicleWindow,
} from "./extraction";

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

const json = {
  events: [
    {
      event_type: "item_acquired",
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
};

let repos: Repositories;
let chatId: string;

beforeEach(() => {
  const db = openDatabase(":memory:");
  runMigrations(db, migrations);
  repos = createRepositories(db);
  repos.profiles.create(
    { name: "Test", base_url: "https://api.example", model: "test-model" },
    { is_default: true },
  );
  const character = repos.characters.create({ name: "Hero" });
  chatId = repos.chats.create({ character_id: character.id }).id;
  for (let i = 1; i <= 10; i++) {
    repos.messages.insertMessage(chatId, { role: i % 2 ? "user" : "assistant", content: `m${i}` });
  }
});

function makeGateway(responses: Array<string | Error>): {
  gateway: Gateway;
  calls: () => number;
} {
  let call = 0;
  const fetchImpl = Object.assign(
    async () => {
      const next = responses[Math.min(call, responses.length - 1)] ?? "";
      call += 1;
      if (next instanceof Error) {
        throw next;
      }
      return sse(next);
    },
    { preconnect: () => {} },
  );
  return {
    gateway: createGateway({ repos, fetchImpl }),
    calls: () => call,
  };
}

function makeParkedMalformedGateway(): {
  gateway: Gateway;
  started: Promise<void>;
  release: () => void;
} {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markStarted = (): void => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const fetchImpl = Object.assign(
    async () => {
      markStarted();
      await gate;
      return sse("not json");
    },
    { preconnect: () => {} },
  );
  return { gateway: createGateway({ repos, fetchImpl }), started, release };
}

describe("Chronicle extraction service", () => {
  it("resolves and reopens the same thread, then rolls back invalidated evidence", async () => {
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      max_windows_per_run: 1,
    });
    const state = () =>
      chronicleThreads(repos.chronicle.listEvents(chatId), repos.chronicle.listRecaps(chatId));
    const extract = (payload: unknown) =>
      processChroniclePending(
        repos,
        makeGateway([JSON.stringify(payload)]).gateway,
        chatId,
        config,
      );
    await extract({
      recap: "Loan",
      events: [
        {
          summary: "Alice borrowed gold from Marcus.",
          open_threads: ["Alice's debt"],
          should_persist: true,
          source_seqs: [2],
        },
      ],
    });
    const id = state()[0]?.id;
    expect(id).toBeDefined();
    const change = (status: string, seq: number, reason: string) =>
      extract({
        recap: reason,
        thread_updates: [{ thread_id: id, seq, status, reason }],
      });
    expect(await change("resolved", 50, "Bad evidence")).toEqual([]);
    expect(state()[0]?.status).toBe("open");
    await change("resolved", 7, "Alice repaid Marcus");
    const original = repos.chronicle.listEvents(chatId);
    const closed = projectThreadState(original, state())[0];
    expect(closed?.open_threads).toEqual([]);
    expect(closed?.should_persist).toBe(false);
    expect(closed?.summary).toContain("Alice repaid Marcus");
    expect(original[0]?.open_threads).toEqual(["Alice's debt"]);
    for (let i = 11; i <= 15; i++)
      repos.messages.insertMessage(chatId, { role: "user", content: `m${i}` });
    await change("open", 13, "The coins were counterfeit");
    expect(state()).toHaveLength(1);
    expect(state()[0]?.id).toBe(id);
    expect(state()[0]?.history.map((row) => row.status)).toEqual(["open", "resolved", "open"]);
    expect(projectThreadState(original, state())[0]?.summary).toContain("reopened");
    repos.chronicle.invalidateRanges(chatId, [13]);
    expect(state()[0]?.status).toBe("resolved");
    repos.chronicle.invalidateRanges(chatId, [7]);
    expect(state()[0]?.status).toBe("open");
    repos.chronicle.invalidateRanges(chatId, [2]);
    expect(state()).toEqual([]);
  });
  it("retries malformed output then commits recap/events/dossiers transactionally", async () => {
    const { gateway, calls } = makeGateway(["not json", "still { bad", JSON.stringify(json)]);
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 5,
      retry_attempts: 2,
    });
    const created = await processChroniclePending(repos, gateway, chatId, config, {
      fullOnly: false,
      ignoreWarmup: true,
    });
    expect(calls()).toBe(4);
    expect(created).toHaveLength(2); // two 5-message windows
    expect(repos.chronicle.listRecaps(chatId)).toHaveLength(2);
    expect(repos.chronicle.listEvents(chatId).length).toBeGreaterThan(0);
    expect(repos.chronicle.listDossiers(chatId)).toHaveLength(1);
    expect(repos.chronicle.listFailures(chatId)).toEqual([]);
    // Second identical window dedupes the event hash.
    expect(repos.chronicle.listEvents(chatId)).toHaveLength(1);
  });

  it("records a failure after exhausting retries without corrupting existing memory", async () => {
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 5,
      retry_attempts: 1,
    });
    const ok = makeGateway([JSON.stringify(json)]);
    await processChroniclePending(repos, ok.gateway, chatId, config, {
      fullOnly: false,
      ignoreWarmup: true,
    });
    const recapsBefore = repos.chronicle.listRecaps(chatId);
    const eventsBefore = repos.chronicle.listEvents(chatId);

    // Regenerating window 1-5 fails twice; existing memory stays untouched.
    const bad = makeGateway(["not json", "still bad"]);
    const result = await regenerateChronicleWindow(repos, bad.gateway, chatId, config, {
      seq_from: 1,
      seq_to: 5,
    });
    expect(result).toBeNull();
    expect(bad.calls()).toBe(2);
    expect(repos.chronicle.listRecaps(chatId)).toEqual(recapsBefore);
    expect(repos.chronicle.listEvents(chatId)).toEqual(eventsBefore);
    const failures = repos.chronicle.listFailures(chatId);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.raw_output).toBe("still bad");
    expect(failures[0]?.seq_from).toBe(1);
  });

  it("concurrent extraction passes do not commit duplicate recap windows", async () => {
    const { gateway, calls } = makeGateway([JSON.stringify(json)]);
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 5,
      retry_attempts: 0,
    });
    const [first, second] = await Promise.all([
      processChroniclePending(repos, gateway, chatId, config, {
        fullOnly: false,
        ignoreWarmup: true,
      }),
      processChroniclePending(repos, gateway, chatId, config, {
        fullOnly: false,
        ignoreWarmup: true,
      }),
    ]);
    // Serialized per chat: the second pass sees the first pass's coverage.
    expect(first).toHaveLength(2);
    expect(second).toEqual([]);
    expect(calls()).toBe(2);
    expect(repos.chronicle.listRecaps(chatId)).toHaveLength(2);
  });

  it("query embedding times out quickly and falls back to null", async () => {
    const db = openDatabase(":memory:");
    runMigrations(db, migrations);
    const localRepos = createRepositories(db);
    localRepos.profiles.create(
      { name: "Embed", base_url: "https://embed.example", model: "harrier" },
      { is_default: true },
    );
    const embedProfile = localRepos.profiles.list()[0];
    const fetchImpl = Object.assign(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
      { preconnect: () => {} },
    );
    const gateway = createGateway({ repos: localRepos, fetchImpl });
    const config = chronicleConfigSchema.parse({
      embedding_profile_id: embedProfile?.id ?? "",
      embedding_timeout_ms: 100,
    });
    const embed = makeQueryEmbedFn(localRepos, gateway, config);
    expect(embed).toBeDefined();
    const start = Date.now();
    const vector = await embed?.("query");
    expect(vector).toBeNull();
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("does not record a stale failure after the window was edited in flight", async () => {
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 5,
      retry_attempts: 0,
    });
    const { gateway, started, release } = makeParkedMalformedGateway();
    const pending = processChroniclePending(repos, gateway, chatId, config, {
      fullOnly: false,
      ignoreWarmup: true,
    });
    await started;
    const message = repos.messages.listActive(chatId).find((item) => item.seq === 3);
    if (!message) {
      throw new Error("expected message at seq 3");
    }
    repos.messages.editMessageContent(message.id, "edited while extracting");
    release();
    await pending;
    expect(repos.chronicle.listFailures(chatId)).toEqual([]);
  });

  it("drops a failed extraction when the chat is deleted in flight", async () => {
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 5,
      retry_attempts: 0,
    });
    const { gateway, started, release } = makeParkedMalformedGateway();
    const pending = processChroniclePending(repos, gateway, chatId, config, {
      fullOnly: false,
      ignoreWarmup: true,
    });
    await started;
    repos.chats.delete(chatId);
    release();
    await expect(pending).resolves.toEqual([]);
    expect(repos.chronicle.listFailures(chatId)).toEqual([]);
  });

  it("does not overwrite a cleared event embedding with a stale re-embed vector", async () => {
    const event = repos.chronicle.createEvent(chatId, {
      seq_from: 1,
      seq_to: 1,
      summary: "Old summary",
      content_hash: "old-hash",
    });
    const profile = repos.profiles.create({
      name: "Embed",
      base_url: "https://embed.example",
      model: "embed-model",
    });
    const config = chronicleConfigSchema.parse({
      embedding_profile_id: profile.id,
      embedding_dim: 2,
    });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted = (): void => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl = Object.assign(
      async () => {
        markStarted();
        await gate;
        return new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      { preconnect: () => {} },
    );
    const gateway = createGateway({ repos, fetchImpl });
    const task = reembedChronicleVectors(repos, gateway, chatId, config);
    await started;
    repos.chronicle.updateEvent(event.id, {
      summary: "New summary",
      content_hash: "new-hash",
      embedding: null,
      embedding_model: null,
      embedding_dim: null,
    });
    release();
    await task;
    const after = repos.chronicle.getEvent(event.id);
    expect(after?.summary).toBe("New summary");
    expect(after?.embedding).toBeNull();
    expect(repos.chronicle.listEventsNeedingEmbedding(chatId, "embed-model", 2)).toHaveLength(1);
  });

  it("does not write a stale dossier embedding after a patch changes its facts", async () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 5,
      recap: { recap: "Mira arrives." },
      events: [],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira is a guard.", source_seqs: [1] }],
        },
      ],
    });
    const dossier = repos.chronicle.listDossiers(chatId)[0];
    if (!dossier) {
      throw new Error("expected dossier");
    }
    const profile = repos.profiles.create({
      name: "Embed",
      base_url: "https://embed.example",
      model: "embed-model",
    });
    const config = chronicleConfigSchema.parse({
      embedding_profile_id: profile.id,
      embedding_dim: 2,
    });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted = (): void => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl = Object.assign(
      async () => {
        markStarted();
        await gate;
        return new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      { preconnect: () => {} },
    );
    const gateway = createGateway({ repos, fetchImpl });
    const task = reembedChronicleVectors(repos, gateway, chatId, config);
    await started;
    repos.chronicle.commitWindow(chatId, {
      seq_from: 6,
      seq_to: 10,
      recap: { recap: "Mira gets a key." },
      events: [],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira has a key.", source_seqs: [6] }],
        },
      ],
    });
    release();
    await task;
    const after = repos.chronicle.getDossier(dossier.id);
    expect(after?.facts).toHaveLength(2);
    expect(after?.embedding).toBeNull();
    expect(repos.chronicle.listDossiersNeedingEmbedding(chatId, "embed-model", 2)).toHaveLength(1);
  });

  it("drops out-of-window dossier evidence seqs while keeping in-window refs", async () => {
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 5,
      retry_attempts: 0,
    });
    const response = JSON.stringify({
      events: [],
      recap: "Mira appears.",
      dossier_patches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira is a guard.", source_seqs: [1, 999] }],
        },
      ],
    });
    const { gateway } = makeGateway([response]);
    await processChroniclePending(repos, gateway, chatId, config, {
      fullOnly: false,
      ignoreWarmup: true,
    });
    const facts = repos.chronicle.listDossiers(chatId)[0]?.facts ?? [];
    expect(facts[0]?.source_seqs).toEqual([1]);
  });

  it("widens a partial regenerate to the full intersecting recap window", async () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 8,
      recap: { recap: "Original eight.", time_label: "Day 1" },
      events: [{ seq_from: 2, seq_to: 2, summary: "Old event", content_hash: "old-event" }],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira was here.", source_seqs: [2] }],
        },
      ],
    });
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 1,
      retry_attempts: 0,
    });
    const response = JSON.stringify({
      events: [],
      recap: "Regenerated window.",
      dossier_patches: [],
    });
    const { gateway } = makeGateway([response]);
    const result = await regenerateChronicleWindow(repos, gateway, chatId, config, {
      seq_from: 3,
      seq_to: 4,
    });
    expect(result?.recap.seq_from).toBe(1);
    expect(result?.recap.seq_to).toBe(8);
    expect(
      repos.chronicle.listRecaps(chatId).map((recap) => [recap.seq_from, recap.seq_to]),
    ).toEqual([[1, 8]]);
    expect(repos.chronicle.listEvents(chatId)).toEqual([]);
    expect(repos.chronicle.listDossiers(chatId)).toEqual([]);
  });

  it("does not rewind the stored soft clock when re-extracting an older window", async () => {
    repos.chronicle.updateState(chatId, {
      soft_clock: {
        minutes_elapsed: 1020,
        last_known_label: null,
        confidence: "approximate",
        last_seq: 10,
        scene_transitions: 0,
      },
    });
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 1,
      retry_attempts: 0,
      soft_clock_minutes_per_turn: 10,
    });
    const response = JSON.stringify({ events: [], recap: "Old window.", dossier_patches: [] });
    const { gateway } = makeGateway([response]);
    await regenerateChronicleWindow(repos, gateway, chatId, config, { seq_from: 1, seq_to: 5 });
    expect(repos.chronicle.getState(chatId)?.soft_clock).toMatchObject({
      minutes_elapsed: 1020,
      last_seq: 10,
    });
  });

  it("discards model-supplied cross-window dossier source_event_ids", async () => {
    const other = repos.chronicle.createEvent(chatId, {
      seq_from: 11,
      seq_to: 11,
      summary: "Other window event",
      content_hash: "other-window",
    });
    const response = JSON.stringify({
      events: [],
      recap: "Mira appears.",
      dossier_patches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [
            {
              op: "add",
              fact: "Mira is a guard.",
              source_seqs: [1],
              source_event_ids: [other.id],
            },
          ],
        },
      ],
    });
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 10,
      extract_min_messages: 1,
      retry_attempts: 0,
    });
    const { gateway } = makeGateway([response]);
    await processChroniclePending(repos, gateway, chatId, config, {
      fullOnly: false,
      ignoreWarmup: true,
    });
    const fact = repos.chronicle.listDossiers(chatId)[0]?.facts[0];
    expect(fact?.source_seqs).toEqual([1]);
    expect(fact?.source_event_ids).toEqual([]);
  });

  it("does not prepend a newline for an empty query embedding instruction", async () => {
    const db = openDatabase(":memory:");
    runMigrations(db, migrations);
    const localRepos = createRepositories(db);
    const profile = localRepos.profiles.create({
      name: "Embed",
      base_url: "https://embed.example",
      model: "embed-model",
    });
    const inputs: unknown[] = [];
    const fetchImpl = Object.assign(
      async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input?: unknown };
        inputs.push(body.input);
        return new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      { preconnect: () => {} },
    );
    const gateway = createGateway({ repos: localRepos, fetchImpl });
    const config = chronicleConfigSchema.parse({
      embedding_profile_id: profile.id,
      embedding_query_instruction: "",
      embedding_dim: 2,
    });
    const embed = makeQueryEmbedFn(localRepos, gateway, config);
    const vector = await embed?.("hello world");
    expect(inputs).toEqual([["hello world"]]);
    expect(vector).toEqual(new Float32Array([1, 0]));
  });

  it("reports waiting status and estimates only uncovered tokens", () => {
    const config = chronicleConfigSchema.parse({
      extraction_window_size: 5,
      extract_min_messages: 5,
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 10,
      recap: { recap: "Covered history." },
      events: [],
      dossierPatches: [],
    });
    repos.messages.insertMessage(chatId, { role: "user", content: "waiting one" });
    repos.messages.insertMessage(chatId, { role: "assistant", content: "waiting two" });

    const status = chronicleExtractionStatus(repos, chatId, config);
    expect(status.state).toBe("waiting");
    expect(status.pending_windows).toBe(0);
    expect(status.waiting_messages).toBe(2);

    const estimate = estimateChronicleRebuild(repos, chatId, config);
    expect(estimate.windows).toBe(1);
    expect(estimate.uncovered_messages).toBe(2);
    const expectedTokens = repos.messages
      .listActive(chatId)
      .filter((message) => message.seq >= 11)
      .reduce((sum, message) => sum + engine.countTokens(message.content), 0);
    expect(estimate.estimated_tokens).toBe(expectedTokens);

    repos.chronicle.commitWindow(chatId, {
      seq_from: 11,
      seq_to: 12,
      recap: { recap: "Tail covered." },
      events: [],
      dossierPatches: [],
    });
    expect(estimateChronicleRebuild(repos, chatId, config).estimated_tokens).toBe(0);
  });
});
