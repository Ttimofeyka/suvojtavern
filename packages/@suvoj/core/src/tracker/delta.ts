/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { z } from "zod";
import type { TrackerData } from "./registry";

// Only advertise deltas for the schema vocabulary we can validate. In
// particular, never silently discard a custom preset's $refs or conditionals.
const metadata = { description: z.string().optional(), title: z.string().optional() };
const count = z.int().nonnegative().optional();
const fields = z
  .string()
  .min(1)
  .refine((key) => !Object.hasOwn(Object.prototype, key) && key !== "prototype");
// z.record strips __proto__ during parsing. Reject such schemas before that
// conversion so a preset never silently loses a property.
const safeProperties = z.custom<TrackerData>(
  (value) => typeof value === "object" && value !== null && !Object.hasOwn(value, "__proto__"),
);
const stringSchema = z
  .strictObject({
    ...metadata,
    type: z.literal("string"),
    minLength: count,
    maxLength: count,
  })
  .refine((s) => (s.minLength ?? 0) <= (s.maxLength ?? Infinity));
const scalarSchema = z.union([
  stringSchema,
  z.strictObject({ ...metadata, type: z.literal("string"), enum: z.array(z.string()).min(1) }),
  z
    .strictObject({
      ...metadata,
      type: z.enum(["number", "integer"]),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
    })
    .refine((s) => (s.minimum ?? -Infinity) <= (s.maximum ?? Infinity)),
  z.strictObject({ ...metadata, type: z.literal("boolean") }),
]);

type Node =
  | z.infer<typeof scalarSchema>
  | ObjectNode
  | {
      type: "array";
      items: Node;
      minItems?: number;
      maxItems?: number;
      description?: string;
    };
type ObjectNode = {
  type: "object";
  properties: Record<string, Node>;
  required?: string[];
  additionalProperties: false;
  description?: string;
};

// Close every object, even where the prompt schema leaves extra keys implicit.
// A typo must fail rather than silently create a second, nearly identical field.
const node: z.ZodType<Node> = z.lazy(() =>
  z.union([
    scalarSchema,
    z
      .strictObject({
        ...metadata,
        type: z.literal("array"),
        items: node,
        minItems: count,
        maxItems: count,
      })
      .refine((s) => (s.minItems ?? 0) <= (s.maxItems ?? Infinity)),
    z
      .strictObject({
        ...metadata,
        type: z.literal("object").default("object"),
        properties: safeProperties.pipe(z.record(fields, node)),
        required: z.array(z.string()).optional(),
        additionalProperties: z.literal(false).default(false),
      })
      .refine((s) => s.required?.every((name) => Object.hasOwn(s.properties, name)) ?? true),
  ]),
);

function supported(schema: TrackerData): ObjectNode | undefined {
  const parsed = node.safeParse(schema);
  const value = parsed.data;
  return value?.type === "object" && Object.keys(value.properties).length ? value : undefined;
}

export function supportsDelta(schema: TrackerData): boolean {
  return !!supported(schema);
}

function named(items: Node): items is ObjectNode {
  return (
    items.type === "object" &&
    items.properties.name?.type === "string" &&
    !!items.required?.includes("name")
  );
}

function identity(item: unknown): string {
  return typeof item === "string" ? item : (item as { name: string }).name;
}

export function canUseDelta(schema: TrackerData, data: TrackerData): boolean {
  const root = supported(schema);
  if (!root || !z.fromJSONSchema(root).safeParse(data).success) return false;
  // A named update must resolve to exactly one row, never just the first match.
  for (const [key, field] of Object.entries(root.properties)) {
    const value = data[key];
    if (field.type === "array" && named(field.items) && Array.isArray(value)) {
      const names = value.map(identity);
      if (names.some((name) => !name.trim()) || new Set(names).size !== names.length) return false;
    }
  }
  return true;
}

function sparse(schema: Node): TrackerData {
  if (schema.type !== "object") return schema;
  // Arrays are replacements, so their items keep all required fields.
  return closed(
    Object.fromEntries(
      Object.entries(schema.properties).map(([key, child]) => [key, sparse(child)]),
    ),
  );
}

function closed(properties: TrackerData) {
  return { type: "object", properties, additionalProperties: false };
}

/** The exact same schema goes to the model and the local validator. */
export function deltaSchema(schema: TrackerData): TrackerData {
  const root = supported(schema);
  if (!root) throw new Error("Unsupported tracker delta schema");
  const update: TrackerData = {};
  const add: TrackerData = {};
  const remove: TrackerData = {};
  for (const [key, field] of Object.entries(root.properties)) {
    update[key] = sparse(field);
    const removals: TrackerData[] = [];
    if (!root.required?.includes(key)) removals.push({ const: true });
    if (field.type === "array" && (named(field.items) || field.items.type === "string")) {
      if (named(field.items)) {
        const { name: _name, ...mutable } = field.items.properties;
        const patch = sparse({ ...field.items, properties: mutable });
        update[key] = { anyOf: [field, { type: "object", additionalProperties: patch }] };
      }
      add[key] = { type: "array", items: field.items, minItems: 1 };
      removals.push({ type: "array", items: { type: "string" }, minItems: 1 });
    }
    if (removals.length) remove[key] = removals.length === 1 ? removals[0] : { anyOf: removals };
  }
  const operations: TrackerData = { update: closed(update) };
  if (Object.keys(add).length) operations.add = closed(add);
  if (Object.keys(remove).length) operations.remove = closed(remove);
  return closed(operations);
}

function merge(base: TrackerData, patch: TrackerData): TrackerData {
  const result = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    result[key] =
      value && typeof value === "object" && !Array.isArray(value)
        ? merge((base[key] ?? {}) as TrackerData, value as TrackerData)
        : value;
  }
  return result;
}

type Delta = {
  update?: TrackerData;
  add?: Record<string, unknown[]>;
  remove?: Record<string, true | string[]>;
};

/** A patch is never repaired by extracting a substring: truncating a list of
 * operations or accepting just the first of two JSON blocks loses changes. */
export function applyDelta(base: TrackerData, schema: TrackerData, raw: string): TrackerData {
  const text = raw.trim();
  const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text;
  const patch: Delta = JSON.parse(json);
  if (!z.fromJSONSchema(deltaSchema(schema)).safeParse(patch).success) {
    throw new Error("Invalid tracker delta: expected changes matching the requested schema");
  }
  const { update = {}, add = {}, remove = {} } = patch;
  const result = { ...base };
  for (const key of new Set([
    ...Object.keys(update),
    ...Object.keys(add),
    ...Object.keys(remove),
  ])) {
    const change = update[key];
    const drop = remove[key];
    const insert = add[key] ?? [];
    const old = base[key];
    if (drop === true) {
      if (old === undefined || change !== undefined || insert.length)
        throw new Error(`Invalid deletion: ${key}`);
      delete result[key];
    } else if (Array.isArray(change)) {
      if (drop || insert.length) throw new Error(`Conflicting replacement: ${key}`);
      result[key] = change;
    } else if (Array.isArray(old) || drop || insert.length) {
      const rows = new Map<string, unknown>();
      for (const item of (old ?? []) as unknown[]) {
        const name = identity(item);
        if (rows.has(name)) throw new Error(`Ambiguous entry in ${key}`);
        rows.set(name, item);
      }
      const removed = new Set(drop);
      for (const name of drop ?? []) {
        if (!rows.delete(name)) throw new Error(`Missing removal target in ${key}`);
      }
      for (const [name, edits] of Object.entries(change ?? {})) {
        if (!rows.has(name)) throw new Error(`Missing update target in ${key}`);
        rows.set(name, merge(rows.get(name) as TrackerData, edits as TrackerData));
      }
      for (const item of insert) {
        const name = identity(item);
        if (removed.has(name) || rows.has(name)) throw new Error(`Conflicting addition in ${key}`);
        rows.set(name, item);
      }
      const values = [...rows.values()];
      // The built-in offstage list is newest-first, unlike the oldest-first cast.
      result[key] =
        key === "offstage" && insert.length
          ? [...insert, ...values.slice(0, -insert.length)]
          : values;
    } else {
      result[key] = merge(base, { [key]: change })[key];
    }
  }
  return result;
}
