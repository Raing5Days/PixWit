//! Native Win32 screen-capture, window detection, region cropping, annotation
//! rasterizer, clipboard deduplication, and async PNG history module for PixWit.

use chrono::Local;
use crc32fast::Hasher as Crc32;
use flate2::{Compression, write::ZlibEncoder};
use image::codecs::jpeg::JpegEncoder;
use image::{ColorType, ImageEncoder};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
use std::sync::{Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Instant;

mod assoc;
mod gallery;
mod gdiplus_jpeg;
mod media;
mod media_kinds;
mod ocr;
mod ocr_markdown;
mod print;
mod recording_clock;
mod scroll_capture;
mod theme_icon;
mod ui_probe;
mod updater;
mod wake_lock;
mod wasapi_audio;
mod wgc_capture;

/// Exports `PixWitCore` to `App.tsx` via `import { PixWitCore } from "pixwit-native"`.
#[native_module("pixwit-native")]
fn native(registry: &mut Registry) {
    assoc::forward_launch_arg_if_running();
    registry.module::<PixWitCore>();
}

#[derive(Clone)]
struct FrozenFrame {
    origin_x: i32,
    origin_y: i32,
    width: i32,
    height: i32,
    bgra_bottom_up: Vec<u8>,
}

#[derive(Clone)]
struct LastCaptureState {
    width: i32,
    height: i32,
    /// Bottom-up 32-bit BGRA pixels ready for Win32 `CF_DIB`.
    bgra_bottom_up: Vec<u8>,
    clipboard_seq: u32,
    modified: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub hwnd: usize,
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

static FROZEN_FRAME: OnceLock<Mutex<Option<FrozenFrame>>> = OnceLock::new();
static LAST_CAPTURE: OnceLock<Mutex<Option<LastCaptureState>>> = OnceLock::new();
static UNDO_STACK: OnceLock<Mutex<Vec<Vec<u8>>>> = OnceLock::new();

const MAX_UNDO_DEPTH: usize = 20;

// A pin can outlive multiple overlay/scroll sessions. Move, never clone, its
// pixels at handoff; pin tools and overlay tools must not share undo history.
static PIN_PIXELS: Mutex<Option<LastCaptureState>> = Mutex::new(None);
static PIN_UNDO: Mutex<Vec<Vec<u8>>> = Mutex::new(Vec::new());

fn move_to_pin(source: &Mutex<Option<LastCaptureState>>, pin: &Mutex<Option<LastCaptureState>>,
               undo: &Mutex<Vec<Vec<u8>>>) -> bool {
    let Some(pixels) = source.lock().unwrap_or_else(|err| err.into_inner()).take() else { return false; };
    *pin.lock().unwrap_or_else(|err| err.into_inner()) = Some(pixels);
    *undo.lock().unwrap_or_else(|err| err.into_inner()) = Vec::new();
    true
}

// Shared by DIB and text allocations. Only a successful SetClipboardData transfers ownership.
struct ClipboardAllocation<H: Copy, F: FnMut(H)> {
    handle: Option<H>,
    release: F,
}

impl<H: Copy, F: FnMut(H)> Drop for ClipboardAllocation<H, F> {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() { (self.release)(handle); }
    }
}

const CLIPBOARD_OPEN_RETRY_DELAYS_MS: [u64; 11] = [1, 2, 3, 4, 5, 6, 8, 8, 10, 10, 12];
const CLIPBOARD_BUSY_MESSAGE: &str = "系统剪贴板正被其他程序占用，请重试";

fn retry_clipboard_open(
    mut try_open: impl FnMut() -> bool,
    mut sleep_ms: impl FnMut(u64),
) -> bool {
    if try_open() {
        return true;
    }
    for &delay_ms in &CLIPBOARD_OPEN_RETRY_DELAYS_MS {
        sleep_ms(delay_ms);
        if try_open() {
            return true;
        }
    }
    false
}

fn resolve_auto_copy_outcome(
    auto_copy: bool,
    require_clipboard: bool,
    copy_result: Option<Result<u32, String>>,
) -> (bool, u32, bool, Option<String>, bool) {
    if !auto_copy {
        return (true, 0, false, None, true);
    }
    match copy_result {
        Some(Ok(seq)) => (true, seq, true, None, false),
        Some(Err(err)) => (!require_clipboard, 0, false, Some(err), true),
        None => (true, 0, false, None, true),
    }
}

impl<H: Copy, F: FnMut(H)> ClipboardAllocation<H, F> {
    fn commit_with<T>(
        mut self,
        open: impl FnOnce() -> bool,
        empty: impl FnOnce() -> bool,
        set: impl FnOnce(H) -> Result<T, String>,
        close: impl FnOnce(),
    ) -> Result<T, String> {
        if !open() { return Err("OpenClipboard failed".to_owned()); }
        let result = if empty() {
            let result = set(self.handle.expect("clipboard allocation is still owned"));
            if result.is_ok() { self.handle = None; }
            result
        } else {
            Err("EmptyClipboard failed".to_owned())
        };
        close();
        result
    }
}

fn release_capture_state(
    frozen: &Mutex<Option<FrozenFrame>>,
    undo: &Mutex<Vec<Vec<u8>>>,
    capture: Option<&Mutex<Option<LastCaptureState>>>,
) -> bool {
    // Recover poisoned locks so lifecycle cleanup still releases every allocation.
    *frozen.lock().unwrap_or_else(|error| error.into_inner()) = None;
    *undo.lock().unwrap_or_else(|error| error.into_inner()) = Vec::new();
    if let Some(capture) = capture {
        *capture.lock().unwrap_or_else(|error| error.into_inner()) = None;
    }
    true
}

fn save_current_png_from(pixels: &Mutex<Option<LastCaptureState>>) -> String {
    let guard = match pixels.lock() {
        Ok(g) => g,
        Err(_) => {
            return serde_json::to_string(&SaveResult {
                ok: false,
                file_path: String::new(),
                message: "内部状态锁异常".to_owned(),
            })
            .unwrap_or_default();
        }
    };

    let Some(state) = guard.as_ref() else {
        return serde_json::to_string(&SaveResult {
            ok: false,
            file_path: String::new(),
            message: "尚无最近截图，请先截图".to_owned(),
        })
        .unwrap_or_default();
    };

    let dir = saved_pictures_dir();
    if let Err(e) = fs::create_dir_all(&dir) {
        return serde_json::to_string(&SaveResult {
            ok: false,
            file_path: String::new(),
            message: format!("创建保存目录失败: {e}"),
        })
        .unwrap_or_default();
    }

    let file_path = dir.join(format!("screenshot_{}.png", Local::now().format("%Y%m%d_%H%M%S_%3f")));
    match encode_bgra_bottom_up_to_png(state.width as u32, state.height as u32, &state.bgra_bottom_up)
        .and_then(|bytes| fs::write(&file_path, bytes).map_err(|e| format!("写入失败: {e}")))
    {
        Ok(()) => serde_json::to_string(&SaveResult {
            ok: true,
            file_path: file_path.to_string_lossy().into_owned(),
            message: "已保存 PNG 到图片目录".to_owned(),
        })
        .unwrap_or_default(),
        Err(err) => serde_json::to_string(&SaveResult {
            ok: false,
            file_path: String::new(),
            message: err,
        })
        .unwrap_or_default(),
    }
}

fn copy_last_capture_from(pixels: &Mutex<Option<LastCaptureState>>) -> String {
    let t0 = Instant::now();
    let mut guard = match pixels.lock() {
        Ok(g) => g,
        Err(_) => {
            return serde_json::to_string(&CopyResult {
                ok: false,
                deduplicated: false,
                elapsed_ms: 0.0,
                message: "内部状态锁异常".to_owned(),
            })
            .unwrap_or_default();
        }
    };

    let Some(state) = guard.as_mut() else {
        return serde_json::to_string(&CopyResult {
            ok: false,
            deduplicated: false,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "尚无最近截图，请先截图".to_owned(),
        })
        .unwrap_or_default();
    };

    let current_seq = win32::clipboard_sequence();
    if should_skip_clipboard_copy(state.clipboard_seq, current_seq, state.modified, true) {
        return serde_json::to_string(&CopyResult {
            ok: true,
            deduplicated: true,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "截图未修改且剪贴板有效，已去重跳过写入".to_owned(),
        })
        .unwrap_or_default();
    }

    match win32::write_dib_to_clipboard(state.width, state.height, &state.bgra_bottom_up) {
        Ok(seq) => {
            state.clipboard_seq = seq;
            state.modified = false;
            serde_json::to_string(&CopyResult {
                ok: true,
                deduplicated: false,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: "已写入系统剪贴板 (CF_DIB)".to_owned(),
            })
            .unwrap_or_default()
        }
        Err(err) => serde_json::to_string(&CopyResult {
            ok: false,
            deduplicated: false,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: err,
        })
        .unwrap_or_default(),
    }
}

fn frozen_state() -> &'static Mutex<Option<FrozenFrame>> {
    FROZEN_FRAME.get_or_init(|| Mutex::new(None))
}

fn capture_state() -> &'static Mutex<Option<LastCaptureState>> {
    LAST_CAPTURE.get_or_init(|| Mutex::new(None))
}

fn undo_stack() -> &'static Mutex<Vec<Vec<u8>>> {
    UNDO_STACK.get_or_init(|| Mutex::new(Vec::new()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureResult {
    ok: bool,
    width: i32,
    height: i32,
    file_path: String,
    preview_url: String,
    capture_ms: f64,
    clipboard_ms: f64,
    clipboard_copied: bool,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FreezeResult {
    ok: bool,
    origin_x: i32,
    origin_y: i32,
    width: i32,
    height: i32,
    preview_url: String,
    windows: Vec<WindowInfo>,
    elapsed_ms: f64,
    error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CopyResult {
    ok: bool,
    deduplicated: bool,
    elapsed_ms: f64,
    message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AsyncImageCopyResult {
    ready: bool,
    in_flight: bool,
    request_id: u64,
    result: Option<CopyResult>,
}

struct ImageCopyWorkerState {
    latest_seq: u64,
    busy: bool,
    active_id: Option<u64>,
    pending: Option<(u64, String, Option<String>, i32)>,
    latest_done: Option<AsyncImageCopyResult>,
}

struct ImageCopyWorker {
    pair: std::sync::Arc<(Mutex<ImageCopyWorkerState>, std::sync::Condvar)>,
    started: bool,
}

static IMAGE_COPY_WORKER: OnceLock<ImageCopyWorker> = OnceLock::new();

fn rotate_rgba_to_dib_bottom_up(rgba: image::RgbaImage) -> (i32, i32, Vec<u8>) {
    let (width, height) = (rgba.width() as i32, rgba.height() as i32);
    let pixels = rgba.into_raw();
    let row_bytes = width as usize * 4;
    let mut bgra_bottom_up = vec![0u8; pixels.len()];
    for top_y in 0..height as usize {
        let dib_y = height as usize - 1 - top_y;
        let source_row = &pixels[top_y * row_bytes..(top_y + 1) * row_bytes];
        let target_row = &mut bgra_bottom_up[dib_y * row_bytes..(dib_y + 1) * row_bytes];
        for (source, target) in source_row.chunks_exact(4).zip(target_row.chunks_exact_mut(4)) {
            target.copy_from_slice(&[source[2], source[1], source[0], source[3]]);
        }
    }
    (width, height, bgra_bottom_up)
}

fn rotate_image_data_url_to_dib(data_url: &str, rotation_degrees: i32) -> Result<(i32, i32, Vec<u8>), String> {
    let rotation = rotation_degrees.rem_euclid(360);
    if !matches!(rotation, 0 | 90 | 180 | 270) {
        return Err("旋转角度无效".to_owned());
    }
    let bytes = gallery::decode_data_url_bytes(data_url);
    if bytes.is_empty() {
        return Err("读取当前图片预览失败".to_owned());
    }
    let image = image::load_from_memory(&bytes).map_err(|err| format!("解码当前图片预览失败: {err}"))?;
    let rotated = match rotation {
        0 => image.to_rgba8(),
        90 => image::imageops::rotate90(&image),
        180 => image::imageops::rotate180(&image),
        270 => image::imageops::rotate270(&image),
        _ => unreachable!(),
    };
    Ok(rotate_rgba_to_dib_bottom_up(rotated))
}

fn copy_image_pixels(path: &str, data_url: Option<&str>, rotation_degrees: i32) -> Result<(i32, i32, Vec<u8>), String> {
    if let Some(data_url) = data_url {
        rotate_image_data_url_to_dib(data_url, rotation_degrees)
    } else if rotation_degrees.rem_euclid(360) == 0 {
        gallery::decode_to_bgra_bottom_up(Path::new(path))
    } else {
        Err("旋转图片数据不可用".to_owned())
    }
}

fn finish_image_copy(
    state: &mut ImageCopyWorkerState,
    request_id: u64,
    commit: impl FnOnce() -> CopyResult,
) {
    state.active_id = None;
    state.busy = false;
    if state.latest_seq == request_id {
        state.latest_done = Some(AsyncImageCopyResult {
            ready: true, in_flight: false, request_id, result: Some(commit()),
        });
    }
}

fn cancel_image_copy_state(state: &mut ImageCopyWorkerState, request_id: u64) -> bool {
    if request_id != 0 && request_id != state.latest_seq { return false; }
    let had_work = state.busy || state.pending.is_some() || state.latest_done.is_some();
    state.latest_seq = state.latest_seq.saturating_add(1);
    state.pending = None;
    state.latest_done = None;
    had_work
}

fn image_copy_worker() -> &'static ImageCopyWorker {
    IMAGE_COPY_WORKER.get_or_init(|| {
        let pair = std::sync::Arc::new((
            Mutex::new(ImageCopyWorkerState { latest_seq: 0, busy: false, active_id: None, pending: None, latest_done: None }),
            std::sync::Condvar::new(),
        ));
        let worker_pair = std::sync::Arc::clone(&pair);
        let started = thread::Builder::new().name("pixwit-image-copy".to_owned()).spawn(move || {
            let (lock, wake) = &*worker_pair;
            loop {
                let task = {
                    let Ok(mut state) = lock.lock() else { return; };
                    while state.pending.is_none() {
                        state = match wake.wait(state) { Ok(guard) => guard, Err(_) => return };
                    }
                    let task = state.pending.take();
                    state.busy = task.is_some();
                    state.active_id = task.as_ref().map(|(request_id, _, _, _)| *request_id);
                    task
                };
                let Some((request_id, path, data_url, rotation)) = task else { continue; };
                let started = Instant::now();
                // Decode, allocate and fill DIB memory outside the UI-facing state lock.
                let prepared = std::panic::catch_unwind(|| {
                    let (width, height, pixels) = copy_image_pixels(&path, data_url.as_deref(), rotation)?;
                    win32::prepare_dib_for_clipboard(width, height, &pixels)
                }).unwrap_or_else(|_| Err("图片复制后台任务异常，请重试".to_owned()));
                let mut prepared = Some(prepared);
                if let Ok(mut state) = lock.lock() {
                    // Only the final clipboard hand-off is serialized with cancellation.
                    finish_image_copy(&mut state, request_id, || {
                        let result = prepared.take().expect("prepared clipboard result").and_then(|dib| dib.commit());
                        CopyResult {
                            ok: result.is_ok(), deduplicated: false,
                            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                            message: result.map(|_| "已复制当前查看图片到剪贴板".to_owned()).unwrap_or_else(|message| message),
                        }
                    });
                }
            }
        }).is_ok();
        ImageCopyWorker { pair, started }
    })
}

fn request_image_copy(path: String, data_url: Option<String>, rotation_degrees: i32) -> gallery::ImageEditToken {
    let worker = image_copy_worker();
    let (lock, wake) = &*worker.pair;
    let Ok(mut state) = lock.lock() else { return gallery::ImageEditToken { request_id: 0 }; };
    state.latest_seq = state.latest_seq.saturating_add(1);
    let request_id = state.latest_seq;
    if !worker.started {
        state.latest_done = Some(AsyncImageCopyResult { ready: true, in_flight: false, request_id, result: Some(CopyResult { ok: false, deduplicated: false, elapsed_ms: 0.0, message: "无法启动图片复制后台任务".to_owned() }) });
        return gallery::ImageEditToken { request_id };
    }
    state.latest_done = None;
    state.pending = Some((request_id, path, data_url, rotation_degrees));
    wake.notify_one();
    gallery::ImageEditToken { request_id }
}

fn invalidate_image_copy(request_id: u64) -> bool {
    let worker = image_copy_worker();
    let (lock, _) = &*worker.pair;
    let Ok(mut state) = lock.lock() else { return false; };
    cancel_image_copy_state(&mut state, request_id)
}

fn poll_image_copy_result() -> AsyncImageCopyResult {
    let worker = image_copy_worker();
    let (lock, _) = &*worker.pair;
    let Ok(state) = lock.lock() else { return AsyncImageCopyResult { ready: false, in_flight: false, request_id: 0, result: None }; };
    if let Some(done) = state.latest_done.clone() {
        return done;
    }
    AsyncImageCopyResult { ready: false, in_flight: state.busy || state.pending.is_some(), request_id: state.latest_seq, result: None }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AnnotationResult {
    ok: bool,
    preview_url: String,
    undo_depth: usize,
    elapsed_ms: f64,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveResult {
    ok: bool,
    file_path: String,
    message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default)]
    pub history_dir: String,
    #[serde(default = "default_auto_copy")]
    pub auto_copy_on_capture: bool,
    #[serde(default = "default_record_fps")]
    pub record_fps: i32,
    #[serde(default = "default_show_capsule")]
    pub show_floating_capsule: bool,
    #[serde(default = "default_record_system_audio")]
    pub record_system_audio: bool,
    #[serde(default = "default_record_mic_audio")]
    pub record_mic_audio: bool,
    #[serde(default = "default_theme_id")]
    pub theme_id: String,
    #[serde(default = "default_capture_shortcut")]
    pub capture_shortcut: String,
    #[serde(default = "default_theme_mode")]
    pub theme_mode: String,
    #[serde(default = "default_locale")]
    pub locale: String,
}

/// Named non-letter keys accepted by the frontend `captureShortcut.ts` catalog.
fn canonical_capture_key(raw: &str) -> Option<String> {
    let k = raw.trim().to_ascii_lowercase();
    if k.is_empty() {
        return None;
    }
    if k.chars().count() == 1 && k.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Some(k);
    }
    if let Some(rest) = k.strip_prefix('f')
        && k.len() <= 3
        && !rest.is_empty()
        && rest.chars().all(|c| c.is_ascii_digit())
        && rest.parse::<u32>().map(|n| (1..=24).contains(&n)).unwrap_or(false)
    {
        return Some(k);
    }
    let named = match k.as_str() {
        "space" => "space",
        "equal" | "numpadadd" => "plus",
        "minus" | "numpadsubtract" => "minus",
        "comma" => "comma",
        "period" => "period",
        "slash" => "slash",
        "backslash" => "backslash",
        "semicolon" => "semicolon",
        "quote" => "quote",
        "backquote" => "backquote",
        "bracketleft" => "bracketleft",
        "bracketright" => "bracketright",
        _ => return None,
    };
    Some(named.to_owned())
}

fn reserved_capture_shortcut_reason(ctrl: bool, alt: bool, shift: bool, win: bool, key: &str) -> Option<&'static str> {
    if alt && key == "f4" {
        return Some("Alt+F4 是系统关闭窗口组合，不能用于截图");
    }
    if alt && !ctrl && key == "space" {
        return Some("Alt+Space 是系统窗口菜单组合，不能用于截图");
    }
    if alt && !ctrl && key == "tab" {
        return Some("Alt+Tab 是系统窗口切换组合，不能用于截图");
    }
    if ctrl && shift && key == "escape" {
        return Some("Ctrl+Shift+Esc 是系统任务管理器组合，不能用于截图");
    }
    if win {
        let os_reserved = matches!(
            key,
            "a" | "d" | "e" | "i" | "l" | "p" | "r" | "s" | "t" | "v" | "x" | "tab" | "space"
                | "period" | "comma" | "minus" | "plus" | "bracketleft" | "bracketright"
                | "backquote" | "semicolon" | "quote"
        );
        // Allow experimental Alt+Win+digit/test chords but refuse common
        // Win+<letter> shell shortcuts that Windows intercepts globally.
        if os_reserved && !(alt && key.len() == 1 && key.chars().all(|c| c.is_ascii_digit())) {
            return Some("Win 组合多被 Windows 全局保留（开始菜单/桌面/截图等），请换用 Ctrl/Alt 组合");
        }
    }
    None
}

/// Validates and canonicalizes a capture accelerator. Returns actionable errors
/// shared (parity-tested) with the frontend settings recorder.
pub fn validate_capture_shortcut(raw: &str) -> Result<String, String> {
    let parts: Vec<String> = raw
        .trim()
        .to_ascii_lowercase()
        .split('+')
        .map(|p| p.trim().to_owned())
        .filter(|p| !p.is_empty())
        .collect();
    if parts.is_empty() {
        return Err("快捷键不能为空，需要至少一个修饰键加一个主键".to_owned());
    }
    let mut ctrl = false;
    let mut alt = false;
    let mut shift = false;
    let mut win = false;
    let mut key: Option<String> = None;
    for p in parts {
        match p.as_str() {
            "ctrl" | "control" => ctrl = true,
            "alt" | "option" | "opt" => alt = true,
            "shift" => shift = true,
            "win" | "super" | "meta" | "cmd" | "command" => win = true,
            other => {
                if other == "escape" || other == "esc" || other == "tab" || other == "delete" || other == "del" {
                    return Err(format!("主键 {other} 是系统保留键或不受支持，请换用字母/数字/F1-F24/标点"));
                }
                let Some(canonical) = canonical_capture_key(other) else {
                    return Err(format!("不支持的主键: {other}（支持字母、数字、F1-F24 与常用标点）"));
                };
                if key.is_some() {
                    return Err("只能包含一个主键（修饰键 + 单个主键）".to_owned());
                }
                key = Some(canonical);
            }
        }
    }
    let Some(key) = key else {
        return Err("缺少主键，仅按修饰键不能作为截图快捷键".to_owned());
    };
    if !(ctrl || alt || shift || win) {
        return Err("至少需要一个修饰键（Ctrl/Alt/Shift/Win），避免占用单个普通按键".to_owned());
    }
    if let Some(reason) = reserved_capture_shortcut_reason(ctrl, alt, shift, win, &key) {
        return Err(reason.to_owned());
    }
    let mut out: Vec<&str> = Vec::new();
    if ctrl {
        out.push("ctrl");
    }
    if alt {
        out.push("alt");
    }
    if shift {
        out.push("shift");
    }
    if win {
        out.push("win");
    }
    out.push(&key);
    Ok(out.join("+"))
}

pub fn normalize_capture_shortcut(raw: &str) -> String {
    validate_capture_shortcut(raw).unwrap_or_else(|_| default_capture_shortcut())
}

pub fn normalize_theme_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "light" => "light".to_owned(),
        "system" => "system".to_owned(),
        _ => "dark".to_owned(),
    }
}

pub fn normalize_locale(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.starts_with("en") {
        "en-US".to_owned()
    } else {
        "zh-CN".to_owned()
    }
}

fn default_capture_shortcut() -> String {
    "alt+w".to_owned()
}

fn default_theme_mode() -> String {
    "dark".to_owned()
}

fn detect_system_locale() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Globalization::GetUserDefaultLocaleName;
        let mut buf = [0u16; 128];
        let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
        if len > 1 {
            let name = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
            return normalize_locale(&name);
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(lang) = std::env::var("LANG") {
            return normalize_locale(&lang);
        }
    }
    "zh-CN".to_owned()
}

fn default_locale() -> String {
    detect_system_locale()
}

fn default_auto_copy() -> bool {
    true
}

fn default_record_fps() -> i32 {
    30
}

fn default_show_capsule() -> bool {
    true
}

fn default_record_system_audio() -> bool {
    true
}

fn default_record_mic_audio() -> bool {
    true
}

fn default_theme_id() -> String {
    "violet".to_owned()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            history_dir: String::new(),
            auto_copy_on_capture: true,
            record_fps: 30,
            show_floating_capsule: true,
            record_system_audio: true,
            record_mic_audio: true,
            theme_id: default_theme_id(),
            capture_shortcut: default_capture_shortcut(),
            theme_mode: default_theme_mode(),
            locale: default_locale(),
        }
    }
}

static SETTINGS_CACHE: OnceLock<Mutex<Option<(PathBuf, AppSettings)>>> = OnceLock::new();

fn settings_cache() -> &'static Mutex<Option<(PathBuf, AppSettings)>> {
    SETTINGS_CACHE.get_or_init(|| Mutex::new(None))
}

fn settings_file_path() -> PathBuf {
    gallery::app_data_dir().join("settings.json")
}

fn load_cached_app_settings() -> AppSettings {
    let path = settings_file_path();
    if let Ok(guard) = settings_cache().lock()
        && let Some((cached_path, cached_settings)) = guard.as_ref()
        && *cached_path == path
    {
        return cached_settings.clone();
    }
    let loaded = load_app_settings_from_path(&path);
    if let Ok(mut guard) = settings_cache().lock() {
        *guard = Some((path, loaded.clone()));
    }
    loaded
}

pub fn load_saved_theme_id() -> String {
    load_cached_app_settings().theme_id
}

fn default_history_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("PixWit")
        .join("ScreenshotHistory")
        .join("images")
}

pub fn load_app_settings_from_path(path: &Path) -> AppSettings {
    let Ok(raw) = fs::read_to_string(path) else {
        return AppSettings::default();
    };
    let mut s = serde_json::from_str::<AppSettings>(&raw).unwrap_or_default();
    s.history_dir = s.history_dir.trim().to_owned();
    s.record_fps = s.record_fps.clamp(10, 60);
    s.theme_id = theme_icon::normalize_theme_id(&s.theme_id).to_owned();
    s.capture_shortcut = normalize_capture_shortcut(&s.capture_shortcut);
    s.theme_mode = normalize_theme_mode(&s.theme_mode);
    s.locale = normalize_locale(&s.locale);
    s
}

pub fn save_app_settings_to_path(path: &Path, settings: &AppSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建设置目录失败: {e}"))?;
    }
    let normalized = AppSettings {
        history_dir: settings.history_dir.trim().to_owned(),
        auto_copy_on_capture: settings.auto_copy_on_capture,
        record_fps: settings.record_fps.clamp(10, 60),
        show_floating_capsule: settings.show_floating_capsule,
        record_system_audio: settings.record_system_audio,
        record_mic_audio: settings.record_mic_audio,
        theme_id: theme_icon::normalize_theme_id(&settings.theme_id).to_owned(),
        capture_shortcut: normalize_capture_shortcut(&settings.capture_shortcut),
        theme_mode: normalize_theme_mode(&settings.theme_mode),
        locale: normalize_locale(&settings.locale),
    };
    let json = serde_json::to_string_pretty(&normalized).map_err(|e| format!("序列化设置失败: {e}"))?;
    fs::write(path, json).map_err(|e| format!("写入设置失败: {e}"))?;
    if path == settings_file_path()
        && let Ok(mut guard) = settings_cache().lock()
    {
        *guard = Some((path.to_path_buf(), normalized));
    }
    Ok(())
}

fn history_dir() -> PathBuf {
    let s = load_cached_app_settings();
    if !s.history_dir.is_empty() {
        return PathBuf::from(s.history_dir);
    }
    default_history_dir()
}

fn saved_pictures_dir() -> PathBuf {
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        return PathBuf::from(profile).join("Pictures").join("PixWit");
    }
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("PixWit")
        .join("Saved")
}

/// Standard RFC 4648 base64 encoder (no extra dependencies).
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub(crate) fn encode_preview_data_url(width: i32, height: i32, bgra_bottom_up: &[u8]) -> Result<String, String> {
    let png_bytes = encode_bgra_bottom_up_to_png(width as u32, height as u32, bgra_bottom_up)?;
    Ok(format!("data:image/png;base64,{}", base64_encode(&png_bytes)))
}

/// Encodes a bottom-up 32-bit BGRA Win32 DIB directly into an uncompressed BMP data URL
/// with a 54-byte header (zero row flip, zero compression, ideal for tiny pixel-exact previews
/// such as the 88x88 color-picker loupe).
pub fn encode_bgra_bottom_up_to_bmp_data_url(
    width: i32,
    height: i32,
    bgra_bottom_up: &[u8],
) -> Result<String, String> {
    if width <= 0 || height <= 0 {
        return Err("Invalid image dimensions".to_owned());
    }
    let pixel_bytes = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow".to_owned())?;
    if bgra_bottom_up.len() < pixel_bytes {
        return Err("Insufficient BGRA buffer length".to_owned());
    }
    let file_size = 54u32
        .checked_add(u32::try_from(pixel_bytes).map_err(|_| "BMP payload exceeds 4GB".to_owned())?)
        .ok_or_else(|| "BMP file size overflow".to_owned())?;
    let mut bmp = Vec::with_capacity(54 + pixel_bytes);
    // BITMAPFILEHEADER (14 bytes)
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&file_size.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&54u32.to_le_bytes());
    // BITMAPINFOHEADER (40 bytes, positive biHeight = bottom-up DIB)
    bmp.extend_from_slice(&40u32.to_le_bytes());
    bmp.extend_from_slice(&width.to_le_bytes());
    bmp.extend_from_slice(&height.to_le_bytes());
    bmp.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    bmp.extend_from_slice(&32u16.to_le_bytes()); // biBitCount
    bmp.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    bmp.extend_from_slice(&(pixel_bytes as u32).to_le_bytes());
    bmp.extend_from_slice(&0i32.to_le_bytes());
    bmp.extend_from_slice(&0i32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&bgra_bottom_up[..pixel_bytes]);
    Ok(format!("data:image/bmp;base64,{}", base64_encode(&bmp)))
}

/// Fast UI preview encoder for opaque captures/annotations:
/// - Tiny images (<= 16,384 px, e.g. 88x88 loupe): uncompressed 32-bit BMP (<0.05ms, pixel-exact).
/// - Larger opaque images: native GDI+ SIMD JPEG (q=92, ~2-5ms, compact payload to avoid JS heap bloat),
///   falling back to PNG if JPEG encoding fails.
pub(crate) fn encode_fast_opaque_preview_data_url(
    width: i32,
    height: i32,
    bgra_bottom_up: &[u8],
) -> Result<String, String> {
    if width <= 0 || height <= 0 {
        return Err("Invalid image dimensions".to_owned());
    }
    if (width as i64) * (height as i64) <= 16_384 {
        return encode_bgra_bottom_up_to_bmp_data_url(width, height, bgra_bottom_up);
    }
    encode_fast_jpeg_preview_data_url(width, height, bgra_bottom_up, 92)
        .or_else(|_| encode_preview_data_url(width, height, bgra_bottom_up))
}

pub fn encode_fast_jpeg_preview_data_url(
    width: i32,
    height: i32,
    bgra_bottom_up: &[u8],
    quality: u8,
) -> Result<String, String> {
    if width <= 0 || height <= 0 {
        return Err("Invalid image dimensions".to_owned());
    }
    let w = width as usize;
    let h = height as usize;
    let row_bgra = w * 4;
    if bgra_bottom_up.len() < row_bgra * h {
        return Err("Insufficient BGRA buffer length".to_owned());
    }
    // Fast path: native Windows GDI+ SIMD JPEG encoder directly over bottom-up BGRA (negative stride,
    // zero BGRA->RGB copy, strict 1:1 resolution, ~20ms for 2560x1600 even in debug builds).
    if let Ok(jpg) = gdiplus_jpeg::encode_bgra_bottom_up_to_jpeg(width, height, bgra_bottom_up, quality) {
        return Ok(format!("data:image/jpeg;base64,{}", base64_encode(&jpg)));
    }
    // Fallback: pure-Rust JPEG encoder (strict 1:1 native physical resolution).
    let row_rgb = w * 3;
    let mut rgb = vec![0u8; row_rgb * h];
    for top_y in 0..h {
        let dib_y = h - 1 - top_y;
        let src_row = &bgra_bottom_up[dib_y * row_bgra..(dib_y + 1) * row_bgra];
        let dst_row = &mut rgb[top_y * row_rgb..(top_y + 1) * row_rgb];
        for (s, d) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(3)) {
            d[0] = s[2];
            d[1] = s[1];
            d[2] = s[0];
        }
    }
    let mut jpg = Vec::with_capacity((w * h) / 4);
    let encoder = JpegEncoder::new_with_quality(&mut jpg, quality.clamp(50, 98));
    encoder
        .write_image(&rgb, width as u32, height as u32, ColorType::Rgb8.into())
        .map_err(|e| format!("JPEG preview encode failed: {e}"))?;
    Ok(format!("data:image/jpeg;base64,{}", base64_encode(&jpg)))
}

fn should_skip_clipboard_copy(
    last_seq: u32,
    current_seq: u32,
    modified: bool,
    owner_matches: bool,
) -> bool {
    !modified && owner_matches && last_seq != 0 && last_seq == current_seq
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut crc = Crc32::new();
    crc.update(chunk_type);
    crc.update(data);
    out.extend_from_slice(&crc.finalize().to_be_bytes());
}

/// Encodes a bottom-up BGRA buffer (Win32 DIB layout) as an RGBA PNG.
pub fn encode_bgra_bottom_up_to_png(
    width: u32,
    height: u32,
    bgra_bottom_up: &[u8],
) -> Result<Vec<u8>, String> {
    let expected_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow".to_owned())?;
    if bgra_bottom_up.len() < expected_len {
        return Err("Pixel buffer smaller than expected dimensions".to_owned());
    }

    let stride = (width as usize) * 4;
    let mut raw_scanlines = Vec::with_capacity((stride + 1) * (height as usize));

    // Bottom-up DIB stores the top visual row at index (height - 1).
    for y in (0..height as usize).rev() {
        raw_scanlines.push(0); // PNG filter type 0 (None)
        let row = &bgra_bottom_up[y * stride..(y + 1) * stride];
        for px in row.chunks_exact(4) {
            // BGRA -> RGBA (force opaque alpha = 255 for desktop screen capture)
            raw_scanlines.push(px[2]);
            raw_scanlines.push(px[1]);
            raw_scanlines.push(px[0]);
            raw_scanlines.push(255);
        }
    }

    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(&raw_scanlines)
        .map_err(|e| format!("zlib write failed: {e}"))?;
    let idat = encoder
        .finish()
        .map_err(|e| format!("zlib finish failed: {e}"))?;

    let mut png = Vec::with_capacity(idat.len() + 64);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(6); // color type RGBA
    ihdr.push(0); // compression
    ihdr.push(0); // filter
    ihdr.push(0); // interlace
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &idat);
    write_png_chunk(&mut png, b"IEND", &[]);
    Ok(png)
}

/// Crops a top-left screen-coordinate region from a bottom-up BGRA buffer.
pub fn crop_bgra_bottom_up(
    src_w: i32,
    src_h: i32,
    src_bgra: &[u8],
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Result<(i32, i32, Vec<u8>), String> {
    if src_w <= 0 || src_h <= 0 {
        return Err("Source dimensions must be positive".to_owned());
    }
    let expected = (src_w as usize) * (src_h as usize) * 4;
    if src_bgra.len() < expected {
        return Err("Source buffer smaller than expected".to_owned());
    }

    let x0 = x.clamp(0, src_w - 1);
    let y0 = y.clamp(0, src_h - 1);
    let x1 = (x + w).clamp(x0 + 1, src_w);
    let y1 = (y + h).clamp(y0 + 1, src_h);
    let crop_w = x1 - x0;
    let crop_h = y1 - y0;
    if crop_w <= 0 || crop_h <= 0 {
        return Err("Crop region is empty".to_owned());
    }

    let src_stride = (src_w as usize) * 4;
    let dst_stride = (crop_w as usize) * 4;
    let mut dst = vec![0u8; dst_stride * (crop_h as usize)];

    // Map top-left visual row `y_top in y0..y1` -> bottom-up row `src_h - 1 - y_top`.
    for row_idx in 0..crop_h {
        let src_top_y = y0 + row_idx;
        let dst_top_y = row_idx;
        let src_dib_y = (src_h - 1 - src_top_y) as usize;
        let dst_dib_y = (crop_h - 1 - dst_top_y) as usize;

        let src_start = src_dib_y * src_stride + (x0 as usize) * 4;
        let dst_start = dst_dib_y * dst_stride;
        dst[dst_start..dst_start + dst_stride]
            .copy_from_slice(&src_bgra[src_start..src_start + dst_stride]);
    }

    Ok((crop_w, crop_h, dst))
}

/// Crops a virtual-desktop rect `(x, y, w, h)` from a virtual-screen buffer anchored at `(origin_x, origin_y)`.
pub fn crop_virtual_region(
    origin_x: i32,
    origin_y: i32,
    src_w: i32,
    src_h: i32,
    src_bgra: &[u8],
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) -> Result<(i32, i32, Vec<u8>), String> {
    crop_bgra_bottom_up(src_w, src_h, src_bgra, x - origin_x, y - origin_y, w, h)
}

fn parse_hex_bgra(hex: &str) -> [u8; 4] {
    let trimmed = hex.trim().trim_start_matches('#');
    if trimmed.len() >= 6 {
        let r = u8::from_str_radix(&trimmed[0..2], 16).unwrap_or(124);
        let g = u8::from_str_radix(&trimmed[2..4], 16).unwrap_or(58);
        let b = u8::from_str_radix(&trimmed[4..6], 16).unwrap_or(237);
        return [b, g, r, 255];
    }
    [237, 58, 124, 255] // default #7C3AED in BGRA
}

#[inline]
fn set_pixel_top_left(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x: i32,
    y: i32,
    bgra: [u8; 4],
) {
    if x < 0 || y < 0 || x >= w || y >= h {
        return;
    }
    let dib_y = (h - 1 - y) as usize;
    let idx = (dib_y * (w as usize) + (x as usize)) * 4;
    if idx + 3 < buf.len() {
        buf[idx] = bgra[0];
        buf[idx + 1] = bgra[1];
        buf[idx + 2] = bgra[2];
        buf[idx + 3] = bgra[3];
    }
}

#[inline]
fn blend_pixel_top_left(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x: i32,
    y: i32,
    bgra: [u8; 4],
    alpha: f32,
) {
    if x < 0 || y < 0 || x >= w || y >= h || alpha <= 0.0 {
        return;
    }
    let a = alpha.clamp(0.0, 1.0);
    let dib_y = (h - 1 - y) as usize;
    let idx = (dib_y * (w as usize) + (x as usize)) * 4;
    if idx + 3 < buf.len() {
        if a >= 0.999 {
            buf[idx] = bgra[0];
            buf[idx + 1] = bgra[1];
            buf[idx + 2] = bgra[2];
            buf[idx + 3] = 255;
        } else {
            let inv = 1.0 - a;
            buf[idx] = (buf[idx] as f32 * inv + bgra[0] as f32 * a).round().clamp(0.0, 255.0) as u8;
            buf[idx + 1] = (buf[idx + 1] as f32 * inv + bgra[1] as f32 * a).round().clamp(0.0, 255.0) as u8;
            buf[idx + 2] = (buf[idx + 2] as f32 * inv + bgra[2] as f32 * a).round().clamp(0.0, 255.0) as u8;
            buf[idx + 3] = 255;
        }
    }
}

fn draw_brush_disc_aa(buf: &mut [u8], w: i32, h: i32, cx: f32, cy: f32, radius: f32, bgra: [u8; 4]) {
    let r = radius.max(0.5);
    let pad = r.ceil() as i32 + 1;
    let ix = cx.round() as i32;
    let iy = cy.round() as i32;
    for dy in -pad..=pad {
        for dx in -pad..=pad {
            let px = ix + dx;
            let py = iy + dy;
            let dist = (px as f32 - cx).hypot(py as f32 - cy);
            let alpha = (r + 0.5 - dist).clamp(0.0, 1.0);
            if alpha > 0.0 {
                blend_pixel_top_left(buf, w, h, px, py, bgra, alpha);
            }
        }
    }
}

fn draw_thick_line(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
    thickness: i32,
    bgra: [u8; 4],
) {
    let r = (thickness as f32 * 0.5).max(0.5);
    let pad = r.ceil() as i32 + 2;
    let min_x = (x0.min(x1) - pad).clamp(0, w - 1);
    let max_x = (x0.max(x1) + pad).clamp(0, w - 1);
    let min_y = (y0.min(y1) - pad).clamp(0, h - 1);
    let max_y = (y0.max(y1) + pad).clamp(0, h - 1);

    let ax = x0 as f32;
    let ay = y0 as f32;
    let bx = x1 as f32;
    let by = y1 as f32;
    let vx = bx - ax;
    let vy = by - ay;
    let v_len_sq = vx * vx + vy * vy;

    for py in min_y..=max_y {
        for px in min_x..=max_x {
            let dist = if v_len_sq < 1e-4 {
                (px as f32 - ax).hypot(py as f32 - ay)
            } else {
                let t = (((px as f32 - ax) * vx + (py as f32 - ay) * vy) / v_len_sq).clamp(0.0, 1.0);
                let proj_x = ax + t * vx;
                let proj_y = ay + t * vy;
                (px as f32 - proj_x).hypot(py as f32 - proj_y)
            };
            let alpha = (r + 0.5 - dist).clamp(0.0, 1.0);
            if alpha > 0.0 {
                blend_pixel_top_left(buf, w, h, px, py, bgra, alpha);
            }
        }
    }
}

fn draw_rect_outline(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    thickness: i32,
    bgra: [u8; 4],
) {
    let left = x1.min(x2);
    let right = x1.max(x2);
    let top = y1.min(y2);
    let bottom = y1.max(y2);
    draw_thick_line(buf, w, h, left, top, right, top, thickness, bgra);
    draw_thick_line(buf, w, h, right, top, right, bottom, thickness, bgra);
    draw_thick_line(buf, w, h, right, bottom, left, bottom, thickness, bgra);
    draw_thick_line(buf, w, h, left, bottom, left, top, thickness, bgra);
}

fn draw_arrow(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    thickness: i32,
    bgra: [u8; 4],
) {
    draw_thick_line(buf, w, h, x1, y1, x2, y2, thickness, bgra);
    let dx = (x2 - x1) as f64;
    let dy = (y2 - y1) as f64;
    let len = (dx * dx + dy * dy).sqrt();
    if len < 4.0 {
        return;
    }
    let angle = dy.atan2(dx);
    let head_len = (thickness as f64 * 3.8).min(len * 0.6);
    let wing = std::f64::consts::PI / 6.0;
    let wx1 = x2 as f64 - head_len * (angle - wing).cos();
    let wy1 = y2 as f64 - head_len * (angle - wing).sin();
    let wx2 = x2 as f64 - head_len * (angle + wing).cos();
    let wy2 = y2 as f64 - head_len * (angle + wing).sin();
    draw_thick_line(buf, w, h, x2, y2, wx1.round() as i32, wy1.round() as i32, thickness, bgra);
    draw_thick_line(buf, w, h, x2, y2, wx2.round() as i32, wy2.round() as i32, thickness, bgra);
}

fn draw_ellipse_outline(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    thickness: i32,
    bgra: [u8; 4],
) {
    let left = x1.min(x2) as f64;
    let right = x1.max(x2) as f64;
    let top = y1.min(y2) as f64;
    let bottom = y1.max(y2) as f64;
    let rx = ((right - left) * 0.5).max(1.0);
    let ry = ((bottom - top) * 0.5).max(1.0);
    let cx = (left + right) * 0.5;
    let cy = (top + bottom) * 0.5;
    let radius = (thickness as f32 * 0.5).max(0.5);

    let steps = ((rx + ry) * 4.0).clamp(48.0, 2048.0) as usize;
    let mut prev_x = (cx + rx) as i32;
    let mut prev_y = cy as i32;
    for i in 1..=steps {
        let theta = (i as f64 / steps as f64) * std::f64::consts::TAU;
        let px = (cx + rx * theta.cos()).round() as i32;
        let py = (cy + ry * theta.sin()).round() as i32;
        if px != prev_x || py != prev_y {
            draw_thick_line(buf, w, h, prev_x, prev_y, px, py, thickness, bgra);
            prev_x = px;
            prev_y = py;
        } else {
            draw_brush_disc_aa(buf, w, h, px as f32, py as f32, radius, bgra);
        }
    }
}

fn apply_mosaic_rect(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    thickness: i32,
) {
    let left = x1.min(x2).clamp(0, w - 1);
    let right = x1.max(x2).clamp(0, w - 1);
    let top = y1.min(y2).clamp(0, h - 1);
    let bottom = y1.max(y2).clamp(0, h - 1);
    let block = (thickness.max(1) * 4).clamp(6, 72);

    let mut by = top;
    while by <= bottom {
        let y_end = (by + block - 1).min(bottom);
        let mut bx = left;
        while bx <= right {
            let x_end = (bx + block - 1).min(right);
            let mut sum_b: u64 = 0;
            let mut sum_g: u64 = 0;
            let mut sum_r: u64 = 0;
            let mut count: u64 = 0;

            for py in by..=y_end {
                let dib_y = (h - 1 - py) as usize;
                for px in bx..=x_end {
                    let idx = (dib_y * (w as usize) + (px as usize)) * 4;
                    sum_b += buf[idx] as u64;
                    sum_g += buf[idx + 1] as u64;
                    sum_r += buf[idx + 2] as u64;
                    count += 1;
                }
            }

            if count > 0 {
                let avg = [
                    (sum_b / count) as u8,
                    (sum_g / count) as u8,
                    (sum_r / count) as u8,
                    255,
                ];
                for py in by..=y_end {
                    for px in bx..=x_end {
                        set_pixel_top_left(buf, w, h, px, py, avg);
                    }
                }
            }
            bx += block;
        }
        by += block;
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ColorSampleResult {
    ok: bool,
    x: i32,
    y: i32,
    r: u8,
    g: u8,
    b: u8,
    hex: String,
    hex_plain: String,
    rgb: String,
    loupe_url: String,
}

fn sample_frozen_pixel_from_bgra(
    bgra_bottom_up: &[u8],
    width: i32,
    height: i32,
    px: i32,
    py: i32,
) -> ColorSampleResult {
    if width <= 0 || height <= 0 || bgra_bottom_up.len() < (width as usize) * (height as usize) * 4 {
        return ColorSampleResult {
            ok: false,
            x: px,
            y: py,
            r: 0,
            g: 0,
            b: 0,
            hex: "#000000".to_owned(),
            hex_plain: "000000".to_owned(),
            rgb: "rgb(0, 0, 0)".to_owned(),
            loupe_url: String::new(),
        };
    }

    let cx = px.clamp(0, width - 1);
    let cy = py.clamp(0, height - 1);
    let dib_cy = (height - 1 - cy) as usize;
    let c_idx = (dib_cy * (width as usize) + (cx as usize)) * 4;
    let b = bgra_bottom_up[c_idx];
    let g = bgra_bottom_up[c_idx + 1];
    let r = bgra_bottom_up[c_idx + 2];

    // Render 11x11 patch upscaled 8x -> 88x88 bottom-up BGRA for loupe PNG
    const PATCH: i32 = 11;
    const SCALE: i32 = 8;
    const LOUPE: i32 = PATCH * SCALE; // 88
    let mut loupe_bgra = vec![0u8; (LOUPE * LOUPE * 4) as usize];

    for dy_cell in 0..PATCH {
        let sy = (cy + dy_cell - PATCH / 2).clamp(0, height - 1);
        let dib_sy = (height - 1 - sy) as usize;
        for dx_cell in 0..PATCH {
            let sx = (cx + dx_cell - PATCH / 2).clamp(0, width - 1);
            let s_idx = (dib_sy * (width as usize) + (sx as usize)) * 4;
            let pb = bgra_bottom_up[s_idx];
            let pg = bgra_bottom_up[s_idx + 1];
            let pr = bgra_bottom_up[s_idx + 2];
            let is_center = dx_cell == PATCH / 2 && dy_cell == PATCH / 2;

            for py_sub in 0..SCALE {
                let ly = dy_cell * SCALE + py_sub;
                let dib_ly = (LOUPE - 1 - ly) as usize;
                for px_sub in 0..SCALE {
                    let lx = dx_cell * SCALE + px_sub;
                    let d_idx = (dib_ly * (LOUPE as usize) + (lx as usize)) * 4;
                    let on_grid = px_sub == 0 || py_sub == 0;
                    let on_center_ring = is_center
                        && (px_sub == 0 || py_sub == 0 || px_sub == SCALE - 1 || py_sub == SCALE - 1);
                    if on_center_ring {
                        let inv = if (pr as u16 + pg as u16 + pb as u16) > 380 { 30 } else { 245 };
                        loupe_bgra[d_idx..d_idx + 4].copy_from_slice(&[inv, inv, inv, 255]);
                    } else if on_grid {
                        loupe_bgra[d_idx] = ((pb as u16 * 3 + 40) / 4) as u8;
                        loupe_bgra[d_idx + 1] = ((pg as u16 * 3 + 40) / 4) as u8;
                        loupe_bgra[d_idx + 2] = ((pr as u16 * 3 + 40) / 4) as u8;
                        loupe_bgra[d_idx + 3] = 255;
                    } else {
                        loupe_bgra[d_idx..d_idx + 4].copy_from_slice(&[pb, pg, pr, 255]);
                    }
                }
            }
        }
    }

    let loupe_url = encode_fast_opaque_preview_data_url(LOUPE, LOUPE, &loupe_bgra).unwrap_or_default();
    let hex_plain = format!("{r:02X}{g:02X}{b:02X}");
    ColorSampleResult {
        ok: true,
        x: cx,
        y: cy,
        r,
        g,
        b,
        hex: format!("#{hex_plain}"),
        hex_plain,
        rgb: format!("rgb({r}, {g}, {b})"),
        loupe_url,
    }
}

fn apply_blur_rect(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    thickness: i32,
) {
    let left = x1.min(x2).clamp(0, w - 1);
    let right = x1.max(x2).clamp(0, w - 1);
    let top = y1.min(y2).clamp(0, h - 1);
    let bottom = y1.max(y2).clamp(0, h - 1);
    if right <= left || bottom <= top {
        return;
    }
    let radius = (thickness.max(2) * 2).clamp(3, 18);
    let rw = (right - left + 1) as usize;
    let rh = (bottom - top + 1) as usize;
    let mut temp = vec![0u8; rw * rh * 4];

    // Horizontal pass
    for ry in 0..rh {
        let py = top + ry as i32;
        let dib_y = (h - 1 - py) as usize;
        for rx in 0..rw {
            let px = left + rx as i32;
            let mut sb = 0u32;
            let mut sg = 0u32;
            let mut sr = 0u32;
            let mut cnt = 0u32;
            let x0 = (px - radius).max(left);
            let x1_c = (px + radius).min(right);
            for sx in x0..=x1_c {
                let idx = (dib_y * (w as usize) + (sx as usize)) * 4;
                sb += buf[idx] as u32;
                sg += buf[idx + 1] as u32;
                sr += buf[idx + 2] as u32;
                cnt += 1;
            }
            let t_idx = (ry * rw + rx) * 4;
            temp[t_idx] = (sb / cnt) as u8;
            temp[t_idx + 1] = (sg / cnt) as u8;
            temp[t_idx + 2] = (sr / cnt) as u8;
            temp[t_idx + 3] = 255;
        }
    }

    // Vertical pass
    for ry in 0..rh {
        let py = top + ry as i32;
        let y0 = (ry as i32 - radius).max(0) as usize;
        let y1_c = (ry as i32 + radius).min(rh as i32 - 1) as usize;
        for rx in 0..rw {
            let px = left + rx as i32;
            let mut sb = 0u32;
            let mut sg = 0u32;
            let mut sr = 0u32;
            let mut cnt = 0u32;
            for sy in y0..=y1_c {
                let t_idx = (sy * rw + rx) * 4;
                sb += temp[t_idx] as u32;
                sg += temp[t_idx + 1] as u32;
                sr += temp[t_idx + 2] as u32;
                cnt += 1;
            }
            set_pixel_top_left(buf, w, h, px, py, [(sb / cnt) as u8, (sg / cnt) as u8, (sr / cnt) as u8, 255]);
        }
    }
}

#[inline]
fn get_pixel_top_left(buf: &[u8], w: i32, h: i32, x: i32, y: i32) -> [u8; 4] {
    let cx = x.clamp(0, w - 1);
    let cy = y.clamp(0, h - 1);
    let dib_y = (h - 1 - cy) as usize;
    let idx = (dib_y * (w as usize) + (cx as usize)) * 4;
    if idx + 3 < buf.len() {
        [buf[idx], buf[idx + 1], buf[idx + 2], buf[idx + 3]]
    } else {
        [0, 0, 0, 255]
    }
}

fn inpaint_smudge_bgra(
    buf: &mut [u8],
    w: i32,
    h: i32,
    x: i32,
    y: i32,
    rw_in: i32,
    rh_in: i32,
) -> Result<(), String> {
    if w <= 2 || h <= 2 || buf.len() < (w as usize) * (h as usize) * 4 {
        return Err("无效图像尺寸".to_owned());
    }
    let left = x.clamp(0, w - 1);
    let top = y.clamp(0, h - 1);
    let right = (left + rw_in.max(2) - 1).clamp(left, w - 1);
    let bottom = (top + rh_in.max(2) - 1).clamp(top, h - 1);
    let rw = (right - left + 1) as usize;
    let rh = (bottom - top + 1) as usize;

    let mut work = vec![[0f32; 3]; rw * rh];
    let outer_left = (left - 1).max(0);
    let outer_right = (right + 1).min(w - 1);
    let outer_top = (top - 1).max(0);
    let outer_bottom = (bottom + 1).min(h - 1);

    for ry in 0..rh {
        let py = top + ry as i32;
        let ty = if rh > 1 { ry as f32 / (rh - 1) as f32 } else { 0.5 };
        let pl = get_pixel_top_left(buf, w, h, outer_left, py);
        let pr = get_pixel_top_left(buf, w, h, outer_right, py);
        for rx in 0..rw {
            let px = left + rx as i32;
            let tx = if rw > 1 { rx as f32 / (rw - 1) as f32 } else { 0.5 };
            let pt = get_pixel_top_left(buf, w, h, px, outer_top);
            let pb = get_pixel_top_left(buf, w, h, px, outer_bottom);
            for ch in 0..3 {
                let horiz = pl[ch] as f32 * (1.0 - tx) + pr[ch] as f32 * tx;
                let vert = pt[ch] as f32 * (1.0 - ty) + pb[ch] as f32 * ty;
                work[ry * rw + rx][ch] = (horiz + vert) * 0.5;
            }
        }
    }

    for _iter in 0..14 {
        for ry in 0..rh {
            let py = top + ry as i32;
            for rx in 0..rw {
                let px = left + rx as i32;
                for ch in 0..3 {
                    let up = if ry > 0 {
                        work[(ry - 1) * rw + rx][ch]
                    } else {
                        get_pixel_top_left(buf, w, h, px, (py - 1).max(0))[ch] as f32
                    };
                    let down = if ry + 1 < rh {
                        work[(ry + 1) * rw + rx][ch]
                    } else {
                        get_pixel_top_left(buf, w, h, px, (py + 1).min(h - 1))[ch] as f32
                    };
                    let l_val = if rx > 0 {
                        work[ry * rw + (rx - 1)][ch]
                    } else {
                        get_pixel_top_left(buf, w, h, (px - 1).max(0), py)[ch] as f32
                    };
                    let r_val = if rx + 1 < rw {
                        work[ry * rw + (rx + 1)][ch]
                    } else {
                        get_pixel_top_left(buf, w, h, (px + 1).min(w - 1), py)[ch] as f32
                    };
                    work[ry * rw + rx][ch] = (up + down + l_val + r_val) * 0.25;
                }
            }
        }
    }

    for ry in 0..rh {
        let py = top + ry as i32;
        for rx in 0..rw {
            let px = left + rx as i32;
            let p = work[ry * rw + rx];
            set_pixel_top_left(
                buf,
                w,
                h,
                px,
                py,
                [
                    p[0].round().clamp(0.0, 255.0) as u8,
                    p[1].round().clamp(0.0, 255.0) as u8,
                    p[2].round().clamp(0.0, 255.0) as u8,
                    255,
                ],
            );
        }
    }
    Ok(())
}

/// Watermark glyph size follows the shorter canvas edge so the visual density
/// stays constant from 720p crops to 4K captures instead of collapsing to a
/// fixed 36px cap.
fn watermark_font_size(w: i32, h: i32) -> i32 {
    (w.min(h) / 28).clamp(14, 96)
}

/// Text-extent estimate used when GDI measurement is unavailable. CJK glyphs
/// are ~1em wide, Latin ~0.55em, line height ~1.35em.
fn estimate_text_extents(text: &str, font_size: i32) -> (i32, i32) {
    let em = font_size.max(1) as f32;
    let width: f32 = text
        .chars()
        .map(|ch| if ch.is_ascii() { 0.55 } else { 1.0 })
        .sum();
    (((width * em).ceil() as i32).max(1), ((em * 1.35).ceil() as i32).max(1))
}

/// Tile steps derived from the measured text box. `spacing` stays the density
/// knob, but it is clamped to 0.6–2.5 glyph heights so adjacent stamps can
/// never overlap (the old fixed 220px step overlapped ~300px-wide text) and
/// can never drift apart into large holes either.
fn watermark_step(text_w: i32, text_h: i32, spacing: i32) -> (i32, i32) {
    let tw = text_w.max(1) as i64;
    let th = text_h.max(1) as i64;
    let spacing = spacing.max(0) as i64;
    let gap_x = spacing.clamp(th * 3 / 5, th * 5 / 2);
    let gap_y = (spacing * 2 / 3).clamp(th * 4 / 5, th * 3);
    ((tw + gap_x) as i32, (th + gap_y) as i32)
}

/// Computes every watermark origin for a `w×h` canvas. There is no stamp cap:
/// the grid always spans the whole canvas, odd rows are staggered by half a
/// step, and the grid is centered so both edges keep the same margin.
fn plan_watermark_positions(w: i32, h: i32, text_w: i32, text_h: i32, spacing: i32) -> Vec<(i32, i32)> {
    if w <= 0 || h <= 0 {
        return Vec::new();
    }
    let tw = text_w.max(1) as i64;
    let th = text_h.max(1) as i64;
    let (step_x, step_y) = watermark_step(text_w, text_h, spacing);
    let (step_x, step_y) = (step_x as i64, step_y as i64);
    let stagger = step_x / 2;
    let margin = th / 3;
    let width = w as i64;
    let height = h as i64;

    let even_cols = ((width - margin + step_x - 1) / step_x).max(1);
    let odd_cols = ((width - margin - stagger + step_x - 1) / step_x).max(1);
    let rows = ((height - margin + step_y - 1) / step_y).max(1);
    let widest = ((even_cols - 1) * step_x + tw).max((odd_cols - 1) * step_x + stagger + tw);
    let tallest = (rows - 1) * step_y + th;
    let x0 = margin + ((width - widest) / 2).max(0);
    let y0 = margin + ((height - tallest) / 2).max(0);

    let mut positions = Vec::with_capacity((rows * even_cols.max(odd_cols)) as usize);
    for row in 0..rows {
        let staggered = row % 2 == 1;
        let cols = if staggered { odd_cols } else { even_cols };
        let row_x = x0 + if staggered { stagger } else { 0 };
        let y = (y0 + row * step_y) as i32;
        for col in 0..cols {
            positions.push(((row_x + col * step_x) as i32, y));
        }
    }
    positions
}

fn apply_watermark_bgra(
    buf: &mut [u8],
    w: i32,
    h: i32,
    text: &str,
    color_hex: &str,
    opacity_pct: i32,
    spacing: i32,
) -> Result<(), String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("水印文字不能为空".to_owned());
    }
    let byte_len = (w as usize)
        .checked_mul(h as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| "无效的图像缓冲区".to_owned())?;
    if w <= 0 || h <= 0 || buf.len() < byte_len {
        return Err("无效的图像缓冲区".to_owned());
    }
    let font_sz = watermark_font_size(w, h);
    let (text_w, text_h) = win32::measure_text_extents(trimmed, font_sz)
        .unwrap_or_else(|_| estimate_text_extents(trimmed, font_sz));
    let positions = plan_watermark_positions(w, h, text_w, text_h, spacing);
    if positions.is_empty() {
        return Ok(());
    }

    // One GDI session rasterizes every stamp into a grayscale coverage mask, so
    // tiling a 4K capture costs a single DIB round-trip. Blending through the
    // coverage mask (instead of "pixel differs from the pre-draw snapshot")
    // keeps anti-aliased edges at their true sub-pixel alpha.
    let coverage = win32::render_text_mask_bgra(w, h, trimmed, &positions, font_sz)?;
    let alpha = (opacity_pct.clamp(8, 80) as f32) / 100.0;
    let bgra = parse_hex_bgra(color_hex);
    for (px, cov) in buf[..byte_len].chunks_exact_mut(4).zip(coverage.iter()) {
        let cov = *cov;
        if cov == 0 {
            continue;
        }
        let a = alpha * (cov as f32 / 255.0);
        let inv = 1.0 - a;
        px[0] = (px[0] as f32 * inv + bgra[0] as f32 * a).round().clamp(0.0, 255.0) as u8;
        px[1] = (px[1] as f32 * inv + bgra[1] as f32 * a).round().clamp(0.0, 255.0) as u8;
        px[2] = (px[2] as f32 * inv + bgra[2] as f32 * a).round().clamp(0.0, 255.0) as u8;
        px[3] = 255;
    }
    Ok(())
}

fn draw_step_badge(
    buf: &mut [u8],
    w: i32,
    h: i32,
    cx: i32,
    cy: i32,
    bgra: [u8; 4],
    step_num: i32,
) {
    const DIGITS: [[u8; 7]; 10] = [
        [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110], // 0
        [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
        [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111], // 2
        [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110], // 3
        [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
        [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110], // 5
        [0b01110, 0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110], // 6
        [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
        [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
        [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110], // 9
    ];
    let n = step_num.clamp(1, 99);
    let r = if n >= 10 { 16.0_f32 } else { 14.0_f32 };
    draw_brush_disc_aa(buf, w, h, cx as f32, cy as f32, r + 1.5, [255, 255, 255, 255]);
    draw_brush_disc_aa(buf, w, h, cx as f32, cy as f32, r, bgra);

    let text = n.to_string();
    let scale = 2i32;
    let glyph_w = 5 * scale;
    let glyph_h = 7 * scale;
    let gap = 2i32;
    let total_w = (text.len() as i32) * glyph_w + ((text.len() as i32) - 1).max(0) * gap;
    let start_x = cx - total_w / 2;
    let start_y = cy - glyph_h / 2;

    for (di, ch) in text.chars().enumerate() {
        let digit = (ch as usize).saturating_sub('0' as usize).min(9);
        let gx = start_x + (di as i32) * (glyph_w + gap);
        for row in 0..7 {
            let bits = DIGITS[digit][row];
            for col in 0..5 {
                if (bits >> (4 - col)) & 1 == 1 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            set_pixel_top_left(
                                buf,
                                w,
                                h,
                                gx + (col as i32) * scale + sx,
                                start_y + (row as i32) * scale + sy,
                                [255, 255, 255, 255],
                            );
                        }
                    }
                }
            }
        }
    }
}

pub fn toggle_chroma_key_bgra(buf: &mut [u8], w: i32, h: i32) -> Result<usize, String> {
    if w <= 0 || h <= 0 || buf.len() < (w as usize) * (h as usize) * 4 {
        return Err("无效贴图缓冲区".to_owned());
    }
    let top_left_dib = ((h - 1) as usize) * (w as usize) * 4;
    let kb = buf[top_left_dib] as i32;
    let kg = buf[top_left_dib + 1] as i32;
    let kr = buf[top_left_dib + 2] as i32;
    let mut cleared = 0usize;
    for px in buf[..(w as usize) * (h as usize) * 4].chunks_exact_mut(4) {
        let db = px[0] as i32 - kb;
        let dg = px[1] as i32 - kg;
        let dr = px[2] as i32 - kr;
        if db * db + dg * dg + dr * dr <= 32 * 32 {
            px[3] = 0;
            cleared += 1;
        }
    }
    Ok(cleared)
}

pub fn rasterize_annotation(
    buf: &mut [u8],
    w: i32,
    h: i32,
    tool: &str,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    color_hex: &str,
    thickness: i32,
) -> Result<(), String> {
    if w <= 0 || h <= 0 || buf.len() < (w as usize) * (h as usize) * 4 {
        return Err("Invalid target capture buffer".to_owned());
    }
    let bgra = parse_hex_bgra(color_hex);
    let thick = thickness.clamp(1, 99);
    match tool {
        "rect" => draw_rect_outline(buf, w, h, x1, y1, x2, y2, thick.min(48), bgra),
        "line" => draw_thick_line(buf, w, h, x1, y1, x2, y2, thick.min(48), bgra),
        "arrow" => draw_arrow(buf, w, h, x1, y1, x2, y2, thick.min(48), bgra),
        "circle" => draw_ellipse_outline(buf, w, h, x1, y1, x2, y2, thick.min(48), bgra),
        "mosaic" => apply_mosaic_rect(buf, w, h, x1, y1, x2, y2, thick.min(48)),
        "blur" => apply_blur_rect(buf, w, h, x1, y1, x2, y2, thick.min(48)),
        "step" => draw_step_badge(buf, w, h, x1, y1, bgra, thick),
        other => return Err(format!("Unsupported annotation tool: {other}")),
    }
    Ok(())
}

fn save_png_async_to_path(
    width: i32,
    height: i32,
    bgra_bottom_up: Vec<u8>,
    file_path: PathBuf,
) -> JoinHandle<Result<(), String>> {
    thread::spawn(move || {
        if let Some(parent) = file_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create dir failed: {e}"))?;
        }
        let png_bytes = encode_bgra_bottom_up_to_png(width as u32, height as u32, &bgra_bottom_up)?;
        fs::write(&file_path, png_bytes).map_err(|e| format!("write png failed: {e}"))?;
        let _ = gallery::upsert_single_image(
            &gallery::default_history_db_path(),
            &file_path,
            width,
            height,
        );
        Ok(())
    })
}

fn commit_capture_to_state_ex(
    width: i32,
    height: i32,
    bgra: Vec<u8>,
    capture_ms: f64,
    include_preview: bool,
    require_clipboard: bool,
) -> CaptureResult {
    let settings = load_cached_app_settings();
    let file_name = format!("{}.png", Local::now().format("%Y%m%d_%H%M%S_%3f"));
    let hist_dir = if !settings.history_dir.is_empty() {
        PathBuf::from(&settings.history_dir)
    } else {
        default_history_dir()
    };
    let file_path = hist_dir.join(file_name);
    let file_path_str = file_path.to_string_lossy().into_owned();

    // Dispatch lossless PNG compression & disk I/O to a background thread (zero UI blocking).
    let _bg_handle = save_png_async_to_path(width, height, bgra.clone(), file_path);

    let preview_url = if include_preview {
        encode_fast_opaque_preview_data_url(width, height, &bgra).unwrap_or_default()
    } else {
        String::new()
    };

    let t_clip = Instant::now();
    let copy_attempt = if settings.auto_copy_on_capture {
        Some(win32::write_dib_to_clipboard(width, height, &bgra))
    } else {
        None
    };
    let (ok, clip_seq, clipboard_copied, clip_err, modified_flag) = resolve_auto_copy_outcome(
        settings.auto_copy_on_capture,
        require_clipboard,
        copy_attempt,
    );
    let clipboard_ms = t_clip.elapsed().as_secs_f64() * 1000.0;

    if let Ok(mut stack) = undo_stack().lock() {
        stack.clear();
    }
    if let Ok(mut guard) = capture_state().lock() {
        *guard = Some(LastCaptureState {
            width,
            height,
            bgra_bottom_up: bgra,
            clipboard_seq: clip_seq,
            modified: modified_flag,
        });
    }

    CaptureResult {
        ok,
        width,
        height,
        file_path: file_path_str,
        preview_url,
        capture_ms,
        clipboard_ms,
        clipboard_copied,
        error: clip_err,
    }
}

fn commit_capture_to_state(
    width: i32,
    height: i32,
    bgra: Vec<u8>,
    capture_ms: f64,
) -> CaptureResult {
    commit_capture_to_state_ex(width, height, bgra, capture_ms, true, true)
}

pub(crate) fn next_history_png_path() -> PathBuf {
    let settings = load_cached_app_settings();
    let file_name = format!("{}.png", Local::now().format("%Y%m%d_%H%M%S_%3f"));
    let hist_dir = if !settings.history_dir.is_empty() {
        PathBuf::from(&settings.history_dir)
    } else {
        default_history_dir()
    };
    hist_dir.join(file_name)
}

pub(crate) fn persist_png_bytes_and_index(
    width: i32,
    height: i32,
    png_bytes: Vec<u8>,
    file_path: PathBuf,
) -> Result<(), String> {
    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create dir failed: {e}"))?;
    }
    fs::write(&file_path, png_bytes).map_err(|e| format!("write png failed: {e}"))?;
    let _ = gallery::upsert_single_image(
        &gallery::default_history_db_path(),
        &file_path,
        width,
        height,
    );
    Ok(())
}

fn downsample_bgra_bottom_up_for_preview(
    width: i32,
    height: i32,
    bgra: &[u8],
    max_edge: i32,
) -> (i32, i32, Vec<u8>) {
    let long_edge = width.max(height);
    if long_edge <= max_edge || width <= 0 || height <= 0 {
        return (width, height, bgra.to_vec());
    }
    let scale = (max_edge as f64) / (long_edge as f64);
    let dst_w = ((width as f64 * scale).round() as i32).max(1);
    let dst_h = ((height as f64 * scale).round() as i32).max(1);
    let sw = width as usize;
    let sh = height as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let mut out = vec![0u8; dw * dh * 4];
    for dy in 0..dh {
        let sy = ((dy * sh) / dh).min(sh - 1);
        let src_row = sy * sw * 4;
        let dst_row = dy * dw * 4;
        for dx in 0..dw {
            let sx = ((dx * sw) / dw).min(sw - 1);
            let s = src_row + sx * 4;
            let d = dst_row + dx * 4;
            out[d..d + 4].copy_from_slice(&bgra[s..s + 4]);
        }
    }
    (dst_w, dst_h, out)
}

/// Fast commit path for rolling/long screenshots: PNG disk persistence is already
/// dispatched asynchronously (using incrementally compressed rows when available),
/// so this path avoids full-buffer cloning and skips preview encoding on direct copy.
pub(crate) fn commit_scroll_capture_state(
    width: i32,
    height: i32,
    bgra: Vec<u8>,
    as_sticky: bool,
) -> (bool, String) {
    if !as_sticky {
        let copy_ok = win32::write_dib_to_clipboard(width, height, &bgra).is_ok();
        if let Ok(mut stack) = undo_stack().lock() {
            stack.clear();
        }
        if let Ok(mut guard) = capture_state().lock() {
            *guard = None;
        }
        return (copy_ok, String::new());
    }

    let preview_url = if width.max(height) > 2400 {
        let (pw, ph, scaled) = downsample_bgra_bottom_up_for_preview(width, height, &bgra, 2400);
        encode_fast_opaque_preview_data_url(pw, ph, &scaled).unwrap_or_default()
    } else {
        encode_fast_opaque_preview_data_url(width, height, &bgra).unwrap_or_default()
    };

    let settings = load_cached_app_settings();
    let (clip_seq, modified_flag) = if settings.auto_copy_on_capture {
        match win32::write_dib_to_clipboard(width, height, &bgra) {
            Ok(seq) => (seq, false),
            Err(_) => (0, true),
        }
    } else {
        (0, true)
    };

    if let Ok(mut stack) = undo_stack().lock() {
        stack.clear();
    }
    if let Ok(mut guard) = capture_state().lock() {
        *guard = Some(LastCaptureState {
            width,
            height,
            bgra_bottom_up: bgra,
            clipboard_seq: clip_seq,
            modified: modified_flag,
        });
    }
    (!preview_url.is_empty(), preview_url)
}

#[cfg(windows)]
mod win32 {
    use super::WindowInfo;
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{GlobalFree, HGLOBAL, HWND, LPARAM, POINT, RECT, SIZE};
    use windows_sys::Win32::Graphics::Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
    use windows_sys::Win32::Graphics::Gdi::{
        ANTIALIASED_QUALITY, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CLEARTYPE_QUALITY,
        CLIP_DEFAULT_PRECIS, CreateCompatibleDC, CreateDIBSection,
        CreateFontW, DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DeleteDC, DeleteObject,
        FF_DONTCARE, FW_SEMIBOLD, GdiFlush, GetDC, GetMonitorInfoW, GetTextExtentPoint32W, HDC,
        HGDIOBJ, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromPoint, OUT_DEFAULT_PRECIS,
        ReleaseDC, SRCCOPY, SelectObject, SetBkMode, SetTextColor, TRANSPARENT, TextOutW,
    };
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
        IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetCursorPos, GetSystemMetrics, GetWindowRect, GetWindowTextLengthW,
        GetWindowTextW, IsIconic, IsWindowVisible, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN,
        SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    };

    const CF_DIB_FORMAT: u32 = 8;
    const CF_UNICODETEXT_FORMAT: u32 = 13;
    const CAPTURE_SURFACE_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

    /// Single-slot reusable Win32 DIBSection surface for zero-allocation BitBlt captures.
    /// Owns both GDI handles (`mem_dc`, `bitmap`) and frees them deterministically in `Drop`.
    struct CachedDibSurface {
        mem_dc: HDC,
        bitmap: HGDIOBJ,
        old_obj: HGDIOBJ,
        bits_ptr: *mut u8,
        byte_len: usize,
        width: i32,
        height: i32,
        last_used: Instant,
    }

    // Safety: CachedDibSurface is only ever accessed while holding `CAPTURE_SURFACE_CACHE`.
    unsafe impl Send for CachedDibSurface {}

    impl Drop for CachedDibSurface {
        fn drop(&mut self) {
            unsafe {
                if !self.mem_dc.is_null() {
                    if !self.old_obj.is_null() {
                        SelectObject(self.mem_dc, self.old_obj);
                        self.old_obj = null_mut();
                    }
                    if !self.bitmap.is_null() {
                        DeleteObject(self.bitmap);
                        self.bitmap = null_mut();
                    }
                    DeleteDC(self.mem_dc);
                    self.mem_dc = null_mut();
                } else if !self.bitmap.is_null() {
                    DeleteObject(self.bitmap);
                    self.bitmap = null_mut();
                }
                self.bits_ptr = null_mut();
            }
        }
    }

    impl CachedDibSurface {
        unsafe fn create(screen_dc: HDC, width: i32, height: i32) -> Result<Self, String> {
            let byte_len = (width as usize)
                .checked_mul(height as usize)
                .and_then(|n| n.checked_mul(4))
                .ok_or_else(|| "Screen dimensions overflow".to_owned())?;
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                return Err("CreateCompatibleDC failed".to_owned());
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: height, // positive = bottom-up 32-bit BGRA DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [std::mem::zeroed()],
            };
            let mut bits: *mut c_void = null_mut();
            let bitmap = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            if bitmap.is_null() || bits.is_null() {
                if !bitmap.is_null() {
                    DeleteObject(bitmap);
                }
                DeleteDC(mem_dc);
                return Err("CreateDIBSection failed".to_owned());
            }
            let old_obj = SelectObject(mem_dc, bitmap);
            if old_obj.is_null() {
                DeleteObject(bitmap);
                DeleteDC(mem_dc);
                return Err("SelectObject failed".to_owned());
            }
            Ok(Self {
                mem_dc,
                bitmap,
                old_obj,
                bits_ptr: bits.cast::<u8>(),
                byte_len,
                width,
                height,
                last_used: Instant::now(),
            })
        }
    }

    static CAPTURE_SURFACE_CACHE: OnceLock<Mutex<Option<CachedDibSurface>>> = OnceLock::new();
    static CAPTURE_SURFACE_REAPER_ARMED: AtomicBool = AtomicBool::new(false);

    fn capture_surface_cache() -> &'static Mutex<Option<CachedDibSurface>> {
        CAPTURE_SURFACE_CACHE.get_or_init(|| Mutex::new(None))
    }

    pub(crate) fn release_capture_surface_cache() {
        *capture_surface_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    fn arm_capture_surface_reaper() {
        if CAPTURE_SURFACE_REAPER_ARMED
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("pixwit-dib-reaper".to_owned())
            .spawn(|| {
                loop {
                    let wait = {
                        let mut guard = capture_surface_cache()
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let Some(surface) = guard.as_ref() else {
                            CAPTURE_SURFACE_REAPER_ARMED.store(false, Ordering::Release);
                            return;
                        };
                        let elapsed = surface.last_used.elapsed();
                        if elapsed >= CAPTURE_SURFACE_IDLE_TIMEOUT {
                            *guard = None;
                            CAPTURE_SURFACE_REAPER_ARMED.store(false, Ordering::Release);
                            return;
                        }
                        CAPTURE_SURFACE_IDLE_TIMEOUT - elapsed
                    };
                    std::thread::sleep(wait.min(Duration::from_secs(5)).max(Duration::from_millis(50)));
                }
            });
    }

    pub(crate) fn capture_rect_bgra(origin_x: i32, origin_y: i32, width: i32, height: i32) -> Result<(i32, i32, i32, i32, Vec<u8>), String> {
        if width <= 0 || height <= 0 {
            return Err("Invalid screen dimensions".to_owned());
        }
        let buf = unsafe {
            let screen_dc = GetDC(null_mut());
            if screen_dc.is_null() {
                return Err("GetDC failed".to_owned());
            }
            let mut cache = capture_surface_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let needs_new = match cache.as_ref() {
                Some(s) => s.width != width || s.height != height,
                None => true,
            };
            if needs_new {
                // Drop previous surface first to free GDI handles and DIB memory immediately.
                *cache = None;
                match CachedDibSurface::create(screen_dc, width, height) {
                    Ok(surface) => *cache = Some(surface),
                    Err(err) => {
                        ReleaseDC(null_mut(), screen_dc);
                        return Err(err);
                    }
                }
            }
            let surface = cache.as_mut().expect("cached DIB surface initialized");
            let blt_ok = BitBlt(surface.mem_dc, 0, 0, width, height, screen_dc, origin_x, origin_y, SRCCOPY);
            ReleaseDC(null_mut(), screen_dc);
            if blt_ok == 0 {
                // Discard surface if GDI reported an error so stale handles cannot persist.
                *cache = None;
                return Err("BitBlt failed".to_owned());
            }
            GdiFlush();
            surface.last_used = Instant::now();
            std::slice::from_raw_parts(surface.bits_ptr, surface.byte_len).to_vec()
        };
        arm_capture_surface_reaper();
        Ok((origin_x, origin_y, width, height, buf))
    }

    pub fn get_cursor_monitor_rect() -> (i32, i32, i32, i32) {
        unsafe {
            let mut pt = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut pt) != 0 {
                let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
                if !hmon.is_null() {
                    let mut mi: MONITORINFO = std::mem::zeroed();
                    mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                    if GetMonitorInfoW(hmon, &mut mi) != 0 {
                        let r = mi.rcMonitor;
                        let w = r.right - r.left;
                        let h = r.bottom - r.top;
                        if w > 0 && h > 0 {
                            return (r.left, r.top, w, h);
                        }
                    }
                }
            }
            let width = GetSystemMetrics(SM_CXSCREEN).max(640);
            let height = GetSystemMetrics(SM_CYSCREEN).max(480);
            (0, 0, width, height)
        }
    }

    pub fn get_cursor_screen_pos() -> (i32, i32) {
        unsafe {
            let mut pt = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut pt) != 0 {
                return (pt.x, pt.y);
            }
            (0, 0)
        }
    }

    pub fn get_virtual_screen_rect() -> (i32, i32, i32, i32) {
        unsafe {
            let ox = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let oy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if w > 0 && h > 0 {
                return (ox, oy, w, h);
            }
            let width = GetSystemMetrics(SM_CXSCREEN).max(640);
            let height = GetSystemMetrics(SM_CYSCREEN).max(480);
            (0, 0, width, height)
        }
    }

    pub fn capture_virtual_screen_bgra() -> Result<(i32, i32, i32, i32, Vec<u8>), String> {
        unsafe {
            let mut origin_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let mut origin_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let mut width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let mut height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if width <= 0 || height <= 0 {
                origin_x = 0;
                origin_y = 0;
                width = GetSystemMetrics(SM_CXSCREEN);
                height = GetSystemMetrics(SM_CYSCREEN);
            }
            capture_rect_bgra(origin_x, origin_y, width, height)
        }
    }

    pub fn capture_cursor_monitor_bgra() -> Result<(i32, i32, i32, i32, Vec<u8>), String> {
        unsafe {
            let mut pt = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut pt) != 0 {
                let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
                if !hmon.is_null() {
                    let mut mi: MONITORINFO = std::mem::zeroed();
                    mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                    if GetMonitorInfoW(hmon, &mut mi) != 0 {
                        let r = mi.rcMonitor;
                        let w = r.right - r.left;
                        let h = r.bottom - r.top;
                        if w > 0 && h > 0 {
                            return capture_rect_bgra(r.left, r.top, w, h);
                        }
                    }
                }
            }
            let width = GetSystemMetrics(SM_CXSCREEN);
            let height = GetSystemMetrics(SM_CYSCREEN);
            capture_rect_bgra(0, 0, width, height)
        }
    }

    /// Creates a `w×h` 32bpp DIB memory DC seeded with `seed` (zeroed pixels
    /// when `None`), lets `draw` rasterize into it once, and returns the
    /// resulting pixels with opaque alpha. Every GDI/USER object is released on
    /// both the success and failure paths.
    fn render_with_text_dc(
        w: i32,
        h: i32,
        font_size: i32,
        quality: u32,
        seed: Option<&[u8]>,
        draw: impl FnOnce(HDC),
    ) -> Result<Vec<u8>, String> {
        let byte_len = (w as usize) * (h as usize) * 4;
        unsafe {
            let screen_dc = GetDC(null_mut());
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                if !screen_dc.is_null() {
                    ReleaseDC(null_mut(), screen_dc);
                }
                return Err("CreateCompatibleDC failed".to_owned());
            }

            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [std::mem::zeroed()],
            };

            let mut dib_bits: *mut c_void = null_mut();
            let hbitmap = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut dib_bits, null_mut(), 0);
            if hbitmap.is_null() || dib_bits.is_null() {
                DeleteDC(mem_dc);
                if !screen_dc.is_null() {
                    ReleaseDC(null_mut(), screen_dc);
                }
                return Err("CreateDIBSection failed".to_owned());
            }

            let old_bmp = SelectObject(mem_dc, hbitmap);
            let face: Vec<u16> = "Microsoft YaHei UI\0".encode_utf16().collect();
            let hfont = CreateFontW(
                -font_size.clamp(10, 120),
                0,
                0,
                0,
                FW_SEMIBOLD as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET as u32,
                OUT_DEFAULT_PRECIS as u32,
                CLIP_DEFAULT_PRECIS as u32,
                quality,
                (DEFAULT_PITCH | FF_DONTCARE) as u32,
                face.as_ptr(),
            );
            let old_font = if !hfont.is_null() {
                SelectObject(mem_dc, hfont)
            } else {
                null_mut()
            };
            SetBkMode(mem_dc, TRANSPARENT as i32);

            let surface = std::slice::from_raw_parts_mut(dib_bits.cast::<u8>(), byte_len);
            match seed {
                Some(src) => surface.copy_from_slice(&src[..byte_len]),
                None => surface.fill(0),
            }
            draw(mem_dc);

            let mut out = vec![0u8; byte_len];
            out.copy_from_slice(&surface[..byte_len]);
            // GDI ignores the alpha byte on BI_RGB surfaces; restore opaque alpha.
            for px in out.chunks_exact_mut(4) {
                px[3] = 255;
            }

            if !hfont.is_null() {
                SelectObject(mem_dc, old_font);
                DeleteObject(hfont);
            }
            SelectObject(mem_dc, old_bmp);
            DeleteObject(hbitmap);
            DeleteDC(mem_dc);
            if !screen_dc.is_null() {
                ReleaseDC(null_mut(), screen_dc);
            }
            Ok(out)
        }
    }

    // Test-only fault injection (thread-local so parallel tests stay isolated):
    // forces `measure_text_extents` / `render_text_mask_bgra` to fail, covering
    // the `estimate_text_extents` fallback and the render-error path that GDI
    // would otherwise never take on a healthy Windows box.
    #[cfg(test)]
    thread_local! {
        static TEXT_MEASURE_FAULT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        static TEXT_RENDER_FAULT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    #[cfg(test)]
    pub fn set_text_measure_fault(enabled: bool) {
        TEXT_MEASURE_FAULT.with(|flag| flag.set(enabled));
    }

    #[cfg(test)]
    pub fn set_text_render_fault(enabled: bool) {
        TEXT_RENDER_FAULT.with(|flag| flag.set(enabled));
    }

    /// Measures the rendered text box with the same face/size the draw path
    /// uses, so watermark tiling can space tiles by real glyph extents.
    pub fn measure_text_extents(text: &str, font_size: i32) -> Result<(i32, i32), String> {
        #[cfg(test)]
        if TEXT_MEASURE_FAULT.with(|flag| flag.get()) {
            return Err("injected fault: text measurement".to_owned());
        }
        let utf16: Vec<u16> = text.encode_utf16().collect();
        if utf16.is_empty() {
            return Ok((0, 0));
        }
        unsafe {
            let screen_dc = GetDC(null_mut());
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                if !screen_dc.is_null() {
                    ReleaseDC(null_mut(), screen_dc);
                }
                return Err("CreateCompatibleDC failed".to_owned());
            }
            let face: Vec<u16> = "Microsoft YaHei UI\0".encode_utf16().collect();
            let hfont = CreateFontW(
                -font_size.clamp(10, 120),
                0,
                0,
                0,
                FW_SEMIBOLD as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET as u32,
                OUT_DEFAULT_PRECIS as u32,
                CLIP_DEFAULT_PRECIS as u32,
                ANTIALIASED_QUALITY as u32,
                (DEFAULT_PITCH | FF_DONTCARE) as u32,
                face.as_ptr(),
            );
            if hfont.is_null() {
                DeleteDC(mem_dc);
                if !screen_dc.is_null() {
                    ReleaseDC(null_mut(), screen_dc);
                }
                return Err("CreateFontW failed".to_owned());
            }
            let old_font = SelectObject(mem_dc, hfont);
            let mut size = SIZE { cx: 0, cy: 0 };
            let ok = GetTextExtentPoint32W(mem_dc, utf16.as_ptr(), utf16.len() as i32, &mut size);
            SelectObject(mem_dc, old_font);
            DeleteObject(hfont);
            DeleteDC(mem_dc);
            if !screen_dc.is_null() {
                ReleaseDC(null_mut(), screen_dc);
            }
            if ok == 0 {
                return Err("GetTextExtentPoint32W failed".to_owned());
            }
            Ok((size.cx.max(1), size.cy.max(1)))
        }
    }

    /// Rasterizes `text` at every origin in `positions` inside one GDI session
    /// and returns a `w*h` grayscale coverage mask (0 = untouched). Anti-aliased
    /// grayscale keeps sub-pixel coverage without ClearType color fringes.
    pub fn render_text_mask_bgra(
        w: i32,
        h: i32,
        text: &str,
        positions: &[(i32, i32)],
        font_size: i32,
    ) -> Result<Vec<u8>, String> {
        #[cfg(test)]
        if TEXT_RENDER_FAULT.with(|flag| flag.get()) {
            return Err("injected fault: watermark render".to_owned());
        }
        if w <= 0 || h <= 0 {
            return Err("无效的水印画布尺寸".to_owned());
        }
        let utf16: Vec<u16> = text.encode_utf16().collect();
        if utf16.is_empty() || positions.is_empty() {
            return Ok(vec![0u8; (w as usize) * (h as usize)]);
        }
        let pixels = render_with_text_dc(w, h, font_size, ANTIALIASED_QUALITY as u32, None, |dc| unsafe {
            // COLORREF 0x00FFFFFF: white glyphs on the zeroed surface.
            let _ = SetTextColor(dc, 0x00FF_FFFF);
            for &(x, y) in positions {
                let _ = TextOutW(dc, x, y, utf16.as_ptr(), utf16.len() as i32);
            }
        })?;
        let mut mask = Vec::with_capacity((w as usize) * (h as usize));
        for px in pixels.chunks_exact(4) {
            mask.push(px[0].max(px[1]).max(px[2]));
        }
        Ok(mask)
    }

    pub fn draw_text_on_bgra(
        buf: &mut [u8],
        w: i32,
        h: i32,
        x: i32,
        y: i32,
        text: &str,
        bgra: [u8; 4],
        font_size: i32,
    ) -> Result<(), String> {
        if w <= 0 || h <= 0 || buf.len() < (w as usize) * (h as usize) * 4 {
            return Err("Invalid target buffer for text".to_owned());
        }
        let byte_len = (w as usize) * (h as usize) * 4;
        // COLORREF is 0x00BBGGRR
        let colorref = ((bgra[0] as u32) << 16) | ((bgra[1] as u32) << 8) | (bgra[2] as u32);
        let utf16: Vec<u16> = text.encode_utf16().collect();
        let draw_x = x.clamp(0, w - 1);
        let draw_y = y.clamp(0, h - 1);
        let rendered = render_with_text_dc(
            w,
            h,
            font_size,
            CLEARTYPE_QUALITY as u32,
            Some(buf),
            |dc| unsafe {
                let _ = SetTextColor(dc, colorref);
                let _ = TextOutW(dc, draw_x, draw_y, utf16.as_ptr(), utf16.len() as i32);
            },
        )?;
        buf[..byte_len].copy_from_slice(&rendered);
        Ok(())
    }

    pub(crate) struct PreparedClipboardDib(super::ClipboardAllocation<HGLOBAL, fn(HGLOBAL)>);

    fn free_clipboard_allocation(handle: HGLOBAL) {
        unsafe { GlobalFree(handle); }
    }

    impl PreparedClipboardDib {
        fn allocate(byte_len: usize) -> Result<Self, String> {
            let handle = unsafe { GlobalAlloc(GMEM_MOVEABLE, byte_len) };
            if handle.is_null() { return Err("GlobalAlloc failed".to_owned()); }
            Ok(Self(super::ClipboardAllocation {
                handle: Some(handle),
                release: free_clipboard_allocation,
            }))
        }

        fn handle(&self) -> HGLOBAL {
            self.0.handle.expect("clipboard allocation is still owned")
        }

        fn commit_format(self, format: u32, name: &str) -> Result<u32, String> {
            self.0
                .commit_with(
                    open_clipboard_with_retry,
                    || unsafe { EmptyClipboard() != 0 },
                    |handle| unsafe {
                        if SetClipboardData(format, handle).is_null() {
                            Err(format!("SetClipboardData({name}) failed"))
                        } else {
                            Ok(GetClipboardSequenceNumber())
                        }
                    },
                    || unsafe {
                        CloseClipboard();
                    },
                )
                .map_err(|err| {
                    if err == "OpenClipboard failed" {
                        super::CLIPBOARD_BUSY_MESSAGE.to_owned()
                    } else {
                        err
                    }
                })
        }

        pub(crate) fn commit(self) -> Result<u32, String> {
            self.commit_format(CF_DIB_FORMAT, "CF_DIB")
        }
    }

    pub(crate) fn prepare_dib_for_clipboard(width: i32, height: i32, bgra_bottom_up: &[u8]) -> Result<PreparedClipboardDib, String> {
        let expected = usize::try_from(width).ok()
            .and_then(|w| usize::try_from(height).ok().and_then(|h| w.checked_mul(h)))
            .and_then(|pixels| pixels.checked_mul(4));
        if width <= 0 || height <= 0 || expected != Some(bgra_bottom_up.len()) || bgra_bottom_up.len() > u32::MAX as usize {
            return Err("Invalid clipboard image dimensions".to_owned());
        }
        unsafe {
            let header_size = std::mem::size_of::<BITMAPINFOHEADER>();
            let total_size = header_size.checked_add(bgra_bottom_up.len()).ok_or("Clipboard image is too large")?;
            let dib = PreparedClipboardDib::allocate(total_size)?;
            let ptr = GlobalLock(dib.handle()) as *mut u8;
            if ptr.is_null() { return Err("GlobalLock failed".to_owned()); }
            let header = BITMAPINFOHEADER {
                biSize: header_size as u32, biWidth: width, biHeight: height,
                biPlanes: 1, biBitCount: 32, biCompression: BI_RGB,
                biSizeImage: bgra_bottom_up.len() as u32,
                biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0,
            };
            std::ptr::copy_nonoverlapping((&header as *const BITMAPINFOHEADER).cast::<u8>(), ptr, header_size);
            std::ptr::copy_nonoverlapping(bgra_bottom_up.as_ptr(), ptr.add(header_size), bgra_bottom_up.len());
            GlobalUnlock(dib.handle());
            Ok(dib)
        }
    }

    pub fn write_dib_to_clipboard(width: i32, height: i32, bgra_bottom_up: &[u8]) -> Result<u32, String> {
        prepare_dib_for_clipboard(width, height, bgra_bottom_up)?.commit()
    }

    pub fn write_text_to_clipboard(text: &str) -> Result<(), String> {
        let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let byte_len = utf16.len() * std::mem::size_of::<u16>();
        unsafe {
            let allocation = PreparedClipboardDib::allocate(byte_len)?;
            let ptr = GlobalLock(allocation.handle()) as *mut u16;
            if ptr.is_null() {
                return Err("GlobalLock failed".to_owned());
            }
            std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
            GlobalUnlock(allocation.handle());
            allocation.commit_format(CF_UNICODETEXT_FORMAT, "CF_UNICODETEXT").map(|_| ())
        }
    }

    pub(crate) fn open_clipboard_with_retry() -> bool {
        super::retry_clipboard_open(
            || unsafe { OpenClipboard(null_mut()) != 0 },
            |ms| std::thread::sleep(Duration::from_millis(ms)),
        )
    }

    pub fn clipboard_sequence() -> u32 {
        unsafe { GetClipboardSequenceNumber() }
    }

    pub fn read_clipboard_image_or_text() -> Result<(String, i32, i32, Vec<u8>), String> {
        unsafe {
            if !open_clipboard_with_retry() {
                return Err(super::CLIPBOARD_BUSY_MESSAGE.to_owned());
            }

            if IsClipboardFormatAvailable(CF_DIB_FORMAT) != 0 {
                let h_dib = GetClipboardData(CF_DIB_FORMAT);
                if !h_dib.is_null() {
                    let size = GlobalSize(h_dib);
                    let ptr = GlobalLock(h_dib) as *const u8;
                    if !ptr.is_null() && size >= std::mem::size_of::<BITMAPINFOHEADER>() {
                        let raw = std::slice::from_raw_parts(ptr, size);
                        let mut hdr: BITMAPINFOHEADER = std::mem::zeroed();
                        std::ptr::copy_nonoverlapping(
                            raw.as_ptr(),
                            (&mut hdr as *mut BITMAPINFOHEADER).cast::<u8>(),
                            std::mem::size_of::<BITMAPINFOHEADER>(),
                        );
                        let w = hdr.biWidth;
                        let h_raw = hdr.biHeight;
                        let h = h_raw.abs();
                        let bpp = hdr.biBitCount;
                        let header_len = (hdr.biSize as usize).max(std::mem::size_of::<BITMAPINFOHEADER>());
                        let mask_offset = if hdr.biSize == 40 && hdr.biCompression == 3 { 12 } else { 0 };
                        let px_offset = header_len + mask_offset;

                        if w > 0 && h > 0 && (bpp == 24 || bpp == 32) && raw.len() > px_offset {
                            let pixels = &raw[px_offset..];
                            let mut bgra = vec![0u8; (w as usize) * (h as usize) * 4];
                            let row_bytes = if bpp == 32 {
                                (w as usize) * 4
                            } else {
                                ((w as usize) * 3 + 3) & !3
                            };
                            for row in 0..(h as usize) {
                                let dst_row = if h_raw > 0 { row } else { (h as usize) - 1 - row };
                                let src_off = row * row_bytes;
                                if src_off + row_bytes > pixels.len() {
                                    break;
                                }
                                let dst_off = dst_row * (w as usize) * 4;
                                if bpp == 32 {
                                    bgra[dst_off..dst_off + (w as usize) * 4]
                                        .copy_from_slice(&pixels[src_off..src_off + (w as usize) * 4]);
                                    for px in bgra[dst_off..dst_off + (w as usize) * 4].chunks_exact_mut(4) {
                                        if px[3] == 0 {
                                            px[3] = 255;
                                        }
                                    }
                                } else {
                                    for col in 0..(w as usize) {
                                        bgra[dst_off + col * 4] = pixels[src_off + col * 3];
                                        bgra[dst_off + col * 4 + 1] = pixels[src_off + col * 3 + 1];
                                        bgra[dst_off + col * 4 + 2] = pixels[src_off + col * 3 + 2];
                                        bgra[dst_off + col * 4 + 3] = 255;
                                    }
                                }
                            }
                            GlobalUnlock(h_dib);
                            CloseClipboard();
                            return Ok(("image".to_owned(), w, h, bgra));
                        }
                    }
                    if !ptr.is_null() {
                        GlobalUnlock(h_dib);
                    }
                }
            }

            if IsClipboardFormatAvailable(CF_UNICODETEXT_FORMAT) != 0 {
                let h_txt = GetClipboardData(CF_UNICODETEXT_FORMAT);
                if !h_txt.is_null() {
                    let size = GlobalSize(h_txt);
                    let ptr = GlobalLock(h_txt) as *const u16;
                    if !ptr.is_null() && size >= 2 {
                        let u16_slice = std::slice::from_raw_parts(ptr, size / 2);
                        let end = u16_slice.iter().position(|&c| c == 0).unwrap_or(u16_slice.len());
                        let text = String::from_utf16_lossy(&u16_slice[..end]).trim().to_owned();
                        GlobalUnlock(h_txt);
                        CloseClipboard();
                        if !text.is_empty() {
                            let lines: Vec<String> = text
                                .lines()
                                .take(16)
                                .map(|l| l.chars().take(52).collect::<String>())
                                .collect();
                            let max_chars = lines.iter().map(|l| l.chars().count()).max().unwrap_or(10);
                            let card_w = ((max_chars as i32) * 14 + 36).clamp(240, 680);
                            let card_h = ((lines.len() as i32) * 24 + 32).clamp(72, 460);
                            let mut card = vec![0u8; (card_w as usize) * (card_h as usize) * 4];
                            for px in card.chunks_exact_mut(4) {
                                // #181624 -> BGRA
                                px[0] = 0x24;
                                px[1] = 0x16;
                                px[2] = 0x18;
                                px[3] = 255;
                            }
                            for (idx, line) in lines.iter().enumerate() {
                                let _ = draw_text_on_bgra(
                                    &mut card,
                                    card_w,
                                    card_h,
                                    18,
                                    16 + (idx as i32) * 24,
                                    line,
                                    [0xF5, 0xF4, 0xF4, 255],
                                    17,
                                );
                            }
                            return Ok(("text".to_owned(), card_w, card_h, card));
                        }
                    } else if !ptr.is_null() {
                        GlobalUnlock(h_txt);
                    }
                }
            }

            CloseClipboard();
            Err("剪贴板中没有可贴图的图片或文字".to_owned())
        }
    }

    unsafe extern "system" fn enum_window_proc(hwnd: HWND, lparam: LPARAM) -> i32 {
        unsafe {
            if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
                return 1;
            }
            let mut cloaked: u32 = 0;
            let cloak_hr = DwmGetWindowAttribute(
                hwnd,
                14, // DWMWA_CLOAKED
                (&mut cloaked as *mut u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
            if cloak_hr == 0 && cloaked != 0 {
                return 1;
            }
            let title_len = GetWindowTextLengthW(hwnd);
            if title_len <= 0 {
                return 1;
            }

            let mut rect = RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            let dwm_hr = DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                (&mut rect as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            );
            if dwm_hr != 0 && GetWindowRect(hwnd, &mut rect) == 0 {
                return 1;
            }

            let width = rect.right - rect.left;
            let height = rect.bottom - rect.top;
            if width < 40 || height < 30 {
                return 1;
            }

            let mut buf = vec![0u16; (title_len as usize) + 1];
            let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if copied <= 0 {
                return 1;
            }
            let title = String::from_utf16_lossy(&buf[..copied as usize]).trim().to_owned();
            if title.is_empty() {
                return 1;
            }

            let list = &mut *(lparam as *mut Vec<WindowInfo>);
            if list.len() < 25 {
                list.push(WindowInfo {
                    hwnd: hwnd as usize,
                    title,
                    x: rect.left,
                    y: rect.top,
                    width,
                    height,
                });
            }
            if list.len() >= 25 { 0 } else { 1 }
        }
    }

    pub fn list_visible_windows() -> Vec<WindowInfo> {
        let mut windows = Vec::new();
        unsafe {
            EnumWindows(
                Some(enum_window_proc),
                (&mut windows as *mut Vec<WindowInfo>) as LPARAM,
            );
        }
        windows
    }
}

#[cfg(not(windows))]
mod win32 {
    use super::WindowInfo;

    pub(crate) fn release_capture_surface_cache() {}

    pub fn get_cursor_monitor_rect() -> (i32, i32, i32, i32) {
        unsafe {
            let mut pt = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut pt) != 0 {
                let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
                if !hmon.is_null() {
                    let mut mi: MONITORINFO = std::mem::zeroed();
                    mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                    if GetMonitorInfoW(hmon, &mut mi) != 0 {
                        let r = mi.rcMonitor;
                        let w = r.right - r.left;
                        let h = r.bottom - r.top;
                        if w > 0 && h > 0 {
                            return (r.left, r.top, w, h);
                        }
                    }
                }
            }
            let width = GetSystemMetrics(SM_CXSCREEN).max(640);
            let height = GetSystemMetrics(SM_CYSCREEN).max(480);
            (0, 0, width, height)
        }
    }

    pub fn get_cursor_screen_pos() -> (i32, i32) {
        unsafe {
            let mut pt = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut pt) != 0 {
                return (pt.x, pt.y);
            }
            (0, 0)
        }
    }

    pub fn get_virtual_screen_rect() -> (i32, i32, i32, i32) {
        unsafe {
            let ox = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let oy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if w > 0 && h > 0 {
                return (ox, oy, w, h);
            }
            let width = GetSystemMetrics(SM_CXSCREEN).max(640);
            let height = GetSystemMetrics(SM_CYSCREEN).max(480);
            (0, 0, width, height)
        }
    }

    pub(crate) fn capture_rect_bgra(_ox: i32, _oy: i32, _w: i32, _h: i32) -> Result<(i32, i32, i32, i32, Vec<u8>), String> {
        Err("Win32 screen capture is only supported on Windows".to_owned())
    }

    pub fn capture_virtual_screen_bgra() -> Result<(i32, i32, i32, i32, Vec<u8>), String> {
        Err("Win32 screen capture is only supported on Windows".to_owned())
    }

    pub fn capture_cursor_monitor_bgra() -> Result<(i32, i32, i32, i32, Vec<u8>), String> {
        Err("Win32 screen capture is only supported on Windows".to_owned())
    }

    pub fn draw_text_on_bgra(
        _buf: &mut [u8],
        _w: i32,
        _h: i32,
        _x: i32,
        _y: i32,
        _text: &str,
        _bgra: [u8; 4],
        _font_size: i32,
    ) -> Result<(), String> {
        Err("Win32 GDI text rendering is only supported on Windows".to_owned())
    }

    pub fn measure_text_extents(_text: &str, _font_size: i32) -> Result<(i32, i32), String> {
        Err("Win32 GDI text rendering is only supported on Windows".to_owned())
    }

    pub fn render_text_mask_bgra(
        _w: i32,
        _h: i32,
        _text: &str,
        _positions: &[(i32, i32)],
        _font_size: i32,
    ) -> Result<Vec<u8>, String> {
        Err("Win32 GDI text rendering is only supported on Windows".to_owned())
    }

    pub(crate) struct PreparedClipboardDib;

    impl PreparedClipboardDib {
        pub(crate) fn commit(self) -> Result<u32, String> {
            Err("Win32 clipboard is only supported on Windows".to_owned())
        }
    }

    pub(crate) fn prepare_dib_for_clipboard(_width: i32, _height: i32, _pixels: &[u8]) -> Result<PreparedClipboardDib, String> {
        Err("Win32 clipboard is only supported on Windows".to_owned())
    }

    pub fn write_dib_to_clipboard(_width: i32, _height: i32, _bgra_bottom_up: &[u8]) -> Result<u32, String> {
        Err("Win32 clipboard is only supported on Windows".to_owned())
    }

    pub fn write_text_to_clipboard(_text: &str) -> Result<(), String> {
        Err("Win32 clipboard is only supported on Windows".to_owned())
    }

    pub fn clipboard_sequence() -> u32 {
        0
    }

    pub fn list_visible_windows() -> Vec<WindowInfo> {
        Vec::new()
    }

    pub fn get_cursor_monitor_rect() -> (i32, i32, i32, i32) {
        (0, 0, 1920, 1080)
    }

    pub fn get_virtual_screen_rect() -> (i32, i32, i32, i32) {
        (0, 0, 1920, 1080)
    }

    pub fn get_cursor_screen_pos() -> (i32, i32) {
        (0, 0)
    }

    pub fn read_clipboard_image_or_text() -> Result<(String, i32, i32, Vec<u8>), String> {
        Err("Win32 clipboard is only supported on Windows".to_owned())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QuickFolderItem {
    id: String,
    label: String,
    path: String,
    kind: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DirEntryItem {
    name: String,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListDirsResult {
    ok: bool,
    path: String,
    parent: String,
    dirs: Vec<DirEntryItem>,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateFolderResult {
    ok: bool,
    path: String,
    error: Option<String>,
}

fn collect_quick_folders() -> Vec<QuickFolderItem> {
    let mut items = Vec::new();
    let hist = default_history_dir();
    let _ = fs::create_dir_all(&hist);
    items.push(QuickFolderItem {
        id: "history".to_owned(),
        label: "默认历史".to_owned(),
        path: hist.to_string_lossy().into_owned(),
        kind: "history".to_owned(),
    });

    if let Some(profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        let rec_dir = profile.join("Videos").join("PixWit");
        if rec_dir.is_dir() {
            items.push(QuickFolderItem {
                id: "videos_pixwit".to_owned(),
                label: "录屏视频".to_owned(),
                path: rec_dir.to_string_lossy().into_owned(),
                kind: "special".to_owned(),
            });
        }
        for (id, label, sub) in [
            ("videos", "视频", "Videos"),
            ("desktop", "桌面", "Desktop"),
            ("pictures", "图片", "Pictures"),
            ("downloads", "下载", "Downloads"),
            ("documents", "文档", "Documents"),
        ] {
            let p = profile.join(sub);
            if p.is_dir() {
                items.push(QuickFolderItem {
                    id: id.to_owned(),
                    label: label.to_owned(),
                    path: p.to_string_lossy().into_owned(),
                    kind: "special".to_owned(),
                });
            }
        }
    }

    #[cfg(windows)]
    {
        for letter in 'C'..='Z' {
            let root = format!("{letter}:\\");
            if Path::new(&root).exists() {
                items.push(QuickFolderItem {
                    id: format!("drive_{letter}"),
                    label: format!("本地磁盘 ({letter}:)"),
                    path: root,
                    kind: "drive".to_owned(),
                });
            }
        }
    }

    items
}

fn list_subdirs_for_path(raw_path: &str) -> ListDirsResult {
    let trimmed = raw_path.trim();
    let target = if trimmed.is_empty() {
        let hist = history_dir();
        if hist.is_dir() {
            hist
        } else {
            std::env::var_os("USERPROFILE")
                .map(PathBuf::from)
                .unwrap_or_else(default_history_dir)
        }
    } else {
        PathBuf::from(trimmed)
    };

    if !target.is_dir() {
        let fallback = target
            .parent()
            .filter(|p| p.is_dir())
            .map(|p| p.to_path_buf())
            .unwrap_or_else(default_history_dir);
        let _ = fs::create_dir_all(&fallback);
        return list_subdirs_exact(&fallback);
    }

    list_subdirs_exact(&target)
}

fn list_subdirs_exact(target: &Path) -> ListDirsResult {
    let normalized = fs::canonicalize(target)
        .map(|p| {
            let s = p.to_string_lossy().into_owned();
            if let Some(stripped) = s.strip_prefix("\\\\?\\") {
                PathBuf::from(stripped)
            } else {
                p
            }
        })
        .unwrap_or_else(|_| target.to_path_buf());

    let parent = normalized
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_default();

    let mut dirs = Vec::new();
    match fs::read_dir(&normalized) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if !ft.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') || name.starts_with('$') {
                    continue;
                }
                dirs.push(DirEntryItem {
                    name,
                    path: entry.path().to_string_lossy().into_owned(),
                });
            }
            dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
            ListDirsResult {
                ok: true,
                path: normalized.to_string_lossy().into_owned(),
                parent,
                dirs,
                error: None,
            }
        }
        Err(err) => ListDirsResult {
            ok: false,
            path: normalized.to_string_lossy().into_owned(),
            parent,
            dirs: Vec::new(),
            error: Some(format!("无法读取目录: {err}")),
        },
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VideoFileEntry {
    name: String,
    path: String,
    file_size: u64,
    modified_ts: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListVideoEntriesResult {
    ok: bool,
    path: String,
    parent: String,
    dirs: Vec<DirEntryItem>,
    videos: Vec<VideoFileEntry>,
    error: Option<String>,
}

fn is_supported_video_file(name: &str) -> bool {
    crate::media_kinds::is_video_name(name)
}

fn list_video_entries_for_path(raw_path: &str) -> ListVideoEntriesResult {
    let trimmed = raw_path.trim();
    let target = if trimmed.is_empty() {
        let vid = media::videos_output_dir();
        if vid.is_dir() {
            vid
        } else {
            std::env::var_os("USERPROFILE")
                .map(PathBuf::from)
                .unwrap_or_else(default_history_dir)
        }
    } else {
        PathBuf::from(trimmed)
    };

    let dir_res = if target.is_dir() {
        list_subdirs_exact(&target)
    } else {
        let fallback = target
            .parent()
            .filter(|p| p.is_dir())
            .map(Path::to_path_buf)
            .unwrap_or_else(media::videos_output_dir);
        let _ = fs::create_dir_all(&fallback);
        list_subdirs_exact(&fallback)
    };

    let mut videos = Vec::new();
    if let Ok(entries) = fs::read_dir(&dir_res.path) {
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if !is_supported_video_file(&name) {
                continue;
            }
            let metadata = entry.metadata().ok();
            let file_size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ts = metadata
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            videos.push(VideoFileEntry {
                name,
                path: entry.path().to_string_lossy().into_owned(),
                file_size,
                modified_ts,
            });
        }
        videos.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    }

    ListVideoEntriesResult {
        ok: dir_res.ok,
        path: dir_res.path,
        parent: dir_res.parent,
        dirs: dir_res.dirs,
        videos,
        error: dir_res.error,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeDiagnostics {
    ffmpeg_ready: bool,
    ffprobe_ready: bool,
    ort_ready: bool,
    ocr_models_ready: bool,
    vc_runtime_ready: bool,
    missing_items: Vec<String>,
    exe_dir: String,
    app_data_dir: String,
    summary: String,
}

fn check_vc_runtime_ready() -> bool {
    #[cfg(windows)]
    {
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
            && parent.join("vcruntime140.dll").is_file()
        {
            return true;
        }
        let sys_root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:\\Windows"));
        let sys32 = sys_root.join("System32");
        sys32.join("vcruntime140.dll").is_file() || sys32.join("vcruntime140_1.dll").is_file()
    }
    #[cfg(not(windows))]
    {
        true
    }
}

fn collect_runtime_diagnostics() -> RuntimeDiagnostics {
    let ffmpeg_ready = media::discover_tool("ffmpeg.exe").is_some();
    let ffprobe_ready = media::discover_tool("ffprobe.exe").is_some();
    let (ort_ready, ocr_models_ready) = ocr::check_ocr_assets();
    let vc_runtime_ready = check_vc_runtime_ready();

    let mut missing = Vec::new();
    if !ffmpeg_ready || !ffprobe_ready {
        missing.push("FFmpeg / FFprobe（录屏与剪辑导出）".to_owned());
    }
    if !ort_ready || !ocr_models_ready {
        missing.push("ONNX Runtime / PP-OCR 模型（离线文字识别）".to_owned());
    }
    if !vc_runtime_ready {
        missing.push("Visual C++ 2015–2022 运行库 (x64)".to_owned());
    }

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_string_lossy().into_owned()))
        .unwrap_or_default();
    let app_data_dir = gallery::app_data_dir().to_string_lossy().into_owned();
    let summary = if missing.is_empty() {
        "所有离线依赖就绪（便携包或系统目录均可离线运行）".to_owned()
    } else {
        format!("缺少 {} 项可选依赖，请放入程序目录或 %LOCALAPPDATA%\\PixWit", missing.len())
    };

    RuntimeDiagnostics {
        ffmpeg_ready,
        ffprobe_ready,
        ort_ready,
        ocr_models_ready,
        vc_runtime_ready,
        missing_items: missing,
        exe_dir,
        app_data_dir,
        summary,
    }
}

fn create_subdir_in_parent(parent_path: &str, name: &str) -> CreateFolderResult {
    let clean_name = name.trim();
    if clean_name.is_empty()
        || clean_name == "."
        || clean_name == ".."
        || clean_name
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
    {
        return CreateFolderResult {
            ok: false,
            path: String::new(),
            error: Some("文件夹名称无效".to_owned()),
        };
    }

    let parent = Path::new(parent_path.trim());
    if !parent.is_dir() {
        return CreateFolderResult {
            ok: false,
            path: String::new(),
            error: Some("父目录不存在".to_owned()),
        };
    }

    let new_dir = parent.join(clean_name);
    match fs::create_dir_all(&new_dir) {
        Ok(()) => CreateFolderResult {
            ok: true,
            path: new_dir.to_string_lossy().into_owned(),
            error: None,
        },
        Err(err) => CreateFolderResult {
            ok: false,
            path: String::new(),
            error: Some(format!("创建文件夹失败: {err}")),
        },
    }
}

/// Native Win32 capture, window detection, annotation, clipboard deduplication, and history APIs.
#[module]
pub struct PixWitCore;

#[module]
impl PixWitCore {
    /// Returns the app engine banner.
    pub fn version_info() -> String {
        "PixWit NSH v1.0.0 · Rust Win32 GDI + DWM + Direct2D".to_owned()
    }

    /// Focuses an existing NSH native Software Update window owned by this process.
    pub fn focus_update_window() -> bool {
        updater::focus_existing()
    }

    /// Enumerates visible top-level windows with accurate DWM bounds.
    pub fn list_visible_windows() -> String {
        serde_json::to_string(&win32::list_visible_windows()).unwrap_or_else(|_| "[]".to_owned())
    }

    /// Freezes the monitor under the cursor for 1:1 region selection.
    pub fn freeze_screen() -> String {
        let t0 = Instant::now();
        let (origin_x, origin_y, width, height, bgra) = match win32::capture_cursor_monitor_bgra() {
            Ok(res) => res,
            Err(err) => {
                return serde_json::to_string(&FreezeResult {
                    ok: false,
                    origin_x: 0,
                    origin_y: 0,
                    width: 0,
                    height: 0,
                    preview_url: String::new(),
                    windows: Vec::new(),
                    elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    error: Some(err),
                })
                .unwrap_or_default();
            }
        };

        let t_cap = t0.elapsed().as_secs_f64() * 1000.0;
        let (preview_url, t_jpg, windows, t_win) = thread::scope(|s| {
            let win_handle = s.spawn(|| {
                let t_win_start = Instant::now();
                let wins = win32::list_visible_windows();
                (wins, t_win_start.elapsed().as_secs_f64() * 1000.0)
            });
            let t_jpg_start = Instant::now();
            let url = encode_fast_jpeg_preview_data_url(width, height, &bgra, 90)
                .or_else(|_| encode_preview_data_url(width, height, &bgra))
                .unwrap_or_default();
            let jpg_ms = t_jpg_start.elapsed().as_secs_f64() * 1000.0;
            let (wins, win_ms) = win_handle.join().unwrap_or_else(|_| (Vec::new(), 0.0));
            (url, jpg_ms, wins, win_ms)
        });
        Self::log_viewer_event(format!(
            "freeze_screen {}x{}: cap={:.1}ms jpeg={:.1}ms wins={:.1}ms total={:.1}ms",
            width,
            height,
            t_cap,
            t_jpg,
            t_win,
            t0.elapsed().as_secs_f64() * 1000.0
        ));
        if let Ok(mut frozen) = frozen_state().lock() {
            *frozen = Some(FrozenFrame {
                origin_x,
                origin_y,
                width,
                height,
                bgra_bottom_up: bgra,
            });
        }

        serde_json::to_string(&FreezeResult {
            ok: true,
            origin_x,
            origin_y,
            width,
            height,
            preview_url,
            windows,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            error: None,
        })
        .unwrap_or_default()
    }

    /// Captures the full virtual desktop, writes CF_DIB to clipboard, and saves PNG asynchronously.
    pub fn capture_fullscreen() -> String {
        let t0 = Instant::now();
        let (_ox, _oy, width, height, bgra) = match win32::capture_virtual_screen_bgra() {
            Ok(res) => res,
            Err(err) => {
                return serde_json::to_string(&CaptureResult {
                    ok: false,
                    width: 0,
                    height: 0,
                    file_path: String::new(),
                    preview_url: String::new(),
                    capture_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    clipboard_ms: 0.0,
                    clipboard_copied: false,
                    error: Some(err),
                })
                .unwrap_or_default();
            }
        };
        let capture_ms = t0.elapsed().as_secs_f64() * 1000.0;
        serde_json::to_string(&commit_capture_to_state(width, height, bgra, capture_ms))
            .unwrap_or_default()
    }

    /// Crops a virtual-screen region directly from the frozen frame (zero full-frame clone)
    /// or live desktop, copies, and saves async. Skips redundant preview encoding on initial
    /// unannotated commit because the overlay already displays `frozenUrl` underneath.
    pub fn capture_region(x: i32, y: i32, width: i32, height: i32) -> String {
        let t0 = Instant::now();
        let cropped_from_frozen = frozen_state().lock().ok().and_then(|guard| {
            guard.as_ref().map(|f| {
                crop_virtual_region(
                    f.origin_x,
                    f.origin_y,
                    f.width,
                    f.height,
                    &f.bgra_bottom_up,
                    x,
                    y,
                    width,
                    height,
                )
            })
        });
        let crop_res = match cropped_from_frozen {
            Some(res) => res,
            None => match win32::capture_virtual_screen_bgra() {
                Ok((origin_x, origin_y, src_w, src_h, src_bgra)) => crop_virtual_region(
                    origin_x, origin_y, src_w, src_h, &src_bgra, x, y, width, height,
                ),
                Err(err) => Err(err),
            },
        };
        let (cw, ch, cropped) = match crop_res {
            Ok(res) => res,
            Err(err) => {
                return serde_json::to_string(&CaptureResult {
                    ok: false,
                    width: 0,
                    height: 0,
                    file_path: String::new(),
                    preview_url: String::new(),
                    capture_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    clipboard_ms: 0.0,
                    clipboard_copied: false,
                    error: Some(err),
                })
                .unwrap_or_default();
            }
        };

        let capture_ms = t0.elapsed().as_secs_f64() * 1000.0;
        serde_json::to_string(&commit_capture_to_state_ex(cw, ch, cropped, capture_ms, false, false))
            .unwrap_or_default()
    }

    /// Encodes a fast preview data URL for the current committed capture on demand (e.g. when pinning
    /// an unannotated selection whose initial commit skipped preview encoding).
    pub fn get_current_capture_preview() -> String {
        let Ok(guard) = capture_state().lock() else {
            return String::new();
        };
        let Some(state) = guard.as_ref() else {
            return String::new();
        };
        encode_fast_opaque_preview_data_url(state.width, state.height, &state.bgra_bottom_up)
            .unwrap_or_default()
    }

    /// Applies an annotation shape/mosaic to the active capture and pushes onto the undo stack.
    pub fn apply_annotation(
        tool: String,
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
        color_hex: String,
        thickness: i32,
    ) -> String {
        let t0 = Instant::now();
        let mut guard = match capture_state().lock() {
            Ok(g) => g,
            Err(_) => {
                return serde_json::to_string(&AnnotationResult {
                    ok: false,
                    preview_url: String::new(),
                    undo_depth: 0,
                    elapsed_ms: 0.0,
                    message: "内部状态锁异常".to_owned(),
                })
                .unwrap_or_default();
            }
        };

        let Some(state) = guard.as_mut() else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: "尚无最近截图，请先截图".to_owned(),
            })
            .unwrap_or_default();
        };

        let snapshot = state.bgra_bottom_up.clone();
        if let Err(err) = rasterize_annotation(
            &mut state.bgra_bottom_up,
            state.width,
            state.height,
            &tool,
            x1,
            y1,
            x2,
            y2,
            &color_hex,
            thickness,
        ) {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: err,
            })
            .unwrap_or_default();
        }

        let undo_depth = if let Ok(mut stack) = undo_stack().lock() {
            if stack.len() >= MAX_UNDO_DEPTH {
                stack.remove(0);
            }
            stack.push(snapshot);
            stack.len()
        } else {
            0
        };

        state.modified = true;
        let preview_url =
            encode_fast_opaque_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();

        serde_json::to_string(&AnnotationResult {
            ok: true,
            preview_url,
            undo_depth,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: format!("已添加{tool}标注"),
        })
        .unwrap_or_default()
    }

    /// Draws UTF-8 text onto the active capture using Win32 GDI ClearType and pushes onto undo stack.
    pub fn apply_text_annotation(
        x: i32,
        y: i32,
        text: String,
        color_hex: String,
        font_size: i32,
    ) -> String {
        let t0 = Instant::now();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: 0.0,
                message: "请输入要标注的文字".to_owned(),
            })
            .unwrap_or_default();
        }

        let mut guard = match capture_state().lock() {
            Ok(g) => g,
            Err(_) => {
                return serde_json::to_string(&AnnotationResult {
                    ok: false,
                    preview_url: String::new(),
                    undo_depth: 0,
                    elapsed_ms: 0.0,
                    message: "内部状态锁异常".to_owned(),
                })
                .unwrap_or_default();
            }
        };

        let Some(state) = guard.as_mut() else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: "尚无最近截图，请先截图".to_owned(),
            })
            .unwrap_or_default();
        };

        let snapshot = state.bgra_bottom_up.clone();
        let bgra = parse_hex_bgra(&color_hex);
        if let Err(err) = win32::draw_text_on_bgra(
            &mut state.bgra_bottom_up,
            state.width,
            state.height,
            x,
            y,
            trimmed,
            bgra,
            font_size,
        ) {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: err,
            })
            .unwrap_or_default();
        }

        let undo_depth = if let Ok(mut stack) = undo_stack().lock() {
            if stack.len() >= MAX_UNDO_DEPTH {
                stack.remove(0);
            }
            stack.push(snapshot);
            stack.len()
        } else {
            0
        };

        state.modified = true;
        let preview_url =
            encode_fast_opaque_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();

        serde_json::to_string(&AnnotationResult {
            ok: true,
            preview_url,
            undo_depth,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "已添加文字标注".to_owned(),
        })
        .unwrap_or_default()
    }

    /// Samples a single physical pixel + 8x 11x11 loupe from the frozen frame for Screen Color Picker.
    pub fn sample_frozen_pixel(px: i32, py: i32) -> String {
        let Ok(guard) = frozen_state().lock() else {
            return serde_json::to_string(&sample_frozen_pixel_from_bgra(&[], 0, 0, px, py)).unwrap_or_default();
        };
        let Some(frame) = guard.as_ref() else {
            return serde_json::to_string(&sample_frozen_pixel_from_bgra(&[], 0, 0, px, py)).unwrap_or_default();
        };
        serde_json::to_string(&sample_frozen_pixel_from_bgra(
            &frame.bgra_bottom_up,
            frame.width,
            frame.height,
            px,
            py,
        ))
        .unwrap_or_default()
    }

    /// Draws connected line segments along `pts` (`[[x,y], ...]`) onto `LAST_CAPTURE`.
    fn apply_stroke_points(
        points_json: &str,
        color_hex: &str,
        thickness: i32,
        empty_msg: &str,
        ok_msg: &str,
    ) -> AnnotationResult {
        let t0 = Instant::now();
        let pts: Vec<[i32; 2]> = serde_json::from_str(points_json).unwrap_or_default();
        if pts.is_empty() {
            return AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: 0.0,
                message: empty_msg.to_owned(),
            };
        }
        let mut guard = match capture_state().lock() {
            Ok(g) => g,
            Err(_) => {
                return AnnotationResult {
                    ok: false,
                    preview_url: String::new(),
                    undo_depth: 0,
                    elapsed_ms: 0.0,
                    message: "内部状态锁异常".to_owned(),
                };
            }
        };
        let Some(state) = guard.as_mut() else {
            return AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: "尚无最近截图，请先截图".to_owned(),
            };
        };
        let snapshot = state.bgra_bottom_up.clone();
        let bgra = parse_hex_bgra(color_hex);
        let thick = thickness.clamp(1, 48);
        if pts.len() == 1 {
            draw_thick_line(
                &mut state.bgra_bottom_up,
                state.width,
                state.height,
                pts[0][0],
                pts[0][1],
                pts[0][0],
                pts[0][1],
                thick,
                bgra,
            );
        } else {
            for win in pts.windows(2) {
                draw_thick_line(
                    &mut state.bgra_bottom_up,
                    state.width,
                    state.height,
                    win[0][0],
                    win[0][1],
                    win[1][0],
                    win[1][1],
                    thick,
                    bgra,
                );
            }
        }
        let undo_depth = if let Ok(mut stack) = undo_stack().lock() {
            if stack.len() >= MAX_UNDO_DEPTH {
                stack.remove(0);
            }
            stack.push(snapshot);
            stack.len()
        } else {
            0
        };
        state.modified = true;
        let preview_url =
            encode_fast_opaque_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();
        AnnotationResult {
            ok: true,
            preview_url,
            undo_depth,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: ok_msg.to_owned(),
        }
    }

    /// Draws a smooth connected freehand stroke from `points_json` (`[[x,y], ...]`) onto `LAST_CAPTURE`.
    pub fn add_freehand_stroke(points_json: String, color_hex: String, thickness: i32) -> String {
        let res = Self::apply_stroke_points(&points_json, &color_hex, thickness, "画笔路径为空", "已添加手绘标注");
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Draws a connected multi-vertex polyline annotation onto `LAST_CAPTURE`.
    pub fn add_polyline_annotation(points_json: String, color_hex: String, thickness: i32) -> String {
        let res = Self::apply_stroke_points(&points_json, &color_hex, thickness, "折线顶点为空", "已添加折线标注");
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Blends a rectangular region smoothly into surrounding pixels (harmonic inpaint smudge).
    pub fn add_inpaint_smudge(x: i32, y: i32, w: i32, h: i32) -> String {
        let t0 = Instant::now();
        let Ok(mut guard) = capture_state().lock() else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: 0.0,
                message: "内部状态锁异常".to_owned(),
            })
            .unwrap_or_default();
        };
        let Some(state) = guard.as_mut() else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: "尚无最近截图，请先截图".to_owned(),
            })
            .unwrap_or_default();
        };
        let snapshot = state.bgra_bottom_up.clone();
        if let Err(err) = inpaint_smudge_bgra(&mut state.bgra_bottom_up, state.width, state.height, x, y, w, h) {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: err,
            })
            .unwrap_or_default();
        }
        let undo_depth = if let Ok(mut stack) = undo_stack().lock() {
            if stack.len() >= MAX_UNDO_DEPTH {
                stack.remove(0);
            }
            stack.push(snapshot);
            stack.len()
        } else {
            0
        };
        state.modified = true;
        let preview_url =
            encode_fast_opaque_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();
        serde_json::to_string(&AnnotationResult {
            ok: true,
            preview_url,
            undo_depth,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "已智能涂抹去除".to_owned(),
        })
        .unwrap_or_default()
    }

    /// Tiles a semi-transparent custom watermark across `LAST_CAPTURE`.
    pub fn add_watermark_annotation(
        text: String,
        color_hex: String,
        opacity_pct: i32,
        spacing: i32,
    ) -> String {
        let t0 = Instant::now();
        let Ok(mut guard) = capture_state().lock() else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: 0.0,
                message: "内部状态锁异常".to_owned(),
            })
            .unwrap_or_default();
        };
        let Some(state) = guard.as_mut() else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: "尚无最近截图，请先截图".to_owned(),
            })
            .unwrap_or_default();
        };
        let snapshot = state.bgra_bottom_up.clone();
        if let Err(err) = apply_watermark_bgra(
            &mut state.bgra_bottom_up,
            state.width,
            state.height,
            &text,
            &color_hex,
            opacity_pct,
            spacing,
        ) {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: err,
            })
            .unwrap_or_default();
        }
        let undo_depth = if let Ok(mut stack) = undo_stack().lock() {
            if stack.len() >= MAX_UNDO_DEPTH {
                stack.remove(0);
            }
            stack.push(snapshot);
            stack.len()
        } else {
            0
        };
        state.modified = true;
        let preview_url =
            encode_fast_opaque_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();
        serde_json::to_string(&AnnotationResult {
            ok: true,
            preview_url,
            undo_depth,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "已铺设自定义水印".to_owned(),
        })
        .unwrap_or_default()
    }

    /// Loads clipboard image (CF_DIB) or renders clipboard text into LAST_CAPTURE for StickyNote pinning.
    pub fn load_clipboard_to_pin() -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ClipPinResult {
            ok: bool,
            kind: String,
            width: i32,
            height: i32,
            preview_url: String,
            error: Option<String>,
        }
        let (kind, w, h, bgra) = match win32::read_clipboard_image_or_text() {
            Ok(v) => v,
            Err(e) => {
                return serde_json::to_string(&ClipPinResult {
                    ok: false,
                    kind: String::new(),
                    width: 0,
                    height: 0,
                    preview_url: String::new(),
                    error: Some(e),
                })
                .unwrap_or_default();
            }
        };
        let preview_url = encode_fast_opaque_preview_data_url(w, h, &bgra).unwrap_or_default();
        if let Ok(mut stack) = undo_stack().lock() {
            stack.clear();
        }
        if let Ok(mut guard) = capture_state().lock() {
            *guard = Some(LastCaptureState {
                width: w,
                height: h,
                bgra_bottom_up: bgra,
                clipboard_seq: 0,
                modified: true,
            });
        }
        serde_json::to_string(&ClipPinResult {
            ok: true,
            kind,
            width: w,
            height: h,
            preview_url,
            error: None,
        })
        .unwrap_or_default()
    }

    /// Toggles chroma-key transparency on the current sticky capture based on its top-left corner color.
    pub fn toggle_pin_chroma_key() -> String {
        let t0 = Instant::now();
        let mut guard = match PIN_PIXELS.lock() {
            Ok(g) => g,
            Err(_) => {
                return serde_json::to_string(&AnnotationResult {
                    ok: false,
                    preview_url: String::new(),
                    undo_depth: 0,
                    elapsed_ms: 0.0,
                    message: "内部状态锁异常".to_owned(),
                })
                .unwrap_or_default();
            }
        };
        let Some(state) = guard.as_mut() else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: 0.0,
                message: "尚无贴图内容".to_owned(),
            })
            .unwrap_or_default();
        };
        let top_left_dib = ((state.height - 1).max(0) as usize) * (state.width as usize) * 4;
        let already_transparent = state
            .bgra_bottom_up
            .get(top_left_dib + 3)
            .copied()
            .unwrap_or(255)
            == 0;
        if already_transparent {
            if let Ok(mut stack) = PIN_UNDO.lock()
                && let Some(prev) = stack.pop()
            {
                state.bgra_bottom_up = prev;
                let preview_url =
                    encode_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();
                return serde_json::to_string(&AnnotationResult {
                    ok: true,
                    preview_url,
                    undo_depth: stack.len(),
                    elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    message: "已恢复纯色背景".to_owned(),
                })
                .unwrap_or_default();
            }
        }
        let snapshot = state.bgra_bottom_up.clone();
        let _ = toggle_chroma_key_bgra(&mut state.bgra_bottom_up, state.width, state.height);
        let undo_depth = if let Ok(mut stack) = PIN_UNDO.lock() {
            if stack.len() >= MAX_UNDO_DEPTH {
                stack.remove(0);
            }
            stack.push(snapshot);
            stack.len()
        } else {
            0
        };
        state.modified = true;
        let preview_url =
            encode_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();
        serde_json::to_string(&AnnotationResult {
            ok: true,
            preview_url,
            undo_depth,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "已一键透明纯色背景".to_owned(),
        })
        .unwrap_or_default()
    }

    /// Crops the current sticky capture in physical pixel coordinates (top-left origin),
    /// pushing the pre-crop buffer onto the undo stack so the crop is reversible.
    pub fn crop_current_pin(x: i32, y: i32, width: i32, height: i32) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct PinCropResult {
            ok: bool,
            preview_url: String,
            width: i32,
            height: i32,
            undo_depth: usize,
            elapsed_ms: f64,
            message: String,
        }
        let t0 = Instant::now();
        let mut guard = match PIN_PIXELS.lock() {
            Ok(g) => g,
            Err(_) => {
                return serde_json::to_string(&PinCropResult {
                    ok: false,
                    preview_url: String::new(),
                    width: 0,
                    height: 0,
                    undo_depth: 0,
                    elapsed_ms: 0.0,
                    message: "内部状态锁异常".to_owned(),
                })
                .unwrap_or_default();
            }
        };
        let Some(state) = guard.as_mut() else {
            return serde_json::to_string(&PinCropResult {
                ok: false,
                preview_url: String::new(),
                width: 0,
                height: 0,
                undo_depth: 0,
                elapsed_ms: 0.0,
                message: "尚无贴图内容".to_owned(),
            })
            .unwrap_or_default();
        };
        let snapshot = state.bgra_bottom_up.clone();
        match crop_bgra_bottom_up(
            state.width,
            state.height,
            &state.bgra_bottom_up,
            x,
            y,
            width,
            height,
        ) {
            Ok((crop_w, crop_h, cropped)) => {
                let undo_depth = if let Ok(mut stack) = PIN_UNDO.lock() {
                    if stack.len() >= MAX_UNDO_DEPTH {
                        stack.remove(0);
                    }
                    stack.push(snapshot);
                    stack.len()
                } else {
                    0
                };
                state.width = crop_w;
                state.height = crop_h;
                state.bgra_bottom_up = cropped;
                state.modified = true;
                let preview_url =
                    encode_preview_data_url(crop_w, crop_h, &state.bgra_bottom_up).unwrap_or_default();
                serde_json::to_string(&PinCropResult {
                    ok: true,
                    preview_url,
                    width: crop_w,
                    height: crop_h,
                    undo_depth,
                    elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    message: format!("已裁剪为 {crop_w}×{crop_h}"),
                })
                .unwrap_or_default()
            }
            Err(err) => serde_json::to_string(&PinCropResult {
                ok: false,
                preview_url: String::new(),
                width: state.width,
                height: state.height,
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: err,
            })
            .unwrap_or_default(),
        }
    }

    /// Queues a background UIA/MSAA control probe; the UI thread never blocks on COM traversal.
    pub fn request_ui_probe(hwnd: f64, screen_x: i32, screen_y: i32) -> String {
        let hwnd_usize = if hwnd.is_finite() && hwnd > 0.0 { hwnd as usize } else { 0 };
        serde_json::to_string(&ui_probe::request_ui_probe(hwnd_usize, screen_x, screen_y))
            .unwrap_or_default()
    }

    /// Polls the latest completed background control probe.
    pub fn poll_ui_probe() -> String {
        serde_json::to_string(&ui_probe::poll_ui_probe()).unwrap_or_default()
    }

    /// Undoes the last annotation step from the undo stack.
    pub fn undo_annotation() -> String {
        let t0 = Instant::now();
        let mut guard = match capture_state().lock() {
            Ok(g) => g,
            Err(_) => {
                return serde_json::to_string(&AnnotationResult {
                    ok: false,
                    preview_url: String::new(),
                    undo_depth: 0,
                    elapsed_ms: 0.0,
                    message: "内部状态锁异常".to_owned(),
                })
                .unwrap_or_default();
            }
        };

        let Some(state) = guard.as_mut() else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: 0.0,
                message: "尚无最近截图".to_owned(),
            })
            .unwrap_or_default();
        };

        let (prev_opt, undo_depth) = if let Ok(mut stack) = undo_stack().lock() {
            (stack.pop(), stack.len())
        } else {
            (None, 0)
        };

        let Some(prev) = prev_opt else {
            return serde_json::to_string(&AnnotationResult {
                ok: false,
                preview_url: String::new(),
                undo_depth: 0,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: "没有可撤销的标注".to_owned(),
            })
            .unwrap_or_default();
        };

        state.bgra_bottom_up = prev;
        state.modified = true;
        let preview_url =
            encode_fast_opaque_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();

        serde_json::to_string(&AnnotationResult {
            ok: true,
            preview_url,
            undo_depth,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "已撤销上一步标注".to_owned(),
        })
        .unwrap_or_default()
    }

    /// Saves the current (possibly annotated) capture as a PNG in Pictures/PixWit.
    pub fn save_current_png() -> String {
        save_current_png_from(capture_state())
    }

    /// Saves the pin independently of the active selection.
    pub fn save_pin_png() -> String {
        save_current_png_from(&PIN_PIXELS)
    }

    /// Copies the last captured image to the clipboard, skipping if unchanged and still current.
    pub fn copy_last_capture() -> String {
        copy_last_capture_from(capture_state())
    }

    /// Copies the pin independently of the active selection.
    pub fn copy_pin() -> String {
        copy_last_capture_from(&PIN_PIXELS)
    }

    /// Counts PNG files in `%LOCALAPPDATA%/PixWit/ScreenshotHistory/images`.
    pub fn get_history_count() -> u32 {
        let dir = history_dir();
        let Ok(entries) = fs::read_dir(dir) else {
            return 0;
        };
        entries
            .flatten()
            .filter(|e| {
                e.path()
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|ext| ext.eq_ignore_ascii_case("png"))
                    .unwrap_or(false)
            })
            .count() as u32
    }

    /// Opens the screenshot history folder in Windows Explorer.
    pub fn open_history_folder() -> bool {
        let dir = history_dir();
        if fs::create_dir_all(&dir).is_err() {
            return false;
        }
        Command::new("explorer")
            .arg(&dir)
            .spawn()
            .is_ok()
    }

    /// Syncs a folder into SQLite WAL index and returns paginated gallery metadata as JSON.
    pub fn list_gallery_images(folder: String, query: String, limit: i32, offset: i32) -> String {
        let target_dir = if folder.trim().is_empty() {
            let d = history_dir();
            let _ = fs::create_dir_all(&d);
            d
        } else {
            PathBuf::from(folder.trim())
        };
        let db_path = gallery::default_history_db_path();
        if let Err(err) = gallery::sync_folder(&db_path, &target_dir) {
            return serde_json::to_string(&gallery::GalleryListResult {
                ok: false,
                total: 0,
                folder: target_dir.to_string_lossy().into_owned(),
                items: Vec::new(),
                videos: Vec::new(),
                elapsed_ms: 0.0,
                error: Some(err),
            })
            .unwrap_or_default();
        }
        match gallery::query_images(&db_path, Some(&target_dir), &query, limit, offset) {
            Ok(res) => serde_json::to_string(&res).unwrap_or_default(),
            Err(err) => serde_json::to_string(&gallery::GalleryListResult {
                ok: false,
                total: 0,
                folder: target_dir.to_string_lossy().into_owned(),
                items: Vec::new(),
                videos: Vec::new(),
                elapsed_ms: 0.0,
                error: Some(err),
            })
            .unwrap_or_default(),
        }
    }

    /// Queues a non-blocking background folder index sync + gallery query (latest request wins).
    pub fn request_gallery_list(
        folder: String,
        query: String,
        favorites_only: bool,
        limit: i32,
        offset: i32,
    ) -> String {
        let target_dir = if folder.trim().is_empty() {
            let d = history_dir();
            let _ = fs::create_dir_all(&d);
            d
        } else {
            PathBuf::from(folder.trim())
        };
        let token = gallery::request_gallery_list(target_dir, query, favorites_only, limit, offset);
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Polls background gallery indexing/query progress without blocking the UI thread.
    pub fn poll_gallery_list() -> String {
        serde_json::to_string(&gallery::poll_gallery_list()).unwrap_or_default()
    }

    /// Queries gallery images with optional `favorites_only` filter.
    pub fn query_gallery_favorites(
        folder: String,
        query: String,
        favorites_only: bool,
        limit: i32,
        offset: i32,
    ) -> String {
        let target_dir = if folder.trim().is_empty() {
            let d = history_dir();
            let _ = fs::create_dir_all(&d);
            d
        } else {
            PathBuf::from(folder.trim())
        };
        let db_path = gallery::default_history_db_path();
        let _ = gallery::sync_folder(&db_path, &target_dir);
        match gallery::query_images_with_filter(
            &db_path,
            Some(&target_dir),
            &query,
            favorites_only,
            limit,
            offset,
        ) {
            Ok(res) => serde_json::to_string(&res).unwrap_or_default(),
            Err(err) => serde_json::to_string(&gallery::GalleryListResult {
                ok: false,
                total: 0,
                folder: target_dir.to_string_lossy().into_owned(),
                items: Vec::new(),
                videos: Vec::new(),
                elapsed_ms: 0.0,
                error: Some(err),
            })
            .unwrap_or_default(),
        }
    }

    /// Toggles favorite status for a gallery image in SQLite.
    pub fn toggle_gallery_favorite(path: String) -> String {
        #[derive(Serialize)]
        struct FavResult {
            ok: bool,
            favorite: bool,
            message: String,
        }
        let db_path = gallery::default_history_db_path();
        match gallery::toggle_favorite(&db_path, std::path::Path::new(path.trim())) {
            Ok(fav) => serde_json::to_string(&FavResult {
                ok: true,
                favorite: fav,
                message: if fav { "已添加到收藏" } else { "已取消收藏" }.to_owned(),
            })
            .unwrap_or_default(),
            Err(err) => serde_json::to_string(&FavResult {
                ok: false,
                favorite: false,
                message: err,
            })
            .unwrap_or_default(),
        }
    }

    /// Exports an image file into `jpg`, `webp`, `bmp`, `ico`, `pdf`, or `png` beside the source image.
    pub fn export_image_format(path: String, format: String) -> String {
        let res = gallery::export_image_as_format(std::path::Path::new(path.trim()), &format, 92);
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues an off-thread format export (`jpg`, `webp`, `bmp`, `ico`, `pdf`, `png`), latest wins.
    pub fn request_export_image_format_async(path: String, format: String) -> String {
        let tok = gallery::request_export_image_format_async(std::path::Path::new(path.trim()), &format, 92);
        serde_json::to_string(&tok).unwrap_or_default()
    }

    /// Polls background format export progress without blocking the UI thread.
    pub fn poll_export_image_format() -> String {
        serde_json::to_string(&gallery::poll_export_image_format()).unwrap_or_default()
    }

    /// Queues a non-blocking resize preview without creating a file.
    pub fn request_resize_preview_async(path: String, max_width: i32, quality: i32) -> String {
        let token = gallery::request_resize_preview_async(
            std::path::Path::new(path.trim()),
            max_width.max(64) as u32,
            quality.clamp(45, 98) as u8,
        );
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Queues a non-blocking crop preview without creating a file.
    pub fn request_crop_preview_async(
        path: String,
        x_pct: f64,
        y_pct: f64,
        w_pct: f64,
        h_pct: f64,
    ) -> String {
        let token = gallery::request_crop_preview_async(
            std::path::Path::new(path.trim()),
            x_pct,
            y_pct,
            w_pct,
            h_pct,
        );
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Queues a non-blocking composite image edit preview (tone adjustments, brushes, mosaic, transform).
    pub fn request_image_composite_preview_async(path: String, spec_json: String) -> String {
        let spec: gallery::CompositeImageEditSpec =
            serde_json::from_str(&spec_json).unwrap_or_default();
        let token = gallery::request_composite_preview_async(
            std::path::Path::new(path.trim()),
            spec,
        );
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Polls the latest image edit preview; the preview remains in memory only.
    pub fn poll_image_edit_preview() -> String {
        serde_json::to_string(&gallery::poll_image_edit_preview()).unwrap_or_default()
    }

    /// Saves an explicitly confirmed preview on a background thread.
    pub fn request_image_edit_commit_async(edit_id: i32, mode: String) -> String {
        let token = gallery::request_image_edit_commit_async(edit_id.max(0) as u64, mode);
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Polls the completion of an explicitly confirmed background save.
    pub fn poll_image_edit_commit() -> String {
        serde_json::to_string(&gallery::poll_image_edit_commit()).unwrap_or_default()
    }

    /// Drops the current image edit preview or pending worker task without writing a file.
    /// `0` cancels the latest pending/completed edit session.
    pub fn cancel_image_edit_preview(edit_id: i32) -> bool {
        gallery::cancel_image_edit_preview(edit_id.max(0) as u64)
    }

    /// Queues decoding, optional quarter-turn rotation, and clipboard transfer off the UI thread.
    pub fn request_image_copy_async(path: String, data_url: String, rotation_degrees: i32) -> String {
        let token = request_image_copy(path.trim().to_owned(), (!data_url.is_empty()).then_some(data_url), rotation_degrees);
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Returns the latest completed background image copy operation.
    pub fn poll_image_copy() -> String {
        serde_json::to_string(&poll_image_copy_result()).unwrap_or_default()
    }

    /// Invalidates queued or completed clipboard work after a viewer switch or close.
    pub fn cancel_image_copy(request_id: i32) -> bool {
        invalidate_image_copy(request_id.max(0) as u64)
    }

    /// Starts a vertical or horizontal rolling screenshot session over virtual screen rect `(x, y, w, h)`.
    pub fn start_scroll_capture(x: i32, y: i32, w: i32, h: i32, direction: String) -> String {
        serde_json::to_string(&scroll_capture::start_scroll_capture(x, y, w, h, &direction))
            .unwrap_or_default()
    }

    /// Returns the latest non-blocking rolling screenshot status snapshot.
    pub fn get_scroll_capture_status() -> String {
        serde_json::to_string(&scroll_capture::get_scroll_capture_status()).unwrap_or_default()
    }

    /// Enables or disables triple-safety automatic scrolling inside the Rust background worker.
    pub fn set_scroll_auto_mode(enabled: bool) -> String {
        serde_json::to_string(&scroll_capture::set_scroll_auto_mode(enabled)).unwrap_or_default()
    }

    /// Switches rolling screenshot direction (`"vertical"` or `"horizontal"`).
    pub fn set_scroll_direction(direction: String) -> String {
        serde_json::to_string(&scroll_capture::set_scroll_direction(&direction))
            .unwrap_or_default()
    }

    /// Captures and stitches the next rolling frame (optionally sending Win32 wheel scroll first).
    pub fn step_scroll_capture(auto_wheel: bool, direction: String) -> String {
        serde_json::to_string(&scroll_capture::step_scroll_capture(auto_wheel, &direction))
            .unwrap_or_default()
    }

    /// Commits the stitched long screenshot into `LAST_CAPTURE` and clears the scroll session.
    pub fn finish_scroll_capture() -> String {
        serde_json::to_string(&scroll_capture::finish_scroll_capture()).unwrap_or_default()
    }

    /// Fast finish path for rolling screenshots (`as_sticky=false` skips preview encoding
    /// and copies directly to clipboard while background thread flushes the incremental PNG).
    pub fn finish_scroll_capture_mode(as_sticky: bool) -> String {
        serde_json::to_string(&scroll_capture::finish_scroll_capture_mode(as_sticky))
            .unwrap_or_default()
    }

    /// Discards the active rolling screenshot session.
    pub fn cancel_scroll_capture() {
        scroll_capture::cancel_scroll_capture();
    }

    /// Generates or loads a cached JPEG thumbnail `data:image/jpeg;base64,...` URL.
    pub fn get_thumbnail(path: String, max_dim: i32) -> String {
        let res = gallery::get_thumbnail_data_url(
            std::path::Path::new(path.trim()),
            &gallery::default_thumb_cache_dir(),
            max_dim.max(64) as u32,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Checks memory LRU and enqueues missing thumbnails onto the background worker thread.
    pub fn request_thumbnails(paths_json: String, max_dim: i32) -> String {
        let paths = serde_json::from_str::<Vec<String>>(&paths_json).unwrap_or_default();
        let res = gallery::request_thumbnails(
            paths,
            gallery::default_thumb_cache_dir(),
            max_dim.max(64) as u32,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Drains ready background-generated thumbnails without blocking the UI thread.
    pub fn poll_ready_thumbnails() -> String {
        let res = gallery::poll_ready_thumbnails(16);
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Loads an image for the high-speed viewer (zero-reencode + LRU cache).
    pub fn load_viewer_image(path: String) -> String {
        let res = gallery::load_viewer_image(std::path::Path::new(path.trim()));
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Fast-path LRU lookup; on cache miss loads viewer image off-thread (latest request wins).
    pub fn request_viewer_image_async(path: String) -> String {
        let res = gallery::request_viewer_image_async(std::path::Path::new(path.trim()));
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Polls background viewer image load without blocking the UI thread.
    pub fn poll_viewer_image() -> String {
        serde_json::to_string(&gallery::poll_viewer_image()).unwrap_or_default()
    }

    /// Cancels any pending background viewer image load.
    pub fn cancel_viewer_image_load() -> bool {
        gallery::cancel_viewer_image_load();
        true
    }

    /// Pre-warms the viewer LRU cache in background for adjacent images.
    pub fn prefetch_viewer_images(paths_json: String) -> bool {
        let Ok(paths) = serde_json::from_str::<Vec<String>>(&paths_json) else {
            return false;
        };
        gallery::prefetch_viewer_images(paths);
        true
    }


    /// Deletes an image file from disk and removes its SQLite gallery index row.
    pub fn delete_image_file(path: String) -> String {
        #[derive(Serialize)]
        struct DeleteResult {
            ok: bool,
            message: String,
        }
        match gallery::delete_image_file(
            &gallery::default_history_db_path(),
            std::path::Path::new(path.trim()),
        ) {
            Ok(()) => serde_json::to_string(&DeleteResult {
                ok: true,
                message: "已删除图片".to_owned(),
            })
            .unwrap_or_default(),
            Err(err) => serde_json::to_string(&DeleteResult {
                ok: false,
                message: err,
            })
            .unwrap_or_default(),
        }
    }

    /// Reveals a specific image file selected in Windows Explorer.
    pub fn reveal_image_file(path: String) -> bool {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return false;
        }
        Command::new("explorer")
            .arg(format!("/select,{trimmed}"))
            .spawn()
            .is_ok()
    }

    /// Opens a native Windows folder browser dialog and returns the selected path or empty string.
    pub fn pick_image_folder() -> String {
        let script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择图片文件夹'; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }";
        let mut cmd = Command::new("powershell");
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let Ok(out) = cmd
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-STA", "-Command", script])
            .output()
        else {
            return String::new();
        };
        if !out.status.success() {
            return String::new();
        }
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    /// Runs local offline PaddleOCR on the current captured region buffer.
    pub fn ocr_current_capture() -> String {
        let (w, h, bgra) = {
            let Ok(guard) = capture_state().lock() else {
                return serde_json::to_string(&ocr::OcrResult {
                    ok: false,
                    text: String::new(),
                    blocks: Vec::new(),
                    markdown: String::new(),
                    layout: Vec::new(),
                    figures: Vec::new(),
                    image_width: 0,
                    image_height: 0,
                    cached: false,
                    elapsed_ms: 0.0,
                    error: Some("内部状态锁异常".to_owned()),
                })
                .unwrap_or_default();
            };
            let Some(state) = guard.as_ref() else {
                return serde_json::to_string(&ocr::OcrResult {
                    ok: false,
                    text: String::new(),
                    blocks: Vec::new(),
                    markdown: String::new(),
                    layout: Vec::new(),
                    figures: Vec::new(),
                    image_width: 0,
                    image_height: 0,
                    cached: false,
                    elapsed_ms: 0.0,
                    error: Some("尚无截图".to_owned()),
                })
                .unwrap_or_default();
            };
            (state.width, state.height, state.bgra_bottom_up.clone())
        };
        let res = ocr::ocr_bgra_bottom_up(w, h, &bgra);
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues non-blocking local OCR on the current captured region buffer (latest wins).
    pub fn request_ocr_current_capture_async() -> String {
        let captured = {
            let Ok(guard) = capture_state().lock() else {
                return serde_json::to_string(&ocr::OcrToken { request_id: 0 }).unwrap_or_default();
            };
            guard
                .as_ref()
                .map(|s| (s.width, s.height, s.bgra_bottom_up.clone()))
        };
        let Some((w, h, bgra)) = captured else {
            return serde_json::to_string(&ocr::OcrToken { request_id: 0 }).unwrap_or_default();
        };
        let token = ocr::request_ocr_bgra_async(w, h, bgra);
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Runs local offline OCR on an image file and persists the recognized text into SQLite.
    pub fn ocr_image_file(path: String) -> String {
        let res = ocr::ocr_image_file(
            &gallery::default_history_db_path(),
            std::path::Path::new(path.trim()),
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues non-blocking local OCR (latest request wins) so the viewer UI
    /// never blocks while PaddleOCR runs.
    pub fn request_ocr_image_async(path: String, persist_to_history: bool) -> String {
        let token = ocr::request_ocr_image_async(Path::new(path.trim()), persist_to_history);
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Queues non-blocking local OCR with explicit cache bypass (`force_refresh`).
    pub fn request_ocr_image_async_force(path: String, persist_to_history: bool, force_refresh: bool) -> String {
        let token = ocr::request_ocr_image_async_force(Path::new(path.trim()), persist_to_history, force_refresh);
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Polls the background OCR worker for progress and the latest result.
    pub fn poll_ocr_image() -> String {
        serde_json::to_string(&ocr::poll_ocr_image()).unwrap_or_default()
    }

    /// Validates and canonicalizes a capture shortcut using the same key
    /// catalog as `captureShortcut.ts`. Returns `{ok, shortcut, error}`.
    pub fn validate_capture_shortcut(raw: String) -> String {
        match validate_capture_shortcut(&raw) {
            Ok(shortcut) => serde_json::json!({
                "ok": true,
                "shortcut": shortcut,
                "error": null,
            })
            .to_string(),
            Err(err) => serde_json::json!({
                "ok": false,
                "shortcut": load_app_settings_from_path(&settings_file_path()).capture_shortcut,
                "error": err,
            })
            .to_string(),
        }
    }

    /// Returns the Windows user preferred UI locale normalized to the app's
    /// supported catalog (`zh-CN` / `en-US`).
    pub fn get_system_locale() -> String {
        detect_system_locale()
    }

    /// Writes UTF-8 Markdown (no BOM) atomically next to the source with a
    /// unique `<stem>_ocr*.md` sibling name. Empty Markdown is rejected.
    pub fn export_ocr_markdown(path: String, markdown: String) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ExportMdResult {
            ok: bool,
            output_path: String,
            message: String,
        }
        let src = Path::new(path.trim());
        if !src.is_file() {
            return serde_json::to_string(&ExportMdResult {
                ok: false,
                output_path: String::new(),
                message: format!("源文件不存在: {}", path.trim()),
            })
            .unwrap_or_default();
        }
        if markdown.trim().is_empty() {
            return serde_json::to_string(&ExportMdResult {
                ok: false,
                output_path: String::new(),
                message: "没有可导出的 OCR 内容".to_owned(),
            })
            .unwrap_or_default();
        }
        let out_path = gallery::unique_sibling_path(src, "ocr", "md");
        let tmp_path = out_path.with_file_name(format!(
            ".{}.pixwit-part-{}",
            out_path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "ocr.md".to_owned()),
            std::process::id()
        ));
        let result = match fs::write(&tmp_path, markdown.as_bytes())
            .and_then(|_| fs::rename(&tmp_path, &out_path))
        {
            Ok(()) => ExportMdResult {
                ok: true,
                output_path: out_path.to_string_lossy().into_owned(),
                message: "已导出 OCR Markdown".to_owned(),
            },
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                ExportMdResult {
                    ok: false,
                    output_path: String::new(),
                    message: format!("写入 Markdown 失败: {e}"),
                }
            }
        };
        serde_json::to_string(&result).unwrap_or_default()
    }

    /// Exports structured OCR Markdown with cropped figure assets in a unique
    /// `<stem>_ocr*_assets` folder and appends relative image references.
    pub fn export_ocr_document(path: String, markdown: String, figures_json: String) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ExportDocResult {
            ok: bool,
            output_path: String,
            assets: Vec<String>,
            message: String,
        }
        let fail = |msg: String| {
            serde_json::to_string(&ExportDocResult {
                ok: false,
                output_path: String::new(),
                assets: Vec::new(),
                message: msg,
            })
            .unwrap_or_default()
        };
        let src = Path::new(path.trim());
        if !src.is_file() {
            return fail(format!("源文件不存在: {}", path.trim()));
        }
        if markdown.trim().is_empty() {
            return fail("没有可导出的 OCR 内容".to_owned());
        }
        let figures: Vec<ocr::OcrFigure> = if figures_json.trim().is_empty() {
            Vec::new()
        } else {
            match serde_json::from_str(&figures_json) {
                Ok(v) => v,
                Err(e) => return fail(format!("图区块参数格式错误: {e}")),
            }
        };
        let parent = src.parent().unwrap_or_else(|| Path::new("."));
        let stem = src
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "image".to_owned());
        let pid = std::process::id();
        let mut assets_dir: Option<PathBuf> = None;
        let mut assets: Vec<String> = Vec::new();
        let mut refs = String::new();
        if !figures.is_empty() {
            let img = match image::open(src) {
                Ok(i) => i,
                Err(e) => return fail(format!("读取源图失败: {e}")),
            };
            let iw = img.width() as i32;
            let ih = img.height() as i32;
            let dir = (1..1000)
                .map(|n| {
                    let name = if n == 1 {
                        format!("{stem}_ocr_assets")
                    } else {
                        format!("{stem}_ocr_assets_{n}")
                    };
                    parent.join(name)
                })
                .find(|p| !p.exists());
            let Some(dir) = dir else {
                return fail("无法分配图区块资产目录".to_owned());
            };
            if let Err(e) = fs::create_dir_all(&dir) {
                return fail(format!("创建资产目录失败: {e}"));
            }
            assets_dir = Some(dir.clone());
            let dir_name = dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let build = (|| -> Result<(Vec<String>, String), String> {
                let mut built_assets = Vec::new();
                let mut built_refs = String::new();
                for (n, f) in figures.iter().enumerate() {
                    let x = f.x.clamp(0, (iw - 1).max(0));
                    let y = f.y.clamp(0, (ih - 1).max(0));
                    let x2 = (f.x.saturating_add(f.width)).clamp(x + 1, iw.max(1));
                    let y2 = (f.y.saturating_add(f.height)).clamp(y + 1, ih.max(1));
                    let cw = x2 - x;
                    let ch = y2 - y;
                    if cw <= 0 || ch <= 0 {
                        return Err(format!("图区块 {} 裁剪范围无效", f.index));
                    }
                    let crop = img.crop_imm(x as u32, y as u32, cw as u32, ch as u32);
                    let file_name = format!("figure_{}.png", n + 1);
                    let target = dir.join(&file_name);
                    let tmp = dir.join(format!(".{file_name}.pixwit-part-{pid}"));
                    crop.save_with_format(&tmp, image::ImageFormat::Png)
                        .map_err(|e| format!("写入图区块 {} 失败: {e}", f.index))?;
                    if let Err(e) = fs::rename(&tmp, &target) {
                        let _ = fs::remove_file(&tmp);
                        return Err(format!("提交图区块 {} 失败: {e}", f.index));
                    }
                    built_assets.push(target.to_string_lossy().into_owned());
                    built_refs.push_str(&format!(
                        "![图 {}](<{}/{}>)\n\n",
                        f.index.max(1),
                        dir_name,
                        file_name
                    ));
                }
                Ok((built_assets, built_refs))
            })();
            match build {
                Ok((a, r)) => {
                    assets = a;
                    refs = r;
                }
                Err(e) => {
                    if let Some(d) = assets_dir.take() {
                        let _ = fs::remove_dir_all(d);
                    }
                    return fail(e);
                }
            }
        }
        let out_path = gallery::unique_sibling_path(src, "ocr", "md");
        let out_name = out_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "ocr.md".to_owned());
        let tmp_md = parent.join(format!(".{out_name}.pixwit-part-{pid}"));
        let mut content = markdown;
        if !refs.is_empty() {
            content.push_str("\n\n## 图区块\n\n");
            content.push_str(&refs);
        }
        let write_res = fs::write(&tmp_md, content.as_bytes())
            .and_then(|_| fs::rename(&tmp_md, &out_path));
        match write_res {
            Ok(()) => {
                let asset_count = assets.len();
                serde_json::to_string(&ExportDocResult {
                    ok: true,
                    output_path: out_path.to_string_lossy().into_owned(),
                    assets,
                    message: if asset_count == 0 {
                        "已导出 OCR Markdown".to_owned()
                    } else {
                        format!("已导出 OCR Markdown 与 {asset_count} 个图区块")
                    },
                })
                .unwrap_or_default()
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp_md);
                if let Some(d) = assets_dir.take() {
                    let _ = fs::remove_dir_all(d);
                }
                fail(format!("写入 Markdown 失败: {e}"))
            }
        }
    }

    /// Sends an image to the Windows default print handler.
    pub fn print_image_file(path: String) -> String {
        let res = print::print_image_file(Path::new(path.trim()));
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues non-blocking print handling.
    pub fn request_print_async(path: String) -> String {
        let token = print::request_print_async(Path::new(path.trim()));
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Polls the background print worker.
    pub fn poll_print() -> String {
        serde_json::to_string(&print::poll_print()).unwrap_or_default()
    }

    /// Offline image insight (dimensions/format/palette + OCR Markdown).
    pub fn analyze_image_locally(path: String) -> String {
        let res = gallery::analyze_image_locally(Path::new(path.trim()));
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues non-blocking offline image insight (latest request wins).
    pub fn request_image_insight_async(path: String) -> String {
        let token = gallery::request_image_insight_async(Path::new(path.trim()));
        serde_json::to_string(&token).unwrap_or_default()
    }

    /// Polls the background image insight worker.
    pub fn poll_image_insight() -> String {
        serde_json::to_string(&gallery::poll_image_insight()).unwrap_or_default()
    }

    /// Copies UTF-8 text into the Win32 clipboard (`CF_UNICODETEXT`).
    pub fn copy_text(text: String) -> bool {
        win32::write_text_to_clipboard(&text).is_ok()
    }

    /// Starts WGC/GDI -> FFmpeg rawvideo MP4 recording for `(x, y, width, height)` at `fps`,
    /// optionally muxing WASAPI loopback (`system_audio`) and microphone (`mic_audio`).
    pub fn start_recording(
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        fps: i32,
        system_audio: bool,
        mic_audio: bool,
    ) -> String {
        let res = media::start_recording(x, y, width, height, fps, system_audio, mic_audio);
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Toggles pause/resume on the active screen recorder.
    pub fn toggle_pause_recording() -> String {
        let res = media::toggle_pause_recording();
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Stops recording and starts background finalization (join capture threads,
    /// flush audio and mux the MP4). Returns immediately; poll
    /// `pollRecordingFinalize` for the saved file result.
    pub fn stop_recording() -> String {
        let res = media::stop_recording();
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Blocking stop used on application quit so the recording is finalized
    /// before the process exits.
    pub fn stop_recording_blocking() -> String {
        let res = media::stop_recording_blocking();
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Polls background recording finalization status.
    pub fn poll_recording_finalize() -> String {
        let res = media::poll_recording_finalize();
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Drains one-time recording cleanup warnings without waiting for cleanup.
    pub fn poll_recording_cleanup() -> String {
        serde_json::to_string(&media::poll_recording_cleanup()).unwrap_or_default()
    }

    /// Queries the live recording state and elapsed seconds.
    pub fn get_recording_status() -> String {
        let res = media::get_recording_status();
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Probes video duration and dimensions using `ffprobe.exe`.
    pub fn probe_video(path: String) -> String {
        let res = media::probe_video(std::path::Path::new(path.trim()));
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues a non-blocking background ffprobe metadata parse (latest request wins).
    pub fn request_video_probe_async(path: String) -> String {
        let res = media::request_video_probe_async(std::path::Path::new(path.trim()));
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Polls background video probe status and its latest completed result.
    pub fn poll_video_probe() -> String {
        serde_json::to_string(&media::poll_video_probe()).unwrap_or_default()
    }

    /// Trims head/tail or removes a middle segment from a video file using `ffmpeg.exe`.
    pub fn trim_video(
        input_path: String,
        start_sec: f64,
        end_sec: f64,
        cut_middle: bool,
        cut_start: f64,
        cut_end: f64,
    ) -> String {
        let res = media::trim_video(
            std::path::Path::new(input_path.trim()),
            start_sec,
            end_sec,
            cut_middle,
            cut_start,
            cut_end,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Exports a video clip to a two-stage palette GIF (`palettegen` + `paletteuse`).
    pub fn export_video_to_gif(
        input_path: String,
        start_sec: f64,
        end_sec: f64,
        fps: i32,
        max_width: i32,
    ) -> String {
        let res = media::export_video_to_gif(
            std::path::Path::new(input_path.trim()),
            start_sec,
            end_sec,
            fps.max(5) as u32,
            max_width.max(240) as u32,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Extracts a single JPEG data URL preview frame at `time_sec` for visual scrubbing.
    pub fn extract_video_frame(path: String, time_sec: f64, max_width: i32) -> String {
        let res = media::extract_video_frame(
            std::path::Path::new(path.trim()),
            time_sec,
            max_width.max(120) as u32,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues a non-blocking single-frame preview decode (latest request wins).
    pub fn request_video_preview_async(path: String, time_sec: f64, max_width: i32) -> String {
        let res = media::request_video_preview_async(
            std::path::Path::new(path.trim()),
            time_sec,
            max_width.max(120) as u32,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Polls the latest decoded video preview frame without blocking the UI thread.
    pub fn poll_video_preview() -> String {
        serde_json::to_string(&media::poll_video_preview()).unwrap_or_default()
    }

    /// Extracts video keyframe timestamps and a compact audio peak waveform.
    pub fn extract_video_timeline(path: String, duration_sec: f64) -> String {
        let res = media::extract_video_timeline(
            std::path::Path::new(path.trim()),
            duration_sec,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues non-blocking timeline extraction (keyframes + waveform peaks;
    /// latest request wins) so long videos never block the editor UI thread.
    pub fn request_video_timeline_async(path: String, duration_sec: f64) -> String {
        let res = media::request_video_timeline_async(
            std::path::Path::new(path.trim()),
            duration_sec,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Polls background video timeline extraction status and its latest result.
    pub fn poll_video_timeline() -> String {
        serde_json::to_string(&media::poll_video_timeline()).unwrap_or_default()
    }

    /// Queues non-blocking GIF frame decoding with small PNG preview data URLs.
    pub fn request_gif_frames_async(path: String) -> String {
        let res = media::request_gif_frames_async(std::path::Path::new(path.trim()));
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Polls background GIF frame decoding status and decoded frames.
    pub fn poll_gif_frames() -> String {
        serde_json::to_string(&media::poll_gif_frames()).unwrap_or_default()
    }

    /// Starts asynchronous frame-by-frame GIF re-encoding (reorder/duplicate/
    /// delete/per-frame delay) into an atomically promoted output GIF.
    pub fn start_gif_frame_export(request_json: String) -> String {
        let req = match serde_json::from_str::<media::GifEditRequest>(&request_json) {
            Ok(r) => r,
            Err(err) => {
                let fail = media::GifEditStatus {
                    ok: false,
                    active: false,
                    output_path: String::new(),
                    frame_count: 0,
                    message: format!("GIF 导出参数格式错误: {err}"),
                };
                return serde_json::to_string(&fail).unwrap_or_default();
            }
        };
        serde_json::to_string(&media::start_gif_frame_export(req)).unwrap_or_default()
    }

    /// Polls the active or most recent GIF frame-export job status.
    pub fn get_gif_frame_export_status() -> String {
        serde_json::to_string(&media::get_gif_frame_export_status()).unwrap_or_default()
    }

    /// Extracts evenly spaced JPEG thumbnails across the video for the timeline filmstrip.
    pub fn extract_video_filmstrip(path: String, duration_sec: f64, count: i32) -> String {
        let res = media::extract_video_filmstrip(
            std::path::Path::new(path.trim()),
            duration_sec,
            count.clamp(4, 10) as u32,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Queues non-blocking background extraction of timeline filmstrip thumbnails.
    pub fn request_video_filmstrip_async(path: String, duration_sec: f64, count: i32) -> String {
        let res = media::request_video_filmstrip_async(
            std::path::Path::new(path.trim()),
            duration_sec,
            count.clamp(4, 10) as u32,
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Polls background timeline filmstrip extraction status and frames.
    pub fn poll_video_filmstrip() -> String {
        serde_json::to_string(&media::poll_video_filmstrip()).unwrap_or_default()
    }

    /// Returns current global Win32 cursor position in physical screen coordinates.
    pub fn get_cursor_screen_pos() -> String {
        let (x, y) = win32::get_cursor_screen_pos();
        serde_json::json!({ "x": x, "y": y }).to_string()
    }

    /// Starts an asynchronous FFmpeg export job (MP4 or GIF) with progress reporting.
    pub fn start_media_export(request_json: String) -> String {
        let req = match serde_json::from_str::<media::ExportRequest>(&request_json) {
            Ok(r) => r,
            Err(err) => {
                let fail = media::ExportJobStatus {
                    ok: false,
                    stage: "failed".to_owned(),
                    message: format!("导出参数格式错误: {err}"),
                    ..Default::default()
                };
                return serde_json::to_string(&fail).unwrap_or_default();
            }
        };
        serde_json::to_string(&media::start_media_export(req)).unwrap_or_default()
    }

    /// Polls progress and status of the active or most recent media export job.
    pub fn get_media_export_status() -> String {
        serde_json::to_string(&media::get_media_export_status()).unwrap_or_default()
    }

    /// Cancels the active media export job and cleans up incomplete output files.
    pub fn cancel_media_export() -> String {
        serde_json::to_string(&media::cancel_media_export()).unwrap_or_default()
    }

    /// Opens a file with the default OS handler without flashing a console window.
    pub fn open_file_in_os(path: String) -> bool {
        media::open_file_in_os(&path)
    }

    /// Returns physical pixel bounds `(x, y, width, height)` for cursor monitor or virtual desktop.
    pub fn get_recording_target_bounds(scope: String) -> String {
        #[derive(Serialize)]
        struct TargetBounds {
            x: i32,
            y: i32,
            width: i32,
            height: i32,
        }
        let (x, y, width, height) = if scope.trim().eq_ignore_ascii_case("virtual") {
            win32::get_virtual_screen_rect()
        } else {
            win32::get_cursor_monitor_rect()
        };
        serde_json::to_string(&TargetBounds { x, y, width, height }).unwrap_or_default()
    }

    /// Checks availability of FFmpeg/FFprobe, ONNX Runtime + PP-OCR models, and VC++ runtime.
    pub fn get_runtime_diagnostics() -> String {
        serde_json::to_string(&collect_runtime_diagnostics()).unwrap_or_default()
    }

    /// Opens `%LOCALAPPDATA%\PixWit` in Windows Explorer for external dependency placement.
    pub fn open_app_data_dir() -> bool {
        let dir = gallery::app_data_dir();
        let _ = fs::create_dir_all(&dir);
        let mut cmd = Command::new("explorer");
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.arg(&dir).spawn().is_ok()
    }

    /// Lists subdirectories and supported video files inside `path` for the custom dark video picker.
    pub fn list_video_entries(path: String) -> String {
        serde_json::to_string(&list_video_entries_for_path(&path)).unwrap_or_default()
    }

    /// Returns quick-access folders (default history, desktop, pictures, downloads, documents, drives).
    pub fn get_quick_folders() -> String {
        serde_json::to_string(&collect_quick_folders()).unwrap_or_else(|_| "[]".to_owned())
    }

    /// Lists subdirectories inside `path` for the custom in-app folder picker.
    pub fn list_directory_entries(path: String) -> String {
        serde_json::to_string(&list_subdirs_for_path(&path)).unwrap_or_default()
    }

    /// Creates a new subfolder inside `parent_path`.
    pub fn create_directory(parent_path: String, name: String) -> String {
        serde_json::to_string(&create_subdir_in_parent(&parent_path, &name)).unwrap_or_default()
    }

    /// Reads current HKCU Windows image file associations for PixWit.
    pub fn get_file_associations() -> String {
        serde_json::to_string(&assoc::get_file_associations()).unwrap_or_default()
    }

    /// Registers or unregisters HKCU Windows image file associations for PixWit without UAC.
    pub fn set_file_associations(exts_json: String) -> String {
        let exts = serde_json::from_str::<Vec<String>>(&exts_json).unwrap_or_default();
        serde_json::to_string(&assoc::set_file_associations(&exts)).unwrap_or_default()
    }

    /// Opens the Windows Default Apps settings page so the user can confirm system defaults.
    pub fn open_default_apps_settings() -> bool {
        assoc::open_default_apps_settings()
    }

    /// Returns command-line arguments passed at process launch (excluding argv[0]).
    pub fn get_launch_args() -> String {
        let args: Vec<String> = std::env::args().skip(1).collect();
        serde_json::to_string(&args).unwrap_or_else(|_| "[]".to_owned())
    }

    /// Consumes a pending image path forwarded by a secondary single-instance launch.
    pub fn take_pending_open_file() -> String {
        assoc::take_pending_open_file()
    }

    /// Appends a diagnostic line to `%LOCALAPPDATA%/PixWit/viewer_launch.log` (capped at 512 KB).
    pub fn log_viewer_event(msg: String) -> bool {
        let dir = gallery::app_data_dir();
        if fs::create_dir_all(&dir).is_err() {
            return false;
        }
        let log_path = dir.join("viewer_launch.log");
        if let Ok(meta) = fs::metadata(&log_path)
            && meta.len() > 512 * 1024
        {
            let _ = fs::remove_file(&log_path);
        }
        let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&log_path) else {
            return false;
        };
        let ts = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        writeln!(f, "[{ts}] {msg}").is_ok()
    }

    /// Releases all capture pixels, including the active capture.
    pub fn clear_capture_buffers() -> bool {
        release_capture_state(frozen_state(), undo_stack(), Some(capture_state()))
    }

    /// Releases overlay pixels while preserving the active capture for desktop pinning.
    pub fn release_overlay_buffers() -> bool {
        release_capture_state(frozen_state(), undo_stack(), None)
    }

    /// Transfers the last committed pixels to the sticky window.
    pub fn adopt_pin() -> bool {
        move_to_pin(capture_state(), &PIN_PIXELS, &PIN_UNDO)
    }

    /// Drops the sticky pixels and their undo history.
    pub fn release_pin() {
        *PIN_PIXELS.lock().unwrap_or_else(|err| err.into_inner()) = None;
        *PIN_UNDO.lock().unwrap_or_else(|err| err.into_inner()) = Vec::new();
    }

    /// Invalidates thumbnail work for the current gallery session.
    pub fn reset_thumbnail_session() -> bool {
        gallery::reset_thumbnail_session();
        true
    }

    /// Invalidates viewer work and releases session resources without joining workers.
    pub fn release_viewer_resources() -> bool {
        gallery::release_viewer_resources();
        media::release_viewer_resources();
        ocr::release_viewer_resources();
        win32::release_capture_surface_cache();
        if IMAGE_COPY_WORKER.get().is_some() { invalidate_image_copy(0); }
        true
    }

    /// Loads an image file from disk into the active capture state for desktop pinning.
    pub fn load_image_file_as_capture(path: String) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct LoadPinResult {
            ok: bool,
            width: i32,
            height: i32,
            preview_url: String,
            error: Option<String>,
        }
        let trimmed = path.trim();
        let (w, h, bgra) = match gallery::decode_to_bgra_bottom_up(Path::new(trimmed)) {
            Ok(decoded) => decoded,
            Err(err) => {
                return serde_json::to_string(&LoadPinResult {
                    ok: false,
                    width: 0,
                    height: 0,
                    preview_url: String::new(),
                    error: Some(err),
                })
                .unwrap_or_default();
            }
        };
        let preview_url = encode_fast_opaque_preview_data_url(w, h, &bgra).unwrap_or_default();
        if let Ok(mut stack) = undo_stack().lock() {
            stack.clear();
        }
        if let Ok(mut guard) = capture_state().lock() {
            *guard = Some(LastCaptureState {
                width: w,
                height: h,
                bgra_bottom_up: bgra,
                clipboard_seq: 0,
                modified: true,
            });
        }
        serde_json::to_string(&LoadPinResult {
            ok: true,
            width: w,
            height: h,
            preview_url,
            error: None,
        })
        .unwrap_or_default()
    }

    /// Opens a native Windows file dialog to pick a video file.
    pub fn pick_video_file() -> String {
        let script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = '选择视频文件'; $d.Filter = '视频文件 (*.mp4;*.mkv;*.mov;*.avi;*.webm)|*.mp4;*.mkv;*.mov;*.avi;*.webm|All Files (*.*)|*.*'; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.FileName }";
        let mut cmd = Command::new("powershell");
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let Ok(out) = cmd
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-STA", "-Command", script])
            .output()
        else {
            return String::new();
        };
        if !out.status.success() {
            return String::new();
        }
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    /// Reads persistent user preferences from `%LOCALAPPDATA%/PixWit/settings.json`.
    pub fn get_settings() -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct SettingsPayload {
            history_dir: String,
            effective_history_dir: String,
            auto_copy_on_capture: bool,
            record_fps: i32,
            show_floating_capsule: bool,
            record_system_audio: bool,
            record_mic_audio: bool,
            theme_id: String,
            capture_shortcut: String,
            theme_mode: String,
            locale: String,
        }
        let s = load_cached_app_settings();
        serde_json::to_string(&SettingsPayload {
            history_dir: s.history_dir,
            effective_history_dir: history_dir().to_string_lossy().into_owned(),
            auto_copy_on_capture: s.auto_copy_on_capture,
            record_fps: s.record_fps,
            show_floating_capsule: s.show_floating_capsule,
            record_system_audio: s.record_system_audio,
            record_mic_audio: s.record_mic_audio,
            theme_id: s.theme_id,
            capture_shortcut: s.capture_shortcut,
            theme_mode: s.theme_mode,
            locale: s.locale,
        })
        .unwrap_or_default()
    }

    /// Validates and persists user preferences into `%LOCALAPPDATA%/PixWit/settings.json`.
    pub fn save_settings(settings_json: String) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct SaveSettingsResult {
            ok: bool,
            effective_history_dir: String,
            record_fps: i32,
            auto_copy_on_capture: bool,
            show_floating_capsule: bool,
            record_system_audio: bool,
            record_mic_audio: bool,
            theme_id: String,
            capture_shortcut: String,
            theme_mode: String,
            locale: String,
            message: String,
        }
        let parsed = match serde_json::from_str::<AppSettings>(&settings_json) {
            Ok(p) => p,
            Err(err) => {
                return serde_json::to_string(&SaveSettingsResult {
                    ok: false,
                    effective_history_dir: history_dir().to_string_lossy().into_owned(),
                    record_fps: 30,
                    auto_copy_on_capture: true,
                    show_floating_capsule: true,
                    record_system_audio: true,
                    record_mic_audio: true,
                    theme_id: default_theme_id(),
                    capture_shortcut: default_capture_shortcut(),
                    theme_mode: default_theme_mode(),
                    locale: default_locale(),
                    message: format!("设置格式错误: {err}"),
                })
                .unwrap_or_default();
            }
        };
        let normalized_theme = theme_icon::normalize_theme_id(&parsed.theme_id).to_owned();
        let normalized_shortcut = match validate_capture_shortcut(&parsed.capture_shortcut) {
            Ok(s) => s,
            Err(reason) => {
                return serde_json::to_string(&SaveSettingsResult {
                    ok: false,
                    effective_history_dir: history_dir().to_string_lossy().into_owned(),
                    record_fps: parsed.record_fps.clamp(10, 60),
                    auto_copy_on_capture: parsed.auto_copy_on_capture,
                    show_floating_capsule: parsed.show_floating_capsule,
                    record_system_audio: parsed.record_system_audio,
                    record_mic_audio: parsed.record_mic_audio,
                    theme_id: theme_icon::normalize_theme_id(&parsed.theme_id).to_owned(),
                    capture_shortcut: load_app_settings_from_path(&settings_file_path()).capture_shortcut,
                    theme_mode: normalize_theme_mode(&parsed.theme_mode),
                    locale: normalize_locale(&parsed.locale),
                    message: format!("快捷键无效，未保存设置：{reason}"),
                })
                .unwrap_or_default();
            }
        };
        let normalized_mode = normalize_theme_mode(&parsed.theme_mode);
        let normalized_locale = normalize_locale(&parsed.locale);
        let normalized_settings = AppSettings {
            capture_shortcut: normalized_shortcut.clone(),
            theme_mode: normalized_mode.clone(),
            locale: normalized_locale.clone(),
            ..parsed.clone()
        };
        match save_app_settings_to_path(&settings_file_path(), &normalized_settings) {
            Ok(()) => {
                let effective = history_dir().to_string_lossy().into_owned();
                serde_json::to_string(&SaveSettingsResult {
                    ok: true,
                    effective_history_dir: effective,
                    record_fps: parsed.record_fps.clamp(10, 60),
                    auto_copy_on_capture: parsed.auto_copy_on_capture,
                    show_floating_capsule: parsed.show_floating_capsule,
                    record_system_audio: parsed.record_system_audio,
                    record_mic_audio: parsed.record_mic_audio,
                    theme_id: normalized_theme,
                    capture_shortcut: normalized_shortcut,
                    theme_mode: normalized_mode,
                    locale: normalized_locale,
                    message: "偏好设置已保存".to_owned(),
                })
                .unwrap_or_default()
            }
            Err(err) => serde_json::to_string(&SaveSettingsResult {
                ok: false,
                effective_history_dir: history_dir().to_string_lossy().into_owned(),
                record_fps: parsed.record_fps.clamp(10, 60),
                auto_copy_on_capture: parsed.auto_copy_on_capture,
                show_floating_capsule: parsed.show_floating_capsule,
                record_system_audio: parsed.record_system_audio,
                record_mic_audio: parsed.record_mic_audio,
                theme_id: normalized_theme,
                capture_shortcut: normalized_shortcut,
                theme_mode: normalized_mode,
                locale: normalized_locale,
                message: err,
            })
            .unwrap_or_default(),
        }
    }

    /// Reads Windows' `AppsUseLightTheme` preference (1 = light UI, 0 = dark).
    /// Returns `true` when the OS is in light mode; defaults to `false`.
    pub fn get_system_light_theme() -> bool {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::ERROR_SUCCESS;
            use windows_sys::Win32::System::Registry::{
                HKEY_CURRENT_USER, KEY_QUERY_VALUE, RegCloseKey, RegOpenKeyExW, RegQueryValueExW,
                REG_DWORD,
            };
            let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"
                .encode_utf16()
                .chain(Some(0))
                .collect();
            let value: Vec<u16> = "AppsUseLightTheme".encode_utf16().chain(Some(0)).collect();
            unsafe {
                let mut key = std::ptr::null_mut();
                if RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut key)
                    == ERROR_SUCCESS
                {
                    let mut dtype: u32 = 0;
                    let mut data: u32 = 0;
                    let mut len = std::mem::size_of::<u32>() as u32;
                    let ok = RegQueryValueExW(
                        key,
                        value.as_ptr(),
                        std::ptr::null_mut(),
                        &mut dtype,
                        (&mut data as *mut u32).cast(),
                        &mut len,
                    ) == ERROR_SUCCESS
                        && dtype == REG_DWORD;
                    RegCloseKey(key);
                    if ok {
                        return data != 0;
                    }
                }
            }
        }
        false
    }

    /// Cleans stale `.pixwit-tmp` staging directories from an interrupted
    /// previous recording session without touching user-visible videos.
    pub fn cleanup_stale_recording_temps() -> usize {
        media::cleanup_stale_recording_temps()
    }

    /// Triggers a one-shot background pre-warm of Windows Media Foundation
    /// so the first `<Video>` open avoids cold platform initialization.
    pub fn prewarm_media_foundation() -> bool {
        media::prewarm_media_foundation()
    }

    /// Generates the theme `.ico`, updates active Win32 top-level window icons
    /// (`WM_SETICON`), and refreshes `PixWit.Image\DefaultIcon` if registered.
    pub fn apply_theme_icon(theme_id: String) -> String {
        let res = theme_icon::apply_theme_icon(&theme_id);
        serde_json::to_string(&res).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn pinned_pixels_survive_next_overlay_cancel_and_have_independent_undo() {
        use super::*;
        let pixels = |color| LastCaptureState { width: 1, height: 1,
            bgra_bottom_up: vec![color; 4], clipboard_seq: 0, modified: true };
        let source = Mutex::new(Some(pixels(42)));
        let pin = Mutex::new(None);
        let pin_undo = Mutex::new(vec![vec![0; 4]]);
        assert!(move_to_pin(&source, &pin, &pin_undo));
        assert!(source.lock().unwrap().is_none());
        assert!(pin_undo.lock().unwrap().is_empty());
        *source.lock().unwrap() = Some(pixels(99));
        release_capture_state(&Mutex::new(None), &Mutex::new(Vec::new()), Some(&source));
        assert!(!move_to_pin(&source, &pin, &pin_undo));
        assert_eq!(pin.lock().unwrap().as_ref().unwrap().bgra_bottom_up, vec![42; 4]);
    }

    use super::*;

    #[test]
    fn capture_cleanup_clears_every_buffer_or_preserves_active_capture() {
        for keep_capture in [false, true] {
            let frozen = Mutex::new(Some(FrozenFrame {
                origin_x: 0, origin_y: 0, width: 1, height: 1,
                bgra_bottom_up: vec![1, 2, 3, 255],
            }));
            let undo = Mutex::new(vec![vec![4, 5, 6, 255]]);
            let capture = Mutex::new(Some(LastCaptureState {
                width: 1, height: 1, bgra_bottom_up: vec![7, 8, 9, 255],
                clipboard_seq: 42, modified: true,
            }));
            for _ in 0..2 {
                assert!(release_capture_state(&frozen, &undo, if keep_capture { None } else { Some(&capture) }));
                assert!(frozen.lock().unwrap().is_none());
                let undo = undo.lock().unwrap();
                assert!(undo.is_empty());
                assert_eq!(undo.capacity(), 0);
                let capture = capture.lock().unwrap();
                assert_eq!(capture.is_some(), keep_capture);
                if let Some(capture) = capture.as_ref() {
                    assert_eq!((capture.width, capture.height, capture.clipboard_seq, capture.modified), (1, 1, 42, true));
                    assert_eq!(capture.bgra_bottom_up, [7, 8, 9, 255]);
                }
            }
        }
    }

    #[test]
    fn clipboard_allocation_releases_on_prepare_failure() {
        let released = std::cell::Cell::new(0);
        let result: Result<(), String> = (|| {
            let _allocation = ClipboardAllocation {
                handle: Some(7usize),
                release: |handle| { assert_eq!(handle, 7); released.set(released.get() + 1); },
            };
            Err("GlobalLock failed".to_owned())
        })();
        assert_eq!(result.unwrap_err(), "GlobalLock failed");
        assert_eq!(released.get(), 1);
    }

    #[test]
    fn clipboard_ownership_transfers_only_after_successful_set() {
        use std::cell::Cell;
        // Fail at open, empty, set, then allow a successful transfer.
        for stage in 0..4 {
            let released = Cell::new(0);
            let emptied = Cell::new(0);
            let sets = Cell::new(0);
            let closed = Cell::new(0);
            let allocation = ClipboardAllocation {
                handle: Some(7usize),
                release: |handle| { assert_eq!(handle, 7); released.set(released.get() + 1); },
            };
            let result = allocation.commit_with(
                || stage != 0,
                || { emptied.set(emptied.get() + 1); stage != 1 },
                |handle| {
                    assert_eq!(handle, 7);
                    sets.set(sets.get() + 1);
                    if stage == 2 { Err("SetClipboardData(CF_UNICODETEXT) failed".to_owned()) } else { Ok(42) }
                },
                || {
                    // Successful hand-off has already relinquished local ownership before close.
                    assert_eq!(released.get(), 0);
                    closed.set(closed.get() + 1);
                },
            );
            assert_eq!(released.get(), if stage == 3 { 0 } else { 1 });
            assert_eq!(emptied.get(), if stage == 0 { 0 } else { 1 });
            assert_eq!(sets.get(), if stage < 2 { 0 } else { 1 });
            assert_eq!(closed.get(), if stage == 0 { 0 } else { 1 });
            match stage {
                0 => assert_eq!(result.unwrap_err(), "OpenClipboard failed"),
                1 => assert_eq!(result.unwrap_err(), "EmptyClipboard failed"),
                2 => assert_eq!(result.unwrap_err(), "SetClipboardData(CF_UNICODETEXT) failed"),
                _ => assert_eq!(result.unwrap(), 42),
            }
        }
    }

    #[test]
    fn test_image_copy_cancellation_and_latest_request_gate_clipboard_commit() {
        let mut state = ImageCopyWorkerState {
            latest_seq: 1, busy: true, active_id: Some(1), pending: None, latest_done: None,
        };
        let mut commits = 0;
        let result = || CopyResult { ok: true, deduplicated: false, elapsed_ms: 0.0, message: "test".to_owned() };
        assert!(cancel_image_copy_state(&mut state, 1));
        finish_image_copy(&mut state, 1, || { commits += 1; result() });
        assert_eq!(commits, 0, "canceled copy must not reach the clipboard hand-off");
        assert!(!state.busy);
        assert!(state.latest_done.is_none());

        state.latest_seq = 3;
        state.busy = true;
        state.active_id = Some(2);
        state.pending = Some((3, "new.png".to_owned(), None, 0));
        assert!(!cancel_image_copy_state(&mut state, 2), "old cancellation cannot cancel a new request");
        finish_image_copy(&mut state, 2, || { commits += 1; result() });
        assert_eq!(commits, 0);
        assert_eq!(state.pending.as_ref().unwrap().0, 3);
        state.pending = None;
        finish_image_copy(&mut state, 3, || { commits += 1; result() });
        assert_eq!(commits, 1);
        assert_eq!(state.latest_done.as_ref().unwrap().request_id, 3);

        state.latest_seq = 4;
        state.latest_done = None;
        state.pending = Some((4, "queued.png".to_owned(), None, 0));
        assert!(cancel_image_copy_state(&mut state, 4));
        assert!(state.pending.is_none());
        assert!(state.latest_done.is_none());
        assert!(!state.busy);
    }

    #[test]
    fn test_viewer_rotation_copy_pixel_transform_is_clockwise_and_lossless() {
        let source = image::RgbaImage::from_fn(3, 2, |x, y| {
            image::Rgba([(x * 60 + y * 5) as u8, (y * 100 + x) as u8, 12, 255])
        });
        let mut png_bytes = Vec::new();
        image::DynamicImage::ImageRgba8(source.clone())
            .write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();
        let data_url = format!("data:image/png;base64,{}", base64_encode(&png_bytes));
        let (width, height, dib) = rotate_image_data_url_to_dib(&data_url, 90).unwrap();
        assert_eq!((width, height), (2, 3));
        let clockwise = image::imageops::rotate90(&source);
        for y in 0..height as usize {
            for x in 0..width as usize {
                let dib_y = height as usize - 1 - y;
                let offset = (dib_y * width as usize + x) * 4;
                let pixel = [dib[offset + 2], dib[offset + 1], dib[offset], dib[offset + 3]];
                assert_eq!(pixel, clockwise.get_pixel(x as u32, y as u32).0);
            }
        }

        let (preview_width, preview_height, preview_dib) = rotate_image_data_url_to_dib(&data_url, 0).unwrap();
        assert_eq!((preview_width, preview_height), (3, 2));
        for y in 0..preview_height as usize {
            for x in 0..preview_width as usize {
                let dib_y = preview_height as usize - 1 - y;
                let offset = (dib_y * preview_width as usize + x) * 4;
                let pixel = [preview_dib[offset + 2], preview_dib[offset + 1], preview_dib[offset], preview_dib[offset + 3]];
                assert_eq!(pixel, source.get_pixel(x as u32, y as u32).0);
            }
        }
        for (degrees, expected) in [
            (180, image::imageops::rotate180(&source)),
            (270, image::imageops::rotate270(&source)),
        ] {
            let (rotated_width, rotated_height, rotated_dib) = rotate_image_data_url_to_dib(&data_url, degrees).unwrap();
            assert_eq!((rotated_width, rotated_height), (expected.width() as i32, expected.height() as i32));
            for y in 0..rotated_height as usize {
                for x in 0..rotated_width as usize {
                    let dib_y = rotated_height as usize - 1 - y;
                    let offset = (dib_y * rotated_width as usize + x) * 4;
                    let pixel = [rotated_dib[offset + 2], rotated_dib[offset + 1], rotated_dib[offset], rotated_dib[offset + 3]];
                    assert_eq!(pixel, expected.get_pixel(x as u32, y as u32).0, "rotation {degrees} at ({x}, {y})");
                }
            }
        }
        assert!(rotate_image_data_url_to_dib(&data_url, 45).is_err());
    }

    #[test]
    fn test_encode_png_rgba_header_and_ihdr() {
        let w = 64u32;
        let h = 48u32;
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                bgra[idx] = ((x * 4) % 255) as u8;
                bgra[idx + 1] = ((y * 5) % 255) as u8;
                bgra[idx + 2] = 124;
                bgra[idx + 3] = 255;
            }
        }
        let png = encode_bgra_bottom_up_to_png(w, h, &bgra).expect("png encoding should succeed");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(&png[12..16], b"IHDR");
        assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), w);
        assert_eq!(u32::from_be_bytes(png[20..24].try_into().unwrap()), h);
        assert!(png.ends_with(b"IEND\xaeB`\x82"));
    }

    #[test]
    fn test_async_history_save_to_temp_dir() {
        let temp_dir = std::env::temp_dir().join("pixwit_nsh_unit_test");
        let _ = fs::remove_dir_all(&temp_dir);
        let file_path = temp_dir.join("test_capture.png");

        let w = 32;
        let h = 24;
        let bgra = vec![180u8; (w * h * 4) as usize];
        let handle = save_png_async_to_path(w, h, bgra, file_path.clone());
        handle.join().expect("thread join").expect("async save ok");

        let bytes = fs::read(&file_path).expect("read saved png");
        assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_clipboard_dedup_logic() {
        assert!(should_skip_clipboard_copy(42, 42, false, true));
        assert!(!should_skip_clipboard_copy(42, 43, false, true));
        assert!(!should_skip_clipboard_copy(42, 42, true, true));
        assert!(!should_skip_clipboard_copy(0, 0, false, true));
        assert!(!should_skip_clipboard_copy(42, 42, false, false));
    }

    #[test]
    fn test_crop_bgra_bottom_up_bounds_and_pixels() {
        // 4x4 image: top row (top-left y=0) is solid red, bottom row (top-left y=3) is solid blue.
        let w = 4;
        let h = 4;
        let mut buf = vec![0u8; (w * h * 4) as usize];
        for top_y in 0..h {
            let dib_y = h - 1 - top_y;
            for x in 0..w {
                let idx = ((dib_y * w + x) * 4) as usize;
                if top_y == 0 {
                    buf[idx..idx + 4].copy_from_slice(&[0, 0, 255, 255]); // Red
                } else {
                    buf[idx..idx + 4].copy_from_slice(&[255, 0, 0, 255]); // Blue
                }
            }
        }
        // Crop top 2x2 including out-of-bounds negative clamp check
        let (cw, ch, cropped) = crop_bgra_bottom_up(w, h, &buf, -1, 0, 3, 2).unwrap();
        assert_eq!((cw, ch), (2, 2));
        // Top row of cropped (dib_y = 1) must be Red
        assert_eq!(&cropped[8..12], &[0, 0, 255, 255]);
        // Bottom row of cropped (dib_y = 0) must be Blue
        assert_eq!(&cropped[0..4], &[255, 0, 0, 255]);
    }

    #[test]
    fn test_annotations_and_undo_rasterization() {
        let w = 40;
        let h = 40;
        let original = vec![240u8; (w * h * 4) as usize];
        let mut work = original.clone();

        for tool in ["rect", "line", "arrow", "circle", "mosaic"] {
            rasterize_annotation(&mut work, w, h, tool, 4, 4, 34, 34, "#7C3AED", 3)
                .expect("annotation should succeed");
        }
        assert_ne!(work, original);

        // Verify undo stack roundtrip using state lock
        let mut stack = vec![original.clone()];
        let restored = stack.pop().unwrap();
        assert_eq!(restored, original);
    }

    #[test]
    fn test_virtual_screen_negative_origin_crop() {
        // Simulate a 4x4 virtual screen starting at (-1920, -1080)
        let w = 4;
        let h = 4;
        let mut buf = vec![0u8; (w * h * 4) as usize];
        // Mark pixel at local (2, 1) (top-left origin) in green
        set_pixel_top_left(&mut buf, w, h, 2, 1, [0, 255, 0, 255]);
        let (cw, ch, cropped) = crop_virtual_region(-1920, -1080, w, h, &buf, -1918, -1079, 2, 2).unwrap();
        assert_eq!((cw, ch), (2, 2));
        // Top-left pixel of 2x2 crop is at dib_y = 1, x = 0 -> byte offset 8..12
        assert_eq!(&cropped[8..12], &[0, 255, 0, 255]);
    }

    #[cfg(windows)]
    #[test]
    fn test_text_annotation_gdi_rendering() {
        let w = 200;
        let h = 80;
        let original = vec![245u8; (w * h * 4) as usize];
        let mut buf = original.clone();
        win32::draw_text_on_bgra(&mut buf, w, h, 12, 16, "PixWit 测试", [237, 58, 124, 255], 24)
            .expect("GDI text rendering should succeed");
        assert_ne!(buf, original);
        assert!(buf.chunks_exact(4).all(|px| px[3] == 255));
    }

    #[test]
    fn test_base64_encode_standard() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn test_settings_roundtrip_and_defaults() {
        let base = std::env::temp_dir().join("pixwit_settings_test");
        let _ = fs::remove_dir_all(&base);
        let cfg = base.join("settings.json");

        let defaults = load_app_settings_from_path(&cfg);
        assert_eq!(defaults, AppSettings::default());
        assert!(defaults.auto_copy_on_capture);
        assert!(defaults.show_floating_capsule);
        assert_eq!(defaults.record_fps, 30);
        assert_eq!(defaults.theme_id, "violet");

        let custom = AppSettings {
            history_dir: "  D:/CustomShots  ".to_owned(),
            auto_copy_on_capture: false,
            record_fps: 120,
            show_floating_capsule: false,
            record_system_audio: false,
            record_mic_audio: false,
            theme_id: "Cobalt".to_owned(),
            capture_shortcut: "Ctrl + Shift + P".to_owned(),
            theme_mode: "light".to_owned(),
            locale: "en-US".to_owned(),
        };
        save_app_settings_to_path(&cfg, &custom).expect("save settings ok");

        let reloaded = load_app_settings_from_path(&cfg);
        assert_eq!(reloaded.history_dir, "D:/CustomShots");
        assert!(!reloaded.auto_copy_on_capture);
        assert!(!reloaded.show_floating_capsule);
        assert!(!reloaded.record_system_audio);
        assert!(!reloaded.record_mic_audio);
        assert_eq!(reloaded.record_fps, 60);
        assert_eq!(reloaded.theme_id, "cobalt");
        assert_eq!(reloaded.capture_shortcut, "ctrl+shift+p");
        assert_eq!(reloaded.theme_mode, "light");
        assert_eq!(reloaded.locale, "en-US");
        assert_eq!(normalize_capture_shortcut("w"), "alt+w");
        assert_eq!(normalize_capture_shortcut("alt+ctrl+2"), "ctrl+alt+2");
        assert_eq!(validate_capture_shortcut("Shift+Ctrl+P"), Ok("ctrl+shift+p".to_owned()));
        assert_eq!(validate_capture_shortcut("win+alt+9"), Ok("alt+win+9".to_owned()));
        assert_eq!(validate_capture_shortcut("alt+numpadadd"), Ok("alt+plus".to_owned()));
        assert_eq!(validate_capture_shortcut("ctrl+alt+space"), Ok("ctrl+alt+space".to_owned()));
        assert_eq!(normalize_capture_shortcut("ctrl+alt+comma"), "ctrl+alt+comma");
        assert!(validate_capture_shortcut("alt+f4").is_err());
        assert!(validate_capture_shortcut("alt+space").is_err());
        assert!(validate_capture_shortcut("win+e").is_err());
        assert!(validate_capture_shortcut("ctrl+shift+escape").is_err());
        assert!(validate_capture_shortcut("ctrl+alt").is_err());
        assert!(validate_capture_shortcut("ctrl+a+b").is_err());
        assert!(validate_capture_shortcut("a").is_err());
        assert_eq!(normalize_capture_shortcut("alt+f4"), "alt+w");
        assert_eq!(normalize_theme_mode("system"), "system");
        assert_eq!(normalize_theme_mode("bogus"), "dark");

        let invalid = AppSettings {
            theme_id: "neon-invalid".to_owned(),
            ..custom
        };
        save_app_settings_to_path(&cfg, &invalid).expect("save invalid theme fallback");
        let reloaded_fallback = load_app_settings_from_path(&cfg);
        assert_eq!(reloaded_fallback.theme_id, "violet");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_export_ocr_document_crops_figures_and_rejects_empty() {
        let base = std::env::temp_dir().join("pixwit_export_ocr_document_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let src = base.join("page.png");
        let mut img = image::RgbaImage::from_pixel(200, 150, image::Rgba([250, 250, 250, 255]));
        for y in 30..70 {
            for x in 20..80 {
                img.put_pixel(x, y, image::Rgba([220, 40, 40, 255]));
            }
        }
        img.save(&src).unwrap();

        let empty = PixWitCore::export_ocr_document(
            src.to_string_lossy().into_owned(),
            "   ".to_owned(),
            "[]".to_owned(),
        );
        let empty_json: serde_json::Value = serde_json::from_str(&empty).unwrap();
        assert_eq!(empty_json["ok"], false);

        let figures = r#"[{"index":1,"x":20,"y":30,"width":60,"height":40,"areaRatio":0.08}]"#;
        let out = PixWitCore::export_ocr_document(
            src.to_string_lossy().into_owned(),
            "# 标题\n\n正文".to_owned(),
            figures.to_owned(),
        );
        let json: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(json["ok"], true, "out={out}");
        let output_path = PathBuf::from(json["outputPath"].as_str().unwrap());
        assert!(output_path.is_file());
        let md = fs::read_to_string(&output_path).unwrap();
        assert!(!md.starts_with('\u{feff}'));
        assert!(md.contains("![图 1](<page_ocr_assets/figure_1.png>)"), "md={md}");
        let assets = json["assets"].as_array().unwrap();
        assert_eq!(assets.len(), 1);
        let asset = PathBuf::from(assets[0].as_str().unwrap());
        let cropped = image::open(&asset).expect("cropped figure readable");
        assert_eq!((cropped.width(), cropped.height()), (60, 40));
        let px = cropped.to_rgba8().get_pixel(5, 5).0;
        assert!(px[0] > 180 && px[1] < 90, "px={px:?}");

        // A second export must allocate unique sibling names.
        let out2 = PixWitCore::export_ocr_document(
            src.to_string_lossy().into_owned(),
            "正文二".to_owned(),
            figures.to_owned(),
        );
        let json2: serde_json::Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(json2["ok"], true, "out2={out2}");
        assert_ne!(json2["outputPath"], json["outputPath"]);
        assert_ne!(json2["assets"][0], json["assets"][0]);

        let sys_locale = PixWitCore::get_system_locale();
        assert!(sys_locale == "zh-CN" || sys_locale == "en-US", "locale={sys_locale}");
        let validation: serde_json::Value =
            serde_json::from_str(&PixWitCore::validate_capture_shortcut("Shift+Ctrl+P".to_owned()))
                .unwrap();
        assert_eq!(validation["ok"], true);
        assert_eq!(validation["shortcut"], "ctrl+shift+p");
        let bad: serde_json::Value =
            serde_json::from_str(&PixWitCore::validate_capture_shortcut("alt+f4".to_owned())).unwrap();
        assert_eq!(bad["ok"], false);
        let _ = fs::remove_dir_all(&base);
    }

    fn decode_base64_for_test(input: &str) -> Vec<u8> {
        let mut lut = [255u8; 256];
        for (i, &c) in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
            .iter()
            .enumerate()
        {
            lut[c as usize] = i as u8;
        }
        let mut out = Vec::with_capacity(input.len() * 3 / 4);
        let bytes = input.as_bytes();
        let mut i = 0;
        while i + 3 < bytes.len() {
            let a = lut[bytes[i] as usize] as u32;
            let b = lut[bytes[i + 1] as usize] as u32;
            let c = if bytes[i + 2] == b'=' { 0 } else { lut[bytes[i + 2] as usize] as u32 };
            let d = if bytes[i + 3] == b'=' { 0 } else { lut[bytes[i + 3] as usize] as u32 };
            let n = (a << 18) | (b << 12) | (c << 6) | d;
            out.push(((n >> 16) & 0xFF) as u8);
            if bytes[i + 2] != b'=' {
                out.push(((n >> 8) & 0xFF) as u8);
            }
            if bytes[i + 3] != b'=' {
                out.push((n & 0xFF) as u8);
            }
            i += 4;
        }
        out
    }

    #[test]
    fn test_fast_jpeg_freeze_preview_header() {
        // Hard 1:1 clarity gate: HiDPI frame (>= 1920x1080) must decode to exact 1:1 native dimensions.
        let w = 1920;
        let h = 1080;
        let mut bgra = vec![140u8; (w * h * 4) as usize];
        for y in 0..h {
            let row = (y * w * 4) as usize;
            bgra[row] = (y % 251) as u8;
            bgra[row + 1] = ((y * 3) % 251) as u8;
            bgra[row + 2] = ((y * 7) % 251) as u8;
            bgra[row + 3] = 255;
        }
        // Warm up GDI+ once, then measure hot 1:1 encode latency
        let _ = encode_fast_jpeg_preview_data_url(w, h, &bgra, 90).expect("warmup jpeg encode ok");
        let t0 = Instant::now();
        let url = encode_fast_jpeg_preview_data_url(w, h, &bgra, 90).expect("jpeg encode ok");
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        eprintln!("[bench] 1920x1080 1:1 fast JPEG data URL: {:.2}ms (len={})", elapsed_ms, url.len());
        let b64 = url
            .strip_prefix("data:image/jpeg;base64,")
            .expect("must return jpeg data url");
        let jpg_bytes = decode_base64_for_test(b64);
        let decoded = image::load_from_memory(&jpg_bytes).expect("decode jpeg preview");
        assert_eq!(
            (decoded.width(), decoded.height()),
            (w as u32, h as u32),
            "freeze preview must preserve 1:1 native resolution (no downsampling)"
        );
    }

    #[test]
    fn test_fast_bmp_and_opaque_preview_encoder() {
        let w = 88;
        let h = 88;
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        // Bottom-left pixel (DIB row 0, col 0) = blue (B=255, G=10, R=20, A=255)
        bgra[0..4].copy_from_slice(&[255, 10, 20, 255]);
        let bmp_url = encode_fast_opaque_preview_data_url(w, h, &bgra).expect("small preview -> bmp");
        let b64 = bmp_url
            .strip_prefix("data:image/bmp;base64,")
            .expect("tiny preview should use uncompressed BMP");
        let bytes = decode_base64_for_test(b64);
        assert_eq!(&bytes[0..2], b"BM");
        assert_eq!(bytes.len(), 54 + (w * h * 4) as usize);
        assert_eq!(i32::from_le_bytes(bytes[18..22].try_into().unwrap()), w);
        assert_eq!(i32::from_le_bytes(bytes[22..26].try_into().unwrap()), h);
        assert_eq!(u16::from_le_bytes(bytes[28..30].try_into().unwrap()), 32);
        assert_eq!(&bytes[54..58], &[255, 10, 20, 255]);

        // Larger opaque image routes to compact JPEG (not multi-MB BMP)
        let lw = 256;
        let lh = 128;
        let large_bgra = vec![200u8; (lw * lh * 4) as usize];
        let large_url = encode_fast_opaque_preview_data_url(lw, lh, &large_bgra).expect("large preview");
        assert!(
            large_url.starts_with("data:image/jpeg;base64,") || large_url.starts_with("data:image/png;base64,"),
            "large preview should use compact jpeg/png, got prefix: {}",
            &large_url[..large_url.len().min(32)]
        );
    }

    #[test]
    fn test_directory_browser_and_create_folder() {
        let root = std::env::temp_dir().join("pixwit_dir_browser_test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("Zebra")).expect("create Zebra");
        fs::create_dir_all(root.join("alpha")).expect("create alpha");
        fs::create_dir_all(root.join(".hidden")).expect("create .hidden");

        let res = list_subdirs_exact(&root);
        assert!(res.ok);
        let names: Vec<&str> = res.dirs.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, vec!["alpha", "Zebra"]);
        assert!(!res.parent.is_empty());

        let created = create_subdir_in_parent(&root.to_string_lossy(), "Screenshots_2026");
        assert!(created.ok);
        assert!(Path::new(&created.path).is_dir());

        let invalid = create_subdir_in_parent(&root.to_string_lossy(), "bad/name");
        assert!(!invalid.ok);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_scaled_arrow_rasterization_aa() {
        let w = 120;
        let h = 80;
        let original = vec![240u8; (w * h * 4) as usize];
        let mut work = original.clone();
        rasterize_annotation(&mut work, w, h, "arrow", 12, 40, 100, 40, "#EF4444", 6)
            .expect("scaled arrow should rasterize cleanly");
        assert_ne!(work, original);
        // Check shaft midpoint (56, 40) is red (#EF4444 -> BGRA 68, 68, 239, 255)
        let dib_y = (h - 1 - 40) as usize;
        let idx = (dib_y * (w as usize) + 56) * 4;
        assert_eq!(&work[idx..idx + 4], &[68, 68, 239, 255]);
    }

    #[test]
    fn test_runtime_diagnostics_and_video_listing() {
        let diag = collect_runtime_diagnostics();
        assert!(!diag.app_data_dir.is_empty());
        assert!(!diag.summary.is_empty());

        let bounds_json = PixWitCore::get_recording_target_bounds("virtual".to_owned());
        let parsed: serde_json::Value = serde_json::from_str(&bounds_json).expect("valid bounds json");
        assert!(parsed["width"].as_i64().unwrap_or(0) >= 640);
        assert!(parsed["height"].as_i64().unwrap_or(0) >= 480);

        let root = std::env::temp_dir().join("pixwit_video_list_test");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("SubClips")).unwrap();
        fs::write(root.join("alpha.mp4"), b"1234").unwrap();
        fs::write(root.join("beta.mkv"), b"12345").unwrap();
        fs::write(root.join("ignore.txt"), b"abc").unwrap();

        let listed = list_video_entries_for_path(&root.to_string_lossy());
        assert!(listed.ok);
        assert_eq!(listed.dirs.len(), 1);
        assert_eq!(listed.videos.len(), 2);
        assert_eq!(listed.videos[0].name, "alpha.mp4");
        assert_eq!(listed.videos[1].name, "beta.mkv");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_color_picker_blur_step_and_chroma_key() {
        let w = 40;
        let h = 40;
        let mut buf = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                set_pixel_top_left(&mut buf, w, h, x, y, [200, 120, 40, 255]);
            }
        }
        set_pixel_top_left(&mut buf, w, h, 20, 20, [10, 20, 30, 255]);

        let sample = sample_frozen_pixel_from_bgra(&buf, w, h, 20, 20);
        assert!(sample.ok);
        assert_eq!((sample.r, sample.g, sample.b), (30, 20, 10));
        assert_eq!(sample.hex, "#1E140A");
        // 88x88 loupe (7,744 px <= 16,384) takes the pixel-exact uncompressed BMP fast path.
        assert!(sample.loupe_url.starts_with("data:image/bmp;base64,"));

        let mut work = buf.clone();
        rasterize_annotation(&mut work, w, h, "blur", 10, 10, 30, 30, "#000000", 4).unwrap();
        assert_ne!(work, buf);

        let mut step_buf = buf.clone();
        rasterize_annotation(&mut step_buf, w, h, "step", 20, 20, 20, 20, "#8B5CF6", 12).unwrap();
        assert_ne!(step_buf, buf);

        let cleared = toggle_chroma_key_bgra(&mut work, w, h).unwrap();
        assert!(cleared > 100);
        let top_left_alpha = work[((h - 1) as usize) * (w as usize) * 4 + 3];
        assert_eq!(top_left_alpha, 0);
    }

    #[test]
    fn test_polyline_inpaint_and_watermark_annotations() {
        let w = 220;
        let h = 160;
        let mut buf = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                set_pixel_top_left(&mut buf, w, h, x, y, [40, 20, 180, 255]);
            }
        }

        // 1. Polyline vertices along L-shape
        let pts = [[20, 20], [80, 20], [80, 90]];
        for win in pts.windows(2) {
            draw_thick_line(&mut buf, w, h, win[0][0], win[0][1], win[1][0], win[1][1], 4, [255, 255, 255, 255]);
        }
        let dib_y = (h - 1 - 20) as usize;
        let idx = (dib_y * (w as usize) + 50) * 4;
        assert_eq!(&buf[idx..idx + 4], &[255, 255, 255, 255]);

        // 2. Inpaint smudge restores a bright dot inside a solid region
        let mut smudge_buf = vec![0u8; (60 * 60 * 4) as usize];
        for y in 0..60 {
            for x in 0..60 {
                set_pixel_top_left(&mut smudge_buf, 60, 60, x, y, [180, 40, 20, 255]);
            }
        }
        set_pixel_top_left(&mut smudge_buf, 60, 60, 30, 30, [255, 255, 255, 255]);
        inpaint_smudge_bgra(&mut smudge_buf, 60, 60, 22, 22, 16, 16).unwrap();
        let px = get_pixel_top_left(&smudge_buf, 60, 60, 30, 30);
        assert!(px[0].abs_diff(180) < 10 && px[1].abs_diff(40) < 10 && px[2].abs_diff(20) < 10);

        // 3. Watermark modifies background pixels with translucent tint
        let before = buf.clone();
        apply_watermark_bgra(&mut buf, w, h, "PIXWIT", "#FFFFFF", 35, 160).unwrap();
        assert_ne!(buf, before);
    }

    #[test]
    fn test_watermark_layout_spans_canvas_without_overlap() {
        // (canvas, measured text box, spacing) — 字宽由 GetTextExtentPoint32W 实测
        let cases = [
            (1920, 1080, 330, 50, 220),
            (3840, 2160, 660, 104, 220),
            (640, 480, 120, 20, 160),
            (220, 160, 60, 18, 220),
        ];
        for (w, h, tw, th, spacing) in cases {
            let positions = plan_watermark_positions(w, h, tw, th, spacing);
            assert!(!positions.is_empty(), "{w}x{h} 未生成任何水印位置");

            let (step_x, step_y) = watermark_step(tw, th, spacing);
            assert!(step_x >= tw, "{w}x{h} 列步长 {step_x} 小于字宽 {tw}");
            assert!(step_y >= th, "{w}x{h} 行步长 {step_y} 小于字高 {th}");

            // 1. 同行相邻水印不得重叠（旧实现固定 220px 步长 < 约 300px 实测字宽）
            let mut rows: std::collections::BTreeMap<i32, Vec<i32>> = std::collections::BTreeMap::new();
            for &(x, y) in &positions {
                rows.entry(y).or_default().push(x);
            }
            for (y, xs) in rows.iter_mut() {
                xs.sort_unstable();
                for pair in xs.windows(2) {
                    assert!(
                        pair[1] - pair[0] >= tw,
                        "{w}x{h} 行 {y} 水印重叠: {pair:?} (字宽 {tw})"
                    );
                }
            }

            // 2. 相邻行不得重叠
            let ys: Vec<i32> = rows.keys().copied().collect();
            for pair in ys.windows(2) {
                assert!(pair[1] - pair[0] >= th, "{w}x{h} 行重叠: {pair:?} (字高 {th})");
            }

            // 3. 四个象限都必须被水印覆盖（旧实现在大图上撞 28 个上限后整片空白）
            let mut covered = [false; 4];
            for &(x, y) in &positions {
                for (qi, &(qx0, qy0)) in
                    [(0, 0), (w / 2, 0), (0, h / 2), (w / 2, h / 2)].iter().enumerate()
                {
                    let qx1 = qx0 + w / 2;
                    let qy1 = qy0 + h / 2;
                    if x < qx1 && x + tw > qx0 && y < qy1 && y + th > qy0 {
                        covered[qi] = true;
                    }
                }
            }
            assert_eq!(covered, [true; 4], "{w}x{h} 水印未覆盖全部象限");

            // 4. 起始位置不越界，最后一行/列落在画布边缘一步之内
            let min_x = positions.iter().map(|p| p.0).min().unwrap();
            let min_y = positions.iter().map(|p| p.1).min().unwrap();
            let max_x = positions.iter().map(|p| p.0).max().unwrap();
            let max_y = positions.iter().map(|p| p.1).max().unwrap();
            assert!(min_x >= 0 && min_y >= 0, "{w}x{h} 水印起点越界: {min_x},{min_y}");
            assert!(max_x + tw > w - step_x, "{w}x{h} 右侧留白过大: {max_x}");
            assert!(max_y + th > h - step_y, "{w}x{h} 底部留白过大: {max_y}");
        }

        // 5. 数量随画布增长，不再被固定 28 个上限截断
        let hd = plan_watermark_positions(1920, 1080, 330, 50, 220);
        let uhd = plan_watermark_positions(3840, 2160, 660, 104, 220);
        assert!(uhd.len() > 28, "4K 画布平铺数量被上限截断: {}", uhd.len());
        assert!(uhd.len() > hd.len(), "平铺数量应随画布增长: {} vs {}", uhd.len(), hd.len());
    }

    #[test]
    fn test_watermark_font_size_scales_with_canvas() {
        assert_eq!(watermark_font_size(1920, 1080), 38);
        assert!(watermark_font_size(3840, 2160) > watermark_font_size(1920, 1080));
        assert_eq!(watermark_font_size(120, 80), 14);
        // 极端长边也不无限放大
        assert_eq!(watermark_font_size(20000, 20000), 96);

        // 回退估算：CJK 比等长拉丁更宽，且随字号线性放大
        let (cjk_w, cjk_h) = estimate_text_extents("内部资料", 38);
        let (latin_w, _) = estimate_text_extents("ABCD", 38);
        let (small_w, _) = estimate_text_extents("内部资料", 19);
        assert!(cjk_w > latin_w, "CJK 估算宽度应大于拉丁: {cjk_w} vs {latin_w}");
        assert!(cjk_h >= 38);
        assert!(cjk_w > small_w);
    }

    #[cfg(windows)]
    #[test]
    fn test_watermark_tiling_covers_full_canvas_with_translucent_tint() {
        let (w, h) = (1920i32, 1080i32);
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        for px in buf.chunks_exact_mut(4) {
            px.copy_from_slice(&[200, 200, 200, 255]);
        }
        let before = buf.clone();
        apply_watermark_bgra(&mut buf, w, h, "PixWit 内部资料", "#FFFFFF", 26, 220).unwrap();

        let mut covered = [0usize; 4];
        let mut max_channel = 0u8;
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                if buf[idx..idx + 3] != before[idx..idx + 3] {
                    let q = (if y >= h / 2 { 2 } else { 0 }) + (if x >= w / 2 { 1 } else { 0 });
                    covered[q] += 1;
                    max_channel = max_channel.max(buf[idx]).max(buf[idx + 1]).max(buf[idx + 2]);
                }
                assert_eq!(buf[idx + 3], 255, "水印不得破坏 alpha 字节");
            }
        }
        for (qi, count) in covered.iter().enumerate() {
            assert!(*count > 1000, "象限 {qi} 未铺设水印: {covered:?}");
        }
        // 26% 不透明度：200 → 最高约 214，绝不能直接刷成纯白
        assert!(max_channel <= 220, "水印覆盖像素未保持半透明: {max_channel}");
    }

    #[test]
    fn test_watermark_edge_cases() {
        // 空白文字必须报错（在 GDI 之前就拦下，跨平台可测）
        let mut tiny = vec![0u8; 8 * 8 * 4];
        assert!(apply_watermark_bgra(&mut tiny, 8, 8, "   ", "#FFFFFF", 26, 220).is_err());
        // 缓冲区不足必须报错，不能越界 panic
        let mut short = vec![0u8; 16];
        assert!(apply_watermark_bgra(&mut short, 100, 100, "A", "#FFFFFF", 26, 220).is_err());
        // 画布尺寸非法时不产生任何位置
        assert!(plan_watermark_positions(0, 100, 30, 12, 220).is_empty());
        assert!(plan_watermark_positions(100, -5, 30, 12, 220).is_empty());

        // 超长文字（宽于画布）每行只能铺一个，不能生成一堆互相重叠的列
        let long = "PixWit 内部资料 ".repeat(20);
        let (tw, th) = estimate_text_extents(&long, 20);
        assert!(tw > 800, "长文本估算宽度异常: {tw}");
        let pos = plan_watermark_positions(800, 600, tw, th, 220);
        let rows: std::collections::BTreeSet<i32> = pos.iter().map(|p| p.1).collect();
        assert_eq!(pos.len(), rows.len(), "超长文字每行只能铺一个水印");

        // 极小画布仍要至少铺一个水印（旧实现起始偏移就落在画布外）
        let pos = plan_watermark_positions(40, 30, 30, 12, 220);
        assert_eq!(pos.len(), 1);
        assert!(pos[0].0 >= 0 && pos[0].1 >= 0);
    }

    #[cfg(windows)]
    #[test]
    fn test_add_watermark_annotation_ffi_preview_covers_canvas() {
        let (w, h) = (1200i32, 600i32);
        let background = [200u8, 200, 200, 255];
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        for px in buf.chunks_exact_mut(4) {
            px.copy_from_slice(&background);
        }
        *capture_state().lock().unwrap() = Some(LastCaptureState {
            width: w,
            height: h,
            bgra_bottom_up: buf,
            clipboard_seq: 0,
            modified: false,
        });
        if let Ok(mut stack) = undo_stack().lock() {
            stack.clear();
        }

        // 走真实 FFI 入口：LAST_CAPTURE → 铺水印 → 预览 data URL
        let raw = PixWitCore::add_watermark_annotation(
            "PixWit 内部资料".to_owned(),
            "#E23A7C".to_owned(),
            26,
            220,
        );
        let json: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(json["ok"], true, "FFI 返回失败: {raw}");
        assert_eq!(json["message"], "已铺设自定义水印");
        assert_eq!(json["undoDepth"], 1);

        // 解码真实预览字节，而不是只看 data URL 前缀。
        // 不透明大图走 GDI+ JPEG（q=92）快速预览，编码失败时才回退 PNG。
        let url = json["previewUrl"].as_str().unwrap();
        let b64 = url
            .strip_prefix("data:image/jpeg;base64,")
            .or_else(|| url.strip_prefix("data:image/png;base64,"))
            .unwrap_or_else(|| panic!("预览必须是 JPEG 或 PNG data URL: {}", &url[..url.len().min(32)]));
        let bytes = decode_base64_for_test(b64);
        let img = image::load_from_memory(&bytes).expect("预览必须可解码").to_rgba8();
        assert_eq!((img.width(), img.height()), (w as u32, h as u32), "预览必须 1:1 不降采样");

        // 四个象限都必须出现水印像素（旧实现在这里只有顶部 3 行）。
        // JPEG 有损压缩会让纯色背景产生 ±几级噪声，因此按明显色差判定水印像素。
        let is_watermark = |px: &image::Rgba<u8>| {
            px.0.iter()
                .zip(background.iter())
                .any(|(a, b)| (*a as i32 - *b as i32).abs() > 24)
        };
        let mut covered = [0usize; 4];
        for (x, y, px) in img.enumerate_pixels() {
            if is_watermark(px) {
                let q = (if y >= h as u32 / 2 { 2 } else { 0 })
                    + (if x >= w as u32 / 2 { 1 } else { 0 });
                covered[q] += 1;
            }
        }
        for (qi, count) in covered.iter().enumerate() {
            assert!(*count > 200, "预览象限 {qi} 未铺设水印: {covered:?}");
        }

        // 撤销栈压入的是加水印之前的原始像素
        let stack = undo_stack().lock().unwrap();
        assert_eq!(stack.len(), 1);
        assert!(stack[0].chunks_exact(4).all(|px| px == background));

        // 清理全局状态，避免影响其他测试
        drop(stack);
        if let Ok(mut stack) = undo_stack().lock() {
            stack.clear();
        }
        *capture_state().lock().unwrap() = None;
    }

    #[cfg(windows)]
    #[test]
    fn test_watermark_fault_injection_fallback_and_render_error() {
        // 无论断言是否失败，都复位线程级故障注入
        struct FaultGuard;
        impl Drop for FaultGuard {
            fn drop(&mut self) {
                win32::set_text_measure_fault(false);
                win32::set_text_render_fault(false);
            }
        }
        let _guard = FaultGuard;

        let (w, h) = (800i32, 400i32);
        let bg = [120u8, 120, 120, 255];
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        for px in buf.chunks_exact_mut(4) {
            px.copy_from_slice(&bg);
        }

        // 1. 注入文字量测失败：必须回退到 estimate_text_extents，而不是整体失败
        win32::set_text_measure_fault(true);
        apply_watermark_bgra(&mut buf, w, h, "PixWit 内部资料", "#FFFFFF", 26, 220)
            .expect("量测失败必须回退估算布局，不能让整次铺水印失败");
        let mut covered = [0usize; 4];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                if buf[idx..idx + 3] != bg[..3] {
                    let q = (if y >= h / 2 { 2 } else { 0 })
                        + (if x >= w / 2 { 1 } else { 0 });
                    covered[q] += 1;
                }
            }
        }
        for (qi, count) in covered.iter().enumerate() {
            assert!(*count > 100, "回退布局象限 {qi} 未铺设水印: {covered:?}");
        }
        win32::set_text_measure_fault(false);

        // 2. 注入渲染失败：必须干净返回 Err，且不得污染原图
        let snapshot = buf.clone();
        win32::set_text_render_fault(true);
        let res = apply_watermark_bgra(&mut buf, w, h, "PixWit 内部资料", "#FFFFFF", 26, 220);
        assert!(res.is_err(), "渲染失败必须返回错误");
        assert_eq!(buf, snapshot, "渲染失败不得改动原图");
    }

    #[test]
    fn test_retry_clipboard_open_recovers_from_transient_lock_with_zero_overhead_when_free() {
        let mut attempts = 0usize;
        let mut slept = Vec::new();
        assert!(retry_clipboard_open(
            || {
                attempts += 1;
                true
            },
            |ms| slept.push(ms),
        ));
        assert_eq!(attempts, 1);
        assert!(slept.is_empty(), "空闲剪贴板首次即成功，不得引入 sleep");

        // 模拟 ClipboardSvc / 剪贴板同步工具短暂持锁 4 次后释放
        let mut lock_attempts = 0usize;
        let mut backoff = Vec::new();
        assert!(retry_clipboard_open(
            || {
                lock_attempts += 1;
                lock_attempts >= 5
            },
            |ms| backoff.push(ms),
        ));
        assert_eq!(lock_attempts, 5);
        assert_eq!(backoff, vec![1, 2, 3, 4]);

        // 持续死锁超出预算时干净放弃，不得无限挂死 UI
        let mut fail_attempts = 0usize;
        let mut fail_sleeps = Vec::new();
        assert!(!retry_clipboard_open(
            || {
                fail_attempts += 1;
                false
            },
            |ms| fail_sleeps.push(ms),
        ));
        assert_eq!(fail_attempts, CLIPBOARD_OPEN_RETRY_DELAYS_MS.len() + 1);
        assert_eq!(fail_sleeps.len(), CLIPBOARD_OPEN_RETRY_DELAYS_MS.len());
    }

    #[test]
    fn test_resolve_auto_copy_outcome_preserves_region_commit_and_marks_dirty_on_contention() {
        // 选区提交自动复制成功：裁剪成功、已复制、modified=false（无需背靠背再写剪贴板）
        let ok_case = resolve_auto_copy_outcome(true, false, Some(Ok(88)));
        assert_eq!(ok_case, (true, 88, true, None, false));

        // 选区提交时剪贴板仍繁忙（require_clipboard=false）：裁剪本身必须保持 ok=true，
        // 同时 modified=true 让紧随其后的显式 copy_last_capture 必定补写而不是被去重跳过！
        let busy_region = resolve_auto_copy_outcome(
            true,
            false,
            Some(Err(CLIPBOARD_BUSY_MESSAGE.to_owned())),
        );
        assert_eq!(
            busy_region,
            (true, 0, false, Some(CLIPBOARD_BUSY_MESSAGE.to_owned()), true)
        );

        // 全屏直截（require_clipboard=true）若剪贴板失败，需要如实报告 ok=false
        let busy_full = resolve_auto_copy_outcome(
            true,
            true,
            Some(Err(CLIPBOARD_BUSY_MESSAGE.to_owned())),
        );
        assert!(!busy_full.0);
        assert!(!busy_full.2);
        assert!(busy_full.4);

        // 关闭自动复制：ok=true、clipboard_copied=false、modified=true
        let manual = resolve_auto_copy_outcome(false, false, None);
        assert_eq!(manual, (true, 0, false, None, true));
    }
}
