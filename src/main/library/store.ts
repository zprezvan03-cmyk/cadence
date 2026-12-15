/**
 * Cadence library database (Node `node:sqlite` + JSON document adapter over `LibraryStoreCore`).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  emptyDatabase,
  LibraryStoreCore,
  type DatabaseShape,
  type LibraryPersistenceAdapter,
  type NewTrack,
  type PlaylistRow,
  type StoredTrack,
} from "./storeCore";
import type {
  HistoryCursor,
  HistoryEntry,
  HistoryPage,
  HistoryPayload,
  RemoteHistoryPayload,
  TrackSource,
} from "../../shared/types";
import type { TrackIntelligenceRecord } from "../../shared/smartShuffle";

/** Batch size used by cursor-based history reads; this is not a retention cap. */
export const HISTORY_PAGE_SIZE = 250;

function historySourceFromColumns(
  sourceKind: string,
  trackId: number | null,
  remoteId: string | null,
  canonicalUrl: string | null
): TrackSource | null {
  if (sourceKind === "local" && typeof trackId === "number") {
    return { kind: "local", trackId };
  }
  if ((sourceKind === "youtube" || sourceKind === "youtube-music") && remoteId) {
    return {
      kind: sourceKind,
      remoteId,
      canonicalUrl:
        canonicalUrl ??
        (sourceKind === "youtube-music"
          ? `https://music.youtube.com/watch?v=${encodeURIComponent(remoteId)}`
          : `https://www.youtube.com/watch?v=${encodeURIComponent(remoteId)}`),
    };
  }
  return null;
}

function normalizeHistoryPayload(
  raw: HistoryPayload & { trackId?: number; path?: string },
  source: TrackSource,
  playedAt: number
): HistoryPayload {
  if (source.kind === "local") {
    return {
      source,
      trackId: source.trackId,
      path: raw.path ?? "",
      title: raw.title ?? "",
      artist: raw.artist ?? "",
      albumArtist: raw.albumArtist ?? raw.artist ?? "",
      album: raw.album ?? "",
      artworkUrl: raw.artworkUrl ?? null,
      duration: raw.duration ?? 0,
      fetchedAt: raw.fetchedAt,
    };
  }
  const remote: RemoteHistoryPayload | null =
    raw.source && raw.source.kind !== "local" ? (raw as RemoteHistoryPayload) : null;
  return {
    source,
    title: raw.title ?? "",
    artist: raw.artist ?? "",
    albumArtist: raw.albumArtist ?? raw.artist ?? "",
    album: raw.album ?? "",
    artworkUrl: raw.artworkUrl ?? null,
    duration: raw.duration ?? 0,
    channelId: remote?.channelId ?? null,
    channelTitle: remote?.channelTitle ?? null,
    canonicalUrl: source.canonicalUrl,
    playbackMechanism: "remote-provider",
    fetchedAt: remote?.fetchedAt ?? playedAt,
  };
}

type HistoryDbRow = {
  id: number;
  source_kind: string;
  track_id: number | null;
  remote_id: string | null;
  canonical_url: string | null;
  played_at: number;
  payload: string;
};

function decodeHistoryRows(rows: HistoryDbRow[]): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  for (const row of rows) {
    try {
      const source = historySourceFromColumns(
        row.source_kind,
        row.track_id,
        row.remote_id,
        row.canonical_url
      );
      if (!source) continue;
      const rawPayload = JSON.parse(row.payload) as HistoryPayload & {
        trackId?: number;
        path?: string;
      };
      entries.push({
        id: row.id,
        source,
        playedAt: row.played_at,
        payload: normalizeHistoryPayload(rawPayload, source, row.played_at),
      });
    } catch {
      // One corrupt payload must not blank the rest of the history.
    }
  }
  return entries;
}

function readHistoryJsonLines(path: string): HistoryEntry[] {
  if (!existsSync(path)) return [];
  const entries: HistoryEntry[] = [];
  try {
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line) as HistoryEntry;
        if (
          Number.isSafeInteger(value.id) &&
          Number.isFinite(value.playedAt) &&
          value.source &&
          value.payload &&
          (value.source.kind === "local" || value.source.kind === "youtube" || value.source.kind === "youtube-music")
        ) entries.push(value);
      } catch {
        // Skip a malformed line without discarding adjacent valid plays.
      }
    }
  } catch (error) {
    console.error("[Cadence] Failed to read JSON history:", error);
  }
  return entries.sort((a, b) => b.playedAt - a.playedAt || b.id - a.id);
}

export type { StoredTrack, NewTrack };

type SqliteDatabase = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
  close(): void;
};

function loadInitialSqlite(sqlite: SqliteDatabase): DatabaseShape {
  try {
    const trackRows = sqlite.prepare("SELECT payload FROM tracks").all() as { payload: string }[];
    const playlistRows = sqlite.prepare("SELECT payload FROM playlists").all() as { payload: string }[];
    const lyricRows = sqlite.prepare("SELECT track_id, payload FROM lyrics").all() as {
      track_id: number;
      payload: string;
    }[];
    const folderRows = sqlite.prepare("SELECT path FROM folders").all() as { path: string }[];
    const metaRows = sqlite.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[];

    const data: DatabaseShape = emptyDatabase();
    for (const row of trackRows) {
      try {
        data.tracks.push(JSON.parse(row.payload) as StoredTrack);
      } catch {
        /* skip corrupt row */
      }
    }
    for (const row of playlistRows) {
      try {
        data.playlists.push(JSON.parse(row.payload) as PlaylistRow);
      } catch {
        /* skip */
      }
    }
    for (const row of lyricRows) {
      try {
        data.lyrics[String(row.track_id)] = JSON.parse(row.payload) as { text: string; kind: string };
      } catch {
        /* skip */
      }
    }
    data.folders = folderRows.map(row => row.path);
    const next = metaRows.find(row => row.key === "nextPlaylistId");
    data.nextPlaylistId = next ? Number(next.value) || 1 : 1;
    return data;
  } catch (error) {
    console.error("[Cadence] Failed to read SQLite library, starting empty:", error);
    return emptyDatabase();
  }
}

function loadInitialJson(jsonPath: string): DatabaseShape {
  if (!existsSync(jsonPath)) return emptyDatabase();
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as Partial<DatabaseShape>;
    return {
      tracks: parsed.tracks ?? [],
      lyrics: parsed.lyrics ?? {},
      playlists: parsed.playlists ?? [],
      folders: parsed.folders ?? [],
      nextPlaylistId: parsed.nextPlaylistId ?? 1,
    };
  } catch (error) {
    console.error("[Cadence] Failed to read JSON library, starting empty:", error);
    return emptyDatabase();
  }
}

export class LibraryStore extends LibraryStoreCore {
  /** Live SQLite handle for history writes (null on the JSON fallback engine). */
  private sqliteDb: SqliteDatabase | null = null;
  /** History rows loaded from/appended to the durable JSON fallback when SQLite is unavailable. */
  private memoryHistory: HistoryEntry[] = [];
  private historyJsonLinesPath = "";
  /** Session-only intelligence map when SQLite is unavailable (JSON fallback engine). */
  private memoryIntelligence = new Map<string, TrackIntelligenceRecord>();

  constructor(
    dbPath: string,
    artworkDirectory: string,
    mediaUrl: (path: string, isArtwork?: boolean) => string,
    options: { disableSqlite?: boolean } = {}
  ) {
    mkdirSync(artworkDirectory, { recursive: true });
    mkdirSync(dirname(dbPath), { recursive: true });
    const jsonPath = join(dirname(dbPath), "library.json");

    let sqlite: SqliteDatabase | null = null;
    if (!options.disableSqlite) {
      try {
        const sqliteModule = process.getBuiltinModule?.("node:sqlite") as
          | { DatabaseSync: new (path: string) => SqliteDatabase }
          | undefined;
        if (sqliteModule?.DatabaseSync) {
          sqlite = new sqliteModule.DatabaseSync(dbPath);
          sqlite.exec("PRAGMA journal_mode = WAL;");
          sqlite.exec(`
            CREATE TABLE IF NOT EXISTS tracks (
              id INTEGER PRIMARY KEY,
              path TEXT NOT NULL UNIQUE,
              payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS lyrics (
              track_id INTEGER PRIMARY KEY,
              payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS playlists (
              id INTEGER PRIMARY KEY,
              payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS folders (
              path TEXT PRIMARY KEY
            );
            CREATE TABLE IF NOT EXISTS meta (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS listening_history (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              source_kind TEXT NOT NULL DEFAULT 'local',
              track_id INTEGER,
              remote_id TEXT,
              canonical_url TEXT,
              played_at INTEGER NOT NULL,
              payload TEXT NOT NULL,
              CHECK (
                (source_kind = 'local' AND track_id IS NOT NULL AND remote_id IS NULL)
                OR
                (source_kind IN ('youtube', 'youtube-music') AND track_id IS NULL AND remote_id IS NOT NULL)
              )
            );
            CREATE INDEX IF NOT EXISTS idx_listening_history_played_at
              ON listening_history(played_at DESC, id DESC);
            CREATE TABLE IF NOT EXISTS track_intelligence (
              recording_key TEXT PRIMARY KEY,
              track_id INTEGER,
              artist TEXT NOT NULL,
              title TEXT NOT NULL,
              popularity REAL,
              popularity_source TEXT,
              popularity_confidence REAL,
              external_listeners INTEGER,
              external_genres TEXT NOT NULL DEFAULT '[]',
              fetched_at INTEGER,
              expires_at INTEGER,
              skip_count INTEGER NOT NULL DEFAULT 0,
              complete_count INTEGER NOT NULL DEFAULT 0,
              last_skipped_at INTEGER,
              last_completed_at INTEGER,
              updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_track_intelligence_track_id
              ON track_intelligence(track_id);
            CREATE INDEX IF NOT EXISTS idx_track_intelligence_expires_at
              ON track_intelligence(expires_at);
          `);
          const historyColumns = sqlite
            .prepare("PRAGMA table_info(listening_history)")
            .all() as Array<{ name: string }>;
          if (!historyColumns.some(column => column.name === "source_kind")) {
            sqlite.exec(`
              BEGIN IMMEDIATE;
              ALTER TABLE listening_history RENAME TO listening_history_legacy_stage7;
              CREATE TABLE listening_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_kind TEXT NOT NULL DEFAULT 'local',
                track_id INTEGER,
                remote_id TEXT,
                canonical_url TEXT,
                played_at INTEGER NOT NULL,
                payload TEXT NOT NULL,
                CHECK (
                  (source_kind = 'local' AND track_id IS NOT NULL AND remote_id IS NULL)
                  OR
                  (source_kind IN ('youtube', 'youtube-music') AND track_id IS NULL AND remote_id IS NOT NULL)
                )
              );
              INSERT INTO listening_history
                (id, source_kind, track_id, remote_id, canonical_url, played_at, payload)
              SELECT id, 'local', track_id, NULL, NULL, played_at, payload
                FROM listening_history_legacy_stage7;
              DROP TABLE listening_history_legacy_stage7;
              CREATE INDEX IF NOT EXISTS idx_listening_history_played_at
                ON listening_history(played_at DESC, id DESC);
              COMMIT;
            `);
          }
        }
      } catch (error) {
        console.warn("[Cadence] node:sqlite unavailable, falling back to JSON library store:", error);
        sqlite = null;
      }
    }

    const initialData = sqlite ? loadInitialSqlite(sqlite) : loadInitialJson(jsonPath);

    const adapter: LibraryPersistenceAdapter = sqlite
      ? {
          engine: "sqlite",
          writeThrough: true,
          upsertTrack(track) {
            sqlite.prepare("INSERT OR REPLACE INTO tracks (id, path, payload) VALUES (?, ?, ?)").run(
              track.id,
              track.path,
              JSON.stringify(track)
            );
          },
          deleteTrack(id) {
            sqlite.prepare("DELETE FROM tracks WHERE id = ?").run(id);
          },
          setLyrics(trackId, payload) {
            sqlite.prepare("INSERT OR REPLACE INTO lyrics (track_id, payload) VALUES (?, ?)").run(
              trackId,
              JSON.stringify(payload)
            );
          },
          deleteLyrics(trackId) {
            sqlite.prepare("DELETE FROM lyrics WHERE track_id = ?").run(trackId);
          },
          upsertPlaylist(playlist, nextPlaylistId) {
            sqlite.prepare("INSERT OR REPLACE INTO playlists (id, payload) VALUES (?, ?)").run(
              playlist.id,
              JSON.stringify(playlist)
            );
            sqlite.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('nextPlaylistId', ?)").run(
              String(nextPlaylistId)
            );
          },
          deletePlaylist(id) {
            sqlite.prepare("DELETE FROM playlists WHERE id = ?").run(id);
          },
          addFolder(path) {
            sqlite.prepare("INSERT OR IGNORE INTO folders (path) VALUES (?)").run(path);
          },
          removeFolder(path) {
            sqlite.prepare("DELETE FROM folders WHERE path = ?").run(path);
          },
          close() {
            sqlite.close();
          },
        }
      : {
          engine: "json",
          writeThrough: false,
          flushSnapshot(data) {
            try {
              mkdirSync(dirname(jsonPath), { recursive: true });
              const tmp = `${jsonPath}.tmp`;
              writeFileSync(tmp, JSON.stringify(data));
              renameSync(tmp, jsonPath);
            } catch (error) {
              console.error("[Cadence] Failed to persist JSON library:", error);
            }
          },
        };

    super(artworkDirectory, mediaUrl, adapter, initialData);
    this.sqliteDb = sqlite;
    this.historyJsonLinesPath = join(dirname(dbPath), "listening-history.jsonl");
    if (!sqlite) this.memoryHistory = readHistoryJsonLines(this.historyJsonLinesPath);
  }

  /**
   * Listening history, mirroring `LibraryDb` in src-tauri/src/db.rs against the same
   * `listening_history` table. Rows are retained without a count cap; paginated reads use
   * stable play-time/row-ID keyset cursors.
   */
  addHistoryEntry(source: TrackSource, playedAt: number, payload: HistoryPayload): HistoryEntry {
    if (!this.sqliteDb) {
      const entry: HistoryEntry = {
        id: this.memoryHistory.reduce((max, e) => Math.max(max, e.id), 0) + 1,
        source,
        playedAt,
        payload,
      };
      this.memoryHistory = [entry, ...this.memoryHistory];
      try {
        appendFileSync(this.historyJsonLinesPath, `${JSON.stringify(entry)}\n`, "utf8");
      } catch (error) {
        console.error("[Cadence] Failed to persist JSON history:", error);
      }
      return entry;
    }
    const db = this.sqliteDb;
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db
        .prepare(
          "INSERT INTO listening_history (source_kind, track_id, remote_id, canonical_url, played_at, payload) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .run(
          source.kind,
          source.kind === "local" ? source.trackId : null,
          source.kind === "local" ? null : source.remoteId,
          source.kind === "local" ? null : source.canonicalUrl,
          playedAt,
          JSON.stringify(payload)
        ) as { lastInsertRowid?: number | bigint };
      db.exec("COMMIT");
      return { id: Number(result.lastInsertRowid ?? 0), source, playedAt, payload };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Full newest-first list for compatibility; provide a limit only when intentionally requested. */
  listHistory(limit?: number): HistoryEntry[] {
    if (!this.sqliteDb) {
      const entries = [...this.memoryHistory].sort(
        (a, b) => b.playedAt - a.playedAt || b.id - a.id
      );
      return limit === undefined ? entries : entries.slice(0, Math.max(0, limit));
    }
    const query = limit === undefined
      ? "SELECT id, source_kind, track_id, remote_id, canonical_url, played_at, payload FROM listening_history ORDER BY played_at DESC, id DESC"
      : "SELECT id, source_kind, track_id, remote_id, canonical_url, played_at, payload FROM listening_history ORDER BY played_at DESC, id DESC LIMIT ?";
    const rows = this.sqliteDb.prepare(query).all(
      ...(limit === undefined ? [] : [Math.max(0, Math.floor(limit))])
    ) as HistoryDbRow[];
    return decodeHistoryRows(rows);
  }

  /** Fetch one stable page, using the same cursor contract as the Tauri/SQLite backend. */
  listHistoryPage(
    cursor?: HistoryCursor | null,
    limit = HISTORY_PAGE_SIZE
  ): HistoryPage {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new Error("History page size must be a positive safe integer");
    }
    const maxId = cursor?.maxId ?? (this.sqliteDb
      ? Number((this.sqliteDb.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM listening_history").get() as { max_id: number }).max_id)
      : this.memoryHistory.reduce((max, entry) => Math.max(max, entry.id), 0));

    let rows: HistoryDbRow[];
    if (this.sqliteDb) {
      const statement = cursor
        ? this.sqliteDb.prepare(
            `SELECT id, source_kind, track_id, remote_id, canonical_url, played_at, payload
               FROM listening_history
              WHERE id <= ? AND (played_at, id) < (?, ?)
              ORDER BY played_at DESC, id DESC LIMIT ?`
          )
        : this.sqliteDb.prepare(
            `SELECT id, source_kind, track_id, remote_id, canonical_url, played_at, payload
               FROM listening_history
              WHERE id <= ?
              ORDER BY played_at DESC, id DESC LIMIT ?`
          );
      rows = (cursor
        ? statement.all(maxId, cursor.playedAt, cursor.id, limit + 1)
        : statement.all(maxId, limit + 1)) as HistoryDbRow[];
    } else {
      rows = this.memoryHistory
        .filter(entry => entry.id <= maxId && (!cursor ||
          entry.playedAt < cursor.playedAt ||
          (entry.playedAt === cursor.playedAt && entry.id < cursor.id)))
        .sort((a, b) => b.playedAt - a.playedAt || b.id - a.id)
        .slice(0, limit + 1)
        .map(entry => ({
          id: entry.id,
          source_kind: entry.source.kind,
          track_id: entry.source.kind === "local" ? entry.source.trackId : null,
          remote_id: entry.source.kind === "local" ? null : entry.source.remoteId,
          canonical_url: entry.source.kind === "local" ? null : entry.source.canonicalUrl,
          played_at: entry.playedAt,
          payload: JSON.stringify(entry.payload),
        }));
    }

    const hasMore = rows.length > limit;
    if (hasMore) rows = rows.slice(0, limit);
    const last = rows.at(-1);
    return {
      entries: decodeHistoryRows(rows),
      nextCursor: hasMore && last
        ? { playedAt: last.played_at, id: last.id, maxId }
        : null,
    };
  }

  clearHistory(): void {
    if (!this.sqliteDb) {
      this.memoryHistory = [];
      try {
        writeFileSync(this.historyJsonLinesPath, "", "utf8");
      } catch (error) {
        console.error("[Cadence] Failed to clear JSON history:", error);
      }
      return;
    }
    this.sqliteDb.prepare("DELETE FROM listening_history").run();
  }

  listIntelligence(): TrackIntelligenceRecord[] {
    if (!this.sqliteDb) {
      return [...this.memoryIntelligence.values()];
    }
    const rows = this.sqliteDb
      .prepare(
        `SELECT recording_key, track_id, artist, title, popularity, popularity_source,
                popularity_confidence, external_listeners, external_genres, fetched_at,
                expires_at, skip_count, complete_count, last_skipped_at, last_completed_at,
                updated_at
           FROM track_intelligence`
      )
      .all() as Array<{
      recording_key: string;
      track_id: number | null;
      artist: string;
      title: string;
      popularity: number | null;
      popularity_source: string | null;
      popularity_confidence: number | null;
      external_listeners: number | null;
      external_genres: string;
      fetched_at: number | null;
      expires_at: number | null;
      skip_count: number;
      complete_count: number;
      last_skipped_at: number | null;
      last_completed_at: number | null;
      updated_at: number;
    }>;

    return rows.map(row => {
      let externalGenres: string[] = [];
      try {
        const parsed = JSON.parse(row.external_genres);
        if (Array.isArray(parsed)) {
          externalGenres = parsed.filter((g): g is string => typeof g === "string");
        }
      } catch {
        externalGenres = [];
      }
      return {
        recordingKey: row.recording_key,
        trackId: row.track_id,
        artist: row.artist,
        title: row.title,
        popularity: row.popularity,
        popularitySource: row.popularity_source,
        popularityConfidence: row.popularity_confidence,
        externalListeners: row.external_listeners,
        externalGenres,
        fetchedAt: row.fetched_at,
        expiresAt: row.expires_at,
        skipCount: row.skip_count ?? 0,
        completeCount: row.complete_count ?? 0,
        lastSkippedAt: row.last_skipped_at,
        lastCompletedAt: row.last_completed_at,
        updatedAt: row.updated_at,
      };
    });
  }

  upsertIntelligence(records: readonly TrackIntelligenceRecord[]): void {
    if (records.length === 0) return;
    if (!this.sqliteDb) {
      for (const rec of records) {
        this.memoryIntelligence.set(rec.recordingKey, {
          ...rec,
          externalGenres: [...(rec.externalGenres ?? [])],
        });
      }
      return;
    }
    const db = this.sqliteDb;
    const stmt = db.prepare(`
      INSERT INTO track_intelligence (
        recording_key, track_id, artist, title, popularity, popularity_source,
        popularity_confidence, external_listeners, external_genres, fetched_at,
        expires_at, skip_count, complete_count, last_skipped_at, last_completed_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(recording_key) DO UPDATE SET
        track_id = COALESCE(excluded.track_id, track_intelligence.track_id),
        artist = excluded.artist,
        title = excluded.title,
        popularity = excluded.popularity,
        popularity_source = excluded.popularity_source,
        popularity_confidence = excluded.popularity_confidence,
        external_listeners = excluded.external_listeners,
        external_genres = excluded.external_genres,
        fetched_at = excluded.fetched_at,
        expires_at = excluded.expires_at,
        skip_count = excluded.skip_count,
        complete_count = excluded.complete_count,
        last_skipped_at = excluded.last_skipped_at,
        last_completed_at = excluded.last_completed_at,
        updated_at = excluded.updated_at
    `);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const rec of records) {
        stmt.run(
          rec.recordingKey,
          rec.trackId,
          rec.artist,
          rec.title,
          rec.popularity,
          rec.popularitySource,
          rec.popularityConfidence,
          rec.externalListeners,
          JSON.stringify(rec.externalGenres ?? []),
          rec.fetchedAt,
          rec.expiresAt,
          rec.skipCount,
          rec.completeCount,
          rec.lastSkippedAt,
          rec.lastCompletedAt,
          rec.updatedAt
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
