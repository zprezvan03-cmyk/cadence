/**
 * Android media service sync + Kotlin → renderer command bridge.
 *
 * Keeps `CadenceMediaService` (foreground notification / lock screen / MediaSession) in step
 * with the player store, handles transport commands the service sends back (`play`, `pause`,
 * `next`, `previous`, `seek`) and answers the native back button (`__cadenceHandleBack`).
 *
 * Desktop builds: every entry point is a no-op — no invokes, no timers, no listeners.
 */

import { invoke } from "@tauri-apps/api/core";
import { isAndroid } from "../../shared/platform";
import { parseMediaUrl } from "../../main/media/protocolHandler";
import { activateDebugLogger } from "../app/debugLogger";
import { setDiagnosticsDebugBuild } from "../app/diagnostics";
import { currentQueueEntry, usePlayer } from "../state/playerStore";
import { useUi } from "../state/uiStore";

interface MediaUpdateArgs {
  active: boolean;
  playing: boolean;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  positionMs: number;
  artworkPath: string | null;
  shuffle: boolean;
  repeat: string;
}

let started = false;
/** Once playback has run this session the service stays alive for paused-state controls. */
let becameActive = false;
let notificationRequested = false;
let lastPushedKey = "";
let lastPositionPushAt = 0;

function artworkPathFor(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = parseMediaUrl(url);
    return "error" in parsed ? null : parsed.decodedPath;
  } catch {
    return null;
  }
}

function currentArgs(): MediaUpdateArgs | null {
  const state = usePlayer.getState();
  const entry = currentQueueEntry(state);
  const item = entry?.item ?? null;
  if (state.isPlaying) becameActive = true;
  if (!item) becameActive = false;
  return {
    active: becameActive,
    playing: state.isPlaying,
    title: item?.title ?? "",
    artist: item?.artistLabel ?? "",
    album: item?.albumLabel ?? "",
    durationMs: Math.round((state.duration || item?.durationSeconds || 0) * 1000),
    positionMs: Math.round(Math.max(0, state.position) * 1000),
    artworkPath: artworkPathFor(item?.artworkUrl ?? null),
    shuffle: state.shuffle,
    repeat: state.repeat,
  };
}

async function pushToService(force: boolean): Promise<void> {
  if (!isAndroid()) return;
  const args = currentArgs();
  if (!args) return;
  // Skip the invoke when nothing visible changed and the position is fresh enough; the
  // service refreshes MediaSession position from every forced push instead.
  const key = [
    args.active,
    args.playing,
    args.title,
    args.artist,
    args.album,
    args.durationMs,
    args.artworkPath ?? "",
    args.shuffle,
    args.repeat,
  ].join("|");
  const now = Date.now();
  if (!force && key === lastPushedKey && now - lastPositionPushAt < 1000) return;
  lastPushedKey = key;
  lastPositionPushAt = now;
  try {
    await invoke("plugin:cadence|media_update", { ...args });
    if (args.active && !notificationRequested) {
      notificationRequested = true;
      // Best effort: only ever prompts while the user is actively playing something.
      void invoke("plugin:cadence|check_notification_permission")
        .then(result => {
          if (!(result as { granted: boolean }).granted) {
            return invoke("plugin:cadence|request_notification_permission");
          }
        })
        .catch(() => undefined);
    }
  } catch (error) {
    console.warn("[Cadence] media_update failed:", error);
  }
}

/** Transport events pushed by Kotlin (notification buttons, MediaSession, hardware keys). */
function installMediaCommandHandler(): void {
  (window as unknown as { __cadenceMediaCommand?: (cmd: string, arg?: number) => void })
    .__cadenceMediaCommand = (cmd, arg) => {
    const player = usePlayer.getState();
    switch (cmd) {
      case "play":
        if (!player.isPlaying) void player.toggle();
        break;
      case "pause":
        if (player.isPlaying) void player.toggle();
        break;
      case "toggle":
        void player.toggle();
        break;
      case "next":
        void player.next();
        break;
      case "previous":
        player.previous();
        break;
      case "seek":
        if (typeof arg === "number" && Number.isFinite(arg)) player.seek(arg);
        break;
      default:
        break;
    }
  };
}

/**
 * Native back button: close overlays first, then pop in-app navigation; returning false makes
 * MainActivity background the task (while playing) or finish (idle).
 */
function installBackHandler(): void {
  (window as unknown as { __cadenceHandleBack?: () => boolean }).__cadenceHandleBack = () => {
    const ui = useUi.getState();
    if (ui.trackEditorId !== null) {
      ui.closeTrackEditor();
      return true;
    }
    if (ui.playlistPicker) {
      ui.closePlaylistPicker();
      return true;
    }
    if (ui.shortcutsHelpOpen) {
      ui.setShortcutsHelpOpen(false);
      return true;
    }
    if (ui.queueOpen) {
      ui.toggleQueue(false);
      return true;
    }
    if (ui.nowPlayingOpen) {
      ui.closeNowPlaying();
      return true;
    }
    // Walk hash history back one step when we are not on the root route.
    if (ui.route.name !== "home") {
      ui.goBack();
      return true;
    }
    return false;
  };
}

/** Starts all Android-only sync. Safe to call multiple times; inert on desktop. */
export function startAndroidMediaSync(): void {
  if (!isAndroid() || started) return;
  started = true;

  installMediaCommandHandler();
  installBackHandler();

  // Debug logger: only a debuggable APK (ApplicationInfo.FLAG_DEBUGGABLE) activates it, so
  // release builds keep zero logging overhead and no floating panel. The same flag gates the
  // Settings → Library diagnostics panel (D-038).
  void invoke("plugin:cadence|debug_state")
    .then(result => {
      const debugBuild = Boolean((result as { debugBuild?: boolean }).debugBuild);
      activateDebugLogger(debugBuild);
      setDiagnosticsDebugBuild(debugBuild);
    })
    .catch(() => activateDebugLogger(false));

  usePlayer.subscribe(() => {
    void pushToService(false);
  });
  // Position keeps advancing while playing without a store "change" to the visible key.
  window.setInterval(() => {
    if (usePlayer.getState().isPlaying) void pushToService(true);
  }, 1000);
  // First paint may happen before the bridge flag flips; push once more when we become visible.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void pushToService(true);
  });

  void pushToService(true);
}
