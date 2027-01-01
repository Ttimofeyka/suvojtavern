/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { type ChatHookBus, chatHooks } from "./hooks";
import type { Repositories } from "./index";

/**
 * Message lifecycle → Chronicle invalidation cascade.
 *
 * A recap/event stands for a `[seq_from, seq_to]` window. When a message
 * position disappears (all swipes gone) or its content changes (edit,
 * continue, swipe activation), every Chronicle window intersecting that
 * position is dropped with its events and FTS rows. Dossier versions sourced
 * only there are invalidated and their predecessors restored, leaving the
 * position uncovered so the next background extraction re-processes it.
 */

export interface ChronicleCascadeOptions {
  repos: Repositories;
  hooks?: ChatHookBus;
}

/** Synchronously invalidates Chronicle coverage for `seqs`. */
export function invalidateChronicleCoverage(
  opts: { repos: Repositories },
  chatId: string,
  seqs: readonly number[],
): void {
  if (seqs.length === 0) {
    return;
  }
  opts.repos.chronicle.invalidateRanges(chatId, seqs);
}

/** Runs one deletion cascade pass for vanished positions. */
export function applyChronicleCascade(
  opts: { repos: Repositories },
  chatId: string,
  vanishedSeqs: readonly number[],
): void {
  if (vanishedSeqs.length === 0) {
    return;
  }
  opts.repos.chronicle.invalidateRanges(chatId, vanishedSeqs);
}

/**
 * Wires Chronicle invalidation onto the message hooks:
 * - `afterDelete` collects fully-vanished positions per chat into a
 *   microtask batch (one invalidation pass per bulk delete);
 * - `afterEdit` invalidates the edited position immediately when content
 *   actually changed (metadata-only edits keep memory valid).
 * Returns an unregister function.
 */
export function wireChronicleCascade(opts: ChronicleCascadeOptions): () => void {
  const hooks = opts.hooks ?? chatHooks;
  const repos = opts.repos;
  let pending: Map<string, Set<number>> | null = null;
  const flush = (): void => {
    const batches = pending;
    pending = null;
    if (!batches) {
      return;
    }
    for (const [chatId, seqs] of batches) {
      try {
        repos.chronicle.invalidateRanges(chatId, [...seqs]);
      } catch (err) {
        console.error("[chronicle-cascade] cascade pass failed:", err);
      }
    }
  };
  return hooks.register({
    afterDelete: ({ chatId, message }) => {
      if (!message) {
        return;
      }
      if (repos.messages.positionExists(chatId, message.seq)) {
        return;
      }
      if (!pending) {
        pending = new Map();
        queueMicrotask(flush);
      }
      let seqs = pending.get(chatId);
      if (!seqs) {
        seqs = new Set();
        pending.set(chatId, seqs);
      }
      seqs.add(message.seq);
    },
    afterEdit: ({ chatId, message, previous }) => {
      if (!message) {
        return;
      }
      if (previous && previous.content === message.content) {
        return;
      }
      try {
        repos.chronicle.invalidateRanges(chatId, [message.seq]);
      } catch (err) {
        console.error("[chronicle-cascade] edit invalidation failed:", err);
      }
    },
  });
}
