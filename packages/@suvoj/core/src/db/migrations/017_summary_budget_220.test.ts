/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { summariesConfigSchema } from "../../engine/memory/summaries";
import { openDatabase } from "../database";
import { runMigrations } from "../migrate";
import { stmt } from "../sql";
import {
  migration017SummaryBudget220,
  PREVIOUS_BUDGETED_SUMMARY_USER_PROMPT_200,
} from "./017_summary_budget_220";
import { migrations } from "./index";

const preSeventeen = migrations.filter((migration) => migration.id < 17);
const newDefaults = summariesConfigSchema.parse({});

function setSetting(db: Database, key: string, value: string): void {
  stmt(db, "INSERT INTO settings (key, value) VALUES (?, ?)").run(key, value);
}

function settingValue(db: Database, key: string): string | null {
  return (
    stmt<{ value: string }>(db, "SELECT value FROM settings WHERE key = ?").get(key)?.value ?? null
  );
}

function legacyConfig(): Record<string, unknown> {
  return {
    summaries: {
      system_prompt: "KEEP SYSTEM",
      user_prompt: PREVIOUS_BUDGETED_SUMMARY_USER_PROMPT_200,
      chunk_size: 10,
    },
  };
}

describe("migration 017 (summary budget 220)", () => {
  it("records migration 17 in schema_migrations", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, migrations);
    const row = stmt<{ id: number; name: string }>(
      db,
      "SELECT id, name FROM schema_migrations WHERE id = 17",
    ).get();
    expect(row).toEqual({ id: 17, name: "summary_budget_220" });
    db.close();
  });

  it("upgrades the 200-word user prompt and preserves other fields", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preSeventeen);
    setSetting(db, "memory_config", JSON.stringify(legacyConfig()));

    const applied = runMigrations(db, migrations);
    expect(applied).toEqual([
      "summary_budget_220",
      "summary_budget_260",
      "summary_budget_280",
      "summary_budget_310",
      "chronicle",
      "chronicle_threads",
      "library_indexes",
    ]);

    const config = JSON.parse(settingValue(db, "memory_config") as string) as {
      summaries: Record<string, unknown>;
    };
    expect(config.summaries.user_prompt).toBe(newDefaults.user_prompt);
    expect(config.summaries.system_prompt).toBe("KEEP SYSTEM");
    expect(config.summaries.chunk_size).toBe(10);
    db.close();
  });

  it("leaves hand-edited prompts untouched and handles missing/corrupt rows", () => {
    const custom = openDatabase(":memory:");
    runMigrations(custom, preSeventeen);
    const config = legacyConfig();
    (config.summaries as Record<string, unknown>).user_prompt = "CUSTOM USER";
    const raw = JSON.stringify(config);
    setSetting(custom, "memory_config", raw);
    runMigrations(custom, migrations);
    expect(settingValue(custom, "memory_config")).toBe(raw);
    custom.close();

    const corrupt = openDatabase(":memory:");
    runMigrations(corrupt, preSeventeen);
    setSetting(corrupt, "memory_config", "not json {");
    expect(() => runMigrations(corrupt, migrations)).not.toThrow();
    expect(settingValue(corrupt, "memory_config")).toBe("not json {");
    corrupt.close();

    const empty = openDatabase(":memory:");
    runMigrations(empty, preSeventeen);
    expect(() => runMigrations(empty, migrations)).not.toThrow();
    expect(settingValue(empty, "memory_config")).toBeNull();
    empty.close();
  });

  it("is idempotent: re-running 017 does not reapply", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preSeventeen);
    setSetting(db, "memory_config", JSON.stringify(legacyConfig()));

    expect(runMigrations(db, [migration017SummaryBudget220])).toEqual(["summary_budget_220"]);
    expect(runMigrations(db, [migration017SummaryBudget220])).toEqual([]);
    db.close();
  });
});
