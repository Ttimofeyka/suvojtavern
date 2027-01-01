/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { api } from "../../lib/api";

/**
 * Chronicle API types and fetchers (the per-chat Chronicle panel and the
 * temporary rebuild panel). Mirrors packages/server/src/routes/chronicle.ts.
 */

export type ChronicleDossierKind =
  | "npc"
  | "relationship"
  | "promise_debt"
  | "timeline"
  | "location"
  | "faction"
  | "item";

export interface ChronicleEventDto {
  id: string;
  chat_id: string;
  window_id: string | null;
  seq_from: number;
  seq_to: number;
  event_type: string;
  summary: string;
  time_from: string | null;
  time_to: string | null;
  time_label: string | null;
  time_gap: string | null;
  characters: string[];
  locations: string[];
  items: string[];
  concepts: string[];
  cause: string | null;
  result: string | null;
  importance: number;
  should_persist: boolean;
  open_threads: string[];
  keywords: string[];
  quotes: string[];
  has_embedding: boolean;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

export interface ChronicleDossierFact {
  fact: string;
  status: "active" | "stale" | "superseded" | "expired" | "invalidated";
  transitions?: Array<{
    status: string;
    reason: string;
    source_seqs: number[];
    source_lost?: boolean;
  }>;
  source_seqs: number[];
  source_event_ids: string[];
}

export interface ChronicleDossierDto {
  id: string;
  chat_id: string;
  kind: ChronicleDossierKind;
  name: string;
  aliases: string[];
  facts: ChronicleDossierFact[];
  summary: string;
  first_seen_seq: number | null;
  last_seen_seq: number | null;
  first_seen_time: string | null;
  last_seen_time: string | null;
  has_embedding: boolean;
  status: "active" | "retired";
  created_at: string;
  updated_at: string;
}

export interface ChronicleRecapDto {
  id: string;
  chat_id: string;
  seq_from: number;
  seq_to: number;
  recap: string;
  time_from: string | null;
  time_to: string | null;
  time_label: string | null;
  time_gap: string | null;
  tokens: number;
  created_at: string;
  updated_at: string;
}

export interface ChronicleFailureDto {
  id: string;
  chat_id: string;
  kind: string;
  seq_from: number | null;
  seq_to: number | null;
  raw_output: string | null;
  error: string;
  created_at: string;
}

export interface ChronicleStateDto {
  chat_id: string;
  last_processed_seq: number | null;
  soft_clock: Record<string, unknown> | null;
  rebuild_status: "idle" | "running" | "paused" | "failed";
  rebuild_progress: Record<string, unknown> | null;
  updated_at: string;
}

export interface ChronicleEstimate {
  messages: number;
  uncovered_messages: number;
  windows: number;
  estimated_calls: number;
  estimated_tokens: number;
}

export interface ChronicleRebuildStatus {
  status: "idle" | "running" | "paused" | "failed";
  progress: Record<string, unknown> | null;
}

export interface ChronicleExtractionStatus {
  state: "up_to_date" | "catching_up" | "needs_repair" | "warming_up" | "waiting";
  latest_seq: number | null;
  last_processed_seq: number | null;
  covered_to: number | null;
  pending_windows: number;
  pending_messages: number;
  waiting_messages: number;
  warmup_remaining: number;
  failures: number;
  last_updated_at: string | null;
  window_size: number;
}

type ThreadStatus = "open" | "resolved" | "failed" | "abandoned";

export interface ChronicleResponse {
  threads: Array<{
    id: string;
    title: string;
    status: ThreadStatus;
    history: Array<{ seq: number; status: ThreadStatus; reason: string }>;
  }>;
  state: ChronicleStateDto;
  current_story_time: {
    label: string;
    confidence: "exact" | "approximate" | "unknown";
    approximate: boolean;
    gap: string | null;
  };
  coverage: {
    windows: number;
    covered_from: number | null;
    covered_to: number | null;
  };
  recaps: ChronicleRecapDto[];
  events: ChronicleEventDto[];
  dossiers: ChronicleDossierDto[];
  failures: ChronicleFailureDto[];
  estimate: ChronicleEstimate;
  extraction_status: ChronicleExtractionStatus;
  rebuild: ChronicleRebuildStatus;
  rebuild_status: ChronicleRebuildStatus["status"];
  rebuild_progress: Record<string, unknown> | null;
}

export interface ChronicleEventPatch {
  event_type?: string;
  summary?: string;
  time_label?: string | null;
  time_from?: string | null;
  time_to?: string | null;
  time_gap?: string | null;
  characters?: string[];
  locations?: string[];
  items?: string[];
  concepts?: string[];
  cause?: string | null;
  result?: string | null;
  importance?: number;
  should_persist?: boolean;
  open_threads?: string[];
  keywords?: string[];
  quotes?: string[];
}

export const sections = ["events", "threads", "recaps", "dossiers", "failures"] as const;
export type Section = (typeof sections)[number];
export interface ChroniclePage extends ChronicleResponse {
  pagination: {
    counts: Record<Section, number>;
    total: number;
    page: number;
    pages: number;
    characters: string[];
    locations: string[];
  };
}

export function getChroniclePage(
  chatId: string,
  params: string,
  signal: AbortSignal,
): Promise<ChroniclePage> {
  return api(`/api/chats/${encodeURIComponent(chatId)}/chronicle?${params}`, { signal });
}

export function getFailureRanges(
  chatId: string,
): Promise<Pick<ChronicleFailureDto, "seq_from" | "seq_to">[]> {
  return api(`/api/chats/${encodeURIComponent(chatId)}/chronicle/failures?ranges=1`);
}

export function getChronicleStatus(
  chatId: string,
  signal?: AbortSignal,
): Promise<
  ChronicleRebuildStatus & {
    estimate: ChronicleEstimate;
    extraction_status: ChronicleExtractionStatus;
  }
> {
  return api(`/api/chats/${encodeURIComponent(chatId)}/chronicle/status`, { signal });
}

export function updateChronicleEvent(
  chatId: string,
  eventId: string,
  patch: ChronicleEventPatch,
): Promise<ChronicleEventDto> {
  return api(
    `/api/chats/${encodeURIComponent(chatId)}/chronicle/events/${encodeURIComponent(eventId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export function deleteChronicleEvent(chatId: string, eventId: string): Promise<{ ok: boolean }> {
  return api(
    `/api/chats/${encodeURIComponent(chatId)}/chronicle/events/${encodeURIComponent(eventId)}`,
    { method: "DELETE" },
  );
}

export function regenerateChronicleWindow(
  chatId: string,
  input: { recap_id?: string; seq_from?: number; seq_to?: number },
): Promise<{
  recap: ChronicleRecapDto;
  events: ChronicleEventDto[];
  dossiers: ChronicleDossierDto[];
}> {
  return api(`/api/chats/${encodeURIComponent(chatId)}/chronicle/regenerate`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function rebuildChronicle(
  chatId: string,
  action: "start" | "pause" | "resume" | "cancel",
): Promise<ChronicleRebuildStatus & { ok: boolean }> {
  return api(`/api/chats/${encodeURIComponent(chatId)}/chronicle/rebuild`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

export function clearChronicle(chatId: string): Promise<{ ok: boolean }> {
  return api(`/api/chats/${encodeURIComponent(chatId)}/chronicle`, { method: "DELETE" });
}

export function listChronicleFailures(chatId: string): Promise<ChronicleFailureDto[]> {
  return api(`/api/chats/${encodeURIComponent(chatId)}/chronicle/failures`);
}

export function deleteChronicleFailure(
  chatId: string,
  failureId: string,
): Promise<{ ok: boolean }> {
  return api(
    `/api/chats/${encodeURIComponent(chatId)}/chronicle/failures/${encodeURIComponent(failureId)}`,
    { method: "DELETE" },
  );
}
