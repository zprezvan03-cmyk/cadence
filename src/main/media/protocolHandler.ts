/**
 * Pure `cadence-media` URL helpers and request handler, kept free of desktop-runtime and Node
 * imports so WebView2, unit tests and integration harnesses all exercise the exact same audio and
 * artwork containment logic. Written for Cadence.
 */

import {
  MediaAllowlist,
  detectRuntimePlatform,
  resolveContainedPath,
  resolvePathApi,
  stripWindowsDevicePrefix,
  win32Path,
  type PathPlatform,
} from "./allowlist";
import { isAndroid } from "../../shared/platform";

export const MEDIA_SCHEME = "cadence-media";

export const MEDIA_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, Content-Type",
};

export { MediaAllowlist };
export type { PathPlatform };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export function encodePath(path: string): string {
  const bytes = utf8Encoder.encode(path);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodePath(encoded: string): string | null {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Android Scoped Storage sources (MediaStore / SAF). They are streamed through registered
 * file descriptors (`fd/<key>` in the Rust protocol), never through path resolution —
 * `posix.resolve("content://…")` would corrupt the URI.
 */
export function isContentUri(path: string | null | undefined): boolean {
  return typeof path === "string" && (path.startsWith("content://") || path.startsWith("document://"));
}

export function toMediaUrl(path: string, kind: "file" | "art" = "file", platform?: PathPlatform): string {
  if (kind === "file" && isContentUri(path)) {
    return `${MEDIA_SCHEME}://fd/${encodePath(path)}`;
  }
  const pathApi = resolvePathApi(platform, path);
  const normalized = pathApi === win32Path ? pathApi.resolve(stripWindowsDevicePrefix(path)) : pathApi.resolve(path);
  return `${MEDIA_SCHEME}://${kind}/${encodePath(normalized)}`;
}

/**
 * Formats a `cadence-media` URL for Tauri's URI scheme router:
 * - Windows WebView2 maps custom protocols to `http://<scheme>.localhost/<path>`
 * - Android's WebView has no custom-scheme API at all, so wry serves registered schemes through
 *   the same `http(s)://<scheme>.localhost/<path>` workaround: its request handler reverts the
 *   URL back to `cadence-media://localhost/<path>` before our protocol handler runs
 *   (`wry::custom_protocol_workaround`). The app page itself is served over `http://tauri.localhost`,
 *   so `http://` here is same-origin-scheme and never hits the network stack (the request is
 *   intercepted in-process).
 * - macOS / Linux map custom protocols to `<scheme>://localhost/<path>`
 */
export function toTauriMediaUrl(
  path: string,
  kind: "file" | "art" = "file",
  platform: PathPlatform = detectRuntimePlatform()
): string {
  // content:// sources ride the `fd/` route (D-034): the key is the URI itself, registered
  // descriptors resolve it at request time.
  if (kind === "file" && isContentUri(path)) {
    const encodedKey = encodePath(path);
    if (platform === "win32" || isAndroid()) {
      return `http://${MEDIA_SCHEME}.localhost/fd/${encodedKey}`;
    }
    return `${MEDIA_SCHEME}://localhost/fd/${encodedKey}`;
  }
  const pathApi = resolvePathApi(platform, path);
  const normalized = pathApi === win32Path ? pathApi.resolve(stripWindowsDevicePrefix(path)) : pathApi.resolve(path);
  const encoded = encodePath(normalized);
  if (platform === "win32" || isAndroid()) {
    return `http://${MEDIA_SCHEME}.localhost/${kind}/${encoded}`;
  }
  return `${MEDIA_SCHEME}://localhost/${kind}/${encoded}`;
}

export function artworkUrl(artworkDirectory: string, fileName: string, platform?: PathPlatform): string {
  const pathApi = resolvePathApi(platform, artworkDirectory);
  return `${MEDIA_SCHEME}://art/${encodePath(pathApi.join(artworkDirectory, fileName))}`;
}

export function tauriArtworkUrl(
  artworkDirectory: string,
  fileName: string,
  platform: PathPlatform = detectRuntimePlatform()
): string {
  const pathApi = resolvePathApi(platform, artworkDirectory);
  return toTauriMediaUrl(pathApi.join(artworkDirectory, fileName), "art", platform);
}

/**
 * Infers an image MIME type from a `cadence-media` artwork URL (decoding the base64url filename
 * when needed) so OS media sessions (`navigator.mediaSession` / Windows SMTC) receive the exact
 * artwork format (`image/png`, `image/webp`, `image/gif`, `image/bmp`, or `image/jpeg`).
 */
export function inferArtworkMimeType(artworkUrl: string): string {
  try {
    const parsed = new URL(artworkUrl);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const tail = segments[segments.length - 1] ?? "";
    const decoded = (decodePath(tail) ?? parsed.pathname).toLowerCase();
    if (decoded.endsWith(".png")) return "image/png";
    if (decoded.endsWith(".webp")) return "image/webp";
    if (decoded.endsWith(".gif")) return "image/gif";
    if (decoded.endsWith(".bmp")) return "image/bmp";
  } catch {
    /* fall through */
  }
  return "image/jpeg";
}

/**
 * Parses both host-routed (`cadence-media://file/<b64>`) and Tauri path-routed
 * (`http://cadence-media.localhost/file/<b64>`, `cadence-media://localhost/file/<b64>`) media URLs.
 */
export function parseMediaUrl(
  rawUrl: string
): { kind: "file" | "art" | "fd"; decodedPath: string } | { error: "bad-request" | "not-found" } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { error: "bad-request" };
  }

  let kind: string = url.host.toLowerCase();
  let rawPath = decodeURIComponent(url.pathname).replace(/^\/+/, "");

  if (kind === "localhost" || kind === `${MEDIA_SCHEME}.localhost`) {
    const slash = rawPath.indexOf("/");
    if (slash === -1) return { error: "bad-request" };
    kind = rawPath.slice(0, slash).toLowerCase();
    rawPath = rawPath.slice(slash + 1).replace(/^\/+/, "");
  }

  if (kind !== "file" && kind !== "art" && kind !== "fd") {
    return { error: "not-found" };
  }
  if (!rawPath) return { error: "bad-request" };
  const decodedPath = decodePath(rawPath);
  if (!decodedPath) return { error: "bad-request" };

  return { kind, decodedPath };
}

export interface ServeOptions {
  allowlist: MediaAllowlist;
  artworkDirectory: string;
  platform?: PathPlatform;
  serve: (path: string, request: Request) => Promise<Response>;
}

export async function handleMediaRequest(request: Request, options: ServeOptions): Promise<Response> {
  try {
    const parsed = parseMediaUrl(request.url);
    if ("error" in parsed) {
      return parsed.error === "not-found"
        ? new Response("Unknown media host", { status: 404, headers: MEDIA_CORS_HEADERS })
        : new Response("Bad request", { status: 400, headers: MEDIA_CORS_HEADERS });
    }

    if (parsed.kind === "art") {
      const artworkPath = resolveContainedPath(options.artworkDirectory, parsed.decodedPath, options.platform);
      if (!artworkPath) {
        return new Response("Forbidden", { status: 403, headers: MEDIA_CORS_HEADERS });
      }
      return await options.serve(artworkPath, request);
    }

    if (parsed.kind === "fd") {
      // Registered descriptors exist only inside the Android host's Rust protocol.
      return new Response("Unknown media source", { status: 404, headers: MEDIA_CORS_HEADERS });
    }

    const allowedPath = options.allowlist.resolveAllowedPath(parsed.decodedPath);
    if (!allowedPath) {
      return new Response("Forbidden", { status: 403, headers: MEDIA_CORS_HEADERS });
    }
    return await options.serve(allowedPath, request);
  } catch (error) {
    console.error("[Cadence] media protocol error:", error);
    return new Response("Server error", { status: 500, headers: MEDIA_CORS_HEADERS });
  }
}
