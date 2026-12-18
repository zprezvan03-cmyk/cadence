/**
 * Floating debug log panel — debug builds only (see `activateDebugLogger`).
 * Sits above the mobile bottom nav / desktop player bar; toggled from a small pill button.
 */

import { Bug, X } from "lucide-react";
import { useDebugLog } from "./debugLogger";

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function DebugLogPanel() {
  const enabled = useDebugLog(state => state.enabled);
  const open = useDebugLog(state => state.open);
  const entries = useDebugLog(state => state.entries);
  const toggleOpen = useDebugLog(state => state.toggleOpen);
  if (!enabled) return null;
  return (
    <div className="debug-log" data-open={open || undefined}>
      <button
        type="button"
        className="debug-log__toggle"
        aria-label={open ? "Close debug log" : "Open debug log"}
        onClick={toggleOpen}
      >
        {open ? <X size={16} /> : <Bug size={16} />}
      </button>
      {open ? (
        <div className="debug-log__panel" role="log" aria-label="Debug log">
          <div className="debug-log__head">
            <strong>Debug log</strong>
            <span>{entries.length} entries</span>
          </div>
          <ol className="debug-log__list">
            {entries.map((entry, index) => (
              <li key={`${entry.at}-${index}`} data-level={entry.level}>
                <time>{TIME_FORMAT.format(entry.at)}</time>
                <span>{entry.message}</span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}
