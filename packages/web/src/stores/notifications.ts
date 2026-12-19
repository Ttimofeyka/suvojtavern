/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { atom } from "jotai";
import { appStore } from "./store";

/** Severity of a transient notification — drives its icon, tone, and
 *  accessibility role. */
export type NoticeKind = "error" | "warning" | "info" | "success";

/** One transient notification in the global toaster. */
export interface Notice {
  id: string;
  kind: NoticeKind;
  message: string;
  /** Auto-dismiss delay in ms. The toast pauses this timer while hovered or
   *  focused so a long message stays readable. */
  duration: number;
}

/** Per-kind auto-dismiss delays. Errors linger longest because they usually
 *  explain a failed action; confirmations clear out quickly. */
export const NOTICE_DURATION: Record<NoticeKind, number> = {
  error: 8000,
  warning: 6000,
  info: 4000,
  success: 4000,
};

/** At most this many toasts stay on screen; newer ones push the oldest out. */
const MAX_VISIBLE = 4;

export const noticesAtom = atom<Notice[]>([]);

let nextNoticeId = 0;

/** Pushes a transient notification above the interface. A duplicate
 *  kind+message replaces the existing toast (and resets its timer) instead of
 *  stacking a second copy. */
export function notify(
  kind: NoticeKind,
  message: string,
  duration: number = NOTICE_DURATION[kind],
): string {
  const text = message.trim() === "" ? "Request failed" : message.trim();
  const id = `notice-${++nextNoticeId}`;
  appStore.set(noticesAtom, (current) =>
    [
      { id, kind, message: text, duration },
      ...current.filter((notice) => !(notice.kind === kind && notice.message === text)),
    ].slice(0, MAX_VISIBLE),
  );
  return id;
}

export function notifyError(message: string, duration?: number): string {
  return notify("error", message, duration);
}

export function notifyWarning(message: string, duration?: number): string {
  return notify("warning", message, duration);
}

export function notifyInfo(message: string, duration?: number): string {
  return notify("info", message, duration);
}

export function notifySuccess(message: string, duration?: number): string {
  return notify("success", message, duration);
}

export function dismissNotice(id: string): void {
  appStore.set(noticesAtom, (current) => current.filter((notice) => notice.id !== id));
}

export function clearNotices(): void {
  appStore.set(noticesAtom, []);
}
