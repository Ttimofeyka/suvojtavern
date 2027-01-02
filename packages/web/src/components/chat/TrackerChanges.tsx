/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { changedSnapshotFields, formatSnapshotValue } from "../../lib/tracker-display";

interface TrackerChangesProps {
  current: Record<string, unknown>;
  previous?: Record<string, unknown> | null;
}

/** Compact, shared comparison for the drawer and per-message tracker viewer. */
export default function TrackerChanges({ current, previous }: TrackerChangesProps) {
  const changes = changedSnapshotFields(current, previous);
  if (changes.length === 0) return null;
  return (
    <details className="tracker-changes">
      <summary>Changes since previous snapshot ({changes.length})</summary>
      <ul>
        {changes.map((change) => (
          <li key={change.path}>
            <b>{change.path}</b>: {formatSnapshotValue(change.previous)} →{" "}
            {formatSnapshotValue(change.current)}
          </li>
        ))}
      </ul>
    </details>
  );
}
