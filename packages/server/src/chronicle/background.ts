/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ChronicleConfig } from "@suvoj/core";
import type { Gateway, Repos } from "../routes-deps";
import { hasStaleChronicleVectors, reembedChronicleVectors } from "./embedding";
import { hasChronicleWork, processChroniclePending } from "./extraction";

/**
 * Detached Chronicle background runner.
 *
 * Automatic post-response extraction must never keep the chat's generation
 * stream open: the reply is already persisted and the client is waiting only
 * for the `done` event. This runner decouples that work from the request
 * lifecycle:
 * - one active pass per chat, coalescing triggers that arrive mid-pass into
 *   at most one follow-up pass;
 * - its own AbortController instead of the request signal (which aborts when
 *   the SSE response closes);
 * - cancellation on chat deletion / Chronicle clear-all, paired with the
 *   extraction commit guard that refuses to write a stale or aborted window.
 */

interface ChatBackgroundState {
  controller: AbortController;
  rerun: boolean;
  config: ChronicleConfig;
  promise: Promise<void>;
}

const active = new Map<string, ChatBackgroundState>();
const tasks = new Set<Promise<void>>();

async function runLoop(
  repos: Repos,
  gateway: Gateway,
  chatId: string,
  state: ChatBackgroundState,
): Promise<void> {
  for (;;) {
    const config = state.config;
    state.rerun = false;
    if (state.controller.signal.aborted) {
      return;
    }
    try {
      const pending = hasChronicleWork(repos, chatId, config, { fullOnly: true });
      const stale = !pending && hasStaleChronicleVectors(repos, chatId, config);
      if (pending) {
        await processChroniclePending(repos, gateway, chatId, config, {
          fullOnly: true,
          signal: state.controller.signal,
        });
      } else if (stale) {
        await reembedChronicleVectors(repos, gateway, chatId, config, {
          signal: state.controller.signal,
        });
      }
    } catch (err) {
      if (
        !state.controller.signal.aborted &&
        !(err instanceof Error && err.name === "AbortError")
      ) {
        console.error(`[chronicle] background pass failed for chat ${chatId}:`, err);
      }
      // Stop on a failed pass; the next user turn triggers a fresh attempt.
      return;
    }
    if (!state.rerun || state.controller.signal.aborted) {
      return;
    }
  }
}

/** Starts (or coalesces into) a detached background pass for one chat. */
export function triggerChronicleBackground(
  repos: Repos,
  gateway: Gateway,
  chatId: string,
  config: ChronicleConfig,
): void {
  const existing = active.get(chatId);
  if (existing) {
    existing.rerun = true;
    existing.config = config;
    return;
  }
  const state: ChatBackgroundState = {
    controller: new AbortController(),
    rerun: false,
    config,
    promise: Promise.resolve(),
  };
  active.set(chatId, state);
  state.promise = runLoop(repos, gateway, chatId, state).finally(() => {
    tasks.delete(state.promise);
    if (active.get(chatId) === state) {
      active.delete(chatId);
    }
  });
  tasks.add(state.promise);
}

/**
 * Cancels an in-flight background pass for a chat (if any). The pass's fetch
 * is aborted and the extraction commit guard drops any stale result; a fresh
 * trigger can start a new pass immediately.
 */
export function cancelChronicleBackground(chatId: string): void {
  const state = active.get(chatId);
  if (!state) {
    return;
  }
  state.rerun = false;
  state.controller.abort();
  active.delete(chatId);
}

/** Waits for every detached background pass to settle (tests / shutdown). */
export async function waitForChronicleBackground(): Promise<void> {
  while (tasks.size > 0) {
    await Promise.allSettled([...tasks]);
  }
}
