import { audioEngine } from "./engine";
import { ActualPlayClock } from "./actualPlayTime";

const clock = new ActualPlayClock();
const id = crypto.randomUUID();
let baseline: number | null = null;
let lastSaved = 0;
let initialLoad: Promise<void> | null = null;
let element = audioEngine.element;
let seeking = false;
let waiting = false;
const api = () => window.cadence?.actualPlayTime;
const position = () => Number.isFinite(element.currentTime) ? element.currentTime : 0;
const rate = () => element.playbackRate || 1;
const sample = () => clock.sample(position(), rate());
const stop = () => clock.stop(position(), rate());
const start = () => {
  if (!waiting && !element.paused && !element.ended && !element.seeking && !element.error && element.readyState >= 3) {
    clock.start(position(), rate());
  }
};
const onPlaying = () => { waiting = false; start(); };
const onWaiting = () => { waiting = true; stop(); };
const onPause = () => { if (element.paused) stop(); };
const onSeeking = () => { seeking = true; clock.discontinuity(); };
const onSeeked = () => { seeking = false; start(); };
const onTime = () => { if (!seeking && !element.seeking) sample(); };
const events: Array<[string, EventListener]> = [
  ["playing", onPlaying], ["pause", onPause], ["waiting", onWaiting],
  ["ended", stop], ["error", stop], ["emptied", stop], ["seeking", onSeeking],
  ["seeked", onSeeked], ["timeupdate", onTime], ["ratechange", sample],
];
function bind(): void { for (const [name, handler] of events) element.addEventListener(name, handler); }
function unbind(): void { for (const [name, handler] of events) element.removeEventListener(name, handler); }
bind();
audioEngine.on("playTimeBoundary", stop);
audioEngine.on("source", ({ element: next }) => {
  stop(); unbind(); element = next; seeking = false; waiting = false; bind(); start();
});

function loadBaseline(): Promise<void> {
  if (baseline !== null) return Promise.resolve();
  if (!initialLoad) {
    initialLoad = (async () => {
      // Saves wait for this read, so the session's own writes are not included in baseline.
      const stored = await api()!.get();
      baseline = Math.max(0, stored - lastSaved);
    })().finally(() => { initialLoad = null; });
  }
  return initialLoad;
}

// High-water marks are idempotent: overlapping saves, retries, and out-of-order IPC cannot
// double count or overwrite a later value. The historical track-start rows remain untouched.
export async function flushActualPlayTime(): Promise<void> {
  if (!seeking && !element.seeking) sample();
  const value = clock.milliseconds;
  if (!api() || value <= lastSaved) return;
  try {
    try { await loadBaseline(); } catch { /* A failed read must not block saving. */ }
    await api()!.save(id, value);
    lastSaved = Math.max(lastSaved, value);
  } catch (error) { console.error("[Cadence] Could not save actual play time", error); }
}
export async function getActualPlaySeconds(): Promise<number | null> {
  if (!api()) return null;
  if (baseline === null) {
    try { await loadBaseline(); }
    catch (error) { console.error("[Cadence] Could not load actual play time", error); return null; }
  }
  if (!seeking && !element.seeking) sample();
  return (Math.max(0, baseline ?? 0) + clock.milliseconds) / 1000;
}
window.setInterval(() => { void flushActualPlayTime(); }, 15000);
window.addEventListener("pagehide", () => { stop(); void flushActualPlayTime(); });
window.addEventListener("pageshow", start);
