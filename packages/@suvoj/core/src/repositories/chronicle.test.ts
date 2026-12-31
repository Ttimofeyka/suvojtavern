/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { encodeVector } from "../chronicle/vector";
import { stmt } from "../db/sql";
import { createTestDb } from "../test-utils";
import { ftsQueryFromText } from "./chronicle";
import { invalidateChronicleCoverage } from "./chronicle-cascade";
import { createRepositories, type Repositories } from "./index";

let db: Database;
let repos: Repositories;
let chatId: string;

beforeEach(() => {
  db = createTestDb();
  repos = createRepositories(db);
  const character = repos.characters.create({ name: "Hero" });
  chatId = repos.chats.create({ character_id: character.id }).id;
  for (let i = 0; i < 12; i++) {
    repos.messages.insertMessage(chatId, {
      role: i % 2 ? "assistant" : "user",
      content: `m${i + 1}`,
    });
  }
});

describe("ChronicleRepository", () => {
  it("commits a window transactionally with recap, events, dossiers, FTS and state", () => {
    const result = repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: {
        recap: "Mira finds a silver key.",
        time_from: "Day 1, morning",
        time_to: "Day 1, evening",
        time_label: "Day 1, evening",
        time_gap: "same day",
        tokens: 8,
      },
      events: [
        {
          seq_from: 1,
          seq_to: 2,
          event_type: "item_acquired",
          summary: "Mira stole the silver key from the vault.",
          characters: ["Mira"],
          locations: ["vault"],
          keywords: ["silver", "key"],
          importance: 8,
          content_hash: "h1",
          embedding: new Float32Array([1, 0, 0]),
          embedding_model: "test-model",
          embedding_dim: 3,
        },
        {
          seq_from: 3,
          seq_to: 4,
          event_type: "event",
          summary: "Mira hid the silver key.",
          importance: 5,
          content_hash: "h2",
        },
      ],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira stole the silver key.", source_seqs: [1] }],
        },
      ],
      last_processed_seq: 4,
      soft_clock: {
        minutes_elapsed: 30,
        last_known_label: "Day 1, evening",
        confidence: "approximate",
        last_seq: 4,
      },
    });

    expect(result.recap.seq_from).toBe(1);
    expect(result.events).toHaveLength(2);
    expect(result.dossiers).toHaveLength(1);
    expect(result.dossiers[0]?.facts[0]?.source_event_ids).toContain(result.events[0]?.id);
    expect(repos.chronicle.getState(chatId)?.last_processed_seq).toBe(4);
    expect(repos.chronicle.getState(chatId)?.soft_clock?.minutes_elapsed).toBe(30);

    const hits = repos.chronicle.searchEventsFts(chatId, "silver key Mira", 10);
    expect(hits.length).toBe(2);
    const dossierHits = repos.chronicle.searchDossiersFts(chatId, "Mira", 10);
    expect(dossierHits.length).toBe(1);

    const vectors = repos.chronicle.listEventVectors(chatId, "test-model", 3);
    expect(vectors).toHaveLength(1);
    expect([...(vectors[0]?.vector ?? [])]).toEqual([1, 0, 0]);

    // Duplicate content hash is skipped on a later window.
    const second = repos.chronicle.commitWindow(chatId, {
      seq_from: 5,
      seq_to: 6,
      recap: { recap: "repeat" },
      events: [
        {
          seq_from: 5,
          seq_to: 6,
          summary: "Mira stole the silver key from the vault.",
          content_hash: "h1",
        },
      ],
      dossierPatches: [],
    });
    expect(second.events).toHaveLength(0);

    // Updating an event updates the FTS row too.
    const eventId = result.events[0]?.id ?? "";
    repos.chronicle.updateEvent(eventId, { summary: "Mira returned the emerald." });
    expect(repos.chronicle.searchEventsFts(chatId, "emerald", 10)).toHaveLength(1);
    expect(repos.chronicle.searchEventsFts(chatId, "stole", 10)).toHaveLength(0);
  });

  it("cascades delete/edit invalidation through recaps, events, dossiers and failures", () => {
    const committed = repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: { recap: "old", time_label: "Day 1" },
      events: [
        {
          seq_from: 1,
          seq_to: 4,
          summary: "An event",
          content_hash: "h",
        },
      ],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [
            { op: "add", fact: "Mira was at the gate.", source_seqs: [2] },
            { op: "add", fact: "Mira likes tea.", source_seqs: [] },
          ],
        },
      ],
    });
    repos.chronicle.createFailure(chatId, {
      kind: "extraction",
      seq_from: 1,
      seq_to: 4,
      raw_output: "bad",
      error: "invalid",
    });

    invalidateChronicleCoverage({ repos }, chatId, [2]);
    expect(repos.chronicle.listRecaps(chatId)).toEqual([]);
    expect(repos.chronicle.listEvents(chatId)).toEqual([]);
    expect(repos.chronicle.listFailures(chatId)).toEqual([]);
    const dossier = repos.chronicle.getDossier(committed.dossiers[0]?.id ?? "");
    expect(dossier?.facts.map((fact) => fact.fact)).toEqual(["Mira likes tea."]);

    repos.chronicle.deleteAllByChat(chatId);
    expect(repos.chronicle.listDossiers(chatId)).toEqual([]);
    expect(repos.chronicle.getState(chatId)).toBeNull();
  });

  it("invalidates the whole dropped recap window, including cascaded events and evidence", () => {
    const committed = repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: { recap: "old", time_label: "Day 1" },
      events: [
        { seq_from: 1, seq_to: 1, summary: "Early event", content_hash: "early" },
        { seq_from: 2, seq_to: 3, summary: "Middle event", content_hash: "middle" },
      ],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [
            { op: "add", fact: "Mira did early thing.", source_seqs: [1] },
            { op: "add", fact: "Mira did middle thing.", source_seqs: [2] },
          ],
        },
      ],
    });
    const eventIds = committed.events.map((event) => event.id);
    const deleted = repos.chronicle.invalidateRanges(chatId, [2]);
    expect(repos.chronicle.listRecaps(chatId)).toEqual([]);
    expect(repos.chronicle.listEvents(chatId)).toEqual([]);
    expect(new Set(deleted.deletedEventIds)).toEqual(new Set(eventIds));
    expect(repos.chronicle.listDossiers(chatId)).toEqual([]);
  });

  it("degrades malformed state and dossier JSON columns instead of throwing", () => {
    repos.chronicle.updateState(chatId, { last_processed_seq: 1 });
    stmt(db, "UPDATE chronicle_state SET soft_clock = ?, rebuild_status = ? WHERE chat_id = ?").run(
      '{"minutes_elapsed":-1,"confidence":"nonsense"}',
      "bogus",
      chatId,
    );
    const state = repos.chronicle.getState(chatId);
    expect(state?.soft_clock).toBeNull();
    expect(state?.rebuild_status).toBe("idle");

    const dossier = repos.chronicle.createDossier(chatId, {
      kind: "npc",
      name: "Mira",
      summary: "guard",
    });
    stmt(db, "UPDATE chronicle_dossiers SET facts = ? WHERE id = ?").run(
      JSON.stringify([
        { fact: "Mira is a guard.", status: "nonsense" },
        { fact: "Mira carries a key.", status: "active", source_seqs: [1] },
      ]),
      dossier.id,
    );
    const loaded = repos.chronicle.getDossier(dossier.id);
    expect(loaded?.facts.map((fact) => fact.fact)).toEqual(["Mira carries a key."]);
    expect(loaded?.facts[0]?.source_seqs).toEqual([1]);
  });

  it("prunes dossier facts sourced from replaced windows during regenerate", () => {
    const first = repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: { recap: "old", time_label: "Day 1" },
      events: [
        {
          seq_from: 2,
          seq_to: 2,
          summary: "Mira opened the gate.",
          content_hash: "gate-old",
        },
      ],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira opened the gate.", source_seqs: [2] }],
        },
      ],
    });
    expect(repos.chronicle.listDossiers(chatId)[0]?.facts).toHaveLength(1);

    // Regenerating the same range replaces its events; the old dossier fact
    // must not linger as an orphan.
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: { recap: "new", time_label: "Day 1" },
      events: [],
      dossierPatches: [],
      replace: true,
    });
    expect(repos.chronicle.listDossiers(chatId)).toEqual([]);
    void first;
  });

  it("stores vectors as BLOBs and filters stale model/dimension rows", () => {
    const vector = new Float32Array([0.5, 0.5]);
    expect(encodeVector(vector).byteLength).toBe(8);
    const event = repos.chronicle.createEvent(chatId, {
      seq_from: 1,
      seq_to: 1,
      summary: "Event",
      content_hash: "x",
      embedding: vector,
      embedding_model: "m1",
      embedding_dim: 2,
    });
    expect(repos.chronicle.listEventVectors(chatId, "m1", 2)).toHaveLength(1);
    expect(repos.chronicle.listEventVectors(chatId, "m2", 2)).toHaveLength(0);
    expect(repos.chronicle.listEventsNeedingEmbedding(chatId, "m2", 2).map((e) => e.id)).toEqual([
      event.id,
    ]);
  });

  it("only touches dossiers named by the window's patches", () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: {
        recap: "Mira arrives.",
        time_from: "Day 5, morning",
        time_to: "Day 5, evening",
        time_label: "Day 5, evening",
      },
      events: [],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira is a guard.", source_seqs: [1] }],
        },
      ],
    });
    const miraBefore = repos.chronicle.listDossiers(chatId).find((d) => d.name === "Mira");
    expect(miraBefore?.last_seen_seq).toBe(4);
    expect(miraBefore?.last_seen_time).toBe("Day 5, evening");

    const second = repos.chronicle.commitWindow(chatId, {
      seq_from: 5,
      seq_to: 8,
      recap: {
        recap: "Bob arrives.",
        time_from: "Day 8, morning",
        time_to: "Day 8, evening",
        time_label: "Day 8, evening",
      },
      events: [],
      dossierPatches: [
        {
          kind: "npc",
          name: "Bob",
          operations: [{ op: "add", fact: "Bob is a merchant.", source_seqs: [5] }],
        },
      ],
    });
    expect(second.dossiers.map((d) => d.name)).toEqual(["Bob"]);
    const miraAfter = repos.chronicle.getDossier(miraBefore?.id ?? "");
    expect(miraAfter?.last_seen_seq).toBe(4);
    expect(miraAfter?.last_seen_time).toBe("Day 5, evening");
  });

  it("keeps dossier seen bounds monotonic when an older window is processed later", () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 5,
      seq_to: 8,
      recap: {
        recap: "Later window.",
        time_from: "Day 5, morning",
        time_to: "Day 5, evening",
        time_label: "Day 5, evening",
      },
      events: [],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira reaches the tower.", source_seqs: [6] }],
        },
      ],
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: {
        recap: "Earlier window.",
        time_from: "Day 1, morning",
        time_to: "Day 1, evening",
        time_label: "Day 1, evening",
      },
      events: [],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira leaves home.", source_seqs: [2] }],
        },
      ],
    });
    const mira = repos.chronicle.listDossiers(chatId).find((d) => d.name === "Mira");
    expect(mira?.first_seen_seq).toBe(1);
    expect(mira?.first_seen_time).toBe("Day 1, morning");
    expect(mira?.last_seen_seq).toBe(8);
    expect(mira?.last_seen_time).toBe("Day 5, evening");
    expect(mira?.facts.map((fact) => fact.fact)).toEqual([
      "Mira reaches the tower.",
      "Mira leaves home.",
    ]);
  });

  it("refuses to insert a duplicate recap when another pass already covered the range", () => {
    const first = repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: { recap: "First pass.", time_label: "Day 1, morning" },
      events: [{ seq_from: 1, seq_to: 4, summary: "First event", content_hash: "first" }],
      dossierPatches: [],
    });
    const second = repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: { recap: "Second pass.", time_label: "Day 1, morning" },
      events: [{ seq_from: 1, seq_to: 4, summary: "Second event", content_hash: "second" }],
      dossierPatches: [],
    });
    expect(second.recap.id).toBe(first.recap.id);
    expect(second.recap.recap).toBe("First pass.");
    expect(repos.chronicle.listRecaps(chatId)).toHaveLength(1);
    expect(repos.chronicle.listEvents(chatId).map((event) => event.summary)).toEqual([
      "First event",
    ]);
  });

  it("reports deleted event counts from deleteAllByChat", () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 4,
      recap: { recap: "delete me", time_label: "Day 1, morning" },
      events: [
        {
          seq_from: 1,
          seq_to: 4,
          summary: "An event to delete",
          content_hash: "delete-event",
        },
      ],
      dossierPatches: [],
    });
    expect(repos.chronicle.deleteAllByChat(chatId)).toEqual({
      recaps: 1,
      events: 1,
      dossiers: 0,
      failures: 0,
    });
  });

  it("spreads FTS query terms across all query lines", () => {
    const query = ftsQueryFromText(
      "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu extra\nassistantword\n\nlocationword\ncastword",
      12,
    );
    expect(query).toContain('"assistantword"');
    expect(query).toContain('"locationword"');
    expect(query).toContain('"castword"');
  });
});
