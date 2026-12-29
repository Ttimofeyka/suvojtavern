/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { atom, useAtomValue } from "jotai";
import { motion } from "motion/react";
import type { ComponentType, KeyboardEvent } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ModelInfo } from "../../lib/api";
import { getModels } from "../../lib/api";
import type { Profile } from "../../lib/api-profiles";
import {
  createProfile,
  deleteProfile,
  getProfileModels,
  listProfiles,
  setActiveProfile,
  updateProfile,
} from "../../lib/api-profiles";
import { cx } from "../../lib/cx";
import { INSTANT, riseVariants, scaleVariants, useAppMotion } from "../../lib/motion";
import {
  createInput,
  type Draft,
  draftFrom,
  endpointError,
  endpointHost,
  REASONING_EFFORTS,
  type ReasoningEffort,
  type SamplerKey,
  type SamplingValues,
  updatePatch,
} from "../../lib/profile-draft";
import { appStore } from "../../stores/store";
import "../../styles/settings.css";
import { useConfirmDialog } from "../ui/ConfirmDialog";
import type { IconProps } from "../ui/icons";
import {
  Brain,
  Cable,
  Check,
  ChevronDown,
  CircleAlert,
  Cpu,
  Eye,
  EyeOff,
  Gauge,
  Globe,
  KeyRound,
  Pencil,
  Plus,
  RotateCcw,
  Server,
  ShieldCheck,
  Star,
  Trash2,
  TriangleAlert,
  Unplug,
} from "../ui/icons";
import Modal, { useModalClose } from "../ui/Modal";
import { Presence } from "../ui/presence";
import { Segmented } from "../ui/segmented";
import { SettingsEmpty, SettingsError, SettingsLoading } from "./SettingsStates";

/** One sampler field's display + validation metadata. */
interface SamplerMeta {
  key: SamplerKey;
  label: string;
  hint: string;
  /** HTML step of the number input (0.01 for floats, 1 for ints). */
  step: string;
  min?: number;
  max?: number;
  integer?: boolean;
}

/** The editable samplers, in display order. Ranges mirror the server's schema. */
const SAMPLERS: readonly SamplerMeta[] = [
  {
    key: "temperature",
    label: "Temperature",
    hint: "Randomness; higher is more varied (0-2).",
    step: "0.01",
    min: 0,
    max: 2,
  },
  {
    key: "top_p",
    label: "Top P",
    hint: "Nucleus sampling: keep tokens within this probability mass (0-1).",
    step: "0.01",
    min: 0,
    max: 1,
  },
  {
    key: "repetition_penalty",
    label: "Repetition penalty",
    hint: "Penalizes repeated tokens; 1 is off.",
    step: "0.01",
    min: 0,
  },
  {
    key: "max_tokens",
    label: "Max tokens",
    hint: "Response tokens per message.",
    step: "1",
    min: 1,
    integer: true,
  },
  {
    key: "context_size",
    label: "Context size",
    hint: "Context window used for chats with this profile.",
    step: "1",
    min: 1,
    integer: true,
  },
];

/** Display labels for the reasoning-effort select (wire values are lowercase). */
const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
};

/** Segmented options for the reasoning-effort control, in display order. */
const REASONING_EFFORT_OPTIONS = REASONING_EFFORTS.map((effort) => ({
  value: effort,
  label: REASONING_EFFORT_LABELS[effort],
}));

/** One-click endpoint templates for the common OpenAI-compatible providers. */
interface EndpointPreset {
  id: string;
  label: string;
  url: string;
  icon: ComponentType<IconProps>;
}

const ENDPOINT_PRESETS: readonly EndpointPreset[] = [
  { id: "openai", label: "OpenAI", url: "https://api.openai.com/v1", icon: Globe },
  { id: "openrouter", label: "OpenRouter", url: "https://openrouter.ai/api/v1", icon: Globe },
  { id: "ollama", label: "Ollama", url: "http://localhost:11434/v1", icon: Server },
  { id: "lmstudio", label: "LM Studio", url: "http://localhost:1234/v1", icon: Server },
];

/** Hostnames that point at the user's own machine rather than the internet. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

/**
 * The icon a profile's endpoint earns: a local server for localhost endpoints,
 * a globe for remote ones, and an unplugged cable when no endpoint is set.
 */
function endpointIcon(baseUrl: string): ComponentType<IconProps> {
  const value = baseUrl.trim();
  if (value === "") {
    return Unplug;
  }
  try {
    const host = new URL(value).hostname.toLowerCase();
    return LOCAL_HOSTS.has(host) ? Server : Globe;
  } catch {
    return Globe;
  }
}

/** Loose endpoint identity for preset highlighting (ignores slash / `/v1`). */
const endpointKey = (value: string): string =>
  value.trim().replace(/\/+$/, "").replace(/\/v1$/i, "").toLowerCase();

/** Secondary line of a model option: display name + context length when known. */
function modelMeta(info: ModelInfo): string {
  const parts: string[] = [];
  if (info.name !== undefined && info.name !== "") {
    parts.push(info.name);
  }
  if (info.context_length != null) {
    parts.push(`${info.context_length.toLocaleString()} context`);
  }
  return parts.join(" · ");
}

/** One labeled sampler input; empty text means "leave unset". */
function SamplerField(props: {
  meta: SamplerMeta;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="field profile-sampler">
      <span className="field-label">{props.meta.label}</span>
      <input
        className="input"
        type="number"
        step={props.meta.step}
        min={props.meta.min}
        max={props.meta.max}
        placeholder="Default"
        aria-label={props.meta.label}
        value={props.value}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      />
      <span className="field-hint">{props.meta.hint}</span>
    </label>
  );
}

/**
 * Searchable model picker: the input stays free text (custom endpoints serve
 * ids the gateway never lists), while the dropdown offers the endpoint's
 * suggestions filtered as the user types. Keyboard roving lives on the input
 * itself (combobox + aria-activedescendant), so no option needs focus.
 */
function ModelPicker(props: {
  value: string;
  models: ModelInfo[] | null;
  loading: boolean;
  onChange: (value: string) => void;
}) {
  const app = useAppMotion();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();

  const query = props.value.trim().toLowerCase();
  const matches = useMemo(() => {
    const list = props.models ?? [];
    if (query === "") {
      return list;
    }
    return list.filter(
      (info) =>
        info.id.toLowerCase().includes(query) || (info.name ?? "").toLowerCase().includes(query),
    );
  }, [props.models, query]);

  // Cap rendered rows so a huge endpoint list stays snappy; typing narrows the
  // set further, so every match is still reachable without rendering thousands.
  const visible = matches.slice(0, 80);
  const active = open && visible.length > 0 ? Math.min(activeIndex, visible.length - 1) : -1;

  // Clicking anywhere outside the picker dismisses the menu.
  useEffect(() => {
    if (!open) {
      return;
    }
    const onDocMouseDown = (event: MouseEvent): void => {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [open]);

  // A changed query restarts the highlight at the top of the filtered list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `props.value` is the query-change trigger; the effect body only resets the cursor.
  useEffect(() => {
    setActiveIndex(0);
  }, [props.value]);

  const choose = (info: ModelInfo): void => {
    props.onChange(info.id);
    setOpen(false);
    inputRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (!open) {
          setOpen(true);
          setActiveIndex(0);
        } else if (visible.length > 0) {
          setActiveIndex((index) => (Math.min(index, visible.length - 1) + 1) % visible.length);
        }
        break;
      case "ArrowUp":
        event.preventDefault();
        if (!open) {
          setOpen(true);
          setActiveIndex(Math.max(0, visible.length - 1));
        } else if (visible.length > 0) {
          setActiveIndex(
            (index) => (Math.min(index, visible.length - 1) - 1 + visible.length) % visible.length,
          );
        }
        break;
      case "Enter":
        if (open && active >= 0) {
          event.preventDefault();
          const choice = visible[active];
          if (choice !== undefined) {
            choose(choice);
          }
        }
        break;
      case "Escape":
        // Only swallow Escape while the menu is open so the enclosing Modal
        // still closes on the next press (and stays in charge when it is not).
        if (open) {
          event.preventDefault();
          setOpen(false);
        }
        break;
      case "Tab":
        setOpen(false);
        break;
    }
  };

  return (
    <div className="profile-model-picker" ref={rootRef}>
      <div className="profile-model-input-wrap">
        <span className="profile-input-icon" aria-hidden="true">
          <Cpu size={16} />
        </span>
        <input
          ref={inputRef}
          id="profile-model-input"
          className="input profile-model-input"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? `${listId}-opt-${active}` : undefined}
          placeholder="Type or pick a model id"
          spellCheck={false}
          autoComplete="off"
          value={props.value}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onChange={(event) => {
            props.onChange(event.currentTarget.value);
            setOpen(true);
          }}
          onKeyDown={onKeyDown}
        />
        <ChevronDown
          size={16}
          className={cx("profile-model-caret", open && "is-open")}
          aria-hidden="true"
        />
      </div>
      <Presence>
        {open && (
          <motion.div
            key="model-menu"
            id={listId}
            className="profile-model-menu"
            role="listbox"
            variants={scaleVariants(app, 0.98)}
            initial="hidden"
            animate="visible"
            exit="exit"
          >
            {props.loading && (props.models ?? []).length === 0 ? (
              <div className="profile-model-empty">
                <span className="spinner btn-spinner" aria-hidden="true" />
                Loading models…
              </div>
            ) : visible.length > 0 ? (
              <>
                {visible.map((info, index) => {
                  const selected = info.id === props.value.trim();
                  const meta = modelMeta(info);
                  return (
                    <button
                      type="button"
                      tabIndex={-1}
                      key={info.id}
                      id={`${listId}-opt-${index}`}
                      role="option"
                      aria-selected={index === active}
                      className={cx(
                        "profile-model-option",
                        index === active && "is-active",
                        selected && "is-selected",
                      )}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => choose(info)}
                    >
                      <span className="profile-model-option-main">
                        <code className="profile-model-option-id">{info.id}</code>
                        {meta !== "" && <span className="profile-model-option-meta">{meta}</span>}
                      </span>
                      {selected && <Check size={14} aria-hidden="true" />}
                    </button>
                  );
                })}
                {matches.length > visible.length && (
                  <div className="profile-model-more">
                    Showing {visible.length} of {matches.length} — type to narrow the list.
                  </div>
                )}
              </>
            ) : (
              <div className="profile-model-empty">
                {(props.models ?? []).length === 0
                  ? "No models loaded yet — press Load models."
                  : "No models match your search."}
              </div>
            )}
          </motion.div>
        )}
      </Presence>
    </div>
  );
}

/**
 * One connection card: the whole left side is the "Use for chats" radio pick,
 * while Edit/Delete sit outside the label so they never steal the selection.
 * A Motion child so an added or deleted profile animates in/out via the
 * `<Presence>` around the list; `layout="position"` slides remaining cards up
 * when one above them leaves.
 */
function ProfileCard(props: {
  profile: Profile;
  active: boolean;
  /** Any list action is in flight — blocks switching the active profile. */
  busy: boolean;
  /** This row's own action is in flight — blocks only its Delete. */
  rowBusy: boolean;
  /** This row is the one being switched/deleted right now. */
  pending: boolean;
  onSelect: (profile: Profile) => void;
  onEdit: (profile: Profile) => void;
  onRemove: (profile: Profile) => void;
}) {
  const app = useAppMotion();
  const { profile } = props;
  const Icon = endpointIcon(profile.base_url);
  const modelText = profile.model.trim() === "" ? "No model set" : profile.model;
  const endpointText =
    profile.base_url.trim() === "" ? "No endpoint" : endpointHost(profile.base_url);
  const endpointTooltip =
    profile.base_url.trim() === ""
      ? "No endpoint set — this profile can't generate yet"
      : profile.base_url;

  return (
    <motion.div
      layout="position"
      className={cx("profile-card", props.active && "is-active")}
      variants={riseVariants(app)}
      initial="hidden"
      animate="visible"
      exit="exit"
    >
      {props.active && (
        <motion.span
          layoutId="profile-active-bar"
          className="profile-active-bar"
          aria-hidden="true"
          transition={app.reduce ? INSTANT : app.spring.snappy}
        />
      )}
      <label className={cx("profile-pick", props.active && "is-active")} data-tip="Use for chats">
        <input
          type="radio"
          name="active-profile"
          className="profile-radio"
          checked={props.active}
          disabled={props.busy}
          aria-label={`Use ${profile.name} for chats`}
          onChange={() => props.onSelect(profile)}
        />
        <span className={cx("profile-pick-mark", props.active && "is-active")} aria-hidden="true">
          {props.pending ? (
            <span className="spinner profile-pick-spinner" />
          ) : (
            <Check size={12} strokeWidth={3} />
          )}
        </span>
        <span className="profile-tile" aria-hidden="true">
          <Icon size={20} />
        </span>
        <span className="profile-card-main">
          <span className="profile-card-heading">
            <span className="profile-name">{profile.name}</span>
            {profile.is_default && (
              <span className="badge profile-default-badge">
                <Star size={11} aria-hidden="true" />
                Default
              </span>
            )}
            {props.active && (
              <span className="profile-active-pill">
                <span className="profile-active-dot" aria-hidden="true" />
                In use
              </span>
            )}
          </span>
          <span className="profile-meta">
            <code
              className={cx(
                "profile-chip",
                "profile-chip-model",
                profile.model.trim() === "" && "is-empty",
              )}
              data-tip={modelText}
            >
              <Cpu size={12} aria-hidden="true" />
              {modelText}
            </code>
            <code
              className={cx(
                "profile-chip",
                "profile-chip-endpoint",
                profile.base_url.trim() === "" && "is-warn",
              )}
              data-tip={endpointTooltip}
            >
              <Icon size={12} aria-hidden="true" />
              {endpointText}
            </code>
            {profile.has_api_key && (
              <span className="profile-chip profile-chip-key" data-tip="API key stored">
                <KeyRound size={12} aria-hidden="true" />
                Key stored
              </span>
            )}
          </span>
        </span>
      </label>
      <div className="row profile-actions">
        <button
          type="button"
          className="btn btn-icon"
          aria-label={`Edit ${profile.name}`}
          data-tip="Edit"
          onClick={() => props.onEdit(profile)}
        >
          <Pencil size={16} />
        </button>
        {!profile.is_default && (
          // Per-row, not list-wide: a delete in flight on another row must
          // not gray out this one's Delete.
          <button
            type="button"
            className="btn btn-icon btn-danger"
            aria-label={`Delete ${profile.name}`}
            data-tip="Delete"
            disabled={props.rowBusy}
            onClick={() => props.onRemove(profile)}
          >
            <Trash2 size={16} />
          </button>
        )}
      </div>
    </motion.div>
  );
}

/**
 * The modal editor's form. Rendered as a child of <Modal> so Cancel and a
 * successful save can call `useModalClose()` and let the panel's exit
 * animation play before the parent unmounts it.
 */
function ProfileEditorForm(props: { profile: Profile | null; onSaved: (saved: Profile) => void }) {
  const close = useModalClose();
  // The modal mounts per open and reads its profile exactly once: a re-render
  // from the parent must never reset the draft, so the prop is captured on
  // first render and the fields below seed their lazy initial state from it.
  const profileRef = useRef(props.profile);
  const profile = profileRef.current;
  const hasStoredKey = profile?.has_api_key === true;

  const [draft, setDraft] = useState<Draft>(() => draftFrom(profile));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);

  // --- model suggestions (auto-fetched when the modal opens) ---
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);

  const fetchModels = useCallback((): Promise<ModelInfo[]> => {
    // A saved profile lists models from its own endpoint+key; a profile being
    // created has no id yet, so fall back to the app-wide default list. A
    // custom endpoint's unsaved key can't be used here — the user may still
    // type a model id and save, then reload suggestions.
    const request = profile === null ? getModels() : getProfileModels(profile.id);
    return request.then((result) => result.models);
  }, [profile]);

  /** Fetch suggestions; the optional cancellation predicate drops stale results
   *  from a StrictMode remount or a superseded reload. */
  const loadModels = useCallback(
    (cancelled: () => boolean = () => false): Promise<void> => {
      setModelsLoading(true);
      setModelsError(null);
      return fetchModels()
        .then((list) => {
          if (!cancelled()) {
            setModels(list);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled()) {
            setModelsError(err instanceof Error ? err.message : "Failed to load models");
          }
        })
        .finally(() => {
          if (!cancelled()) {
            setModelsLoading(false);
          }
        });
    },
    [fetchModels],
  );

  useEffect(() => {
    let cancelled = false;
    void loadModels(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [loadModels]);

  const editDraft = (patch: Partial<Draft>): void => {
    setError(null);
    setDraft((current) => ({ ...current, ...patch }));
  };

  /** API-key input: a typed replacement supersedes (and hides) the clear
   *  toggle, so reset `clearApiKey` once the field holds a real value. */
  const editApiKey = (value: string): void => {
    setError(null);
    setDraft((current) => ({
      ...current,
      api_key: value,
      clearApiKey: value.trim() === "" ? current.clearApiKey : false,
    }));
  };

  const toggleClearKey = (checked: boolean): void => {
    setError(null);
    setDraft((current) => ({ ...current, clearApiKey: checked }));
  };

  const editSampler = (meta: SamplerMeta, value: string): void => {
    setError(null);
    setDraft((current) => ({
      ...current,
      samplers: { ...current.samplers, [meta.key]: value },
    }));
  };

  const typedKey = draft.api_key.trim() !== "";
  /** A stored key the user has neither replaced nor marked for clearing. */
  const storedKey = hasStoredKey && !draft.clearApiKey && !typedKey;
  /** Whether the clear toggle applies (a stored key and no typed replacement). */
  const canClearKey = hasStoredKey && !typedKey;

  const keyPlaceholder = (): string => {
    if (hasStoredKey && !typedKey) {
      return draft.clearApiKey ? "Will be cleared on save" : "•••••• (stored)";
    }
    return "sk-… (optional)";
  };

  const save = async (): Promise<void> => {
    if (saving) {
      return;
    }
    const current = draft;
    const name = current.name.trim();
    if (name === "") {
      setError("Name is required.");
      return;
    }
    // Mirror the server's endpoint rule before the round-trip so a typo shows
    // next to the form instead of as a 400 (the server would reject it too).
    const endpointIssue = endpointError(current.base_url);
    if (endpointIssue !== null) {
      setError(endpointIssue);
      return;
    }
    // A patched sampling replaces the stored object wholesale, so merge over
    // the edited profile's stored map: keys the editor doesn't expose (e.g.
    // `stream`, preset extras) pass through untouched, while the managed
    // numeric fields are set or cleared on top of it. `reasoning_effort` is
    // added by createInput/updatePatch. A new profile starts empty.
    const sampling: SamplingValues = {
      ...(profile?.sampling ?? {}),
    };
    // Empty text = unset (a stored value is dropped); anything else must be
    // a valid number in range (the hints state the ranges; the server would
    // reject them otherwise).
    for (const meta of SAMPLERS) {
      const text = current.samplers[meta.key].trim();
      if (text === "") {
        delete sampling[meta.key];
        continue;
      }
      const value = Number(text);
      const inRange =
        Number.isFinite(value) &&
        (meta.min === undefined || value >= meta.min) &&
        (meta.max === undefined || value <= meta.max) &&
        (meta.integer !== true || Number.isInteger(value));
      if (!inRange) {
        const bounds =
          meta.max === undefined ? `${meta.min} or higher` : `between ${meta.min} and ${meta.max}`;
        setError(
          `${meta.label} must be ${meta.integer === true ? "a whole number " : ""}${bounds}.`,
        );
        return;
      }
      sampling[meta.key] = value;
    }
    setSaving(true);
    setError(null);
    try {
      const saved =
        profile === null
          ? await createProfile(createInput(current, sampling))
          : await updateProfile(profile.id, updatePatch(current, sampling));
      props.onSaved(saved);
      // Route the close through Modal so its exit animation plays before the
      // parent unmounts this form.
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save profile");
    } finally {
      setSaving(false);
    }
  };

  const EndpointIcon = endpointIcon(draft.base_url);
  const activePresetKey = endpointKey(draft.base_url);

  return (
    <form
      id="profile-editor-form"
      className="stack profile-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {error !== null && (
        <p className="error-banner profile-error" role="alert">
          <CircleAlert size={16} aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}

      <section className="profile-section">
        <header className="profile-section-head">
          <span className="profile-section-icon" aria-hidden="true">
            <Cable size={16} />
          </span>
          <div className="profile-section-heading">
            <h4 className="profile-section-title">Connection</h4>
            <p className="profile-section-desc">
              Where requests go and how this connection is labeled.
            </p>
          </div>
        </header>
        <div className="profile-section-body">
          <div className="field">
            <label className="field-label" htmlFor="profile-name-input">
              Name
            </label>
            <input
              id="profile-name-input"
              className="input"
              value={draft.name}
              onChange={(event) => editDraft({ name: event.currentTarget.value })}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="profile-base-url-input">
              Endpoint URL
            </label>
            <div className="profile-input-wrap">
              <span className="profile-input-icon" aria-hidden="true">
                <EndpointIcon size={16} />
              </span>
              <input
                id="profile-base-url-input"
                className="input profile-input-with-icon"
                placeholder="https://api.openai.com/v1"
                spellCheck={false}
                autoComplete="off"
                value={draft.base_url}
                onChange={(event) => editDraft({ base_url: event.currentTarget.value })}
              />
            </div>
            <div className="profile-presets">
              <span className="profile-presets-label">Quick fill</span>
              {ENDPOINT_PRESETS.map((preset) => {
                const PresetIcon = preset.icon;
                const selected = endpointKey(preset.url) === activePresetKey;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="chip profile-preset"
                    aria-pressed={selected}
                    onClick={() => editDraft({ base_url: preset.url })}
                  >
                    <PresetIcon size={13} aria-hidden="true" />
                    {preset.label}
                  </button>
                );
              })}
            </div>
            <span className="field-hint">
              Any OpenAI-compatible base URL works (OpenAI, Ollama, LM Studio, …); it is required
              for generation.
            </span>
            {/* Empty is deliberately allowed (a runtime 400, not a save block),
                so warn without disabling Save. The banner reads as caution
                rather than a hard field error. */}
            {draft.base_url.trim() === "" && (
              <p className="warn-banner" role="note">
                <TriangleAlert size={16} aria-hidden="true" />
                No endpoint set — this profile can't generate until you add one.
              </p>
            )}
          </div>
        </div>
      </section>

      <section className="profile-section">
        <header className="profile-section-head">
          <span className="profile-section-icon" aria-hidden="true">
            <ShieldCheck size={16} />
          </span>
          <div className="profile-section-heading">
            <h4 className="profile-section-title">Authentication</h4>
            <p className="profile-section-desc">Optional bearer token sent to the endpoint.</p>
          </div>
        </header>
        <div className="profile-section-body">
          <div className="field">
            <div className="row profile-field-head">
              <label className="field-label" htmlFor="profile-api-key-input">
                API key
              </label>
              {storedKey && (
                <span className="badge profile-stored-badge">
                  <KeyRound size={12} aria-hidden="true" />
                  Stored
                </span>
              )}
            </div>
            <div className="profile-input-wrap">
              <span className="profile-input-icon" aria-hidden="true">
                <KeyRound size={16} />
              </span>
              <input
                id="profile-api-key-input"
                className="input profile-input-with-icon profile-input-with-action"
                type={showKey ? "text" : "password"}
                spellCheck={false}
                autoComplete="off"
                placeholder={keyPlaceholder()}
                value={draft.api_key}
                onChange={(event) => editApiKey(event.currentTarget.value)}
              />
              <button
                type="button"
                className="profile-input-action"
                aria-label={showKey ? "Hide API key" : "Show API key"}
                data-tip={showKey ? "Hide" : "Show"}
                onClick={() => setShowKey((current) => !current)}
              >
                {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
            <span className="field-hint">
              Sent as a Bearer token to this endpoint. Leave blank for keyless servers (Ollama, LM
              Studio).
            </span>
            {/* The stored key is write-only, so "keep it" is the absence of
                any signal — this toggle is the explicit `api_key: null`. It
                hides once a replacement is typed (which wins regardless). */}
            {canClearKey && (
              <label className="row profile-key-clear">
                <span className="switch">
                  <input
                    type="checkbox"
                    className="switch-input"
                    checked={draft.clearApiKey}
                    onChange={(event) => toggleClearKey(event.currentTarget.checked)}
                  />
                  <span className="switch-track">
                    <span className="switch-thumb" />
                  </span>
                </span>
                <span className="profile-key-clear-label">Clear stored key</span>
              </label>
            )}
          </div>
        </div>
      </section>

      <section className="profile-section">
        <header className="profile-section-head">
          <span className="profile-section-icon" aria-hidden="true">
            <Cpu size={16} />
          </span>
          <div className="profile-section-heading">
            <h4 className="profile-section-title">Model</h4>
            <p className="profile-section-desc">Pick a model from this endpoint or type any id.</p>
          </div>
        </header>
        <div className="profile-section-body">
          <div className="field">
            <div className="row profile-field-head">
              <label className="field-label" htmlFor="profile-model-input">
                Model
              </label>
              {/* Manual retry/refresh: the list auto-loads when the modal opens,
                  so this mostly matters after a failure (e.g. no auth
                  configured) or to pick up newly added endpoint models. */}
              <button
                type="button"
                className="btn profile-mini-btn"
                disabled={modelsLoading}
                onClick={() => void loadModels()}
              >
                {modelsLoading ? (
                  <span className="spinner btn-spinner" aria-hidden="true" />
                ) : (
                  <RotateCcw size={14} />
                )}
                {modelsLoading ? "Loading…" : "Load models"}
              </button>
            </div>
            <ModelPicker
              value={draft.model}
              models={models}
              loading={modelsLoading}
              onChange={(value) => editDraft({ model: value })}
            />
            {modelsError !== null && <span className="field-error">{modelsError}</span>}
            <span className="field-hint">
              Suggestions come from this profile's endpoint; any model id can be typed.
            </span>
          </div>
        </div>
      </section>

      <section className="profile-section">
        <header className="profile-section-head">
          <span className="profile-section-icon" aria-hidden="true">
            <Brain size={16} />
          </span>
          <div className="profile-section-heading">
            <h4 className="profile-section-title">Generation</h4>
            <p className="profile-section-desc">How much thinking the model may do per reply.</p>
          </div>
        </header>
        <div className="profile-section-body">
          <div className="field">
            <span className="field-label" id="profile-reasoning-effort-label">
              Reasoning effort
            </span>
            <div className="profile-effort-row">
              <Segmented
                options={REASONING_EFFORT_OPTIONS}
                value={draft.reasoningEffort}
                onChange={(value) => editDraft({ reasoningEffort: value })}
                ariaLabelledBy="profile-reasoning-effort-label"
              />
            </div>
            <span className="field-hint">
              Sent as <code>reasoning_effort</code>; Off omits it. Low is the default.
            </span>
          </div>
        </div>
      </section>

      <section className="profile-section">
        <header className="profile-section-head">
          <span className="profile-section-icon" aria-hidden="true">
            <Gauge size={16} />
          </span>
          <div className="profile-section-heading">
            <h4 className="profile-section-title">Sampling</h4>
            <p className="profile-section-desc">
              Optional overrides — empty fields use the gateway's defaults.
            </p>
          </div>
        </header>
        <div className="profile-section-body">
          <div className="profile-samplers">
            {SAMPLERS.map((meta) => (
              <SamplerField
                key={meta.key}
                meta={meta}
                value={draft.samplers[meta.key]}
                onChange={(value) => editSampler(meta, value)}
              />
            ))}
          </div>
        </div>
      </section>

      <div className="row profile-form-footer">
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? (
            <>
              <span className="spinner btn-spinner" aria-hidden="true" />
              Saving…
            </>
          ) : (
            <>
              {profile === null ? <Plus size={16} /> : <Check size={16} />}
              {profile === null ? "Create connection" : "Save changes"}
            </>
          )}
        </button>
      </div>
    </form>
  );
}

/** Modal wrapper for creating or editing one connection profile. */
function ProfileEditorModal(props: {
  profile: Profile | null;
  onClose: () => void;
  onSaved: (saved: Profile) => void;
}) {
  return (
    <Modal
      title={props.profile === null ? "New connection" : `Edit ${props.profile.name}`}
      onClose={props.onClose}
    >
      <ProfileEditorForm profile={props.profile} onSaved={props.onSaved} />
    </Modal>
  );
}

// --- module-level profiles cache ---
// Settings remounts this component whenever the user switches sections or
// revisits the page, and component-local state meant every remount flashed a
// "Loading profiles…" spinner while GET /api/profiles ran again. Following the
// module-scope atom pattern used across the ported stores, the list and the
// active id persist across mounts: a remount renders the cached rows instantly
// while the mount effect's refresh() revalidates in the background.
// `profilesLoaded` records that some fetch has ever succeeded — the "first
// load" spinner (and its loadError fallback) only applies when none has, while
// a failed background revalidate over the cache surfaces through `error` with
// the stale rows kept visible.
const profilesAtom = atom<Profile[] | null>(null);
const activeIdAtom = atom<string | null>(null);
const profilesLoadedAtom = atom(false);

/** Connection profile manager: list, active switch, and the modal editor. */
export default function ConnectionProfiles() {
  const { confirm, dialog } = useConfirmDialog();
  const profiles = useAtomValue(profilesAtom);
  const activeId = useAtomValue(activeIdAtom);

  /** Fetch failure with nothing cached — replaces the spinner until a retry
   *  succeeds. */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Errors of the list-level actions (use / delete) and of background
   *  revalidates over the cached list — the rows stay visible. */
  const [error, setError] = useState<string | null>(null);
  /** Profile id with an in-flight list action, disabling its buttons. */
  const [busyId, setBusyId] = useState<string | null>(null);
  /** Open editor: null when closed, or the profile being edited (null = new). */
  const [editorProfile, setEditorProfile] = useState<Profile | null | undefined>(undefined);

  const applyProfiles = useCallback(
    (result: { profiles: Profile[]; active_profile_id: string | null }): void => {
      appStore.set(profilesAtom, result.profiles);
      appStore.set(activeIdAtom, result.active_profile_id);
      appStore.set(profilesLoadedAtom, true);
      setLoadError(null);
      setError(null);
    },
    [],
  );

  const failLoad = useCallback((err: unknown): void => {
    const message = err instanceof Error ? err.message : "Failed to load profiles";
    if (appStore.get(profilesLoadedAtom)) {
      // The cached list is on screen (a use/delete/save refresh, or a
      // remount's background revalidate): keep the stale rows visible
      // and surface the failure next to them.
      setError(message);
    } else {
      // No fetch has ever succeeded, so the list never rendered — the
      // spinner fallback's error banner shows it.
      setLoadError(message);
    }
  }, []);

  const refresh = useCallback((): Promise<void> => {
    return listProfiles().then(applyProfiles).catch(failLoad);
  }, [applyProfiles, failLoad]);

  /** Retry after a first-load failure: clear the error and re-fetch. */
  const retry = (): void => {
    setLoadError(null);
    void refresh();
  };

  useEffect(() => {
    // One call covers both cases: with a cached list, `profiles` is already
    // non-null, so the rows render instantly (no spinner) and this fetch
    // merely revalidates in the background; without a cache (first mount,
    // or no fetch has ever succeeded) `profiles` is null and the spinner
    // flow applies. Cancellation keeps a StrictMode double mount harmless.
    let cancelled = false;
    listProfiles()
      .then((result) => {
        if (!cancelled) {
          applyProfiles(result);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          failLoad(err);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [applyProfiles, failLoad]);

  const closeEditor = (): void => {
    setEditorProfile(undefined);
  };

  const startCreate = (): void => {
    setEditorProfile(null);
  };

  const startEdit = (profile: Profile): void => {
    setEditorProfile(profile);
  };

  const handleSaved = useCallback(
    (saved: Profile): void => {
      // Patch the cached list right away so the card appears/updates before
      // the background refresh lands; the refresh then re-syncs server truth.
      const current = appStore.get(profilesAtom);
      if (current !== null) {
        const exists = current.some((profile) => profile.id === saved.id);
        appStore.set(
          profilesAtom,
          exists
            ? current.map((profile) => (profile.id === saved.id ? saved : profile))
            : [...current, saved],
        );
      }
      void refresh();
    },
    [refresh],
  );

  // Named `selectProfile`, not `useProfile`: React's rules-of-hooks lint reads
  // any `use*` call as a hook, and this runs from an onChange handler.
  const selectProfile = (profile: Profile): void => {
    if (profile.id === appStore.get(activeIdAtom) || busyId !== null) {
      return;
    }
    setBusyId(profile.id);
    setError(null);
    setActiveProfile(profile.id)
      .then(() => appStore.set(activeIdAtom, profile.id))
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : "Failed to set the active profile"),
      )
      .finally(() => setBusyId(null));
  };

  const remove = (profile: Profile): void => {
    if (busyId !== null) {
      return;
    }
    confirm({
      title: "Delete connection profile?",
      description: (
        <>
          <strong>{profile.name}</strong> and its endpoint settings will be removed. Chats using it
          fall back to the next available profile.
        </>
      ),
      confirmLabel: "Delete profile",
      tone: "danger",
      onConfirm: () => {
        setBusyId(profile.id);
        setError(null);
        deleteProfile(profile.id)
          .then(() => {
            // The server already fell back to a valid active — refetch shows it.
            return refresh();
          })
          .catch((err: unknown) =>
            setError(err instanceof Error ? err.message : "Failed to delete profile"),
          )
          .finally(() => setBusyId(null));
      },
    });
  };

  return (
    <div className="set-stack">
      <div className="profile-toolbar">
        <p className="caption muted set-intro">
          One connection profile is active for chat generation. Other tools (like Layered Summaries)
          can use a different profile.
        </p>
        {profiles !== null && profiles.length > 0 && (
          <button type="button" className="btn btn-primary profile-add-btn" onClick={startCreate}>
            <Plus size={16} />
            New connection
          </button>
        )}
      </div>

      {profiles !== null ? (
        <>
          {profiles.length > 0 ? (
            <div className="profile-list">
              {/* Presence animates a connection card in/out as the list changes;
                  keys are profile ids, so a background refresh that returns the
                  same rows does not replay anything. */}
              <Presence>
                {profiles.map((profile) => (
                  <ProfileCard
                    key={profile.id}
                    profile={profile}
                    active={profile.id === activeId}
                    // Any in-flight action blocks switching the active profile;
                    // only this row's own action disables its Delete.
                    busy={busyId !== null}
                    rowBusy={busyId === profile.id}
                    pending={busyId === profile.id}
                    onSelect={selectProfile}
                    onEdit={startEdit}
                    onRemove={remove}
                  />
                ))}
              </Presence>
            </div>
          ) : (
            <SettingsEmpty
              icon={<Cable size={36} />}
              title="No connection profiles"
              hint="Add a connection profile to point the app at a model endpoint."
              action={
                <button type="button" className="btn btn-primary" onClick={startCreate}>
                  <Plus size={16} />
                  New connection
                </button>
              }
            />
          )}
          {error && (
            <p className="error-banner profile-error" role="alert">
              <TriangleAlert size={16} aria-hidden="true" />
              <span>{error}</span>
            </p>
          )}
        </>
      ) : loadError === null ? (
        <SettingsLoading label="Loading profiles…" rows={3} />
      ) : (
        <SettingsError
          title="Couldn't load connection profiles"
          details={loadError}
          onRetry={retry}
        />
      )}
      {editorProfile !== undefined && (
        <ProfileEditorModal profile={editorProfile} onClose={closeEditor} onSaved={handleSaved} />
      )}
      {dialog}
    </div>
  );
}
