/**
 * Debug-build diagnostics (D-038): storage-permission state, MediaStore scan stats and the
 * last playback/content error, rendered inside Settings → Library. Gated on
 * `debug_state.debugBuild` (or a dev server), so release builds never show the panel.
 */

import { useEffect, useState } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import {
  copyDiagnosticsSnapshot,
  getDiagnostics,
  recordDiagnosticsPermission,
  subscribeDiagnostics,
  type DiagnosticsState,
} from "../../app/diagnostics";
import { isAndroid } from "../../../shared/platform";
import { useLibrary } from "../../state/libraryStore";

function formatTime(timestamp: number | null | undefined): string {
  if (!timestamp) return "—";
  return new Date(timestamp).toLocaleTimeString();
}

export function DiagnosticsPanel() {
  const [diag, setDiag] = useState<DiagnosticsState>(getDiagnostics);
  const [copied, setCopied] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const scanning = useLibrary(state => state.scanning);
  const rescan = useLibrary(state => state.rescan);

  useEffect(() => subscribeDiagnostics(() => setDiag(getDiagnostics())), []);

  if (!diag.debugBuild && !import.meta.env.DEV) return null;

  const permission = diag.permission;
  const scan = diag.lastScan;

  const reRequest = async () => {
    if (requesting) return;
    setRequesting(true);
    try {
      const result = await invoke<{ granted: boolean; manageGranted?: boolean }>(
        "plugin:cadence|request_storage_access"
      );
      recordDiagnosticsPermission({
        granted: result.granted === true,
        manageGranted: result.manageGranted ?? permission?.manageGranted ?? false,
        sdkInt: permission?.sdkInt ?? 0,
        mode: permission?.mode ?? "legacy",
      });
      if (result.granted) void rescan();
    } catch (error) {
      recordDiagnosticsPermission({
        granted: false,
        manageGranted: permission?.manageGranted ?? false,
        sdkInt: permission?.sdkInt ?? 0,
        mode: permission?.mode ?? "legacy",
      });
      console.warn("[Cadence] permission re-request failed:", error);
    } finally {
      setRequesting(false);
    }
  };

  const copy = async () => {
    const ok = await copyDiagnosticsSnapshot({
      android: isAndroid(),
      scanning,
      trackCount: useLibrary.getState().snapshot?.tracks.length ?? null,
    });
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div className="settings-subsection" data-testid="diagnostics-panel">
      <h3>Diagnostics</h3>
      <p className="muted">
        Debug-build readout: storage permission, MediaStore scan timing and the last playback
        error. Nothing here is sent anywhere — Copy writes JSON to the clipboard.
      </p>
      <dl className="diagnostics-grid">
        <dt>Platform</dt>
        <dd>
          {isAndroid() ? "Android" : "Desktop"}
          {permission ? ` · API ${permission.sdkInt} (${permission.mode})` : ""}
        </dd>
        <dt>Media permission</dt>
        <dd>
          {permission
            ? permission.granted
              ? "granted"
              : "NOT granted"
            : isAndroid()
              ? "unknown"
              : "n/a (desktop)"}
          {permission?.manageGranted ? " · all-files also granted" : ""}
        </dd>
        <dt>MediaStore</dt>
        <dd>
          {scan
            ? `${scan.mediaStoreCount} indexed · ${scan.count} scanned · query ${scan.queryMs} ms · total ${scan.totalMs} ms · ${formatTime(scan.at)}`
            : "no scan yet"}
        </dd>
        <dt>Last content URI</dt>
        <dd className="diagnostics-break">{diag.lastContentSource ?? "—"}</dd>
        <dt>Last error</dt>
        <dd className="diagnostics-break">
          {diag.lastError
            ? `[${diag.lastError.source}] ${diag.lastError.message} · ${formatTime(diag.lastError.at)}`
            : "—"}
        </dd>
      </dl>
      <div className="heading-actions">
        {isAndroid() ? (
          <button type="button" onClick={() => void reRequest()} disabled={requesting || scanning}>
            <RefreshCw size={16} /> {requesting ? "Requesting…" : "Re-request permission"}
          </button>
        ) : null}
        <button type="button" onClick={() => void copy()}>
          <Copy size={16} /> {copied ? "Copied" : "Copy debug info"}
        </button>
      </div>
    </div>
  );
}
