/**
 * Debug logger for Cadence — active only in debug builds (and dev browsers).
 *
 * Android: entries are mirrored to logcat through `plugin:cadence|log` (tag `Cadence`), so
 * `adb logcat -s Cadence` shows them next to the Kotlin side. The floating panel is mounted
 * only when the runtime reports a debuggable build (or `import.meta.env.DEV` on desktop),
 * which keeps release APKs completely silent — no panel, no console patching, no invokes.
 */

import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { isAndroid } from "../../shared/platform";

export type DebugLevel = "debug" | "info" | "warn" | "error";

export interface DebugEntry {
  at: number;
  level: DebugLevel;
  message: string;
}

const MAX_ENTRIES = 500;
let forwardToLogcat = false;
let consolePatched = false;

interface DebugLogState {
  enabled: boolean;
  open: boolean;
  entries: DebugEntry[];
  setEnabled: (enabled: boolean) => void;
  toggleOpen: () => void;
  append: (entry: DebugEntry) => void;
}

export const useDebugLog = create<DebugLogState>()(set => ({
  enabled: false,
  open: false,
  entries: [],
  setEnabled: enabled => set({ enabled, entries: enabled ? [] : [] }),
  toggleOpen: () => set(state => ({ open: !state.open })),
  append: entry =>
    set(state => ({
      entries: [...state.entries.slice(-(MAX_ENTRIES - 1)), entry],
    })),
}));

function emit(level: DebugLevel, message: string): void {
  const state = useDebugLog.getState();
  if (!state.enabled) return;
  state.append({ at: Date.now(), level, message });
  if (forwardToLogcat) {
    void invoke("plugin:cadence|log", { level, message }).catch(() => undefined);
  }
}

export function debugLog(level: DebugLevel, message: string): void {
  emit(level, message);
}

function patchConsole(): void {
  if (consolePatched) return;
  consolePatched = true;
  const wrap =
    (level: DebugLevel, original: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      original.apply(console, args);
      emit(level, args.map(String).join(" "));
    };
  console.error = wrap("error", console.error.bind(console));
  console.warn = wrap("warn", console.warn.bind(console));
}

/**
 * Activates the logger. `debugBuild` comes from `plugin:cadence|debug_state`
 * (`ApplicationInfo.FLAG_DEBUGGABLE`); desktop dev mode enables the panel without forwarding.
 */
export function activateDebugLogger(debugBuild: boolean): void {
  const enabled = debugBuild || import.meta.env.DEV;
  if (!enabled) return;
  forwardToLogcat = debugBuild && isAndroid();
  useDebugLog.getState().setEnabled(true);
  patchConsole();
  emit("info", `Debug logger active (android=${isAndroid()}, forward=${forwardToLogcat})`);
}
