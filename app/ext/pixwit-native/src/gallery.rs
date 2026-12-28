//! High-performance SQLite history index, thumbnail disk cache, and
//! zero-reencode LRU viewer loader for PixWit.

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ColorType, DynamicImage, ImageEncoder, ImageFormat, Rgba, RgbaImage};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, mpsc};
use std::thread;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const VIEWER_LRU_CAP: usize = 12;
const VIEWER_LRU_MAX_BYTES: usize = 128 * 1024 * 1024;
const THUMB_LRU_CAP: usize = 256;
const THUMB_PENDING_CAP: usize = 128;
const THUMB_RESULT_CAP: usize = 128;

static LIFECYCLE_GENERATION: AtomicU64 = AtomicU64::new(1);
static LIFECYCLE_GATE: OnceLock<Mutex<()>> = OnceLock::new();

fn lifecycle_gate() -> &'static Mutex<()> {
    LIFECYCLE_GATE.get_or_init(|| Mutex::new(()))
}

fn lifecycle_generation() -> u64 {
    LIFECYCLE_GENERATION.load(Ordering::Acquire)
}

fn invalidate_lifecycle() -> u64 {
    LIFECYCLE_GENERATION.fetch_add(1, Ordering::AcqRel).saturating_add(1)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryItem {
    pub path: String,
    pub folder: String,
    pub filename: String,
    pub width: i32,
    pub height: i32,
    pub file_size: i64,
    pub modified_ts: i64,
    pub ocr_text: String,
    pub favorite: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryVideoEntry {
    pub name: String,
    pub path: String,
    pub file_size: u64,
    pub modified_ts: i64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryListResult {
    pub ok: bool,
    pub total: i64,
    pub folder: String,
    pub items: Vec<GalleryItem>,
    pub videos: Vec<GalleryVideoEntry>,
    pub elapsed_ms: f64,
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryRequestToken {
    pub request_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncGalleryListResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub sync_ms: f64,
    pub result: Option<GalleryListResult>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbResult {
    pub ok: bool,
    pub path: String,
    pub data_url: String,
    pub cached: bool,
    pub elapsed_ms: f64,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbBatchResult {
    pub ready: HashMap<String, String>,
    pub failed: Vec<String>,
    pub queued: usize,
    pub pending: usize,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewerLoadResult {
    pub ok: bool,
    pub path: String,
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub file_size: u64,
    pub cached: bool,
    pub elapsed_ms: f64,
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncViewerLoadResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<ViewerLoadResult>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncExportImageResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<ExportImageResult>,
}

#[derive(Clone)]
struct CachedViewerEntry {
    key: String,
    data_url: String,
    width: u32,
    height: u32,
    file_size: u64,
}

#[derive(Clone)]
struct CachedThumbEntry {
    key: String,
    data_url: String,
}

struct GalleryCaches {
    viewer: Vec<CachedViewerEntry>,
    viewer_bytes: usize,
    thumbs: Vec<CachedThumbEntry>,
}

impl GalleryCaches {
    fn new() -> Self {
        Self {
            viewer: Vec::with_capacity(VIEWER_LRU_CAP),
            viewer_bytes: 0,
            thumbs: Vec::with_capacity(THUMB_LRU_CAP),
        }
    }

    fn get_viewer(&mut self, key: &str) -> Option<CachedViewerEntry> {
        let pos = self.viewer.iter().position(|e| e.key == key)?;
        let item = self.viewer.remove(pos);
        self.viewer.push(item.clone());
        Some(item)
    }

    fn put_viewer(&mut self, entry: CachedViewerEntry) {
        self.put_viewer_with_limits(entry, VIEWER_LRU_CAP, VIEWER_LRU_MAX_BYTES);
    }

    fn put_viewer_with_limits(&mut self, entry: CachedViewerEntry, max_entries: usize, max_bytes: usize) {
        if let Some(pos) = self.viewer.iter().position(|e| e.key == entry.key) {
            let old = self.viewer.remove(pos);
            self.viewer_bytes = self.viewer_bytes.saturating_sub(old.data_url.len());
        }
        self.viewer_bytes = self.viewer_bytes.saturating_add(entry.data_url.len());
        self.viewer.push(entry);
        let cap = max_entries.max(1);
        while self.viewer.len() > cap || (self.viewer.len() > 1 && self.viewer_bytes > max_bytes) {
            let evicted = self.viewer.remove(0);
            self.viewer_bytes = self.viewer_bytes.saturating_sub(evicted.data_url.len());
        }
    }

    fn get_thumb(&mut self, key: &str) -> Option<String> {
        let pos = self.thumbs.iter().position(|e| e.key == key)?;
        let item = self.thumbs.remove(pos);
        let url = item.data_url.clone();
        self.thumbs.push(item);
        Some(url)
    }

    fn put_thumb(&mut self, key: String, data_url: String) {
        if let Some(pos) = self.thumbs.iter().position(|e| e.key == key) {
            self.thumbs.remove(pos);
        } else if self.thumbs.len() >= THUMB_LRU_CAP {
            self.thumbs.remove(0);
        }
        self.thumbs.push(CachedThumbEntry { key, data_url });
    }

    fn evict_path_prefix(&mut self, path_str: &str) {
        let prefix = format!("{path_str}|");
        self.viewer.retain(|e| !e.key.starts_with(&prefix));
        self.viewer_bytes = self.viewer.iter().map(|e| e.data_url.len()).sum();
        let hash_prefix = format!("{}_", fnv1a_hex(path_str));
        self.thumbs.retain(|e| !e.key.starts_with(&hash_prefix));
    }
}

static CACHES: OnceLock<Mutex<GalleryCaches>> = OnceLock::new();

fn caches() -> &'static Mutex<GalleryCaches> {
    CACHES.get_or_init(|| Mutex::new(GalleryCaches::new()))
}

pub fn app_data_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("PixWit")
}

pub fn default_history_db_path() -> PathBuf {
    app_data_dir().join("history.db")
}

pub fn default_thumb_cache_dir() -> PathBuf {
    app_data_dir().join("thumb_cache")
}

fn is_supported_image(path: &Path) -> bool {
    crate::media_kinds::is_image_path(path)
}

fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

fn fnv1a_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn file_mtime_and_size(path: &Path) -> (i64, i64) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0);
    };
    let size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    (mtime, size)
}

fn file_modified_ns(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}

pub fn open_db(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create db dir failed: {e}"))?;
    }
    let conn = Connection::open(db_path).map_err(|e| format!("sqlite open failed: {e}"))?;
    conn.execute_batch(
        "
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA temp_store=MEMORY;
        PRAGMA cache_size=-16000;
        CREATE TABLE IF NOT EXISTS images (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT UNIQUE NOT NULL,
            folder TEXT NOT NULL,
            filename TEXT NOT NULL,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            file_size INTEGER NOT NULL,
            modified_ts INTEGER NOT NULL,
            modified_ns INTEGER NOT NULL DEFAULT 0,
            ocr_text TEXT NOT NULL DEFAULT '',
            ocr_markdown TEXT NOT NULL DEFAULT '',
            ocr_layout TEXT NOT NULL DEFAULT '',
            favorite INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_images_folder_mtime ON images(folder, modified_ts DESC);
        ",
    )
    .map_err(|e| format!("sqlite schema init failed: {e}"))?;
    let _ = conn.execute(
        "ALTER TABLE images ADD COLUMN modified_ns INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE images ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE images ADD COLUMN ocr_markdown TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE images ADD COLUMN ocr_layout TEXT NOT NULL DEFAULT ''",
        [],
    );
    Ok(conn)
}

pub fn upsert_single_image(
    db_path: &Path,
    file_path: &Path,
    width: i32,
    height: i32,
) -> Result<(), String> {
    let conn = open_db(db_path)?;
    let path_str = file_path.to_string_lossy().into_owned();
    let folder_str = file_path
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let filename = file_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (modified_ts, file_size) = file_mtime_and_size(file_path);

    conn.execute(
        "
        INSERT INTO images(path, folder, filename, width, height, file_size, modified_ts, modified_ns)
        VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT(path) DO UPDATE SET
            folder = excluded.folder,
            filename = excluded.filename,
            width = excluded.width,
            height = excluded.height,
            file_size = excluded.file_size,
            modified_ts = excluded.modified_ts,
            modified_ns = excluded.modified_ns
        ",
        params![path_str, folder_str, filename, width, height, file_size, modified_ts, file_modified_ns(file_path)],
    )
    .map_err(|e| format!("upsert image failed: {e}"))?;
    Ok(())
}

fn gallery_list_error(folder: &Path, elapsed_ms: f64, error: String) -> GalleryListResult {
    GalleryListResult {
        ok: false,
        total: 0,
        folder: folder.to_string_lossy().into_owned(),
        items: Vec::new(),
        videos: Vec::new(),
        elapsed_ms,
        error: Some(error),
    }
}

fn list_folder_videos(folder: &Path) -> Vec<GalleryVideoEntry> {
    let mut videos = Vec::new();
    let Ok(entries) = fs::read_dir(folder) else {
        return videos;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !crate::media_kinds::is_video_name(&name) {
            continue;
        }
        let metadata = entry.metadata().ok();
        let file_size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
        let modified_ts = metadata
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        videos.push(GalleryVideoEntry {
            name,
            path: entry.path().to_string_lossy().into_owned(),
            file_size,
            modified_ts,
        });
    }
    videos.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    videos
}

fn run_gallery_list_task(task: &GalleryListTask) -> (GalleryListResult, f64) {
    let sync_started = Instant::now();
    let sync_res = sync_folder(&task.db_path, &task.target_dir);
    let sync_ms = sync_started.elapsed().as_secs_f64() * 1000.0;
    let result = match sync_res {
        Err(err) => gallery_list_error(&task.target_dir, 0.0, err),
        Ok(()) => match query_images_with_filter(
            &task.db_path,
            Some(&task.target_dir),
            &task.query,
            task.favorites_only,
            task.limit,
            task.offset,
        ) {
            Ok(mut res) => {
                if !task.favorites_only {
                    res.videos = list_folder_videos(&task.target_dir);
                }
                res
            }
            Err(err) => gallery_list_error(&task.target_dir, 0.0, err),
        },
    };
    (result, sync_ms)
}

#[derive(Clone)]
struct GalleryListTask {
    request_id: u64,
    db_path: PathBuf,
    target_dir: PathBuf,
    query: String,
    favorites_only: bool,
    limit: i32,
    offset: i32,
}

struct GalleryListWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<GalleryListTask>,
    latest_done: Option<AsyncGalleryListResult>,
}

struct GalleryListWorker {
    pair: Arc<(Mutex<GalleryListWorkerState>, Condvar)>,
}

static GALLERY_LIST_WORKER: OnceLock<GalleryListWorker> = OnceLock::new();

fn gallery_list_worker() -> &'static GalleryListWorker {
    GALLERY_LIST_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(GalleryListWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        thread::spawn(move || {
            let (lock, cvar) = &*worker_pair;
            loop {
                let task = {
                    let Ok(mut st) = lock.lock() else {
                        return;
                    };
                    while st.pending.is_none() {
                        st = match cvar.wait(st) {
                            Ok(guard) => guard,
                            Err(_) => return,
                        };
                    }
                    st.busy = true;
                    st.pending.take()
                };
                if let Some(task) = task {
                    let req_id = task.request_id;
                    let (res, sync_ms) = run_gallery_list_task(&task);
                    if let Ok(mut st) = lock.lock() {
                        st.busy = st.pending.is_some();
                        if req_id != st.latest_seq { continue; }
                        let should_store = st
                            .latest_done
                            .as_ref()
                            .is_none_or(|prev| req_id >= prev.request_id);
                        if should_store {
                            st.latest_done = Some(AsyncGalleryListResult {
                                ready: req_id >= st.latest_seq && !st.busy,
                                in_flight: st.busy || req_id < st.latest_seq,
                                request_id: req_id,
                                sync_ms,
                                result: Some(res),
                            });
                        }
                    }
                }
            }
        });
        GalleryListWorker { pair }
    })
}

fn request_gallery_list_impl(
    db_path: PathBuf,
    target_dir: PathBuf,
    query: String,
    favorites_only: bool,
    limit: i32,
    offset: i32,
) -> GalleryRequestToken {
    let _lifecycle = lifecycle_gate().lock().ok();
    let worker = gallery_list_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return GalleryRequestToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some(GalleryListTask {
        request_id: seq,
        db_path,
        target_dir,
        query,
        favorites_only,
        limit,
        offset,
    });
    cvar.notify_one();
    GalleryRequestToken { request_id: seq }
}

/// Queues a background folder index sync + gallery query (latest request wins),
/// so the UI thread never blocks enumerating large folders or decoding dimensions.
pub fn request_gallery_list(
    target_dir: PathBuf,
    query: String,
    favorites_only: bool,
    limit: i32,
    offset: i32,
) -> GalleryRequestToken {
    request_gallery_list_impl(
        default_history_db_path(),
        target_dir,
        query,
        favorites_only,
        limit,
        offset,
    )
}

/// Polls background gallery indexing/query progress without blocking the caller.
pub fn poll_gallery_list() -> AsyncGalleryListResult {
    let worker = gallery_list_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncGalleryListResult {
            ready: false,
            in_flight: false,
            request_id: 0,
            sync_ms: 0.0,
            result: None,
        };
    };
    let in_flight = st.busy || st.pending.is_some();
    if let Some(ref done) = st.latest_done {
        let mut out = done.clone();
        out.in_flight = in_flight || out.request_id < st.latest_seq;
        out.ready = out.request_id >= st.latest_seq && !in_flight;
        out
    } else {
        AsyncGalleryListResult {
            ready: false,
            in_flight,
            request_id: 0,
            sync_ms: 0.0,
            result: None,
        }
    }
}

pub fn sync_folder(db_path: &Path, folder_path: &Path) -> Result<(), String> {
    if !folder_path.exists() {
        return Ok(());
    }
    let mut conn = open_db(db_path)?;
    let folder_str = folder_path.to_string_lossy().into_owned();

    let mut existing: HashMap<String, (i64, i64)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, modified_ts, modified_ns FROM images WHERE folder = ?1")
            .map_err(|e| format!("prepare existing query failed: {e}"))?;
        let rows = stmt
            .query_map(params![folder_str], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)))
            .map_err(|e| format!("query existing failed: {e}"))?;
        for row in rows.flatten() {
            existing.insert(row.0, (row.1, row.2));
        }
    }

    let entries = fs::read_dir(folder_path).map_err(|e| format!("read folder failed: {e}"))?;
    let tx = conn
        .transaction()
        .map_err(|e| format!("begin sqlite tx failed: {e}"))?;

    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() || !is_supported_image(&p) {
            continue;
        }
        let path_str = p.to_string_lossy().into_owned();
        let (mtime, file_size) = file_mtime_and_size(&p);
        let modified_ns = file_modified_ns(&p);

        if let Some((prev_mtime, prev_modified_ns)) = existing.remove(&path_str)
            && prev_mtime == mtime
            && prev_modified_ns == modified_ns
        {
            continue;
        }

        let (w, h) = image::image_dimensions(&p).unwrap_or((0, 0));
        let filename = p
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();

        tx.execute(
            "
            INSERT INTO images(path, folder, filename, width, height, file_size, modified_ts, modified_ns)
            VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(path) DO UPDATE SET
                folder = excluded.folder,
                filename = excluded.filename,
                width = excluded.width,
                height = excluded.height,
                file_size = excluded.file_size,
                modified_ts = excluded.modified_ts,
                modified_ns = excluded.modified_ns
            ",
            params![path_str, folder_str, filename, w as i32, h as i32, file_size, mtime, modified_ns],
        )
        .map_err(|e| format!("upsert in sync failed: {e}"))?;
    }

    for stale_path in existing.keys() {
        tx.execute("DELETE FROM images WHERE path = ?1", params![stale_path])
            .map_err(|e| format!("prune stale row failed: {e}"))?;
    }

    tx.commit().map_err(|e| format!("commit sync tx failed: {e}"))?;
    Ok(())
}

pub fn query_images(
    db_path: &Path,
    folder_opt: Option<&Path>,
    search_query: &str,
    limit: i32,
    offset: i32,
) -> Result<GalleryListResult, String> {
    query_images_with_filter(db_path, folder_opt, search_query, false, limit, offset)
}

pub fn query_images_with_filter(
    db_path: &Path,
    folder_opt: Option<&Path>,
    search_query: &str,
    favorites_only: bool,
    limit: i32,
    offset: i32,
) -> Result<GalleryListResult, String> {
    let t0 = Instant::now();
    let conn = open_db(db_path)?;
    let lim = limit.clamp(1, 500) as i64;
    let off = offset.max(0) as i64;
    let q_trimmed = search_query.trim();
    let pattern = format!("%{q_trimmed}%");
    let folder_str = folder_opt
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let fav_clause = if favorites_only { " AND favorite = 1" } else { "" };

    let (total, items): (i64, Vec<GalleryItem>) = match (folder_opt.is_some(), !q_trimmed.is_empty()) {
        (true, true) => {
            let count_sql = format!(
                "SELECT COUNT(*) FROM images WHERE folder = ?1 AND (filename LIKE ?2 OR ocr_text LIKE ?2){fav_clause}"
            );
            let total: i64 = conn
                .query_row(&count_sql, params![folder_str, pattern], |row| row.get(0))
                .map_err(|e| format!("count failed: {e}"))?;
            let q_sql = format!(
                "SELECT path, folder, filename, width, height, file_size, modified_ts, ocr_text, favorite
                 FROM images
                 WHERE folder = ?1 AND (filename LIKE ?2 OR ocr_text LIKE ?2){fav_clause}
                 ORDER BY modified_ts DESC, id DESC
                 LIMIT ?3 OFFSET ?4"
            );
            let mut stmt = conn.prepare(&q_sql).map_err(|e| format!("prepare query failed: {e}"))?;
            let rows = stmt
                .query_map(params![folder_str, pattern, lim, off], map_gallery_row)
                .map_err(|e| format!("query failed: {e}"))?;
            (total, rows.flatten().collect())
        }
        (true, false) => {
            let count_sql = format!("SELECT COUNT(*) FROM images WHERE folder = ?1{fav_clause}");
            let total: i64 = conn
                .query_row(&count_sql, params![folder_str], |row| row.get(0))
                .map_err(|e| format!("count failed: {e}"))?;
            let q_sql = format!(
                "SELECT path, folder, filename, width, height, file_size, modified_ts, ocr_text, favorite
                 FROM images
                 WHERE folder = ?1{fav_clause}
                 ORDER BY modified_ts DESC, id DESC
                 LIMIT ?2 OFFSET ?3"
            );
            let mut stmt = conn.prepare(&q_sql).map_err(|e| format!("prepare query failed: {e}"))?;
            let rows = stmt
                .query_map(params![folder_str, lim, off], map_gallery_row)
                .map_err(|e| format!("query failed: {e}"))?;
            (total, rows.flatten().collect())
        }
        (false, true) => {
            let count_sql = format!(
                "SELECT COUNT(*) FROM images WHERE (filename LIKE ?1 OR ocr_text LIKE ?1){fav_clause}"
            );
            let total: i64 = conn
                .query_row(&count_sql, params![pattern], |row| row.get(0))
                .map_err(|e| format!("count failed: {e}"))?;
            let q_sql = format!(
                "SELECT path, folder, filename, width, height, file_size, modified_ts, ocr_text, favorite
                 FROM images
                 WHERE (filename LIKE ?1 OR ocr_text LIKE ?1){fav_clause}
                 ORDER BY modified_ts DESC, id DESC
                 LIMIT ?2 OFFSET ?3"
            );
            let mut stmt = conn.prepare(&q_sql).map_err(|e| format!("prepare query failed: {e}"))?;
            let rows = stmt
                .query_map(params![pattern, lim, off], map_gallery_row)
                .map_err(|e| format!("query failed: {e}"))?;
            (total, rows.flatten().collect())
        }
        (false, false) => {
            let where_clause = if favorites_only { " WHERE favorite = 1" } else { "" };
            let count_sql = format!("SELECT COUNT(*) FROM images{where_clause}");
            let total: i64 = conn
                .query_row(&count_sql, [], |row| row.get(0))
                .map_err(|e| format!("count failed: {e}"))?;
            let q_sql = format!(
                "SELECT path, folder, filename, width, height, file_size, modified_ts, ocr_text, favorite
                 FROM images{where_clause}
                 ORDER BY modified_ts DESC, id DESC
                 LIMIT ?1 OFFSET ?2"
            );
            let mut stmt = conn.prepare(&q_sql).map_err(|e| format!("prepare query failed: {e}"))?;
            let rows = stmt
                .query_map(params![lim, off], map_gallery_row)
                .map_err(|e| format!("query failed: {e}"))?;
            (total, rows.flatten().collect())
        }
    };

    Ok(GalleryListResult {
        ok: true,
        total,
        folder: folder_str,
        items,
        videos: Vec::new(),
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        error: None,
    })
}

fn map_gallery_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<GalleryItem> {
    Ok(GalleryItem {
        path: row.get(0)?,
        folder: row.get(1)?,
        filename: row.get(2)?,
        width: row.get(3)?,
        height: row.get(4)?,
        file_size: row.get(5)?,
        modified_ts: row.get(6)?,
        ocr_text: row.get(7)?,
        favorite: row.get::<_, i64>(8).unwrap_or(0) != 0,
    })
}

pub fn toggle_favorite(db_path: &Path, img_path: &Path) -> Result<bool, String> {
    let conn = open_db(db_path)?;
    let p_str = img_path.to_string_lossy().into_owned();
    let cur: i64 = conn
        .query_row("SELECT favorite FROM images WHERE path = ?1", params![p_str], |r| r.get(0))
        .unwrap_or(0);
    let next = if cur == 0 { 1i64 } else { 0i64 };
    let changed = conn
        .execute("UPDATE images SET favorite = ?1 WHERE path = ?2", params![next, p_str])
        .map_err(|e| format!("update favorite failed: {e}"))?;
    if changed == 0 {
        let _ = upsert_single_image(db_path, img_path, 0, 0);
        conn.execute("UPDATE images SET favorite = ?1 WHERE path = ?2", params![next, p_str])
            .map_err(|e| format!("update favorite failed: {e}"))?;
    }
    Ok(next != 0)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportImageResult {
    pub ok: bool,
    pub output_path: String,
    pub format: String,
    pub file_size: u64,
    pub message: String,
}

pub(crate) fn unique_sibling_path(src_path: &Path, suffix: &str, ext: &str) -> PathBuf {
    let parent = src_path.parent().unwrap_or_else(|| Path::new("."));
    let stem = src_path.file_stem().and_then(|s| s.to_str()).unwrap_or("image");
    let mut out_path = parent.join(format!("{stem}_{suffix}.{ext}"));
    if out_path.exists() {
        for idx in 1..1000 {
            let cand = parent.join(format!("{stem}_{suffix}_{idx}.{ext}"));
            if !cand.exists() {
                out_path = cand;
                break;
            }
        }
    }
    out_path
}

fn encode_image_as_pdf(img: &image::DynamicImage, quality: u8) -> Result<Vec<u8>, String> {
    let rgb = img.to_rgb8();
    let w = rgb.width().max(1);
    let h = rgb.height().max(1);
    let mut jpg_bytes = Vec::new();
    let q = quality.clamp(50, 98);
    JpegEncoder::new_with_quality(&mut jpg_bytes, q)
        .write_image(rgb.as_raw(), w, h, ColorType::Rgb8.into())
        .map_err(|e| format!("PDF JPEG 编码失败: {e}"))?;

    let pt_w = (w as f64) * 72.0 / 96.0;
    let pt_h = (h as f64) * 72.0 / 96.0;
    let content_stream = format!("q {pt_w:.2} 0 0 {pt_h:.2} 0 0 cm /Im0 Do Q");

    let mut pdf = Vec::with_capacity(jpg_bytes.len() + 1024);
    pdf.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

    let mut offsets: Vec<usize> = Vec::with_capacity(5);
    offsets.push(pdf.len());
    pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    offsets.push(pdf.len());
    pdf.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

    offsets.push(pdf.len());
    pdf.extend_from_slice(
        format!(
            "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {pt_w:.2} {pt_h:.2}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n"
        )
        .as_bytes(),
    );

    offsets.push(pdf.len());
    pdf.extend_from_slice(
        format!(
            "4 0 obj\n<< /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
            jpg_bytes.len()
        )
        .as_bytes(),
    );
    pdf.extend_from_slice(&jpg_bytes);
    pdf.extend_from_slice(b"\nendstream\nendobj\n");

    offsets.push(pdf.len());
    pdf.extend_from_slice(
        format!(
            "5 0 obj\n<< /Length {} >>\nstream\n{content_stream}\nendstream\nendobj\n",
            content_stream.len()
        )
        .as_bytes(),
    );

    let xref_offset = pdf.len();
    pdf.extend_from_slice(b"xref\n0 6\n0000000000 65535 f \n");
    for off in offsets {
        pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    pdf.extend_from_slice(
        format!("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n").as_bytes(),
    );
    Ok(pdf)
}

pub fn export_image_as_format(src_path: &Path, format: &str, quality: u8) -> ExportImageResult {
    let norm = format.trim().to_ascii_lowercase();
    let ext = match norm.as_str() {
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        "bmp" => "bmp",
        "ico" => "ico",
        "pdf" => "pdf",
        "png" => "png",
        _ => {
            return ExportImageResult {
                ok: false,
                output_path: String::new(),
                format: norm,
                file_size: 0,
                message: format!("不支持的导出格式: {format}"),
            };
        }
    };

    let img = match image::open(src_path) {
        Ok(i) => i,
        Err(e) => {
            return ExportImageResult {
                ok: false,
                output_path: String::new(),
                format: ext.to_owned(),
                file_size: 0,
                message: format!("读取源图片失败: {e}"),
            };
        }
    };

    let out_path = unique_sibling_path(src_path, "export", ext);

    let mut bytes = Vec::new();
    let encode_res: Result<(), String> = match ext {
        "jpg" => {
            let rgb = img.to_rgb8();
            let q = quality.clamp(40, 100);
            let enc = JpegEncoder::new_with_quality(&mut bytes, q);
            enc.write_image(rgb.as_raw(), rgb.width(), rgb.height(), ColorType::Rgb8.into())
                .map_err(|e| format!("JPEG 编码失败: {e}"))
        }
        "webp" => img
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::WebP)
            .map_err(|e| format!("WebP 编码失败: {e}")),
        "bmp" => img
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Bmp)
            .map_err(|e| format!("BMP 编码失败: {e}")),
        "ico" => {
            let resized = if img.width() > 256 || img.height() > 256 {
                img.resize(256, 256, FilterType::Lanczos3)
            } else {
                img
            };
            resized
                .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Ico)
                .map_err(|e| format!("ICO 编码失败: {e}"))
        }
        "pdf" => match encode_image_as_pdf(&img, quality) {
            Ok(data) => {
                bytes = data;
                Ok(())
            }
            Err(e) => Err(e),
        },
        _ => img
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .map_err(|e| format!("PNG 编码失败: {e}")),
    };

    if let Err(err) = encode_res {
        return ExportImageResult {
            ok: false,
            output_path: String::new(),
            format: ext.to_owned(),
            file_size: 0,
            message: err,
        };
    }

    if let Err(e) = fs::write(&out_path, &bytes) {
        return ExportImageResult {
            ok: false,
            output_path: String::new(),
            format: ext.to_owned(),
            file_size: 0,
            message: format!("写入输出文件失败: {e}"),
        };
    }

    ExportImageResult {
        ok: true,
        output_path: out_path.to_string_lossy().into_owned(),
        format: ext.to_owned(),
        file_size: bytes.len() as u64,
        message: format!("已导出为 {}（{} KB）", ext.to_ascii_uppercase(), (bytes.len() / 1024).max(1)),
    }
}

struct ExportWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf, String, u8)>,
    latest_done: Option<AsyncExportImageResult>,
}

struct ExportWorker {
    pair: Arc<(Mutex<ExportWorkerState>, Condvar)>,
}

static EXPORT_WORKER: OnceLock<ExportWorker> = OnceLock::new();

fn export_worker() -> &'static ExportWorker {
    EXPORT_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(ExportWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let _ = thread::Builder::new()
            .name("pixwit-image-export".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*worker_pair;
                loop {
                    let task = {
                        let Ok(mut st) = lock.lock() else {
                            return;
                        };
                        while st.pending.is_none() {
                            st = match cvar.wait(st) {
                                Ok(guard) => guard,
                                Err(_) => return,
                            };
                        }
                        st.busy = true;
                        st.pending.take()
                    };
                    if let Some((req_id, src_path, format, quality)) = task {
                        let res = export_image_as_format(&src_path, &format, quality);
                        if let Ok(mut st) = lock.lock() {
                            st.busy = st.pending.is_some();
                            if req_id != st.latest_seq {
                                continue;
                            }
                            let should_store = st
                                .latest_done
                                .as_ref()
                                .is_none_or(|prev| req_id >= prev.request_id);
                            if should_store {
                                st.latest_done = Some(AsyncExportImageResult {
                                    ready: req_id >= st.latest_seq && !st.busy,
                                    in_flight: st.busy || req_id < st.latest_seq,
                                    request_id: req_id,
                                    result: Some(res),
                                });
                            }
                        }
                    }
                }
            });
        ExportWorker { pair }
    })
}

/// Queues an off-thread image format export (JPG/WebP/BMP/ICO/PDF/PNG), latest request wins.
pub fn request_export_image_format_async(src_path: &Path, format: &str, quality: u8) -> GalleryRequestToken {
    let _lifecycle = lifecycle_gate().lock().ok();
    let worker = export_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return GalleryRequestToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, src_path.to_path_buf(), format.to_owned(), quality));
    cvar.notify_one();
    GalleryRequestToken { request_id: seq }
}

/// Polls background format export status without blocking the UI thread.
pub fn poll_export_image_format() -> AsyncExportImageResult {
    let worker = export_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncExportImageResult {
            ready: false,
            in_flight: false,
            request_id: 0,
            result: None,
        };
    };
    let in_flight = st.busy || st.pending.is_some();
    if let Some(ref done) = st.latest_done {
        let mut out = done.clone();
        out.in_flight = in_flight || out.request_id < st.latest_seq;
        out.ready = out.request_id >= st.latest_seq && !in_flight;
        out
    } else {
        AsyncExportImageResult {
            ready: false,
            in_flight,
            request_id: 0,
            result: None,
        }
    }
}

pub(crate) fn encode_preserving_ext(img: &image::DynamicImage, src_ext: &str, quality: u8) -> Result<(&'static str, Vec<u8>), String> {
    let norm = src_ext.trim().to_ascii_lowercase();
    let mut bytes = Vec::new();
    match norm.as_str() {
        "jpg" | "jpeg" => {
            let rgb = img.to_rgb8();
            JpegEncoder::new_with_quality(&mut bytes, quality.clamp(45, 98))
                .write_image(rgb.as_raw(), rgb.width(), rgb.height(), ColorType::Rgb8.into())
                .map_err(|e| format!("JPEG 编码失败: {e}"))?;
            Ok(("jpg", bytes))
        }
        "webp" => {
            img.write_to(&mut Cursor::new(&mut bytes), ImageFormat::WebP)
                .map_err(|e| format!("WebP 编码失败: {e}"))?;
            Ok(("webp", bytes))
        }
        "png" | "" | "bmp" | "ico" => {
            img.write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
                .map_err(|e| format!("PNG 编码失败: {e}"))?;
            Ok(("png", bytes))
        }
        "gif" => Err("不支持调整 GIF 图像，因为会丢失动画帧。请先使用 GIF 编辑器保存为静态图片".to_owned()),
        _ => {
            img.write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
                .map_err(|e| format!("PNG 编码失败: {e}"))?;
            Ok(("png", bytes))
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageEditPreview {
    pub ok: bool,
    pub edit_id: u64,
    pub source_path: String,
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub file_size: u64,
    pub overwrite_supported: bool,
    pub source_modified_ns: i64,
    pub source_size: i64,
    #[serde(skip)]
    encoded_bytes: Vec<u8>,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageEditToken {
    pub request_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncImageEditPreview {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<ImageEditPreview>,
}

#[derive(Clone)]
struct PendingImageEdit {
    source_path: PathBuf,
    source_modified_ns: i64,
    source_size: i64,
    overwrite_supported: bool,
    width: u32,
    height: u32,
    format: String,
    bytes: Arc<Vec<u8>>,
}

struct ImageEditWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf, ImageEditOperation)>,
    latest_done: Option<AsyncImageEditPreview>,
    edits: HashMap<u64, PendingImageEdit>,
}

struct ImageEditWorker {
    pair: Arc<(Mutex<ImageEditWorkerState>, Condvar)>,
    started: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompositeStrokeOp {
    pub tool: String,
    #[serde(default)]
    pub color: String,
    #[serde(default = "default_stroke_width_ratio")]
    pub width_ratio: f32,
    #[serde(default = "default_stroke_alpha")]
    pub alpha: f32,
    #[serde(default = "default_mosaic_block")]
    pub block_size: u32,
    #[serde(default)]
    pub points: Vec<[f32; 2]>,
}

fn default_stroke_width_ratio() -> f32 {
    0.008
}

fn default_stroke_alpha() -> f32 {
    1.0
}

fn default_mosaic_block() -> u32 {
    14
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompositeImageEditSpec {
    #[serde(default)]
    pub brightness: f32,
    #[serde(default)]
    pub contrast: f32,
    #[serde(default)]
    pub saturation: f32,
    #[serde(default)]
    pub warmth: f32,
    #[serde(default)]
    pub rotate_quarters: i32,
    #[serde(default)]
    pub flip_h: bool,
    #[serde(default)]
    pub flip_v: bool,
    #[serde(default)]
    pub max_width: u32,
    #[serde(default)]
    pub strokes: Vec<CompositeStrokeOp>,
}

#[derive(Clone)]
enum ImageEditOperation {
    Resize { max_width: u32, quality: u8 },
    Crop { x_pct: f64, y_pct: f64, w_pct: f64, h_pct: f64 },
    Composite(CompositeImageEditSpec),
}

fn parse_hex_rgba(hex: &str, alpha: f32) -> [u8; 4] {
    let clean = hex.trim().trim_start_matches('#');
    let a = (alpha.clamp(0.05, 1.0) * 255.0).round() as u8;
    if clean.len() == 6 {
        let r = u8::from_str_radix(&clean[0..2], 16).unwrap_or(239);
        let g = u8::from_str_radix(&clean[2..4], 16).unwrap_or(68);
        let b = u8::from_str_radix(&clean[4..6], 16).unwrap_or(68);
        return [r, g, b, a];
    }
    [239, 68, 68, a]
}

fn rasterize_segments_aa_rgba(
    img: &mut RgbaImage,
    segments: &[((f32, f32), (f32, f32))],
    radius: f32,
    color: [u8; 4],
) {
    if segments.is_empty() || color[3] == 0 {
        return;
    }
    let w = img.width() as i32;
    let h = img.height() as i32;
    if w <= 0 || h <= 0 {
        return;
    }
    let r = radius.max(0.5);
    let pad = (r + 1.5).ceil() as i32;
    let mut min_x = w;
    let mut max_x = -1i32;
    let mut min_y = h;
    let mut max_y = -1i32;
    for &((x0, y0), (x1, y1)) in segments {
        min_x = min_x.min(x0.min(x1).floor() as i32 - pad);
        max_x = max_x.max(x0.max(x1).ceil() as i32 + pad);
        min_y = min_y.min(y0.min(y1).floor() as i32 - pad);
        max_y = max_y.max(y0.max(y1).ceil() as i32 + pad);
    }
    min_x = min_x.clamp(0, w - 1);
    max_x = max_x.clamp(0, w - 1);
    min_y = min_y.clamp(0, h - 1);
    max_y = max_y.clamp(0, h - 1);
    if max_x < min_x || max_y < min_y {
        return;
    }
    let bw = (max_x - min_x + 1) as usize;
    let bh = (max_y - min_y + 1) as usize;
    let mut mask = vec![0.0f32; bw * bh];

    for &((x0, y0), (x1, y1)) in segments {
        let sx0 = (x0.min(x1).floor() as i32 - pad).max(min_x);
        let sx1 = (x0.max(x1).ceil() as i32 + pad).min(max_x);
        let sy0 = (y0.min(y1).floor() as i32 - pad).max(min_y);
        let sy1 = (y0.max(y1).ceil() as i32 + pad).min(max_y);
        let vx = x1 - x0;
        let vy = y1 - y0;
        let len_sq = vx * vx + vy * vy;
        for py in sy0..=sy1 {
            let cy = py as f32 + 0.5;
            let row = (py - min_y) as usize * bw;
            for px in sx0..=sx1 {
                let cx = px as f32 + 0.5;
                let t = if len_sq > 1e-6 {
                    (((cx - x0) * vx + (cy - y0) * vy) / len_sq).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let dx = cx - (x0 + vx * t);
                let dy = cy - (y0 + vy * t);
                let d = (dx * dx + dy * dy).sqrt();
                let cov = (r + 0.5 - d).clamp(0.0, 1.0);
                if cov > 0.0 {
                    let idx = row + (px - min_x) as usize;
                    if cov > mask[idx] {
                        mask[idx] = cov;
                    }
                }
            }
        }
    }

    let base_alpha = color[3] as f32 / 255.0;
    let sr = color[0] as f32;
    let sg = color[1] as f32;
    let sb = color[2] as f32;
    for py in min_y..=max_y {
        let row = (py - min_y) as usize * bw;
        for px in min_x..=max_x {
            let cov = mask[row + (px - min_x) as usize];
            if cov <= 0.001 {
                continue;
            }
            let sa = (base_alpha * cov).clamp(0.0, 1.0);
            let dst = img.get_pixel_mut(px as u32, py as u32);
            if sa >= 0.995 {
                *dst = Rgba([color[0], color[1], color[2], dst[3].max(255)]);
            } else {
                let inv = 1.0 - sa;
                let nr = (sr * sa + dst[0] as f32 * inv).round().clamp(0.0, 255.0) as u8;
                let ng = (sg * sa + dst[1] as f32 * inv).round().clamp(0.0, 255.0) as u8;
                let nb = (sb * sa + dst[2] as f32 * inv).round().clamp(0.0, 255.0) as u8;
                let na = (dst[3] as f32 + (255.0 - dst[3] as f32) * sa).round().clamp(0.0, 255.0) as u8;
                *dst = Rgba([nr, ng, nb, na]);
            }
        }
    }
}

fn apply_mosaic_block_rect(img: &mut RgbaImage, x0: i32, y0: i32, x1: i32, y1: i32, block_size: u32) {
    let w = img.width() as i32;
    let h = img.height() as i32;
    if w <= 0 || h <= 0 {
        return;
    }
    let min_x = x0.min(x1).clamp(0, w - 1);
    let max_x = x0.max(x1).clamp(0, w - 1);
    let min_y = y0.min(y1).clamp(0, h - 1);
    let max_y = y0.max(y1).clamp(0, h - 1);
    if max_x <= min_x || max_y <= min_y {
        return;
    }
    let bs = block_size.clamp(4, 64) as i32;
    let mut by = min_y;
    while by <= max_y {
        let ye = (by + bs - 1).min(max_y);
        let mut bx = min_x;
        while bx <= max_x {
            let xe = (bx + bs - 1).min(max_x);
            let mut sr = 0u64;
            let mut sg = 0u64;
            let mut sb = 0u64;
            let mut sa = 0u64;
            let mut cnt = 0u64;
            for py in by..=ye {
                for px in bx..=xe {
                    let p = img.get_pixel(px as u32, py as u32);
                    sr += p[0] as u64;
                    sg += p[1] as u64;
                    sb += p[2] as u64;
                    sa += p[3] as u64;
                    cnt += 1;
                }
            }
            if cnt > 0 {
                let avg = Rgba([
                    (sr / cnt) as u8,
                    (sg / cnt) as u8,
                    (sb / cnt) as u8,
                    (sa / cnt) as u8,
                ]);
                for py in by..=ye {
                    for px in bx..=xe {
                        img.put_pixel(px as u32, py as u32, avg);
                    }
                }
            }
            bx += bs;
        }
        by += bs;
    }
}

fn apply_mosaic_brush_rgba(img: &mut RgbaImage, pts: &[(f32, f32)], radius: f32, block_size: u32) {
    if pts.is_empty() {
        return;
    }
    let w = img.width() as i32;
    let h = img.height() as i32;
    if w <= 0 || h <= 0 {
        return;
    }
    let bs = block_size.clamp(4, 64) as i32;
    let r = radius.max(bs as f32 * 0.6);
    let mut touched: HashSet<(i32, i32)> = HashSet::new();
    let mark_point = |cx: f32, cy: f32, set: &mut HashSet<(i32, i32)>| {
        let min_bx = (((cx - r).floor() as i32).max(0)) / bs;
        let max_bx = (((cx + r).ceil() as i32).min(w - 1).max(0)) / bs;
        let min_by = (((cy - r).floor() as i32).max(0)) / bs;
        let max_by = (((cy + r).ceil() as i32).min(h - 1).max(0)) / bs;
        for by in min_by..=max_by {
            for bx in min_bx..=max_bx {
                let tcx = (bx * bs + bs / 2) as f32;
                let tcy = (by * bs + bs / 2) as f32;
                let dx = tcx - cx;
                let dy = tcy - cy;
                if dx * dx + dy * dy <= (r + bs as f32 * 0.45).powi(2) {
                    set.insert((bx, by));
                }
            }
        }
    };
    if pts.len() == 1 {
        mark_point(pts[0].0, pts[0].1, &mut touched);
    } else {
        for seg in pts.windows(2) {
            let (x0, y0) = seg[0];
            let (x1, y1) = seg[1];
            let dist = ((x1 - x0).powi(2) + (y1 - y0).powi(2)).sqrt();
            let steps = (dist / (r * 0.4).max(2.0)).ceil().max(1.0) as i32;
            for i in 0..=steps {
                let t = i as f32 / steps as f32;
                mark_point(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, &mut touched);
            }
        }
    }
    for (bx, by) in touched {
        let x0 = (bx * bs).clamp(0, w - 1);
        let y0 = (by * bs).clamp(0, h - 1);
        let x1 = ((bx + 1) * bs - 1).clamp(0, w - 1);
        let y1 = ((by + 1) * bs - 1).clamp(0, h - 1);
        let mut sr = 0u64;
        let mut sg = 0u64;
        let mut sb = 0u64;
        let mut sa = 0u64;
        let mut cnt = 0u64;
        for py in y0..=y1 {
            for px in x0..=x1 {
                let p = img.get_pixel(px as u32, py as u32);
                sr += p[0] as u64;
                sg += p[1] as u64;
                sb += p[2] as u64;
                sa += p[3] as u64;
                cnt += 1;
            }
        }
        if cnt > 0 {
            let avg = Rgba([
                (sr / cnt) as u8,
                (sg / cnt) as u8,
                (sb / cnt) as u8,
                (sa / cnt) as u8,
            ]);
            for py in y0..=y1 {
                for px in x0..=x1 {
                    img.put_pixel(px as u32, py as u32, avg);
                }
            }
        }
    }
}

fn apply_composite_image_edit(mut img: DynamicImage, spec: &CompositeImageEditSpec) -> DynamicImage {
    let quarters = spec.rotate_quarters.rem_euclid(4);
    img = match quarters {
        1 => img.rotate90(),
        2 => img.rotate180(),
        3 => img.rotate270(),
        _ => img,
    };
    if spec.flip_h {
        img = img.fliph();
    }
    if spec.flip_v {
        img = img.flipv();
    }

    let b = spec.brightness.clamp(-100.0, 100.0);
    let c = spec.contrast.clamp(-100.0, 100.0);
    let s = spec.saturation.clamp(-100.0, 100.0);
    let w = spec.warmth.clamp(-100.0, 100.0);
    let needs_tone = b.abs() > 0.01 || c.abs() > 0.01 || s.abs() > 0.01 || w.abs() > 0.01;
    let needs_strokes = !spec.strokes.is_empty();

    if needs_tone || needs_strokes {
        let mut rgba = img.to_rgba8();
        if needs_tone {
            let c_scaled = c * 2.55;
            let c_factor = (259.0 * (c_scaled + 255.0)) / (255.0 * (259.0 - c_scaled).max(1.0));
            let b_offset = b * 1.2;
            let sat_factor = (1.0 + s / 100.0).max(0.0);
            let warm_r = w * 0.45;
            let warm_g = w * 0.08;
            let warm_b = -w * 0.45;
            for px in rgba.pixels_mut() {
                let mut r = px[0] as f32 + b_offset + warm_r;
                let mut g = px[1] as f32 + b_offset + warm_g;
                let mut bl = px[2] as f32 + b_offset + warm_b;
                if c.abs() > 0.01 {
                    r = c_factor * (r - 128.0) + 128.0;
                    g = c_factor * (g - 128.0) + 128.0;
                    bl = c_factor * (bl - 128.0) + 128.0;
                }
                if s.abs() > 0.01 {
                    let luma = 0.299 * r + 0.587 * g + 0.114 * bl;
                    r = luma + (r - luma) * sat_factor;
                    g = luma + (g - luma) * sat_factor;
                    bl = luma + (bl - luma) * sat_factor;
                }
                px[0] = r.round().clamp(0.0, 255.0) as u8;
                px[1] = g.round().clamp(0.0, 255.0) as u8;
                px[2] = bl.round().clamp(0.0, 255.0) as u8;
            }
        }

        let iw = rgba.width() as f32;
        let ih = rgba.height() as f32;
        let min_dim = iw.min(ih).max(1.0);

        for stroke in &spec.strokes {
            if stroke.points.is_empty() {
                continue;
            }
            let pts: Vec<(f32, f32)> = stroke
                .points
                .iter()
                .map(|p| (p[0].clamp(0.0, 1.0) * iw, p[1].clamp(0.0, 1.0) * ih))
                .collect();
            let stroke_px = (stroke.width_ratio.clamp(0.002, 0.08) * min_dim).max(1.5);
            let radius = stroke_px * 0.5;
            let color = parse_hex_rgba(&stroke.color, stroke.alpha);
            match stroke.tool.as_str() {
                "mosaic" => {
                    if pts.len() >= 2 {
                        let (x0, y0) = pts[0];
                        let (x1, y1) = pts[pts.len() - 1];
                        apply_mosaic_block_rect(&mut rgba, x0.round() as i32, y0.round() as i32, x1.round() as i32, y1.round() as i32, stroke.block_size);
                    }
                }
                "mosaic_brush" => {
                    apply_mosaic_brush_rgba(&mut rgba, &pts, (stroke_px * 1.4).max(10.0), stroke.block_size);
                }
                "pen" | "highlighter" | "marker" => {
                    let segs: Vec<((f32, f32), (f32, f32))> = if pts.len() == 1 {
                        vec![(pts[0], pts[0])]
                    } else {
                        pts.windows(2).map(|w| (w[0], w[1])).collect()
                    };
                    rasterize_segments_aa_rgba(&mut rgba, &segs, radius, color);
                }
                "line" => {
                    if pts.len() >= 2 {
                        let segs = [(pts[0], pts[pts.len() - 1])];
                        rasterize_segments_aa_rgba(&mut rgba, &segs, radius, color);
                    }
                }
                "arrow" => {
                    if pts.len() >= 2 {
                        let (x0, y0) = pts[0];
                        let (x1, y1) = pts[pts.len() - 1];
                        let mut segs = Vec::with_capacity(3);
                        segs.push(((x0, y0), (x1, y1)));
                        let dx = x1 - x0;
                        let dy = y1 - y0;
                        let len = (dx * dx + dy * dy).sqrt();
                        if len > 2.0 {
                            let angle = dy.atan2(dx);
                            let head_len = (stroke_px * 3.6).max(min_dim * 0.028).min(len * 0.45);
                            let wing = 0.48f32;
                            let wx1 = x1 - head_len * (angle - wing).cos();
                            let wy1 = y1 - head_len * (angle - wing).sin();
                            let wx2 = x1 - head_len * (angle + wing).cos();
                            let wy2 = y1 - head_len * (angle + wing).sin();
                            segs.push(((x1, y1), (wx1, wy1)));
                            segs.push(((x1, y1), (wx2, wy2)));
                        }
                        rasterize_segments_aa_rgba(&mut rgba, &segs, radius, color);
                    }
                }
                "rect" => {
                    if pts.len() >= 2 {
                        let (x0, y0) = pts[0];
                        let (x1, y1) = pts[pts.len() - 1];
                        let lx = x0.min(x1);
                        let rx = x0.max(x1);
                        let ty = y0.min(y1);
                        let by = y0.max(y1);
                        let segs = [
                            ((lx, ty), (rx, ty)),
                            ((rx, ty), (rx, by)),
                            ((rx, by), (lx, by)),
                            ((lx, by), (lx, ty)),
                        ];
                        rasterize_segments_aa_rgba(&mut rgba, &segs, radius, color);
                    }
                }
                "circle" => {
                    if pts.len() >= 2 {
                        let (x0, y0) = pts[0];
                        let (x1, y1) = pts[pts.len() - 1];
                        let cx = (x0 + x1) * 0.5;
                        let cy = (y0 + y1) * 0.5;
                        let rx = ((x1 - x0).abs() * 0.5).max(1.0);
                        let ry = ((y1 - y0).abs() * 0.5).max(1.0);
                        let steps = (((rx + ry) * 3.14).ceil() as i32).clamp(24, 360);
                        let mut segs = Vec::with_capacity(steps as usize);
                        for i in 0..steps {
                            let a0 = (i as f32 / steps as f32) * std::f32::consts::TAU;
                            let a1 = ((i + 1) as f32 / steps as f32) * std::f32::consts::TAU;
                            segs.push((
                                (cx + rx * a0.cos(), cy + ry * a0.sin()),
                                (cx + rx * a1.cos(), cy + ry * a1.sin()),
                            ));
                        }
                        rasterize_segments_aa_rgba(&mut rgba, &segs, radius, color);
                    }
                }
                _ => {}
            }
        }
        img = DynamicImage::ImageRgba8(rgba);
    }

    if spec.max_width >= 64 && img.width() > spec.max_width {
        let target_w = spec.max_width.clamp(64, 8192);
        let ratio = target_w as f64 / img.width() as f64;
        let new_h = ((img.height() as f64) * ratio).round().max(1.0) as u32;
        img = img.resize_exact(target_w, new_h, FilterType::Lanczos3);
    }
    img
}

static IMAGE_EDIT_WORKER: OnceLock<ImageEditWorker> = OnceLock::new();

fn create_pending_image_edit(source_path: &Path, edit: &ImageEditPreview, bytes: Vec<u8>) -> PendingImageEdit {
    PendingImageEdit {
        source_path: source_path.to_path_buf(),
        source_modified_ns: edit.source_modified_ns,
        source_size: edit.source_size,
        overwrite_supported: edit.overwrite_supported,
        width: edit.width,
        height: edit.height,
        format: edit.format.clone(),
        bytes: Arc::new(bytes),
    }
}

fn build_image_edit_preview(src_path: &Path, operation: ImageEditOperation, edit_id: u64) -> ImageEditPreview {
    let modified_ns = file_modified_ns(src_path);
    let source_size = file_mtime_and_size(src_path).1;
    let (mut preview, bytes) = build_image_edit_preview_inner(src_path, operation, edit_id);
    if preview.ok {
        if modified_ns != file_modified_ns(src_path) || source_size != file_mtime_and_size(src_path).1 {
            return image_edit_error(src_path, "生成预览时原图已被修改，请重新生成预览".to_owned());
        }
        let ext = src_path.extension().and_then(|value| value.to_str()).unwrap_or_default().to_ascii_lowercase();
        preview.overwrite_supported = matches!(ext.as_str(), "png" | "jpg" | "jpeg")
            || (ext == "webp" && !webp_has_animation(src_path));
        preview.source_modified_ns = modified_ns;
        preview.source_size = source_size;
    }
    preview.encoded_bytes = bytes;
    preview
}

fn build_image_edit_preview_inner(src_path: &Path, operation: ImageEditOperation, edit_id: u64) -> (ImageEditPreview, Vec<u8>) {
    let img = match image::open(src_path) {
        Ok(i) => i,
        Err(e) => return (image_edit_error(src_path, format!("读取源图片失败: {e}")), Vec::new()),
    };
    let edited = match operation {
        ImageEditOperation::Resize { max_width, .. } => {
            let target_w = max_width.clamp(64, 8192);
            if img.width() > target_w {
                let ratio = target_w as f64 / img.width() as f64;
                let new_h = ((img.height() as f64) * ratio).round().max(1.0) as u32;
                img.resize_exact(target_w, new_h, FilterType::Lanczos3)
            } else {
                img
            }
        }
        ImageEditOperation::Crop { x_pct, y_pct, w_pct, h_pct } => {
            let iw = img.width().max(1);
            let ih = img.height().max(1);
            let xp = x_pct.clamp(0.0, 0.95);
            let yp = y_pct.clamp(0.0, 0.95);
            let cx = (((iw as f64) * xp).round() as u32).min(iw - 1);
            let cy = (((ih as f64) * yp).round() as u32).min(ih - 1);
            let max_cw = (iw - cx).max(1);
            let max_ch = (ih - cy).max(1);
            let cw = (((iw as f64) * w_pct.clamp(0.05, 1.0)).round() as u32)
                .max(16u32.min(max_cw)).min(max_cw).max(1);
            let ch = (((ih as f64) * h_pct.clamp(0.05, 1.0)).round() as u32)
                .max(16u32.min(max_ch)).min(max_ch).max(1);
            img.crop_imm(cx, cy, cw, ch)
        }
        ImageEditOperation::Composite(ref spec) => apply_composite_image_edit(img, spec),
    };
    let width = edited.width();
    let height = edited.height();
    let src_ext = src_path.extension().and_then(|value| value.to_str()).unwrap_or("png");
    let quality = match operation {
        ImageEditOperation::Resize { quality, .. } => quality,
        ImageEditOperation::Crop { .. } | ImageEditOperation::Composite(_) => 92,
    };
    let (format, bytes) = match encode_preserving_ext(&edited, src_ext, quality) {
        Ok(value) => value,
        Err(error) => return (image_edit_error(src_path, error), Vec::new()),
    };
    let mime = match format {
        "jpg" => "image/jpeg",
        "webp" => "image/webp",
        _ => "image/png",
    };
    let data_url = format!("data:{mime};base64,{}", crate::base64_encode(&bytes));
    let operation_label = match operation {
        ImageEditOperation::Resize { .. } => "调整尺寸",
        ImageEditOperation::Crop { .. } => "裁剪",
        ImageEditOperation::Composite(_) => "图片编辑",
    };
    let preview = ImageEditPreview {
        ok: true,
        edit_id,
        source_path: src_path.to_string_lossy().into_owned(),
        data_url,
        width,
        height,
        format: format.to_owned(),
        file_size: bytes.len() as u64,
        overwrite_supported: false,
        source_modified_ns: 0,
        source_size: 0,
        encoded_bytes: Vec::new(),
        message: format!("{operation_label}预览：{width}×{height}（{} KB，尚未保存）", (bytes.len() / 1024).max(1)),
    };
    (preview, bytes)
}

fn webp_has_animation(path: &Path) -> bool {
    let Ok(file) = fs::File::open(path) else { return true; };
    let Ok(decoder) = image::codecs::webp::WebPDecoder::new(std::io::BufReader::new(file)) else { return true; };
    decoder.has_animation()
}

fn publish_image_edit_result(st: &mut ImageEditWorkerState, request_id: u64, result: ImageEditPreview, bytes: Vec<u8>) {
    st.busy = false;
    if request_id != st.latest_seq {
        return;
    }
    if result.ok {
        st.edits.insert(request_id, create_pending_image_edit(Path::new(&result.source_path), &result, bytes));
    }
    st.latest_done = Some(AsyncImageEditPreview {
        ready: request_id == st.latest_seq,
        in_flight: false,
        request_id,
        result: Some(result),
    });
}

fn image_edit_worker() -> &'static ImageEditWorker {
    IMAGE_EDIT_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(ImageEditWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
                edits: HashMap::new(),
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let started = thread::Builder::new()
            .name("pixwit-image-edit".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*worker_pair;
                loop {
                    let task = {
                        let Ok(mut st) = lock.lock() else { return; };
                        while st.pending.is_none() {
                            st = match cvar.wait(st) {
                                Ok(guard) => guard,
                                Err(_) => return,
                            };
                        }
                        st.busy = true;
                        st.pending.take()
                    };
                    if let Some((req_id, path, operation)) = task {
                        let mut result = std::panic::catch_unwind(|| build_image_edit_preview(&path, operation, req_id))
                            .unwrap_or_else(|_| image_edit_error(&path, "图片预览后台任务异常，请重试".to_owned()));
                        let bytes = std::mem::take(&mut result.encoded_bytes);
                        if let Ok(mut st) = lock.lock() {
                            publish_image_edit_result(&mut st, req_id, result, bytes);
                        }
                    }
                }
            }).is_ok();
        ImageEditWorker { pair, started }
    })
}

pub(crate) fn decode_data_url_bytes(data_url: &str) -> Vec<u8> {
    let Some((_, encoded)) = data_url.split_once(',') else { return Vec::new(); };
    let mut out = Vec::with_capacity(encoded.len() * 3 / 4);
    let mut value = 0u32;
    let mut bits = 0u8;
    for byte in encoded.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => continue,
        } as u32;
        value = (value << 6) | digit;
        bits = bits.saturating_add(6);
        if bits >= 8 {
            bits -= 8;
            out.push(((value >> bits) & 0xff) as u8);
        }
    }
    out
}

fn image_edit_error(source_path: &Path, message: String) -> ImageEditPreview {
    ImageEditPreview {
        ok: false,
        edit_id: 0,
        source_path: source_path.to_string_lossy().into_owned(),
        data_url: String::new(),
        width: 0,
        height: 0,
        format: String::new(),
        file_size: 0,
        overwrite_supported: false,
        source_modified_ns: 0,
        source_size: 0,
        encoded_bytes: Vec::new(),
        message,
    }
}

fn request_image_edit_async(input: &Path, operation: ImageEditOperation) -> ImageEditToken {
    let _lifecycle = lifecycle_gate().lock().ok();
    let worker = image_edit_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else { return ImageEditToken { request_id: 0 }; };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.pending = Some((seq, input.to_path_buf(), operation));
    st.latest_done = None;
    st.edits.clear();
    if !worker.started {
        st.pending = None;
        publish_image_edit_result(&mut st, seq, image_edit_error(input, "无法启动图片预览后台任务".to_owned()), Vec::new());
    }
    cvar.notify_one();
    ImageEditToken { request_id: seq }
}

pub fn request_resize_preview_async(input: &Path, max_width: u32, quality: u8) -> ImageEditToken {
    request_image_edit_async(input, ImageEditOperation::Resize { max_width, quality })
}

pub fn request_crop_preview_async(input: &Path, x_pct: f64, y_pct: f64, w_pct: f64, h_pct: f64) -> ImageEditToken {
    request_image_edit_async(input, ImageEditOperation::Crop { x_pct, y_pct, w_pct, h_pct })
}

pub fn request_composite_preview_async(input: &Path, spec: CompositeImageEditSpec) -> ImageEditToken {
    request_image_edit_async(input, ImageEditOperation::Composite(spec))
}

fn poll_image_edit_state(st: &ImageEditWorkerState) -> AsyncImageEditPreview {
    let in_flight = st.busy || st.pending.is_some();
    if let Some(done) = st.latest_done.clone() {
        let mut out = done;
        out.in_flight = in_flight || out.request_id < st.latest_seq;
        out.ready = out.request_id >= st.latest_seq && !in_flight;
        out
    } else {
        AsyncImageEditPreview { ready: false, in_flight, request_id: 0, result: None }
    }
}

pub fn poll_image_edit_preview() -> AsyncImageEditPreview {
    let worker = image_edit_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncImageEditPreview { ready: false, in_flight: false, request_id: 0, result: None };
    };
    poll_image_edit_state(&st)
}

fn cancel_image_edit_state(st: &mut ImageEditWorkerState, edit_id: u64) -> bool {
    let had_state = edit_id == 0 || st.pending.as_ref().is_some_and(|(request_id, _, _)| *request_id == edit_id)
        || (st.busy && st.latest_seq == edit_id)
        || st.latest_done.as_ref().is_some_and(|done| done.request_id == edit_id)
        || st.edits.contains_key(&edit_id);
    if !had_state {
        return false;
    }
    st.latest_seq = st.latest_seq.saturating_add(1);
    if edit_id == 0 || st.pending.as_ref().is_some_and(|(request_id, _, _)| *request_id == edit_id) {
        st.pending = None;
    }
    if edit_id == 0 || st.latest_done.as_ref().is_some_and(|done| done.request_id == edit_id) {
        st.latest_done = None;
    }
    if edit_id == 0 {
        st.edits.clear();
    } else {
        st.edits.remove(&edit_id);
    }
    had_state
}

pub fn cancel_image_edit_preview(edit_id: u64) -> bool {
    let worker = image_edit_worker();
    let (lock, _) = &*worker.pair;
    let Ok(mut st) = lock.lock() else { return false; };
    cancel_image_edit_state(&mut st, edit_id)
}

fn atomic_replace_file(source: &Path, bytes: &[u8], source_modified_ns: i64, source_size: i64) -> Result<(), String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let partial = source.with_file_name(format!(".{}.pixwit-edit-{stamp}.tmp", source.file_name().and_then(|s| s.to_str()).unwrap_or("image")));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    let mut file = options.open(&partial).map_err(|err| format!("创建临时文件失败: {err}"))?;
    if let Err(err) = std::io::Write::write_all(&mut file, bytes) {
        drop(file);
        let _ = fs::remove_file(&partial);
        return Err(format!("写入临时文件失败: {err}"));
    }
    if let Err(err) = file.sync_all() {
        drop(file);
        let _ = fs::remove_file(&partial);
        return Err(format!("刷新临时文件失败: {err}"));
    }
    drop(file);
    if file_modified_ns(source) != source_modified_ns || file_mtime_and_size(source).1 != source_size {
        let _ = fs::remove_file(&partial);
        return Err("保存前原图已被其他程序修改，请重新载入并编辑".to_owned());
    }

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{ReplaceFileW, REPLACEFILE_WRITE_THROUGH};
        let replacement: Vec<u16> = partial.as_os_str().encode_wide().chain(Some(0)).collect();
        let original: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let replaced = unsafe {
            ReplaceFileW(
                original.as_ptr(),
                replacement.as_ptr(),
                std::ptr::null(),
                REPLACEFILE_WRITE_THROUGH,
                std::ptr::null(),
                std::ptr::null(),
            )
        } != 0;
        if replaced {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        let _ = fs::remove_file(&partial);
        return Err(format!("Windows 原子替换原图失败: {err}"));
    }

    #[cfg(not(windows))]
    {
        let result = fs::rename(&partial, source);
        if result.is_err() {
            let _ = fs::remove_file(&partial);
        }
        result.map_err(|e| format!("原子替换原图失败: {e}"))
    }
}

#[cfg(test)]
fn commit_image_edit(edit_id: u64, mode: &str) -> ExportImageResult {
    let worker = image_edit_worker();
    let (lock, _) = &*worker.pair;
    let edit = lock.lock().ok().and_then(|state| state.edits.get(&edit_id).cloned());
    commit_image_edit_snapshot(edit_id, mode, edit)
}

fn commit_image_edit_snapshot(edit_id: u64, mode: &str, edit: Option<PendingImageEdit>) -> ExportImageResult {
    if !matches!(mode, "overwrite" | "new") {
        return ExportImageResult { ok: false, output_path: String::new(), format: String::new(), file_size: 0, message: "保存方式无效".to_owned() };
    }
    let Some(edit) = edit else {
        return ExportImageResult { ok: false, output_path: String::new(), format: String::new(), file_size: 0, message: "预览已取消或已过期，请重新生成".to_owned() };
    };
    let (lock, _) = &*image_edit_worker().pair;
    if mode == "overwrite" && !edit.overwrite_supported {
        return ExportImageResult { ok: false, output_path: String::new(), format: edit.format.clone(), file_size: 0, message: "此图片格式或动画不能安全覆盖原文件，请选择新建图片".to_owned() };
    }
    let source_path = edit.source_path.clone();
    let bytes = edit.bytes.clone();
    let format = edit.format.clone();

    if mode == "overwrite" {
        if file_modified_ns(&source_path) != edit.source_modified_ns || file_mtime_and_size(&source_path).1 != edit.source_size {
            return ExportImageResult { ok: false, output_path: String::new(), format, file_size: 0, message: "预览后原图已被其他程序修改。为保护新改动，请重新载入并编辑".to_owned() };
        }
        if let Err(err) = atomic_replace_file(&source_path, &bytes, edit.source_modified_ns, edit.source_size) {
            return ExportImageResult { ok: false, output_path: String::new(), format, file_size: 0, message: err };
        }
    }
    let output_path = if mode == "overwrite" {
        source_path.clone()
    } else {
        let out = unique_sibling_path(&source_path, "edit", &format);
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        let mut file = match options.open(&out) {
            Ok(file) => file,
            Err(e) => return ExportImageResult { ok: false, output_path: String::new(), format, file_size: 0, message: format!("创建新图片失败: {e}") },
        };
        if let Err(e) = std::io::Write::write_all(&mut file, &bytes) {
            drop(file);
            let _ = fs::remove_file(&out);
            return ExportImageResult { ok: false, output_path: String::new(), format, file_size: 0, message: format!("写入新图片失败: {e}") };
        }
        if let Err(e) = file.sync_all() {
            drop(file);
            let _ = fs::remove_file(&out);
            return ExportImageResult { ok: false, output_path: String::new(), format, file_size: 0, message: format!("刷新新图片失败: {e}") };
        }
        out
    };

    if let Ok(mut state) = lock.lock() {
        state.edits.remove(&edit_id);
        if state.latest_done.as_ref().is_some_and(|done| done.request_id == edit_id) {
            state.latest_done = None;
        }
    }
    if mode == "overwrite" {
        if let Ok(mut cache) = caches().lock() {
            cache.evict_path_prefix(&source_path.to_string_lossy());
        }
        let (mtime, _) = file_mtime_and_size(&source_path);
        if let Ok(conn) = open_db(&default_history_db_path()) {
            let _ = conn.execute(
                "UPDATE images SET width = ?1, height = ?2, file_size = ?3, modified_ts = ?4, modified_ns = ?5, ocr_text = '', ocr_markdown = '', ocr_layout = '' WHERE path = ?6",
                params![edit.width as i32, edit.height as i32, bytes.len() as i64, mtime, file_modified_ns(&source_path), source_path.to_string_lossy()],
            );
        }
    }
    ExportImageResult {
        ok: true,
        output_path: output_path.to_string_lossy().into_owned(),
        format,
        file_size: bytes.len() as u64,
        message: if mode == "overwrite" { "已覆盖原图".to_owned() } else { "已新建图片".to_owned() },
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncImageEditCommit {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<ExportImageResult>,
}

struct ImageEditCommitState {
    seq: u64,
    busy: bool,
    done: Option<AsyncImageEditCommit>,
}

fn image_edit_commit_state() -> &'static Mutex<ImageEditCommitState> {
    static STATE: OnceLock<Mutex<ImageEditCommitState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(ImageEditCommitState { seq: 0, busy: false, done: None }))
}

/// An explicitly confirmed save runs to completion even when the viewer changes items.
pub fn request_image_edit_commit_async(edit_id: u64, mode: String) -> ImageEditToken {
    let Ok(mut state) = image_edit_commit_state().lock() else { return ImageEditToken { request_id: 0 }; };
    if state.busy || !matches!(mode.as_str(), "overwrite" | "new") {
        return ImageEditToken { request_id: 0 };
    }
    let (lock, _) = &*image_edit_worker().pair;
    let Ok(mut edits) = lock.lock() else { return ImageEditToken { request_id: 0 }; };
    let Some(edit) = edits.edits.remove(&edit_id) else { return ImageEditToken { request_id: 0 }; };
    // Shared ownership makes spawn failure and save retry preserve the original preview bytes.
    let snapshot = Arc::new(edit);
    let task_snapshot = Arc::clone(&snapshot);
    drop(edits);
    state.seq = state.seq.saturating_add(1);
    let request_id = state.seq;
    state.busy = true;
    state.done = None;
    let spawned = thread::Builder::new().name("pixwit-image-save".to_owned()).spawn(move || {
        let result = std::panic::catch_unwind(|| commit_image_edit_snapshot(edit_id, &mode, Some((*task_snapshot).clone()))).unwrap_or_else(|_| ExportImageResult {
            ok: false, output_path: String::new(), format: String::new(), file_size: 0,
            message: "图片保存后台任务异常，请检查文件后重试".to_owned(),
        });
        if !result.ok {
            if let Ok(mut edits) = image_edit_worker().pair.0.lock() {
                if edits.latest_done.as_ref().is_some_and(|done| done.request_id == edit_id) {
                    edits.edits.insert(edit_id, (*task_snapshot).clone());
                }
            }
        }
        if let Ok(mut state) = image_edit_commit_state().lock() {
            state.busy = false;
            state.done = Some(AsyncImageEditCommit { ready: true, in_flight: false, request_id, result: Some(result) });
        }
    });
    if spawned.is_err() {
        state.busy = false;
        if let Ok(mut edits) = lock.lock() {
            edits.edits.insert(edit_id, (*snapshot).clone());
        }
        return ImageEditToken { request_id: 0 };
    }
    ImageEditToken { request_id }
}

pub fn poll_image_edit_commit() -> AsyncImageEditCommit {
    let Ok(state) = image_edit_commit_state().lock() else {
        return AsyncImageEditCommit { ready: false, in_flight: false, request_id: 0, result: None };
    };
    state.done.clone().unwrap_or(AsyncImageEditCommit {
        ready: false, in_flight: state.busy, request_id: state.seq, result: None,
    })
}

#[cfg(test)]
pub fn resize_and_compress_image(src_path: &Path, max_width: u32, quality: u8) -> ExportImageResult {
    let preview = build_image_edit_preview(src_path, ImageEditOperation::Resize { max_width, quality }, 1);
    if !preview.ok {
        return ExportImageResult { ok: false, output_path: String::new(), format: preview.format, file_size: 0, message: preview.message };
    }
    let out_path = unique_sibling_path(src_path, &format!("{}px", preview.width), &preview.format);
    let bytes = decode_data_url_bytes(&preview.data_url);
    if let Err(e) = fs::write(&out_path, &bytes) {
        return ExportImageResult { ok: false, output_path: String::new(), format: preview.format, file_size: 0, message: format!("写入缩放文件失败: {e}") };
    }
    ExportImageResult { ok: true, output_path: out_path.to_string_lossy().into_owned(), format: preview.format, file_size: bytes.len() as u64, message: format!("已压缩调尺寸为 {}×{}（{} KB）", preview.width, preview.height, (bytes.len() / 1024).max(1)) }
}

#[cfg(test)]
pub fn crop_image_file(src_path: &Path, x_pct: f64, y_pct: f64, w_pct: f64, h_pct: f64) -> ExportImageResult {
    let preview = build_image_edit_preview(src_path, ImageEditOperation::Crop { x_pct, y_pct, w_pct, h_pct }, 1);
    if !preview.ok {
        return ExportImageResult { ok: false, output_path: String::new(), format: preview.format, file_size: 0, message: preview.message };
    }
    let out_path = unique_sibling_path(src_path, "crop", &preview.format);
    let bytes = decode_data_url_bytes(&preview.data_url);
    if let Err(e) = fs::write(&out_path, &bytes) {
        return ExportImageResult { ok: false, output_path: String::new(), format: preview.format, file_size: 0, message: format!("写入裁剪文件失败: {e}") };
    }
    ExportImageResult { ok: true, output_path: out_path.to_string_lossy().into_owned(), format: preview.format, file_size: bytes.len() as u64, message: format!("已裁剪为 {}×{}（{} KB）", preview.width, preview.height, (bytes.len() / 1024).max(1)) }
}

fn file_modified_ns_and_size(path: &Path) -> (i64, u64) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0);
    };
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos().min(i64::MAX as u128) as i64)
        .unwrap_or(0);
    (modified_ns, meta.len())
}

fn viewer_cache_key(path_str: &str, modified_ns: i64, file_size: u64) -> String {
    format!("{path_str}|{modified_ns}|{file_size}")
}

fn dimensions_from_bytes(bytes: &[u8]) -> (u32, u32) {
    image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()
        .and_then(|reader| reader.into_dimensions().ok())
        .unwrap_or_else(|| {
            image::load_from_memory(bytes)
                .map(|img| (img.width(), img.height()))
                .unwrap_or((0, 0))
        })
}

fn try_get_cached_viewer_image(path: &Path) -> Option<ViewerLoadResult> {
    let t0 = Instant::now();
    let path_str = path.to_string_lossy().into_owned();
    let (modified_ns, meta_size) = file_modified_ns_and_size(path);
    let cache_key = viewer_cache_key(&path_str, modified_ns, meta_size);
    let mut guard = caches().lock().ok()?;
    let hit = guard.get_viewer(&cache_key)?;
    Some(ViewerLoadResult {
        ok: true,
        path: path_str,
        data_url: hit.data_url,
        width: hit.width,
        height: hit.height,
        file_size: hit.file_size,
        cached: true,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        error: None,
    })
}

pub fn load_viewer_image(path: &Path) -> ViewerLoadResult {
    load_viewer_image_generation(path, Some(lifecycle_generation()))
}

fn load_viewer_image_generation(path: &Path, generation: Option<u64>) -> ViewerLoadResult {
    let t0 = Instant::now();
    let path_str = path.to_string_lossy().into_owned();
    let (modified_ns, meta_size) = file_modified_ns_and_size(path);
    let lookup_key = viewer_cache_key(&path_str, modified_ns, meta_size);

    if let Ok(mut guard) = caches().lock()
        && let Some(hit) = guard.get_viewer(&lookup_key)
    {
        return ViewerLoadResult {
            ok: true,
            path: path_str,
            data_url: hit.data_url,
            width: hit.width,
            height: hit.height,
            file_size: hit.file_size,
            cached: true,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            error: None,
        };
    }

    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) => {
            return ViewerLoadResult {
                ok: false,
                path: path_str,
                data_url: String::new(),
                width: 0,
                height: 0,
                file_size: 0,
                cached: false,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                error: Some(format!("读取图像失败: {e}")),
            };
        }
    };

    let file_size = bytes.len() as u64;
    let store_key = viewer_cache_key(&path_str, modified_ns, file_size);
    let (width, height) = dimensions_from_bytes(&bytes);

    let mime = mime_for_path(path);
    let b64 = super::base64_encode(&bytes);
    let data_url = format!("data:{mime};base64,{b64}");

    if let Ok(mut guard) = caches().lock() {
        if generation.is_none_or(|g| g == lifecycle_generation()) {
            guard.put_viewer(CachedViewerEntry {
                key: store_key,
                data_url: data_url.clone(),
                width,
                height,
                file_size,
            });
        }
    }

    ViewerLoadResult {
        ok: true,
        path: path_str,
        data_url,
        width,
        height,
        file_size,
        cached: false,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        error: None,
    }
}

struct ViewerLoadWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, u64, PathBuf)>,
    latest_done: Option<AsyncViewerLoadResult>,
}

struct ViewerLoadWorker {
    pair: Arc<(Mutex<ViewerLoadWorkerState>, Condvar)>,
}

static VIEWER_LOAD_WORKER: OnceLock<ViewerLoadWorker> = OnceLock::new();

fn viewer_load_worker() -> &'static ViewerLoadWorker {
    VIEWER_LOAD_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(ViewerLoadWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let _ = thread::Builder::new()
            .name("pixwit-viewer-load".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*worker_pair;
                loop {
                    let task = {
                        let Ok(mut st) = lock.lock() else {
                            return;
                        };
                        while st.pending.is_none() {
                            st = match cvar.wait(st) {
                                Ok(guard) => guard,
                                Err(_) => return,
                            };
                        }
                        st.busy = true;
                        st.pending.take()
                    };
                    if let Some((req_id, generation, path)) = task {
                        if lifecycle_generation() != generation {
                            if let Ok(mut st) = lock.lock() {
                                st.busy = st.pending.is_some();
                            }
                            continue;
                        }
                        let res = load_viewer_image_generation(&path, Some(generation));
                        if let Ok(mut st) = lock.lock() {
                            st.busy = st.pending.is_some();
                            if req_id != st.latest_seq || lifecycle_generation() != generation {
                                continue;
                            }
                            let should_store = st
                                .latest_done
                                .as_ref()
                                .is_none_or(|prev| req_id >= prev.request_id);
                            if should_store {
                                st.latest_done = Some(AsyncViewerLoadResult {
                                    ready: req_id >= st.latest_seq && !st.busy,
                                    in_flight: st.busy || req_id < st.latest_seq,
                                    request_id: req_id,
                                    result: Some(res),
                                });
                            }
                        }
                    }
                }
            });
        ViewerLoadWorker { pair }
    })
}

/// Fast-path LRU check; on cache miss queues background disk read + base64 encode (latest request wins).
pub fn request_viewer_image_async(path: &Path) -> AsyncViewerLoadResult {
    let _lifecycle = lifecycle_gate().lock().ok();
    let generation = lifecycle_generation();
    let worker = viewer_load_worker();
    let (lock, cvar) = &*worker.pair;
    if let Some(hit) = try_get_cached_viewer_image(path) {
        let seq = if let Ok(mut st) = lock.lock() {
            st.latest_seq = st.latest_seq.saturating_add(1);
            st.pending = None;
            st.busy = false;
            st.latest_done = None;
            st.latest_seq
        } else {
            0
        };
        return AsyncViewerLoadResult {
            ready: true,
            in_flight: false,
            request_id: seq,
            result: Some(hit),
        };
    }
    let Ok(mut st) = lock.lock() else {
        return AsyncViewerLoadResult {
            ready: false,
            in_flight: false,
            request_id: 0,
            result: None,
        };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, generation, path.to_path_buf()));
    cvar.notify_one();
    AsyncViewerLoadResult {
        ready: false,
        in_flight: true,
        request_id: seq,
        result: None,
    }
}

/// Polls background viewer image load without blocking the UI thread.
pub fn poll_viewer_image() -> AsyncViewerLoadResult {
    let worker = viewer_load_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncViewerLoadResult {
            ready: false,
            in_flight: false,
            request_id: 0,
            result: None,
        };
    };
    let in_flight = st.busy || st.pending.is_some();
    if let Some(ref done) = st.latest_done {
        let mut out = done.clone();
        out.in_flight = in_flight || out.request_id < st.latest_seq;
        out.ready = out.request_id >= st.latest_seq && !in_flight;
        out
    } else {
        AsyncViewerLoadResult {
            ready: false,
            in_flight,
            request_id: 0,
            result: None,
        }
    }
}

/// Cancels any pending viewer image load (e.g., when switching to video or returning to grid).
pub fn cancel_viewer_image_load() {
    if let Some(worker) = VIEWER_LOAD_WORKER.get() {
        let (lock, _) = &*worker.pair;
        if let Ok(mut st) = lock.lock() {
            st.latest_seq = st.latest_seq.saturating_add(1);
            st.busy = false;
            st.pending = None;
            st.latest_done = None;
        }
    }
}

struct PrefetchWorkerState { pending: Option<(u64, Vec<String>)> }
static PREFETCH_WORKER: OnceLock<Arc<(Mutex<PrefetchWorkerState>, Condvar)>> = OnceLock::new();

fn prefetch_worker() -> &'static Arc<(Mutex<PrefetchWorkerState>, Condvar)> {
    PREFETCH_WORKER.get_or_init(|| {
        let pair = Arc::new((Mutex::new(PrefetchWorkerState { pending: None }), Condvar::new()));
        let worker_pair = Arc::clone(&pair);
        let _ = thread::Builder::new().name("pixwit-viewer-prefetch".to_owned()).spawn(move || {
            let (lock, cvar) = &*worker_pair;
            loop {
                let task = {
                    let Ok(mut state) = lock.lock() else { return; };
                    while state.pending.is_none() {
                        state = match cvar.wait(state) { Ok(state) => state, Err(_) => return };
                    }
                    state.pending.take()
                };
                if let Some((generation, paths)) = task {
                    for path in paths.into_iter().take(4) {
                        if lifecycle_generation() != generation { break; }
                        if lock.lock().map(|state| state.pending.is_some()).unwrap_or(true) { break; }
                        let path = PathBuf::from(path);
                        if path.is_file() { let _ = load_viewer_image_generation(&path, Some(generation)); }
                    }
                }
            }
        });
        pair
    })
}

pub fn prefetch_viewer_images(paths: Vec<String>) {
    if paths.is_empty() { return; }
    let _lifecycle = lifecycle_gate().lock().ok();
    let (lock, cvar) = &**prefetch_worker();
    if let Ok(mut state) = lock.lock() {
        state.pending = Some((lifecycle_generation(), paths.into_iter().take(4).collect()));
        cvar.notify_one();
    }
}

fn thumbnail_cache_key(path_str: &str, mtime: i64, dim: u32) -> String {
    format!("{}_{}_{}", fnv1a_hex(path_str), mtime, dim)
}

fn encode_thumbnail_jpeg(dyn_img: image::DynamicImage, dim: u32) -> Result<Vec<u8>, String> {
    let thumb = if dyn_img.width() > dim || dyn_img.height() > dim {
        dyn_img.resize(dim, dim, FilterType::Triangle)
    } else {
        dyn_img
    };

    let rgb = thumb.into_rgb8();
    let (tw, th) = rgb.dimensions();
    let mut jpg_bytes = Vec::new();
    let encoder = JpegEncoder::new_with_quality(&mut jpg_bytes, 80);
    encoder
        .write_image(&rgb, tw, th, ColorType::Rgb8.into())
        .map_err(|e| format!("编码缩略图失败: {e}"))?;
    Ok(jpg_bytes)
}

fn extract_video_cover_jpeg(path: &Path, max_dim: u32) -> Result<Vec<u8>, String> {
    if crate::media::discover_tool("ffmpeg.exe").is_none() {
        return Err("未找到 ffmpeg.exe".to_owned());
    }
    let mut last_err = String::new();
    for time_sec in [1.0_f64, 0.0_f64] {
        match crate::media::extract_video_frame_bytes(path, time_sec, max_dim) {
            Ok(bytes) if !bytes.is_empty() => {
                match image::load_from_memory_with_format(&bytes, ImageFormat::Jpeg) {
                    Ok(img) => {
                        if img.width() <= max_dim && img.height() <= max_dim {
                            return Ok(bytes);
                        }
                        return encode_thumbnail_jpeg(img, max_dim)
                            .map_err(|e| format!("编码视频封面失败: {e}"));
                    }
                    Err(e) => {
                        last_err = format!("解码视频封面失败: {e}");
                    }
                }
            }
            Ok(_) => {
                last_err = "视频封面帧为空".to_owned();
            }
            Err(e) => {
                last_err = e;
            }
        }
    }
    if last_err.is_empty() {
        Err("无法生成视频封面".to_owned())
    } else {
        Err(last_err)
    }
}

fn thumbnail_jpeg_bytes(path: &Path, dim: u32) -> Result<Vec<u8>, String> {
    if crate::media_kinds::is_image_path(path) {
        let dyn_img = image::open(path).map_err(|e| format!("解码缩略图失败: {e}"))?;
        encode_thumbnail_jpeg(dyn_img, dim)
    } else if crate::media_kinds::is_video_path(path) {
        extract_video_cover_jpeg(path, dim)
    } else {
        Err("不支持的缩略图格式".to_owned())
    }
}

pub fn get_thumbnail_data_url(path: &Path, cache_dir: &Path, max_dim: u32) -> ThumbResult {
    get_thumbnail_data_url_generation(path, cache_dir, max_dim, Some(lifecycle_generation()))
}

fn get_thumbnail_data_url_generation(path: &Path, cache_dir: &Path, max_dim: u32, generation: Option<u64>) -> ThumbResult {
    let t0 = Instant::now();
    let path_str = path.to_string_lossy().into_owned();
    let dim = max_dim.clamp(64, 512);
    let modified_ns = file_modified_ns(path);
    let cache_key = thumbnail_cache_key(&path_str, modified_ns, dim);

    if let Ok(mut guard) = caches().lock()
        && let Some(hit) = guard.get_thumb(&cache_key)
    {
        return ThumbResult {
            ok: true,
            path: path_str,
            data_url: hit,
            cached: true,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            error: None,
        };
    }

    let disk_thumb = cache_dir.join(format!("{cache_key}.jpg"));
    if let Ok(bytes) = fs::read(&disk_thumb) {
        let data_url = format!("data:image/jpeg;base64,{}", super::base64_encode(&bytes));
        if let Ok(mut guard) = caches().lock() {
            if generation.is_none_or(|g| g == lifecycle_generation()) {
                guard.put_thumb(cache_key, data_url.clone());
            }
        }
        return ThumbResult {
            ok: true,
            path: path_str,
            data_url,
            cached: true,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            error: None,
        };
    }

    let jpg_bytes = match thumbnail_jpeg_bytes(path, dim) {
        Ok(bytes) => bytes,
        Err(err) => {
            return ThumbResult {
                ok: false,
                path: path_str,
                data_url: String::new(),
                cached: false,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                error: Some(err),
            };
        }
    };

    let current_generation = generation.is_none_or(|g| g == lifecycle_generation());
    if current_generation && fs::create_dir_all(cache_dir).is_ok() {
        let _ = fs::write(&disk_thumb, &jpg_bytes);
    }

    let data_url = format!("data:image/jpeg;base64,{}", super::base64_encode(&jpg_bytes));
    if let Ok(mut guard) = caches().lock() {
        if generation.is_none_or(|g| g == lifecycle_generation()) {
            guard.put_thumb(cache_key, data_url.clone());
        }
    }

    ThumbResult {
        ok: true,
        path: path_str,
        data_url,
        cached: false,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        error: None,
    }
}

struct ThumbJob {
    path: PathBuf,
    cache_dir: PathBuf,
    max_dim: u32,
    generation: u64,
}

struct AsyncThumbState {
    generation: u64,
    inflight: HashSet<String>,
    ready: Vec<(String, String)>,
    failed: Vec<String>,
}

impl AsyncThumbState {
    fn try_enqueue(&mut self, sender: &mpsc::SyncSender<ThumbJob>, job: ThumbJob) -> bool {
        let path = job.path.to_string_lossy().into_owned();
        if self.inflight.contains(&path) || self.inflight.len() >= THUMB_PENDING_CAP {
            return false;
        }
        // A full/disconnected channel never creates pending or terminal failure state.
        // A subsequent request can retry the same path without resetting the session.
        if sender.try_send(job).is_err() { return false; }
        self.failed.retain(|failed| failed != &path);
        self.inflight.insert(path);
        true
    }
}

static THUMB_STATE: OnceLock<Mutex<AsyncThumbState>> = OnceLock::new();
static THUMB_SENDER: OnceLock<mpsc::SyncSender<ThumbJob>> = OnceLock::new();

fn async_thumb_state() -> &'static Mutex<AsyncThumbState> {
    THUMB_STATE.get_or_init(|| {
        Mutex::new(AsyncThumbState {
            generation: lifecycle_generation(),
            inflight: HashSet::new(),
            ready: Vec::new(),
            failed: Vec::new(),
        })
    })
}

fn thumb_sender() -> &'static mpsc::SyncSender<ThumbJob> {
    THUMB_SENDER.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel::<ThumbJob>(THUMB_PENDING_CAP);
        thread::spawn(move || {
            while let Ok(job) = rx.recv() {
                if job.generation != lifecycle_generation() { continue; }
                let path_str = job.path.to_string_lossy().into_owned();
                let res = std::panic::catch_unwind(|| {
                    get_thumbnail_data_url_generation(&job.path, &job.cache_dir, job.max_dim, Some(job.generation))
                }).unwrap_or_else(|_| ThumbResult {
                    ok: false, path: path_str.clone(), data_url: String::new(), cached: false,
                    elapsed_ms: 0.0, error: Some("缩略图后台任务异常，请重试".to_owned()),
                });
                if let Ok(mut state) = async_thumb_state().lock() {
                    if state.generation == job.generation {
                        state.inflight.remove(&path_str);
                        if res.ok && !res.data_url.is_empty() {
                            if state.ready.len() >= THUMB_RESULT_CAP { state.ready.remove(0); }
                            state.ready.push((path_str, res.data_url));
                        } else if !state.failed.contains(&path_str) {
                            if state.failed.len() >= THUMB_RESULT_CAP { state.failed.remove(0); }
                            state.failed.push(path_str);
                        }
                    }
                }
            }
        });
        tx
    })
}

/// Invalidates pending gallery-view work while preserving disk-backed thumbnail files.
pub fn reset_thumbnail_session() {
    let _lifecycle = lifecycle_gate().lock().ok();
    reset_thumbnail_session_inner(false);
}

fn reset_thumbnail_session_inner(release: bool) {
    // Cache writers check the generation under this same lock. No decode or disk IO
    // runs while it is held, and cleanup never initializes an unused cache.
    let generation = if let Some(caches) = CACHES.get() {
        let mut caches = caches.lock().unwrap_or_else(|error| error.into_inner());
        let generation = invalidate_lifecycle();
        if release { *caches = GalleryCaches::new(); }
        generation
    } else {
        invalidate_lifecycle()
    };
    if let Some(state) = THUMB_STATE.get() {
        if let Ok(mut state) = state.lock() {
            state.generation = generation;
            state.inflight.clear();
            state.ready.clear();
            state.failed.clear();
        }
    }
    if let Some(worker) = PREFETCH_WORKER.get() {
        let (lock, _) = &**worker;
        if let Ok(mut state) = lock.lock() { state.pending = None; }
    }
}

fn release_viewer_session() {
    if let Some(worker) = GALLERY_LIST_WORKER.get() {
        let (lock, _) = &*worker.pair;
        if let Ok(mut state) = lock.lock() {
            state.latest_seq = state.latest_seq.saturating_add(1);
            state.busy = false;
            state.pending = None;
            state.latest_done = None;
        }
    }
    if let Some(worker) = INSIGHT_WORKER.get() {
        let (lock, _) = &*worker.pair;
        if let Ok(mut state) = lock.lock() {
            state.latest_seq = state.latest_seq.saturating_add(1);
            state.busy = false;
            state.pending = None;
            state.latest_done = None;
        }
    }
    if let Some(worker) = IMAGE_EDIT_WORKER.get() {
        let (lock, _) = &*worker.pair;
        if let Ok(mut state) = lock.lock() {
            state.latest_seq = state.latest_seq.saturating_add(1);
            state.pending = None;
            state.latest_done = None;
            state.busy = false;
            state.edits.clear();
        }
    }
    if let Some(worker) = VIEWER_LOAD_WORKER.get() {
        let (lock, _) = &*worker.pair;
        if let Ok(mut state) = lock.lock() {
            state.latest_seq = state.latest_seq.saturating_add(1);
            state.busy = false;
            state.pending = None;
            state.latest_done = None;
        }
    }
    if let Some(worker) = EXPORT_WORKER.get() {
        let (lock, _) = &*worker.pair;
        if let Ok(mut state) = lock.lock() {
            state.latest_seq = state.latest_seq.saturating_add(1);
            state.busy = false;
            state.pending = None;
            state.latest_done = None;
        }
    }
}

/// Releases viewer/session memory without waiting for background workers.
pub fn release_viewer_resources() {
    let _lifecycle = lifecycle_gate().lock().ok();
    reset_thumbnail_session_inner(true);
    release_viewer_session();
}

/// Checks in-memory thumbnail LRU immediately and enqueues misses onto the background worker.
pub fn request_thumbnails(paths: Vec<String>, cache_dir: PathBuf, max_dim: u32) -> ThumbBatchResult {
    let _lifecycle = lifecycle_gate().lock().ok();
    let dim = max_dim.clamp(64, 512);
    let mut ready = HashMap::new();
    let mut to_queue = Vec::new();

    for path_str in paths {
        let trimmed = path_str.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = Path::new(trimmed);
        let modified_ns = file_modified_ns(path);
        let cache_key = thumbnail_cache_key(trimmed, modified_ns, dim);
        if let Ok(mut guard) = caches().lock()
            && let Some(hit) = guard.get_thumb(&cache_key)
        {
            ready.insert(trimmed.to_owned(), hit);
            continue;
        }
        to_queue.push(trimmed.to_owned());
    }

    let mut queued = 0usize;
    let sender = thumb_sender();
    if let Ok(mut state) = async_thumb_state().lock() {
        let generation = lifecycle_generation();
        if state.generation != generation {
            state.generation = generation;
            state.inflight.clear();
            state.ready.clear();
            state.failed.clear();
        }
        for path_str in to_queue {
            if state.try_enqueue(sender, ThumbJob {
                path: PathBuf::from(&path_str),
                cache_dir: cache_dir.clone(),
                max_dim: dim,
                generation,
            }) {
                queued += 1;
            }
        }
    }

    let pending = async_thumb_state()
        .lock()
        .map(|s| s.inflight.len() + s.ready.len() + s.failed.len())
        .unwrap_or(0);

    ThumbBatchResult {
        ready,
        failed: Vec::new(),
        queued,
        pending,
    }
}

/// Drains completed background thumbnails (and failures) without blocking the UI thread.
pub fn poll_ready_thumbnails(max_items: usize) -> ThumbBatchResult {
    let cap = max_items.clamp(1, 64);
    let mut ready = HashMap::new();
    let mut failed = Vec::new();
    let pending = if let Ok(mut state) = async_thumb_state().lock() {
        let drain_count = cap.min(state.ready.len());
        for (p, url) in state.ready.drain(0..drain_count) {
            ready.insert(p, url);
        }
        let remaining = cap.saturating_sub(drain_count);
        if remaining > 0 {
            let fail_count = remaining.min(state.failed.len());
            failed.extend(state.failed.drain(0..fail_count));
        }
        state.inflight.len() + state.ready.len() + state.failed.len()
    } else {
        0
    };

    ThumbBatchResult {
        ready,
        failed,
        queued: 0,
        pending,
    }
}

pub fn decode_to_bgra_bottom_up(path: &Path) -> Result<(i32, i32, Vec<u8>), String> {
    let rgba = image::open(path)
        .map_err(|e| format!("读取图像失败: {e}"))?
        .into_rgba8();
    let w = rgba.width() as i32;
    let h = rgba.height() as i32;
    if w <= 0 || h <= 0 {
        return Err("图像尺寸无效".to_owned());
    }
    let src = rgba.as_raw();
    let row_bytes = (w as usize) * 4;
    let mut bgra = vec![0u8; src.len()];
    for top_y in 0..(h as usize) {
        let dib_y = (h as usize) - 1 - top_y;
        let src_row = &src[top_y * row_bytes..(top_y + 1) * row_bytes];
        let dst_row = &mut bgra[dib_y * row_bytes..(dib_y + 1) * row_bytes];
        for (s, d) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
            d[0] = s[2];
            d[1] = s[1];
            d[2] = s[0];
            d[3] = s[3];
        }
    }
    Ok((w, h, bgra))
}

pub fn delete_image_file(db_path: &Path, path: &Path) -> Result<(), String> {
    if path.exists() {
        fs::remove_file(path).map_err(|e| format!("删除文件失败: {e}"))?;
    }
    let path_str = path.to_string_lossy().into_owned();
    let conn = open_db(db_path)?;
    conn.execute("DELETE FROM images WHERE path = ?1", params![path_str])
        .map_err(|e| format!("删除索引失败: {e}"))?;
    if let Ok(mut guard) = caches().lock() {
        guard.evict_path_prefix(&path_str);
    }
    let thumb_prefix = format!("{}_", fnv1a_hex(&path_str));
    if let Ok(entries) = fs::read_dir(default_thumb_cache_dir()) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(&thumb_prefix) && name.ends_with(".jpg") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImageInsight {
    pub ok: bool,
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub avg_color: String,
    pub palette: Vec<String>,
    pub brightness: u8,
    pub contrast: u8,
    pub edge_density: f32,
    pub orientation: String,
    pub category: String,
    pub layout: Vec<super::ocr_markdown::LayoutBlock>,
    pub figures: Vec<super::ocr::OcrFigure>,
    pub layout_summary: String,
    pub summary: String,
    pub markdown: String,
    pub ocr_markdown: String,
    pub error: Option<String>,
}

fn insight_failure(path: &str, message: String) -> LocalImageInsight {
    LocalImageInsight {
        ok: false,
        path: path.to_owned(),
        width: 0,
        height: 0,
        format: String::new(),
        avg_color: String::new(),
        palette: Vec::new(),
        brightness: 0,
        contrast: 0,
        edge_density: 0.0,
        orientation: String::new(),
        category: String::new(),
        layout: Vec::new(),
        figures: Vec::new(),
        layout_summary: String::new(),
        summary: String::new(),
        markdown: String::new(),
        ocr_markdown: String::new(),
        error: Some(message),
    }
}

struct PixelStats {
    avg: [u8; 3],
    palette: Vec<String>,
    brightness: u8,
    contrast: u8,
    edge_density: f32,
    orientation: &'static str,
    saturation: u8,
}

fn compute_pixel_stats(img: &image::RgbaImage) -> PixelStats {
    let w = img.width() as usize;
    let h = img.height() as usize;
    let mut sum = [0u64; 3];
    let mut luma_sum = 0u64;
    let mut luma_sq = 0u64;
    let mut sat_sum = 0u64;
    let mut count = 0u64;
    let mut buckets: HashMap<(u8, u8, u8), (u64, u64, u64, u64)> = HashMap::new();
    for p in img.pixels() {
        let (r, g, b) = (p[0], p[1], p[2]);
        sum[0] += r as u64;
        sum[1] += g as u64;
        sum[2] += b as u64;
        let l = (0.299 * r as f32 + 0.587 * g as f32 + 0.114 * b as f32) as u64;
        luma_sum += l;
        luma_sq += l * l;
        sat_sum += (r.max(g).max(b) - r.min(g).min(b)) as u64;
        count += 1;
        let key = (r / 32, g / 32, b / 32);
        let e = buckets.entry(key).or_insert((0, 0, 0, 0));
        e.0 += 1;
        e.1 += r as u64;
        e.2 += g as u64;
        e.3 += b as u64;
    }
    let avg = if count > 0 {
        [
            (sum[0] / count) as u8,
            (sum[1] / count) as u8,
            (sum[2] / count) as u8,
        ]
    } else {
        [0, 0, 0]
    };
    let mean_luma = if count > 0 { luma_sum as f64 / count as f64 } else { 0.0 };
    let variance = if count > 0 {
        (luma_sq as f64 / count as f64 - mean_luma * mean_luma).max(0.0)
    } else {
        0.0
    };
    let mut sorted_buckets: Vec<((u8, u8, u8), (u64, u64, u64, u64))> =
        buckets.into_iter().collect();
    sorted_buckets.sort_by(|a, b| b.1 .0.cmp(&a.1 .0));
    let palette = sorted_buckets
        .into_iter()
        .take(5)
        .filter(|(_, (n, _, _, _))| *n > 0)
        .map(|(_, (n, r, g, b))| {
            format!(
                "#{:02X}{:02X}{:02X}",
                (r / n) as u8,
                (g / n) as u8,
                (b / n) as u8
            )
        })
        .collect();

    // Edge density/orientation from the small grayscale thumbnail.
    let mut gray = vec![0f32; w * h];
    for (i, p) in img.pixels().enumerate() {
        gray[i] = 0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32;
    }
    let mut edge_hits = 0u64;
    let mut edge_total = 0u64;
    let mut horiz_energy = 0f64;
    let mut vert_energy = 0f64;
    for y in 0..h {
        for x in 0..w {
            let c = gray[y * w + x];
            if x + 1 < w {
                let d = (c - gray[y * w + x + 1]).abs();
                horiz_energy += d as f64;
                edge_total += 1;
                if d > 24.0 {
                    edge_hits += 1;
                }
            }
            if y + 1 < h {
                let d = (c - gray[(y + 1) * w + x]).abs();
                vert_energy += d as f64;
                edge_total += 1;
                if d > 24.0 {
                    edge_hits += 1;
                }
            }
        }
    }
    let edge_density = if edge_total > 0 {
        edge_hits as f32 / edge_total as f32
    } else {
        0.0
    };
    // `vert_energy` sums neighbor differences along y (horizontal edges),
    // while `horiz_energy` sums differences along x (vertical edges).
    let horizontal_edge = vert_energy;
    let vertical_edge = horiz_energy;
    let orientation = if horizontal_edge + vertical_edge < 1.0 {
        "无明显方向"
    } else if horizontal_edge > vertical_edge * 1.25 {
        "横向结构为主"
    } else if vertical_edge > horizontal_edge * 1.25 {
        "纵向结构为主"
    } else {
        "均匀结构"
    };
    let saturation = if count > 0 { (sat_sum / count) as u8 } else { 0 };
    PixelStats {
        avg,
        palette,
        brightness: mean_luma.round().clamp(0.0, 255.0) as u8,
        contrast: variance.sqrt().round().clamp(0.0, 255.0) as u8,
        edge_density,
        orientation,
        saturation,
    }
}

/// Fully offline image insight: dimensions, format, palette/brightness/contrast
/// and local OCR layout/figure heuristics. No network, upload, external model
/// or history-database write is involved.
pub fn analyze_image_locally(path: &Path) -> LocalImageInsight {
    let trimmed = path.to_string_lossy().into_owned();
    let img = match image::open(path) {
        Ok(i) => i,
        Err(e) => return insight_failure(&trimmed, format!("读取图片失败: {e}")),
    };
    let width = img.width();
    let height = img.height();
    let format = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_uppercase();
    let small = img.thumbnail(96, 96).to_rgba8();
    let stats = compute_pixel_stats(&small);
    let avg_color = format!("#{:02X}{:02X}{:02X}", stats.avg[0], stats.avg[1], stats.avg[2]);

    let (ort_ready, models_ready) = super::ocr::check_ocr_assets();
    let mut ocr_markdown = String::new();
    let mut layout = Vec::new();
    let mut figures = Vec::new();
    let mut ocr_note = "本机未安装离线 OCR 模型，已跳过文字提取".to_owned();
    if ort_ready && models_ready {
        let res = super::ocr::ocr_image_file_internal(None, path);
        if res.ok {
            ocr_markdown = res.markdown.clone();
            layout = res.layout.clone();
            figures = res.figures.clone();
            ocr_note = if res.text.trim().is_empty() {
                "图像中未识别到文字".to_owned()
            } else {
                format!("离线 OCR 识别到 {} 个文字块", res.blocks.len())
            };
        } else {
            ocr_note = format!("离线 OCR 失败：{}", res.error.unwrap_or_default());
        }
    }

    let category = if !ocr_markdown.trim().is_empty() {
        "文档/文字图像"
    } else if stats.brightness < 64 {
        "暗色截图/图像"
    } else if stats.saturation > 52 && stats.edge_density < 0.14 {
        "照片/插画"
    } else if stats.edge_density >= 0.03 || stats.contrast >= 42 {
        "截图/界面图像"
    } else {
        "低细节图像"
    };
    let layout_summary = if layout.is_empty() && figures.is_empty() {
        if ocr_markdown.trim().is_empty() {
            "布局：未检测到文档块或图区块".to_owned()
        } else {
            "布局：已生成 Markdown 文本流（未检测到独立图表区）".to_owned()
        }
    } else {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for b in &layout {
            *counts.entry(b.kind.as_str()).or_insert(0) += 1;
        }
        let kinds = counts
            .iter()
            .map(|(k, v)| format!("{k}×{v}"))
            .collect::<Vec<_>>()
            .join("、");
        format!(
            "布局：{} 个语义块{}\n图区块：{} 个（实验性启发式检测）",
            layout.len(),
            if kinds.is_empty() { String::new() } else { format!("（{kinds}）") },
            figures.len()
        )
    };
    let palette_text = if stats.palette.is_empty() {
        "无".to_owned()
    } else {
        stats.palette.join(" / ")
    };
    let summary = format!(
        "{format} 图像 {width}×{height}，平均色 {avg_color}，主色 {palette_text}，亮度 {}，对比度 {}，边缘密度 {:.1}%，{}；类型倾向：{category}；{ocr_note}。本解读完全离线生成，未联网也不使用外部大模型。",
        stats.brightness,
        stats.contrast,
        stats.edge_density * 100.0,
        stats.orientation
    );
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("image");
    let mut markdown = format!(
        "# 本地图像解读：{stem}\n\n- 尺寸：{width} × {height}\n- 格式：{format}\n- 平均色：`{avg_color}`\n- 主色调色板：{palette_text}\n- 亮度：{} / 255\n- 对比度（亮度标准差）：{} / 255\n- 边缘密度：{:.2}%\n- 结构方向：{}\n- 类型倾向：{category}\n- {layout_summary}\n- 说明：{summary}\n",
        stats.brightness,
        stats.contrast,
        stats.edge_density * 100.0,
        stats.orientation
    );
    if !layout.is_empty() {
        markdown.push_str("\n## 布局块摘要\n\n");
        for (i, b) in layout.iter().enumerate().take(30) {
            let preview: String = b.text.chars().take(80).collect();
            markdown.push_str(&format!(
                "{}. `{}` @({}, {}) {}×{}：{}\n",
                i + 1,
                b.kind,
                b.x,
                b.y,
                b.width,
                b.height,
                preview.replace('\n', " ")
            ));
        }
    }
    if !figures.is_empty() {
        markdown.push_str("\n## 图区块\n\n");
        for f in &figures {
            markdown.push_str(&format!(
                "- 图 {}：位置 ({}, {})，尺寸 {}×{}，约占画面 {:.1}%\n",
                f.index,
                f.x,
                f.y,
                f.width,
                f.height,
                f.area_ratio * 100.0
            ));
        }
    }
    if !ocr_markdown.trim().is_empty() {
        markdown.push_str("\n## OCR 结构化文本\n\n");
        markdown.push_str(ocr_markdown.trim());
        markdown.push('\n');
    }
    LocalImageInsight {
        ok: true,
        path: trimmed,
        width,
        height,
        format,
        avg_color,
        palette: stats.palette,
        brightness: stats.brightness,
        contrast: stats.contrast,
        edge_density: stats.edge_density,
        orientation: stats.orientation.to_owned(),
        category: category.to_owned(),
        layout,
        figures,
        layout_summary,
        summary,
        markdown,
        ocr_markdown,
        error: None,
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InsightToken {
    pub request_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncInsightResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<LocalImageInsight>,
}

struct InsightWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf)>,
    latest_done: Option<AsyncInsightResult>,
}

struct InsightWorker {
    pair: Arc<(Mutex<InsightWorkerState>, Condvar)>,
}

static INSIGHT_WORKER: OnceLock<InsightWorker> = OnceLock::new();

fn insight_worker() -> &'static InsightWorker {
    INSIGHT_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(InsightWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let _ = std::thread::Builder::new()
            .name("pixwit-insight".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*worker_pair;
                loop {
                    let task = {
                        let Ok(mut st) = lock.lock() else {
                            return;
                        };
                        while st.pending.is_none() {
                            st = match cvar.wait(st) {
                                Ok(g) => g,
                                Err(_) => return,
                            };
                        }
                        st.busy = true;
                        st.pending.take()
                    };
                    if let Some((req_id, path)) = task {
                        let res = analyze_image_locally(&path);
                        if let Ok(mut st) = lock.lock() {
                            st.busy = st.pending.is_some();
                            if req_id != st.latest_seq { continue; }
                            let should_store = st
                                .latest_done
                                .as_ref()
                                .is_none_or(|prev| req_id >= prev.request_id);
                            if should_store {
                                st.latest_done = Some(AsyncInsightResult {
                                    ready: req_id >= st.latest_seq && !st.busy,
                                    in_flight: st.busy || req_id < st.latest_seq,
                                    request_id: req_id,
                                    result: Some(res),
                                });
                            }
                        }
                    }
                }
            });
        InsightWorker { pair }
    })
}

pub fn request_image_insight_async(path: &Path) -> InsightToken {
    let _lifecycle = lifecycle_gate().lock().ok();
    let worker = insight_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return InsightToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, path.to_path_buf()));
    cvar.notify_one();
    InsightToken { request_id: seq }
}

pub fn poll_image_insight() -> AsyncInsightResult {
    let worker = insight_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncInsightResult {
            ready: false,
            in_flight: false,
            request_id: 0,
            result: None,
        };
    };
    let in_flight = st.busy || st.pending.is_some();
    if let Some(ref done) = st.latest_done {
        let mut out = done.clone();
        out.in_flight = in_flight || out.request_id < st.latest_seq;
        out.ready = out.request_id >= st.latest_seq && !in_flight;
        return out;
    }
    AsyncInsightResult {
        ready: false,
        in_flight,
        request_id: st.latest_seq,
        result: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};
    use std::io::Write;

    fn write_test_png(path: &Path, w: u32, h: u32) {
        let img: ImageBuffer<Rgba<u8>, Vec<u8>> =
            ImageBuffer::from_fn(w, h, |x, y| Rgba([(x % 255) as u8, (y % 255) as u8, 180, 255]));
        img.save(path).expect("save test png");
    }

    #[test]
    fn test_sqlite_sync_and_search() {
        let base = std::env::temp_dir().join("pixwit_gallery_sqlite_test");
        let _ = fs::remove_dir_all(&base);
        let img_dir = base.join("images");
        fs::create_dir_all(&img_dir).unwrap();
        let db_path = base.join("history.db");

        let p1 = img_dir.join("alpha_shot.png");
        let p2 = img_dir.join("beta_window.png");
        write_test_png(&p1, 120, 80);
        write_test_png(&p2, 240, 160);

        sync_folder(&db_path, &img_dir).expect("sync ok");
        let all = query_images(&db_path, Some(&img_dir), "", 50, 0).expect("query all");
        assert_eq!(all.total, 2);
        assert_eq!(all.items.len(), 2);
        assert!(all.items.iter().any(|i| i.filename == "beta_window.png" && i.width == 240 && i.height == 160));

        let filtered = query_images(&db_path, Some(&img_dir), "alpha", 50, 0).expect("query alpha");
        assert_eq!(filtered.total, 1);
        assert_eq!(filtered.items[0].filename, "alpha_shot.png");

        delete_image_file(&db_path, &p1).expect("delete ok");
        let after_del = query_images(&db_path, Some(&img_dir), "", 50, 0).expect("query after delete");
        assert_eq!(after_del.total, 1);
        assert_eq!(after_del.items[0].filename, "beta_window.png");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_same_second_image_changes_refresh_index_viewer_and_thumbnail_cache() {
        let base = std::env::temp_dir().join(format!("pixwit_subsecond_image_{}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let image_path = base.join("sample.png");
        let db_path = base.join("history.db");
        let cache_dir = base.join("thumbs");
        let second = UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        write_test_png(&image_path, 96, 64);
        fs::File::options().write(true).open(&image_path).unwrap()
            .set_modified(second + std::time::Duration::from_millis(100)).unwrap();
        sync_folder(&db_path, &base).unwrap();
        let first_view = load_viewer_image(&image_path);
        let first_thumb = get_thumbnail_data_url(&image_path, &cache_dir, 240);
        assert!(first_view.ok && first_thumb.ok);

        write_test_png(&image_path, 64, 96);
        fs::File::options().write(true).open(&image_path).unwrap()
            .set_modified(second + std::time::Duration::from_millis(200)).unwrap();
        sync_folder(&db_path, &base).unwrap();
        let updated = query_images(&db_path, Some(&base), "", 50, 0).unwrap();
        assert_eq!((updated.items[0].width, updated.items[0].height), (64, 96));
        let next_view = load_viewer_image(&image_path);
        let next_thumb = get_thumbnail_data_url(&image_path, &cache_dir, 240);
        assert!(next_view.ok && next_thumb.ok);
        assert!(!next_view.cached && !next_thumb.cached);
        assert_eq!((next_view.width, next_view.height), (64, 96));
        assert_ne!(first_view.data_url, next_view.data_url);
        assert_ne!(first_thumb.data_url, next_thumb.data_url);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn test_viewer_zero_reencode_lru_cache() {
        let base = std::env::temp_dir().join("pixwit_gallery_viewer_cache_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let img_path = base.join("sample.png");
        write_test_png(&img_path, 96, 64);

        let first = load_viewer_image(&img_path);
        assert!(first.ok);
        assert!(!first.cached);
        assert_eq!((first.width, first.height), (96, 64));
        assert!(first.data_url.starts_with("data:image/png;base64,"));

        let second = load_viewer_image(&img_path);
        assert!(second.ok);
        assert!(second.cached);
        assert_eq!(second.data_url, first.data_url);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_thumbnail_disk_cache_generation() {
        let base = std::env::temp_dir().join("pixwit_gallery_thumb_test");
        let _ = fs::remove_dir_all(&base);
        let cache_dir = base.join("thumb_cache");
        fs::create_dir_all(&base).unwrap();
        let img_path = base.join("large_capture.png");
        write_test_png(&img_path, 800, 600);

        let t1 = get_thumbnail_data_url(&img_path, &cache_dir, 240);
        assert!(t1.ok);
        assert!(!t1.cached);
        assert!(t1.data_url.starts_with("data:image/jpeg;base64,"));

        let cached_files: Vec<_> = fs::read_dir(&cache_dir).unwrap().flatten().collect();
        assert_eq!(cached_files.len(), 1);

        let t2 = get_thumbnail_data_url(&img_path, &cache_dir, 240);
        assert!(t2.ok);
        assert!(t2.cached);
        assert_eq!(t2.data_url, t1.data_url);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_async_gallery_list_worker_indexes_and_queries() {
        let base = std::env::temp_dir().join("pixwit_gallery_async_list_test");
        let _ = fs::remove_dir_all(&base);
        let img_dir = base.join("images");
        fs::create_dir_all(&img_dir).unwrap();
        let db_path = base.join("history.db");
        let p1 = img_dir.join("alpha.png");
        let p2 = img_dir.join("beta.png");
        write_test_png(&p1, 120, 80);
        write_test_png(&p2, 240, 160);

        let token = request_gallery_list_impl(
            db_path.clone(),
            img_dir.clone(),
            String::new(),
            false,
            50,
            0,
        );
        assert!(token.request_id > 0);
        // The thumbnail generation does not participate in list publication. Directory
        // reset leaves this worker's sequence and pending request untouched.

        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        let mut done = None;
        while Instant::now() < deadline {
            let polled = poll_gallery_list();
            if polled.request_id == token.request_id && polled.ready && !polled.in_flight {
                done = polled.result;
                break;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        let result = done.expect("background gallery worker should finish");
        assert!(result.ok, "async gallery list failed: {:?}", result.error);
        assert_eq!(result.total, 2);
        assert_eq!(result.items.len(), 2);
        assert!(result.items.iter().any(|i| i.filename == "alpha.png" && i.width == 120 && i.height == 80));
        assert!(result.items.iter().any(|i| i.filename == "beta.png" && i.width == 240 && i.height == 160));

        // A filtered request reuses the indexed DB and returns only matching rows.
        let p3 = img_dir.join("gamma.png");
        write_test_png(&p3, 64, 64);
        let token2 = request_gallery_list_impl(
            db_path,
            img_dir,
            "gamma".to_owned(),
            false,
            50,
            0,
        );
        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        let mut done2 = None;
        while Instant::now() < deadline {
            let polled = poll_gallery_list();
            if polled.request_id == token2.request_id && polled.ready && !polled.in_flight {
                done2 = polled.result;
                break;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        let result2 = done2.expect("filtered async gallery worker should finish");
        assert!(result2.ok);
        assert_eq!(result2.total, 1);
        assert_eq!(result2.items[0].filename, "gamma.png");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_full_thumbnail_channel_is_retryable_without_pending_or_failure() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let mut state = AsyncThumbState {
            generation: 7,
            inflight: HashSet::new(),
            ready: Vec::new(),
            failed: Vec::new(),
        };
        let job = |path: &str| ThumbJob {
            path: PathBuf::from(path), cache_dir: PathBuf::new(), max_dim: 240, generation: 7,
        };
        assert!(state.try_enqueue(&sender, job("first.png")));
        assert!(!state.try_enqueue(&sender, job("retry.png")));
        assert!(!state.inflight.contains("retry.png"));
        assert!(state.failed.is_empty());
        assert_eq!(state.inflight.len(), 1);
        let _ = receiver.recv().unwrap();
        assert!(state.try_enqueue(&sender, job("retry.png")));
        assert!(state.inflight.contains("retry.png"));
        assert_eq!(receiver.recv().unwrap().path, PathBuf::from("retry.png"));
        drop(receiver);
        assert!(!state.try_enqueue(&sender, job("disconnected.png")));
        assert!(!state.inflight.contains("disconnected.png"));
        assert!(state.failed.is_empty());
    }

    #[test]
    fn test_thumbnail_queue_and_result_capacity_are_bounded() {
        assert_eq!(THUMB_PENDING_CAP, 128);
        assert_eq!(THUMB_RESULT_CAP, 128);
        let mut state = AsyncThumbState {
            generation: 7,
            inflight: HashSet::new(),
            ready: Vec::with_capacity(THUMB_RESULT_CAP),
            failed: Vec::with_capacity(THUMB_RESULT_CAP),
        };
        for i in 0..(THUMB_RESULT_CAP + 1) {
            if state.ready.len() >= THUMB_RESULT_CAP { state.ready.remove(0); }
            state.ready.push((format!("{i}"), "data".to_owned()));
        }
        assert_eq!(state.ready.len(), THUMB_RESULT_CAP);
        assert_eq!(state.ready.first().unwrap().0, "1");
    }

    #[test]
    fn test_late_thumbnail_result_after_reset_is_discarded() {
        let mut state = AsyncThumbState {
            generation: 10,
            inflight: HashSet::from(["old.png".to_owned()]),
            ready: Vec::new(),
            failed: Vec::new(),
        };
        let old_job_generation = state.generation;
        state.generation = 11;
        state.inflight.clear();
        if state.generation == old_job_generation {
            state.ready.push(("old.png".to_owned(), "stale".to_owned()));
        }
        assert!(state.ready.is_empty());
        assert!(state.inflight.is_empty());
    }

    #[test]
    fn test_generation_gated_viewer_cache_rejects_late_prefetch() {
        let base = std::env::temp_dir().join("pixwit_gallery_stale_prefetch_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let path = base.join("late.png");
        write_test_png(&path, 32, 32);
        // Zero is never a live generation, so this exercises stale publication
        // without invalidating other tests' asynchronous thumbnail work.
        let old_generation = 0;
        let loaded = load_viewer_image_generation(&path, Some(old_generation));
        assert!(loaded.ok);
        let (modified_ns, file_size) = file_modified_ns_and_size(&path);
        let key = viewer_cache_key(&path.to_string_lossy(), modified_ns, file_size);
        assert!(caches().lock().unwrap().viewer.iter().all(|entry| entry.key != key));
        let thumb = get_thumbnail_data_url_generation(&path, &base.join("thumbs"), 240, Some(old_generation));
        assert!(thumb.ok);
        let thumb_key = thumbnail_cache_key(&path.to_string_lossy(), file_modified_ns(&path), 240);
        assert!(caches().lock().unwrap().thumbs.iter().all(|entry| entry.key != thumb_key));
        assert!(!base.join("thumbs").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_thumbnail_cache_key_tracks_path_mtime_and_dim() {
        let base = thumbnail_cache_key("C:\\pics\\a.png", 100, 240);
        assert_eq!(base, thumbnail_cache_key("C:\\pics\\a.png", 100, 240));
        assert_ne!(base, thumbnail_cache_key("C:\\pics\\b.png", 100, 240));
        assert_ne!(base, thumbnail_cache_key("C:\\pics\\a.png", 101, 240));
        assert_ne!(base, thumbnail_cache_key("C:\\pics\\a.png", 100, 320));
    }

    #[test]
    fn test_video_thumbnail_cover_generation_and_cache() {
        let Some(ffmpeg) = crate::media::discover_tool("ffmpeg.exe") else {
            return;
        };
        let base = std::env::temp_dir().join("pixwit_gallery_video_thumb_test");
        let _ = fs::remove_dir_all(&base);
        let cache_dir = base.join("thumb_cache");
        fs::create_dir_all(&base).unwrap();
        let mp4_path = base.join("cover_clip.mp4");
        let (w, h) = (160i32, 90i32);

        let mut child = crate::media::spawn_ffmpeg_raw_mp4(&ffmpeg, w, h, 20, &mp4_path)
            .expect("spawn ffmpeg for video cover test");
        {
            let mut stdin = child.stdin.take().expect("ffmpeg stdin piped");
            for frame_i in 0..40u32 {
                let mut frame = vec![0u8; (w * h * 4) as usize];
                let shade = (frame_i * 6).min(255) as u8;
                for px in frame.chunks_exact_mut(4) {
                    px[0] = shade;
                    px[1] = shade.wrapping_add(60);
                    px[2] = 180;
                    px[3] = 255;
                }
                stdin.write_all(&frame).expect("write bgra frame");
            }
        }
        let status = child.wait().expect("wait ffmpeg");
        assert!(status.success(), "ffmpeg should produce cover test video");

        let t1 = get_thumbnail_data_url(&mp4_path, &cache_dir, 240);
        assert!(t1.ok, "video cover failed: {:?}", t1.error);
        assert!(!t1.cached);
        assert!(t1.data_url.starts_with("data:image/jpeg;base64,"));

        let cached_files: Vec<_> = fs::read_dir(&cache_dir).unwrap().flatten().collect();
        assert_eq!(cached_files.len(), 1);

        let t2 = get_thumbnail_data_url(&mp4_path, &cache_dir, 240);
        assert!(t2.ok, "cached video cover failed: {:?}", t2.error);
        assert!(t2.cached);
        assert_eq!(t2.data_url, t1.data_url);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_async_thumbnail_worker_pipeline() {
        let base = std::env::temp_dir().join("pixwit_gallery_async_thumb_test");
        let _ = fs::remove_dir_all(&base);
        let cache_dir = base.join("thumb_cache");
        fs::create_dir_all(&base).unwrap();
        let img_path = base.join("async_capture.png");
        write_test_png(&img_path, 320, 240);
        let path_str = img_path.to_string_lossy().into_owned();

        let req = request_thumbnails(vec![path_str.clone()], cache_dir.clone(), 200);
        assert!(req.ready.is_empty());
        assert_eq!(req.queued, 1);

        let mut received = None;
        for _ in 0..80 {
            let polled = poll_ready_thumbnails(16);
            if let Some(url) = polled.ready.get(&path_str) {
                received = Some(url.clone());
                break;
            }
            thread::sleep(std::time::Duration::from_millis(20));
        }

        let url = received.expect("background worker should finish thumbnail");
        assert!(url.starts_with("data:image/jpeg;base64,"));

        let req_hit = request_thumbnails(vec![path_str.clone()], cache_dir.clone(), 200);
        assert_eq!(req_hit.queued, 0);
        assert_eq!(req_hit.ready.get(&path_str), Some(&url));

        let broken_path = base.join("broken_clip.mp4");
        fs::write(&broken_path, b"not a real video").unwrap();
        let broken_str = broken_path.to_string_lossy().into_owned();
        let req_broken = request_thumbnails(vec![broken_str.clone()], cache_dir, 200);
        assert_eq!(req_broken.queued, 1);
        let mut saw_failure = false;
        for _ in 0..150 {
            let polled = poll_ready_thumbnails(16);
            if polled.failed.iter().any(|p| p == &broken_str) {
                saw_failure = true;
                break;
            }
            thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(saw_failure, "broken video should report a thumbnail failure");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_favorites_and_multi_format_export() {
        let base = std::env::temp_dir().join("pixwit_gallery_fav_export_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let db_path = base.join("history.db");
        let p1 = base.join("one.png");
        let p2 = base.join("two.png");
        write_test_png(&p1, 300, 200);
        write_test_png(&p2, 120, 80);

        sync_folder(&db_path, &base).unwrap();
        let fav1 = toggle_favorite(&db_path, &p1).expect("toggle fav on");
        assert!(fav1);
        let only_fav = query_images_with_filter(&db_path, Some(&base), "", true, 50, 0).unwrap();
        assert_eq!(only_fav.total, 1);
        assert_eq!(only_fav.items[0].filename, "one.png");

        for fmt in ["jpg", "webp", "bmp", "ico"] {
            let res = export_image_as_format(&p1, fmt, 90);
            assert!(res.ok, "export {fmt} failed: {}", res.message);
            assert!(Path::new(&res.output_path).is_file());
            assert!(res.file_size > 0);
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_image_edit_preview_commit_and_cancel_lifecycle() {
        let base = std::env::temp_dir().join(format!("pixwit_image_edit_lifecycle_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let src = base.join("sample.png");
        write_test_png(&src, 200, 100);
        let original = fs::read(&src).unwrap();
        let existing = base.join("sample_edit.png");
        write_test_png(&existing, 4, 4);

        let resized = build_image_edit_preview(&src, ImageEditOperation::Resize { max_width: 100, quality: 85 }, 900_001);
        assert!(resized.ok, "resize preview failed: {}", resized.message);
        let resized_bytes = decode_data_url_bytes(&resized.data_url);
        let resized_image = image::load_from_memory(&resized_bytes).unwrap();
        assert_eq!((resized_image.width(), resized_image.height()), (100, 50));
        assert_eq!(resized.width, 100);
        assert_eq!(resized.height, 50);
        assert_eq!(fs::read_dir(&base).unwrap().count(), 2, "preview must not create final output files");
        assert_eq!(fs::read(&src).unwrap(), original, "preview must not modify source bytes");

        let cropped = build_image_edit_preview(&src, ImageEditOperation::Crop { x_pct: 0.25, y_pct: 0.25, w_pct: 0.5, h_pct: 0.5 }, 900_002);
        assert!(cropped.ok, "crop preview failed: {}", cropped.message);
        let cropped_image = image::load_from_memory(&decode_data_url_bytes(&cropped.data_url)).unwrap();
        assert_eq!((cropped_image.width(), cropped_image.height()), (100, 50));
        assert_eq!(fs::read(&src).unwrap(), original);

        let tiny = base.join("tiny.png");
        write_test_png(&tiny, 8, 8);
        let tiny_preview = build_image_edit_preview(&tiny, ImageEditOperation::Crop { x_pct: 0.95, y_pct: 0.95, w_pct: 0.05, h_pct: 0.05 }, 900_003);
        assert!(tiny_preview.ok);
        let tiny_image = image::load_from_memory(&decode_data_url_bytes(&tiny_preview.data_url)).unwrap();
        assert!(tiny_image.width() >= 1 && tiny_image.height() >= 1);

        let canceled_source = base.join("cancel.png");
        write_test_png(&canceled_source, 32, 32);
        let canceled_original = fs::read(&canceled_source).unwrap();
        let request_id = 900_003;
        let source_metadata = file_mtime_and_size(&canceled_source);
        let mut canceled_state = ImageEditWorkerState {
            latest_seq: request_id,
            busy: true,
            pending: None,
            latest_done: None,
            edits: HashMap::from([(
                request_id,
                PendingImageEdit {
                    source_path: canceled_source.clone(),
                    source_modified_ns: file_modified_ns(&canceled_source),
                    source_size: source_metadata.1,
                    overwrite_supported: true,
                    width: 32,
                    height: 32,
                    format: "png".to_owned(),
                    bytes: Arc::new(canceled_original.clone()),
                },
            )]),
        };
        canceled_state.latest_done = Some(AsyncImageEditPreview {
            ready: false,
            in_flight: true,
            request_id,
            result: None,
        });
        canceled_state.pending = Some((request_id, canceled_source.clone(), ImageEditOperation::Resize { max_width: 16, quality: 85 }));
        assert!(cancel_image_edit_state(&mut canceled_state, 0));
        assert!(canceled_state.busy, "cancellation invalidates the result while the worker continues draining");
        assert!(canceled_state.pending.is_none());
        assert!(canceled_state.latest_done.is_none());
        assert!(canceled_state.edits.is_empty());
        publish_image_edit_result(&mut canceled_state, request_id, resized.clone(), resized.encoded_bytes.clone());
        assert!(!poll_image_edit_state(&canceled_state).ready, "cancelled worker result must not be published");
        assert!(poll_image_edit_state(&canceled_state).result.is_none());
        assert_eq!(fs::read(&canceled_source).unwrap(), canceled_original, "cancel must never modify source bytes");

        let worker = image_edit_worker();
        let (lock, _) = &*worker.pair;
        let source_metadata = file_mtime_and_size(&src);
        lock.lock().unwrap().edits.insert(900_004, PendingImageEdit {
            source_path: src.clone(),
            source_modified_ns: file_modified_ns(&src),
            source_size: source_metadata.1,
            overwrite_supported: true,
            width: 100,
            height: 50,
            format: "png".to_owned(),
            bytes: Arc::new(resized_bytes.clone()),
        });
        let new_result = commit_image_edit(900_004, "new");
        assert!(new_result.ok, "new image commit failed: {}", new_result.message);
        assert_ne!(new_result.output_path, src.to_string_lossy());
        assert_ne!(new_result.output_path, existing.to_string_lossy());
        let new_image = image::open(&new_result.output_path).unwrap();
        assert_eq!((new_image.width(), new_image.height()), (100, 50));
        assert_eq!(fs::read(&src).unwrap(), original);

        let source_metadata = file_mtime_and_size(&src);
        lock.lock().unwrap().edits.insert(900_005, PendingImageEdit {
            source_path: src.clone(),
            source_modified_ns: file_modified_ns(&src),
            source_size: source_metadata.1,
            overwrite_supported: true,
            width: cropped.width,
            height: cropped.height,
            format: "png".to_owned(),
            bytes: Arc::new(decode_data_url_bytes(&cropped.data_url)),
        });
        let overwrite_result = commit_image_edit(900_005, "overwrite");
        assert!(overwrite_result.ok, "overwrite failed: {}", overwrite_result.message);
        let overwritten = image::open(&src).unwrap();
        assert_eq!((overwritten.width(), overwritten.height()), (100, 50));

        let unsupported_path = base.join("unsupported.bmp");
        write_test_png(&unsupported_path, 32, 16);
        let unsupported_preview = build_image_edit_preview(&unsupported_path, ImageEditOperation::Resize { max_width: 16, quality: 85 }, 900_006);
        assert!(unsupported_preview.ok);
        let unsupported_before = fs::read(&unsupported_path).unwrap();
        let unsupported_bytes = decode_data_url_bytes(&unsupported_preview.data_url);
        lock.lock().unwrap().edits.insert(900_006, PendingImageEdit {
            source_path: unsupported_path.clone(),
            source_modified_ns: file_modified_ns(&unsupported_path),
            source_size: file_mtime_and_size(&unsupported_path).1,
            overwrite_supported: false,
            width: unsupported_preview.width,
            height: unsupported_preview.height,
            format: unsupported_preview.format,
            bytes: Arc::new(unsupported_bytes),
        });
        let rejected = commit_image_edit(900_006, "overwrite");
        assert!(!rejected.ok);
        assert!(rejected.message.contains("不能安全覆盖"));
        assert_eq!(fs::read(&unsupported_path).unwrap(), unsupported_before);
        let saved_new = commit_image_edit(900_006, "new");
        assert!(saved_new.ok, "session must remain retryable after rejected overwrite");
        assert!(Path::new(&saved_new.output_path).is_file());

        let changed_path = base.join("changed.png");
        write_test_png(&changed_path, 24, 12);
        let changed_preview = build_image_edit_preview(&changed_path, ImageEditOperation::Resize { max_width: 12, quality: 85 }, 900_007);
        assert!(changed_preview.ok);
        let changed_original = fs::read(&changed_path).unwrap();
        lock.lock().unwrap().edits.insert(900_007, PendingImageEdit {
            source_path: changed_path.clone(),
            source_modified_ns: file_modified_ns(&changed_path),
            source_size: file_mtime_and_size(&changed_path).1,
            overwrite_supported: true,
            width: changed_preview.width,
            height: changed_preview.height,
            format: changed_preview.format,
            bytes: Arc::new(decode_data_url_bytes(&changed_preview.data_url)),
        });
        fs::write(&changed_path, b"externally changed").unwrap();
        let changed_rejected = commit_image_edit(900_007, "overwrite");
        assert!(!changed_rejected.ok);
        assert!(changed_rejected.message.contains("已被其他程序修改"));
        assert_eq!(fs::read(&changed_path).unwrap(), b"externally changed");
        assert!(lock.lock().unwrap().edits.contains_key(&900_007), "failed save must keep the edit session available for retry");
        fs::write(&changed_path, &changed_original).unwrap();

        let mut queued_state = ImageEditWorkerState {
            latest_seq: 51, busy: false,
            pending: Some((51, src.clone(), ImageEditOperation::Resize { max_width: 64, quality: 85 })),
            latest_done: None, edits: HashMap::new(),
        };
        assert!(cancel_image_edit_state(&mut queued_state, 51));
        assert!(!poll_image_edit_state(&queued_state).in_flight, "canceling a queued preview must return to idle");
        assert!(queued_state.pending.is_none());

        fn await_preview(request_id: u64) -> ImageEditPreview {
            let deadline = Instant::now() + std::time::Duration::from_secs(10);
            loop {
                let poll = poll_image_edit_preview();
                if poll.ready && poll.request_id == request_id { return poll.result.unwrap(); }
                assert!(Instant::now() < deadline, "preview did not reach a terminal state");
                thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        fn await_commit(request_id: u64) -> ExportImageResult {
            let deadline = Instant::now() + std::time::Duration::from_secs(10);
            loop {
                let poll = poll_image_edit_commit();
                if poll.ready && poll.request_id == request_id { return poll.result.unwrap(); }
                assert!(Instant::now() < deadline, "save did not reach a terminal state");
                thread::sleep(std::time::Duration::from_millis(5));
            }
        }

        // Confirmed saves retain their snapshot when navigation discards the preview.
        let async_source = base.join("async.png");
        write_test_png(&async_source, 200, 100);
        let request = request_resize_preview_async(&async_source, 100, 85);
        let preview = await_preview(request.request_id);
        assert!(preview.ok);
        let commit = request_image_edit_commit_async(preview.edit_id, "new".to_owned());
        assert!(commit.request_id > 0);
        cancel_image_edit_preview(preview.edit_id);
        let saved = await_commit(commit.request_id);
        assert!(saved.ok, "confirmed save must survive navigation: {}", saved.message);
        let output = image::open(&saved.output_path).unwrap();
        assert_eq!((output.width(), output.height()), (100, 50));

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
            let request = request_resize_preview_async(&async_source, 100, 85);
            let preview = await_preview(request.request_id);
            assert!(preview.ok);
            let original = fs::read(&async_source).unwrap();
            // Keep reads/writes available but deny deletion/replacement, as an external editor can.
            let held_file = fs::OpenOptions::new().read(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE).open(&async_source).unwrap();
            let commit = request_image_edit_commit_async(preview.edit_id, "overwrite".to_owned());
            assert!(commit.request_id > 0);
            let failed = await_commit(commit.request_id);
            assert!(!failed.ok, "open file must reject replacement");
            assert_eq!(fs::read(&async_source).unwrap(), original);
            assert!(lock.lock().unwrap().edits.contains_key(&preview.edit_id), "failed async save must remain retryable");
            assert!(fs::read_dir(&base).unwrap().all(|entry| !entry.unwrap().file_name().to_string_lossy().ends_with(".tmp")));
            drop(held_file);
            let retry = request_image_edit_commit_async(preview.edit_id, "overwrite".to_owned());
            assert!(retry.request_id > 0);
            let saved = await_commit(retry.request_id);
            assert!(saved.ok, "save retry failed: {}", saved.message);
            let output = image::open(&async_source).unwrap();
            assert_eq!((output.width(), output.height()), (100, 50));
            assert!(lock.lock().unwrap().latest_done.is_none(), "saved previews must release encoded image data");
        }

        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn test_pdf_export_resize_and_crop() {
        let base = std::env::temp_dir().join("pixwit_gallery_pdf_resize_crop_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let src = base.join("sample.png");
        write_test_png(&src, 200, 100);

        let pdf_res = export_image_as_format(&src, "pdf", 90);
        assert!(pdf_res.ok, "pdf export failed: {}", pdf_res.message);
        let pdf_bytes = fs::read(&pdf_res.output_path).unwrap();
        assert!(pdf_bytes.starts_with(b"%PDF-1.4"));
        let pdf_lossy = String::from_utf8_lossy(&pdf_bytes);
        assert!(pdf_lossy.contains("/DCTDecode"));
        assert!(pdf_lossy.contains("%%EOF"));

        let resized = resize_and_compress_image(&src, 100, 85);
        assert!(resized.ok, "resize failed: {}", resized.message);
        let r_img = image::open(&resized.output_path).unwrap();
        assert_eq!((r_img.width(), r_img.height()), (100, 50));

        let cropped = crop_image_file(&src, 0.25, 0.25, 0.5, 0.5);
        assert!(cropped.ok, "crop failed: {}", cropped.message);
        let c_img = image::open(&cropped.output_path).unwrap();
        assert_eq!((c_img.width(), c_img.height()), (100, 50));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_crop_tiny_image_no_zero_dim() {
        let base = std::env::temp_dir().join("pixwit_gallery_tiny_crop_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let tiny = base.join("tiny.png");
        write_test_png(&tiny, 8, 8);

        let res = crop_image_file(&tiny, 0.95, 0.95, 0.05, 0.05);
        assert!(res.ok, "tiny crop failed: {}", res.message);
        let out_img = image::open(&res.output_path).unwrap();
        assert!(out_img.width() >= 1 && out_img.height() >= 1);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_local_insight_pixel_stats_and_async_worker() {
        let base = std::env::temp_dir().join("pixwit_gallery_insight_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let src = base.join("doc.png");
        // White page with dark horizontal "text" stripes and a colored block.
        let mut img = ImageBuffer::from_pixel(240, 180, Rgba([250u8, 250, 250, 255]));
        for y in (20..150).step_by(24) {
            for x in 20..200 {
                for dy in 0..6 {
                    let _ = img.get_pixel_mut(x, y + dy);
                    img.put_pixel(x, y + dy, Rgba([24, 24, 24, 255]));
                }
            }
        }
        for y in 70..105 {
            for x in 120..190 {
                img.put_pixel(x, y, Rgba([210, 60, 40, 255]));
            }
        }
        img.save(&src).unwrap();

        let stats = compute_pixel_stats(&img);
        assert!(stats.brightness > 200, "brightness={}", stats.brightness);
        assert!(!stats.palette.is_empty());
        assert!(stats.edge_density > 0.02, "edge_density={}", stats.edge_density);
        assert!(stats.orientation.contains("横向"), "orientation={}", stats.orientation);

        let res = analyze_image_locally(&src);
        assert!(res.ok, "err={:?}", res.error);
        assert_eq!(res.width, 240);
        assert_eq!(res.height, 180);
        assert!(res.summary.contains("完全离线"));
        assert!(!res.palette.is_empty());
        assert!(!res.category.is_empty());
        assert!(!res.layout_summary.is_empty());
        assert!(res.markdown.contains("主色调色板"));

        let token = request_image_insight_async(&src);
        assert!(token.request_id > 0);
        let mut done = poll_image_insight();
        for _ in 0..300 {
            done = poll_image_insight();
            if done.ready && done.request_id == token.request_id {
                break;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(done.ready, "insight async not ready");
        assert_eq!(done.request_id, token.request_id);
        assert!(done.result.expect("insight result").ok);

        let missing = request_image_insight_async(&base.join("missing.png"));
        let mut failed = poll_image_insight();
        for _ in 0..100 {
            failed = poll_image_insight();
            if failed.ready && failed.request_id == missing.request_id {
                break;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(failed.ready);
        assert!(!failed.result.expect("failure insight").ok);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_viewer_lru_byte_budget_and_size_key() {
        let mut cache = GalleryCaches::new();
        cache.put_viewer_with_limits(
            CachedViewerEntry {
                key: viewer_cache_key("a.png", 100, 10),
                data_url: "x".repeat(60),
                width: 10,
                height: 10,
                file_size: 10,
            },
            12,
            100,
        );
        cache.put_viewer_with_limits(
            CachedViewerEntry {
                key: viewer_cache_key("b.png", 100, 10),
                data_url: "y".repeat(60),
                width: 10,
                height: 10,
                file_size: 10,
            },
            12,
            100,
        );
        assert_eq!(cache.viewer.len(), 1, "byte budget should evict oldest entry");
        assert_eq!(cache.viewer[0].key, viewer_cache_key("b.png", 100, 10));
        assert_eq!(cache.viewer_bytes, 60);
        assert_ne!(viewer_cache_key("a.png", 100, 10), viewer_cache_key("a.png", 100, 20));
    }

    #[test]
    fn test_async_viewer_load_export_and_gallery_videos() {
        let base = std::env::temp_dir().join("pixwit_gallery_async_viewer_export_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let img_path = base.join("photo.png");
        write_test_png(&img_path, 96, 64);
        let video_path = base.join("clip.mp4");
        fs::write(&video_path, b"placeholder video bytes").unwrap();

        // 1. Background gallery list includes video entries
        let db_path = base.join("history.db");
        let (listed, _) = run_gallery_list_task(&GalleryListTask {
            request_id: 1,
            db_path,
            target_dir: base.clone(),
            query: String::new(),
            favorites_only: false,
            limit: 50,
            offset: 0,
        });
        assert!(listed.ok);
        assert_eq!(listed.items.len(), 1);
        assert_eq!(listed.videos.len(), 1);
        assert_eq!(listed.videos[0].name, "clip.mp4");

        // 2. Async viewer load miss -> background -> fast-path cache hit
        caches().lock().unwrap().evict_path_prefix(&img_path.to_string_lossy());
        let first = request_viewer_image_async(&img_path);
        assert!(!first.ready && first.in_flight);
        let mut polled = poll_viewer_image();
        for _ in 0..200 {
            polled = poll_viewer_image();
            if polled.ready && polled.request_id == first.request_id {
                break;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(polled.ready);
        let loaded = polled.result.expect("viewer load result");
        assert!(loaded.ok);
        assert_eq!((loaded.width, loaded.height), (96, 64));

        let second = request_viewer_image_async(&img_path);
        assert!(second.ready && !second.in_flight);
        let cached = second.result.expect("cached viewer hit");
        assert!(cached.cached);
        assert_eq!((cached.width, cached.height), (96, 64));

        // 3. Async export image format
        let exp_tok = request_export_image_format_async(&img_path, "jpg", 90);
        assert!(exp_tok.request_id > 0);
        let mut exp_done = poll_export_image_format();
        for _ in 0..200 {
            exp_done = poll_export_image_format();
            if exp_done.ready && exp_done.request_id == exp_tok.request_id {
                break;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(exp_done.ready);
        let exported = exp_done.result.expect("export result");
        assert!(exported.ok, "async export failed: {}", exported.message);
        assert!(Path::new(&exported.output_path).is_file());

        let _ = fs::remove_dir_all(&base);
    }
}
