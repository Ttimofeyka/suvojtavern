/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import type { ChronicleExtractionStatus } from "./api";

/** Short status-badge label for automatic background extraction. */
export function extractionStatusLabel(status: ChronicleExtractionStatus): string {
  switch (status.state) {
    case "catching_up":
      return `Updating · ${status.pending_windows} window${status.pending_windows === 1 ? "" : "s"} pending`;
    case "needs_repair":
      return `Needs repair · ${status.failures} failure${status.failures === 1 ? "" : "s"}`;
    case "warming_up":
      return `Warming up · ${status.warmup_remaining} msg${status.warmup_remaining === 1 ? "" : "s"} to start`;
    case "waiting":
      return `Waiting · ${status.waiting_messages} msg${status.waiting_messages === 1 ? "" : "s"} for next window`;
    case "up_to_date":
      return "Up to date";
  }
}

/** Format an ISO timestamp for the "last updated" line (null when unparseable). */
export function formatChronicleUpdatedAt(iso: string | null): string | null {
  if (!iso) {
    return null;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toLocaleString();
}

/** One-line detail describing coverage, pending work, failures and last update. */
export function extractionStatusDetail(status: ChronicleExtractionStatus): string {
  const parts: string[] = [];
  if (status.latest_seq !== null) {
    parts.push(`processed ${status.last_processed_seq ?? 0}/${status.latest_seq}`);
  }
  if (status.pending_windows > 0) {
    parts.push(`${status.pending_messages} msgs pending (${status.pending_windows} windows)`);
  } else if (status.warmup_remaining > 0) {
    parts.push(`${status.warmup_remaining} msgs until extraction starts`);
  } else if (status.waiting_messages > 0) {
    const remaining = Math.max(0, status.window_size - status.waiting_messages);
    parts.push(
      `${status.waiting_messages} msgs waiting for next window${remaining > 0 ? ` (${remaining} more)` : ""}`,
    );
  }
  if (status.failures > 0) {
    parts.push(`${status.failures} failure${status.failures === 1 ? "" : "s"} to retry`);
  }
  const updated = formatChronicleUpdatedAt(status.last_updated_at);
  if (updated) {
    parts.push(`last update ${updated}`);
  }
  return parts.join(" · ");
}
