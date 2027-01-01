/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT,
  DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT,
} from "../../schema/chronicle";
import type { Migration } from "../migrate";
import { stmt } from "../sql";

export const migration022ChronicleThreads: Migration = {
  id: 22,
  name: "chronicle_threads",
  up(db) {
    // A transition belongs to its evidence window. Editing or swiping that
    // window thus rolls back precisely its transitions, even on legacy chats.
    db.exec("ALTER TABLE chronicle_recaps ADD COLUMN thread_updates TEXT NOT NULL DEFAULT '[]'");
    // Never index retired facts or transition metadata as current evidence.
    // Include exact quotes in lexical lookup, even when absent from the summary.
    for (const [table, fields] of [
      [
        "chronicle_dossiers",
        `new.name, new.aliases, new.summary,
        (SELECT group_concat(json_extract(value, '$.fact'), ' ') FROM json_each(
          CASE WHEN json_valid(new.facts) THEN new.facts ELSE '[]' END
        ) WHERE type = 'object' AND coalesce(json_extract(value, '$.status'), 'active') = 'active')`,
      ],
      [
        "chronicle_events",
        `new.summary, new.characters, new.locations, new.items,
        new.keywords || ' ' || new.quotes, new.open_threads, coalesce(new.cause, ''), coalesce(new.result, '')`,
      ],
    ] as const) {
      for (const [suffix, action] of [
        ["ai", "INSERT"],
        ["au", "UPDATE"],
      ]) {
        db.exec(`DROP TRIGGER ${table}_fts_${suffix};
          CREATE TRIGGER ${table}_fts_${suffix} AFTER ${action} ON ${table} BEGIN
            ${action === "UPDATE" ? `DELETE FROM ${table}_fts WHERE rowid = old.rowid;` : ""}
            INSERT INTO ${table}_fts(rowid, chat_id, ${table === "chronicle_dossiers" ? "name, aliases, summary, facts" : "summary, characters, locations, items, keywords, open_threads, cause, result"})
            VALUES (new.rowid, new.chat_id, ${fields});
          END;`);
      }
      db.exec(`UPDATE ${table} SET chat_id = chat_id`);
    }
    const row = stmt<{ value: string }>(
      db,
      "SELECT value FROM settings WHERE key = 'memory_config'",
    ).get();
    if (!row) return;
    let config: { chronicle?: Record<string, unknown> } | null;
    try {
      config = JSON.parse(row.value);
    } catch {
      return;
    }
    const chronicle = config?.chronicle;
    if (!chronicle) return;
    // Match only the exact shipped v21 defaults. Never overwrite a customized template.
    let changed = false;
    for (const [key, fingerprint, replacement] of [
      [
        "extraction_system_prompt",
        "18587f247d0eb78a383216db8914faaafd0b19227101af1d6a02e89f27485dfe",
        DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT,
      ],
      [
        "extraction_user_prompt",
        "64ad1ff8ad675cad6ee5d1bdfe639b96b3aeed1c21731e239dbcca6ac871eedd",
        DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT,
      ],
    ] as const) {
      if (
        typeof chronicle[key] === "string" &&
        Bun.SHA256.hash(chronicle[key], "hex") === fingerprint
      ) {
        chronicle[key] = replacement;
        changed = true;
      }
    }
    if (changed)
      stmt(db, "UPDATE settings SET value = ? WHERE key = 'memory_config'").run(
        JSON.stringify(config),
      );
  },
};
