/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { StepperRow } from "../../components/settings/Stepper";
import { RotateCcw } from "../../components/ui/icons";
import type { Profile } from "../../lib/api-profiles";
import type { ChronicleDossierKind } from "./api";
import type { ChronicleConfig, ChronicleWeights } from "./config";
import {
  CHRONICLE_DEFAULTS,
  CHRONICLE_DOSSIER_KINDS,
  DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT,
  DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT,
  DEFAULT_CHRONICLE_HEAD_TEMPLATE,
} from "./config";

const KIND_LABELS: Record<ChronicleDossierKind, string> = {
  npc: "NPCs",
  relationship: "Relationships",
  promise_debt: "Promises & debts",
  timeline: "Timeline",
  location: "Locations",
  faction: "Factions",
  item: "Items",
};

const WEIGHT_FIELDS: Array<{ key: keyof ChronicleWeights; label: string }> = [
  { key: "dense", label: "Dense" },
  { key: "bm25", label: "BM25" },
  { key: "importance", label: "Importance" },
  { key: "persist", label: "Persist" },
  { key: "recency", label: "Recency" },
  { key: "entity", label: "Entity" },
  { key: "open_thread", label: "Open thread" },
];

interface ChronicleSettingsProps {
  config: ChronicleConfig;
  profiles: Profile[];
  onChange: (patch: Partial<ChronicleConfig>) => void;
}

/** Chronicle strategy config editor (Settings → Memory & tracking). */
export default function ChronicleSettings(props: ChronicleSettingsProps) {
  const { config, profiles, onChange } = props;
  const editWeights = (patch: Partial<ChronicleWeights>): void =>
    onChange({ weights: { ...config.weights, ...patch } });
  const toggleKind = (kind: ChronicleDossierKind): void => {
    const next = config.dossier_kinds.includes(kind)
      ? config.dossier_kinds.filter((item) => item !== kind)
      : [...config.dossier_kinds, kind];
    onChange({ dossier_kinds: next.length > 0 ? next : [...CHRONICLE_DOSSIER_KINDS] });
  };

  return (
    <div className="set-stack">
      <section className="set-card">
        <header className="set-card-head">
          <div className="set-card-heading">
            <h3 className="set-card-title">Chronicle extraction</h3>
            <p className="set-card-desc">
              Time-aware structured memory: prose recaps, atomic events, and persistent dossiers,
              extracted in the background after replies.
            </p>
          </div>
        </header>
        <div className="set-card-body is-flush">
          <div className="set-rows">
            <StepperRow
              label="Extraction window"
              hint="Messages per extraction window (5–20)."
              value={config.extraction_window_size}
              min={5}
              max={20}
              onChange={(value) => onChange({ extraction_window_size: value })}
            />
            <StepperRow
              label="Extraction warmup"
              hint="Minimum chat messages before background extraction starts."
              value={config.extract_min_messages}
              min={1}
              max={10000}
              onChange={(value) => onChange({ extract_min_messages: value })}
            />
            <StepperRow
              label="Retry attempts"
              hint="Retries on malformed JSON before recording a failure."
              value={config.retry_attempts}
              min={0}
              max={5}
              onChange={(value) => onChange({ retry_attempts: value })}
            />
            <StepperRow
              label="Max windows per run"
              hint="Extraction windows processed per background pass."
              value={config.max_windows_per_run}
              min={1}
              max={50}
              onChange={(value) => onChange({ max_windows_per_run: value })}
            />
            <StepperRow
              label="Extraction max tokens"
              hint="Base output budget per call. Some providers count reasoning against this limit."
              value={config.extraction_max_tokens}
              min={128}
              max={32768}
              onChange={(value) => onChange({ extraction_max_tokens: value })}
            />
            <StepperRow
              label="Reasoning allowance"
              hint={`Adds to the shared output cap (${config.extraction_max_tokens + config.extraction_reasoning_tokens} tokens total). Not reserved exclusively for reasoning. Higher limits may increase cost or exceed your model’s limit.`}
              value={config.extraction_reasoning_tokens}
              min={0}
              max={32768}
              onChange={(value) => onChange({ extraction_reasoning_tokens: value })}
            />
            <StepperRow
              label="Head refresh windows"
              hint="Stable recap head refreshes only every N windows."
              value={config.head_refresh_windows}
              min={1}
              max={20}
              onChange={(value) => onChange({ head_refresh_windows: value })}
            />
          </div>
        </div>
      </section>

      <section className="set-card">
        <header className="set-card-head">
          <div className="set-card-heading">
            <h3 className="set-card-title">Budgets & story clock</h3>
            <p className="set-card-desc">
              Live history is token-based; memory has its own cap and shrinks before live chat.
            </p>
          </div>
        </header>
        <div className="set-card-body is-flush">
          <div className="set-rows">
            <StepperRow
              label="Memory budget (tokens)"
              hint="Cap for recaps, retrieved events/dossiers, and raw fallback (0 disables injection)."
              value={config.memory_budget_tokens}
              min={0}
              max={20000}
              onChange={(value) => onChange({ memory_budget_tokens: value })}
            />
            <StepperRow
              label="Live budget (tokens)"
              hint="Token-based live window cap; 0 = auto (fill remaining context)."
              value={config.live_budget_tokens}
              min={0}
              max={1000000}
              onChange={(value) => onChange({ live_budget_tokens: value })}
            />
            <StepperRow
              label="Soft clock minutes / turn"
              hint="Approximate story-time advance when time is unstated."
              value={config.soft_clock_minutes_per_turn}
              min={0}
              max={1440}
              onChange={(value) => onChange({ soft_clock_minutes_per_turn: value })}
            />
            <label className="set-row switch-row" htmlFor="chronicle-scene-clock">
              <span className="set-row-main">
                <span className="set-row-label">Scene-based soft clock</span>
                <span className="set-row-hint">
                  Use the tracker's scene transitions when inferring approximate time.
                </span>
              </span>
              <span className="switch">
                <input
                  id="chronicle-scene-clock"
                  type="checkbox"
                  className="switch-input"
                  checked={config.soft_clock_scene_based}
                  onChange={() =>
                    onChange({ soft_clock_scene_based: !config.soft_clock_scene_based })
                  }
                />
                <span className="switch-track">
                  <span className="switch-thumb" />
                </span>
              </span>
            </label>
          </div>
        </div>
      </section>

      <section className="set-card">
        <header className="set-card-head">
          <div className="set-card-heading">
            <h3 className="set-card-title">Retrieval</h3>
            <p className="set-card-desc">
              Hybrid SQLite FTS5/BM25 + dense embedding scoring, with deterministic packing.
            </p>
          </div>
        </header>
        <div className="set-card-body is-flush">
          <div className="set-rows">
            <StepperRow
              label="Retrieval top-K"
              hint="Maximum events and dossiers considered for the dynamic tail."
              value={config.retrieval_top_k}
              min={0}
              max={50}
              onChange={(value) => onChange({ retrieval_top_k: value })}
            />
            <StepperRow
              label="Minimum importance"
              hint="Events below this importance (1–10) are not retrieved."
              value={config.min_importance}
              min={1}
              max={10}
              onChange={(value) => onChange({ min_importance: value })}
            />
            <div className="set-row">
              <span className="set-row-main">
                <span className="set-row-label">Minimum similarity</span>
                <span className="set-row-hint">
                  Threshold (0–1) for dense/FTS candidates to qualify.
                </span>
              </span>
              <input
                className="input tnum"
                type="number"
                min={0}
                max={1}
                step={0.05}
                aria-label="Minimum similarity"
                value={config.min_similarity}
                onChange={(event) => {
                  const value = Number(event.currentTarget.value);
                  if (Number.isFinite(value)) {
                    onChange({ min_similarity: Math.min(1, Math.max(0, value)) });
                  }
                }}
              />
            </div>
            <StepperRow
              label="Raw fallback messages"
              hint="Bounded raw-message excerpt when structured events are thin (0 disables)."
              value={config.raw_fallback_max_messages}
              min={0}
              max={20}
              onChange={(value) => onChange({ raw_fallback_max_messages: value })}
            />
            <StepperRow
              label="Raw fallback threshold"
              hint="Inject raw fallback when fewer than this many events were selected."
              value={config.raw_fallback_threshold}
              min={0}
              max={20}
              onChange={(value) => onChange({ raw_fallback_threshold: value })}
            />
            <label className="set-row switch-row" htmlFor="chronicle-raw-fallback">
              <span className="set-row-main">
                <span className="set-row-label">Raw fallback</span>
                <span className="set-row-hint">
                  Fall back to a small raw excerpt when events are missing or thin.
                </span>
              </span>
              <span className="switch">
                <input
                  id="chronicle-raw-fallback"
                  type="checkbox"
                  className="switch-input"
                  checked={config.raw_fallback_enabled}
                  onChange={() => onChange({ raw_fallback_enabled: !config.raw_fallback_enabled })}
                />
                <span className="switch-track">
                  <span className="switch-thumb" />
                </span>
              </span>
            </label>
          </div>
          <div className="set-card-body">
            <div className="chronicle-weight-grid">
              {WEIGHT_FIELDS.map((field) => (
                <label className="field" key={field.key}>
                  <span className="field-label">{field.label} weight</span>
                  <input
                    className="input tnum"
                    type="number"
                    min={0}
                    max={10}
                    step={0.01}
                    aria-label={`${field.label} weight`}
                    value={config.weights[field.key]}
                    onChange={(event) => {
                      const value = Number(event.currentTarget.value);
                      if (Number.isFinite(value)) {
                        editWeights({
                          [field.key]: Math.min(10, Math.max(0, value)),
                        });
                      }
                    }}
                  />
                </label>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="set-card">
        <header className="set-card-head">
          <div className="set-card-heading">
            <h3 className="set-card-title">Profiles & embeddings</h3>
            <p className="set-card-desc">
              The memory profile handles extraction/recaps/dossiers; embeddings use a dedicated
              OpenAI-compatible profile.
            </p>
          </div>
        </header>
        <div className="set-card-body">
          <div className="field">
            <label className="field-label" htmlFor="chronicle-memory-profile">
              Memory LLM profile
            </label>
            <select
              id="chronicle-memory-profile"
              className="select"
              value={config.profile_id}
              onChange={(event) => onChange({ profile_id: event.currentTarget.value })}
            >
              <option value="">Default profile</option>
              {profiles.map((profile) => (
                <option value={profile.id} key={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="chronicle-embedding-profile">
              Embedding profile
            </label>
            <select
              id="chronicle-embedding-profile"
              className="select"
              value={config.embedding_profile_id}
              onChange={(event) => onChange({ embedding_profile_id: event.currentTarget.value })}
            >
              <option value="">None (FTS + importance fallback)</option>
              {profiles.map((profile) => (
                <option value={profile.id} key={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
            <span className="field-hint">
              Recommended model: microsoft/harrier-oss-v1-0.6b (1024d); lightweight fallback:
              harrier-oss-v1-270m (640d).
            </span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="chronicle-embedding-model">
              Embedding model
            </label>
            <input
              id="chronicle-embedding-model"
              className="input"
              type="text"
              value={config.embedding_model}
              onChange={(event) => onChange({ embedding_model: event.currentTarget.value })}
            />
            <span className="field-hint">
              Used when the embedding profile leaves its model empty.
            </span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="chronicle-embedding-instruction">
              Query instruction
            </label>
            <input
              id="chronicle-embedding-instruction"
              className="input"
              type="text"
              value={config.embedding_query_instruction}
              onChange={(event) =>
                onChange({ embedding_query_instruction: event.currentTarget.value })
              }
            />
            <span className="field-hint">
              Prepended to query embeddings only (required by Harrier models).
            </span>
          </div>
        </div>
        <div className="set-card-body is-flush">
          <div className="set-rows">
            <StepperRow
              label="Embedding dimension"
              hint="Expected vector size; 0 detects from the first response."
              value={config.embedding_dim}
              min={0}
              max={8192}
              onChange={(value) => onChange({ embedding_dim: value })}
            />
            <StepperRow
              label="Embedding timeout (ms)"
              hint="Query embeddings time out quickly; retrieval falls back to FTS."
              value={config.embedding_timeout_ms}
              min={100}
              max={60000}
              onChange={(value) => onChange({ embedding_timeout_ms: value })}
            />
          </div>
        </div>
      </section>

      <section className="set-card">
        <header className="set-card-head">
          <div className="set-card-heading">
            <h3 className="set-card-title">Dossiers</h3>
            <p className="set-card-desc">Kinds of persistent dossier the extractor may maintain.</p>
          </div>
        </header>
        <div className="set-card-body">
          <div className="chronicle-kind-grid">
            {CHRONICLE_DOSSIER_KINDS.map((kind) => (
              <label className="switch-row chronicle-kind-row" key={kind}>
                <span className="set-row-label">{KIND_LABELS[kind]}</span>
                <span className="switch">
                  <input
                    type="checkbox"
                    className="switch-input"
                    checked={config.dossier_kinds.includes(kind)}
                    onChange={() => toggleKind(kind)}
                  />
                  <span className="switch-track">
                    <span className="switch-thumb" />
                  </span>
                </span>
              </label>
            ))}
          </div>
        </div>
      </section>

      <section className="set-card">
        <header className="set-card-head">
          <div className="set-card-heading">
            <h3 className="set-card-title">Prompts</h3>
            <p className="set-card-desc">Extraction prompt and the stable head-recap wrapper.</p>
          </div>
        </header>
        <div className="set-card-body">
          <div className="field">
            <label className="field-label" htmlFor="chronicle-head-template">
              Head recap template
            </label>
            <input
              id="chronicle-head-template"
              className="input"
              type="text"
              value={config.head_template}
              onChange={(event) => onChange({ head_template: event.currentTarget.value })}
            />
            <span className="field-hint">
              {"{{recaps}}"} is replaced with the chronological recap block.
            </span>
          </div>
          <div className="field">
            <div className="memory-prompt-head">
              <span className="field-label">Extraction system prompt</span>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() =>
                  onChange({
                    extraction_system_prompt: DEFAULT_CHRONICLE_EXTRACTION_SYSTEM_PROMPT,
                  })
                }
              >
                <RotateCcw size={12} />
                Reset to default
              </button>
            </div>
            <textarea
              className="textarea"
              rows={8}
              aria-label="Chronicle extraction system prompt"
              value={config.extraction_system_prompt}
              onChange={(event) =>
                onChange({ extraction_system_prompt: event.currentTarget.value })
              }
            />
          </div>
          <div className="field">
            <div className="memory-prompt-head">
              <span className="field-label">Extraction user prompt</span>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() =>
                  onChange({
                    extraction_user_prompt: DEFAULT_CHRONICLE_EXTRACTION_USER_PROMPT,
                  })
                }
              >
                <RotateCcw size={12} />
                Reset to default
              </button>
            </div>
            <textarea
              className="textarea"
              rows={8}
              aria-label="Chronicle extraction user prompt"
              value={config.extraction_user_prompt}
              onChange={(event) => onChange({ extraction_user_prompt: event.currentTarget.value })}
            />
            <span className="field-hint">
              Placeholders:{" "}
              {
                "{{time_range}}, {{previous_time}}, {{previous_recap}}, {{dossiers}}, {{threads}}, {{story_txt}}"
              }
            </span>
          </div>
          <div className="row">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() =>
                onChange({
                  head_template: DEFAULT_CHRONICLE_HEAD_TEMPLATE,
                  extraction_system_prompt: CHRONICLE_DEFAULTS.extraction_system_prompt,
                  extraction_user_prompt: CHRONICLE_DEFAULTS.extraction_user_prompt,
                })
              }
            >
              <RotateCcw size={12} />
              Reset prompts to defaults
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
