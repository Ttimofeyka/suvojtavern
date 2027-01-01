/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  type ChronicleConfig,
  type ChronicleDossier,
  type ChronicleEvent,
  type ChronicleRecap,
  chronicleConfigSchema,
  chronicleThreads,
  eventContentHash,
  resolveStoryTime,
} from "@suvoj/core";
import { Hono } from "hono";
import { z } from "zod";
import { cancelChronicleBackground } from "../chronicle/background";
import {
  chronicleConfigFor,
  chronicleExtractionStatus,
  estimateChronicleRebuild,
  regenerateChronicleWindow,
} from "../chronicle/extraction";
import { ChronicleRebuildManager, type ChronicleRebuildStatus } from "../chronicle/rebuild";
import { GatewayError, gatewayStatus } from "../gateway";
import { resolveSummarizerProfile } from "../profiles";
import type { RouteDeps } from "../routes-deps";
import { badRequest, parseJsonBody } from "../routes-deps";

/** Event shape on the wire — the embedding BLOB is never serialized. */
function eventDTO(event: ChronicleEvent) {
  const { embedding, ...rest } = event;
  return {
    ...rest,
    has_embedding: embedding !== null,
  };
}

function dossierDTO(dossier: ChronicleDossier) {
  const { embedding, ...rest } = dossier;
  return {
    ...rest,
    has_embedding: embedding !== null,
  };
}

function recapDTO(recap: ChronicleRecap) {
  return recap;
}

const pageQuery = z.object({
  section: z.enum(["events", "threads", "recaps", "dossiers", "failures"]),
  page: z.coerce.number().int().default(1),
  q: z.string().trim().toLowerCase().default(""),
  character: z.string().optional(),
  location: z.string().optional(),
  min_importance: z.coerce.number().int().min(1).max(10).default(1),
});

const pageSize = 20;

function inspectorSections(
  repo: RouteDeps["repos"]["chronicle"],
  chatId: string,
  recaps: ChronicleRecap[],
  failureCount: number,
  query?: z.infer<typeof pageQuery>,
) {
  const events = repo.listEventDetails(chatId);
  // Always project threads before filtering: later windows may resolve earlier openings.
  const threads = chronicleThreads(events, recaps);
  const dossiers = !query || query.section === "dossiers" ? repo.listDossierDetails(chatId) : [];
  const failures = !query || query.section === "failures" ? repo.listFailures(chatId) : [];
  if (!query) return { events, threads, recaps, dossiers, failures };

  const { section, q, character, location, min_importance } = query;
  const matches = (...fields: (string | null)[]) => fields.join(" ").toLowerCase().includes(q);
  const filtered = {
    events:
      section === "events"
        ? events.filter(
            (e) =>
              e.importance >= min_importance &&
              (!character || e.characters.includes(character)) &&
              (!location || e.locations.includes(location)) &&
              (!q ||
                matches(
                  e.summary,
                  e.event_type,
                  ...e.characters,
                  ...e.locations,
                  ...e.items,
                  ...e.keywords,
                  ...e.open_threads,
                  ...e.quotes,
                  ...e.concepts,
                  e.cause,
                  e.result,
                  e.time_label,
                  e.time_from,
                  e.time_to,
                  e.time_gap,
                )),
          )
        : [],
    threads:
      section === "threads"
        ? threads.filter(
            (t) =>
              !q || matches(t.title, t.status, ...t.history.flatMap((h) => [h.status, h.reason])),
          )
        : [],
    recaps:
      section === "recaps"
        ? recaps.filter(
            (r) =>
              !q ||
              matches(
                r.recap,
                r.time_label,
                r.time_from,
                r.time_to,
                r.time_gap,
                ...r.thread_updates.map((u) => u.reason),
              ),
          )
        : [],
    dossiers: dossiers.filter(
      (d) =>
        !q ||
        matches(
          d.name,
          d.kind,
          d.summary,
          ...d.aliases,
          ...d.facts.flatMap((f) => [
            f.fact,
            f.status,
            ...(f.transitions ?? []).map((t) => t.reason),
          ]),
        ),
    ),
    failures: failures.filter((f) => !q || matches(f.kind, f.error, f.raw_output)),
  };
  const total = filtered[section].length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(pages, Math.max(1, query.page));
  const offset = (page - 1) * pageSize;
  // Read the timeline from the end without reversing rows within a page.
  const end = section === "events" ? total - offset : offset + pageSize;
  return {
    ...filtered,
    [section]: filtered[section].slice(Math.max(0, end - pageSize), end),
    pagination: {
      page,
      pages,
      total,
      counts: {
        events: events.length,
        threads: threads.length,
        recaps: recaps.length,
        dossiers: section === "dossiers" ? dossiers.length : repo.countDossiers(chatId),
        failures: failureCount,
      },
      characters: [...new Set(events.flatMap((e) => e.characters))].sort(),
      locations: [...new Set(events.flatMap((e) => e.locations))].sort(),
    },
  };
}

/** Explicit PATCH schema (no defaults — absent fields keep their stored value). */
const editEventSchema = z.object({
  event_type: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
  time_label: z.string().nullable().optional(),
  time_from: z.string().nullable().optional(),
  time_to: z.string().nullable().optional(),
  time_gap: z.string().nullable().optional(),
  characters: z.array(z.string()).optional(),
  locations: z.array(z.string()).optional(),
  items: z.array(z.string()).optional(),
  concepts: z.array(z.string()).optional(),
  cause: z.string().nullable().optional(),
  result: z.string().nullable().optional(),
  importance: z.number().int().min(1).max(10).optional(),
  should_persist: z.boolean().optional(),
  open_threads: z.array(z.string()).optional(),
  keywords: z.array(z.string()).optional(),
  quotes: z.array(z.string()).optional(),
});

const regenerateBodySchema = z.object({
  recap_id: z.string().optional(),
  seq_from: z.number().int().min(1).optional(),
  seq_to: z.number().int().min(1).optional(),
  preset_id: z.string().optional(),
});

const rebuildBodySchema = z.object({
  action: z.enum(["start", "pause", "resume", "cancel"]).optional(),
  preset_id: z.string().optional(),
});

export function chronicleRoutes(deps: RouteDeps): Hono {
  const app = new Hono();
  const rebuildManager = new ChronicleRebuildManager(deps.repos, deps.gateway);

  app.get("/api/chats/:id/chronicle", (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    const query =
      c.req.query("section") === undefined ? undefined : pageQuery.safeParse(c.req.query());
    if (query && !query.success) return c.json(badRequest("Invalid Chronicle page query"), 400);
    const config = chronicleConfigFor(deps.repos);
    const state = deps.repos.chronicle.getState(chatId);
    const history = deps.repos.messages.listActive(chatId);
    const currentSeq = history[history.length - 1]?.seq ?? 1;
    const currentTime = resolveStoryTime(deps.repos, chatId, currentSeq, config);
    const recaps = deps.repos.chronicle.listRecaps(chatId);
    const estimate = estimateChronicleRebuild(deps.repos, chatId, config);
    const extractionStatus = chronicleExtractionStatus(deps.repos, chatId, config);
    const coveredFrom = recaps.length > 0 ? Math.min(...recaps.map((r) => r.seq_from)) : null;
    const coveredTo = recaps.length > 0 ? Math.max(...recaps.map((r) => r.seq_to)) : null;
    const rebuild = rebuildManager.status(chatId);
    return c.json({
      state: state ?? {
        chat_id: chatId,
        last_processed_seq: null,
        soft_clock: null,
        rebuild_status: "idle",
        rebuild_progress: null,
        updated_at: new Date(0).toISOString(),
      },
      current_story_time: {
        label: currentTime.label,
        confidence: currentTime.confidence,
        approximate: currentTime.approximate,
        gap: currentTime.gap,
      },
      coverage: {
        windows: recaps.length,
        covered_from: coveredFrom,
        covered_to: coveredTo,
      },
      ...inspectorSections(
        deps.repos.chronicle,
        chatId,
        recaps,
        extractionStatus.failures,
        query?.data,
      ),
      estimate,
      extraction_status: extractionStatus,
      rebuild,
      rebuild_status: rebuild.status,
      rebuild_progress: rebuild.progress,
    });
  });

  app.get("/api/chats/:id/chronicle/status", (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    const config = chronicleConfigFor(deps.repos);
    const rebuild = rebuildManager.status(chatId);
    return c.json({
      status: rebuild.status,
      progress: rebuild.progress,
      rebuild_status: rebuild.status,
      rebuild_progress: rebuild.progress,
      estimate: estimateChronicleRebuild(deps.repos, chatId, config),
      extraction_status: chronicleExtractionStatus(deps.repos, chatId, config),
    });
  });

  app.patch("/api/chats/:id/chronicle/events/:eventId", async (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    const current = deps.repos.chronicle.getEvent(c.req.param("eventId"));
    if (!current || current.chat_id !== chatId) {
      return c.json({ error: "Event not found" }, 404);
    }
    const parsed = parseJsonBody(editEventSchema, await c.req.json().catch(() => null));
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }
    const patch = { ...parsed.value };
    const hashChanged =
      (patch.summary !== undefined && patch.summary !== current.summary) ||
      (patch.event_type !== undefined && patch.event_type !== current.event_type);
    // The embedding text covers summary + keywords + characters + locations;
    // any of those changing (or the event_type, matching the previous rule)
    // makes the stored vector stale and it must be re-embedded.
    const embeddingChanged =
      hashChanged ||
      (patch.characters !== undefined &&
        JSON.stringify(patch.characters) !== JSON.stringify(current.characters)) ||
      (patch.locations !== undefined &&
        JSON.stringify(patch.locations) !== JSON.stringify(current.locations)) ||
      (patch.keywords !== undefined &&
        JSON.stringify(patch.keywords) !== JSON.stringify(current.keywords));
    if (hashChanged || embeddingChanged) {
      const nextType = patch.event_type ?? current.event_type;
      const nextSummary = patch.summary ?? current.summary;
      const update: Partial<ChronicleEvent> = { ...patch };
      if (hashChanged) {
        update.content_hash = eventContentHash(nextType, nextSummary);
      }
      if (embeddingChanged) {
        update.embedding = null;
        update.embedding_model = null;
        update.embedding_dim = null;
      }
      const updated = deps.repos.chronicle.updateEvent(current.id, update);
      return c.json(updated ? eventDTO(updated) : null);
    }
    const updated = deps.repos.chronicle.updateEvent(current.id, patch);
    return c.json(updated ? eventDTO(updated) : null);
  });

  app.delete("/api/chats/:id/chronicle/events/:eventId", (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    const current = deps.repos.chronicle.getEvent(c.req.param("eventId"));
    if (!current || current.chat_id !== chatId) {
      return c.json({ error: "Event not found" }, 404);
    }
    deps.repos.chronicle.deleteEvent(chatId, current.id);
    return c.json({ ok: true });
  });

  app.post("/api/chats/:id/chronicle/regenerate", async (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    let raw: unknown = {};
    const text = await c.req.text().catch(() => "");
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        return c.json(badRequest("Invalid JSON body"), 400);
      }
    }
    const body = parseJsonBody(regenerateBodySchema, raw);
    if (!body.ok) {
      return c.json(body.error, 400);
    }
    if (body.value.preset_id !== undefined && !deps.repos.presets.get(body.value.preset_id)) {
      return c.json({ error: "Preset not found" }, 404);
    }
    let seqFrom = body.value.seq_from;
    let seqTo = body.value.seq_to;
    if (body.value.recap_id !== undefined) {
      const recap = deps.repos.chronicle.getRecap(body.value.recap_id);
      if (!recap || recap.chat_id !== chatId) {
        return c.json({ error: "Recap window not found" }, 404);
      }
      seqFrom = recap.seq_from;
      seqTo = recap.seq_to;
    }
    if (seqFrom === undefined || seqTo === undefined) {
      return c.json(badRequest("seq_from and seq_to (or recap_id) are required"), 400);
    }
    if (seqFrom > seqTo) {
      return c.json(badRequest("seq_from must be <= seq_to"), 400);
    }
    const messages = deps.repos.messages
      .listActive(chatId)
      .filter((message) => message.seq >= seqFrom && message.seq <= seqTo);
    if (messages.length === 0) {
      return c.json({ error: "No messages in that window" }, 400);
    }
    try {
      const config = chronicleConfigFor(deps.repos, body.value.preset_id);
      const profile = resolveSummarizerProfile(deps.repos, config.profile_id);
      const result = await regenerateChronicleWindow(
        deps.repos,
        deps.gateway,
        chatId,
        config,
        { seq_from: seqFrom, seq_to: seqTo },
        { profile, signal: c.req.raw.signal },
      );
      if (!result) {
        return c.json({ error: "Chronicle regeneration failed" }, 502);
      }
      return c.json({
        recap: recapDTO(result.recap),
        events: result.events.map(eventDTO),
        dossiers: result.dossiers.map(dossierDTO),
      });
    } catch (err) {
      if (err instanceof GatewayError) {
        return c.json({ error: err.message }, gatewayStatus(err));
      }
      return c.json(
        { error: err instanceof Error ? err.message : "Chronicle regeneration failed" },
        500,
      );
    }
  });

  app.post("/api/chats/:id/chronicle/rebuild", async (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    let raw: unknown = {};
    const text = await c.req.text().catch(() => "");
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        return c.json(badRequest("Invalid JSON body"), 400);
      }
    }
    const body = parseJsonBody(rebuildBodySchema, raw);
    if (!body.ok) {
      return c.json(body.error, 400);
    }
    if (body.value.preset_id !== undefined && !deps.repos.presets.get(body.value.preset_id)) {
      return c.json({ error: "Preset not found" }, 404);
    }
    const action = body.value.action ?? "start";
    let status: ChronicleRebuildStatus;
    if (action === "start") {
      const config = chronicleConfigFor(deps.repos, body.value.preset_id);
      status = rebuildManager.start(chatId, config);
    } else if (action === "pause") {
      status = rebuildManager.pause(chatId);
    } else if (action === "resume") {
      status = rebuildManager.resume(chatId);
    } else {
      status = rebuildManager.cancel(chatId);
    }
    return c.json({
      ok: true,
      status: status.status,
      progress: status.progress,
      rebuild_status: status.status,
      rebuild_progress: status.progress,
    });
  });

  app.delete("/api/chats/:id/chronicle", (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    if (rebuildManager.isRunning(chatId)) {
      rebuildManager.cancel(chatId);
    }
    // Abort any detached automatic pass; its commit guard drops stale output,
    // so the cleared chat cannot be repopulated by work already in flight.
    cancelChronicleBackground(chatId);
    const deleted = deps.repos.chronicle.deleteAllByChat(chatId);
    return c.json({ ok: true, deleted });
  });

  app.get("/api/chats/:id/chronicle/failures", (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    if (c.req.query("ranges") === "1")
      return c.json(deps.repos.chronicle.listFailureRanges(chatId));
    return c.json(deps.repos.chronicle.listFailures(chatId));
  });

  app.delete("/api/chats/:id/chronicle/failures/:failureId", (c) => {
    const chatId = c.req.param("id");
    if (!deps.repos.chats.get(chatId)) {
      return c.json({ error: "Chat not found" }, 404);
    }
    deps.repos.chronicle.deleteFailure(chatId, c.req.param("failureId"));
    return c.json({ ok: true });
  });

  // Dedicated Chronicle config endpoints (the same memory_config.chronicle
  // entry the memory strategy resolves; other strategies' entries survive).
  app.get("/api/chronicle/config", (c) => {
    const raw = deps.repos.settings.get<Record<string, unknown>>("memory_config");
    const stored =
      raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.chronicle === "object"
        ? raw.chronicle
        : {};
    const parsed = chronicleConfigSchema.safeParse(stored);
    return c.json({
      config: parsed.success ? parsed.data : chronicleConfigSchema.parse({}),
    });
  });

  app.put("/api/chronicle/config", async (c) => {
    const parsed = parseJsonBody(chronicleConfigSchema, await c.req.json().catch(() => undefined));
    if (!parsed.ok) {
      return c.json(parsed.error, 400);
    }
    const raw = deps.repos.settings.get<Record<string, unknown>>("memory_config");
    const current = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const config: ChronicleConfig = parsed.value;
    deps.repos.settings.set("memory_config", { ...current, chronicle: config });
    return c.json({ config });
  });

  return app;
}
