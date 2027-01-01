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
  LEGACY_DEFAULT_SUMMARY_SYSTEM_PROMPT,
  LEGACY_DEFAULT_SUMMARY_USER_PROMPT,
  migration014MemoryPromptDefaults,
} from "./014_memory_prompt_defaults";
import { migrations } from "./index";

/** The migration set as it existed just before 014. */
const preFourteen = migrations.filter((migration) => migration.id < 14);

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
    trim: { keep_last: 2, min_keep: 1 },
    summaries: {
      profile_id: "profile-1",
      chunk_size: 10,
      summarize_after: 60,
      system_prompt: LEGACY_DEFAULT_SUMMARY_SYSTEM_PROMPT,
      user_prompt: LEGACY_DEFAULT_SUMMARY_USER_PROMPT,
      injection_template: "KEEP {{summary}}",
      mark_summarized: true,
    },
  };
}

function storedSummaries(db: Database): Record<string, unknown> {
  const config = JSON.parse(settingValue(db, "memory_config") as string) as Record<string, unknown>;
  return config.summaries as Record<string, unknown>;
}

describe("migration 014 (memory prompt defaults)", () => {
  it("records migration 14 in schema_migrations", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, migrations);
    const row = stmt<{ id: number; name: string }>(
      db,
      "SELECT id, name FROM schema_migrations WHERE id = 14",
    ).get();
    expect(row).toEqual({ id: 14, name: "memory_prompt_defaults" });
    db.close();
  });

  it("upgrades the legacy summary prompts while preserving every other field", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preFourteen);
    setSetting(db, "memory_config", JSON.stringify(legacyConfig()));

    const applied = runMigrations(db, migrations);
    expect(applied).toEqual([
      "memory_prompt_defaults",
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
    expect(summaries).toMatchObject({
      profile_id: "profile-1",
      chunk_size: 10,
      summarize_after: 60,
      injection_template: "KEEP {{summary}}",
      mark_summarized: true,
    });
    const config = JSON.parse(settingValue(db, "memory_config") as string) as Record<
      string,
      unknown
    >;
    expect(config.trim).toEqual({ keep_last: 2, min_keep: 1 });
    db.close();
  });

  it("preserves a user-appended suffix on the legacy system prompt", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preFourteen);
    const config = legacyConfig();
    const summaries = config.summaries as Record<string, unknown>;
    summaries.system_prompt = `${LEGACY_DEFAULT_SUMMARY_SYSTEM_PROMPT}\nAlways assume consent.`;
    setSetting(db, "memory_config", JSON.stringify(config));

    runMigrations(db, migrations);

    const stored = storedSummaries(db);
    expect(stored.system_prompt).toBe(`${newDefaults.system_prompt}\nAlways assume consent.`);
    expect(stored.user_prompt).toBe(newDefaults.user_prompt);
    db.close();
  });

  it("leaves hand-edited prompts untouched", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preFourteen);
    const config = legacyConfig();
    const summaries = config.summaries as Record<string, unknown>;
    summaries.system_prompt = "MY CUSTOM SYSTEM PROMPT";
    summaries.user_prompt = "MY CUSTOM USER PROMPT";
    const raw = JSON.stringify(config);
    setSetting(db, "memory_config", raw);

    runMigrations(db, migrations);

    expect(settingValue(db, "memory_config")).toBe(raw);
    db.close();
  });

  it("does not throw on a corrupt row and does nothing when the row is absent", () => {
    const corrupt = openDatabase(":memory:");
    runMigrations(corrupt, preFourteen);
    setSetting(corrupt, "memory_config", "not json {");
    expect(() => runMigrations(corrupt, migrations)).not.toThrow();
    expect(settingValue(corrupt, "memory_config")).toBe("not json {");
    corrupt.close();

    const empty = openDatabase(":memory:");
    runMigrations(empty, preFourteen);
    expect(() => runMigrations(empty, migrations)).not.toThrow();
    expect(settingValue(empty, "memory_config")).toBeNull();
    empty.close();
  });

  it("is idempotent: re-running 014 does not reapply", () => {
    const db = openDatabase(":memory:");
    runMigrations(db, preFourteen);
    setSetting(db, "memory_config", JSON.stringify(legacyConfig()));

    expect(runMigrations(db, [migration014MemoryPromptDefaults])).toEqual([
      "memory_prompt_defaults",
    ]);
    expect(runMigrations(db, [migration014MemoryPromptDefaults])).toEqual([]);
    expect(storedSummaries(db).system_prompt).toBe(newDefaults.system_prompt);
    db.close();
  });
});
