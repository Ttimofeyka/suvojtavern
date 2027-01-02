/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { trackerConfigSchema } from "../schema/tracker";
import { DEFAULT_TRACKER_SCHEMA } from "./defaults";
import { canUseDelta, deltaSchema, supportsDelta } from "./delta";
import { suvojTrackerMechanism as mechanism } from "./mechanism-suvoj-tracker";
import { buildTrackerParts } from "./parts";
import type { TrackerData, TrackerGenerationInput } from "./registry";

const elena = {
  name: "Elena",
  pronouns: "she/her",
  outfit: "Linen dress, silver pendant",
  posture: "Standing",
  wants: "Read",
  knows: "The door is locked",
  voice: "Formal",
};
const base = {
  characters: [elena, { ...elena, name: "Kai" }],
  offstage: [{ name: "Jo", pronouns: "they/them", doing: "Walking" }],
  knownCast: ["Elena", "Kai", "Jo"],
  location: "Library",
  story_time: "Day 1",
  time_confidence: "approximate",
  time_since_last: "1 hour",
  secrets: [{ fact: "Key hidden", knows: ["Jo"], suspects: [] }],
};

function input(
  schema = DEFAULT_TRACKER_SCHEMA,
  snapshot: TrackerData = base,
): TrackerGenerationInput {
  return {
    chat: {} as TrackerGenerationInput["chat"],
    character: null,
    persona: null,
    messages: [],
    config: trackerConfigSchema.parse({ generation_mode: "adaptive" }),
    schema,
    previousTrackers: [snapshot],
    delta: true,
    parts: buildTrackerParts(schema),
  };
}

const custom = {
  properties: {
    stats: {
      type: "object",
      properties: { hp: { type: "integer", minimum: 0, maximum: 5 }, active: { type: "boolean" } },
      required: ["hp"],
    },
    note: { type: "string", maxLength: 2 },
    pets: {
      type: "array",
      maxItems: 2,
      items: {
        type: "object",
        properties: { name: { type: "string" }, type: { type: "string", enum: ["cat", "dog"] } },
        required: ["name", "type"],
      },
    },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["stats"],
};
const stats = { hp: 3, active: true };
const pet = { name: "Mimi", type: "cat" };
const state = { stats, note: "hi", pets: [pet], tags: ["red"] };

function parse(delta: unknown, request = input()) {
  return mechanism.parseResponse(JSON.stringify(delta), request);
}

describe("tracker delta schema", () => {
  it("keeps existing settings full by default and respects zero and false", () => {
    expect(
      trackerConfigSchema.parse({ generation_mode: "future", full_refresh_interval: -1 }),
    ).toMatchObject({ generation_mode: "full", full_refresh_interval: 20, retry_full: true });
    expect(
      trackerConfigSchema.parse({
        generation_mode: "delta",
        full_refresh_interval: 0,
        retry_full: false,
      }),
    ).toMatchObject({ generation_mode: "delta", full_refresh_interval: 0, retry_full: false });
  });

  it("sends an executable sparse schema instead of the full response contract", () => {
    const messages = mechanism.buildGenerationMessages(input());
    expect(messages.map((m) => m.content).join("\n")).not.toContain(
      "Respond with the full tracker every time",
    );
    const prompt = messages.at(-1)?.content ?? "";
    expect(prompt).toContain("TRACKER DELTA");
    const schema = JSON.parse(prompt.split("\n").at(-1) ?? "");
    expect(schema).toEqual(
      JSON.parse(
        JSON.stringify(deltaSchema(DEFAULT_TRACKER_SCHEMA)).replaceAll("{{user}}", "User"),
      ),
    );
    const validator = z.fromJSONSchema(schema);
    expect(validator.safeParse({}).success).toBe(true);
    expect(
      validator.safeParse({ update: { characters: { Elena: { posture: "sitting" } } } }).success,
    ).toBe(true);
    expect(validator.safeParse({ add: { characters: [{ name: "A" }] } }).success).toBe(false);
    expect(validator.safeParse({ update: { characters: [{ name: "A" }] } }).success).toBe(false);
    expect(validator.safeParse({ update: { secrets: { Key: { fact: "lost" } } } }).success).toBe(
      false,
    );
  });

  it("falls back rather than ignoring unsupported JSON Schema keywords or unsafe names", () => {
    for (const schema of [
      {},
      { type: "array" },
      { properties: {} },
      { ...custom, oneOf: [] },
      { properties: { bad: { $ref: "#/defs/foo" } } },
      { properties: { bad: { type: "string", pattern: "x" } } },
      { ...custom, required: ["missing"] },
      { properties: { invalid: { type: "string", minLength: 3, maxLength: 1 } } },
      { properties: { invalid: { type: "number", minimum: 3, maximum: 1 } } },
      {
        properties: {
          invalid: { type: "array", items: { type: "string" }, minItems: 3, maxItems: 1 },
        },
      },
      ...["__proto__", "constructor", "prototype"].map((key) => ({
        properties: { ...custom.properties, [key]: { type: "string" } },
      })),
    ]) {
      expect(supportsDelta(schema)).toBe(false);
    }
    expect(supportsDelta(custom)).toBe(true);
    expect(canUseDelta(custom, state)).toBe(true);
    expect(canUseDelta(custom, { ...state, pets: [pet, pet] })).toBe(false);
    expect(canUseDelta(custom, { ...state, stats: { active: false } })).toBe(false);
    expect(canUseDelta(custom, { ...state, stats: { hp: 1, other: 0 } })).toBe(false);
  });
});

describe("tracker delta materialization", () => {
  it("moves a character, preserves exact siblings and handles string lists and unkeyed replacements", () => {
    const original = structuredClone(base);
    const departed = { name: "Kai", pronouns: "she/her", doing: "Away" };
    const result = parse({
      update: { characters: { Elena: { posture: "Sitting" } }, secrets: [] },
      add: { offstage: [departed], knownCast: ["Lee"] },
      remove: { characters: ["Kai"] },
    });
    expect(result).toEqual({
      ...base,
      characters: [{ ...elena, posture: "Sitting" }],
      offstage: [departed, ...base.offstage],
      knownCast: [...base.knownCast, "Lee"],
      secrets: [],
    });
    expect(base).toEqual(original);
  });

  it("accepts fenced no-op, nested merges, false, zero, optional removal and whole lists", () => {
    const req = input(custom, state);
    expect(mechanism.parseResponse("```json\n{}\n```", req)).toEqual(state);
    expect(
      parse({ update: { stats: { hp: 0 }, pets: [] }, remove: { note: true, tags: ["red"] } }, req),
    ).toEqual({ stats: { hp: 0, active: true }, pets: [], tags: [] });
    expect(
      parse(
        {
          update: { stats: { active: false }, note: "🌗🌗" },
          add: { pets: [{ name: "Jo", type: "dog" }] },
        },
        req,
      ),
    ).toEqual({
      ...state,
      note: "🌗🌗",
      stats: { hp: 3, active: false },
      pets: [pet, { name: "Jo", type: "dog" }],
    });
  });

  it("rejects malformed JSON, unrelated blocks, missing bases and rebuilds", () => {
    for (const raw of [
      "{} {}",
      "[]",
      "null",
      "{",
      "```json\n{}\n```\n```json\n{}\n```",
      "text {}",
      '{"update":{},}',
    ]) {
      expect(() => mechanism.parseResponse(raw, input())).toThrow();
    }
    expect(() => parse({}, { ...input(), previousTrackers: [] })).toThrow();
    expect(() => parse({}, { ...input(), rebuildFromChronicle: true })).toThrow();
  });

  it("fails closed on bad operations, ambiguous identities, conflicts and invalid final snapshots", () => {
    const req = input(custom, state);
    const original = structuredClone(state);
    for (const delta of [
      state,
      { set: {} },
      { update: null },
      { update: { typo: "" } },
      { update: { stats: { hp: 1.5 } } },
      { update: { stats: { hp: -1 } } },
      { update: { stats: { hp: 6 } } },
      { update: { note: "abc" } },
      { update: { note: null } },
      { update: { stats: { ["__proto__"]: { a: 1 } } } },
      { update: { pets: { Mimi: { name: "rename" } } } },
      { update: { pets: { Ghost: { type: "dog" } } } },
      { update: { pets: { Mimi: { type: "fish" } } } },
      { add: { pets: [pet] } },
      { add: { pets: [{ name: "M" }] } },
      {
        add: {
          pets: [
            { ...pet, name: "N" },
            { ...pet, name: "O" },
          ],
        },
      },
      { update: { pets: [pet, pet] } },
      { remove: { stats: true } },
      { remove: { note: false } },
      { remove: { tags: ["blue"] } },
      { remove: { pets: ["Mimi", "Mimi"] } },
      { remove: { pets: ["Mimi"] }, update: { pets: { Mimi: { type: "dog" } } } },
      { remove: { pets: ["Mimi"] }, add: { pets: [pet] } },
      { update: { pets: [] }, add: { pets: [pet] } },
      { update: { note: "ok" }, remove: { note: true } },
      { update: { stats: { hp: 0 } }, remove: { tags: ["ghost"] } },
    ])
      expect(() => parse(delta, req)).toThrow();
    expect(state).toEqual(original);
  });

  it("scopes split replies to their own fields and applies all or none", () => {
    const req = input(custom, state);
    req.parts = buildTrackerParts(custom, { count: 2, fields: { pets: 2 } });
    const messages = mechanism.buildGenerationRequests?.(req);
    expect(messages?.length).toBe(2);
    expect(messages?.[1]?.messages.at(-1)?.content).toContain("GENERATION PART 2 OF 2");
    const first = JSON.stringify({ update: { stats: { hp: 4 } } });
    const second = JSON.stringify({ update: { pets: { Mimi: { type: "dog" } } } });
    expect(mechanism.parseResponses?.([first, second], req)).toEqual({
      ...state,
      stats: { ...stats, hp: 4 },
      pets: [{ ...pet, type: "dog" }],
    });
    for (const replies of [
      [first],
      [first, first],
      [second, first],
      [first, "not JSON"],
      [first, second, "{}"],
    ]) {
      expect(() => mechanism.parseResponses?.(replies, req)).toThrow();
    }
    expect(stats.hp).toBe(3);
  });
});
