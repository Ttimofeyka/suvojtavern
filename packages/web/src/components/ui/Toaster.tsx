/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

/*
 * Toaster — the single global notification surface.
 *
 * Rendered through a portal into <body> and fixed above the interface
 * (--z-toast), so notifications never enter any view's layout flow. Each toast
 * auto-dismisses after its notice duration, pauses while hovered or focused,
 * and has an explicit close button.
 */

import { useAtomValue } from "jotai";
import { motion } from "motion/react";
import type { ComponentType } from "react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../lib/cx";
import type { AppMotion } from "../../lib/motion";
import { INSTANT, useAppMotion } from "../../lib/motion";
import type { Notice, NoticeKind } from "../../stores/notifications";
import { dismissNotice, noticesAtom } from "../../stores/notifications";
import type { IconProps } from "./icons";
import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from "./icons";
import { Presence } from "./presence";
import "../../styles/notifications.css";

const META: Record<NoticeKind, { label: string; icon: ComponentType<IconProps> }> = {
  error: { label: "Error", icon: CircleAlert },
  warning: { label: "Warning", icon: TriangleAlert },
  info: { label: "Notice", icon: Info },
  success: { label: "Success", icon: CircleCheck },
};

function toastVariants(app: AppMotion) {
  return {
    hidden: { opacity: 0, y: -10, scale: 0.98 },
    visible: {
      opacity: 1,
      y: 0,
      scale: 1,
      transition: app.reduce ? INSTANT : app.spring.soft,
    },
    exit: {
      opacity: 0,
      y: -6,
      scale: 0.98,
      transition: app.reduce ? INSTANT : { ...app.transition, duration: app.duration.fast },
    },
  };
}

function ToastItem({ notice, app }: { notice: Notice; app: AppMotion }) {
  const meta = META[notice.kind];
  const Icon = meta.icon;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  // Counts down the auto-dismiss timer and keeps the remaining budget across
  // pauses, so hovering near the end does not restart the full delay.
  const remainingRef = useRef(notice.duration);

  useEffect(() => {
    if (paused) {
      return;
    }
    const startedAt = Date.now();
    const timer = window.setTimeout(() => dismissNotice(notice.id), remainingRef.current);
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAt));
    };
  }, [paused, notice.id]);

  return (
    <motion.div
      className={cx("toast", `toast-${notice.kind}`)}
      role={notice.kind === "error" ? "alert" : "status"}
      aria-atomic="true"
      variants={toastVariants(app)}
      initial="hidden"
      animate="visible"
      exit="exit"
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") {
          setHovered(true);
        }
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (
          !(
            event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
          )
        ) {
          setFocused(false);
        }
      }}
    >
      <span className="toast-icon" aria-hidden="true">
        <Icon size={16} />
      </span>
      <div className="toast-body">
        <span className="toast-kind">{meta.label}</span>
        <span className="toast-message">{notice.message}</span>
      </div>
      <button
        type="button"
        className="toast-close"
        aria-label={`Dismiss ${meta.label.toLowerCase()}`}
        onClick={() => dismissNotice(notice.id)}
      >
        <X size={14} />
      </button>
    </motion.div>
  );
}

export default function Toaster() {
  const notices = useAtomValue(noticesAtom);
  const app = useAppMotion();

  return createPortal(
    <div className="toaster">
      <Presence initial>
        {notices.map((notice) => (
          <ToastItem key={notice.id} notice={notice} app={app} />
        ))}
      </Presence>
    </div>,
    document.body,
  );
}
