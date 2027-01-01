/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { useAtomValue } from "jotai";
import { motion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { blobUrl } from "../../lib/api";
import { type ChatSummaryInfo, listChats } from "../../lib/api-chats";
import { mergeChatPages } from "../../lib/chat-paging";
import { cx } from "../../lib/cx";
import { INSTANT, useAppMotion } from "../../lib/motion";
import {
  chatIdAtom,
  chatsAtom,
  chatsHasMoreAtom,
  chatsLoadedAtom,
  chatsLoadingMoreAtom,
  chatsTotalAtom,
  loadMoreChats,
  openChat,
  removeChat,
} from "../../stores/chat";
import { useMobileChats } from "../../stores/mobile-chats";
import CharacterListMore from "../characters/CharacterListMore";
import MobileNavButton from "../MobileNavButton";
import { ChevronDown, MessageCircle, Search, SquarePen, Trash2 } from "../ui/icons";
import NewChatModal from "./NewChatModal";

/** How many placeholder group heads the first-load skeleton draws. Mirrors the
 *  real list's shape: one row per character, all collapsed (the default), so a
 *  head is an avatar + name + chevron toggle. */
const SKELETON_GROUPS = [0, 1, 2, 3, 4];

/** Picks a compact label for a chat's last activity: time today, date before. */
const formatUpdatedAt = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const now = new Date();
  return date.toDateString() === now.toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
};

/** One character's slice of the chat list. */
interface ChatGroup {
  character_id: string;
  character_name: string;
  character_avatar_path: string | null;
  chats: ChatSummaryInfo[];
}

/** Groups `chats` by character: groups ordered by their most recent chat
 *  activity, the chats inside a group left in the API's newest-first order.
 *  A chat itself has no name — the character is the grouping identity. */
const groupChats = (chats: ChatSummaryInfo[]): ChatGroup[] => {
  const byCharacter = new Map<string, ChatGroup>();
  for (const chat of chats) {
    let group = byCharacter.get(chat.character_id);
    if (group === undefined) {
      group = {
        character_id: chat.character_id,
        character_name: chat.character_name,
        character_avatar_path: chat.character_avatar_path,
        chats: [],
      };
      byCharacter.set(chat.character_id, group);
    }
    group.chats.push(chat);
  }
  // Newest-first input means first appearance already orders the groups.
  return [...byCharacter.values()];
};

/** How a chat is referred to in labels and confirms: the character plus the
 *  chat's last activity, since a chat has no title of its own to show. */
const chatLabel = (chat: ChatSummaryInfo): string => {
  const when = formatUpdatedAt(chat.updated_at);
  return when === "" ? `with ${chat.character_name}` : `with ${chat.character_name} from ${when}`;
};

/** Search has its own paging window: replacing chatsAtom would hide the open
 *  chat's identity and a zero-result query would unmount the sidebar itself. */
function useChatSearch(search: string, totalChats: number) {
  // Inserts/deletes change membership; ordinary message updates do not.
  const [request, setRequest] = useState<{
    search: string;
    totalChats: number;
    cursor?: string;
  }>({ search, totalChats });
  const [page, setPage] = useState<{
    items: ChatSummaryInfo[];
    total: number;
    nextCursor: string | null;
  }>();
  const [failed, setFailed] = useState(false);
  if (request.search !== search || request.totalChats !== totalChats) {
    setRequest({ search, totalChats });
    setPage(undefined);
    setFailed(false);
  }

  useEffect(() => {
    const { search, cursor } = request;
    if (!search) return;
    let stale = false;
    const timer = setTimeout(
      async () => {
        try {
          const next = await listChats({ search, cursor });
          if (stale) return;
          setPage((prior) => ({
            items: prior ? mergeChatPages(prior.items, next.items) : next.items,
            nextCursor: next.next_cursor,
            total: next.total,
          }));
        } catch {
          if (!stale) setFailed(true);
        }
      },
      cursor ? 0 : 180,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [request]);

  const loading = !failed && page?.nextCursor === request.cursor;
  return {
    page,
    failed,
    loading,
    hasMore: !failed && !!page?.nextCursor,
    loadMore: () => {
      if (page?.nextCursor && !loading) setRequest({ ...request, cursor: page.nextCursor });
    },
    retry: () => {
      setFailed(false);
      setRequest({ ...request });
    },
  };
}

/** Left column of the Chats view: chats grouped BY CHARACTER under a header
 *  carrying the character's avatar and name, with each chat reduced to a
 *  timestamp + last-message preview. Every group starts collapsed: clicking
 *  the character row opens that character's most recent chat, while the
 *  chevron expands/collapses the group's chat lines. The no-chats empty state
 *  lives one level up (the Chats view swaps the whole column out for a
 *  full-screen empty state), so an empty-but-loaded list just renders the
 *  header area. */
export default function ChatList() {
  const chats = useAtomValue(chatsAtom);
  const chatsLoaded = useAtomValue(chatsLoadedAtom);
  const chatsTotal = useAtomValue(chatsTotalAtom);
  const chatsHasMore = useAtomValue(chatsHasMoreAtom);
  const chatsLoadingMore = useAtomValue(chatsLoadingMoreAtom);
  const chatId = useAtomValue(chatIdAtom);
  const { closeChats } = useMobileChats();
  const [modalOpen, setModalOpen] = useState(false);
  // Expanded character groups (by character_id); every group starts collapsed.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // Rows should rise in only when this mount began with a skeleton phase —
  // i.e. it mounted before the store had ever settled a fetch. A cached
  // revisit starts with chatsLoaded already true, so its rows render
  // statically: no entrance-animation replay on revisits or updates. The state
  // captures the settled flag once, at setup — later flips of the store flag
  // must not retro-activate the animation.
  const [animate] = useState(() => !chatsLoaded);
  const app = useAppMotion();

  const [query, setQuery] = useState("");
  const search = query.trim();
  const results = useChatSearch(search, chatsTotal);
  const rows = useMemo(() => {
    if (!search) return chats;
    // Overlay live edits on the search window without throwing away later pages.
    const live = new Map(chats.map((chat) => [chat.id, chat]));
    return results.page?.items
      .map((hit) => {
        const row = live.get(hit.id);
        return row && row.updated_at >= hit.updated_at ? row : hit;
      })
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }, [search, chats, results.page]);
  const groups = useMemo(() => groupChats(rows ?? []), [rows]);

  const isExpanded = (characterId: string): boolean => expanded.has(characterId);

  /** Opens a chat and dismisses the mobile slide-over so the conversation is
   *  visible (the atom drives only the ≤760px drawer CSS, so this is a
   *  no-op on desktop). */
  const handleOpenChat = (chat: ChatSummaryInfo): void => {
    openChat(chat.id, chat);
    closeChats();
  };

  const toggleGroup = (characterId: string): void => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(characterId)) {
        next.delete(characterId);
      } else {
        next.add(characterId);
      }
      return next;
    });
  };

  return (
    <section className="chats-list" aria-label="Chats">
      <nav className="chat-history" aria-label="Chat history">
        {/* listChats already orders chats by newest activity; groupChats
            orders the character groups the same way. */}
        {/* Skeletons show only while the very first app-wide fetch is in
            flight — the Chats view's mount refresh is the single initial
            load, and the store's settled flag survives route remounts, so
            revisits render the list at once. */}
        {chatsLoaded ? (
          <>
            <div className="chat-history-head">
              <MobileNavButton />
              <span className="chat-history-caption">Recent</span>
              <span className="chat-history-spacer" />
              <motion.button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label="Start a new chat"
                data-tip="New chat"
                whileTap={app.reduce ? undefined : { scale: 0.92 }}
                onClick={() => setModalOpen(true)}
              >
                <SquarePen size={15} />
              </motion.button>
            </div>
            <div className="search-field">
              <span className="search-icon" aria-hidden="true">
                <Search size={16} />
              </span>
              <input
                className="input"
                type="search"
                placeholder="Search by character…"
                aria-label="Search recent chats by character name"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            </div>
            {search && results.failed ? (
              <button className="btn btn-ghost" type="button" onClick={results.retry}>
                Search failed. Retry
              </button>
            ) : rows === undefined ? (
              <span className="caption muted" role="status">
                Searching…
              </span>
            ) : groups.length === 0 ? (
              // Loaded-but-empty list: the app's standard empty-state
              // vocabulary (icon + title + hint) instead of a bare caption.
              <motion.div
                className="empty-state chat-history-empty"
                initial={app.reduce ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={app.reduce ? INSTANT : app.transition}
              >
                <span className="empty-state-icon" aria-hidden="true">
                  <MessageCircle size={22} strokeWidth={1.5} />
                </span>
                <span className="empty-state-title" role="status">
                  {search ? "No matching chats" : "No chats yet"}
                </span>
                <span className="empty-state-hint">
                  {search ? "Try another character name." : "The pen above starts one."}
                </span>
              </motion.div>
            ) : null}
            {groups.map((group) => {
              const avatarUrl = blobUrl(group.character_avatar_path);
              const expanded = isExpanded(group.character_id);
              return (
                <div className="chat-group" key={group.character_id}>
                  <div className="chat-group-head">
                    <motion.button
                      type="button"
                      className="chat-group-open"
                      aria-label={`Open most recent chat with ${group.character_name}`}
                      whileTap={app.reduce ? undefined : { scale: 0.99 }}
                      onClick={() => {
                        const latest = group.chats[0];
                        if (latest !== undefined) {
                          handleOpenChat(latest);
                        }
                      }}
                    >
                      <span className="chat-group-avatar" aria-hidden="true">
                        {avatarUrl ? (
                          <img className="avatar-image" src={avatarUrl} alt="" loading="lazy" />
                        ) : (
                          group.character_name.slice(0, 1)
                        )}
                      </span>
                      <span className="chat-group-name">{group.character_name}</span>
                    </motion.button>
                    <motion.button
                      type="button"
                      className="chat-group-toggle"
                      aria-expanded={expanded}
                      aria-controls={`chat-group-items-${group.character_id}`}
                      aria-label={
                        expanded
                          ? `${group.character_name}: collapse chats`
                          : `${group.character_name}: expand chats`
                      }
                      whileTap={app.reduce ? undefined : { scale: 0.9 }}
                      onClick={() => toggleGroup(group.character_id)}
                    >
                      <span className="chat-group-chevron" aria-hidden="true">
                        <ChevronDown size={14} />
                      </span>
                    </motion.button>
                  </div>
                  {/* Disclosure entrance: a group mounts its rows on expand,
                      so the wrapper rises while the chevron rotates (CSS). */}
                  {expanded && (
                    <motion.div
                      className="chat-group-items"
                      id={`chat-group-items-${group.character_id}`}
                      initial={app.reduce ? false : { opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={
                        app.reduce ? INSTANT : { ...app.transition, duration: app.duration.fast }
                      }
                    >
                      {group.chats.map((chat, index) => (
                        // Rows rise only for a fresh visit that began with the
                        // skeleton (`animate`), never for a send-triggered
                        // refresh — same contract the CSS class carried.
                        <motion.div
                          className={cx("chat-item", chat.id === chatId && "chat-item-active")}
                          key={chat.id}
                          initial={animate && !app.reduce ? { opacity: 0, y: 8 } : false}
                          animate={{ opacity: 1, y: 0 }}
                          transition={
                            animate && !app.reduce
                              ? { ...app.transition, delay: Math.min(index, 9) * 0.06 }
                              : INSTANT
                          }
                        >
                          <motion.button
                            type="button"
                            className="chat-item-btn"
                            aria-label={`Open chat ${chatLabel(chat)}`}
                            whileTap={app.reduce ? undefined : { scale: 0.99 }}
                            onClick={() => handleOpenChat(chat)}
                          >
                            <span className="chat-item-preview">
                              {chat.last_preview ?? "No messages yet"}
                            </span>
                            <span className="chat-item-time">
                              {formatUpdatedAt(chat.updated_at)}
                            </span>
                          </motion.button>
                          <button
                            type="button"
                            className="chat-item-delete"
                            aria-label={`Delete chat ${chatLabel(chat)}`}
                            data-tip="Delete chat"
                            onClick={() => {
                              if (window.confirm(`Delete chat ${chatLabel(chat)}?`)) {
                                removeChat(chat.id);
                              }
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                        </motion.div>
                      ))}
                    </motion.div>
                  )}
                </div>
              );
            })}
            {/* Pagination footer below the groups: an IntersectionObserver
                sentinel (auto-load on scroll) plus an explicit button and a
                "Showing X of Y" caption. `loaded` is the displayed row count
                (the caption clamps to total itself); the pager's own cursor is
                tracked separately in the store. */}
            {groups.length > 0 ? (
              <CharacterListMore
                loaded={rows?.length ?? 0}
                total={results.page?.total ?? chatsTotal}
                loadingMore={search ? results.loading : chatsLoadingMore}
                hasMore={search ? results.hasMore : chatsHasMore}
                onLoadMore={search ? results.loadMore : loadMoreChats}
                sentinel
              />
            ) : null}
          </>
        ) : (
          <div className="stack" aria-hidden="true">
            {SKELETON_GROUPS.map((row) => (
              <div className="chat-group" key={row}>
                <div className="chat-group-head chat-group-head-skeleton">
                  <span className="skeleton chat-group-avatar" />
                  <span className="skeleton sk-line" style={{ flex: 1 }} />
                  <span className="skeleton chat-skeleton-toggle" />
                </div>
              </div>
            ))}
          </div>
        )}
      </nav>

      {modalOpen && <NewChatModal onClose={() => setModalOpen(false)} />}
    </section>
  );
}
