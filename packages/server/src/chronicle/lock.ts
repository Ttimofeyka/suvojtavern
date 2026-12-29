/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/**
 * Per-chat serialization for Chronicle extraction work.
 *
 * Post-response extraction, manual rebuilds, and window regeneration all run
 * asynchronously over the same uncovered message ranges. Serializing them per
 * chat prevents duplicate LLM calls and overlapping recap commits; the
 * repository also guards against overlapping commits as a last line of
 * defense.
 */

const chains = new Map<string, Promise<void>>();

export async function withChronicleChatLock<T>(chatId: string, task: () => Promise<T>): Promise<T> {
  const previous = chains.get(chatId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  chains.set(chatId, tail);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (chains.get(chatId) === tail) {
      chains.delete(chatId);
    }
  }
}
