//! Scoped Tauri IPC commands for Cadence.
//!
//! Every command validates its inputs (path containment against `MediaAllowlist`, strict SHA-1
//! artwork filenames, `http`/`https` URL schemes, and bounded read sizes) before performing OS I/O.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

#[cfg(unix)]
use std::os::fd::FromRawFd;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::{InvokeBody, Response as IpcResponse};
use tauri::{State, WebviewWindow};
use tokio::sync::oneshot;

use crate::allowlist::MediaAllowlist;
use crate::db::{DbMutation, DbSnapshot, HistoryCursor, LibraryDb, TrackIntelligenceRow};
use crate::protocol::MediaFdRegistry;

const MAX_CHUNK_READ_BYTES: usize = 4 * 1024 * 1024;
const MAX_SIDECAR_TEXT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_SCAN_DEPTH: usize = 32;
/// Ceiling for one artist picture download; some CDNs serve original uploads of several MB.
const MAX_IMAGE_DOWNLOAD_BYTES: usize = 8 * 1024 * 1024;

const AUDIO_EXTENSIONS: &[&str] = &[
    "flac", "mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "mp4", "m4b", "aiff", "aif", "webm",
];
const LYRICS_EXTENSIONS: &[&str] = &["lrc", "ttml", "qrc", "srt", "txt"];
const MV_EXTENSIONS: &[&str] = &["mp4", "webm", "mov", "m4v"];
const SKIP_DIRECTORIES: &[&str] = &[
    "node_modules",
    ".git",
    ".svn",
    "$RECYCLE.BIN",
    "System Volume Information",
    ".Trash",
    ".Trashes",
    "@eaDir",
];

pub struct AppState {
    pub app_data_dir: PathBuf,
    pub artwork_dir: PathBuf,
    pub alac_cache_dir: PathBuf,
    pub allowlist: Arc<MediaAllowlist>,
    pub db: Arc<LibraryDb>,
    pub http_client: reqwest::Client,
    pub active_http_aborts: Mutex<HashMap<String, oneshot::Sender<()>>>,
    pub pending_open_files: Mutex<Vec<String>>,
    /// Registered `content://` descriptors for Android playback (D-034).
    pub media_fds: Arc<MediaFdRegistry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapPayload {
    pub app_data_dir: String,
    pub artwork_dir: String,
    pub platform: &'static str,
    pub arch: &'static str,
    pub app_version: String,
    pub tauri_version: &'static str,
    pub settings_json: Option<String>,
    pub lyrics_cache_json: Option<String>,
    pub lyrics_ai_cache_json: Option<String>,
    /// Cached artist profile-picture index (`artist-images.json`); see `src/shared/artistImageCache.ts`.
    pub artist_images_json: Option<String>,
    pub db_snapshot: DbSnapshot,
    pub startup_files: Vec<String>,
    /// False when the OS draws no window frame, so the renderer draws its own title bar.
    pub undecorated: bool,
}

/// Window frame state the renderer needs to draw Cadence's integrated title bar.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowChromeState {
    pub undecorated: bool,
    pub maximized: bool,
    pub fullscreen: bool,
    pub focused: bool,
}

fn read_window_chrome(window: &WebviewWindow) -> WindowChromeState {
    WindowChromeState {
        undecorated: !window.is_decorated().unwrap_or(true),
        maximized: window.is_maximized().unwrap_or(false),
        fullscreen: window.is_fullscreen().unwrap_or(false),
        focused: window.is_focused().unwrap_or(true),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkedAudioFile {
    pub path: String,
    pub size: u64,
    pub mtime_ms: f64,
    pub has_sidecar_lyrics: bool,
    pub animated_art_path: Option<String>,
    pub mv_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanErrorEntry {
    pub path: String,
    pub reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WalkResultPayload {
    pub files: Vec<WalkedAudioFile>,
    pub errors: Vec<ScanErrorEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedLyricsFile {
    pub path: String,
    pub text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedMvFile {
    pub path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodeDeleteOutcome {
    pub path: String,
    pub deleted: bool,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpFetchResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpFetchArgs {
    pub request_id: String,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub timeout_ms: u64,
    /// HTTP method; absent keeps the historical GET-only behaviour.
    #[serde(default)]
    pub method: Option<String>,
    /// Optional request body for POST-style calls (e.g. last.fm scrobbling).
    #[serde(default)]
    pub body: Option<String>,
}

fn atomic_write_utf8(target: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = target.with_extension("json.tmp");
    std::fs::write(&tmp, content.as_bytes()).map_err(|e| e.to_string())?;
    // Replace in place on the same filesystem. Removing the Windows destination
    // first would lose the last saved settings if the rename fails.
    std::fs::rename(&tmp, target).map_err(|e| e.to_string())
}

pub fn is_audio_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| AUDIO_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn is_lyrics_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| LYRICS_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn mtime_milliseconds(meta: &std::fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn animated_art_candidate_names(audio_path: &Path) -> Vec<String> {
    let stem = audio_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    vec![
        "cover.mp4".to_string(),
        "cover.webm".to_string(),
        format!("{stem}.mp4"),
        format!("{stem}.webm"),
        format!("{stem}-animated.mp4"),
    ]
}

fn mv_candidate_names(audio_path: &Path) -> Vec<String> {
    let stem = audio_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let mut out = Vec::with_capacity(MV_EXTENSIONS.len() * 2);
    for ext in MV_EXTENSIONS {
        out.push(format!("{stem}-mv.{ext}"));
    }
    for ext in MV_EXTENSIONS {
        out.push(format!("{stem}.{ext}"));
    }
    out
}

/// Extracts the video file paths behind persisted manual MV bindings (`mvBackground.bindings`
/// in settings.json, values are `cadence-media` URLs produced at pick time).
///
/// A picked MV outside the library folders is allowlisted only in memory by
/// `cmd_pick_mv_file`, so without reseeding from settings on every launch the media protocol
/// 403s the persisted binding after a restart and the override looks lost. Values that do
/// not decode to a video path are ignored; a missing file is still returned (the renderer
/// already falls back gracefully when the video cannot load).
fn mv_file_paths_from_settings(settings_json: &str) -> Vec<PathBuf> {
    let Ok(value) = serde_json::from_str::<Value>(settings_json) else {
        return Vec::new();
    };
    let Some(bindings) = value
        .get("mvBackground")
        .and_then(|mv| mv.get("bindings"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };

    let mut paths = Vec::new();
    for binding in bindings.values() {
        let Some(raw) = binding.as_str() else { continue };
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        // Media URLs carry the path base64url-encoded as the final segment, in every routing
        // shape (`http://cadence-media.localhost/file/<enc>`, `cadence-media://localhost/...`,
        // `cadence-media://file/<enc>`).
        let last_segment = raw.rsplit('/').next().unwrap_or(raw);
        let decoded = crate::protocol::decode_base64url_path(last_segment)
            .filter(|path| has_mv_extension(Path::new(path)));
        if let Some(path) = decoded {
            paths.push(PathBuf::from(path));
            continue;
        }
        // Tolerate a raw filesystem path stored as the binding value.
        let raw_path = Path::new(raw);
        if raw_path.is_absolute() && has_mv_extension(raw_path) {
            paths.push(raw_path.to_path_buf());
        }
    }
    paths
}

fn has_mv_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| MV_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn build_audio_entry(
    audio_path: &Path,
    meta: &std::fs::Metadata,
    sibling_lookup: Option<&HashMap<String, PathBuf>>,
) -> WalkedAudioFile {
    let dir = audio_path.parent().unwrap_or_else(|| Path::new(""));
    let stem = audio_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");

    let lookup_file = |name: &str| -> Option<PathBuf> {
        if let Some(map) = sibling_lookup {
            map.get(&name.to_lowercase()).cloned()
        } else {
            let candidate = dir.join(name);
            candidate.is_file().then_some(candidate)
        }
    };

    let mut has_sidecar_lyrics = false;
    for ext in LYRICS_EXTENSIONS {
        if lookup_file(&format!("{stem}.{ext}")).is_some() {
            has_sidecar_lyrics = true;
            break;
        }
    }

    let animated_candidates = animated_art_candidate_names(audio_path);
    let mut animated_art_path = None;
    for candidate_name in &animated_candidates {
        if let Some(found) = lookup_file(candidate_name) {
            if found != audio_path {
                animated_art_path = Some(found.to_string_lossy().into_owned());
                break;
            }
        }
    }

    let mut mv_path = None;
    for candidate_name in mv_candidate_names(audio_path) {
        if let Some(found) = lookup_file(&candidate_name) {
            if found != audio_path {
                mv_path = Some(found.to_string_lossy().into_owned());
                break;
            }
        }
    }

    WalkedAudioFile {
        path: audio_path.to_string_lossy().into_owned(),
        size: meta.len(),
        mtime_ms: mtime_milliseconds(meta),
        has_sidecar_lyrics,
        animated_art_path,
        mv_path,
    }
}

fn walk_directory_recursive(
    dir: &Path,
    depth: usize,
    out: &mut Vec<WalkedAudioFile>,
) {
    if depth > MAX_SCAN_DEPTH {
        return;
    }
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };

    let mut subdirs = Vec::new();
    let mut files = Vec::new();
    let mut sibling_map: HashMap<String, PathBuf> = HashMap::new();

    for entry in read_dir.flatten() {
        let name_os = entry.file_name();
        let name = name_os.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            if !SKIP_DIRECTORIES.contains(&name.as_ref()) {
                subdirs.push(path);
            }
        } else if file_type.is_file() {
            sibling_map.insert(name.to_lowercase(), path.clone());
            if is_audio_extension(&path) {
                files.push(path);
            }
        }
    }

    // Animated covers and music videos share audio extensions, but are sidecars, not tracks.
    let mut sidecar_paths = HashSet::new();
    for audio_path in &files {
        for candidate_name in animated_art_candidate_names(audio_path)
            .into_iter()
            .chain(mv_candidate_names(audio_path))
        {
            if let Some(found) = sibling_map.get(&candidate_name.to_lowercase()) {
                if found != audio_path {
                    sidecar_paths.insert(found.clone());
                }
            }
        }
    }
    for audio_path in files
        .into_iter()
        .filter(|path| !sidecar_paths.contains(path))
    {
        if let Ok(meta) = std::fs::metadata(&audio_path) {
            out.push(build_audio_entry(&audio_path, &meta, Some(&sibling_map)));
        }
    }

    for subdir in subdirs {
        walk_directory_recursive(&subdir, depth + 1, out);
    }
}

fn is_valid_artwork_filename(name: &str) -> bool {
    let Some((stem, ext)) = name.split_once('.') else {
        return false;
    };
    if stem.len() != 40 || !stem.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    matches!(ext, "jpg" | "png" | "webp" | "gif" | "bmp")
}

#[tauri::command]
pub fn cmd_bootstrap(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<BootstrapPayload, String> {
    let settings_path = state.app_data_dir.join("settings.json");
    let lyrics_cache_path = state.app_data_dir.join("lyrics-cache.json");
    let lyrics_ai_cache_path = state.app_data_dir.join("lyrics-ai-cache.json");
    let artist_images_path = state.app_data_dir.join("artist-images.json");

    let settings_json = std::fs::read_to_string(&settings_path).ok();
    let lyrics_cache_json = std::fs::read_to_string(&lyrics_cache_path).ok();
    let lyrics_ai_cache_json = std::fs::read_to_string(&lyrics_ai_cache_path).ok();
    let artist_images_json = std::fs::read_to_string(&artist_images_path).ok();
    let db_snapshot = state.db.load_snapshot()?;

    state.allowlist.set_roots(db_snapshot.folders.iter().cloned());

    let startup_files = state
        .pending_open_files
        .lock()
        .map(|mut pending| std::mem::take(&mut *pending))
        .unwrap_or_default();
    for file in &startup_files {
        state.allowlist.add_file(Path::new(file));
    }

    // Restore manual MV overrides: files picked outside the library folders were allowlisted
    // in memory only, so re-register every persisted binding before the renderer can request
    // it — otherwise the override survives in settings but 403s after a restart.
    if let Some(settings) = &settings_json {
        for mv_path in mv_file_paths_from_settings(settings) {
            state.allowlist.add_file(&mv_path);
        }
    }

    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "linux"
    };

    Ok(BootstrapPayload {
        app_data_dir: state.app_data_dir.to_string_lossy().into_owned(),
        artwork_dir: state.artwork_dir.to_string_lossy().into_owned(),
        platform,
        arch: std::env::consts::ARCH,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        tauri_version: tauri::VERSION,
        settings_json,
        lyrics_cache_json,
        lyrics_ai_cache_json,
        artist_images_json,
        db_snapshot,
        startup_files,
        undecorated: read_window_chrome(&window).undecorated,
    })
}

#[tauri::command]
pub fn cmd_allowlist_sync(roots: Vec<String>, state: State<'_, AppState>) -> Result<(), String> {
    state.allowlist.set_roots(roots);
    Ok(())
}

#[tauri::command]
pub async fn cmd_db_mutate(
    ops: Vec<DbMutation>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.apply_batch(&ops))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub source_kind: String,
    pub track_id: Option<i64>,
    pub remote_id: Option<String>,
    pub canonical_url: Option<String>,
    pub played_at: i64,
    pub payload: Value,
}

/// Records one completed listening session: the track that genuinely started playing, when it
/// started, and a snapshot of its metadata at that moment. Fires once per play start, never on
/// pause/resume or position ticks.
///
/// Parameters are flat (like every other command here) on purpose: Tauri resolves each
/// parameter by name from the invoke payload, so a single struct parameter would require the
/// bridge to nest the fields under that parameter's name. This command previously took a
/// `HistoryAddArgs` struct while the bridge sent the fields flat, which made every invoke
/// reject before reaching SQLite — history rendered from in-memory optimistic rows during a
/// session and vanished on restart. The contract is pinned by tests/unit/ipcContract.test.ts.
#[tauri::command]
pub async fn cmd_history_add(
    source_kind: String,
    track_id: Option<i64>,
    remote_id: Option<String>,
    canonical_url: Option<String>,
    played_at: i64,
    payload: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    // The write runs on the blocking pool so playback never waits on disk I/O, but its
    // result is propagated: a failed insert must reach the bridge caller (which logs it)
    // instead of being silently dropped.
    tauri::async_runtime::spawn_blocking(move || {
        db.add_history_entry(
            &source_kind,
            track_id,
            remote_id.as_deref(),
            canonical_url.as_deref(),
            played_at,
            &payload,
        )
    })
        .await
        .map_err(|e| e.to_string())??;
    Ok(())
}

/// Compatibility endpoint returning the full history newest first. Paginated consumers should use
/// `cmd_history_page` to avoid transferring the whole database in a single IPC response.
#[tauri::command]
pub async fn cmd_history_list(state: State<'_, AppState>) -> Result<Vec<HistoryEntry>, String> {
    let db = Arc::clone(&state.db);
    let rows = tauri::async_runtime::spawn_blocking(move || db.list_history_all())
        .await
        .map_err(|e| e.to_string())??;
    Ok(rows
        .into_iter()
        .map(|row| HistoryEntry {
            id: row.id,
            source_kind: row.source_kind,
            track_id: row.track_id,
            remote_id: row.remote_id,
            canonical_url: row.canonical_url,
            played_at: row.played_at,
            payload: row.payload,
        })
        .collect())
}

/// One stable page of newest-first history. The page size is a transfer batch size, not a
/// retention or total-result cap.
#[tauri::command]
pub async fn cmd_history_page(
    cursor: Option<HistoryCursor>,
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<crate::db::HistoryPage, String> {
    let db = Arc::clone(&state.db);
    let page_size = limit.unwrap_or(250);
    tauri::async_runtime::spawn_blocking(move || db.list_history_page(cursor, page_size))
        .await
        .map_err(|e| e.to_string())?
}

/// Clears every listening history entry. Cannot be undone.
#[tauri::command]
pub async fn cmd_history_clear(state: State<'_, AppState>) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.clear_history())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_actual_play_time_save(id: String, milliseconds: f64, state: State<'_, AppState>) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.save_actual_play_time(&id, milliseconds))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_actual_play_time_get(state: State<'_, AppState>) -> Result<f64, String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.actual_play_time())
        .await.map_err(|e| e.to_string())?
}

/// Returns all cached track intelligence rows (popularity estimates and skip/completion counts).
#[tauri::command]
pub async fn cmd_intelligence_list(
    state: State<'_, AppState>,
) -> Result<Vec<TrackIntelligenceRow>, String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.list_intelligence())
        .await
        .map_err(|e| e.to_string())?
}

/// Upserts a batch of track intelligence rows (popularity cache + behavioral counters).
#[tauri::command]
pub async fn cmd_intelligence_upsert(
    records: Vec<TrackIntelligenceRow>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.upsert_intelligence(&records))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_load_lyrics(
    track_id: i64,
    state: State<'_, AppState>,
) -> Result<Option<serde_json::Value>, String> {
    let db = Arc::clone(&state.db);
    tauri::async_runtime::spawn_blocking(move || db.load_lyrics(track_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_write_user_json(
    kind: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let file_name = match kind.as_str() {
        "settings" => "settings.json",
        "lyricsCache" => "lyrics-cache.json",
        "lyricsAiCache" => "lyrics-ai-cache.json",
        "artistImages" => "artist-images.json",
        _ => return Err("Unsupported configuration file".to_string()),
    };
    let target = state.app_data_dir.join(file_name);
    tauri::async_runtime::spawn_blocking(move || atomic_write_utf8(&target, &content))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_pick_folder(
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    // Android has no usable native path picker under Scoped Storage; the renderer calls the
    // `cadence` plugin's `pick_directory` command instead (see src/tauri/bridge.ts).
    #[cfg(target_os = "android")]
    {
        let _ = state;
        Err("Folder picking is handled by the Cadence Android bridge".to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let picked = tauri::async_runtime::spawn_blocking(|| {
            rfd::FileDialog::new()
                .set_title("Choose a music folder")
                .pick_folder()
        })
        .await
        .map_err(|e| e.to_string())?;

        let Some(raw_path) = picked else {
            return Ok(None);
        };
        let path = crate::allowlist::strip_verbatim_prefix(raw_path);
        state.allowlist.add_root(&path);
        Ok(Some(path.to_string_lossy().into_owned()))
    }
}

#[tauri::command]
pub async fn cmd_pick_lyrics_file() -> Result<Option<PickedLyricsFile>, String> {
    // Android: the renderer uses the `cadence` plugin's `pick_lyrics_file` (SAF document
    // picker that returns the text directly).
    #[cfg(target_os = "android")]
    {
        Err("Lyrics file picking is handled by the Cadence Android bridge".to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        tauri::async_runtime::spawn_blocking(|| {
            let picked = rfd::FileDialog::new()
                .set_title("Choose a lyrics file")
                .add_filter("Lyrics", &["ttml", "qrc", "lrc", "srt", "txt"])
                .pick_file();
            let Some(raw_path) = picked else {
                return Ok(None);
            };
            let path = crate::allowlist::strip_verbatim_prefix(raw_path);
            let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
            Ok(Some(PickedLyricsFile {
                path: path.to_string_lossy().into_owned(),
                text,
            }))
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
pub async fn cmd_pick_mv_file(state: State<'_, AppState>) -> Result<Option<PickedMvFile>, String> {
    // Sidecar music-video files keep their desktop picker; Android cannot expose a usable
    // filesystem path for a picked document, so the feature stays desktop-only there.
    #[cfg(target_os = "android")]
    {
        let _ = state;
        Err("Music video sidecars are not supported on Android".to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let picked = tauri::async_runtime::spawn_blocking(|| -> Result<Option<PathBuf>, String> {
            let picked = rfd::FileDialog::new()
                .set_title("Choose a music video file")
                .add_filter("Video", MV_EXTENSIONS)
                .pick_file();
            let Some(raw_path) = picked else {
                return Ok(None);
            };
            let path = crate::allowlist::strip_verbatim_prefix(raw_path);
            let extension = path
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !MV_EXTENSIONS.contains(&extension.as_str()) {
                return Err("Unsupported music video format".to_string());
            }
            Ok(Some(path))
        })
        .await
        .map_err(|e| e.to_string())??;

        let Some(path) = picked else {
            return Ok(None);
        };
        state.allowlist.add_file(&path);
        Ok(Some(PickedMvFile {
            path: path.to_string_lossy().into_owned(),
        }))
    }
}

#[tauri::command]
pub async fn cmd_walk_folders(
    folders: Vec<String>,
    state: State<'_, AppState>,
) -> Result<WalkResultPayload, String> {
    let allowlist = Arc::clone(&state.allowlist);
    tauri::async_runtime::spawn_blocking(move || {
        let mut files = Vec::new();
        let mut errors = Vec::new();
        let mut seen = HashSet::new();

        for folder in folders {
            let Some(allowed_dir) = allowlist.resolve_allowed_media(&folder) else {
                errors.push(ScanErrorEntry {
                    path: folder,
                    reason: "Folder is not in library allowlist".to_string(),
                });
                continue;
            };
            match std::fs::metadata(&allowed_dir) {
                Ok(meta) if meta.is_dir() => {
                    let mut folder_files = Vec::new();
                    walk_directory_recursive(&allowed_dir, 0, &mut folder_files);
                    for entry in folder_files {
                        if seen.insert(entry.path.clone()) {
                            files.push(entry);
                        }
                    }
                }
                Ok(_) => errors.push(ScanErrorEntry {
                    path: folder,
                    reason: "Not a directory".to_string(),
                }),
                Err(err) => errors.push(ScanErrorEntry {
                    path: folder,
                    reason: err.to_string(),
                }),
            }
        }

        Ok(WalkResultPayload { files, errors })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_stat_audio_files(
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<WalkedAudioFile>, String> {
    let allowlist = Arc::clone(&state.allowlist);
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for raw in paths {
            let p = PathBuf::from(&raw);
            if !is_audio_extension(&p) {
                continue;
            }
            if let Ok(meta) = std::fs::metadata(&p) {
                if meta.is_file() {
                    allowlist.add_file(&p);
                    out.push(build_audio_entry(&p, &meta, None));
                }
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_read_file_chunk(
    path: String,
    offset: u64,
    length: usize,
    state: State<'_, AppState>,
) -> Result<IpcResponse, String> {
    let Some(allowed_path) = state.allowlist.resolve_allowed_media(&path) else {
        return Err("Forbidden".to_string());
    };
    let clamped = length.min(MAX_CHUNK_READ_BYTES);
    if clamped == 0 {
        return Ok(IpcResponse::new(Vec::new()));
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let mut file = File::open(&allowed_path).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; clamped];
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        buf.truncate(n);
        Ok(buf)
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(IpcResponse::new(bytes))
}

#[tauri::command]
pub async fn cmd_save_artwork(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let file_name = request
        .headers()
        .get("x-file-name")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| "Missing artwork file name".to_string())?
        .to_string();
    if !is_valid_artwork_filename(&file_name) {
        return Err("Invalid artwork file name".to_string());
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Artwork must be sent as raw bytes".to_string());
    };
    let data = bytes.to_vec();
    drop(request); // Do not carry the IPC borrow across the blocking-file-write await.
    let target = state.artwork_dir.join(&file_name);
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        if !target.exists() {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::write(&target, &data).map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(file_name)
}

/// Build a cached, seekable PCM source for an actual ALAC stream.
///
/// The source path is revalidated against the media allowlist here; the decoder independently
/// inspects the MP4 codec metadata and rejects AAC even when its extension is `.m4a`.
#[tauri::command]
pub async fn cmd_prepare_alac_playback(
    source_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let Some(source) = state.allowlist.resolve_allowed_media(&source_path) else {
        return Err("Audio path is outside library allowlist".to_string());
    };
    let cache_dir = state.alac_cache_dir.clone();
    let allowlist = Arc::clone(&state.allowlist);
    tauri::async_runtime::spawn_blocking(move || {
        let decoded = crate::alac::decode_alac_to_wav_cached(&source, &cache_dir)?;
        allowlist.add_file(&decoded);
        Ok(decoded.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Registers a Kotlin-detached `content://` descriptor for `cadence-media://fd/…` streaming
/// (D-034). `key` is the content URI; `mime` becomes the response `Content-Type`.
#[tauri::command]
pub fn cmd_register_media_fd(fd: i32, key: String, mime: String, state: State<'_, AppState>) -> Result<(), String> {
    if fd < 0 {
        return Err("Invalid media file descriptor".to_string());
    }
    if key.is_empty() || key.len() > 4096 || !key.is_ascii() {
        #[cfg(unix)]
        unsafe {
            // Reject after taking ownership so the descriptor never leaks.
            drop(File::from_raw_fd(fd));
        }
        #[cfg(not(unix))]
        let _ = fd;
        return Err("Invalid media source key".to_string());
    }
    let mime = if mime.is_empty() || mime.len() > 128 || !mime.is_ascii() {
        "application/octet-stream".to_string()
    } else {
        mime
    };
    state.media_fds.insert(key, fd, mime);
    Ok(())
}

/// ALAC preparation for a `content://` source (D-034): takes ownership of the descriptor,
/// decodes through the shared cache, and closes the fd when done (success or failure).
/// `fingerprint` is the content URI; the decoder folds in the descriptor's own size/mtime
/// so a replaced file misses the cache.
#[tauri::command]
pub async fn cmd_prepare_alac_playback_fd(
    fd: i32,
    fingerprint: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if fd < 0 || fingerprint.is_empty() || fingerprint.len() > 4096 || !fingerprint.is_ascii() {
        #[cfg(unix)]
        unsafe {
            drop(File::from_raw_fd(fd));
        }
        #[cfg(not(unix))]
        let _ = fd;
        return Err("Invalid ALAC source descriptor".to_string());
    }
    let cache_dir = state.alac_cache_dir.clone();
    let allowlist = Arc::clone(&state.allowlist);
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(unix)]
        {
            // SAFETY: ownership transfers from the renderer's detachFd exactly once; every
            // return path drops the File (closing the fd).
            let source = unsafe { File::from_raw_fd(fd) };
            let decoded = crate::alac::decode_alac_to_wav_cached_reader(source, &fingerprint, &cache_dir)?;
            allowlist.add_file(&decoded);
            Ok(decoded.to_string_lossy().into_owned())
        }
        #[cfg(not(unix))]
        {
            let _ = (fd, fingerprint);
            Err("content:// playback is Android-only".to_string())
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn cmd_read_sidecar_text(
    path: String,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    let Some(allowed) = state.allowlist.resolve_allowed_media(&path) else {
        return Ok(None);
    };
    if !is_lyrics_extension(&allowed) {
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(meta) = std::fs::metadata(&allowed) else {
            return Ok(None);
        };
        if !meta.is_file() || meta.len() > MAX_SIDECAR_TEXT_BYTES {
            return Ok(None);
        }
        Ok(std::fs::read_to_string(&allowed).ok())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Names in an allowlisted directory. Sidecar discovery uses the real spellings instead of
/// guessing every mixed-case variant of a lyrics extension on case-sensitive filesystems.
#[tauri::command]
pub async fn cmd_list_directory(
    directory: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let Some(allowed) = state.allowlist.resolve_allowed_media(&directory) else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>, String> {
        let Ok(entries) = std::fs::read_dir(&allowed) else {
            return Ok(Vec::new());
        };
        let mut names = Vec::new();
        for entry in entries.flatten() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
        Ok(names)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn cmd_write_sidecar_lrc(
    audio_path: String,
    text: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let Some(allowed_audio) = state.allowlist.resolve_allowed_media(&audio_path) else {
        return Err("Audio path is outside library allowlist".to_string());
    };
    if !is_audio_extension(&allowed_audio) {
        return Err("Target is not an audio file".to_string());
    }
    let lrc_path = allowed_audio.with_extension("lrc");
    let returned = lrc_path.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&lrc_path, text.as_bytes()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(returned)
}

#[tauri::command]
pub async fn cmd_write_sidecar_ttml(
    audio_path: String,
    text: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let Some(allowed_audio) = state.allowlist.resolve_allowed_media(&audio_path) else {
        return Err("Audio path is outside library allowlist".to_string());
    };
    if !is_audio_extension(&allowed_audio) {
        return Err("Target is not an audio file".to_string());
    }
    let ttml_path = allowed_audio.with_extension("ttml");
    let returned = ttml_path.to_string_lossy().into_owned();
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&ttml_path, text.as_bytes()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(returned)
}

/// Decode Tester: deletes explicitly confirmed library audio files.
///
/// Every path must resolve inside the media allowlist and carry an audio extension; anything else
/// is reported per file instead of failing the batch. Only regular files are removed, never
/// directories, and scanning itself never calls this command — the renderer invokes it solely from
/// the Decode Tester's confirmation dialog.
#[tauri::command]
pub async fn cmd_decode_delete_files(
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<DecodeDeleteOutcome>, String> {
    let allowlist = Arc::clone(&state.allowlist);
    tauri::async_runtime::spawn_blocking(move || {
        let mut seen = HashSet::new();
        let mut outcomes = Vec::new();
        for raw in paths {
            if !seen.insert(raw.clone()) {
                continue;
            }
            let result = (|| -> Result<(), String> {
                let resolved = allowlist
                    .resolve_allowed_media(&raw)
                    .ok_or_else(|| "Path is outside library allowlist".to_string())?;
                if !is_audio_extension(&resolved) {
                    return Err("Target is not an audio file".to_string());
                }
                let metadata = std::fs::metadata(&resolved).map_err(|e| e.to_string())?;
                if !metadata.is_file() {
                    return Err("Target is not a file".to_string());
                }
                std::fs::remove_file(&resolved).map_err(|e| e.to_string())
            })();
            outcomes.push(match result {
                Ok(()) => DecodeDeleteOutcome {
                    path: raw,
                    deleted: true,
                    error: None,
                },
                Err(error) => DecodeDeleteOutcome {
                    path: raw,
                    deleted: false,
                    error: Some(error),
                },
            });
        }
        Ok(outcomes)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Decode Tester: exports problematic file paths to a UTF-8 `.txt` file, one path per line.
///
/// The destination comes from the native save dialog (which asks before overwriting an existing
/// file). Only paths that resolve inside the media allowlist are written, de-duplicated in input
/// order, so a successful scan result can never smuggle arbitrary text to disk.
#[tauri::command]
pub async fn cmd_decode_export_list(
    paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    let allowlist = Arc::clone(&state.allowlist);
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
        let mut seen = HashSet::new();
        let mut lines: Vec<String> = Vec::new();
        for raw in &paths {
            if !seen.insert(raw.clone()) {
                continue;
            }
            if allowlist.resolve_allowed_media(raw).is_some() {
                lines.push(raw.clone());
            }
        }
        let lines_vec: Vec<String> = lines;
        if lines_vec.is_empty() {
            return Err("No library files to export".to_string());
        }

        // Android has no native save dialog (rfd is desktop-only); exporting the decode list
        // stays a desktop diagnostic feature.
        #[cfg(target_os = "android")]
        {
            let _ = lines_vec;
            Err("Exporting the decode-problem list is not available on Android".to_string())
        }
        #[cfg(not(target_os = "android"))]
        {
            let picked = rfd::FileDialog::new()
                .set_title("Export problematic file list")
                .add_filter("Text files", &["txt"])
                .set_file_name("cadence-decode-problems.txt")
                .save_file();
            let Some(raw_path) = picked else {
                return Ok(None);
            };
            let path = crate::allowlist::strip_verbatim_prefix(raw_path);
            let mut content = lines_vec.join("\n");
            content.push('\n');
            std::fs::write(&path, content.as_bytes()).map_err(|e| e.to_string())?;
            Ok(Some(path.to_string_lossy().into_owned()))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_http_fetch(
    args: HttpFetchArgs,
    state: State<'_, AppState>,
) -> Result<HttpFetchResponse, String> {
    let parsed = url::Url::parse(&args.url).map_err(|_| "Invalid URL".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Refusing non-http(s) URL".to_string());
    }

    let (abort_tx, abort_rx) = oneshot::channel::<()>();
    if let Ok(mut guard) = state.active_http_aborts.lock() {
        guard.insert(args.request_id.clone(), abort_tx);
    }

    let timeout_ms = args.timeout_ms.clamp(500, 300_000);
    let method = match args.method.as_deref().map(str::to_ascii_uppercase).as_deref() {
        Some("POST") => reqwest::Method::POST,
        Some("PUT") => reqwest::Method::PUT,
        Some("DELETE") => reqwest::Method::DELETE,
        _ => reqwest::Method::GET,
    };
    let mut req = state
        .http_client
        .request(method, parsed)
        .timeout(Duration::from_millis(timeout_ms));
    for (k, v) in &args.headers {
        req = req.header(k.as_str(), v.as_str());
    }
    if let Some(body) = &args.body {
        req = req.body(body.clone());
    }

    let outcome = tokio::select! {
        _ = abort_rx => Err("ABORTED".to_string()),
        res = async {
            let response = req.send().await.map_err(|e| {
                if e.is_timeout() {
                    "TIMEOUT".to_string()
                } else {
                    format!("NETWORK: {e}")
                }
            })?;
            let status = response.status().as_u16();
            let mut headers = HashMap::new();
            for (name, val) in response.headers() {
                if let Ok(s) = val.to_str() {
                    headers.insert(name.as_str().to_string(), s.to_string());
                }
            }
            let body = response.text().await.map_err(|e| format!("NETWORK: {e}"))?;
            Ok(HttpFetchResponse { status, headers, body })
        } => res,
    };

    if let Ok(mut guard) = state.active_http_aborts.lock() {
        guard.remove(&args.request_id);
    }
    outcome
}

/// Downloads an image (artist profile picture) as raw bytes.
///
/// `cmd_http_fetch` returns the body as a UTF-8 `String`, which is right for JSON APIs but corrupts
/// binary payloads: invalid UTF-8 decodes to U+FFFD, so a downloaded JPEG no longer starts with
/// `FF D8` and the image validator correctly rejects it. Images therefore travel over the binary IPC
/// channel instead — the body is returned unchanged and the HTTP status is reported through the
/// error string, keeping the same `TIMEOUT` / `NETWORK:` / `ABORTED` vocabulary as `cmd_http_fetch`.
#[tauri::command]
pub async fn cmd_http_fetch_image(
    args: HttpFetchArgs,
    state: State<'_, AppState>,
) -> Result<IpcResponse, String> {
    let parsed = url::Url::parse(&args.url).map_err(|_| "Invalid URL".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Refusing non-http(s) URL".to_string());
    }

    let (abort_tx, abort_rx) = oneshot::channel::<()>();
    if let Ok(mut guard) = state.active_http_aborts.lock() {
        guard.insert(args.request_id.clone(), abort_tx);
    }

    let timeout_ms = args.timeout_ms.clamp(500, 300_000);
    let mut req = state
        .http_client
        .get(parsed)
        .timeout(Duration::from_millis(timeout_ms));
    for (k, v) in &args.headers {
        req = req.header(k.as_str(), v.as_str());
    }

    let outcome = tokio::select! {
        _ = abort_rx => Err("ABORTED".to_string()),
        res = async {
            let response = req.send().await.map_err(|e| {
                if e.is_timeout() {
                    "TIMEOUT".to_string()
                } else {
                    format!("NETWORK: {e}")
                }
            })?;
            let status = response.status();
            // The caller sniffs the magic bytes itself, so a non-image body is rejected there; a
            // non-2xx status is reported here so the caller can distinguish it from a transport
            // failure.
            if !status.is_success() {
                return Err(format!("HTTP:{}", status.as_u16()));
            }
            let bytes = response.bytes().await.map_err(|e| format!("NETWORK: {e}"))?;
            if bytes.len() > MAX_IMAGE_DOWNLOAD_BYTES {
                return Err("IMAGE_TOO_LARGE".to_string());
            }
            Ok(bytes.to_vec())
        } => res,
    };

    if let Ok(mut guard) = state.active_http_aborts.lock() {
        guard.remove(&args.request_id);
    }
    Ok(IpcResponse::new(outcome?))
}

#[tauri::command]
pub fn cmd_http_abort(request_id: String, state: State<'_, AppState>) -> Result<(), String> {
    if let Ok(mut guard) = state.active_http_aborts.lock() {
        if let Some(tx) = guard.remove(&request_id) {
            let _ = tx.send(());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn cmd_shell_show_in_folder(path: String, state: State<'_, AppState>) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = (path, state);
        Err("Revealing files in a folder is not available on Android".to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let resolved = state
            .allowlist
            .resolve_allowed_media(&path)
            .or_else(|| state.allowlist.resolve_contained_artwork(&path))
            .ok_or_else(|| "Path is outside library allowlist".to_string())?;
        tauri_plugin_opener::reveal_item_in_dir(resolved).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn cmd_shell_open_external(url: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = url;
        // The renderer opens external links through the `cadence` plugin (`open_url`).
        Err("External links are opened by the Cadence Android bridge".to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let parsed = url::Url::parse(&url).map_err(|_| "Invalid URL".to_string())?;
        if parsed.scheme() != "https" && parsed.scheme() != "http" {
            return Err("Only http(s) URLs may be opened externally".to_string());
        }
        tauri_plugin_opener::open_url(parsed.as_str(), None::<&str>).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn cmd_window_action(action: String, window: WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = &window;
        // Android activities expose no window controls; the mobile UI never renders them,
        // so known actions are accepted as no-ops (keyboard shortcuts may still fire).
        return match action.as_str() {
            "minimize" | "maximize" | "restore" | "close" | "fullscreen" | "exitFullscreen"
            | "toggleFullScreen" => Ok(()),
            _ => Err("Unknown window action".to_string()),
        };
    }
    #[cfg(not(target_os = "android"))]
    match action.as_str() {
        "minimize" => window.minimize().map_err(|e| e.to_string()),
        "maximize" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize().map_err(|e| e.to_string())
            } else {
                window.maximize().map_err(|e| e.to_string())
            }
        }
        "restore" => window.unmaximize().map_err(|e| e.to_string()),
        "close" => window.close().map_err(|e| e.to_string()),
        "fullscreen" => window.set_fullscreen(true).map_err(|e| e.to_string()),
        "exitFullscreen" => window.set_fullscreen(false).map_err(|e| e.to_string()),
        "toggleFullScreen" => {
            let next = !window.is_fullscreen().unwrap_or(false);
            window.set_fullscreen(next).map_err(|e| e.to_string())
        }
        _ => Err("Unknown window action".to_string()),
    }
}

struct MiniPlayerState {
    enabled: bool,
    previous_size: Option<(f64, f64)>,
}

static MINI_PLAYER: Mutex<MiniPlayerState> = Mutex::new(MiniPlayerState {
    enabled: false,
    previous_size: None,
});

/// Switch the main window between its normal layout size and the compact,
/// always-on-top mini-player size. The renderer owns the mini UI; this
/// command only owns the OS window geometry so entering/leaving mini mode
/// restores the exact size the user had before.
#[tauri::command]
pub fn cmd_set_mini_player(enabled: bool, window: WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = (enabled, &window);
        // The mini-player resizes an OS desktop window; on Android the in-app
        // mini player is pure renderer UI, so there is nothing to configure.
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        let mut state = MINI_PLAYER
            .lock()
            .map_err(|_| "Mini-player state unavailable".to_string())?;
        if enabled {
            if !state.enabled {
                if window.is_fullscreen().unwrap_or(false) {
                    window.set_fullscreen(false).map_err(|e| e.to_string())?;
                }
                if window.is_maximized().unwrap_or(false) {
                    window.unmaximize().map_err(|e| e.to_string())?;
                }
                let scale = window.scale_factor().unwrap_or(1.0).max(0.1);
                if let Ok(size) = window.inner_size() {
                    state.previous_size =
                        Some((size.width as f64 / scale, size.height as f64 / scale));
                }
            }
            window
                .set_min_size(Some(tauri::Size::Logical(tauri::LogicalSize::new(360.0, 132.0))))
                .map_err(|e| e.to_string())?;
            window
                .set_size(tauri::Size::Logical(tauri::LogicalSize::new(460.0, 160.0)))
                .map_err(|e| e.to_string())?;
            window.set_resizable(false).map_err(|e| e.to_string())?;
            window.set_always_on_top(true).map_err(|e| e.to_string())?;
            state.enabled = true;
        } else {
            let (width, height) = state.previous_size.unwrap_or((1440.0, 920.0));
            window.set_always_on_top(false).map_err(|e| e.to_string())?;
            window.set_resizable(true).map_err(|e| e.to_string())?;
            window
                .set_min_size(Some(tauri::Size::Logical(tauri::LogicalSize::new(1040.0, 680.0))))
                .map_err(|e| e.to_string())?;
            window
                .set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                    width.max(1040.0),
                    height.max(680.0),
                )))
                .map_err(|e| e.to_string())?;
            state.enabled = false;
        }
        Ok(())
    }
}

#[tauri::command]
pub fn cmd_window_is_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    window.is_fullscreen().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cmd_window_chrome_state(window: WebviewWindow) -> Result<WindowChromeState, String> {
    Ok(read_window_chrome(&window))
}

/// Fonts installed on this machine, for Settings → Appearance.
///
/// Enumerating the platform font store reads the `name` table of a few hundred files, so it runs on
/// the blocking pool and never stalls the webview. A platform that cannot be scanned answers with
/// an empty list; the renderer keeps its system-default and generic presets either way.
#[tauri::command]
pub async fn cmd_list_system_fonts() -> Result<Vec<crate::fonts::SystemFontFamily>, String> {
    tauri::async_runtime::spawn_blocking(crate::fonts::list_system_font_families)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::mv_file_paths_from_settings;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use std::path::PathBuf;

    fn media_url(path: &str, shape: &str) -> String {
        let encoded = URL_SAFE_NO_PAD.encode(path);
        match shape {
            "windows" => format!("http://cadence-media.localhost/file/{encoded}"),
            "localhost" => format!("cadence-media://localhost/file/{encoded}"),
            _ => format!("cadence-media://file/{encoded}"),
        }
    }

    #[test]
    fn binding_media_urls_decode_in_every_routing_shape() {
        // Windows-style absolute paths are the primary target; keep the fixture portable by
        // decoding the same URL shapes against a POSIX path as well.
        let win_path = r"C:\Videos\clip-mv.mp4";
        for shape in ["windows", "localhost", "host"] {
            let settings = format!(
                r#"{{"mvBackground":{{"bindings":{{"local:3":"{}"}}}}}}"#,
                media_url(win_path, shape)
            );
            assert_eq!(
                mv_file_paths_from_settings(&settings),
                vec![PathBuf::from(win_path)],
                "shape {shape}"
            );
        }
    }

    #[test]
    fn non_video_and_malformed_bindings_are_ignored() {
        let audio_url = media_url("/music/song.flac", "host");
        let settings = format!(
            r#"{{"mvBackground":{{"enabled":true,"bindings":{{"local:1":"{audio_url}","local:2":"not-a-url","local:3":"","local:4":42}}}}}}"#
        );
        assert!(mv_file_paths_from_settings(&settings).is_empty());
        assert!(mv_file_paths_from_settings("not json").is_empty());
        assert!(mv_file_paths_from_settings("{}").is_empty());
    }

    #[test]
    fn missing_mv_file_is_still_returned_for_allowlist_reseeding() {
        // The file may be on a drive that is not mounted yet; reseeding is path-based and the
        // renderer falls back gracefully until the video can actually load.
        let settings = format!(
            r#"{{"mvBackground":{{"bindings":{{"local-path:/media/clip.webm":"{}"}}}}}}"#,
            media_url("/media/clip.webm", "localhost")
        );
        assert_eq!(
            mv_file_paths_from_settings(&settings),
            vec![PathBuf::from("/media/clip.webm")]
        );
    }
}
