/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { useInView } from "motion/react";
import { useRef, useState } from "react";
import { useAppMotion } from "../../lib/motion";
import { BookMarked, Check, KeyRound, Layers, Moon, RotateCcw, Sparkles, Star } from "../ui/icons";

const story = [
  { day: 7, icon: KeyRound, text: "Key stolen" },
  { day: 10, icon: Star, text: "Oath sworn" },
  { day: 12, icon: Moon, text: "Night falls" },
];

const demos = {
  trim: {
    title: "Making room",
    icon: Check,
    result: "Two oldest messages left out",
    caption:
      "When space runs out, Trim drops the oldest messages from the AI’s context first. They stay in your chat.",
  },
  summaries: {
    title: "Folding memories",
    icon: Layers,
    result: "Recap: Mira stole the key and swore to return by nightfall.",
    caption:
      "Older messages become short summaries. When a layer fills up, its oldest summaries merge into one recap. Recent messages stay word for word.",
  },
  chronicle: {
    title: "Following a clue",
    icon: BookMarked,
    result: "5 days ago · Mira stole the silver key.",
    caption:
      "Chronicle keeps a running recap and dates events in story time. Asking about the key brings back the theft and Mira’s character notes.",
  },
};

export default function MemoryDemo({ strategy }: { strategy: keyof typeof demos }) {
  const { title, icon: Icon, result, caption } = demos[strategy];
  const { reduce } = useAppMotion();
  const stage = useRef<HTMLDivElement>(null);
  const visible = useInView(stage, { amount: 0.4, once: true });
  const [run, setRun] = useState(0);

  return (
    <div className="memory-demo">
      <div className="memory-demo-stage" ref={stage} data-playing={visible && !reduce}>
        <div className="memory-demo-head">
          <strong>
            <Sparkles size={16} aria-hidden="true" />
            {title}
          </strong>
          {!reduce && (
            <button type="button" className="btn btn-ghost" onClick={() => setRun((n) => n + 1)}>
              <RotateCcw size={14} aria-hidden="true" /> Replay
            </button>
          )}
        </div>
        {/* Remount only the illustration on replay, leaving keyboard focus on the button. */}
        <div key={run} className="memory-scene" data-strategy={strategy} aria-hidden="true">
          <div className="memory-story">
            {story.map(({ day, icon: BeatIcon, text }) => (
              <div className="memory-beat" key={day}>
                <span className="memory-symbol">
                  <BeatIcon size={19} />
                </span>
                {strategy === "chronicle" && <small>Day {day}</small>}
                <span>{text}</span>
              </div>
            ))}
          </div>
          <div className="memory-question">Where’s the silver key?</div>
          <div className="memory-result">
            <Icon size={17} />
            <span>{result}</span>
            {strategy === "trim" && <span className="memory-meter" />}
          </div>
        </div>
      </div>
      <p className="caption muted">{caption}</p>
    </div>
  );
}
