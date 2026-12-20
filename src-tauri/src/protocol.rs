//! Asynchronous `cadence-media` URI scheme handler with RFC 9110 HTTP Range streaming and CORS.
//!
//! Serves local audio (`file/<base64url>`), extracted cover art (`art/<base64url>`), sidecar
//! animated covers (`cover.mp4` / `cover.webm`) strictly within `MediaAllowlist` roots, and
//! registered `content://` descriptors (`fd/<base64url key>`, D-034) through [MediaFdRegistry]
//! — a descriptor is its own capability, so it deliberately bypasses the path allowlist.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[cfg(unix)]
use std::os::fd::FromRawFd;

use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use percent_encoding::percent_decode_str;
use tauri::http::{Request, Response, StatusCode};

use crate::allowlist::MediaAllowlist;

/// How many registered `content://` descriptors stay open. Playback needs at most a handful
/// (active deck + standby + preload); eviction drops the oldest `File`, closing its fd.
const MAX_REGISTERED_FDS: usize = 8;

/// Owned `content://` file descriptors handed over by Kotlin's `open_media_fd`
/// (`ParcelFileDescriptor.detachFd()` → `File::from_raw_fd`). Every entry stores the stream
/// MIME so `<audio>` receives a playable `Content-Type` even though the URI has no extension.
pub struct MediaFdRegistry {
    entries: Mutex<Vec<FdEntry>>,
}

struct FdEntry {
    key: String,
    file: File,
    mime: String,
}

impl MediaFdRegistry {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(Vec::new()),
        }
    }

    /// Takes ownership of `fd` (closing it when the entry is replaced or evicted).
    /// On non-unix targets the fd is ignored — `content://` playback is Android-only.
    pub fn insert(&self, key: String, fd: i32, mime: String) {
        #[cfg(unix)]
        {
            // SAFETY: the renderer passes a descriptor it received from `detachFd`, whose
            // ownership transferred to this call exactly once; negative fds are rejected
            // by the command before it reaches here.
            let file = unsafe { File::from_raw_fd(fd) };
            let mut entries = self.entries.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            entries.retain(|entry| entry.key != key);
            entries.push(FdEntry { key, file, mime });
            while entries.len() > MAX_REGISTERED_FDS {
                entries.remove(0);
            }
        }
        #[cfg(not(unix))]
        {
            let _ = (key, fd, mime);
        }
    }

    /// Runs `f` against the registered descriptor under the registry lock. Seeking and
    /// reading happen inside the critical section because cloned descriptors share one file
    /// description (and therefore one offset).
    pub fn with_entry<R>(&self, key: &str, f: impl FnOnce(&mut File, &str) -> R) -> Option<R> {
        let mut entries = self.entries.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let index = entries.iter().position(|entry| entry.key == key)?;
        let entry = &mut entries[index];
        Some(f(&mut entry.file, &entry.mime))
    }
}

const MAX_OPEN_RANGE_CHUNK: u64 = 4 * 1024 * 1024; // 4 MiB chunking for open-ended `bytes=N-` audio streams

fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("flac") => "audio/flac",
        Some("mp3") => "audio/mpeg",
        Some("m4a" | "mp4" | "m4b") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("wav") => "audio/wav",
        Some("ogg" | "oga") => "audio/ogg",
        Some("opus") => "audio/opus",
        Some("webm") => "video/webm",
        Some("aiff" | "aif") => "audio/aiff",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        _ => "application/octet-stream",
    }
}

fn with_cors_headers(builder: tauri::http::response::Builder) -> tauri::http::response::Builder {
    builder
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        .header("Access-Control-Allow-Headers", "Range, Content-Type")
        .header(
            "Access-Control-Expose-Headers",
            "Content-Range, Accept-Ranges, Content-Length, Content-Type",
        )
}

fn with_cache_policy(
    builder: tauri::http::response::Builder,
    is_artwork: bool,
) -> tauri::http::response::Builder {
    if is_artwork {
        // Artwork filenames are content hashes, so a cached response never becomes stale.
        builder.header("Cache-Control", "public, max-age=31536000, immutable")
    } else {
        builder
    }
}

fn plain_response(status: StatusCode, message: &'static str) -> Response<Vec<u8>> {
    with_cors_headers(Response::builder().status(status))
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub(crate) fn decode_base64url_path(encoded: &str) -> Option<String> {
    if encoded.is_empty()
        || !encoded
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .or_else(|_| URL_SAFE.decode(encoded))
        .ok()?;
    String::from_utf8(bytes).ok()
}

enum MediaTarget {
    File(String),
    Art(String),
    /// Key into [MediaFdRegistry] (the base64url-encoded `content://` URI).
    Fd(String),
}

fn parse_media_uri(uri: &tauri::http::Uri) -> Result<MediaTarget, StatusCode> {
    let host = uri.host().unwrap_or("").to_ascii_lowercase();
    let decoded_path = percent_decode_str(uri.path()).decode_utf8_lossy();
    let trimmed = decoded_path.trim_start_matches('/');

    let (kind, rest) = if host == "localhost" || host == "cadence-media.localhost" || host.is_empty()
    {
        let Some((k, r)) = trimmed.split_once('/') else {
            return Err(StatusCode::BAD_REQUEST);
        };
        (k.to_ascii_lowercase(), r.trim_start_matches('/'))
    } else {
        (host, trimmed)
    };

    if kind != "file" && kind != "art" && kind != "fd" {
        return Err(StatusCode::NOT_FOUND);
    }
    if rest.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let Some(decoded_fs_path) = decode_base64url_path(rest) else {
        return Err(StatusCode::BAD_REQUEST);
    };

    match kind.as_str() {
        "art" => Ok(MediaTarget::Art(decoded_fs_path)),
        "fd" => {
            // The key is a content URI string — printable ASCII only, bounded length.
            if decoded_fs_path.len() > 4096
                || !decoded_fs_path
                    .bytes()
                    .all(|byte| (0x20..0x7f).contains(&byte))
            {
                return Err(StatusCode::BAD_REQUEST);
            }
            Ok(MediaTarget::Fd(decoded_fs_path))
        }
        _ => Ok(MediaTarget::File(decoded_fs_path)),
    }
}

struct ByteRange {
    start: u64,
    end: u64,
}

fn parse_range_header(header: &str, total: u64) -> Option<ByteRange> {
    if total == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    // Single-range spec (`start-end`, `start-`, `-suffix`).
    let (raw_start, raw_end) = spec.split_once('-')?;
    if raw_start.is_empty() && raw_end.is_empty() {
        return None;
    }

    if raw_start.is_empty() {
        let suffix: u64 = raw_end.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some(ByteRange {
            start,
            end: total - 1,
        });
    }

    let start: u64 = raw_start.parse().ok()?;
    if start >= total {
        return None;
    }

    let end = if raw_end.is_empty() {
        (start + MAX_OPEN_RANGE_CHUNK - 1).min(total - 1)
    } else {
        let parsed_end: u64 = raw_end.parse().ok()?;
        if parsed_end < start {
            return None;
        }
        parsed_end.min(total - 1)
    };

    Some(ByteRange { start, end })
}

pub fn serve_media_request_sync(
    request: Request<Vec<u8>>,
    allowlist: &MediaAllowlist,
    fds: &MediaFdRegistry,
) -> Response<Vec<u8>> {
    if request.method() == "OPTIONS" {
        return with_cors_headers(Response::builder().status(StatusCode::NO_CONTENT))
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let target = match parse_media_uri(request.uri()) {
        Ok(t) => t,
        Err(StatusCode::NOT_FOUND) => {
            return plain_response(StatusCode::NOT_FOUND, "Unknown media host")
        }
        Err(_) => return plain_response(StatusCode::BAD_REQUEST, "Bad request"),
    };

    let is_artwork = matches!(&target, MediaTarget::Art(_));

    // Registered content:// descriptors: everything runs under the registry lock because
    // cloned descriptors share one file description (and therefore one offset).
    if let MediaTarget::Fd(key) = target {
        let served = fds.with_entry(&key, |file, mime| {
            let total = match file.metadata() {
                Ok(metadata) if metadata.is_file() => metadata.len(),
                _ => return plain_response(StatusCode::NOT_FOUND, "Not found"),
            };
            build_media_response(&request, file, total, mime, false)
        });
        return served.unwrap_or_else(|| plain_response(StatusCode::NOT_FOUND, "Not found"));
    }

    let resolved_path = match target {
        MediaTarget::Art(raw) => allowlist.resolve_contained_artwork(&raw),
        MediaTarget::File(raw) => allowlist.resolve_allowed_media(&raw),
        MediaTarget::Fd(_) => unreachable!("handled above"),
    };

    let Some(file_path) = resolved_path else {
        return plain_response(StatusCode::FORBIDDEN, "Forbidden");
    };

    let metadata = match std::fs::metadata(&file_path) {
        Ok(m) if m.is_file() => m,
        _ => return plain_response(StatusCode::NOT_FOUND, "Not found"),
    };

    let total_size = metadata.len();
    let content_type = mime_for_path(&file_path);
    let mut file = match File::open(&file_path) {
        Ok(f) => f,
        Err(_) => return plain_response(StatusCode::NOT_FOUND, "Not found"),
    };
    build_media_response(&request, &mut file, total_size, content_type, is_artwork)
}

/// RFC 9110 range (and full-body) response over an already-open descriptor.
fn build_media_response(
    request: &Request<Vec<u8>>,
    file: &mut File,
    total_size: u64,
    content_type: &str,
    is_artwork: bool,
) -> Response<Vec<u8>> {
    let is_head = request.method() == "HEAD";

    let range_header = request
        .headers()
        .get("range")
        .or_else(|| request.headers().get("Range"))
        .and_then(|v| v.to_str().ok());

    if let Some(raw_range) = range_header {
        let Some(range) = parse_range_header(raw_range, total_size) else {
            return with_cors_headers(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE))
                .header("Content-Range", format!("bytes */{total_size}"))
                .body(Vec::new())
                .unwrap_or_else(|_| Response::new(Vec::new()));
        };

        let chunk_len = (range.end - range.start + 1) as usize;
        let body = if is_head {
            Vec::new()
        } else {
            if file.seek(SeekFrom::Start(range.start)).is_err() {
                return plain_response(StatusCode::INTERNAL_SERVER_ERROR, "Seek error");
            }
            let mut buf = vec![0u8; chunk_len];
            match file.read(&mut buf) {
                Ok(n) => {
                    buf.truncate(n);
                    buf
                }
                Err(_) => return plain_response(StatusCode::INTERNAL_SERVER_ERROR, "Read error"),
            }
        };

        let actual_len = if is_head { chunk_len } else { body.len() };
        let actual_end = if actual_len > 0 {
            range.start + actual_len as u64 - 1
        } else {
            range.start
        };

        return with_cache_policy(
            with_cors_headers(Response::builder().status(StatusCode::PARTIAL_CONTENT)),
            is_artwork,
        )
        .header("Content-Type", content_type)
        .header("Accept-Ranges", "bytes")
        .header(
            "Content-Range",
            format!("bytes {}-{actual_end}/{total_size}", range.start),
        )
        .header("Content-Length", actual_len.to_string())
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    if is_head {
        return with_cache_policy(
            with_cors_headers(Response::builder().status(StatusCode::OK)),
            is_artwork,
        )
        .header("Content-Type", content_type)
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", total_size.to_string())
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let mut body = Vec::new();
    if file.seek(SeekFrom::Start(0)).is_err()
        || file.read_to_end(&mut body).is_err()
    {
        return plain_response(StatusCode::NOT_FOUND, "Not found");
    }

    with_cache_policy(
        with_cors_headers(Response::builder().status(StatusCode::OK)),
        is_artwork,
    )
    .header("Content-Type", content_type)
    .header("Accept-Ranges", "bytes")
    .header("Content-Length", body.len().to_string())
    .body(body)
    .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn handle_async_media_protocol(
    allowlist: Arc<MediaAllowlist>,
    fds: Arc<MediaFdRegistry>,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    tauri::async_runtime::spawn_blocking(move || {
        let response = serve_media_request_sync(request, &allowlist, &fds);
        responder.respond(response);
    });
}
