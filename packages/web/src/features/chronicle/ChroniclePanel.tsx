/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pencil, RotateCcw, Search, Trash2, TriangleAlert } from "../../components/ui/icons";
import type {
  ChronicleDossierDto,
  ChronicleEventDto,
  ChronicleFailureDto,
  ChronicleResponse,
} from "./api";
import {
  clearChronicle,
  deleteChronicleEvent,
  getChronicle,
  rebuildChronicle,
  regenerateChronicleWindow,
  updateChronicleEvent,
} from "./api";
import { extractionStatusDetail, extractionStatusLabel } from "./status";
import { groupEventsByDay } from "./timeline";
import "./chronicle.css";

interface ChroniclePanelProps {
  chatId: string;
}

function formatImportance(value: number): string {
  return `${value}/10`;
}

/**
 * Per-chat Chronicle panel: current story time + coverage span, event
 * timeline grouped by story day/time gap with search/filter, inline event
 * edit/delete, window regeneration, read-only dossiers, failures, and the
 * temporary rebuild panel.
 */
export default function ChroniclePanel(props: ChroniclePanelProps) {
  const [data, setData] = useState<ChronicleResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [characterFilter, setCharacterFilter] = useState("");
  const [locationFilter, setLocationFilter] = useState("");
  const [minImportance, setMinImportance] = useState(1);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [expandedDossier, setExpandedDossier] = useState<string | null>(null);
  const chatIdRef = useRef(props.chatId);
  chatIdRef.current = props.chatId;

  const load = useCallback(async (): Promise<void> => {
    const requestedChatId = props.chatId;
    setError(null);
    try {
      const next = await getChronicle(requestedChatId);
      if (chatIdRef.current !== requestedChatId) {
        return;
      }
      setData(next);
    } catch (err) {
      if (chatIdRef.current !== requestedChatId) {
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load Chronicle data");
    } finally {
      if (chatIdRef.current === requestedChatId) {
        setLoading(false);
      }
    }
  }, [props.chatId]);

  useEffect(() => {
    setLoading(true);
    setData(null);
    setEditingId(null);
    void load();
  }, [load]);

  // Poll while a manual rebuild is running or automatic extraction is
  // catching up, so progress/status stays live without manual refresh.
  const shouldPoll =
    data !== null &&
    (data.rebuild_status === "running" || data.extraction_status.state === "catching_up");
  useEffect(() => {
    if (!shouldPoll) {
      return;
    }
    const timer = setInterval(() => {
      void load();
    }, 1500);
    return () => clearInterval(timer);
  }, [shouldPoll, load]);

  const events = data?.events ?? [];
  const characters = useMemo(
    () => [...new Set(events.flatMap((event) => event.characters))].sort(),
    [events],
  );
  const locations = useMemo(
    () => [...new Set(events.flatMap((event) => event.locations))].sort(),
    [events],
  );

  const filteredEvents = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return events
      .filter((event) => {
        if (event.importance < minImportance) {
          return false;
        }
        if (characterFilter && !event.characters.includes(characterFilter)) {
          return false;
        }
        if (locationFilter && !event.locations.includes(locationFilter)) {
          return false;
        }
        if (needle === "") {
          return true;
        }
        const haystack = [
          event.summary,
          event.event_type,
          ...event.characters,
          ...event.locations,
          ...event.items,
          ...event.keywords,
          ...event.open_threads,
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(needle);
      })
      .sort((a, b) => a.seq_from - b.seq_from || a.id.localeCompare(b.id));
  }, [events, query, characterFilter, locationFilter, minImportance]);

  const groupedEvents = useMemo(() => groupEventsByDay(filteredEvents), [filteredEvents]);

  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Chronicle action failed");
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (event: ChronicleEventDto): Promise<void> => {
    if (draft.trim() === "") {
      return;
    }
    await run(async () => {
      await updateChronicleEvent(props.chatId, event.id, { summary: draft.trim() });
      setEditingId(null);
    });
  };

  const deleteEvent = async (event: ChronicleEventDto): Promise<void> => {
    const ok =
      typeof window === "undefined" || window.confirm(`Delete this event?\n\n${event.summary}`);
    if (!ok) {
      return;
    }
    await run(() => deleteChronicleEvent(props.chatId, event.id));
  };

  const regenerateRecap = async (recapId: string): Promise<void> => {
    await run(() => regenerateChronicleWindow(props.chatId, { recap_id: recapId }));
  };

  const retryFailure = async (failure: ChronicleFailureDto): Promise<void> => {
    if (failure.seq_from === null || failure.seq_to === null) {
      setError("This failure has no message range to retry");
      return;
    }
    await run(() =>
      regenerateChronicleWindow(props.chatId, {
        seq_from: failure.seq_from as number,
        seq_to: failure.seq_to as number,
      }),
    );
  };

  const retryAllFailures = async (): Promise<void> => {
    const ranges = new Map<string, { seq_from: number; seq_to: number }>();
    for (const failure of data?.failures ?? []) {
      if (failure.seq_from === null || failure.seq_to === null) {
        continue;
      }
      ranges.set(`${failure.seq_from}:${failure.seq_to}`, {
        seq_from: failure.seq_from,
        seq_to: failure.seq_to,
      });
    }
    if (ranges.size === 0) {
      setError("No retryable failures (missing message range)");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      for (const range of ranges.values()) {
        await regenerateChronicleWindow(props.chatId, range);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Chronicle repair failed");
    } finally {
      setBusy(false);
      await load();
    }
  };

  const resetChronicle = async (): Promise<void> => {
    const ok =
      typeof window === "undefined"
        ? true
        : window.confirm(
            "Reset Chronicle? This deletes ALL recaps, events, dossiers, failures, and Chronicle state for this chat.",
          );
    if (!ok) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await clearChronicle(props.chatId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset Chronicle");
    } finally {
      setBusy(false);
      await load();
    }
  };

  const rebuildAction = async (action: "start" | "pause" | "resume" | "cancel"): Promise<void> => {
    await run(() => rebuildChronicle(props.chatId, action));
  };

  if (loading) {
    return (
      <section className="drawer-panel chronicle-panel" aria-label="Chronicle">
        <div className="drawer-panel-loading" aria-hidden="true">
          <span className="spinner" />
        </div>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="drawer-panel chronicle-panel" aria-label="Chronicle">
        <div className="drawer-panel-error" role="alert">
          <TriangleAlert size={14} />
          <span>{error ?? "Failed to load Chronicle data"}</span>
          <button type="button" className="btn drawer-panel-retry" onClick={() => void load()}>
            <RotateCcw size={13} />
            Retry
          </button>
        </div>
      </section>
    );
  }

  const coveredFrom = data.coverage.covered_from;
  const coveredTo = data.coverage.covered_to;
  const chronicleEmpty =
    data.recaps.length === 0 && data.events.length === 0 && data.dossiers.length === 0;
  const rebuildProgress = data.rebuild.progress ?? {};
  const rebuildStatus = data.rebuild.status;
  const rebuildActive = rebuildStatus === "running" || rebuildStatus === "paused";
  const completedWindows =
    typeof rebuildProgress.completed_windows === "number" ? rebuildProgress.completed_windows : 0;
  const totalWindows =
    typeof rebuildProgress.total_windows === "number"
      ? rebuildProgress.total_windows
      : data.estimate.windows;
  const currentFrom =
    typeof rebuildProgress.current_from === "number" ? rebuildProgress.current_from : null;
  const currentTo =
    typeof rebuildProgress.current_to === "number" ? rebuildProgress.current_to : null;
  const rebuildLastError =
    typeof rebuildProgress.last_error === "string" ? rebuildProgress.last_error : null;

  return (
    <section className="drawer-panel chronicle-panel" aria-label="Chronicle">
      <header className="chronicle-header">
        <div>
          <div className="chronicle-eyebrow">Current story time</div>
          <div className="chronicle-time">
            {data.current_story_time.label}
            {data.current_story_time.approximate && (
              <span className="chronicle-approx"> approximate</span>
            )}
          </div>
          <div className="caption muted">
            {coveredFrom !== null && coveredTo !== null
              ? `Covered messages ${coveredFrom}–${coveredTo} · ${data.coverage.windows} window(s)`
              : "No recap windows yet"}
          </div>
          <div className="chronicle-extraction-status" role="status">
            <span className={`chronicle-status-badge is-${data.extraction_status.state}`}>
              {extractionStatusLabel(data.extraction_status)}
            </span>
            <span className="caption muted">{extractionStatusDetail(data.extraction_status)}</span>
          </div>
        </div>
        <div className="chronicle-header-actions">
          <button
            type="button"
            className="btn btn-ghost chronicle-danger"
            disabled={busy}
            onClick={() => void resetChronicle()}
          >
            <Trash2 size={13} />
            Reset
          </button>
          <button
            type="button"
            className="btn btn-icon"
            aria-label="Refresh Chronicle"
            data-tip="Refresh"
            disabled={busy}
            onClick={() => void load()}
          >
            <RotateCcw size={14} />
          </button>
        </div>
      </header>

      {error && (
        <div className="chronicle-error-line" role="alert">
          <TriangleAlert size={14} />
          <span>{error}</span>
        </div>
      )}

      <section className="set-card chronicle-rebuild-panel" aria-label="Chronicle rebuild">
        <header className="set-card-head">
          <div className="set-card-heading">
            <h3 className="set-card-title">Rebuild & backfill</h3>
            <p className="set-card-desc">
              Processes uncovered raw messages in the background. Existing chats are not migrated
              automatically; pause, resume, or cancel at any time.
            </p>
          </div>
        </header>
        <div className="set-card-body">
          <div className="chronicle-stats">
            <div className="chronicle-stat">
              <span className="chronicle-stat-label">Messages</span>
              <span className="chronicle-stat-value tnum">{data.estimate.messages}</span>
            </div>
            <div className="chronicle-stat">
              <span className="chronicle-stat-label">Uncovered</span>
              <span className="chronicle-stat-value tnum">{data.estimate.uncovered_messages}</span>
            </div>
            <div className="chronicle-stat">
              <span className="chronicle-stat-label">Windows</span>
              <span className="chronicle-stat-value tnum">{data.estimate.windows}</span>
            </div>
            <div className="chronicle-stat">
              <span className="chronicle-stat-label">Est. calls</span>
              <span className="chronicle-stat-value tnum">{data.estimate.estimated_calls}</span>
            </div>
            <div className="chronicle-stat">
              <span className="chronicle-stat-label">Est. tokens</span>
              <span className="chronicle-stat-value tnum">{data.estimate.estimated_tokens}</span>
            </div>
          </div>

          <div className="chronicle-rebuild-status" role="status">
            <span className={`chronicle-status-badge is-${rebuildStatus}`}>{rebuildStatus}</span>
            {totalWindows > 0 && (
              <span className="tnum">
                {completedWindows}/{totalWindows} windows
              </span>
            )}
            {currentFrom !== null && currentTo !== null && (
              <span className="tnum">
                current range {currentFrom}–{currentTo}
              </span>
            )}
            {typeof rebuildProgress.done === "boolean" && rebuildProgress.done && (
              <span>complete</span>
            )}
          </div>
          {rebuildLastError && (
            <div className="chronicle-error-line">
              <TriangleAlert size={14} />
              <span>{rebuildLastError}</span>
            </div>
          )}

          <div className="row chronicle-rebuild-actions">
            {!rebuildActive && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || data.estimate.messages === 0}
                onClick={() => void rebuildAction("start")}
              >
                <RotateCcw size={13} />
                {chronicleEmpty ? "Regenerate Chronicle" : "Start rebuild"}
              </button>
            )}
            {rebuildStatus === "running" && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void rebuildAction("pause")}
              >
                Pause
              </button>
            )}
            {rebuildStatus === "paused" && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void rebuildAction("resume")}
              >
                Resume
              </button>
            )}
            {rebuildActive && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void rebuildAction("cancel")}
              >
                Cancel
              </button>
            )}
          </div>
        </div>
      </section>

      <div className="chronicle-filters">
        <label className="chronicle-search">
          <Search size={14} />
          <input
            className="input"
            type="search"
            placeholder="Search events…"
            aria-label="Search Chronicle events"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        <div className="chronicle-filter-row">
          <select
            className="select"
            aria-label="Filter by character"
            value={characterFilter}
            onChange={(event) => setCharacterFilter(event.currentTarget.value)}
          >
            <option value="">All characters</option>
            {characters.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <select
            className="select"
            aria-label="Filter by location"
            value={locationFilter}
            onChange={(event) => setLocationFilter(event.currentTarget.value)}
          >
            <option value="">All locations</option>
            {locations.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <label className="chronicle-min-importance">
            <span className="field-label">Min importance</span>
            <input
              className="input tnum"
              type="number"
              min={1}
              max={10}
              aria-label="Minimum importance"
              value={minImportance}
              onChange={(event) => {
                const value = Number(event.currentTarget.value);
                if (Number.isFinite(value)) {
                  setMinImportance(Math.min(10, Math.max(1, Math.trunc(value))));
                }
              }}
            />
          </label>
        </div>
      </div>

      <div className="chronicle-timeline">
        {groupedEvents.length === 0 ? (
          <div className="chronicle-empty">
            <p className="caption muted">
              {events.length === 0
                ? chronicleEmpty
                  ? "Chronicle is empty. Use Rebuild & backfill above to regenerate it from this chat's messages."
                  : "No events extracted yet. Use Rebuild & backfill above or send more messages."
                : "No events match these filters."}
            </p>
          </div>
        ) : (
          groupedEvents.map((group) => (
            <div className="chronicle-day-group" key={group.day}>
              <h4 className="chronicle-day-heading">{group.day}</h4>
              {group.events.map((event) => (
                <article className="chronicle-event-card" key={event.id}>
                  <div className="chronicle-event-head">
                    <span className="chronicle-event-type">{event.event_type}</span>
                    <span className="chronicle-event-time">
                      {event.time_label ?? "time unknown"}
                      {event.time_gap ? ` · ${event.time_gap}` : ""}
                    </span>
                    <span className="chronicle-event-importance">
                      {formatImportance(event.importance)}
                    </span>
                  </div>
                  {editingId === event.id ? (
                    <div className="chronicle-edit">
                      <textarea
                        className="textarea"
                        rows={3}
                        aria-label="Edit event summary"
                        value={draft}
                        onChange={(changeEvent) => setDraft(changeEvent.currentTarget.value)}
                      />
                      <div className="row">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={busy || draft.trim() === ""}
                          onClick={() => void saveEdit(event)}
                        >
                          Save
                        </button>
                        <button type="button" className="btn" onClick={() => setEditingId(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="chronicle-event-summary">{event.summary}</p>
                  )}
                  <div className="chronicle-event-meta">
                    <span className="tnum">
                      msgs {event.seq_from}–{event.seq_to}
                    </span>
                    {event.characters.length > 0 && (
                      <span>Characters: {event.characters.join(", ")}</span>
                    )}
                    {event.locations.length > 0 && (
                      <span>Locations: {event.locations.join(", ")}</span>
                    )}
                    {event.should_persist && <span className="chronicle-pill">persistent</span>}
                  </div>
                  {event.open_threads.length > 0 && (
                    <div className="chronicle-open-threads">
                      Open: {event.open_threads.join("; ")}
                    </div>
                  )}
                  {event.quotes.length > 0 &&
                    event.quotes.map((quote) => (
                      <blockquote className="chronicle-quote" key={`${event.id}-${quote}`}>
                        {quote}
                      </blockquote>
                    ))}
                  <div className="chronicle-event-actions">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      aria-label={`Edit event ${event.seq_from}`}
                      disabled={busy}
                      onClick={() => {
                        setEditingId(event.id);
                        setDraft(event.summary);
                      }}
                    >
                      <Pencil size={13} />
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost chronicle-danger"
                      aria-label={`Delete event ${event.seq_from}`}
                      disabled={busy}
                      onClick={() => void deleteEvent(event)}
                    >
                      <Trash2 size={13} />
                      Delete
                    </button>
                  </div>
                </article>
              ))}
            </div>
          ))
        )}
      </div>

      {data.recaps.length > 0 && (
        <section className="chronicle-section" aria-label="Recap windows">
          <h4 className="chronicle-section-title">Recap windows</h4>
          <ul className="chronicle-recap-list">
            {[...data.recaps]
              .sort((a, b) => a.seq_from - b.seq_from)
              .map((recap) => (
                <li key={recap.id} className="chronicle-recap-item">
                  <div className="chronicle-recap-head">
                    <span>
                      {recap.time_label ?? "time unknown"} · msgs {recap.seq_from}–{recap.seq_to}
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => void regenerateRecap(recap.id)}
                    >
                      <RotateCcw size={12} />
                      Regenerate
                    </button>
                  </div>
                  <p className="chronicle-recap-text">{recap.recap}</p>
                </li>
              ))}
          </ul>
        </section>
      )}

      {data.dossiers.length > 0 && (
        <section className="chronicle-section" aria-label="Dossiers">
          <h4 className="chronicle-section-title">Dossiers</h4>
          <ul className="chronicle-dossier-list">
            {data.dossiers.map((dossier) => (
              <DossierRow
                key={dossier.id}
                dossier={dossier}
                expanded={expandedDossier === dossier.id}
                onToggle={() =>
                  setExpandedDossier(expandedDossier === dossier.id ? null : dossier.id)
                }
              />
            ))}
          </ul>
        </section>
      )}

      {data.failures.length > 0 && (
        <section className="chronicle-section" aria-label="Extraction failures">
          <div className="chronicle-section-head">
            <h4 className="chronicle-section-title">Extraction failures</h4>
            {data.failures.length > 1 && (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => void retryAllFailures()}
              >
                <RotateCcw size={12} />
                Retry all
              </button>
            )}
          </div>
          <ul className="chronicle-failure-list">
            {data.failures.map((failure) => (
              <li key={failure.id} className="chronicle-failure-item">
                <div className="chronicle-failure-head">
                  <span>{failure.kind}</span>
                  <span className="chronicle-failure-meta">
                    {failure.seq_from !== null && failure.seq_to !== null && (
                      <span className="tnum">
                        msgs {failure.seq_from}–{failure.seq_to}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy || failure.seq_from === null || failure.seq_to === null}
                      onClick={() => void retryFailure(failure)}
                    >
                      <RotateCcw size={12} />
                      Retry
                    </button>
                  </span>
                </div>
                <div className="field-error">{failure.error}</div>
                {failure.raw_output && <pre className="chronicle-raw">{failure.raw_output}</pre>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

function DossierRow(props: {
  dossier: ChronicleDossierDto;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { dossier } = props;
  const activeFacts = dossier.facts.filter((fact) => fact.status === "active");
  return (
    <li className="chronicle-dossier-item">
      <button
        type="button"
        className="chronicle-dossier-head"
        aria-expanded={props.expanded}
        onClick={props.onToggle}
      >
        <span className="chronicle-dossier-kind">{dossier.kind}</span>
        <span className="chronicle-dossier-name">{dossier.name}</span>
        <span className="tnum caption muted">{activeFacts.length} facts</span>
      </button>
      {props.expanded && (
        <div className="chronicle-dossier-body">
          {dossier.aliases.length > 0 && (
            <div className="caption muted">Also known as: {dossier.aliases.join(", ")}</div>
          )}
          {dossier.summary && <p>{dossier.summary}</p>}
          {activeFacts.length > 0 && (
            <ul className="chronicle-fact-list">
              {activeFacts.map((fact) => (
                <li key={`${dossier.id}-${fact.fact}`}>{fact.fact}</li>
              ))}
            </ul>
          )}
          <div className="caption muted">
            {dossier.first_seen_time ?? "time unknown"}
            {dossier.last_seen_time && dossier.last_seen_time !== dossier.first_seen_time
              ? ` → ${dossier.last_seen_time}`
              : ""}
          </div>
        </div>
      )}
    </li>
  );
}
