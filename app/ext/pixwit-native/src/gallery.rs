//! High-performance SQLite history index, thumbnail disk cache, and
//! zero-reencode LRU viewer loader for PixWit.

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{ColorType, ImageEncoder, ImageFormat};
use rusqlite::{Connection, params};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, mpsc};
use std::thread;
use std::time::{Instant, UNIX_EPOCH};

const VIEWER_LRU_CAP: usize = 12;
const THUMB_LRU_CAP: usize = 256;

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryListResult {
    pub ok: bool,
    pub total: i64,
    pub folder: String,
    pub items: Vec<GalleryItem>,
    pub elapsed_ms: f64,
    pub error: Option<String>,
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
    thumbs: Vec<CachedThumbEntry>,
}

impl GalleryCaches {
    fn new() -> Self {
        Self {
            viewer: Vec::with_capacity(VIEWER_LRU_CAP),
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
        if let Some(pos) = self.viewer.iter().position(|e| e.key == entry.key) {
            self.viewer.remove(pos);
        } else if self.viewer.len() >= VIEWER_LRU_CAP {
            self.viewer.remove(0);
        }
        self.viewer.push(entry);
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
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" | "ico"
    )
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
            ocr_text TEXT NOT NULL DEFAULT '',
            favorite INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_images_folder_mtime ON images(folder, modified_ts DESC);
        ",
    )
    .map_err(|e| format!("sqlite schema init failed: {e}"))?;
    let _ = conn.execute(
        "ALTER TABLE images ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0",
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
        INSERT INTO images(path, folder, filename, width, height, file_size, modified_ts)
        VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
        ON CONFLICT(path) DO UPDATE SET
            folder = excluded.folder,
            filename = excluded.filename,
            width = excluded.width,
            height = excluded.height,
            file_size = excluded.file_size,
            modified_ts = excluded.modified_ts
        ",
        params![path_str, folder_str, filename, width, height, file_size, modified_ts],
    )
    .map_err(|e| format!("upsert image failed: {e}"))?;
    Ok(())
}

pub fn sync_folder(db_path: &Path, folder_path: &Path) -> Result<(), String> {
    if !folder_path.exists() {
        return Ok(());
    }
    let mut conn = open_db(db_path)?;
    let folder_str = folder_path.to_string_lossy().into_owned();

    let mut existing: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, modified_ts FROM images WHERE folder = ?1")
            .map_err(|e| format!("prepare existing query failed: {e}"))?;
        let rows = stmt
            .query_map(params![folder_str], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))
            .map_err(|e| format!("query existing failed: {e}"))?;
        for row in rows.flatten() {
            existing.insert(row.0, row.1);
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

        if let Some(prev_mtime) = existing.remove(&path_str)
            && prev_mtime == mtime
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
            INSERT INTO images(path, folder, filename, width, height, file_size, modified_ts)
            VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)
            ON CONFLICT(path) DO UPDATE SET
                folder = excluded.folder,
                filename = excluded.filename,
                width = excluded.width,
                height = excluded.height,
                file_size = excluded.file_size,
                modified_ts = excluded.modified_ts
            ",
            params![path_str, folder_str, filename, w as i32, h as i32, file_size, mtime],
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportImageResult {
    pub ok: bool,
    pub output_path: String,
    pub format: String,
    pub file_size: u64,
    pub message: String,
}

pub fn export_image_as_format(src_path: &Path, format: &str, quality: u8) -> ExportImageResult {
    let norm = format.trim().to_ascii_lowercase();
    let ext = match norm.as_str() {
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        "bmp" => "bmp",
        "ico" => "ico",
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

    let parent = src_path.parent().unwrap_or_else(|| Path::new("."));
    let stem = src_path.file_stem().and_then(|s| s.to_str()).unwrap_or("image");
    let mut out_path = parent.join(format!("{stem}_export.{ext}"));
    if out_path.exists() {
        for idx in 1..1000 {
            let cand = parent.join(format!("{stem}_export_{idx}.{ext}"));
            if !cand.exists() {
                out_path = cand;
                break;
            }
        }
    }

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

pub fn load_viewer_image(path: &Path) -> ViewerLoadResult {
    let t0 = Instant::now();
    let path_str = path.to_string_lossy().into_owned();
    let (mtime, _) = file_mtime_and_size(path);
    let cache_key = format!("{path_str}|{mtime}");

    if let Ok(mut guard) = caches().lock()
        && let Some(hit) = guard.get_viewer(&cache_key)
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
    let (width, height) = image::image_dimensions(path).unwrap_or_else(|_| {
        image::load_from_memory(&bytes)
            .map(|img| (img.width(), img.height()))
            .unwrap_or((0, 0))
    });

    let mime = mime_for_path(path);
    let b64 = super::base64_encode(&bytes);
    let data_url = format!("data:{mime};base64,{b64}");

    if let Ok(mut guard) = caches().lock() {
        guard.put_viewer(CachedViewerEntry {
            key: cache_key,
            data_url: data_url.clone(),
            width,
            height,
            file_size,
        });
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

pub fn prefetch_viewer_images(paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    thread::spawn(move || {
        for p in paths.into_iter().take(4) {
            let path = PathBuf::from(p);
            if path.is_file() {
                let _ = load_viewer_image(&path);
            }
        }
    });
}

pub fn get_thumbnail_data_url(path: &Path, cache_dir: &Path, max_dim: u32) -> ThumbResult {
    let t0 = Instant::now();
    let path_str = path.to_string_lossy().into_owned();
    let dim = max_dim.clamp(64, 512);
    let (mtime, _) = file_mtime_and_size(path);
    let cache_key = format!("{}_{}_{}", fnv1a_hex(&path_str), mtime, dim);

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
            guard.put_thumb(cache_key, data_url.clone());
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

    let dyn_img = match image::open(path) {
        Ok(img) => img,
        Err(e) => {
            return ThumbResult {
                ok: false,
                path: path_str,
                data_url: String::new(),
                cached: false,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                error: Some(format!("解码缩略图失败: {e}")),
            };
        }
    };

    let thumb = if dyn_img.width() > dim || dyn_img.height() > dim {
        dyn_img.resize(dim, dim, FilterType::Triangle)
    } else {
        dyn_img
    };

    let rgb = thumb.into_rgb8();
    let (tw, th) = rgb.dimensions();
    let mut jpg_bytes = Vec::new();
    let encoder = JpegEncoder::new_with_quality(&mut jpg_bytes, 80);
    if let Err(e) = encoder.write_image(&rgb, tw, th, ColorType::Rgb8.into()) {
        return ThumbResult {
            ok: false,
            path: path_str,
            data_url: String::new(),
            cached: false,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            error: Some(format!("编码缩略图失败: {e}")),
        };
    }

    if fs::create_dir_all(cache_dir).is_ok() {
        let _ = fs::write(&disk_thumb, &jpg_bytes);
    }

    let data_url = format!("data:image/jpeg;base64,{}", super::base64_encode(&jpg_bytes));
    if let Ok(mut guard) = caches().lock() {
        guard.put_thumb(cache_key, data_url.clone());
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
}

struct AsyncThumbState {
    inflight: HashSet<String>,
    ready: Vec<(String, String)>,
}

static THUMB_STATE: OnceLock<Mutex<AsyncThumbState>> = OnceLock::new();
static THUMB_SENDER: OnceLock<mpsc::Sender<ThumbJob>> = OnceLock::new();

fn async_thumb_state() -> &'static Mutex<AsyncThumbState> {
    THUMB_STATE.get_or_init(|| {
        Mutex::new(AsyncThumbState {
            inflight: HashSet::new(),
            ready: Vec::new(),
        })
    })
}

fn thumb_sender() -> &'static mpsc::Sender<ThumbJob> {
    THUMB_SENDER.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<ThumbJob>();
        thread::spawn(move || {
            while let Ok(job) = rx.recv() {
                let path_str = job.path.to_string_lossy().into_owned();
                let res = get_thumbnail_data_url(&job.path, &job.cache_dir, job.max_dim);
                if let Ok(mut state) = async_thumb_state().lock() {
                    state.inflight.remove(&path_str);
                    if res.ok && !res.data_url.is_empty() {
                        state.ready.push((path_str, res.data_url));
                    }
                }
            }
        });
        tx
    })
}

/// Checks in-memory thumbnail LRU immediately and enqueues misses onto the background worker.
pub fn request_thumbnails(paths: Vec<String>, cache_dir: PathBuf, max_dim: u32) -> ThumbBatchResult {
    let dim = max_dim.clamp(64, 512);
    let mut ready = HashMap::new();
    let mut to_queue = Vec::new();

    for path_str in paths {
        let trimmed = path_str.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = Path::new(trimmed);
        let (mtime, _) = file_mtime_and_size(path);
        let cache_key = format!("{}_{}_{}", fnv1a_hex(trimmed), mtime, dim);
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
        for path_str in to_queue {
            if state.inflight.contains(&path_str) {
                continue;
            }
            if sender
                .send(ThumbJob {
                    path: PathBuf::from(&path_str),
                    cache_dir: cache_dir.clone(),
                    max_dim: dim,
                })
                .is_ok()
            {
                state.inflight.insert(path_str);
                queued += 1;
            }
        }
    }

    let pending = async_thumb_state()
        .lock()
        .map(|s| s.inflight.len() + s.ready.len())
        .unwrap_or(0);

    ThumbBatchResult {
        ready,
        queued,
        pending,
    }
}

/// Drains completed background thumbnails without blocking the UI thread.
pub fn poll_ready_thumbnails(max_items: usize) -> ThumbBatchResult {
    let cap = max_items.clamp(1, 64);
    let mut ready = HashMap::new();
    let pending = if let Ok(mut state) = async_thumb_state().lock() {
        let drain_count = cap.min(state.ready.len());
        for (p, url) in state.ready.drain(0..drain_count) {
            ready.insert(p, url);
        }
        state.inflight.len() + state.ready.len()
    } else {
        0
    };

    ThumbBatchResult {
        ready,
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

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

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

        let req_hit = request_thumbnails(vec![path_str.clone()], cache_dir, 200);
        assert_eq!(req_hit.queued, 0);
        assert_eq!(req_hit.ready.get(&path_str), Some(&url));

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
}
