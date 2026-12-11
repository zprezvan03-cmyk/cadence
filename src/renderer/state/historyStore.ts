/**
 * Persistent listening history. Written for Cadence.
 *
 * A row is added exactly once per genuine play start (see playerStore), never on pause/resume,
 * seeking or metadata updates. Entries are self-contained snapshots, so a track that was later
 * removed from the library still renders — playing it again is handled gracefully.
 * History lives in the same SQLite library database as the library itself, so it survives
 * restarts without a new dependency.
 *
 * The store is the single source of truth for both the History tab and the homepage's Recently
 * Played section. It loads from persistent storage on first access (via bootstrap and view mounts)
 * and retries if the bridge is not yet ready, so history is never lost across restarts.
 */

import { create } from "zustand";
import { bridge, hasBridge } from "./bridge";
import {
  historyPayloadFromLocalTrack,
  historyPayloadFromMediaItem,
  trackSourceKey,
} from "../../shared/media";
import type { HistoryCursor, HistoryEntry, HistoryPage, HistoryPayload, MediaItem, Track } from "../../shared/types";

/** Client ids for optimistic entries predate the server-assigned row id. */
let nextClientId = -1;

function trackPayload(track: Track): HistoryPayload {
  return historyPayloadFromLocalTrack(track);
}

function entryKey(entry: HistoryEntry): string {
  return `${trackSourceKey(entry.source)}|${entry.playedAt}`;
}

interface HistoryState {
  entries: HistoryEntry[];
  loading: boolean;
  error: string | null;
  /** True once the initial load from persistent storage has been attempted at least once. */
  loaded: boolean;
  hasMore: boolean;
  cursor: HistoryCursor | null;
  load: (attempt?: number) => Promise<void>;
  loadMore: () => Promise<void>;
  loadAll: () => Promise<void>;
  loadThrough: (cutoff: number) => Promise<void>;
  /** Record a genuine play start. Safe to call more than once per session — call sites are
   *  guarded in playerStore so a session only ever adds one row per track start. */
  add: (track: Track) => Promise<void>;
  /** Record a remote play only after the official player has actually reported PLAYING. */
  addRemote: (item: MediaItem) => Promise<void>;
  clear: () => Promise<void>;
}

/** Maximum load attempts before giving up on restoring persisted history. */
const MAX_LOAD_ATTEMPTS = 3;
/** Base delay between load retries, in ms. */
const LOAD_RETRY_DELAY_MS = 400;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchHistoryPage(cursor?: HistoryCursor | null): Promise<HistoryPage> {
  const page = bridge.history.page;
  if (typeof page === "function") return page(cursor ?? undefined, 250);
  if (cursor) return { entries: [], nextCursor: null };
  return { entries: await bridge.history.list(), nextCursor: null };
}

function mergeHistoryEntries(existing: HistoryEntry[], incoming: HistoryEntry[]): HistoryEntry[] {
  const known = new Set(existing.map(entryKey));
  return [
    ...existing,
    ...incoming.filter(entry => !known.has(entryKey(entry))),
  ].sort((a, b) => b.playedAt - a.playedAt || b.id - a.id);
}

export const useHistory = create<HistoryState>((set, get) => ({
  entries: [],
  loading: false,
  error: null,
  loaded: false,
  hasMore: false,
  cursor: null,

  load: async (attempt = 1) => {
    // Idempotent: once the first page has loaded, subsequent calls do not restart the snapshot.
    if (get().loaded) return;
    if (get().loading) {
      while (get().loading) await sleep(10);
      if (get().loaded) return;
    }

    if (!hasBridge()) {
      if (attempt <= MAX_LOAD_ATTEMPTS) {
        await sleep(LOAD_RETRY_DELAY_MS * attempt);
        return void get().load(attempt + 1);
      }
      console.error("[Cadence] History bridge unavailable; persisted history could not be restored.");
      set({ loaded: true, loading: false });
      return;
    }

    set({ loading: true, error: null });
    try {
      const page = await fetchHistoryPage();
      set(state => ({
        entries: mergeHistoryEntries(state.entries, page.entries),
        cursor: page.nextCursor,
        hasMore: page.nextCursor !== null,
        loading: false,
        loaded: true,
      }));
    } catch (error) {
      set({ loading: false });
      if (attempt <= MAX_LOAD_ATTEMPTS) {
        await sleep(LOAD_RETRY_DELAY_MS * attempt);
        return void get().load(attempt + 1);
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cadence] Failed to restore listening history:", error);
      set({ error: message, loaded: true });
    }
  },

  loadMore: async () => {
    if (get().loading) {
      while (get().loading) await sleep(10);
    }
    if (!get().loaded) await get().load();
    const cursor = get().cursor;
    if (!get().hasMore || !cursor || !hasBridge()) return;

    set({ loading: true, error: null });
    try {
      const page = await fetchHistoryPage(cursor);
      if (get().cursor !== cursor) {
        set({ loading: false });
        return;
      }
      if (page.nextCursor &&
          page.nextCursor.maxId === cursor.maxId &&
          page.nextCursor.playedAt === cursor.playedAt &&
          page.nextCursor.id === cursor.id) {
        throw new Error("History pagination cursor did not advance");
      }
      set(state => ({
        entries: mergeHistoryEntries(state.entries, page.entries),
        cursor: page.nextCursor,
        hasMore: page.nextCursor !== null,
        loading: false,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cadence] Failed to load older history:", error);
      set({ loading: false, error: message });
    }
  },

  loadAll: async () => {
    await get().load();
    while (get().hasMore) {
      const before = get().cursor;
      await get().loadMore();
      const after = get().cursor;
      if (
        get().error ||
        (before && after && before.maxId === after.maxId && before.playedAt === after.playedAt && before.id === after.id)
      ) break;
    }
  },

  loadThrough: async cutoff => {
    await get().load();
    while (get().hasMore) {
      const oldestLoadedAt = get().entries.at(-1)?.playedAt;
      if (oldestLoadedAt !== undefined && oldestLoadedAt < cutoff) break;
      const before = get().cursor;
      await get().loadMore();
      const after = get().cursor;
      if (
        get().error ||
        (before && after && before.maxId === after.maxId && before.playedAt === after.playedAt && before.id === after.id)
      ) break;
    }
  },

  add: async track => {
    const payload = trackPayload(track);
    const entry: HistoryEntry = {
      id: nextClientId--,
      source: payload.source,
      playedAt: Date.now(),
      payload,
    };
    set(state => ({ entries: [entry, ...state.entries] }));
    if (!hasBridge()) return;
    // Fire and forget: playback must never wait on disk I/O. A failure is logged, not surfaced,
    // because the listen already happened and the optimistic row is already on screen.
    try {
      await bridge.history.add({
        source: entry.source,
        playedAt: entry.playedAt,
        payload,
      });
    } catch (error) {
      console.error("[Cadence] Failed to persist listening history:", error);
    }
  },

  addRemote: async item => {
    const payload = historyPayloadFromMediaItem(item);
    if (!payload || payload.source.kind === "local") return;
    const entry: HistoryEntry = {
      id: nextClientId--,
      source: payload.source,
      playedAt: Date.now(),
      payload,
    };
    set(state => ({ entries: [entry, ...state.entries] }));
    if (!hasBridge()) return;
    try {
      await bridge.history.add({
        source: entry.source,
        playedAt: entry.playedAt,
        payload,
      });
    } catch (error) {
      console.error("[Cadence] Failed to persist remote listening history:", error);
    }
  },

  clear: async () => {
    if (!hasBridge()) {
      // No bridge: clear locally only; persisted entries survive and will be restored on reload.
      set({ entries: [], cursor: null, hasMore: false, error: null });
      return;
    }
    try {
      await bridge.history.clear();
      // Only clear local state after the server reports success, so a failed delete never
      // destroys data that can't be recovered.
      set({ entries: [], cursor: null, hasMore: false, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Cadence] Failed to clear listening history:", error);
      set({ error: message });
    }
  },
}));
