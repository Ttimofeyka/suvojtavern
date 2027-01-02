/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ChronicleConfig, ChronicleState, Profile } from "@suvoj/core";
import type { Endpoint } from "../gateway";
import { resolveEndpoint } from "../gateway";
import { resolveSummarizerProfile } from "../profiles";
import type { Gateway, Repos } from "../routes-deps";
import { reembedChronicleVectors } from "./embedding";
import {
  estimateChronicleRebuild,
  extractChronicleWindow,
  uncoveredChronicleWindows,
} from "./extraction";
import { withChronicleChatLock } from "./lock";

export interface ChronicleRebuildStatus {
  status: ChronicleState["rebuild_status"];
  progress: Record<string, unknown> | null;
}

interface RebuildJob {
  paused: boolean;
  cancelled: boolean;
  waiters: Array<() => void>;
  controller: AbortController;
}

/** Per-chat active rebuild managers, so chat deletion can cancel work. */
const activeManagers = new Map<string, ChronicleRebuildManager>();

/** Cancels an in-flight rebuild for a chat, if any (called before chat delete). */
export function cancelChronicleRebuild(chatId: string): void {
  const manager = activeManagers.get(chatId);
  if (manager) {
    manager.cancel(chatId);
  }
}

/**
 * Per-app manual Chronicle rebuild jobs. Each chat has at most one job; its
 * status/progress is persisted in `chronicle_state` so a polled GET sees the
 * same truth, and the job can be paused, resumed, or cancelled between
 * windows. Only manual rebuilds use this manager; post-response extraction
 * runs directly in the generation tail.
 */
export class ChronicleRebuildManager {
  private readonly jobs = new Map<string, RebuildJob>();

  constructor(
    private readonly repos: Repos,
    private readonly gateway: Gateway,
  ) {}

  private chatExists(chatId: string): boolean {
    return this.repos.chats.get(chatId) !== null;
  }

  private clearJob(chatId: string): void {
    this.jobs.delete(chatId);
    if (activeManagers.get(chatId) === this) {
      activeManagers.delete(chatId);
    }
  }

  status(chatId: string): ChronicleRebuildStatus {
    const state = this.repos.chronicle.getState(chatId);
    // A process restart loses the in-memory job but leaves its persisted
    // status behind. Reconcile orphaned running/paused rows to idle so the UI
    // does not poll forever and pause/resume cannot silently do nothing.
    if (
      state &&
      !this.jobs.has(chatId) &&
      (state.rebuild_status === "running" || state.rebuild_status === "paused")
    ) {
      const updated = this.repos.chronicle.updateState(chatId, {
        rebuild_status: "idle",
        rebuild_progress: {
          ...(state.rebuild_progress ?? {}),
          phase: "interrupted",
          interrupted: true,
          finished_at: new Date().toISOString(),
        },
      });
      return {
        status: updated.rebuild_status,
        progress: updated.rebuild_progress,
      };
    }
    // Older builds persisted only a generic label. Recover the explanation
    // on read without rewriting the job or exposing its raw response.
    const progress = state?.rebuild_progress;
    if (state?.rebuild_status === "failed" && progress?.last_error === "Extraction failed") {
      const failure = this.repos.chronicle
        .listFailures(chatId)
        .findLast(
          (row) => row.seq_from === progress.current_from && row.seq_to === progress.current_to,
        );
      if (failure) {
        const reason =
          failure.raw_output === "" && failure.error.includes("Unexpected EOF")
            ? "The extraction model returned an empty answer. Check the Chronicle connection profile and provider logs."
            : failure.error.replace(
                "Failed to parse tracker response:",
                "Failed to parse JSON object:",
              );
        return { status: "failed", progress: { ...progress, last_error: reason } };
      }
    }
    return {
      status: state?.rebuild_status ?? "idle",
      progress: state?.rebuild_progress ?? null,
    };
  }

  start(chatId: string, config: ChronicleConfig): ChronicleRebuildStatus {
    const existing = this.jobs.get(chatId);
    if (existing && !existing.cancelled) {
      return this.status(chatId);
    }
    const job: RebuildJob = {
      paused: false,
      cancelled: false,
      waiters: [],
      controller: new AbortController(),
    };
    this.jobs.set(chatId, job);
    activeManagers.set(chatId, this);
    const estimate = estimateChronicleRebuild(this.repos, chatId, config);
    const progress: Record<string, unknown> = {
      phase: "running",
      started_at: new Date().toISOString(),
      total_windows: estimate.windows,
      completed_windows: 0,
      total_messages: estimate.messages,
      current_from: null,
      current_to: null,
      errors: 0,
    };
    this.repos.chronicle.updateState(chatId, {
      rebuild_status: "running",
      rebuild_progress: progress,
    });
    void this.run(chatId, config, job, progress);
    return this.status(chatId);
  }

  pause(chatId: string): ChronicleRebuildStatus {
    const job = this.jobs.get(chatId);
    if (!job || job.cancelled) {
      return this.status(chatId);
    }
    job.paused = true;
    const state = this.repos.chronicle.getState(chatId);
    this.repos.chronicle.updateState(chatId, {
      rebuild_status: "paused",
      rebuild_progress: {
        ...(state?.rebuild_progress ?? {}),
        phase: "paused",
        paused_at: new Date().toISOString(),
      },
    });
    return this.status(chatId);
  }

  resume(chatId: string): ChronicleRebuildStatus {
    const job = this.jobs.get(chatId);
    if (!job || job.cancelled) {
      return this.status(chatId);
    }
    job.paused = false;
    const state = this.repos.chronicle.getState(chatId);
    this.repos.chronicle.updateState(chatId, {
      rebuild_status: "running",
      rebuild_progress: {
        ...(state?.rebuild_progress ?? {}),
        phase: "running",
        resumed_at: new Date().toISOString(),
      },
    });
    const waiters = job.waiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
    return this.status(chatId);
  }

  cancel(chatId: string): ChronicleRebuildStatus {
    const job = this.jobs.get(chatId);
    if (job) {
      job.cancelled = true;
      job.paused = false;
      job.controller.abort();
      const waiters = job.waiters.splice(0);
      for (const resolve of waiters) {
        resolve();
      }
      this.clearJob(chatId);
    }
    if (this.chatExists(chatId)) {
      this.repos.chronicle.updateState(chatId, {
        rebuild_status: "idle",
        rebuild_progress: null,
      });
    }
    return this.status(chatId);
  }

  /** True when a background rebuild job for this chat is active. */
  isRunning(chatId: string): boolean {
    return this.jobs.has(chatId);
  }

  private async waitWhilePaused(job: RebuildJob): Promise<void> {
    while (job.paused && !job.cancelled) {
      await new Promise<void>((resolve) => {
        job.waiters.push(resolve);
      });
    }
  }

  private async run(
    chatId: string,
    config: ChronicleConfig,
    job: RebuildJob,
    progress: Record<string, unknown>,
  ): Promise<void> {
    try {
      let completed = 0;
      let profileResolved = false;
      let profile: Profile | null = null;
      let endpoint: Endpoint | undefined;
      for (;;) {
        if (job.cancelled) {
          return;
        }
        if (!this.chatExists(chatId)) {
          this.clearJob(chatId);
          return;
        }
        if (job.paused) {
          await this.waitWhilePaused(job);
          if (job.cancelled) {
            return;
          }
          if (!this.chatExists(chatId)) {
            this.clearJob(chatId);
            return;
          }
        }
        const windows = uncoveredChronicleWindows(this.repos, chatId, config, {
          fullOnly: false,
          ignoreWarmup: true,
        });
        const window = windows[0];
        if (!window) {
          break;
        }
        if (!profileResolved) {
          profileResolved = true;
          profile = resolveSummarizerProfile(this.repos, config.profile_id);
          if (profile) {
            try {
              endpoint = await resolveEndpoint(this.repos, profile);
            } catch {
              endpoint = undefined;
            }
          }
        }
        if (!this.chatExists(chatId)) {
          this.clearJob(chatId);
          return;
        }
        this.repos.chronicle.updateState(chatId, {
          rebuild_status: "running",
          rebuild_progress: {
            ...progress,
            completed_windows: completed,
            current_from: window.seq_from,
            current_to: window.seq_to,
          },
        });
        const result = await withChronicleChatLock(chatId, () =>
          extractChronicleWindow(this.repos, this.gateway, chatId, window, config, {
            profile,
            endpoint,
            signal: job.controller.signal,
          }),
        );
        if (job.cancelled) {
          return;
        }
        if (!result) {
          if (!this.chatExists(chatId)) {
            this.clearJob(chatId);
            return;
          }
          // A window edited/deleted/swiped in flight returns null without
          // recording a failure. Recompute windows and keep going instead of
          // failing the whole rebuild.
          const failed = this.repos.chronicle
            .listFailures(chatId)
            .findLast((row) => row.seq_from === window.seq_from && row.seq_to === window.seq_to);
          if (!failed) {
            continue;
          }
          this.repos.chronicle.updateState(chatId, {
            rebuild_status: "failed",
            rebuild_progress: {
              ...progress,
              completed_windows: completed,
              errors: 1,
              current_from: window.seq_from,
              current_to: window.seq_to,
              last_error: failed.error,
              finished_at: new Date().toISOString(),
            },
          });
          this.clearJob(chatId);
          return;
        }
        completed += 1;
        progress.completed_windows = completed;
      }
      try {
        await reembedChronicleVectors(this.repos, this.gateway, chatId, config, {
          signal: job.controller.signal,
          limit: 200,
        });
      } catch {
        // Best-effort vector refresh after rebuild.
      }
      if (job.cancelled) {
        return;
      }
      if (!this.chatExists(chatId)) {
        this.clearJob(chatId);
        return;
      }
      this.repos.chronicle.updateState(chatId, {
        rebuild_status: "idle",
        rebuild_progress: {
          ...progress,
          phase: "done",
          completed_windows: completed,
          current_from: null,
          current_to: null,
          done: true,
          finished_at: new Date().toISOString(),
        },
      });
      this.clearJob(chatId);
    } catch (err) {
      if (job.cancelled) {
        return;
      }
      if (!this.chatExists(chatId)) {
        this.clearJob(chatId);
        return;
      }
      this.repos.chronicle.updateState(chatId, {
        rebuild_status: "failed",
        rebuild_progress: {
          ...progress,
          last_error: err instanceof Error ? err.message : String(err),
          finished_at: new Date().toISOString(),
        },
      });
      this.clearJob(chatId);
    }
  }
}
