/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from "bun:test";
import { openDatabase } from "../database";
import { runMigrations } from "../migrate";
import { stmt } from "../sql";
import { migration021Chronicle } from "./021_chronicle";
import { migrations } from "./index";

const preTwentyOne = migrations.filter((migration) => migration.id < 21);

describe("migration 021 (chronicle)", () => {
  it("records migration 21 and creates all Chronicle tables + FTS", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, migrations);
    const row = stmt<{ id: number; name: string }>(
      db,
      "SELECT id, name FROM schema_migrations WHERE id = 21",
    ).get();
    expect(row).toEqual({ id: 21, name: "chronicle" });
    const tables = stmt<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'chronicle_%' ORDER BY name",
    )
      .all()
      .map((r) => r.name);
    expect(tables).toContain("chronicle_state");
    expect(tables).toContain("chronicle_recaps");
    expect(tables).toContain("chronicle_events");
    expect(tables).toContain("chronicle_dossiers");
    expect(tables).toContain("chronicle_failures");
    expect(tables).toContain("chronicle_events_fts");
    expect(tables).toContain("chronicle_dossiers_fts");
    db.close();
  });

  it("upgrades an existing database without touching existing tables", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preTwentyOne);
    expect(stmt(db, "SELECT COUNT(*) AS n FROM characters").get()).toEqual({ n: 0 });
    expect(runMigrations(db, migrations)).toEqual([
      "chronicle",
      "chronicle_threads",
      "library_indexes",
    ]);
    expect(runMigrations(db, [migration021Chronicle])).toEqual([]);
    db.close();
  });
});
