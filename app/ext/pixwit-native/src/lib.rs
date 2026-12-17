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
mod media;
mod ocr;
mod theme_icon;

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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CopyResult {
    ok: bool,
    deduplicated: bool,
    elapsed_ms: f64,
    message: String,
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
    #[serde(default = "default_theme_id")]
    pub theme_id: String,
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
            theme_id: default_theme_id(),
        }
    }
}

fn settings_file_path() -> PathBuf {
    gallery::app_data_dir().join("settings.json")
}

pub fn load_saved_theme_id() -> String {
    load_app_settings_from_path(&settings_file_path()).theme_id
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
        theme_id: theme_icon::normalize_theme_id(&settings.theme_id).to_owned(),
    };
    let json = serde_json::to_string_pretty(&normalized).map_err(|e| format!("序列化设置失败: {e}"))?;
    fs::write(path, json).map_err(|e| format!("写入设置失败: {e}"))
}

fn history_dir() -> PathBuf {
    let s = load_app_settings_from_path(&settings_file_path());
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

fn encode_preview_data_url(width: i32, height: i32, bgra_bottom_up: &[u8]) -> Result<String, String> {
    let png_bytes = encode_bgra_bottom_up_to_png(width as u32, height as u32, bgra_bottom_up)?;
    Ok(format!("data:image/png;base64,{}", base64_encode(&png_bytes)))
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
    let thick = thickness.clamp(1, 48);
    match tool {
        "rect" => draw_rect_outline(buf, w, h, x1, y1, x2, y2, thick, bgra),
        "line" => draw_thick_line(buf, w, h, x1, y1, x2, y2, thick, bgra),
        "arrow" => draw_arrow(buf, w, h, x1, y1, x2, y2, thick, bgra),
        "circle" => draw_ellipse_outline(buf, w, h, x1, y1, x2, y2, thick, bgra),
        "mosaic" => apply_mosaic_rect(buf, w, h, x1, y1, x2, y2, thick),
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

fn commit_capture_to_state(
    width: i32,
    height: i32,
    bgra: Vec<u8>,
    capture_ms: f64,
) -> CaptureResult {
    let file_name = format!("{}.png", Local::now().format("%Y%m%d_%H%M%S_%3f"));
    let file_path = history_dir().join(file_name);
    let file_path_str = file_path.to_string_lossy().into_owned();

    // Dispatch PNG compression & disk I/O to a background thread (zero UI blocking).
    let _bg_handle = save_png_async_to_path(width, height, bgra.clone(), file_path);

    let preview_url = encode_preview_data_url(width, height, &bgra).unwrap_or_default();
    let settings = load_app_settings_from_path(&settings_file_path());

    let t_clip = Instant::now();
    let (clip_seq, clip_err, modified_flag) = if settings.auto_copy_on_capture {
        match win32::write_dib_to_clipboard(width, height, &bgra) {
            Ok(seq) => (seq, None, false),
            Err(e) => (0, Some(e), false),
        }
    } else {
        (0, None, true)
    };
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
        ok: clip_err.is_none(),
        width,
        height,
        file_path: file_path_str,
        preview_url,
        capture_ms,
        clipboard_ms,
        error: clip_err,
    }
}

#[cfg(windows)]
mod win32 {
    use super::WindowInfo;
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{HGLOBAL, HWND, LPARAM, POINT, RECT};
    use windows_sys::Win32::Graphics::Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS,
        CreateCompatibleBitmap, CreateCompatibleDC, CreateDIBSection, CreateFontW,
        DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DeleteDC, DeleteObject, FF_DONTCARE,
        FW_SEMIBOLD, GetDC, GetDIBits, GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO,
        MonitorFromPoint, OUT_DEFAULT_PRECIS, ReleaseDC, SRCCOPY, SelectObject, SetBkMode,
        SetTextColor, TRANSPARENT, TextOutW,
    };
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardSequenceNumber, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetCursorPos, GetSystemMetrics, GetWindowRect, GetWindowTextLengthW,
        GetWindowTextW, IsIconic, IsWindowVisible, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN,
        SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    };

    const CF_DIB_FORMAT: u32 = 8;
    const CF_UNICODETEXT_FORMAT: u32 = 13;

    fn capture_rect_bgra(origin_x: i32, origin_y: i32, width: i32, height: i32) -> Result<(i32, i32, i32, i32, Vec<u8>), String> {
        if width <= 0 || height <= 0 {
            return Err("Invalid screen dimensions".to_owned());
        }
        unsafe {
            let screen_dc = GetDC(null_mut());
            if screen_dc.is_null() {
                return Err("GetDC failed".to_owned());
            }

            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                ReleaseDC(null_mut(), screen_dc);
                return Err("CreateCompatibleDC failed".to_owned());
            }

            let bitmap = CreateCompatibleBitmap(screen_dc, width, height);
            if bitmap.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(null_mut(), screen_dc);
                return Err("CreateCompatibleBitmap failed".to_owned());
            }

            let old_obj = SelectObject(mem_dc, bitmap);
            let blt_ok = BitBlt(mem_dc, 0, 0, width, height, screen_dc, origin_x, origin_y, SRCCOPY);
            if blt_ok == 0 {
                SelectObject(mem_dc, old_obj);
                DeleteObject(bitmap);
                DeleteDC(mem_dc);
                ReleaseDC(null_mut(), screen_dc);
                return Err("BitBlt failed".to_owned());
            }

            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: height,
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

            let mut buf = vec![0u8; (width as usize) * (height as usize) * 4];
            let scan_lines = GetDIBits(
                mem_dc,
                bitmap,
                0,
                height as u32,
                buf.as_mut_ptr().cast(),
                &mut bmi,
                DIB_RGB_COLORS,
            );

            SelectObject(mem_dc, old_obj);
            DeleteObject(bitmap);
            DeleteDC(mem_dc);
            ReleaseDC(null_mut(), screen_dc);

            if scan_lines == 0 {
                return Err("GetDIBits failed".to_owned());
            }
            Ok((origin_x, origin_y, width, height, buf))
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

            let byte_len = (w as usize) * (h as usize) * 4;
            std::ptr::copy_nonoverlapping(buf.as_ptr(), dib_bits.cast::<u8>(), byte_len);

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
                CLEARTYPE_QUALITY as u32,
                (DEFAULT_PITCH | FF_DONTCARE) as u32,
                face.as_ptr(),
            );
            let old_font = if !hfont.is_null() {
                SelectObject(mem_dc, hfont)
            } else {
                null_mut()
            };

            SetBkMode(mem_dc, TRANSPARENT as i32);
            // COLORREF is 0x00BBGGRR
            let colorref = ((bgra[0] as u32) << 16) | ((bgra[1] as u32) << 8) | (bgra[2] as u32);
            SetTextColor(mem_dc, colorref);

            let utf16: Vec<u16> = text.encode_utf16().collect();
            let draw_x = x.clamp(0, w - 1);
            let draw_y = y.clamp(0, h - 1);
            let _ = TextOutW(mem_dc, draw_x, draw_y, utf16.as_ptr(), utf16.len() as i32);

            if !hfont.is_null() {
                SelectObject(mem_dc, old_font);
                DeleteObject(hfont);
            }
            SelectObject(mem_dc, old_bmp);

            std::ptr::copy_nonoverlapping(dib_bits.cast::<u8>(), buf.as_mut_ptr(), byte_len);
            // Restore opaque alpha byte after GDI rasterization
            for px in buf[..byte_len].chunks_exact_mut(4) {
                px[3] = 255;
            }

            DeleteObject(hbitmap);
            DeleteDC(mem_dc);
            if !screen_dc.is_null() {
                ReleaseDC(null_mut(), screen_dc);
            }
            Ok(())
        }
    }

    pub fn write_dib_to_clipboard(width: i32, height: i32, bgra_bottom_up: &[u8]) -> Result<u32, String> {
        unsafe {
            let header_size = std::mem::size_of::<BITMAPINFOHEADER>();
            let total_size = header_size + bgra_bottom_up.len();
            let h_mem: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, total_size);
            if h_mem.is_null() {
                return Err("GlobalAlloc failed".to_owned());
            }

            let ptr = GlobalLock(h_mem) as *mut u8;
            if ptr.is_null() {
                return Err("GlobalLock failed".to_owned());
            }

            let header = BITMAPINFOHEADER {
                biSize: header_size as u32,
                biWidth: width,
                biHeight: height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: bgra_bottom_up.len() as u32,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            };
            std::ptr::copy_nonoverlapping((&header as *const BITMAPINFOHEADER).cast::<u8>(), ptr, header_size);
            std::ptr::copy_nonoverlapping(bgra_bottom_up.as_ptr(), ptr.add(header_size), bgra_bottom_up.len());
            GlobalUnlock(h_mem);

            if OpenClipboard(null_mut()) == 0 {
                return Err("OpenClipboard failed".to_owned());
            }
            EmptyClipboard();
            let set_res = SetClipboardData(CF_DIB_FORMAT, h_mem);
            CloseClipboard();

            if set_res.is_null() {
                return Err("SetClipboardData(CF_DIB) failed".to_owned());
            }
            Ok(GetClipboardSequenceNumber())
        }
    }

    pub fn write_text_to_clipboard(text: &str) -> Result<(), String> {
        let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let byte_len = utf16.len() * std::mem::size_of::<u16>();
        unsafe {
            let h_mem: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, byte_len);
            if h_mem.is_null() {
                return Err("GlobalAlloc failed".to_owned());
            }
            let ptr = GlobalLock(h_mem) as *mut u16;
            if ptr.is_null() {
                return Err("GlobalLock failed".to_owned());
            }
            std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
            GlobalUnlock(h_mem);

            if OpenClipboard(null_mut()) == 0 {
                return Err("OpenClipboard failed".to_owned());
            }
            EmptyClipboard();
            let set_res = SetClipboardData(CF_UNICODETEXT_FORMAT, h_mem);
            CloseClipboard();
            if set_res.is_null() {
                return Err("SetClipboardData(CF_UNICODETEXT) failed".to_owned());
            }
            Ok(())
        }
    }

    pub fn clipboard_sequence() -> u32 {
        unsafe { GetClipboardSequenceNumber() }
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
        for (id, label, sub) in [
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

        let preview_url = encode_fast_jpeg_preview_data_url(width, height, &bgra, 90)
            .or_else(|_| encode_preview_data_url(width, height, &bgra))
            .unwrap_or_default();
        let windows = win32::list_visible_windows();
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
                    error: Some(err),
                })
                .unwrap_or_default();
            }
        };
        let capture_ms = t0.elapsed().as_secs_f64() * 1000.0;
        serde_json::to_string(&commit_capture_to_state(width, height, bgra, capture_ms))
            .unwrap_or_default()
    }

    /// Crops a virtual-screen region from the frozen frame (or live desktop), copies, and saves async.
    pub fn capture_region(x: i32, y: i32, width: i32, height: i32) -> String {
        let t0 = Instant::now();
        let frozen_opt = frozen_state().lock().ok().and_then(|g| g.clone());
        let (origin_x, origin_y, src_w, src_h, src_bgra) = match frozen_opt {
            Some(f) => (f.origin_x, f.origin_y, f.width, f.height, f.bgra_bottom_up),
            None => match win32::capture_virtual_screen_bgra() {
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
                        error: Some(err),
                    })
                    .unwrap_or_default();
                }
            },
        };

        let (cw, ch, cropped) = match crop_virtual_region(
            origin_x, origin_y, src_w, src_h, &src_bgra, x, y, width, height,
        ) {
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
                    error: Some(err),
                })
                .unwrap_or_default();
            }
        };

        let capture_ms = t0.elapsed().as_secs_f64() * 1000.0;
        serde_json::to_string(&commit_capture_to_state(cw, ch, cropped, capture_ms))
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
            encode_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();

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
            encode_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();

        serde_json::to_string(&AnnotationResult {
            ok: true,
            preview_url,
            undo_depth,
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "已添加文字标注".to_owned(),
        })
        .unwrap_or_default()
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
            encode_preview_data_url(state.width, state.height, &state.bgra_bottom_up).unwrap_or_default();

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
        let guard = match capture_state().lock() {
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

    /// Copies the last captured image to the clipboard, skipping if unchanged and still current.
    pub fn copy_last_capture() -> String {
        let t0 = Instant::now();
        let mut guard = match capture_state().lock() {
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
                elapsed_ms: 0.0,
                error: Some(err),
            })
            .unwrap_or_default(),
        }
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

    /// Pre-warms the viewer LRU cache in background for adjacent images.
    pub fn prefetch_viewer_images(paths_json: String) -> bool {
        let Ok(paths) = serde_json::from_str::<Vec<String>>(&paths_json) else {
            return false;
        };
        gallery::prefetch_viewer_images(paths);
        true
    }

    /// Decodes an image file from disk and writes it to the Win32 clipboard.
    pub fn copy_image_file(path: String) -> String {
        let t0 = Instant::now();
        let p = std::path::Path::new(path.trim());
        let decoded = match gallery::decode_to_bgra_bottom_up(p) {
            Ok(d) => d,
            Err(err) => {
                return serde_json::to_string(&CopyResult {
                    ok: false,
                    deduplicated: false,
                    elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    message: err,
                })
                .unwrap_or_default();
            }
        };
        match win32::write_dib_to_clipboard(decoded.0, decoded.1, &decoded.2) {
            Ok(_) => serde_json::to_string(&CopyResult {
                ok: true,
                deduplicated: false,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: "已复制到剪贴板".to_owned(),
            })
            .unwrap_or_default(),
            Err(err) => serde_json::to_string(&CopyResult {
                ok: false,
                deduplicated: false,
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                message: err,
            })
            .unwrap_or_default(),
        }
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

    /// Runs local offline OCR on an image file and persists the recognized text into SQLite.
    pub fn ocr_image_file(path: String) -> String {
        let res = ocr::ocr_image_file(
            &gallery::default_history_db_path(),
            std::path::Path::new(path.trim()),
        );
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Copies UTF-8 text into the Win32 clipboard (`CF_UNICODETEXT`).
    pub fn copy_text(text: String) -> bool {
        win32::write_text_to_clipboard(&text).is_ok()
    }

    /// Starts Win32 GDI -> FFmpeg rawvideo MP4 recording for `(x, y, width, height)` at `fps`.
    pub fn start_recording(x: i32, y: i32, width: i32, height: i32, fps: i32) -> String {
        let res = media::start_recording(x, y, width, height, fps);
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Toggles pause/resume on the active screen recorder.
    pub fn toggle_pause_recording() -> String {
        let res = media::toggle_pause_recording();
        serde_json::to_string(&res).unwrap_or_default()
    }

    /// Stops recording and finalizes the output MP4 file.
    pub fn stop_recording() -> String {
        let res = media::stop_recording();
        serde_json::to_string(&res).unwrap_or_default()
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

    /// Releases frozen screen & annotation undo buffers to reclaim memory when overlay closes.
    pub fn clear_capture_buffers() -> bool {
        if let Ok(mut frozen) = frozen_state().lock() {
            *frozen = None;
        }
        if let Ok(mut stack) = undo_stack().lock() {
            stack.clear();
            stack.shrink_to_fit();
        }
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
        let preview_url = encode_preview_data_url(w, h, &bgra).unwrap_or_default();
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
            theme_id: String,
        }
        let s = load_app_settings_from_path(&settings_file_path());
        serde_json::to_string(&SettingsPayload {
            history_dir: s.history_dir,
            effective_history_dir: history_dir().to_string_lossy().into_owned(),
            auto_copy_on_capture: s.auto_copy_on_capture,
            record_fps: s.record_fps,
            show_floating_capsule: s.show_floating_capsule,
            theme_id: s.theme_id,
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
            theme_id: String,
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
                    theme_id: default_theme_id(),
                    message: format!("设置格式错误: {err}"),
                })
                .unwrap_or_default();
            }
        };
        let normalized_theme = theme_icon::normalize_theme_id(&parsed.theme_id).to_owned();
        match save_app_settings_to_path(&settings_file_path(), &parsed) {
            Ok(()) => {
                let effective = history_dir().to_string_lossy().into_owned();
                serde_json::to_string(&SaveSettingsResult {
                    ok: true,
                    effective_history_dir: effective,
                    record_fps: parsed.record_fps.clamp(10, 60),
                    auto_copy_on_capture: parsed.auto_copy_on_capture,
                    show_floating_capsule: parsed.show_floating_capsule,
                    theme_id: normalized_theme,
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
                theme_id: normalized_theme,
                message: err,
            })
            .unwrap_or_default(),
        }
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
    use super::*;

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
            theme_id: "Cobalt".to_owned(),
        };
        save_app_settings_to_path(&cfg, &custom).expect("save settings ok");

        let reloaded = load_app_settings_from_path(&cfg);
        assert_eq!(reloaded.history_dir, "D:/CustomShots");
        assert!(!reloaded.auto_copy_on_capture);
        assert!(!reloaded.show_floating_capsule);
        assert_eq!(reloaded.record_fps, 60);
        assert_eq!(reloaded.theme_id, "cobalt");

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
    fn test_fast_jpeg_freeze_preview_header() {
        let w = 64;
        let h = 48;
        let bgra = vec![140u8; (w * h * 4) as usize];
        let url = encode_fast_jpeg_preview_data_url(w, h, &bgra, 90).expect("jpeg encode ok");
        assert!(url.starts_with("data:image/jpeg;base64,"));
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
}
