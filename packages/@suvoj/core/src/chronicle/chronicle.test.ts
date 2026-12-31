/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import { createRepositories } from "../repositories";
import { chronicleConfigSchema, extractionResultSchema } from "../schema/chronicle";
import { createTestDb } from "../test-utils";
import { applyDossierOperation, contentHash, isNearDuplicate, normalizeText } from "./dedupe";
import { parseExtractionResult } from "./parse";
import { applyDossierPatches, renderExtractionPrompt } from "./prompt";
import { bm25Normalized } from "./retrieval";
import {
  formatSoftClockLabel,
  nextSoftClock,
  parseStoryDay,
  parseStoryMinutes,
  relativeAgeLabel,
  resolveStoryTime,
  resolveWindowTime,
  storyGapLabel,
} from "./time";

describe("chronicle config schema", () => {
  it("fills all defaults and parses a partial override", () => {
    const defaults = chronicleConfigSchema.parse({});
    expect(defaults.extraction_window_size).toBe(10);
    expect(defaults.extract_min_messages).toBe(10);
    expect(defaults.memory_budget_tokens).toBe(8000);
    expect(defaults.raw_fallback_max_messages).toBe(5);
    expect(defaults.soft_clock_minutes_per_turn).toBe(10);
    expect(defaults.weights.dense).toBe(0.35);
    const custom = chronicleConfigSchema.parse({
      extraction_window_size: 12,
      weights: { dense: 0.5 },
    });
    expect(custom.extraction_window_size).toBe(12);
    expect(custom.weights.dense).toBe(0.5);
    expect(custom.weights.bm25).toBe(0.25);
    expect(chronicleConfigSchema.safeParse({ extraction_window_size: 99 }).success).toBe(false);
  });
});

describe("extraction result validation", () => {
  it("parses fenced strict JSON and rejects extra top-level keys", () => {
    const raw = `\`\`\`json
{"events":[{"summary":"Mira took the key","importance":7,"source_seqs":[1]}],"recap":"Mira takes a key."}
\`\`\``;
    const parsed = parseExtractionResult(raw);
    expect(parsed.recap).toBe("Mira takes a key.");
    expect(parsed.events[0]?.summary).toBe("Mira took the key");
    expect(parsed.events[0]?.importance).toBe(7);
    expect(parsed.dossier_patches).toEqual([]);
    expect(
      extractionResultSchema.safeParse({
        events: [],
        recap: "ok",
        extra: true,
      }).success,
    ).toBe(false);
    expect(() => parseExtractionResult("not json")).toThrow();
    expect(() =>
      parseExtractionResult(
        JSON.stringify({
          events: [{ summary: "x", quotes: ['"unattributed quote"'] }],
          recap: "ok",
        }),
      ),
    ).toThrow();
    const attributed = parseExtractionResult(
      JSON.stringify({
        events: [{ summary: "x", quotes: ['Mira: "exact wording"'] }],
        recap: "ok",
      }),
    );
    expect(attributed.events[0]?.quotes).toEqual(['Mira: "exact wording"']);
  });
});

describe("story time resolution", () => {
  it("formats approximate soft clock labels deterministically", () => {
    expect(formatSoftClockLabel(0)).toBe("~Day 1, night");
    expect(formatSoftClockLabel(8 * 60)).toBe("~Day 1, morning");
    expect(formatSoftClockLabel(23 * 60)).toBe("~Day 1, night");
    expect(formatSoftClockLabel(24 * 60)).toBe("~Day 1, night");
    expect(formatSoftClockLabel(29 * 60)).toBe("~Day 2, morning");
    expect(formatSoftClockLabel(1440 + 19 * 60)).toBe("~Day 2, evening");
    expect(parseStoryMinutes("Day 1, midnight")).toBe(24 * 60);
    expect(parseStoryMinutes("Day 1, midnight")).toBeGreaterThan(
      parseStoryMinutes("Day 1, night") ?? 0,
    );
    expect(relativeAgeLabel("Day 12, evening", "Day 7, morning")).toBe("~5 days ago");
    expect(relativeAgeLabel("Day 12, evening", "Day 11, morning")).toBe("~1 day ago");
    expect(relativeAgeLabel("Day 12, evening", "Day 12, morning")).toBe("same day");
    expect(relativeAgeLabel("Day 2, morning", "Day 1, night")).toBe("~1 day ago");
    expect(relativeAgeLabel("unknown", "Day 1")).toBe("earlier");
    expect(storyGapLabel("Day 1, morning", "Day 4, evening")).toBe("3 days later");
    expect(storyGapLabel("Day 1, night", "Day 2, morning")).toBe("1 day later");
    expect(parseStoryDay("Day 12, evening")).toBe(12);
    expect(parseStoryDay("~Day 3, morning")).toBe(3);
    expect(parseStoryDay("Monday 5")).toBeNull();
    expect(parseStoryDay("Holiday 3")).toBeNull();
  });

  it("uses tracker story_time when enabled and falls back to soft clock when disabled", () => {
    const repos = createRepositories(createTestDb());
    const config = chronicleConfigSchema.parse({ soft_clock_minutes_per_turn: 10 });
    const character = repos.characters.create({ name: "Hero" });
    const chat = repos.chats.create({ character_id: character.id });
    const m1 = repos.messages.insertMessage(chat.id, { role: "user", content: "m1" });
    repos.messages.insertMessage(chat.id, { role: "assistant", content: "m2" });
    repos.messages.insertMessage(chat.id, { role: "user", content: "m3" });

    // Tracker disabled: soft clock, clearly approximate.
    const soft = resolveStoryTime(repos, chat.id, 3, config);
    expect(soft.approximate).toBe(true);
    expect(soft.confidence).toBe("approximate");
    expect(soft.label.startsWith("~Day")).toBe(true);

    // Enable tracker with an exact story_time snapshot at message 1.
    repos.settings.set("tracker_config", { enabled: true });
    repos.trackers.create(chat.id, {
      message_id: m1.id,
      data: {
        story_time: "Day 12, evening",
        time_since_last: "~2 hours",
        time_confidence: "exact",
      },
    });
    const exact = resolveStoryTime(repos, chat.id, 3, config);
    expect(exact.label).toBe("Day 12, evening");
    expect(exact.approximate).toBe(false);
    expect(exact.confidence).toBe("exact");
    expect(exact.gap).toBe("~2 hours");

    const range = resolveWindowTime(repos, chat.id, 1, 3, config);
    expect(range.time_from).toBe("Day 12, evening");
    expect(range.time_label).toBe("Day 12, evening");
    expect(range.time_gap).toBe("~2 hours");

    // A non-canonical prose story_time is ignored; soft clock takes over.
    const chat2 = repos.chats.create({ character_id: character.id });
    const m2 = repos.messages.insertMessage(chat2.id, { role: "assistant", content: "m4" });
    repos.trackers.create(chat2.id, {
      message_id: m2.id,
      data: { story_time: "Night of the confrontation", time_confidence: "approximate" },
    });
    const fallback = resolveStoryTime(repos, chat2.id, 1, config);
    expect(fallback.approximate).toBe(true);
    expect(fallback.label.startsWith("~Day")).toBe(true);

    // A prose-ish tracker label whose suffix looks like `day N` is ignored too.
    repos.trackers.create(chat2.id, {
      message_id: m2.id,
      data: { story_time: "Monday 5", time_confidence: "exact" },
    });
    const fallback2 = resolveStoryTime(repos, chat2.id, 1, config);
    expect(fallback2.approximate).toBe(true);
    expect(fallback2.label.startsWith("~Day")).toBe(true);

    const clock = nextSoftClock(
      3,
      config,
      repos.chronicle.getState(chat.id),
      exact.label,
      exact.confidence,
    );
    expect(clock.last_seq).toBe(3);
    expect(clock.minutes_elapsed).toBe(8 * 60 + 20);
  });

  it("advances the soft clock on tracker scene transitions when scene mode is on", () => {
    const repos = createRepositories(createTestDb());
    const character = repos.characters.create({ name: "Hero" });
    const chat = repos.chats.create({ character_id: character.id });
    const m1 = repos.messages.insertMessage(chat.id, { role: "user", content: "m1" });
    const m2 = repos.messages.insertMessage(chat.id, { role: "assistant", content: "m2" });
    const m3 = repos.messages.insertMessage(chat.id, { role: "user", content: "m3" });
    repos.settings.set("tracker_config", { enabled: true });
    repos.trackers.create(chat.id, { message_id: m1.id, data: { location: "Hall" } });
    repos.trackers.create(chat.id, { message_id: m2.id, data: { location: "Hall" } });
    repos.trackers.create(chat.id, { message_id: m3.id, data: { location: "Courtyard" } });

    const onConfig = chronicleConfigSchema.parse({
      soft_clock_minutes_per_turn: 10,
      soft_clock_scene_based: true,
    });
    const offConfig = { ...onConfig, soft_clock_scene_based: false };
    const on = resolveStoryTime(repos, chat.id, 3, onConfig);
    const off = resolveStoryTime(repos, chat.id, 3, offConfig);
    // Base: 08:00 + two turns * 10m; one location change adds another step.
    expect(off.minutes).toBe(8 * 60 + 20);
    expect(on.minutes).toBe(8 * 60 + 30);
    const clock = nextSoftClock(
      3,
      onConfig,
      repos.chronicle.getState(chat.id),
      on.label,
      on.confidence,
      { repos, chatId: chat.id },
    );
    expect(clock.minutes_elapsed).toBe(8 * 60 + 30);
    expect(clock.scene_transitions).toBe(1);
  });
});

describe("normalization and dossier operations", () => {
  it("dedupes near-identical facts and applies add/update/remove", () => {
    expect(normalizeText("Mira  took—the KEY!")).toBe("mira took the key");
    expect(isNearDuplicate("Mira took the key", "Mira took the key.")).toBe(true);
    expect(contentHash("a", "b")).toBe(contentHash("a", "b"));
    let facts = applyDossierOperation([], {
      op: "add",
      fact: "Mira is a guard.",
      source_seqs: [1],
      source_event_ids: [],
    });
    facts = applyDossierOperation(facts, {
      op: "add",
      fact: "Mira is a guard",
      source_seqs: [2],
      source_event_ids: [],
    });
    expect(facts).toHaveLength(1);
    expect(facts[0]?.source_seqs).toEqual([1, 2]);
    facts = applyDossierOperation(facts, {
      op: "update",
      match: "Mira is a guard",
      fact: "Mira is the captain of the guard.",
      source_seqs: [3],
      source_event_ids: [],
    });
    expect(facts[0]?.fact).toBe("Mira is the captain of the guard.");
    facts = applyDossierOperation(facts, { op: "remove", match: "captain" });
    expect(facts).toEqual([]);
  });

  it("normalizes BM25 monotonically so stronger (more negative) matches score higher", () => {
    expect(bm25Normalized(undefined)).toBe(0);
    expect(bm25Normalized(0)).toBe(0);
    expect(bm25Normalized(-13.86)).toBeGreaterThan(bm25Normalized(-2.67));
    expect(bm25Normalized(-2.67)).toBeGreaterThan(bm25Normalized(-0.2));
    expect(bm25Normalized(-5)).toBeGreaterThan(0);
    expect(bm25Normalized(-5)).toBeLessThan(1);
  });

  it("guards dossier remove/update matching against empty and substring matches", () => {
    let facts = applyDossierOperation([], {
      op: "add",
      fact: "Mira is a guard.",
      source_seqs: [1],
    });
    facts = applyDossierOperation(facts, {
      op: "add",
      fact: "Miracle is a tavern.",
      source_seqs: [2],
    });
    // Punctuation-only match normalizes to "" and must not remove everything.
    facts = applyDossierOperation(facts, { op: "remove", match: "!!!" });
    expect(facts.map((fact) => fact.fact)).toEqual(["Mira is a guard.", "Miracle is a tavern."]);
    // Whole-word phrase match: "Mira" must not match "Miracle".
    facts = applyDossierOperation(facts, { op: "remove", match: "Mira" });
    expect(facts.map((fact) => fact.fact)).toEqual(["Miracle is a tavern."]);
  });

  it("keeps an existing dossier summary when a patch carries an empty summary", () => {
    const existing = [
      {
        id: "d1",
        chat_id: "c1",
        kind: "npc" as const,
        name: "Mira",
        aliases: [],
        facts: [
          {
            fact: "Mira is a guard.",
            status: "active" as const,
            source_seqs: [1],
            source_event_ids: [],
          },
        ],
        summary: "Captain of the guard.",
        first_seen_seq: 1,
        last_seen_seq: 1,
        first_seen_time: null,
        last_seen_time: null,
        embedding: null,
        embedding_model: null,
        embedding_dim: null,
        status: "active" as const,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ];
    const patched = applyDossierPatches(existing, [
      {
        kind: "npc",
        name: "Mira",
        summary: "",
        operations: [{ op: "add", fact: "Mira has a key.", source_seqs: [2] }],
      },
    ]);
    expect(patched[0]?.summary).toBe("Captain of the guard.");
    const updated = applyDossierPatches(existing, [
      {
        kind: "npc",
        name: "Mira",
        summary: "Captain of the city guard.",
        operations: [],
      },
    ]);
    expect(updated[0]?.summary).toBe("Captain of the city guard.");
  });

  it("does not recursively expand placeholder text inside inserted prompt content", () => {
    const config = chronicleConfigSchema.parse({});
    const rendered = renderExtractionPrompt(config, {
      messages: [
        {
          seq: 1,
          role: "user",
          name: "Hero",
          content: "Literal {{player_name}} and {{time_range}}",
        },
      ],
      timeFrom: "Day 1, morning",
      timeTo: "Day 1, morning",
      timeLabel: "Day 1, morning",
      timeGap: null,
      previousRecap: "Previous recap mentions {{story_txt}} literally.",
      previousTimeLabel: null,
      previousTimeGap: null,
      dossiers: [],
      playerName: "Alice",
    });
    expect(rendered.user).toContain(
      "<previous_recap>Previous recap mentions {{story_txt}} literally.</previous_recap>",
    );
    expect(rendered.user).toContain(
      "<passage>#1 Hero (user): Literal {{player_name}} and {{time_range}}</passage>",
    );
    expect(rendered.user).toContain(
      "<story_time_range>Day 1, morning -> Day 1, morning</story_time_range>",
    );
  });
});
