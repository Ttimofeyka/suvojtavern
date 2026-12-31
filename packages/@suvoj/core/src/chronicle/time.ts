/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Repositories } from "../repositories";
import type { ChronicleConfig, SoftClock, StoryTimeConfidence } from "../schema/chronicle";
import { softClockSchema } from "../schema/chronicle";
import { isTrackerEnabledForChat } from "../tracker/injection";

/**
 * Story-time resolution helpers. Chronicle is time-aware without inventing
 * dates: an exact tracker-maintained story clock wins when available, and a
 * deterministic soft clock (minutes per turn) supplies clearly-marked
 * approximate labels otherwise.
 */

export interface StoryTimeInfo {
  /** Human-readable label, e.g. `Day 12, evening` or `~Day 3, morning`. */
  label: string;
  confidence: StoryTimeConfidence;
  approximate: boolean;
  /** Approximate minutes since story start, when derivable. */
  minutes: number | null;
  /** Gap since the previous tracker snapshot, when stated. */
  gap: string | null;
}

export interface WindowTimeRange {
  time_from: string;
  time_to: string;
  time_label: string;
  time_gap: string | null;
  from: StoryTimeInfo;
  to: StoryTimeInfo;
}

const DAY_MINUTES = 1440;

/**
 * Canonical story-day convention: a story day starts at 05:00 and its phases
 * advance morning → afternoon → evening → night → next day's morning.
 * `night` covers 22:00–05:00, so `Day N, night` is followed by
 * `Day N+1, morning` (never `Day N, morning`).
 */
const DAY_START_MINUTES = 5 * 60;

/** Soft clock starts at Day 1, 08:00 (morning), not at midnight. */
export const SOFT_CLOCK_START_MINUTES = 8 * 60;

/** Time-of-day bucket for a soft-clock label (canonical phase order). */
function dayPartOf(minuteOfDay: number): string {
  const hour = Math.floor(minuteOfDay / 60);
  if (hour < 5) return "night";
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  if (hour < 22) return "evening";
  return "night";
}

/** Deterministic approximate label from elapsed story minutes. */
export function formatSoftClockLabel(minutes: number): string {
  const safe = Math.max(0, minutes);
  // The day rolls over at 05:00, so 00:00–05:00 stays in the previous day's
  // night bucket and the next morning increments the day number.
  const day = Math.max(1, Math.floor((safe - DAY_START_MINUTES) / DAY_MINUTES) + 1);
  const part = dayPartOf(safe % DAY_MINUTES);
  return `~Day ${day}, ${part}`;
}

/** Extracts the `Day N` number from a story label, or null when absent. */
export function parseStoryDay(label: string | null | undefined): number | null {
  if (!label) {
    return null;
  }
  // Require a word boundary so prose like "Monday 5" / "Holiday 3" is not
  // mistaken for a canonical `Day N` story label.
  const match = /\bDay\s+(\d+)\b/i.exec(label);
  if (!match?.[1]) {
    return null;
  }
  const day = Number(match[1]);
  return Number.isFinite(day) ? day : null;
}

/** Extracts a rough minute-of-day from labels like `evening` / `morning`. */
function partMinutes(label: string): number | null {
  const lower = label.toLowerCase();
  // Check "midnight" before "night": the latter is a substring of the former.
  if (lower.includes("midnight")) return 24 * 60;
  if (lower.includes("night")) return 23 * 60;
  if (lower.includes("morning")) return 8 * 60;
  if (lower.includes("afternoon")) return 14 * 60;
  if (lower.includes("evening")) return 19 * 60;
  if (lower.includes("noon")) return 12 * 60;
  return null;
}

/** Rough absolute story minutes for a label (for relative-age math). */
export function parseStoryMinutes(label: string | null | undefined): number | null {
  if (!label) {
    return null;
  }
  const day = parseStoryDay(label);
  if (day === null) {
    return null;
  }
  const part = partMinutes(label);
  return (day - 1) * DAY_MINUTES + (part ?? 12 * 60);
}

/**
 * Relative age phrase against the current story time. Uses story labels, not
 * real `created_at`: old events are labelled by when they happened in the
 * story, never by wall-clock generation time.
 */
export function relativeAgeLabel(
  currentLabel: string | null | undefined,
  eventLabel: string | null | undefined,
): string {
  const currentDay = parseStoryDay(currentLabel);
  const eventDay = parseStoryDay(eventLabel);
  if (currentDay === null || eventDay === null) {
    return "earlier";
  }
  // Canonical day numbers already encode the phase order (night belongs to
  // the day that started that morning), so day difference is the age.
  const diff = currentDay - eventDay;
  if (diff <= 0) {
    return "same day";
  }
  if (diff === 1) {
    return "~1 day ago";
  }
  return `~${diff} days ago`;
}

/** Human gap between two story labels, e.g. `3 days later` / `same day`. */
export function storyGapLabel(
  previousLabel: string | null | undefined,
  nextLabel: string | null | undefined,
): string | null {
  const previousDay = parseStoryDay(previousLabel);
  const nextDay = parseStoryDay(nextLabel);
  if (previousDay === null || nextDay === null) {
    return null;
  }
  const diff = nextDay - previousDay;
  if (diff <= 0) {
    return "same day";
  }
  if (diff === 1) {
    return "1 day later";
  }
  return `${diff} days later`;
}

/** Minutes elapsed at `seq` for the soft clock. */
export function softClockMinutesAt(
  seq: number,
  config: Pick<ChronicleConfig, "soft_clock_minutes_per_turn">,
  state: { soft_clock?: SoftClock | null } | null,
): number {
  const step = config.soft_clock_minutes_per_turn;
  const clock = state?.soft_clock ?? null;
  if (clock && typeof clock.last_seq === "number" && seq >= clock.last_seq) {
    return clock.minutes_elapsed + (seq - clock.last_seq) * step;
  }
  if (clock && clock.minutes_elapsed > 0 && typeof clock.last_seq !== "number") {
    return clock.minutes_elapsed + Math.max(0, seq - 1) * step;
  }
  return SOFT_CLOCK_START_MINUTES + Math.max(0, seq - 1) * step;
}

/**
 * Number of scene transitions (tracker location changes) at or before `seq`.
 * Only the newest snapshot per message position counts; snapshots without a
 * location are ignored. Scene mode is gated on the tracker being enabled and
 * on the `soft_clock_scene_based` config knob.
 */
function sceneTransitionsUpTo(
  repos: Repositories,
  chatId: string,
  seq: number,
  config: ChronicleConfig,
): number {
  if (!config.soft_clock_scene_based || config.soft_clock_minutes_per_turn <= 0) {
    return 0;
  }
  if (!isTrackerEnabledForChat(repos, chatId)) {
    return 0;
  }
  const latestLocationBySeq = new Map<number, string>();
  for (const entry of repos.trackers.listWithMessageSeq(chatId)) {
    if (entry.seq > seq) {
      break;
    }
    const rawLocation = entry.snapshot.data.location;
    if (typeof rawLocation !== "string") {
      continue;
    }
    const location = rawLocation.trim();
    if (location !== "") {
      latestLocationBySeq.set(entry.seq, location);
    }
  }
  const orderedSeqs = [...latestLocationBySeq.keys()].sort((a, b) => a - b);
  let transitions = 0;
  let previous: string | null = null;
  for (const entrySeq of orderedSeqs) {
    const location = latestLocationBySeq.get(entrySeq);
    if (location === undefined) {
      continue;
    }
    if (previous !== null && location !== previous) {
      transitions += 1;
    }
    previous = location;
  }
  return transitions;
}

/** Soft-clock minutes at `seq`, adding scene-transition steps when enabled. */
function softClockMinutesWithScenes(
  repos: Repositories,
  chatId: string,
  seq: number,
  config: ChronicleConfig,
  state: { soft_clock?: SoftClock | null } | null,
): { minutes: number; sceneTransitions: number } {
  const base = softClockMinutesAt(seq, config, state);
  if (!config.soft_clock_scene_based) {
    return { minutes: base, sceneTransitions: 0 };
  }
  const total = sceneTransitionsUpTo(repos, chatId, seq, config);
  const clock = state?.soft_clock ?? null;
  const stored =
    clock && typeof clock.last_seq === "number" && seq >= clock.last_seq
      ? (clock.scene_transitions ?? 0)
      : 0;
  const delta = Math.max(0, total - stored);
  return {
    minutes: base + delta * config.soft_clock_minutes_per_turn,
    sceneTransitions: total,
  };
}

/** Reads a snapshot's story-time block if it carries a usable label. */
function snapshotStory(
  data: Record<string, unknown>,
): { label: string; confidence: StoryTimeConfidence; gap: string | null } | null {
  const rawLabel = data.story_time;
  if (typeof rawLabel !== "string" || rawLabel.trim() === "") {
    return null;
  }
  const label = rawLabel.trim();
  if (label.toLowerCase() === "unknown") {
    return null;
  }
  // Only canonical `Day N, phase` labels are usable story time; legacy or
  // prose-like tracker labels are ignored so the soft clock takes over
  // instead of poisoning ordering/age math with unparseable text.
  if (parseStoryDay(label) === null) {
    return null;
  }
  const rawConfidence = data.time_confidence;
  const confidence: StoryTimeConfidence =
    rawConfidence === "exact" || rawConfidence === "approximate" || rawConfidence === "unknown"
      ? rawConfidence
      : "approximate";
  const gap =
    typeof data.time_since_last === "string" && data.time_since_last.trim() !== ""
      ? data.time_since_last.trim()
      : null;
  return { label, confidence, gap };
}

/**
 * Resolves story time at a message position. When the tracker is enabled and
 * has a snapshot at/before `seq` carrying a story_time, that exact label is
 * used; otherwise the deterministic soft clock marks the time approximate.
 */
export function resolveStoryTime(
  repos: Repositories,
  chatId: string,
  seq: number,
  config: ChronicleConfig,
): StoryTimeInfo {
  const state = repos.chronicle.getState(chatId);
  if (isTrackerEnabledForChat(repos, chatId)) {
    // Snapshots attached to the active swipe of each position, ordered.
    const snapshots = repos.trackers.listWithMessageSeq(chatId);
    let chosen: { seq: number; data: Record<string, unknown> } | null = null;
    for (const entry of snapshots) {
      if (entry.seq > seq) {
        continue;
      }
      const parsed = snapshotStory(entry.snapshot.data);
      if (!parsed) {
        continue;
      }
      if (chosen === null || entry.seq >= chosen.seq) {
        chosen = {
          seq: entry.seq,
          data: {
            ...entry.snapshot.data,
            story_time: parsed.label,
            time_confidence: parsed.confidence,
            time_since_last: parsed.gap ?? undefined,
          },
        };
      }
    }
    if (chosen) {
      const parsed = snapshotStory(chosen.data);
      if (parsed) {
        const confidence = parsed.confidence;
        return {
          label: parsed.label,
          confidence,
          approximate: confidence !== "exact",
          minutes: parseStoryMinutes(parsed.label),
          gap: parsed.gap,
        };
      }
    }
  }
  const minutes = softClockMinutesWithScenes(repos, chatId, seq, config, state).minutes;
  const label = formatSoftClockLabel(minutes);
  const clock = state?.soft_clock ? softClockSchema.safeParse(state.soft_clock) : null;
  const lastKnown = clock?.success ? clock.data.last_known_label : null;
  return {
    label,
    confidence: "approximate",
    approximate: true,
    minutes,
    gap: lastKnown ? null : null,
  };
}

/** Resolves the time range covered by a window `[seqFrom, seqTo]`. */
export function resolveWindowTime(
  repos: Repositories,
  chatId: string,
  seqFrom: number,
  seqTo: number,
  config: ChronicleConfig,
): WindowTimeRange {
  const from = resolveStoryTime(repos, chatId, seqFrom, config);
  const to = resolveStoryTime(repos, chatId, seqTo, config);
  const gap =
    to.gap ?? (from.label !== to.label ? storyGapLabel(from.label, to.label) : null) ?? null;
  return {
    time_from: from.label,
    time_to: to.label,
    time_label: to.label,
    time_gap: gap,
    from,
    to,
  };
}

/** Builds the soft clock state to persist after processing through `seq`. */
export function nextSoftClock(
  seq: number,
  config: ChronicleConfig,
  state: { soft_clock?: SoftClock | null } | null,
  knownLabel: string | null,
  confidence: StoryTimeConfidence,
  scene?: { repos: Repositories; chatId: string },
): SoftClock {
  const resolved = scene
    ? softClockMinutesWithScenes(scene.repos, scene.chatId, seq, config, state)
    : { minutes: softClockMinutesAt(seq, config, state), sceneTransitions: 0 };
  return {
    minutes_elapsed: resolved.minutes,
    last_known_label: knownLabel,
    confidence,
    last_seq: seq,
    scene_transitions: resolved.sceneTransitions,
  };
}

/** Renders the `CURRENT STORY TIME` header line for the dynamic tail. */
export function renderCurrentStoryTimeLine(time: StoryTimeInfo): string {
  return time.approximate
    ? `CURRENT STORY TIME: ${time.label} (approximate)`
    : `CURRENT STORY TIME: ${time.label}`;
}
