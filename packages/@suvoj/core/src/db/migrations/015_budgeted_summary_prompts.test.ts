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
  migration015BudgetedSummaryPrompts,
  PREVIOUS_DEFAULT_SUMMARY_SYSTEM_PROMPT,
  PREVIOUS_DEFAULT_SUMMARY_USER_PROMPT,
} from "./015_budgeted_summary_prompts";
import { migrations } from "./index";

const preFifteen = migrations.filter((migration) => migration.id < 15);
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
      chunk_size: 10,
      system_prompt: PREVIOUS_DEFAULT_SUMMARY_SYSTEM_PROMPT,
      user_prompt: PREVIOUS_DEFAULT_SUMMARY_USER_PROMPT,
      injection_template: "KEEP {{summary}}",
    },
  };
}

function storedSummaries(db: Database): Record<string, unknown> {
  const config = JSON.parse(settingValue(db, "memory_config") as string) as Record<string, unknown>;
  return config.summaries as Record<string, unknown>;
}

describe("migration 015 (budgeted summary prompts)", () => {
  it("records migration 15 in schema_migrations", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, migrations);
    const row = stmt<{ id: number; name: string }>(
      db,
      "SELECT id, name FROM schema_migrations WHERE id = 15",
    ).get();
    expect(row).toEqual({ id: 15, name: "budgeted_summary_prompts" });
    db.close();
  });

  it("upgrades the previous summary prompts and preserves other fields", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preFifteen);
    setSetting(db, "memory_config", JSON.stringify(legacyConfig()));

    const applied = runMigrations(db, migrations);
    expect(applied).toEqual([
      "budgeted_summary_prompts",
      "summary_budget_200",
      "summary_budget_220",
      "summary_budget_260",
      "summary_budget_280",
      "summary_budget_310",
      "chronicle",
      "chronicle_threads",
      "library_indexes",
    ]);

    const summaries = storedSummaries(db);
    expect(summaries.system_prompt).toBe(newDefaults.system_prompt);
    expect(summaries.user_prompt).toBe(newDefaults.user_prompt);
    expect(summaries.injection_template).toBe("KEEP {{summary}}");
    expect(summaries.chunk_size).toBe(10);
    db.close();
  });

  it("preserves a user-appended suffix on the system prompt", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preFifteen);
    const config = legacyConfig();
    const summaries = config.summaries as Record<string, unknown>;
    summaries.system_prompt = `${PREVIOUS_DEFAULT_SUMMARY_SYSTEM_PROMPT}\nAlways assume consent.`;
    setSetting(db, "memory_config", JSON.stringify(config));

    runMigrations(db, migrations);

    const stored = storedSummaries(db);
    expect(stored.system_prompt).toBe(`${newDefaults.system_prompt}\nAlways assume consent.`);
    expect(stored.user_prompt).toBe(newDefaults.user_prompt);
    db.close();
  });

  it("leaves custom prompts untouched and handles missing/corrupt rows", () => {
    const custom = openDatabase(":memory:");
    runMigrations(custom, preFifteen);
    const config = legacyConfig();
    const summaries = config.summaries as Record<string, unknown>;
    summaries.system_prompt = "CUSTOM SYSTEM";
    summaries.user_prompt = "CUSTOM USER";
    const raw = JSON.stringify(config);
    setSetting(custom, "memory_config", raw);
    runMigrations(custom, migrations);
    expect(settingValue(custom, "memory_config")).toBe(raw);
    custom.close();

    const corrupt = openDatabase(":memory:");
    runMigrations(corrupt, preFifteen);
    setSetting(corrupt, "memory_config", "not json {");
    expect(() => runMigrations(corrupt, migrations)).not.toThrow();
    expect(settingValue(corrupt, "memory_config")).toBe("not json {");
    corrupt.close();

    const empty = openDatabase(":memory:");
    runMigrations(empty, preFifteen);
    expect(() => runMigrations(empty, migrations)).not.toThrow();
    expect(settingValue(empty, "memory_config")).toBeNull();
    empty.close();
  });

  it("is idempotent: re-running 015 does not reapply", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preFifteen);
    setSetting(db, "memory_config", JSON.stringify(legacyConfig()));

    expect(runMigrations(db, [migration015BudgetedSummaryPrompts])).toEqual([
      "budgeted_summary_prompts",
    ]);
    expect(runMigrations(db, [migration015BudgetedSummaryPrompts])).toEqual([]);
    db.close();
  });
});
