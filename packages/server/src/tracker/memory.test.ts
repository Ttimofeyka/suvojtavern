/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import {
  chronicle,
  createRepositories,
  engine,
  migrations,
  openDatabase,
  runMigrations,
  tracker,
} from "@suvoj/core";
import { createGateway } from "../gateway";
import { retrieveTrackerMemory } from "./memory";

function setup() {
  const db = openDatabase(":memory:");
  runMigrations(db, migrations);
  const repos = createRepositories(db);
  const deps = { repos, gateway: createGateway({ repos }) };
  const hero = repos.characters.create({ name: "Hero" });
  const { id } = repos.chats.create({ character_id: hero.id });
  repos.presets.create({
    name: "Chronicle",
    settings: { memory: { strategy: "chronicle", config: {} } },
  });
  for (const content of ["Start", "Mira", "Hello", "Mira returns", "Tomorrow"]) {
    repos.messages.insertMessage(id, { role: "user", content });
  }
  const config = tracker.getTrackerConfig(repos);
  return { deps, repos, id, config };
}

describe("tracker Chronicle retrieval", () => {
  it("resolves the generation preset and global overrides and honors opt-out", async () => {
    const { deps, repos, id, config } = setup();
    repos.chronicle.createRecap(id, { seq_from: 1, seq_to: 3, recap: "Moonrise" });
    const trim = repos.presets.create({
      name: "Trim",
      settings: { memory: { strategy: "trim", config: {} } },
    });
    const read = () => retrieveTrackerMemory(deps, id, 4, null, config, undefined, trim.id);
    expect(await read()).toBe("");
    repos.settings.set("memory_strategy", "chronicle");
    expect(await read()).toContain("Moonrise");
    repos.settings.set("memory_config", { chronicle: { memory_budget_tokens: 0 } });
    expect(await read()).toBe("");
    repos.settings.set("memory_config", {});
    config.use_chronicle = false;
    expect(await read()).toBe("");
  });

  it("uses the gap threshold, limits catch-up to missed windows and caps the entire result", async () => {
    const { deps, repos, id, config } = setup();
    repos.chronicle.createRecap(id, { seq_from: 1, seq_to: 2, recap: "Dawn" });
    repos.chronicle.createRecap(id, { seq_from: 3, seq_to: 4, recap: "Dusk" });
    config.chronicle_gap_threshold = 2;
    const read = (prev: number | null) => retrieveTrackerMemory(deps, id, 4, prev, config);
    expect(await read(null)).toContain("Dawn");
    expect(await read(3)).toBe("");
    const missed = await read(2);
    expect(missed).toContain("Dusk");
    expect(missed).not.toContain("Dawn");
    config.chronicle_catchup_tokens = 1;
    expect(await read(2)).toBe("");
    config.chronicle_mode = "always_extended";
    expect(await read(3)).toContain("Dawn");
    config.chronicle_cold_tokens = engine.countTokens(missed);
    expect(await read(3)).toBe(missed);
  });

  it("keeps the newest dated correction when a whole dossier exceeds the update budget", async () => {
    const { deps, repos, id, config } = setup();
    repos.chronicle.createDossier(id, {
      kind: "npc",
      name: "Mira",
      first_seen_seq: 1,
      last_seen_seq: 4,
      summary: "Still-melting figure.",
      facts: [
        { fact: `Still melting. ${"Old details. ".repeat(120)}`, source_seqs: [1] },
        { fact: "Fully restored.", source_seqs: [2, 4] },
      ],
    });
    config.chronicle_normal_tokens = 60;
    const memory = await retrieveTrackerMemory(deps, id, 4, 3, config);
    expect(memory).toContain("Mira: [#4] Fully restored.");
    expect(memory).not.toContain("Still melting");
    expect(memory).not.toContain("Still-melting figure");
    expect(engine.countTokens(memory)).toBeLessThanOrEqual(60);
  });

  it("projects thread resolutions and fact transitions through the target, not the chat tail", async () => {
    const { deps, repos, id, config } = setup();
    const event = repos.chronicle.createEvent(id, {
      seq_from: 1,
      seq_to: 2,
      summary: "Mira borrowed gold",
      characters: ["Mira"],
      open_threads: ["Repay loan"],
      should_persist: true,
      content_hash: "gold",
    });
    const [thread] = chronicle.chronicleThreads([event], []);
    if (!thread) throw new Error("missing thread");
    repos.chronicle.commitWindow(id, {
      seq_from: 5,
      seq_to: 5,
      recap: { recap: "Future recap" },
      events: [{ summary: "Future event", should_persist: true, content_hash: "future" }],
      threadUpdates: [
        { thread_id: thread.id, seq: 5, status: "resolved", reason: "Future payment" },
      ],
      dossierPatches: [],
    });
    repos.chronicle.createDossier(id, {
      kind: "npc",
      name: "Mira",
      first_seen_seq: 1,
      last_seen_seq: 5,
      summary: "Future summary",
      aliases: ["Future title"],
      facts: [
        {
          fact: "Owes gold",
          status: "expired",
          source_seqs: [2],
          transitions: [
            { status: "expired", reason: "Future payment", source_seqs: [5], source_event_ids: [] },
          ],
        },
        { fact: "Future reward", source_seqs: [5] },
      ],
    });
    const before = await retrieveTrackerMemory(deps, id, 4, null, config);
    expect(before).toContain("open: Repay loan");
    expect(before).toContain("Owes gold");
    expect(before).not.toContain("Future");
    const after = await retrieveTrackerMemory(deps, id, 5, null, config);
    expect(after).toContain("Future reward");
    expect(after).not.toContain("Owes gold");
    expect(after).not.toContain("open: Repay loan");
    config.chronicle_gap_threshold = 2;
    const catchup = await retrieveTrackerMemory(deps, id, 5, 3, config);
    expect(catchup).toContain("resolved (#5): Future payment");
  });

  it("uses only target-scoped text for dense recall and respects normal budgets", async () => {
    const { deps, repos, id, config } = setup();
    const profile = repos.profiles.create({
      name: "Vectors",
      model: "test",
      base_url: "https://example.test",
    });
    repos.settings.set("memory_config", { chronicle: { embedding_profile_id: profile.id } });
    repos.chronicle.createEvent(id, {
      seq_from: 1,
      seq_to: 1,
      summary: "Unlocked vault",
      content_hash: "vault",
      embedding: new Float32Array([1, 0]),
      embedding_dim: 2,
      embedding_model: "test",
    });
    let query = "";
    deps.gateway.embeddings = async (inputs) => {
      query = typeof inputs === "string" ? inputs : inputs.join(" ");
      return [new Float32Array([1, 0])];
    };
    const read = () => retrieveTrackerMemory(deps, id, 4, 3, config);
    expect(await read()).toContain("Unlocked vault");
    expect(query).toContain("Mira returns");
    expect(query).not.toContain("Tomorrow");
    config.chronicle_normal_tokens = 1;
    expect(await read()).toBe("");
  });
});
