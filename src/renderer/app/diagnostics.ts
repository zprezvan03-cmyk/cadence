/**
 * Debug-build diagnostics (D-038): permission state, MediaStore scan stats and the last
 * playback/content errors, surfaced in Settings → Library. Release builds only ever hold
 * this tiny in-memory state — the panel itself is gated on `debug_state.debugBuild`.
 */

export interface DiagnosticsPermission {
  granted: boolean;
  manageGranted: boolean;
  sdkInt: number;
  mode: string;
}

export interface DiagnosticsScan {
  count: number;
  mediaStoreCount: number;
  queryMs: number;
  totalMs: number;
  at: number;
}

export interface DiagnosticsError {
  source: string;
  message: string;
  at: number;
}

export interface DiagnosticsState {
  debugBuild: boolean;
  permission: DiagnosticsPermission | null;
  lastScan: DiagnosticsScan | null;
  lastError: DiagnosticsError | null;
  lastContentSource: string | null;
}

let state: DiagnosticsState = {
  debugBuild: false,
  permission: null,
  lastScan: null,
  lastError: null,
  lastContentSource: null,
};

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to diagnostics changes; returns an unsubscribe function. */
export function subscribeDiagnostics(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getDiagnostics(): DiagnosticsState {
  return state;
}

export function setDiagnosticsDebugBuild(debugBuild: boolean): void {
  if (state.debugBuild === debugBuild) return;
  state = { ...state, debugBuild };
  notify();
}

export function recordDiagnosticsPermission(permission: DiagnosticsPermission | null): void {
  state = { ...state, permission };
  notify();
}

export function recordDiagnosticsScan(scan: DiagnosticsScan | null): void {
  state = { ...state, lastScan: scan };
  notify();
}

export function recordDiagnosticsError(source: string, message: string): void {
  state = { ...state, lastError: { source, message: message.slice(0, 500), at: Date.now() } };
  notify();
}

export function recordDiagnosticsContentSource(uri: string | null): void {
  if (state.lastContentSource === uri) return;
  state = { ...state, lastContentSource: uri };
  notify();
}

/** Copies the whole snapshot as pretty JSON; returns false when the clipboard is blocked. */
export async function copyDiagnosticsSnapshot(extra?: Record<string, unknown>): Promise<boolean> {
  const payload = JSON.stringify(
    {
      ...state,
      ...extra,
      href: typeof location !== "undefined" ? location.href : null,
      at: new Date().toISOString(),
    },
    null,
    2
  );
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(payload);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement("textarea");
    area.value = payload;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
