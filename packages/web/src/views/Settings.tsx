/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import MobileNavButton from "../components/MobileNavButton";
import AiGenerationPanel from "../components/settings/AiGenerationPanel";
import AppearancePanel from "../components/settings/AppearancePanel";
import ChatDisplayPanel from "../components/settings/ChatDisplayPanel";
import ConnectionProfiles from "../components/settings/ConnectionProfiles";
import MemoryStrategyPanel from "../components/settings/MemoryStrategyPanel";
import PluginsPanel from "../components/settings/PluginsPanel";
import RegexRulesPanel from "../components/settings/RegexRulesPanel";
import TrackerSettings from "../components/settings/tracker/TrackerSettings";
import {
  Cable,
  ChevronRight,
  Database,
  MessageCircle,
  Moon,
  Puzzle,
  Radar,
  Regex,
  Search,
  Sparkles,
} from "../components/ui/icons";
import { riseVariants, useAppMotion } from "../lib/motion";
import "../styles/settings.css";

// Search the section index, not the panel DOM: inactive panels may fetch data
// or start a preview timer, and collapsed controls should still be findable.
const GROUPS = [
  {
    label: "Preferences",
    sections: [
      {
        id: "appearance",
        label: "Appearance",
        icon: Moon,
        Panel: AppearancePanel,
        keywords:
          "theme dark light reading font size motion navigation sidebar position advanced accent color surface glass blur translucency interface scale",
      },
      {
        id: "chat",
        label: "Chat display",
        icon: MessageCircle,
        Panel: ChatDisplayPanel,
        keywords:
          "conversation presentation transcript bubbles column avatars timestamps history messages streaming reveal swipe gestures markdown formatting highlight colors status indicators",
      },
    ],
  },
  {
    label: "Model & context",
    sections: [
      {
        id: "connections",
        label: "Connections",
        icon: Cable,
        Panel: ConnectionProfiles,
        keywords:
          "connection profiles endpoint base url api key model sampling temperature tokens reasoning effort",
      },
      {
        id: "memory",
        label: "Memory",
        icon: Database,
        Panel: MemoryStrategyPanel,
        keywords:
          "strategy context history trim layered summaries snippets summarizer prompts strip patterns",
      },
      {
        id: "tracker",
        label: "Scene tracker",
        icon: Radar,
        Panel: TrackerSettings,
        keywords:
          "tracking snapshot generation injection schema presets templates drawer tabs prompt mechanism",
      },
    ],
  },
  {
    label: "Advanced",
    sections: [
      {
        id: "character",
        label: "AI generation",
        icon: Sparkles,
        Panel: AiGenerationPanel,
        keywords: "character description lorebook entries system prompt tokens connection profile",
      },
      {
        id: "regex",
        label: "Regex rules",
        icon: Regex,
        Panel: RegexRulesPanel,
        keywords: "regular expressions find replace text scripts import export",
      },
      {
        id: "plugins",
        label: "Plugins",
        icon: Puzzle,
        Panel: PluginsPanel,
        keywords: "extensions reload enable disable configuration",
      },
    ],
  },
];

const sections = GROUPS.flatMap((group) => group.sections);
const aliases = new Map([
  ["layout", "appearance"],
  ["profiles", "connections"],
  ["advanced", "character"],
]);

export default function Settings() {
  const { hash } = useLocation();
  const id = hash.slice(1);
  const active = sections.find((section) => section.id === (aliases.get(id) ?? id)) ?? sections[0];
  const [query, setQuery] = useState("");
  const app = useAppMotion();
  const root = useRef<HTMLElement>(null);
  const terms = query.trim().toLowerCase().split(/\s+/);
  const results = GROUPS.map(({ label, sections }) => ({
    label,
    sections: sections.filter((item) => {
      const text = `${label} ${item.label} ${item.keywords}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    }),
  })).filter((group) => group.sections.length > 0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: hash changes (including external deep links) reset the section viewport.
  useEffect(() => {
    root.current?.closest(".app-main")?.scrollTo({ top: 0 });
    setQuery("");
  }, [hash]);

  if (!active) return null;
  const { Panel, icon: Icon } = active;
  return (
    <section className="stack settings-page" ref={root}>
      <aside className="settings-index">
        <div className="page-header">
          <MobileNavButton />
          <div className="page-heading">
            <h1>Settings</h1>
          </div>
        </div>
        <label className="settings-search">
          <Search size={16} />
          <input
            type="search"
            placeholder="Find a section…"
            aria-label="Find a settings section"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <nav aria-label="Settings sections" className="settings-links">
          {results.map(({ label, sections }) => (
            <div key={label}>
              <h2>{label}</h2>
              {sections.map(({ id, label, icon: SectionIcon }) => (
                <Link
                  key={id}
                  to={`#${id}`}
                  replace
                  aria-current={active.id === id ? "page" : undefined}
                  onClick={() => setQuery("")}
                >
                  <SectionIcon size={17} />
                  {label}
                  {active.id === id && <ChevronRight size={15} />}
                </Link>
              ))}
            </div>
          ))}
          {!results.length && (
            <p role="status" className="caption">
              No matching sections
            </p>
          )}
        </nav>
      </aside>
      <motion.section
        className="settings-section"
        key={active.id}
        aria-labelledby="settings-title"
        variants={riseVariants(app, 6)}
        initial="hidden"
        animate="visible"
      >
        <header className="settings-head">
          <span className="settings-icon">
            <Icon />
          </span>
          <h2 id="settings-title">{active.label}</h2>
        </header>
        <Panel />
      </motion.section>
    </section>
  );
}
