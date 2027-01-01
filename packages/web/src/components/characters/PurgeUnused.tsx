/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { motion } from "motion/react";
import type { ReactElement } from "react";
import { useState } from "react";
import { purgeCharacters } from "../../lib/api-characters";
import { fadeVariants, useAppMotion } from "../../lib/motion";
import { Check, TriangleAlert } from "../ui/icons";
import Modal, { useModalClose } from "../ui/Modal";
import { Presence } from "../ui/presence";
import "../../styles/characters.css";

interface PurgeProps {
  onClose: () => void;
  onChanged: () => void;
}

/**
 * Purge dialog footer. Cancel/Done route through `useModalClose()` — extracted
 * into a child of <Modal> so the hook has a provider to resolve and the panel's
 * exit animation plays before the parent unmounts it.
 */
function PurgeFooter(props: {
  deleted: number | null;
  busy: boolean;
  onPurge: () => void;
}): ReactElement {
  const close = useModalClose();
  return (
    <div className="form-footer">
      <button type="button" className="btn" onClick={close}>
        {props.deleted === null ? "Cancel" : "Done"}
      </button>
      {props.deleted === null && (
        <button
          type="button"
          className="btn btn-danger"
          disabled={props.busy}
          onClick={props.onPurge}
        >
          {props.busy ? (
            <span className="spinner" aria-hidden="true" />
          ) : (
            <TriangleAlert size={16} />
          )}
          {props.busy ? "Purging…" : "Purge"}
        </button>
      )}
    </div>
  );
}

/** Modal that deletes every chat-less character after an explicit confirm. */
export default function PurgeUnused(props: PurgeProps) {
  const app = useAppMotion();
  const [deleted, setDeleted] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const purge = (): void => {
    setBusy(true);
    setError(null);
    purgeCharacters()
      .then((result) => {
        setDeleted(result.deleted_ids.length);
        props.onChanged();
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "Purge failed");
      })
      .finally(() => setBusy(false));
  };

  return (
    <Modal title="Purge unused characters" onClose={props.onClose}>
      <div className="stack char-purge">
        <Presence mode="wait">
          <motion.div
            key={deleted === null ? "confirm" : "result"}
            className={deleted === null ? "purge-warning" : "purge-warning is-complete"}
            variants={fadeVariants(app)}
            initial="hidden"
            animate="visible"
            exit="exit"
          >
            <span className="purge-warning-icon" aria-hidden="true">
              {deleted === null ? <TriangleAlert size={22} /> : <Check size={22} />}
            </span>
            {deleted === null ? (
              <div className="char-purge-copy">
                <p className="purge-warning-title">Delete all characters with no chats?</p>
                <p className="caption muted">
                  This permanently deletes their gallery images and imported card data.
                </p>
                <strong className="caption">This cannot be undone.</strong>
              </div>
            ) : (
              <p className="purge-warning-title" role="status">
                {deleted === 0
                  ? "No unused characters found."
                  : `Deleted ${deleted} ${deleted === 1 ? "character" : "characters"}.`}
              </p>
            )}
          </motion.div>
        </Presence>
        {error !== null && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        <PurgeFooter deleted={deleted} busy={busy} onPurge={purge} />
      </div>
    </Modal>
  );
}
