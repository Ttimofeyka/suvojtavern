/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { expect, it } from "bun:test";
import { createRepositories } from "../../repositories";
import { DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT } from "../../schema/chronicle";
import { openDatabase } from "../database";
import { runMigrations } from "../migrate";
import { stmt } from "../sql";
import { migrations } from "./index";

it("upgrades existing recaps, refreshes FTS and preserves custom Chronicle prompts", () => {
  const db = openDatabase(":memory:");
  runMigrations(
    db,
    migrations.filter((m) => m.id < 22),
  );
  const repos = createRepositories(db);
  const character = repos.characters.create({ name: "Hero" });
  const chat = repos.chats.create({ character_id: character.id });
  const previousUserPrompt = DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT.replace(
    "<known_threads>{{threads}}</known_threads>\n",
    "",
  );
  repos.settings.set("memory_config", {
    chronicle: {
      extraction_system_prompt: "custom",
      extraction_user_prompt: previousUserPrompt,
    },
  });
  stmt(
    db,
    `INSERT INTO chronicle_recaps (id, chat_id, seq_from, seq_to, recap, tokens, created_at, updated_at)
    VALUES ('old', ?, 1, 2, 'Story', 2, '', '')`,
  ).run(chat.id);
  repos.chronicle.createEvent(chat.id, {
    seq_from: 1,
    seq_to: 1,
    summary: "Talked",
    quotes: ['Hero: "Pineapple"'],
    content_hash: "talk",
  });
  expect(runMigrations(db, migrations)).toEqual(["chronicle_threads", "library_indexes"]);
  expect(repos.chronicle.listRecaps(chat.id)[0]?.thread_updates).toEqual([]);
  expect(repos.chronicle.searchEventsFts(chat.id, "Pineapple")).toHaveLength(1);
  expect(repos.settings.get("memory_config")).toEqual({
    chronicle: {
      extraction_system_prompt: "custom",
      extraction_user_prompt: DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT,
    },
  });
  const dossier = repos.chronicle.createDossier(chat.id, {
    name: "Hero",
    kind: "npc",
    facts: [{ fact: "Navigator" }],
  });
  expect(repos.chronicle.searchDossiersFts(chat.id, "Navigator")).toHaveLength(1);
  repos.chronicle.updateDossier(dossier.id, {
    facts: dossier.facts.map((fact) => ({ ...fact, status: "expired" })),
  });
  expect(repos.chronicle.searchDossiersFts(chat.id, "Navigator")).toEqual([]);
  db.close();
});
