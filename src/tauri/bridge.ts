/**
 * Tauri v2 desktop bridge (`window.cadence`).
 *
 * Implements the full `CadenceApi` contract for Windows (WebView2) and desktop targets by pairing
 * Cadence's runtime-agnostic TypeScript cores (`LibraryStoreCore`, `scanLibraryCore`,
 * `readTrackMetadataCore`, `LyricsServiceCore`, `LyricsCacheCore`, `SettingsCore`, translation,
 * romanization, and YouTube metadata) with scoped Rust commands (`@tauri-apps/api/core` + `event`).
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, TauriEvent, type UnlistenFn } from "@tauri-apps/api/event";
import { normalizeSystemFontFamilies, type SystemFontFamily } from "../shared/fonts";
import type {
  AppInfo,
  ArtistImageInfo,
  ArtistImageProviderReport,
  CadenceApi,
  DecodeDeleteOutcome,
  HistoryCursor,
  HistoryEntry,
  HistoryPage,
  HistoryPayload,
  LibraryScanResult,
  LibrarySnapshot,
  MediaCommand,
  PlayerSnapshot,
  ScanProgress,
  Track,
  TrackIntelligenceRecord,
  TrackSource,
  WindowChromeState,
} from "../shared/types";
import { isPathInside, type PathPlatform } from "../main/media/allowlist";
import { isAndroid, platformKindFromBootstrap, setRuntimePlatformKind } from "../shared/platform";
import { isContentUri, toTauriMediaUrl } from "../main/media/protocolHandler";
import {
  recordDiagnosticsContentSource,
  recordDiagnosticsError,
  recordDiagnosticsPermission,
  recordDiagnosticsScan,
} from "../renderer/app/diagnostics";
import { createArtistImageFetch } from "../main/media/imageFetch";
import { SettingsCore } from "../main/settingsCore";
import { LyricsCacheCore } from "../main/lyrics/cacheCore";
import { ArtistImageCacheCore } from "../shared/artistImageCache";
import {
  ArtistImageService,
  type ArtistImageResolution,
} from "../shared/artistImageService";
import {
  ARTIST_IMAGE_PROVIDER_LABELS,
  activeArtistImageProviders,
  createArtistImageProviderConfig,
  INVESTIGATED_ARTIST_IMAGE_SOURCES,
  normalizeArtistImageProviderOrder,
  DEFAULT_ARTIST_IMAGE_USER_AGENT,
} from "../shared/artistImageProviders";
import { createLocalLyricsReader } from "../main/lyrics/localLyricsCore";
import { LyricsServiceCore } from "../main/lyrics/serviceCore";
import { FETCH_CONCURRENCY_PRESETS } from "../main/lyrics/http";
import { runtimeFetch, setRuntimeFetch, type RuntimeFetch } from "../main/lyrics/http";
import { fetchYouTubeMetadata } from "../main/lyrics/youtube";
import {
  clearCache as clearTranslationCache,
  createTranslationCache,
  romanizeBatch,
  translateBatch,
} from "../main/lyrics/translation";
import { clearAiCache, initializeAiCache, listModels, testConnection, transformLyrics } from "../main/lyrics/ai";
import { analyzeLyrics } from "../main/lyrics/languageIntelligence";
import {
  artworkExtensionForMime,
  pathJoin,
  readTrackMetadataCore,
  sha1Hex,
  type ParsedTrack,
} from "../main/library/metadataCore";
import {
  scanLibraryCore,
  type WalkedAudioFile,
  type WalkResult,
} from "../main/library/scannerCore";
import {
  LibraryStoreCore,
  type DatabaseShape,
  type LibraryPersistenceAdapter,
  type PlaylistRow,
  type StoredTrack,
} from "../main/library/storeCore";

export interface BootstrapPayload {
  appDataDir: string;
  artworkDir: string;
  platform: string;
  arch: string;
  appVersion: string;
  tauriVersion: string;
  settingsJson: string | null;
  lyricsCacheJson: string | null;
  lyricsAiCacheJson?: string | null;
  artistImagesJson: string | null;
  dbSnapshot: DatabaseShape;
  startupFiles: string[];
  undecorated: boolean;
}

interface HttpFetchResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** One row of the batched Android MediaStore/SAF scan (D-033). */
interface MediaStoreRow {
  path: string;
  size: number;
  mtimeMs: number;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  mime: string;
  codec: string;
  container: string;
  trackNo: number | null;
  year: number | null;
  artworkFile?: string;
}

interface MediaStoreScanResult {
  granted: boolean;
  files: MediaStoreRow[];
  errors: { path: string; reason: string }[];
  count: number;
  mediaStoreCount: number;
  queryMs: number;
  totalMs: number;
}

/** The shape Rust returns from `cmd_history_list` (camelCase keys). Payloads written before
 * source-aware history may omit `source`, so the bridge normalizes them from the row columns. */
type HistoryRow = {
  id: number;
  sourceKind: string;
  trackId: number | null;
  remoteId: string | null;
  canonicalUrl: string | null;
  playedAt: number;
  payload: {
    source?: TrackSource;
    trackId?: number;
    path?: string;
    title?: string;
    artist?: string;
    albumArtist?: string;
    album?: string;
    artworkUrl?: string | null;
    duration?: number;
    channelId?: string | null;
    channelTitle?: string | null;
    canonicalUrl?: string;
    fetchedAt?: number;
  };
};

function historySourceFromRow(row: HistoryRow): TrackSource | null {
  if (row.sourceKind === "local" && typeof row.trackId === "number") {
    return { kind: "local", trackId: row.trackId };
  }
  if (
    (row.sourceKind === "youtube" || row.sourceKind === "youtube-music") &&
    typeof row.remoteId === "string"
  ) {
    return {
      kind: row.sourceKind,
      remoteId: row.remoteId,
      canonicalUrl:
        row.canonicalUrl ??
        (row.sourceKind === "youtube-music"
          ? `https://music.youtube.com/watch?v=${encodeURIComponent(row.remoteId)}`
          : `https://www.youtube.com/watch?v=${encodeURIComponent(row.remoteId)}`),
    };
  }
  return null;
}

function normalizeHistoryPayload(row: HistoryRow, source: TrackSource): HistoryPayload {
  const payload = row.payload;
  if (source.kind === "local") {
    return {
      source,
      trackId: source.trackId,
      path: payload.path ?? "",
      title: payload.title ?? "",
      artist: payload.artist ?? "",
      albumArtist: payload.albumArtist ?? payload.artist ?? "",
      album: payload.album ?? "",
      artworkUrl: payload.artworkUrl ?? null,
      duration: payload.duration ?? 0,
      fetchedAt: payload.fetchedAt,
    };
  }
  const remotePayload = payload.source?.kind === "local" ? null : payload;
  return {
    source,
    title: payload.title ?? "",
    artist: payload.artist ?? "",
    albumArtist: payload.albumArtist ?? payload.artist ?? "",
    album: payload.album ?? "",
    artworkUrl: payload.artworkUrl ?? null,
    duration: payload.duration ?? 0,
    channelId: remotePayload?.channelId ?? null,
    channelTitle: remotePayload?.channelTitle ?? null,
    canonicalUrl: source.canonicalUrl,
    playbackMechanism: "remote-provider",
    fetchedAt: remotePayload?.fetchedAt ?? row.playedAt,
  };
}

function mapHistoryRows(rows: HistoryRow[]): HistoryEntry[] {
  return (rows ?? []).flatMap(row => {
    const source = historySourceFromRow(row);
    if (!source) return [];
    return [{
      id: row.id,
      source,
      playedAt: row.playedAt,
      payload: normalizeHistoryPayload(row, source),
    }];
  });
}

type DbMutation =
  | { op: "upsertTrack"; id: number; path: string; payload: string }
  | { op: "deleteTrack"; id: number }
  | { op: "setLyrics"; trackId: number; payload: string }
  | { op: "deleteLyrics"; trackId: number }
  | { op: "upsertPlaylist"; id: number; payload: string; nextPlaylistId: number }
  | { op: "deletePlaylist"; id: number }
  | { op: "addFolder"; path: string }
  | { op: "removeFolder"; path: string };

const IDLE_SCAN: ScanProgress = {
  running: false,
  phase: "idle",
  foldersTotal: 0,
  filesSeen: 0,
  filesProcessed: 0,
  filesSkipped: 0,
  errors: [],
  message: "",
  startedAt: null,
  finishedAt: null,
};

let nextHttpRequestId = 1;

function createTauriRuntimeFetch(): RuntimeFetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const headers: Record<string, string> = {};
    if (init?.headers) {
      const normalized = new Headers(init.headers);
      normalized.forEach((value, key) => {
        headers[key] = value;
      });
    }

    const requestId = `req-${nextHttpRequestId++}`;
    const onAbort = () => {
      void invoke("cmd_http_abort", { requestId }).catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string"
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : undefined;

    try {
      const res = await invoke<HttpFetchResponse>("cmd_http_fetch", {
        args: {
          requestId,
          url,
          headers,
          timeoutMs: 300_000,
          method,
          body,
        },
      });
      return new Response(res.body, {
        status: res.status,
        headers: res.headers,
      });
    } catch (err) {
      const msg = String(err ?? "");
      if (signal?.aborted || msg.includes("ABORTED")) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (msg.includes("TIMEOUT")) {
        throw new DOMException("Request timed out", "TimeoutError");
      }
      throw new TypeError(msg.replace(/^NETWORK:\s*/, "") || "Network request failed");
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

function detectChromiumVersion(): string {
  if (typeof navigator === "undefined") return "";
  const match = navigator.userAgent.match(/(?:Edg|Chrome)\/([\d.]+)/);
  return match ? match[1] : "";
}

export interface InstalledTauriBridge {
  api: CadenceApi;
  dispose: () => void;
}

/** Permission state as reported by `check_storage_access` (D-032). */
interface AndroidAccessStatus {
  granted: boolean;
  manageGranted?: boolean;
  sdkInt?: number;
  mode?: string;
}

/**
 * Android media-read gate: READ_MEDIA_AUDIO on API 33+, READ_EXTERNAL_STORAGE on API ≤ 32.
 * The runtime dialog resolves through the plugin's permission callback, so the invoke itself
 * returns the grant result — no settings-page round trip or visibility polling anymore.
 */
async function ensureAndroidMediaAccess(): Promise<boolean> {
  const check = async (): Promise<AndroidAccessStatus | null> => {
    try {
      return await invoke<AndroidAccessStatus>("plugin:cadence|check_storage_access");
    } catch {
      return null;
    }
  };
  const record = (status: AndroidAccessStatus | null) => {
    if (!status) return;
    recordDiagnosticsPermission({
      granted: status.granted,
      manageGranted: status.manageGranted ?? false,
      sdkInt: status.sdkInt ?? 0,
      mode: status.mode ?? "legacy",
    });
  };
  let status = await check();
  record(status);
  if (status?.granted) return true;
  try {
    const result = await invoke<AndroidAccessStatus>("plugin:cadence|request_storage_access");
    record({ ...status, ...result });
    if (result.granted) return true;
  } catch {
    /* fall through to a final check (alias/macro edge cases) */
  }
  status = await check();
  record(status);
  return status?.granted === true;
}

/** Codec label → MIME fallback when `ContentResolver.getType` cannot classify a source. */
function mimeForCodec(codec?: string | null): string {
  const value = (codec ?? "").toLowerCase();
  if (value.includes("flac")) return "audio/flac";
  if (value.includes("mp3") || value.includes("mpeg")) return "audio/mpeg";
  if (value.includes("wav")) return "audio/wav";
  if (value.includes("opus")) return "audio/opus";
  if (value.includes("ogg") || value.includes("vorbis")) return "audio/ogg";
  if (value.includes("webm")) return "audio/webm";
  if (value.includes("alac") || value.includes("m4a") || value.includes("mp4")) return "audio/mp4";
  if (value.includes("aac")) return "audio/aac";
  return "audio/mpeg";
}

export async function installTauriBridge(): Promise<InstalledTauriBridge> {
  const bootstrap = await invoke<BootstrapPayload>("cmd_bootstrap");
  // Authoritative platform switch: Rust reports `std::env::consts::OS`, which is "android" inside
  // the APK. Everything below routes desktop-only commands accordingly.
  setRuntimePlatformKind(platformKindFromBootstrap(bootstrap.platform));
  // Captured before the first render so an undecorated (custom title bar) window does not flash a
  // gapless layout for a frame while the async chrome state is still in flight.
  const initialWindowChrome: WindowChromeState = {
    undecorated: bootstrap.undecorated,
    maximized: false,
    fullscreen: false,
    focused: true,
  };
  const pathPlatform: PathPlatform = bootstrap.platform === "win32" ? "win32" : "posix";

  setRuntimeFetch(createTauriRuntimeFetch());

  // Batched SQLite persistence queue for LibraryStoreCore
  let pendingOps: DbMutation[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightFlush: Promise<void> = Promise.resolve();

  const flushDbQueue = (): Promise<void> => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingOps.length === 0) return inFlightFlush;
    const batch = pendingOps;
    pendingOps = [];
    inFlightFlush = inFlightFlush
      .then(() => invoke<void>("cmd_db_mutate", { ops: batch }))
      .catch(error => {
        console.error("[Cadence] Failed to persist SQLite mutations:", error);
      });
    return inFlightFlush;
  };

  const enqueueDbOp = (op: DbMutation): void => {
    pendingOps.push(op);
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushDbQueue();
      }, 25);
    }
  };

  const dbAdapter: LibraryPersistenceAdapter = {
    engine: "sqlite",
    writeThrough: true,
    upsertTrack(track: StoredTrack) {
      enqueueDbOp({ op: "upsertTrack", id: track.id, path: track.path, payload: JSON.stringify(track) });
    },
    deleteTrack(id: number) {
      enqueueDbOp({ op: "deleteTrack", id });
    },
    setLyrics(trackId: number, payload: { text: string; kind: string }) {
      enqueueDbOp({ op: "setLyrics", trackId, payload: JSON.stringify(payload) });
    },
    deleteLyrics(trackId: number) {
      enqueueDbOp({ op: "deleteLyrics", trackId });
    },
    loadLyrics(trackId: number) {
      return invoke<{ text: string; kind: string } | null>("cmd_load_lyrics", { trackId });
    },
    upsertPlaylist(playlist: PlaylistRow, nextPlaylistId: number) {
      enqueueDbOp({
        op: "upsertPlaylist",
        id: playlist.id,
        payload: JSON.stringify(playlist),
        nextPlaylistId,
      });
    },
    deletePlaylist(id: number) {
      enqueueDbOp({ op: "deletePlaylist", id });
    },
    addFolder(path: string) {
      enqueueDbOp({ op: "addFolder", path });
    },
    removeFolder(path: string) {
      enqueueDbOp({ op: "removeFolder", path });
    },
  };

  const mediaUrl = (targetPath: string, isArtwork = false): string =>
    toTauriMediaUrl(targetPath, isArtwork ? "art" : "file", pathPlatform);

  const store = new LibraryStoreCore(
    bootstrap.artworkDir,
    mediaUrl,
    dbAdapter,
    bootstrap.dbSnapshot
  );

  const settings = new SettingsCore({
    initialJson: bootstrap.settingsJson,
    persist: json => invoke("cmd_write_user_json", { kind: "settings", content: json }),
  });

  const lyricsCache = new LyricsCacheCore({
    initialJson: bootstrap.lyricsCacheJson,
    persist: json => invoke("cmd_write_user_json", { kind: "lyricsCache", content: json }),
  });

  /**
   * Artist profile pictures reuse the existing artwork cache (content-addressed files under
   * `artworkDir`, already an allowlisted media root) and a small JSON index written through the same
   * `cmd_write_user_json` path as the lyrics caches — no second database, no new Rust command.
   */
  const artistImageCache = new ArtistImageCacheCore({
    initialJson: bootstrap.artistImagesJson,
    persist: json => invoke("cmd_write_user_json", { kind: "artistImages", content: json }),
  });

  const artistImageInfoFrom = (resolution: ArtistImageResolution): ArtistImageInfo => {
    const record = resolution.record;
    const logEnabled = settings.get().advanced.showLogs;
    if (logEnabled && resolution.status !== "cached") {
      console.info("[Cadence] artist picture", {
        artist: resolution.artistName,
        status: resolution.status,
        provider: record?.provider ?? null,
        confidence: record?.confidence ?? null,
        elapsedMs: resolution.elapsedMs ?? null,
        providers: resolution.providers,
        reason: resolution.reason ?? null,
      });
    }
    return {
      artistName: resolution.artistName,
      artistKey: resolution.artistKey,
      url: record ? mediaUrl(pathJoin(bootstrap.artworkDir, record.fileName), true) : null,
      fileName: record?.fileName ?? null,
      provider: record?.provider ?? null,
      sourceUrl: record?.sourceUrl ?? null,
      pageUrl: record?.pageUrl ?? null,
      attribution: record?.attribution ?? null,
      license: record?.license ?? null,
      licenseUrl: record?.licenseUrl ?? null,
      author: record?.author ?? null,
      width: record?.width ?? 0,
      height: record?.height ?? 0,
      confidence: record?.confidence ?? 0,
      savedAt: record?.savedAt ?? 0,
      status: resolution.status === "disabled" ? "disabled" : record ? "ok" : "unavailable",
      reason: resolution.reason,
      providers: resolution.providers,
    };
  };

  /**
   * Artist pictures are the one thing downloaded as raw bytes, so they bypass the text-based runtime
   * transport (which would mangle them) and use the binary IPC command instead.
   */
  const fetchArtistImage = createArtistImageFetch((command, payload) => invoke(command, payload));

  /**
   * The service snapshots provider priority and credentials, so it is rebuilt only when one of those
   * settings actually changes. The cache instance is shared, so rebuilding never loses entries and
   * in-flight requests finish on the instance that started them.
   */
  let artistImageService: ArtistImageService | null = null;
  let artistImageServiceSignature = "";
  const getArtistImageService = (): ArtistImageService => {
    const current = settings.get();
    const signature = JSON.stringify([
      current.artistImages.enabled,
      current.artistImages.autoFetch,
      current.artistImages.providerOrder,
      current.artistImages.refreshAfterDays,
      current.scrobbling.apiKey,
      current.advanced.showLogs,
    ]);
    if (artistImageService && signature === artistImageServiceSignature) return artistImageService;
    artistImageServiceSignature = signature;
    artistImageService = new ArtistImageService({
      cache: artistImageCache,
      config: createArtistImageProviderConfig({
        enabled: current.artistImages.enabled,
        providerOrder: current.artistImages.providerOrder,
        lastFmApiKey: current.scrobbling.apiKey,
        userAgent: DEFAULT_ARTIST_IMAGE_USER_AGENT,
        fetchFn: (...args) => runtimeFetch(...args),
      }),
      // 0 days means "never refresh in the background", not "refresh immediately".
      staleAfterMs:
        current.artistImages.refreshAfterDays > 0
          ? current.artistImages.refreshAfterDays * 24 * 60 * 60 * 1000
          : Number.POSITIVE_INFINITY,
      autoFetch: current.artistImages.autoFetch,
      saveImage: (bytes, mimeType) => saveArtworkBytes(bytes, mimeType),
      fetchImage: fetchArtistImage,
      onDiagnostic: event => {
        if (settings.get().advanced.showLogs) console.info("[Cadence] artist picture", event);
      },
    });
    return artistImageService;
  };

  const localLyricsReader = createLocalLyricsReader(
    {
      // The Rust side validates the allowlist and extension, then returns null for missing files.
      readTextFile: path => invoke<string | null>("cmd_read_sidecar_text", { path }),
      listFiles: directory => invoke<string[]>("cmd_list_directory", { directory }),
      writeTextFile: async () => {
        throw new Error("Use cmd_write_sidecar_lrc");
      },
    },
    { caseInsensitivePaths: bootstrap.platform === "win32" }
  );

  const lyricsService = new LyricsServiceCore(store, lyricsCache, localLyricsReader);
  const translationCache = createTranslationCache();
  initializeAiCache(bootstrap.lyricsAiCacheJson, json => invoke("cmd_write_user_json", { kind: "lyricsAiCache", content: json }));

  // Fetch-automation settings feed the shared service directly: the central provider limiter
  // (Autofetch and manual search alike) and the cache's Not Found cooldown.
  const applyLyricsFetchSettings = (): void => {
    const lyrics = settings.get().lyrics;
    lyricsService.setProviderConcurrency(
      FETCH_CONCURRENCY_PRESETS[lyrics.fetchConcurrency].providerRequests
    );
    lyricsCache.setNegativeTtlMs(lyrics.notFoundCooldownDays * 24 * 60 * 60 * 1000);
  };
  applyLyricsFetchSettings();

  /**
   * Superseded resolve/search calls are routinely abandoned by the UI after a track switch.
   * Attach a handled branch so their AbortError never surfaces as an unhandled rejection;
   * callers that await the returned promise still observe the rejection exactly as before.
   */
  const abandonSafe = <T,>(promise: Promise<T>): Promise<T> => {
    promise.catch(() => undefined);
    return promise;
  };
  /** Saves cover bytes into the artwork cache under their content hash; returns the file name. */
  const saveArtworkBytes = async (data: Uint8Array, format: string): Promise<string> => {
    const hash = await sha1Hex(data);
    const ext = artworkExtensionForMime(format);
    const fileName = `${hash}${ext}`;
    // Raw IPC avoids a second JS number array and JSON string for every cover image.
    await invoke<string>("cmd_save_artwork", data, {
      headers: { "x-file-name": fileName },
    });
    return fileName;
  };

  // Scanner host I/O backed by binary `cmd_read_file_chunk` + `RangeTokenizer`
  const parseWalkedAudioFile = (file: WalkedAudioFile) =>
    readTrackMetadataCore(file.path, {
      fileSize: file.size,
      mtimeMs: file.mtimeMs,
      readChunk: async (offset, length) => {
        const res = await invoke<ArrayBuffer | Uint8Array | number[]>("cmd_read_file_chunk", {
          path: file.path,
          offset,
          length,
        });
        if (res instanceof Uint8Array) return res;
        if (res instanceof ArrayBuffer) return new Uint8Array(res);
        return Uint8Array.from(res);
      },
      saveArtwork: saveArtworkBytes,
      fileExists: candidate => {
        if (file.animatedArtPath && candidate.toLowerCase() === file.animatedArtPath.toLowerCase()) {
          return true;
        }
        if (file.mvPath && candidate.toLowerCase() === file.mvPath.toLowerCase()) {
          return true;
        }
        if (file.hasSidecarLyrics) {
          const lower = candidate.toLowerCase();
          if (
            lower.endsWith(".lrc") ||
            lower.endsWith(".ttml") ||
            lower.endsWith(".qrc") ||
            lower.endsWith(".srt") ||
            lower.endsWith(".txt")
          ) {
            return true;
          }
        }
        return false;
      },
    });

  let currentScan: ScanProgress = { ...IDLE_SCAN };
  let activeScanPromise: Promise<LibraryScanResult> | null = null;

  const progressListeners = new Set<(progress: ScanProgress) => void>();
  const changedListeners = new Set<() => void>();
  const commandListeners = new Set<(command: MediaCommand) => void>();
  const menuListeners = new Set<(action: string) => void>();

  const emitScanProgress = (progress: ScanProgress) => {
    currentScan = progress;
    for (const listener of progressListeners) listener(progress);
  };

  const emitLibraryChanged = () => {
    for (const listener of changedListeners) listener();
  };

  const buildSnapshot = (): LibrarySnapshot => ({
    tracks: store.getTracks().map(track => store.toTrack(track)),
    albums: store.getAlbums(),
    artists: store.getArtists(),
    playlists: store.getPlaylists(),
    folders: store.getFolders(),
    counts: store.counts(),
    scan: currentScan,
  });

  /** Maps one MediaStore/SAF row into the walk shape with its metadata already attached. */
  const walkedFromMediaRow = (row: MediaStoreRow): WalkedAudioFile => {
    const parsed: ParsedTrack = {
      path: row.path,
      title: row.title,
      artist: row.artist,
      albumArtist: row.artist,
      album: row.album,
      genre: "",
      year: row.year ?? null,
      trackNo: row.trackNo ?? null,
      discNo: null,
      // MediaStore reports milliseconds; the library stores seconds with two decimals.
      duration: Math.round(row.durationMs / 10) / 100,
      bitrate: null,
      sampleRate: null,
      channels: null,
      codec: row.codec,
      container: row.container,
      fileSize: row.size,
      mtimeMs: row.mtimeMs,
      artworkFile: row.artworkFile ?? null,
      animatedArtPath: null,
      mvPath: null,
      embeddedLyrics: null,
      hasSidecarLyrics: false,
      playable: true,
      replayGainTrackDb: null,
      replayGainAlbumDb: null,
      replayGainTrackPeak: null,
      replayGainAlbumPeak: null,
    };
    return {
      path: row.path,
      size: row.size,
      mtimeMs: row.mtimeMs,
      hasSidecarLyrics: false,
      animatedArtPath: null,
      mvPath: null,
      preParsed: parsed,
    };
  };

  /**
   * Android scan (D-033): one batched MediaStore/SAF invoke carries every row's metadata
   * (no per-file chunk IPC), merged with the legacy path walk for folders the user picked
   * with all-files access. `contentScan` lets the stale pass prune content tracks only
   * when MediaStore actually answered.
   */
  const androidScan = async (targetFolders: string[]): Promise<WalkResult> => {
    const files: WalkedAudioFile[] = [];
    const errors: { path: string; reason: string }[] = [];
    let contentScan = false;
    try {
      const result = await invoke<MediaStoreScanResult>("plugin:cadence|scan_media_store", {
        safTrees: settings.get().androidSafTrees ?? [],
        artworkDir: bootstrap.artworkDir,
      });
      if (result.granted) {
        contentScan = true;
        for (const row of result.files) files.push(walkedFromMediaRow(row));
        errors.push(...result.errors);
        recordDiagnosticsScan({
          count: result.count,
          mediaStoreCount: result.mediaStoreCount,
          queryMs: result.queryMs,
          totalMs: result.totalMs,
          at: Date.now(),
        });
      } else {
        errors.push({
          path: "mediastore",
          reason: "Media read permission is not granted — use Add folder to request it",
        });
      }
    } catch (error) {
      const message = (error as Error).message || String(error);
      errors.push({ path: "mediastore", reason: message });
      recordDiagnosticsError("scan", message);
    }
    if (targetFolders.length > 0) {
      try {
        const legacy = await invoke<WalkResult>("cmd_walk_folders", { folders: targetFolders });
        const seen = new Set(files.map(file => file.path));
        for (const file of legacy.files) {
          if (!seen.has(file.path)) {
            seen.add(file.path);
            files.push(file);
          }
        }
        errors.push(...legacy.errors);
      } catch (error) {
        errors.push({
          path: targetFolders.join(", "),
          reason: `Folder walk failed: ${(error as Error).message}`,
        });
      }
    }
    return { files, errors, contentScan };
  };

  /**
   * Lazy album thumbnails (D-035): after a scan, resolve covers for tracks that have none
   * (serially, capped per pass) and persist them as ordinary scanned artwork so later
   * launches and rescans keep them. Custom user covers are never touched.
   */
  let albumArtPrefetchRunning = false;
  const prefetchAlbumArt = async (): Promise<void> => {
    if (!isAndroid() || albumArtPrefetchRunning) return;
    albumArtPrefetchRunning = true;
    try {
      const pending = new Map<string, { album: string; artist: string }>();
      for (const track of store.getTracks()) {
        if (track.artworkFile || track.metadataOverride?.patch.artworkFile) continue;
        const key = `${track.album} ${track.artist}`;
        if (!pending.has(key)) pending.set(key, { album: track.album, artist: track.artist });
      }
      let processed = 0;
      for (const params of pending.values()) {
        if (processed >= 150) break;
        processed += 1;
        try {
          const res = await invoke<{ fileName?: string }>("plugin:cadence|save_album_thumb", {
            album: params.album,
            artist: params.artist,
            width: 160,
            destDir: bootstrap.artworkDir,
          });
          if (!res.fileName) continue;
          let changed = false;
          for (const track of store.getTracks()) {
            if (
              track.album === params.album &&
              track.artist === params.artist &&
              !track.artworkFile &&
              !track.metadataOverride?.patch.artworkFile
            ) {
              if (store.setScannedArtwork(track.id, res.fileName)) changed = true;
            }
          }
          if (changed) {
            await flushDbQueue();
            emitLibraryChanged();
          }
        } catch {
          /* placeholder stays until a later pass */
        }
      }
    } finally {
      albumArtPrefetchRunning = false;
    }
  };

  const runFolderScan = (folders: string[], force = false): Promise<LibraryScanResult> => {
    if (activeScanPromise) return activeScanPromise;
    activeScanPromise = scanLibraryCore(
      store,
      {
        folders,
        force,
        onProgress: emitScanProgress,
      },
      {
        walkFolders: async targetFolders =>
          isAndroid() ? androidScan(targetFolders) : invoke<WalkResult>("cmd_walk_folders", { folders: targetFolders }),
        parseTrack: file => parseWalkedAudioFile(file),
      }
    )
      .then(async result => {
        await flushDbQueue();
        store.releaseLyrics();
        emitLibraryChanged();
        void prefetchAlbumArt();
        return result;
      })
      .finally(() => {
        activeScanPromise = null;
      });
    return activeScanPromise;
  };

  const importDirectAudioFiles = async (paths: string[]): Promise<void> => {
    if (paths.length === 0) return;
    try {
      const files = await invoke<WalkedAudioFile[]>("cmd_stat_audio_files", { paths });
      if (files.length === 0) return;
      for (const file of files) {
        const existing = store.getTrackByPath(file.path);
        const parsed = await parseWalkedAudioFile(file);
        store.upsertTrack({
          ...parsed,
          hasEmbeddedLyrics: parsed.embeddedLyrics !== null,
          artworkFile:
            parsed.artworkFile ?? existing?.metadataOverride?.original.artworkFile ?? existing?.artworkFile ?? null,
          animatedArtPath: parsed.animatedArtPath ?? existing?.animatedArtPath ?? null,
          mvPath: parsed.mvPath ?? existing?.mvPath ?? null,
          accentColor: existing?.accentColor ?? null,
        });
      }
      await flushDbQueue();
      store.releaseLyrics();
      emitLibraryChanged();
    } catch (error) {
      console.warn("[Cadence] Could not import opened audio files:", error);
    }
  };

  // Request cancellation controllers for track-scoped network work
  let resolveController: AbortController | null = null;
  let searchController: AbortController | null = null;
  let youtubeController: AbortController | null = null;
  let translateController: AbortController | null = null;
  let romanizeController: AbortController | null = null;
  let lastPlayerState: PlayerSnapshot | null = null;

  const unlisteners: UnlistenFn[] = [];

  const mapPlayerCommand = (raw: string): MediaCommand | null => {
    switch (raw) {
      case "toggle":
      case "play-pause":
        return "play-pause";
      case "next":
        return "next";
      case "previous":
        return "previous";
      case "stop":
        return "stop";
      case "seek-forward":
        return "seek-forward";
      case "seek-back":
        return "seek-back";
      default:
        return null;
    }
  };

  unlisteners.push(
    await listen<string>("cadence://player-command", event => {
      const mapped = mapPlayerCommand(event.payload);
      if (!mapped) return;
      for (const listener of commandListeners) listener(mapped);
    }),
    await listen<string>("cadence://menu-action", event => {
      const raw = event.payload;
      const mapped =
        raw === "library:addFolder"
          ? "add-folder"
          : raw === "library:rescan"
            ? "rescan"
            : raw === "view:lyrics"
              ? "toggle-fullscreen-lyrics"
              : raw;
      for (const listener of menuListeners) listener(mapped);
    }),
    await listen<string[]>("cadence://open-files", event => {
      if (Array.isArray(event.payload) && event.payload.length > 0) {
        void importDirectAudioFiles(event.payload);
      }
    })
  );

  const onPageHide = () => {
    lyricsService.flush();
    void flushDbQueue();
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", onPageHide);
  }

  if (bootstrap.startupFiles.length > 0) {
    void importDirectAudioFiles(bootstrap.startupFiles);
  }

  const api: CadenceApi & {
    onMenuAction(listener: (action: string) => void): () => void;
    getLastReportedPlayerState(): PlayerSnapshot | null;
  } = {
    async info(): Promise<AppInfo> {
      return {
        name: "Cadence",
        version: bootstrap.appVersion,
        tauri: bootstrap.tauriVersion,
        electron: "",
        chrome: detectChromiumVersion(),
        node: "",
        platform: `${bootstrap.platform} (${bootstrap.arch})`,
        dbEngine: store.engine,
        mediaProtocol: "cadence-media",
      };
    },

    library: {
      async snapshot(): Promise<LibrarySnapshot> {
        return buildSnapshot();
      },

      async addFolder() {
        if (isAndroid()) {
          // D-032/D-037: grant the media-read permission first (the scan below is the
          // auto-rescan the grant triggers); once it is already held, this tap opens the
          // SAF tree picker for a specific folder. Canceling the picker still rescans —
          // MediaStore is the primary source either way.
          try {
            const before = await invoke<AndroidAccessStatus>("plugin:cadence|check_storage_access").catch(
              () => null
            );
            const granted = await ensureAndroidMediaAccess();
            if (!granted) return { canceled: true, folders: store.getFolders() };
            if (before?.granted) {
              try {
                const picked = await invoke<{ uri: string }>("plugin:cadence|pick_saf_tree");
                const trees = settings.get().androidSafTrees ?? [];
                if (picked.uri && !trees.includes(picked.uri)) {
                  settings.patch({ androidSafTrees: [...trees, picked.uri] });
                }
              } catch {
                /* picker canceled — the MediaStore rescan still runs */
              }
            }
            await flushDbQueue();
            const result = await runFolderScan(store.getFolders(), false);
            return { canceled: false, folders: store.getFolders(), result };
          } catch {
            return { canceled: true, folders: store.getFolders() };
          }
        }
        const picked = await invoke<string | null>("cmd_pick_folder");
        if (!picked) {
          return { canceled: true, folders: store.getFolders() };
        }
        store.addFolder(picked);
        await invoke("cmd_allowlist_sync", { roots: store.getFolders() });
        await flushDbQueue();
        const result = await runFolderScan([picked], false);
        return { canceled: false, folders: store.getFolders(), result };
      },

      async removeFolder(folderPath: string): Promise<LibrarySnapshot> {
        store.removeFolder(folderPath);
        const toRemove = new Set<string>();
        for (const track of store.getTracks()) {
          if (isPathInside(folderPath, track.path, pathPlatform)) {
            toRemove.add(track.path);
          }
        }
        store.removeTracks(toRemove);
        await invoke("cmd_allowlist_sync", { roots: store.getFolders() });
        await flushDbQueue();
        emitLibraryChanged();
        return buildSnapshot();
      },

      async rescan(): Promise<LibraryScanResult> {
        const folders = store.getFolders();
        await invoke("cmd_allowlist_sync", { roots: folders });
        return runFolderScan(folders, false);
      },

      async search(query: string): Promise<Track[]> {
        return store.search(query);
      },

      async getTrack(id: number): Promise<Track | null> {
        const stored = store.getTrack(id);
        return stored ? store.toTrack(stored) : null;
      },

      async setFavorite(id: number, favorite: boolean): Promise<void> {
        store.setFavorite(id, favorite);
        await flushDbQueue();
        emitLibraryChanged();
      },

      async recordPlay(id: number): Promise<void> {
        store.recordPlay(id);
        await flushDbQueue();
      },

      async updateTrackMetadata(id, edit) {
        store.setTrackMetadata(id, edit);
        await flushDbQueue();
        emitLibraryChanged();
        const stored = store.getTrack(id);
        return stored ? store.toTrack(stored) : null;
      },

      async resetTrackMetadata(id) {
        store.clearTrackMetadata(id);
        await flushDbQueue();
        emitLibraryChanged();
        const stored = store.getTrack(id);
        return stored ? store.toTrack(stored) : null;
      },

      async setTrackArtwork(id, data, mimeType) {
        if (!store.getTrack(id)) return null;
        const bytes = new Uint8Array(data);
        if (bytes.byteLength === 0) throw new Error("That image file is empty.");
        if (!mimeType.toLowerCase().startsWith("image/")) {
          throw new Error("Choose an image file for the cover.");
        }
        const fileName = await saveArtworkBytes(bytes, mimeType);
        store.setTrackArtwork(id, fileName);
        await flushDbQueue();
        emitLibraryChanged();
        const stored = store.getTrack(id);
        return stored ? store.toTrack(stored) : null;
      },

      async removeTrackArtwork(id) {
        store.removeTrackArtwork(id);
        await flushDbQueue();
        emitLibraryChanged();
        const stored = store.getTrack(id);
        return stored ? store.toTrack(stored) : null;
      },

      async resetTrackArtwork(id) {
        store.resetTrackArtwork(id);
        await flushDbQueue();
        emitLibraryChanged();
        const stored = store.getTrack(id);
        return stored ? store.toTrack(stored) : null;
      },

      onScanProgress(listener: (progress: ScanProgress) => void): () => void {
        progressListeners.add(listener);
        return () => {
          progressListeners.delete(listener);
        };
      },

      onChanged(listener: () => void): () => void {
        changedListeners.add(listener);
        return () => {
          changedListeners.delete(listener);
        };
      },
    },

    actualPlayTime: {
      get: () => invoke<number>("cmd_actual_play_time_get"),
      save: (id, milliseconds) => invoke<void>("cmd_actual_play_time_save", { id, milliseconds }),
    },
    history: {
      async add(args: {
        source: TrackSource;
        playedAt: number;
        payload: HistoryPayload;
      }): Promise<void> {
        await invoke<void>("cmd_history_add", {
          sourceKind: args.source.kind,
          trackId: args.source.kind === "local" ? args.source.trackId : null,
          remoteId: args.source.kind === "local" ? null : args.source.remoteId,
          canonicalUrl: args.source.kind === "local" ? null : args.source.canonicalUrl,
          playedAt: args.playedAt,
          payload: JSON.stringify(args.payload),
        });
      },

      async list(): Promise<HistoryEntry[]> {
        const rows = await invoke<HistoryRow[]>("cmd_history_list");
        return mapHistoryRows(rows ?? []);
      },

      async page(cursor?: HistoryCursor, limit?: number): Promise<HistoryPage> {
        const page = await invoke<{ entries: HistoryRow[]; nextCursor: HistoryCursor | null }>(
          "cmd_history_page",
          { cursor: cursor ?? null, limit: limit ?? 250 },
        );
        return {
          entries: mapHistoryRows(page?.entries ?? []),
          nextCursor: page?.nextCursor ?? null,
        };
      },

      async clear(): Promise<void> {
        await invoke<void>("cmd_history_clear");
      },
    },

    intelligence: {
      async list(): Promise<TrackIntelligenceRecord[]> {
        const rows = await invoke<TrackIntelligenceRecord[]>("cmd_intelligence_list");
        return rows ?? [];
      },

      async upsert(records: TrackIntelligenceRecord[]): Promise<void> {
        if (records.length === 0) return;
        await invoke<void>("cmd_intelligence_upsert", { records });
      },
    },

    artistImages: {
      async cached(artistName: string): Promise<ArtistImageInfo | null> {
        if (!artistName.trim()) return null;
        const resolution = getArtistImageService().cached(artistName);
        return resolution.record ? artistImageInfoFrom(resolution) : null;
      },

      async resolve(request: { artistName: string; mbid?: string | null }): Promise<ArtistImageInfo> {
        const resolution = await getArtistImageService().resolve({
          name: request.artistName,
          mbid: request.mbid ?? null,
        });
        return artistImageInfoFrom(resolution);
      },

      async refresh(request: { artistName: string; mbid?: string | null }): Promise<ArtistImageInfo> {
        const resolution = await getArtistImageService().refresh({
          name: request.artistName,
          mbid: request.mbid ?? null,
        });
        return artistImageInfoFrom(resolution);
      },

      async providers(): Promise<ArtistImageProviderReport[]> {
        const current = settings.get();
        const lastFmConfigured = Boolean(current.scrobbling.apiKey.trim());
        const enabledSlots = new Set(
          activeArtistImageProviders(normalizeArtistImageProviderOrder(current.artistImages.providerOrder))
        );
        return INVESTIGATED_ARTIST_IMAGE_SOURCES.map(report => {
          const credentialsSatisfied = !report.requiresCredentials || lastFmConfigured;
          const enabled = enabledSlots.has(report.provider as never);
          const available = enabled && report.implemented && report.feasible && credentialsSatisfied;
          return {
            provider: report.provider,
            name: ARTIST_IMAGE_PROVIDER_LABELS[report.provider] ?? report.name,
            implemented: report.implemented,
            feasible: report.feasible,
            requiresCredentials: report.requiresCredentials,
            attributionRequired: report.attributionRequired,
            license: report.license,
            enabled,
            available,
            statusReason:
              report.feasible && report.implemented && !credentialsSatisfied
                ? "Configure a Last.fm API key in Settings → Scrobbling to enable this source"
                : report.statusReason,
            strengths: [...report.strengths],
            limitations: [...report.limitations],
          };
        });
      },

      async indexed() {
        return artistImageCache.indexedArtists();
      },

      async stats() {
        return artistImageCache.stats();
      },

      async clearCache() {
        const result = getArtistImageService().clearCache();
        return { removedImages: result.removedImages, removedMisses: result.removedMisses };
      },
    },

    playlists: {
      async list() {
        return store.getPlaylists();
      },
      async create(name: string, trackIds: number[] = []) {
        const created = store.createPlaylist(name, trackIds);
        await flushDbQueue();
        emitLibraryChanged();
        return created;
      },
      async createSmart(name, rule) {
        const created = store.createSmartPlaylist(name, rule);
        if (!created) throw new Error("That smart playlist needs a genre or artist to match.");
        await flushDbQueue();
        emitLibraryChanged();
        return created;
      },
      async updateSmart(id, rule) {
        if (!store.updateSmartPlaylist(id, rule)) {
          throw new Error("That smart playlist needs a genre or artist to match.");
        }
        await flushDbQueue();
        emitLibraryChanged();
      },
      async rename(id: number, name: string) {
        store.renamePlaylist(id, name);
        await flushDbQueue();
        emitLibraryChanged();
      },
      async remove(id: number) {
        store.deletePlaylist(id);
        await flushDbQueue();
        emitLibraryChanged();
      },
      async addTracks(id: number, trackIds: number[]) {
        store.addTracksToPlaylist(id, trackIds);
        await flushDbQueue();
        emitLibraryChanged();
      },
      async removeTrack(id: number, trackId: number) {
        store.removeTrackFromPlaylist(id, trackId);
        await flushDbQueue();
        emitLibraryChanged();
      },
      async reorder(id: number, trackIds: number[]) {
        store.reorderPlaylist(id, trackIds);
        await flushDbQueue();
        emitLibraryChanged();
      },
      async tracks(id: number): Promise<Track[]> {
        return store
          .getPlaylistTrackIds(id)
          .map(trackId => store.getTrack(trackId))
          .filter((track): track is StoredTrack => track !== null)
          .map(track => store.toTrack(track));
      },
    },

    settings: {
      async get() {
        return settings.get();
      },
      async patch(patch) {
        const next = await settings.patchAndPersist(patch);
        applyLyricsFetchSettings();
        return next;
      },
      async reset() {
        const next = await settings.resetAndPersist();
        applyLyricsFetchSettings();
        return next;
      },
    },

    fonts: {
      async list(): Promise<SystemFontFamily[]> {
        const families = await invoke<SystemFontFamily[]>("cmd_list_system_fonts");
        return normalizeSystemFontFamilies(families);
      },
    },

    lyrics: {
      resolve(request) {
        return abandonSafe(
          (async () => {
            resolveController?.abort();
            const controller = new AbortController();
            resolveController = controller;
            try {
              await store.ensureLyrics(request.trackId);
              if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
              return await lyricsService.resolve(
                request,
                settings.get().lyrics.providerOrder,
                controller.signal
              );
            } finally {
              if (resolveController === controller) resolveController = null;
              store.releaseLyrics(request.trackId);
              lyricsCache.flush();
            }
          })()
        );
      },

      search(request) {
        return abandonSafe(
          (async () => {
            searchController?.abort();
            const controller = new AbortController();
            searchController = controller;
            try {
              return await lyricsService.searchLyrics(
                request,
                settings.get().lyrics.providerOrder,
                controller.signal
              );
            } finally {
              if (searchController === controller) searchController = null;
              lyricsCache.flush();
            }
          })()
        );
      },

      async youtubeMetadata(request) {
        youtubeController?.abort();
        const controller = new AbortController();
        youtubeController = controller;
        try {
          return await fetchYouTubeMetadata(request.url, controller.signal);
        } finally {
          if (youtubeController === controller) youtubeController = null;
        }
      },

      async translate(request) {
        translateController?.abort();
        const controller = new AbortController();
        translateController = controller;
        console.log("[Cadence bridge] translate start", { lines: request.lines.length, targetLanguage: request.targetLanguage, sourceLanguage: request.sourceLanguage, forceRegenerate: request.forceRegenerate });
        try {
          const ai = settings.get().lyrics.aiTranslation;
          if (ai?.enabled) {
            const response = await transformLyrics("translation", ai, request.lines, request.targetLanguage || ai.targetLanguage || "en", request.sourceLanguage, controller.signal, request.forceRegenerate, request.segmentIds, undefined, request.contextLines);
            console.log("[Cadence bridge] translate AI result", { detectedLanguage: response.analysis.language, translated: response.results.filter(Boolean).length, total: response.results.length });
            return { translations: response.results, detectedLanguage: response.analysis.language };
          }
          if (request.forceRegenerate) for (const line of request.lines) translationCache.translation.delete(`${request.targetLanguage}_${line.trim()}`);
          const response = await translateBatch(
            {
              lines: request.lines,
              targetLanguage: request.targetLanguage,
              sourceLanguage: request.sourceLanguage,
              signal: controller.signal,
            },
            translationCache
          );
          return {
            translations: response.results.map(item => item?.translatedText ?? null),
            detectedLanguage: response.detectedLanguage,
          };
        } finally {
          if (translateController === controller) translateController = null;
        }
      },

      async romanize(request) {
        romanizeController?.abort();
        const controller = new AbortController();
        romanizeController = controller;
        try {
          const ai = settings.get().lyrics.aiRomanization;
          if (ai?.enabled) {
            const analysis = analyzeLyrics(request.contextLines?.length ? request.contextLines : request.lines);
            // Word-mode callers provide spans precisely because they need tokens; mixed-script
            // analysis is only a heuristic and must not suppress that request.
            if (!analysis.romanizationLikelyNeeded && !request.forceRegenerate && !request.segmentSpans?.some(spans => spans?.length)) return { romanizations: request.lines.map(() => null), detectedLanguage: analysis.language };
            const response = await transformLyrics("romanization", ai, request.lines, "", request.sourceLanguage ?? analysis.language, controller.signal, request.forceRegenerate, request.segmentIds, request.segmentSpans, request.contextLines);
            return { romanizations: response.results, detectedLanguage: response.analysis.language, words: response.words };
          }
          if (request.forceRegenerate) for (const line of request.lines) translationCache.romanization.delete(line.trim());
          const response = await romanizeBatch(
            {
              lines: request.lines,
              targetLanguage: request.targetLanguage,
              sourceLanguage: request.sourceLanguage,
              signal: controller.signal,
            },
            translationCache
          );
          return {
            romanizations: response.results,
            detectedLanguage: response.detectedLanguage,
          };
        } finally {
          if (romanizeController === controller) romanizeController = null;
        }
      },

      async aiModels(kind) {
        const config = settings.get().lyrics[kind === "translation" ? "aiTranslation" : "aiRomanization"];
        return listModels(config);
      },

      async aiTestConnection(kind) {
        const config = settings.get().lyrics[kind === "translation" ? "aiTranslation" : "aiRomanization"];
        return testConnection(config);
      },

      async saveSidecar(trackId: number, text: string, format: "ttml" | "lrc" = "lrc") {
        const track = store.getTrack(trackId);
        if (!track) throw new Error("Track not found");
        const command = format === "ttml" ? "cmd_write_sidecar_ttml" : "cmd_write_sidecar_lrc"; const savedPath = await invoke<string>(command, {
          audioPath: track.path,
          text,
        });
        store.setSidecarLyricsFlag(trackId, true);
        await flushDbQueue();
        emitLibraryChanged();
        return { path: savedPath };
      },

      /**
       * Settings -> Cache -> "Clear cache". Empties the lyrics cache and waits for the emptied
       * `lyrics-cache.json` to be written by Rust (`cmd_write_user_json` resolves only after its
       * atomic write succeeded), so a filesystem error surfaces in the UI instead of a false
       * success. The in-memory translation/romanization cache goes with it; the library database,
       * settings, sidecar lyrics, audio files and artwork are user data and are left untouched.
       */
      async clearCache() {
        const removedEntries = await lyricsService.clearCache();
        clearTranslationCache(translationCache);
        await clearAiCache();
        return { removedEntries };
      },

      /** Rows for Settings -> Cache, newest first, plus the exact persisted size. */
      async listCache() {
        await lyricsCache.persistNow().catch(() => undefined);
        const stats = lyricsCache.stats();
        return {
          entries: lyricsCache.list(),
          stats: {
            entryCount: stats.entries,
            tracks: stats.tracks,
            searches: stats.searches,
            bytes: stats.bytes,
          },
        };
      },

      /** The original payloads of one entry, for the cache inspector. */
      async getCacheEntry(key: string) {
        const entry = lyricsCache.getEntry(key);
        if (!entry) return null;
        return {
          key,
          kind: entry.kind,
          trackId: entry.track.id,
          title: entry.track.title,
          artist: entry.track.artist,
          album: entry.track.album,
          duration: entry.track.duration,
          savedAt: entry.savedAt,
          candidates: [...entry.candidates, ...(entry.network?.candidates ?? [])].map(candidate => ({
            source: candidate.source,
            provider: candidate.provider,
            format: candidate.format,
            origin: candidate.origin,
            syncHint: candidate.syncHint,
            language: candidate.language,
            songwriters: candidate.songwriters,
            sourceHref: candidate.sourceHref,
            cachedAt: candidate.cachedAt,
            text: candidate.text,
          })),
        };
      },

      /**
       * Deletes a single entry and only resolves once the new file has landed, so a failed write
       * is reported instead of a false success. Only the cache file changes: the sidecar/audio
       * files and the library database are never touched.
       */
      async removeCacheEntry(key: string) {
        const removed = lyricsCache.remove(key);
        if (removed) await lyricsCache.persistNow();
        const stats = lyricsCache.stats();
        return {
          removed,
          stats: {
            entryCount: stats.entries,
            tracks: stats.tracks,
            searches: stats.searches,
            bytes: stats.bytes,
          },
        };
      },

      /** Keeps a hand-picked lyrics file in the persistent cache (fire-and-forget from the UI). */
      async cacheChosenFile(request) {
        lyricsService.rememberUserFile(request.trackId, request.path, request.text);
        lyricsCache.flush();
      },

      /** Keeps an explicitly chosen manual-search result for this track. */
      async rememberSelection(request) {
        lyricsService.rememberSelection(request.trackId, request.candidate);
        lyricsCache.flush();
      },
    },

    player: {
      async prepareAlacSource(path: string): Promise<string> {
        if (isContentUri(path)) {
          // content:// ALAC: hand the descriptor straight to the Rust decoder (D-034).
          const { fd } = await invoke<{ fd: number }>("plugin:cadence|open_media_fd", { uri: path });
          try {
            const decodedPath = await invoke<string>("cmd_prepare_alac_playback_fd", {
              fd,
              fingerprint: path,
            });
            recordDiagnosticsContentSource(path);
            return toTauriMediaUrl(decodedPath, "file", pathPlatform);
          } catch (error) {
            recordDiagnosticsError("content-alac", `${path}: ${(error as Error).message}`);
            throw error;
          }
        }
        const decodedPath = await invoke<string>("cmd_prepare_alac_playback", { sourcePath: path });
        return toTauriMediaUrl(decodedPath, "file", pathPlatform);
      },

      /**
       * Registers a `content://` descriptor with the Rust media protocol and returns the
       * `fd/` stream URL (D-034). The host-provided MIME (or the codec hint) becomes the
       * response Content-Type; re-registering the same key swaps descriptors safely.
       */
      async openContentSource(path: string, codec?: string | null): Promise<string> {
        if (!isContentUri(path)) return toTauriMediaUrl(path, "file", pathPlatform);
        const opened = await invoke<{ fd: number; mime?: string }>("plugin:cadence|open_media_fd", {
          uri: path,
        });
        try {
          await invoke("cmd_register_media_fd", {
            fd: opened.fd,
            key: path,
            mime: opened.mime || mimeForCodec(codec),
          });
        } catch (error) {
          recordDiagnosticsError("content-register", `${path}: ${(error as Error).message}`);
          throw error;
        }
        recordDiagnosticsContentSource(path);
        return toTauriMediaUrl(path, "file", pathPlatform);
      },

      async reportState(state: PlayerSnapshot): Promise<void> {
        lastPlayerState = state;
      },

      onCommand(listener: (command: MediaCommand) => void): () => void {
        commandListeners.add(listener);
        return () => {
          commandListeners.delete(listener);
        };
      },
    },

    decodeTester: {
      async deleteFiles(paths: string[]): Promise<DecodeDeleteOutcome[]> {
        // The Rust command re-validates every path against the media allowlist and reports a
        // per-file outcome; only files it actually deleted leave the library store.
        const outcomes = await invoke<DecodeDeleteOutcome[]>("cmd_decode_delete_files", { paths });
        const deletedPaths = new Set(outcomes.filter(outcome => outcome.deleted).map(outcome => outcome.path));
        if (deletedPaths.size > 0) {
          store.removeTracks(deletedPaths);
          await flushDbQueue();
          emitLibraryChanged();
        }
        return outcomes;
      },

      async exportFileList(paths: string[]) {
        if (isAndroid()) {
          // No native save dialog on Android; the decode-problem export stays desktop-only.
          return { canceled: true };
        }
        const savedPath = await invoke<string | null>("cmd_decode_export_list", { paths });
        return savedPath ? { canceled: false, path: savedPath } : { canceled: true };
      },
    },

    app: {
      async openExternal(url: string): Promise<void> {
        if (isAndroid()) {
          await invoke("plugin:cadence|open_url", { url });
          return;
        }
        await invoke("cmd_shell_open_external", { url });
      },

      async openPath(_path: string): Promise<void> {
        if (isAndroid()) {
          // There is no file-manager "reveal" on Android; callers hide this action on mobile.
          throw new Error("Revealing paths is not available on Android");
        }
        await invoke("cmd_shell_show_in_folder", { path: _path });
      },

      async chooseLyricsFile(_trackId: number) {
        if (isAndroid()) {
          try {
            const picked = await invoke<{ path: string; text: string }>(
              "plugin:cadence|pick_lyrics_file",
            );
            if (!picked) return { canceled: true };
            return { canceled: false, path: picked.path, text: picked.text };
          } catch {
            // The Kotlin side rejects with "canceled" when the SAF picker is dismissed.
            return { canceled: true };
          }
        }
        const picked = await invoke<{ path: string; text: string } | null>("cmd_pick_lyrics_file");
        if (!picked) return { canceled: true };
        return { canceled: false, path: picked.path, text: picked.text };
      },

      async chooseMvFile(_trackId: number) {
        if (isAndroid()) {
          // Music-video sidecars are a desktop file-dialog flow; the Android UI hides it.
          return { canceled: true };
        }
        const picked = await invoke<{ path: string } | null>("cmd_pick_mv_file");
        if (!picked) return { canceled: true };
        return {
          canceled: false,
          path: picked.path,
          url: toTauriMediaUrl(picked.path, "file", pathPlatform),
        };
      },

      async window(action) {
        await invoke("cmd_window_action", { action });
      },

      async setMiniPlayer(enabled: boolean): Promise<void> {
        await invoke("cmd_set_mini_player", { enabled });
      },

      async isFullScreen(): Promise<boolean> {
        return invoke<boolean>("cmd_window_is_fullscreen");
      },

      initialWindowChrome,

      async windowChrome(): Promise<WindowChromeState> {
        return invoke<WindowChromeState>("cmd_window_chrome_state");
      },

      onWindowChromeChange(listener: (state: WindowChromeState) => void): () => void {
        let active = true;
        const handles: UnlistenFn[] = [];
        let readRevision = 0;
        const refresh = () => {
          const revision = ++readRevision;
          void invoke<WindowChromeState>("cmd_window_chrome_state")
            .then(state => {
              if (active && revision === readRevision) listener(state);
            })
            .catch(() => {
              /* the window went away while the state was being read */
            });
        };
        // tao re-emits resize for maximize, restore and fullscreen transitions; focus/blur carry the
        // active-window treatment of the controls.
        void Promise.all([
          listen(TauriEvent.WINDOW_RESIZED, refresh),
          listen(TauriEvent.WINDOW_FOCUS, refresh),
          listen(TauriEvent.WINDOW_BLUR, refresh),
        ]).then(registered => {
          if (!active) {
            for (const unlisten of registered) unlisten();
            return;
          }
          handles.push(...registered);
        });
        refresh();
        return () => {
          active = false;
          for (const unlisten of handles) unlisten();
        };
      },
    },

    onMenuAction(listener: (action: string) => void): () => void {
      menuListeners.add(listener);
      return () => {
        menuListeners.delete(listener);
      };
    },

    getLastReportedPlayerState(): PlayerSnapshot | null {
      return lastPlayerState;
    },
  };

  if (typeof window !== "undefined") {
    window.cadence = api;
  }

  return {
    api,
    dispose: () => {
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("pagehide", onPageHide);
      }
      for (const unlisten of unlisteners) unlisten();
      resolveController?.abort();
      searchController?.abort();
      youtubeController?.abort();
      translateController?.abort();
      romanizeController?.abort();
      lyricsCache.flush();
      store.close();
    },
  };
}
