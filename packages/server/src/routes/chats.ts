/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Chat, Persona } from "@suvoj/core";
import { Hono } from "hono";
import { z } from "zod";
import { cancelChronicleBackground } from "../chronicle/background";
import { cancelChronicleRebuild } from "../chronicle/rebuild";
import type { RouteDeps } from "../routes-deps";
import { badRequest, parseJsonBody } from "../routes-deps";
import { insertGreeting } from "./chats-greeting";

// Carry both sort keys rather than looking up the boundary chat: it may have
// been updated or deleted between requests.
function encodeCursor(chat: Chat): string {
  return Buffer.from(`${chat.updated_at}|${chat.id}`).toString("base64url");
}

const cursorSchema = z
  .base64url()
  .max(128)
  .transform((value) => Buffer.from(value, "base64url").toString().split("|"))
  .pipe(z.tuple([z.iso.datetime(), z.uuid()]))
  .transform(([updated_at, id]) => ({ updated_at, id }));

/** Default page size when `?limit=` is absent. */
const LIST_LIMIT_DEFAULT = 100;
/** Hard ceiling; larger numeric limits are clamped down to this. */
const LIST_LIMIT_MAX = 500;

/**
 * Query schema for GET /api/chats paging.
 *
 * `z.coerce.number()` accepts numeric query strings; non-numeric values become
 * NaN, which `.int()`/`.min(0)` reject → 400. Empty values are mapped to
 * `undefined` by the handler before parsing, so `?limit=` means "absent".
 * `limit` is deliberately NOT bounded here: a numeric limit outside 1..500 is
 * clamped in the handler (a friendly page-size request should not 400), while
 * `offset` must be a non-negative integer or it is rejected.
 *
 * `offset` is additionally capped at `Number.MAX_SAFE_INTEGER`: Zod's `.int()`
 * accepts integers far beyond 2^63, and binding one to `LIMIT ? OFFSET ?`
 * throws `datatype mismatch` in bun:sqlite — an unhandled 500 instead of the
 * `{error, details}` shape. Beyond the safe-integer range the value cannot
 * identify a real row anyway, so 400 is the honest answer.
 */
const listQuerySchema = z
  .object({
    limit: z.coerce.number().int().optional(),
    offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    cursor: cursorSchema.optional(),
  })
  .refine(({ cursor, offset }) => !cursor || !offset, {
    path: ["offset"],
    message: "Cannot combine a cursor with a nonzero offset",
  });

/** Empty query values count as absent, disabling that filter. */
function nonEmpty(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

const createChatSchema = z.object({
  character_id: z.string().min(1),
  persona_id: z.string().min(1).optional(),
  title: z.string().optional(),
});

const patchChatSchema = z.object({
  title: z.string().nullable().optional(),
  persona_id: z.string().nullable().optional(),
});

const forkChatSchema = z.object({
  from_message_id: z.string().min(1),
  title: z.string().optional(),
});

export function chatsRoutes(deps: RouteDeps): Hono {
  const app = new Hono();

  app.get("/api/chats", (c) => {
    const raw = c.req.query();
    const parsed = listQuerySchema.safeParse({
      limit: nonEmpty(raw.limit),
      offset: nonEmpty(raw.offset),
      cursor: nonEmpty(raw.cursor),
    });
    if (!parsed.success) {
      return c.json(
        badRequest(
          "Invalid query parameters",
          parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        ),
        400,
      );
    }
    // Out-of-range limits clamp (a too-large page is a hint, not an error);
    // a negative/non-numeric offset already failed the schema above.
    const limit = Math.min(Math.max(parsed.data.limit ?? LIST_LIMIT_DEFAULT, 1), LIST_LIMIT_MAX);
    const offset = parsed.data.offset ?? 0;
    // Empty `?character_id=` means "every chat", matching the other filters.
    const characterId = nonEmpty(raw.character_id);
    const search = nonEmpty(raw.search);
    // The filtered total includes rows before the cursor, so use one lookahead
    // row to determine whether there is another page.
    const items = deps.repos.chats.listSummaries({
      characterId,
      search,
      limit: limit + 1,
      offset,
      cursor: parsed.data.cursor,
    });
    const hasMore = items.length > limit;
    if (hasMore) items.pop();
    const last = items.at(-1);
    return c.json({
      items,
      next_cursor: hasMore && last ? encodeCursor(last) : null,
      total: deps.repos.chats.count(characterId, search),
      limit,
      offset,
    });
  });

  app.post("/api/chats", async (c) => {
    const parsed = parseJsonBody(createChatSchema, await c.req.json().catch(() => null));
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }
    const character = deps.repos.characters.get(parsed.value.character_id);
    if (!character) {
      return c.json({ error: `character ${parsed.value.character_id} not found` }, 404);
    }
    let persona: Persona | null = null;
    if (parsed.value.persona_id !== undefined) {
      persona = deps.repos.personas.get(parsed.value.persona_id);
      if (!persona) {
        return c.json({ error: `persona ${parsed.value.persona_id} not found` }, 404);
      }
    }
    const chat = deps.repos.chats.create({
      character_id: character.id,
      persona_id: persona?.id ?? null,
      title: parsed.value.title ?? null,
    });
    // Null when the character has no first_mes — the chat then starts empty.
    const greeting = insertGreeting(deps.repos, chat, character, persona);
    return c.json({ chat, greeting }, 201);
  });

  app.get("/api/chats/:id/summary", (c) => {
    const summary = deps.repos.chats.getSummary(c.req.param("id"));
    return summary ? c.json(summary) : c.json({ error: "chat not found" }, 404);
  });

  app.get("/api/chats/:id", (c) => {
    const chat = deps.repos.chats.get(c.req.param("id"));
    if (!chat) {
      return c.json({ error: "chat not found" }, 404);
    }
    return c.json(chat);
  });

  app.patch("/api/chats/:id", async (c) => {
    const parsed = parseJsonBody(patchChatSchema, await c.req.json().catch(() => null));
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }
    const personaId = parsed.value.persona_id;
    if (typeof personaId === "string" && !deps.repos.personas.get(personaId)) {
      return c.json({ error: `persona ${personaId} not found` }, 404);
    }
    const updated = deps.repos.chats.update(c.req.param("id"), {
      title: parsed.value.title,
      persona_id: personaId,
    });
    if (!updated) {
      return c.json({ error: "chat not found" }, 404);
    }
    return c.json(updated);
  });

  app.delete("/api/chats/:id", (c) => {
    const chatId = c.req.param("id");
    // Stop any detached Chronicle pass and manual rebuild before the chat's
    // rows disappear.
    cancelChronicleBackground(chatId);
    cancelChronicleRebuild(chatId);
    if (!deps.repos.chats.delete(chatId)) {
      return c.json({ error: "chat not found" }, 404);
    }
    return c.json({ ok: true });
  });

  app.post("/api/chats/:id/fork", async (c) => {
    const id = c.req.param("id");
    const parsed = parseJsonBody(forkChatSchema, await c.req.json().catch(() => null));
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }
    const point = deps.repos.messages.get(parsed.value.from_message_id);
    if (!point || point.chat_id !== id) {
      return c.json({ error: "fork point message not found in chat" }, 404);
    }
    const fork = deps.repos.chats.forkChat(parsed.value.from_message_id, {
      title: parsed.value.title,
    });
    return c.json({ id: fork.id, chat: fork }, 201);
  });

  return app;
}
