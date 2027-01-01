/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { beforeEach, describe, expect, it } from "bun:test";
import type { Repositories } from "../../repositories";
import { createRepositories } from "../../repositories";
import { createTestDb } from "../../test-utils";
import { countMessagesTokens, countTokens } from "../tokens";
import { chronicleStrategy } from "./chronicle";

let repos: Repositories;
let chatId: string;

beforeEach(() => {
  repos = createRepositories(createTestDb());
  const character = repos.characters.create({ name: "Hero" });
  chatId = repos.chats.create({ character_id: character.id }).id;
  for (let i = 1; i <= 30; i++) {
    const role = i % 2 === 0 ? "assistant" : "user";
    const content =
      i <= 15
        ? `old long message ${i} `.repeat(12)
        : i === 29
          ? "What happened to Mira and the silver key?"
          : `live message ${i}`;
    repos.messages.insertMessage(chatId, { role, content });
  }
});

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    extraction_window_size: 5,
    extract_min_messages: 1,
    live_budget_tokens: 150,
    memory_budget_tokens: 600,
    head_refresh_windows: 2,
    min_importance: 1,
    min_similarity: 0.1,
    retrieval_top_k: 5,
    raw_fallback_enabled: false,
    ...overrides,
  };
}

describe("chronicle memory strategy", () => {
  it("leaves short chats under the live budget byte-identical with no memory block", async () => {
    const history = repos.messages.listActive(chatId).slice(0, 5);
    const result = await chronicleStrategy.apply(history, 100000, {
      chatId,
      config: { live_budget_tokens: 50000, memory_budget_tokens: 8000 },
      summaries: repos.summaries,
      repos,
    });
    expect(result.history).toEqual(history);
    expect(result.summary).toBeUndefined();
    expect(result.tail).toBeUndefined();
  });

  it("injects stable head recaps and a dynamic tail with story time and retrieved old events", async () => {
    // Three old windows: batched head refresh (2) keeps the newest one out of
    // the head block so its event is retrieved into the dynamic tail.
    const w1 = repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 5,
      recap: { recap: "First old recap.", time_label: "Day 1, morning" },
      events: [],
      dossierPatches: [],
    });
    const w2 = repos.chronicle.commitWindow(chatId, {
      seq_from: 6,
      seq_to: 10,
      recap: { recap: "Second old recap.", time_label: "Day 2, morning" },
      events: [],
      dossierPatches: [],
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 11,
      seq_to: 15,
      recap: { recap: "Third recap window.", time_label: "Day 3, morning" },
      events: [
        {
          seq_from: 11,
          seq_to: 12,
          event_type: "item_acquired",
          summary: "Mira stole the silver key from the vault.",
          characters: ["Mira"],
          locations: ["vault"],
          keywords: ["silver", "key"],
          importance: 8,
          content_hash: "silver-key",
          time_label: "Day 3, morning",
        },
      ],
      dossierPatches: [
        {
          kind: "npc",
          name: "Mira",
          operations: [{ op: "add", fact: "Mira stole the silver key.", source_seqs: [11] }],
        },
      ],
    });
    void w1;
    void w2;

    const history = repos.messages.listActive(chatId);
    const result = await chronicleStrategy.apply(history, 1000, {
      chatId,
      config: baseConfig(),
      summaries: repos.summaries,
      repos,
    });

    // Covered old messages are hidden; live messages survive.
    expect(result.history.every((message) => message.seq >= 16)).toBe(true);
    expect(result.summary?.text).toContain("First old recap.");
    expect(result.summary?.text).toContain("Second old recap.");
    expect(result.summary?.text).not.toContain("Third recap window.");
    // Tail has current story time + retrieved event + dossier, no relative
    // ages in the head block.
    expect(result.tail?.text).toContain("CURRENT STORY TIME:");
    expect(result.tail?.text).toContain("Mira stole the silver key");
    expect(result.tail?.text).toContain("PAST EVENTS");
    expect(result.tail?.text).toContain("DOSSIERS");
    expect(result.summary?.text).not.toContain("days ago");
    // Memory stays under the configured cap.
    const memoryTokens =
      countTokens(result.summary?.text ?? "") + countTokens(result.tail?.text ?? "");
    expect(memoryTokens).toBeLessThanOrEqual(600);
  });

  it("retrieves omitted head-window details, not repeated recap text or live events", async () => {
    const repeated = "Mira stole the silver key.";
    const detail = "Mira hid the key in a blue teapot.";
    const live = "Mira sold the silver key.";
    const event = (summary: string, seq: number, importance: number) => ({
      seq_from: seq,
      seq_to: seq,
      summary,
      importance,
      characters: ["Mira"],
      content_hash: summary,
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 15,
      recap: { recap: `They entered the vault. ${repeated}`, time_label: "Day 1" },
      events: [event(repeated, 1, 10), event(detail, 2, 6)],
      dossierPatches: [],
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 16,
      seq_to: 30,
      recap: { recap: "The current scene.", time_label: "Day 2" },
      events: [event(live, 29, 10)],
      dossierPatches: [],
    });
    const history = repos.messages.listActive(chatId);
    const result = await chronicleStrategy.apply(history, 1000, {
      chatId,
      config: baseConfig({ retrieval_top_k: 1 }),
      summaries: repos.summaries,
      repos,
    });
    expect(result.history).toEqual(history.slice(15));
    expect(result.summary?.text).toContain(repeated);
    expect(result.tail?.text).toContain(detail);
    expect(result.tail?.text).not.toContain(repeated);
    expect(result.tail?.text).not.toContain(live);
  });

  it("finds an exact quote even when the summary is already in the head", async () => {
    const summary = "They discussed the combination.";
    const quote = 'Guide: "Silver means 47-12-89."';
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 5,
      recap: { recap: summary },
      events: [{ summary, quotes: [quote], content_hash: "vault" }],
      dossierPatches: [],
    });
    const result = await chronicleStrategy.apply(repos.messages.listActive(chatId), 1000, {
      chatId,
      config: baseConfig(),
      summaries: repos.summaries,
      repos,
    });
    expect(result.summary?.text).toContain(summary);
    expect(result.tail?.text).toContain(quote);
  });

  it("keeps the full live suffix when a tight overall budget limits memory", async () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 20,
      recap: {
        recap: `Very long recap ${"recap words ".repeat(200)}`,
        time_label: "Day 1, morning",
      },
      events: [
        {
          seq_from: 1,
          seq_to: 20,
          summary: `An important event ${"details ".repeat(100)}`,
          importance: 9,
          content_hash: "big",
        },
      ],
      dossierPatches: [],
    });
    const history = repos.messages.listActive(chatId);
    // Even a recap covering 16..20 cannot displace those turns.
    const result = await chronicleStrategy.apply(history, 180, {
      chatId,
      config: baseConfig({ live_budget_tokens: 150, memory_budget_tokens: 200 }),
      summaries: repos.summaries,
      repos,
    });
    expect(result.summary).toBeUndefined();
    expect(result.history.map((message) => message.seq)).toEqual(
      history.filter((message) => message.seq >= 16).map((message) => message.seq),
    );
    const memoryTokens =
      countTokens(result.summary?.text ?? "") + countTokens(result.tail?.text ?? "");
    const liveTokens = result.history.reduce((sum, m) => sum + countTokens(m.content) + 4, 0);
    expect(liveTokens + memoryTokens).toBeLessThanOrEqual(180);
  });

  it("includes the recap when a single window is smaller than the head refresh batch", async () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 15,
      recap: {
        recap: "Old recap covering the first fifteen messages.",
        time_label: "Day 1, morning",
      },
      events: [],
      dossierPatches: [],
    });
    const history = repos.messages.listActive(chatId);
    const result = await chronicleStrategy.apply(history, 1000, {
      chatId,
      config: baseConfig({ head_refresh_windows: 2, raw_fallback_enabled: false }),
      summaries: repos.summaries,
      repos,
    });
    // Batching must not hide a single covered window with no head recap.
    expect(result.summary?.text).toContain("Old recap covering the first fifteen messages.");
    expect(result.history.every((message) => message.seq >= 16)).toBe(true);
  });

  it("restores messages of a batched-out window when no event/raw excerpt represents it", async () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 5,
      recap: { recap: "Window one.", time_label: "Day 1, morning" },
      events: [],
      dossierPatches: [],
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 6,
      seq_to: 10,
      recap: { recap: "Window two.", time_label: "Day 2, morning" },
      events: [],
      dossierPatches: [],
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 11,
      seq_to: 15,
      recap: { recap: "Window three.", time_label: "Day 3, morning" },
      events: [],
      dossierPatches: [],
    });
    const history = repos.messages.listActive(chatId);
    const result = await chronicleStrategy.apply(history, 2000, {
      chatId,
      config: baseConfig({
        head_refresh_windows: 2,
        raw_fallback_enabled: false,
        live_budget_tokens: 500,
      }),
      summaries: repos.summaries,
      repos,
    });
    // Windows 1-2 are in the stable head; window 3 is in the next incomplete
    // batch and has no event/raw excerpt, so its messages stay live.
    expect(result.summary?.text).toContain("Window one.");
    expect(result.summary?.text).toContain("Window two.");
    expect(result.summary?.text).not.toContain("Window three.");
    expect(result.history.some((message) => message.seq >= 11 && message.seq <= 15)).toBe(true);
  });

  it("fills the verbatim suffix even with complete coverage and raw fallback", async () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 10,
      recap: { recap: "Window one.", time_label: "Day 1, morning" },
      events: [],
      dossierPatches: [],
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 11,
      seq_to: 20,
      recap: { recap: "Window two.", time_label: "Day 2, morning" },
      events: [],
      dossierPatches: [],
    });
    repos.chronicle.commitWindow(chatId, {
      seq_from: 21,
      seq_to: 30,
      recap: { recap: "Window three.", time_label: "Day 3, morning" },
      events: [],
      dossierPatches: [],
    });
    const history = repos.messages.listActive(chatId);
    const result = await chronicleStrategy.apply(history, 10000, {
      chatId,
      config: baseConfig({
        head_refresh_windows: 2,
        raw_fallback_enabled: true,
        raw_fallback_max_messages: 5,
        raw_fallback_threshold: 2,
        live_budget_tokens: 300,
        memory_budget_tokens: 4000,
      }),
      summaries: repos.summaries,
      repos,
    });
    // Window two straddles the live boundary and window three is entirely live.
    expect(result.summary?.text).toContain("Window one.");
    expect(result.summary?.text).not.toContain("Window two.");
    expect(result.summary?.text).not.toContain("Window three.");
    const start = history.length - result.history.length;
    expect(result.history).toEqual(history.slice(start));
    expect(countMessagesTokens(result.history)).toBeLessThanOrEqual(300);
    expect(countMessagesTokens(history.slice(start - 1))).toBeGreaterThan(300);
    expect(result.tail?.text).toContain(`#${history[start - 1]?.seq} `);
    expect(result.tail?.text).not.toContain(`#${history[start]?.seq} `);
    expect(result.tail?.text).not.toContain("#30 ");
  });

  it("balances auto live history and recaps even when the memory cap exceeds context", async () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 10,
      recap: { recap: "Older story.", time_label: "Day 1" },
      events: [],
      dossierPatches: [],
    });
    const history = repos.messages.listActive(chatId);
    const result = await chronicleStrategy.apply(history, 400, {
      chatId,
      config: baseConfig({ live_budget_tokens: 0 }),
      summaries: repos.summaries,
      repos,
    });
    expect(result.summary?.text).toContain("Older story.");
    expect(result.history).toEqual(history.slice(-result.history.length));
    expect(result.history.length).toBeGreaterThanOrEqual(15);
    const memory = countTokens(result.summary?.text ?? "") + countTokens(result.tail?.text ?? "");
    expect(countMessagesTokens(result.history) + memory).toBeLessThanOrEqual(400);
  });

  it("keeps memory when live history alone exceeds live_budget_tokens", async () => {
    repos.chronicle.commitWindow(chatId, {
      seq_from: 1,
      seq_to: 20,
      recap: {
        recap: "Old recap covering the first twenty messages.",
        time_label: "Day 1, morning",
      },
      events: [],
      dossierPatches: [],
    });
    const history = repos.messages.listActive(chatId);
    // The uncovered live window (21..30) is ~76 tokens, over this 30-token
    // live budget. Memory must still be injected and the live window trimmed.
    const result = await chronicleStrategy.apply(history, 1000, {
      chatId,
      config: baseConfig({
        live_budget_tokens: 30,
        memory_budget_tokens: 600,
        raw_fallback_enabled: false,
      }),
      summaries: repos.summaries,
      repos,
    });
    expect(result.summary?.text).toContain("Old recap covering the first twenty messages.");
    expect(result.tail?.text).toContain("CURRENT STORY TIME:");
    expect(result.history.every((message) => message.seq >= 21)).toBe(true);
    expect(result.history.length).toBeGreaterThan(0);
    const memoryTokens =
      countTokens(result.summary?.text ?? "") + countTokens(result.tail?.text ?? "");
    expect(
      memoryTokens + result.history.reduce((sum, m) => sum + countTokens(m.content) + 4, 0),
    ).toBeLessThanOrEqual(1000);
  });

  it("keeps the newest live message even when it alone exceeds the live budget", async () => {
    const character = repos.characters.create({ name: "Second Hero" });
    const secondChat = repos.chats.create({ character_id: character.id });
    repos.messages.insertMessage(secondChat.id, {
      role: "user",
      content: "important current turn ".repeat(80),
    });
    const history = repos.messages.listActive(secondChat.id);
    const result = await chronicleStrategy.apply(history, 1000, {
      chatId: secondChat.id,
      config: baseConfig({
        live_budget_tokens: 50,
        memory_budget_tokens: 500,
        raw_fallback_enabled: false,
      }),
      summaries: repos.summaries,
      repos,
    });
    expect(result.history.map((message) => message.seq)).toEqual([1]);
    expect(result.history[0]?.content).toContain("important current turn");
  });
});
