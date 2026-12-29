/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { beforeEach, describe, expect, it } from "bun:test";
import {
  chronicleConfigSchema,
  createRepositories,
  migrations,
  openDatabase,
  type Repositories,
  runMigrations,
} from "@suvoj/core";
import { createGateway } from "../gateway";
import type { Gateway } from "../routes-deps";
import { makeQueryEmbedFn } from "./embedding";
import { processChroniclePending, regenerateChronicleWindow } from "./extraction";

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

describe("Chronicle extraction service", () => {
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
});
