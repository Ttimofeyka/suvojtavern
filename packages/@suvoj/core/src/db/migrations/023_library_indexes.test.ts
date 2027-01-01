/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { expect, it } from "bun:test";
import { CharactersRepository } from "../../repositories/characters";
import { openDatabase } from "../database";
import { runMigrations } from "../migrate";
import { migrations } from "./index";

it("backfills exact tag memberships without rewriting legacy cards", () => {
  const db = openDatabase(":memory:");
  runMigrations(
    db,
    migrations.filter((m) => m.id < 23),
  );
  const characters = new CharactersRepository(db);
  const tags = ["mage", "Mage", "mage", ""];
  const card = characters.create({ name: "Alice", tags });
  db.exec("INSERT INTO characters(id,name,tags,created_at,updated_at) VALUES('x','X','[','','')");
  expect(runMigrations(db, migrations)).toEqual(["library_indexes"]);
  expect(characters.get(card.id)?.tags).toEqual(tags);
  expect(characters.listTags()).toEqual(["", "Mage", "mage"]);
  expect(characters.count({ tags: ["mage", "Mage"] })).toBe(1);
  expect(characters.count({ tags: ["MAGE"] })).toBe(0);
  characters.delete(card.id);
  expect(characters.listTags()).toEqual([]);
  db.close();
});
