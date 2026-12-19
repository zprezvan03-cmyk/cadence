/**
 * Runtime platform detection shared by the bridge, player store and UI.
 *
 * Two signals, in order of authority:
 *  1. `bootstrap.platform` from Rust (`std::env::consts::OS`) — authoritative once the bridge
 *     has booted; the bridge calls `setRuntimePlatformKind()` with it.
 *  2. The user agent — a safe early approximation before bootstrap resolves (the renderer is
 *     only ever hosted by the app itself, so the UA cannot be a desktop browser).
 *
 * Desktop builds keep this module inert: `isAndroid()` simply returns false.
 */

export type RuntimePlatformKind = "desktop" | "android";

function detectFromUserAgent(): RuntimePlatformKind {
  if (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)) {
    return "android";
  }
  return "desktop";
}

let runtimeKind: RuntimePlatformKind = detectFromUserAgent();

export function setRuntimePlatformKind(kind: RuntimePlatformKind): void {
  runtimeKind = kind;
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("is-android", isAndroid());
  }
}

export function platformKindFromBootstrap(platform: string): RuntimePlatformKind {
  return platform === "android" ? "android" : "desktop";
}

/** True only inside the Android app (never in desktop builds or dev browsers). */
export function isAndroid(): boolean {
  return runtimeKind === "android";
}

// Mirror the runtime platform onto <html> so CSS can pick Android-specific presentation
// (touch sizes, mini-player row collapse) without guessing from the viewport alone.
// Guarded for non-DOM contexts (tests, backend imports).
if (typeof document !== "undefined") {
  document.documentElement.classList.toggle("is-android", isAndroid());
}
