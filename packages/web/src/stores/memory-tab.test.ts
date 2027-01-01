/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { expect, it } from "bun:test";
import { createStore } from "jotai";
import { memoryStrategyAtom, memoryTabAtom } from "./chat";

it("switches the one memory drawer tab with the saved strategy", () => {
  const store = createStore();
  for (const strategy of ["trim", "chronicle", "summaries", "chronicle", "trim"]) {
    store.set(memoryStrategyAtom, strategy);
    const id = strategy === "chronicle" ? "chronicle" : "summaries";
    expect(store.get(memoryTabAtom)).toMatchObject({ id, kind: id });
  }
});
