/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import { formatDossierLine } from "../chronicle/prompt";
import {
  type DossierPatchOperationInput,
  dossierFactSchema,
  dossierPatchSchema,
} from "../schema/chronicle";
import { createTestDb } from "../test-utils";
import { invalidateChronicleCoverage } from "./chronicle-cascade";
import { createRepositories } from "./index";

function fixture() {
  const repos = createRepositories(createTestDb());
  const chat = repos.chats.create({ character_id: repos.characters.create({ name: "Mira" }).id });
  const repo = repos.chronicle;
  function commit(seq: number, operation: DossierPatchOperationInput, replace = false) {
    return repo.commitWindow(chat.id, {
      seq_from: seq,
      seq_to: seq,
      replace,
      recap: { recap: `Window ${seq}` },
      events: [{ seq_from: seq, seq_to: seq, summary: `Event ${seq}`, content_hash: `h${seq}` }],
      dossierPatches: [
        dossierPatchSchema.parse({ kind: "npc", name: "Mira", operations: [operation] }),
      ],
    });
  }
  commit(1, { op: "add", fact: "Mira is a guard.", source_seqs: [1] });
  return {
    repo,
    chat,
    commit,
    history: () => repo.listDossiers(chat.id, true)[0]?.facts ?? [],
    live: () =>
      repo.listDossiers(chat.id).flatMap((dossier) => dossier.facts.map((fact) => fact.fact)),
    swipe: (seq: number) => invalidateChronicleCoverage({ repos }, chat.id, [seq]),
  };
}

describe("Chronicle fact lifecycle", () => {
  it("separates original and transition evidence and restores the previous version on swipe", () => {
    const { repo, chat, commit, history, live, swipe } = fixture();
    const result = commit(2, {
      op: "update",
      match: "guard",
      fact: "Mira is captain.",
      reason: "Promotion",
      source_seqs: [2],
    });
    const dossier = result.dossiers[0];
    if (!dossier) throw new Error("Missing dossier");
    expect(history()[0]).toMatchObject({
      status: "superseded",
      source_seqs: [1],
      transitions: [
        {
          status: "superseded",
          reason: "Promotion",
          source_seqs: [2],
          source_event_ids: [result.events[0]?.id],
        },
      ],
    });
    expect(history()[1]?.source_seqs).toEqual([2]);
    expect(formatDossierLine(dossier, null)).not.toContain("guard");
    repo.setDossierEmbedding(dossier.id, new Float32Array([1]), "test", 1);
    expect(repo.searchDossiersFts(chat.id, "guard Promotion")).toEqual([]);
    expect(live()).toEqual(["Mira is captain."]);
    swipe(2);
    swipe(2);
    expect(live()).toEqual(["Mira is a guard."]);
    expect(history().map((fact) => fact.status)).toEqual(["active", "invalidated"]);
    expect(history()[0]?.transitions?.map((change) => change.status)).toEqual([
      "superseded",
      "active",
    ]);
    expect(repo.getDossier(dossier.id)?.embedding).toBeNull();
    expect(repo.searchDossiersFts(chat.id, "guard")).toHaveLength(1);
    expect(repo.searchDossiersFts(chat.id, "captain")).toHaveLength(0);
  });

  it("skips lost intermediate versions and keeps re-extracted facts separate", () => {
    const { commit, history, live, swipe } = fixture();
    commit(2, { op: "update", match: "guard", fact: "Captain" });
    commit(3, { op: "update", match: "Captain", fact: "Queen" });
    swipe(2);
    expect(live()).toEqual(["Queen"]);
    swipe(3);
    expect(live()).toEqual(["Mira is a guard."]);
    commit(2, { op: "update", match: "guard", fact: "Captain" });
    expect(history().map((fact) => fact.status)).toEqual([
      "superseded",
      "invalidated",
      "invalidated",
      "active",
    ]);
    commit(2, { op: "update", match: "guard", fact: "Archivist" }, true);
    expect(live()).toEqual(["Archivist"]);
  });

  it("reverses legacy removals and explicit corrections, but not a lost original", () => {
    const { commit, history, live, swipe } = fixture();
    expect(dossierFactSchema.parse({ fact: "old", status: "stale" }).status).toBe("expired");
    commit(2, { op: "remove", match: "guard" });
    expect(live()).toEqual([]);
    expect(history()[0]?.status).toBe("expired");
    swipe(2);
    expect(live()).toEqual(["Mira is a guard."]);
    commit(2, {
      op: "remove",
      status: "invalidated",
      match: "guard",
      reason: "Mistaken identity",
      source_seqs: [2],
    });
    expect(history()[0]?.status).toBe("invalidated");
    swipe(2);
    expect(live()).toEqual(["Mira is a guard."]);
    swipe(1);
    swipe(2);
    expect(live()).toEqual([]);
    expect(history()[0]?.transitions?.at(-1)?.source_lost).toBe(true);
  });

  it("keeps the replacement while corroborating evidence survives", () => {
    const { commit, live, swipe } = fixture();
    commit(2, { op: "update", match: "guard", fact: "Captain" });
    commit(3, { op: "add", fact: "Captain.", source_seqs: [3] });
    swipe(2);
    expect(live()).toEqual(["Captain"]);
    swipe(3);
    expect(live()).toEqual(["Mira is a guard."]);
  });
});
