/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { beforeEach, expect, it } from "bun:test";
import {
  clearNotices,
  dismissNotice,
  NOTICE_DURATION,
  noticesAtom,
  notify,
  notifyError,
} from "./notifications";
import { appStore } from "./store";

beforeEach(() => {
  clearNotices();
});

it("prepends notifications with the per-kind default duration", () => {
  notifyError("Network unreachable");
  notify("warning", "Tracker skipped");
  const notices = appStore.get(noticesAtom);
  expect(notices.map((notice) => notice.kind)).toEqual(["warning", "error"]);
  expect(notices[0]?.duration).toBe(NOTICE_DURATION.warning);
  expect(notices[1]?.duration).toBe(NOTICE_DURATION.error);
});

it("replaces an identical kind+message instead of stacking a copy", () => {
  const first = notifyError("Request failed");
  const second = notifyError("Request failed");
  const notices = appStore.get(noticesAtom);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.id).toBe(second);
  expect(notices[0]?.id).not.toBe(first);
});

it("keeps the newest four notifications", () => {
  for (let index = 0; index < 6; index += 1) {
    notifyError(`Failure ${index}`);
  }
  const notices = appStore.get(noticesAtom);
  expect(notices.map((notice) => notice.message)).toEqual([
    "Failure 5",
    "Failure 4",
    "Failure 3",
    "Failure 2",
  ]);
});

it("dismisses one notification by id", () => {
  const keep = notifyError("Keep me");
  const drop = notifyError("Drop me");
  dismissNotice(drop);
  expect(appStore.get(noticesAtom).map((notice) => notice.id)).toEqual([keep]);
});
