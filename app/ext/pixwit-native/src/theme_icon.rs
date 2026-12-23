//! Procedural multi-size theme icon renderer, ICO writer, and Win32 runtime
//! taskbar/window (`WM_SETICON`) + file-association `DefaultIcon` updater.

use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder};
use serde::Serialize;
use std::fs;
use std::path::PathBuf;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyThemeIconResult {
    pub ok: bool,
    pub theme_id: String,
    pub ico_path: String,
    pub updated_windows: usize,
    pub message: String,
}

pub fn normalize_theme_id(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cobalt" => "cobalt",
        "emerald" => "emerald",
        "amber" => "amber",
        "rose" => "rose",
        "slate" => "slate",
        _ => "violet",
    }
}

pub fn theme_gradient_rgb(theme_id: &str) -> ([u8; 3], [u8; 3]) {
    match normalize_theme_id(theme_id) {
        "cobalt" => ([0x3B, 0x82, 0xF6], [0x1D, 0x4E, 0xD8]),
        "emerald" => ([0x10, 0xB9, 0x81], [0x04, 0x78, 0x57]),
        "amber" => ([0xF5, 0x9E, 0x0B], [0xB4, 0x53, 0x09]),
        "rose" => ([0xF4, 0x3F, 0x5E], [0xBE, 0x12, 0x3C]),
        "slate" => ([0x71, 0x71, 0x7A], [0x3F, 0x3F, 0x46]),
        _ => ([0x8B, 0x5C, 0xF6], [0x5B, 0x21, 0xB6]),
    }
}

#[inline]
fn lerp_u8(a: u8, b: u8, t: f32) -> u8 {
    let t = t.clamp(0.0, 1.0);
    (a as f32 + (b as f32 - a as f32) * t).round().clamp(0.0, 255.0) as u8
}

#[inline]
fn smooth_cov(sdf: f32, edge_px: f32) -> f32 {
    (0.5 - sdf / edge_px).clamp(0.0, 1.0)
}

#[inline]
fn sd_rounded_box(px: f32, py: f32, half_w: f32, half_h: f32, radius: f32) -> f32 {
    let qx = px.abs() - (half_w - radius);
    let qy = py.abs() - (half_h - radius);
    let ox = qx.max(0.0);
    let oy = qy.max(0.0);
    (ox * ox + oy * oy).sqrt() + qx.max(qy).min(0.0) - radius
}

#[inline]
fn sd_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let pax = px - ax;
    let pay = py - ay;
    let bax = bx - ax;
    let bay = by - ay;
    let denom = bax * bax + bay * bay;
    let h = if denom > 1e-6 {
        ((pax * bax + pay * bay) / denom).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let dx = pax - bax * h;
    let dy = pay - bay * h;
    (dx * dx + dy * dy).sqrt()
}

#[inline]
fn alpha_blend(dst: [u8; 4], src_rgb: [u8; 3], src_alpha: f32) -> [u8; 4] {
    let a = src_alpha.clamp(0.0, 1.0);
    if a <= 0.0 {
        return dst;
    }
    let inv = 1.0 - a;
    let out_a = a + (dst[3] as f32 / 255.0) * inv;
    let r = (src_rgb[0] as f32 * a + dst[0] as f32 * inv).round().clamp(0.0, 255.0) as u8;
    let g = (src_rgb[1] as f32 * a + dst[1] as f32 * inv).round().clamp(0.0, 255.0) as u8;
    let b = (src_rgb[2] as f32 * a + dst[2] as f32 * inv).round().clamp(0.0, 255.0) as u8;
    [r, g, b, (out_a * 255.0).round().clamp(0.0, 255.0) as u8]
}

/// Renders the PixWit rounded-square viewfinder icon in RGBA top-down format.
pub fn render_theme_icon_rgba(theme_id: &str, size: u32) -> Vec<u8> {
    let size = size.max(1);
    let s = size as f32;
    let scale = s / 64.0;
    let aa = 1.25 / scale.max(0.25);
    let (c0, c1) = theme_gradient_rgb(theme_id);

    // Coordinates match the 64x64 SVG viewBox
    let half = 30.0_f32;
    let corner_r = 16.0_f32;
    let stroke_half = if size <= 16 { 2.4 } else { 2.0 };
    let ring_half = if size <= 16 { 2.1 } else { 1.8 };

    // 4 viewfinder corner L-brackets (top-left, top-right, bottom-right, bottom-left)
    let segments: [(f32, f32, f32, f32); 8] = [
        (18.0, 25.0, 18.0, 16.0),
        (18.0, 16.0, 27.0, 16.0),
        (37.0, 16.0, 46.0, 16.0),
        (46.0, 16.0, 46.0, 25.0),
        (46.0, 39.0, 46.0, 48.0),
        (46.0, 48.0, 37.0, 48.0),
        (27.0, 48.0, 18.0, 48.0),
        (18.0, 48.0, 18.0, 39.0),
    ];

    let mut out = vec![0u8; (size * size * 4) as usize];
    for y in 0..size {
        for x in 0..size {
            let ux = ((x as f32) + 0.5) / s * 64.0;
            let uy = ((y as f32) + 0.5) / s * 64.0;

            let bg_sdf = sd_rounded_box(ux - 32.0, uy - 32.0, half, half, corner_r);
            let bg_cov = smooth_cov(bg_sdf, aa);
            if bg_cov <= 0.0 {
                continue;
            }

            let t = ((ux + uy) / 128.0).clamp(0.0, 1.0);
            let mut px = [
                lerp_u8(c0[0], c1[0], t),
                lerp_u8(c0[1], c1[1], t),
                lerp_u8(c0[2], c1[2], t),
                (bg_cov * 255.0).round().clamp(0.0, 255.0) as u8,
            ];

            // Subtle inner highlight ring
            let inner_sdf = (sd_rounded_box(ux - 32.0, uy - 32.0, 29.0, 29.0, 15.0)).abs() - 0.75;
            let inner_cov = smooth_cov(inner_sdf, aa) * 0.22 * bg_cov;
            px = alpha_blend(px, [255, 255, 255], inner_cov);

            // Viewfinder brackets
            let mut min_seg = f32::MAX;
            for &(ax, ay, bx, by) in &segments {
                let d = sd_segment(ux, uy, ax, ay, bx, by);
                if d < min_seg {
                    min_seg = d;
                }
            }
            let bracket_cov = smooth_cov(min_seg - stroke_half, aa);

            // Center lens ring + pupil dot
            let dist_center = ((ux - 32.0).powi(2) + (uy - 32.0).powi(2)).sqrt();
            let ring_cov = smooth_cov((dist_center - 7.0).abs() - ring_half, aa);
            let dot_cov = smooth_cov(dist_center - 2.3, aa);

            let fg_cov = bracket_cov.max(ring_cov).max(dot_cov) * bg_cov;
            px = alpha_blend(px, [255, 255, 255], fg_cov);

            let idx = ((y * size + x) * 4) as usize;
            out[idx..idx + 4].copy_from_slice(&px);
        }
    }
    out
}

pub fn encode_png_rgba(rgba: &[u8], size: u32) -> Result<Vec<u8>, String> {
    let mut png = Vec::new();
    let encoder = PngEncoder::new(&mut png);
    encoder
        .write_image(rgba, size, size, ColorType::Rgba8.into())
        .map_err(|e| format!("PNG 编码失败: {e}"))?;
    Ok(png)
}

/// Builds a multi-resolution PNG-in-ICO container (16, 32, 48, 256).
pub fn build_multi_size_ico(theme_id: &str) -> Result<Vec<u8>, String> {
    const SIZES: [u32; 4] = [16, 32, 48, 256];
    let mut pngs = Vec::with_capacity(SIZES.len());
    for &sz in &SIZES {
        let rgba = render_theme_icon_rgba(theme_id, sz);
        pngs.push((sz, encode_png_rgba(&rgba, sz)?));
    }

    let count = pngs.len() as u16;
    let mut out = Vec::with_capacity(6 + pngs.len() * 16 + pngs.iter().map(|(_, p)| p.len()).sum::<usize>());
    // ICONDIR
    out.extend_from_slice(&0u16.to_le_bytes()); // reserved
    out.extend_from_slice(&1u16.to_le_bytes()); // type = 1 (icon)
    out.extend_from_slice(&count.to_le_bytes());

    let mut offset = 6 + (pngs.len() * 16) as u32;
    for (sz, png) in &pngs {
        let dim_byte = if *sz >= 256 { 0u8 } else { *sz as u8 };
        out.push(dim_byte); // width
        out.push(dim_byte); // height
        out.push(0); // color count
        out.push(0); // reserved
        out.extend_from_slice(&1u16.to_le_bytes()); // planes
        out.extend_from_slice(&32u16.to_le_bytes()); // bit count
        out.extend_from_slice(&(png.len() as u32).to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        offset += png.len() as u32;
    }
    for (_, png) in pngs {
        out.extend_from_slice(&png);
    }
    Ok(out)
}

pub fn current_theme_ico_path(theme_id: &str) -> PathBuf {
    let norm = normalize_theme_id(theme_id);
    crate::gallery::app_data_dir()
        .join("icons")
        .join(format!("pixwit_{norm}.ico"))
}

pub fn write_theme_ico_file(theme_id: &str) -> Result<PathBuf, String> {
    let path = current_theme_ico_path(theme_id);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建图标目录失败: {e}"))?;
    }
    let ico_bytes = build_multi_size_ico(theme_id)?;
    fs::write(&path, ico_bytes).map_err(|e| format!("写入主题图标文件失败: {e}"))?;
    Ok(path)
}

struct OwnedResource<T> {
    value: Option<T>,
    release: fn(T),
}
impl<T> OwnedResource<T> {
    fn new(value: T, release: fn(T)) -> Self { Self { value: Some(value), release } }
    fn get(&self) -> &T { self.value.as_ref().expect("owner contains value") }
    fn take(mut self) -> T { self.value.take().expect("owner contains value") }
}
impl<T> Drop for OwnedResource<T> {
    fn drop(&mut self) {
        if let Some(value) = self.value.take() { (self.release)(value); }
    }
}

#[cfg(windows)]
mod win_icon {
    use super::{encode_png_rgba, normalize_theme_id, render_theme_icon_rgba};
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateIconFromResourceEx, DestroyIcon, EnumWindows, GetWindowThreadProcessId, ICON_BIG,
        ICON_SMALL, LR_DEFAULTCOLOR, SendMessageW, WM_SETICON,
    };

    static HICON_CACHE: OnceLock<Mutex<HashMap<&'static str, (isize, isize)>>> = OnceLock::new();

    fn cache() -> &'static Mutex<HashMap<&'static str, (isize, isize)>> {
        HICON_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    type OwnedHicon = super::OwnedResource<isize>;

    fn destroy_hicon(hicon: isize) {
        if hicon != 0 { unsafe { DestroyIcon(hicon as _) }; }
    }

    fn create_hicon_for_size(theme_id: &str, size: i32) -> Result<OwnedHicon, String> {
        let rgba = render_theme_icon_rgba(theme_id, size as u32);
        let png = encode_png_rgba(&rgba, size as u32)?;
        unsafe {
            let hicon = CreateIconFromResourceEx(
                png.as_ptr(),
                png.len() as u32,
                1,
                0x0003_0000,
                size,
                size,
                LR_DEFAULTCOLOR,
            );
            if hicon.is_null() {
                Err(format!("CreateIconFromResourceEx failed for size {size}"))
            } else {
                Ok(OwnedHicon::new(hicon as isize, destroy_hicon))
            }
        }
    }

    fn get_or_create_hicons(theme_id: &str) -> Result<(isize, isize), String> {
        let key = normalize_theme_id(theme_id);
        let guard = cache().lock().map_err(|_| "图标缓存锁异常".to_owned())?;
        if let Some(&pair) = guard.get(key) {
            return Ok(pair);
        }
        drop(guard);

        let small = create_hicon_for_size(key, 16)?;
        let big = create_hicon_for_size(key, 32)?;
        let mut guard = cache().lock().map_err(|_| "图标缓存锁异常".to_owned())?;
        if let Some(&pair) = guard.get(key) {
            return Ok(pair);
        }
        let pair = (*small.get(), *big.get());
        guard.insert(key, pair);
        // The bounded cache keeps these handles alive while any HWND uses them.
        small.take();
        big.take();
        Ok(pair)
    }

    struct EnumState {
        pid: u32,
        small: isize,
        big: isize,
        updated: usize,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> i32 {
        let state = unsafe { &mut *(lparam as *mut EnumState) };
        let mut win_pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut win_pid);
            if win_pid == state.pid {
                SendMessageW(hwnd, WM_SETICON, ICON_SMALL as usize, state.small);
                SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, state.big);
                state.updated += 1;
            }
        }
        1
    }

    pub fn apply_process_window_icons(theme_id: &str) -> Result<usize, String> {
        let (small, big) = get_or_create_hicons(theme_id)?;
        let mut state = EnumState {
            pid: std::process::id(),
            small,
            big,
            updated: 0,
        };
        unsafe {
            EnumWindows(Some(enum_proc), (&mut state as *mut EnumState) as LPARAM);
        }
        Ok(state.updated)
    }
}

#[cfg(not(windows))]
mod win_icon {
    pub fn apply_process_window_icons(_theme_id: &str) -> Result<usize, String> {
        Ok(0)
    }
}

pub fn apply_theme_icon(theme_id: &str) -> ApplyThemeIconResult {
    let norm = normalize_theme_id(theme_id).to_owned();
    let ico_path = match write_theme_ico_file(&norm) {
        Ok(p) => p,
        Err(e) => {
            return ApplyThemeIconResult {
                ok: false,
                theme_id: norm,
                ico_path: String::new(),
                updated_windows: 0,
                message: e,
            };
        }
    };

    let updated_windows = match win_icon::apply_process_window_icons(&norm) {
        Ok(count) => count,
        Err(e) => {
            return ApplyThemeIconResult {
                ok: false,
                theme_id: norm,
                ico_path: ico_path.to_string_lossy().into_owned(),
                updated_windows: 0,
                message: e,
            };
        }
    };

    crate::assoc::update_default_icon_if_registered(&ico_path);

    ApplyThemeIconResult {
        ok: true,
        theme_id: norm,
        ico_path: ico_path.to_string_lossy().into_owned(),
        updated_windows,
        message: "已更新运行时窗口与关联图标".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owned_icons_release_on_partial_construction_lock_failure_and_duplicate() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static DROPS: AtomicUsize = AtomicUsize::new(0);
        fn release(_: usize) { DROPS.fetch_add(1, Ordering::SeqCst); }
        fn construct(fail_big: bool, fail_lock: bool, duplicate: bool) -> Result<(), ()> {
            let small = OwnedResource::new(1usize, release);
            if fail_big { return Err(()); }
            let big = OwnedResource::new(2usize, release);
            if fail_lock { return Err(()); }
            if duplicate { return Ok(()); }
            small.take();
            big.take();
            Ok(())
        }
        DROPS.store(0, Ordering::SeqCst);
        assert!(construct(true, false, false).is_err());
        assert_eq!(DROPS.load(Ordering::SeqCst), 1);
        assert!(construct(false, true, false).is_err());
        assert_eq!(DROPS.load(Ordering::SeqCst), 3);
        assert!(construct(false, false, true).is_ok());
        assert_eq!(DROPS.load(Ordering::SeqCst), 5);
        assert!(construct(false, false, false).is_ok());
        assert_eq!(DROPS.load(Ordering::SeqCst), 5);
    }

    #[test]
    fn normalized_theme_cache_has_only_six_keys() {
        let keys: std::collections::HashSet<_> = [
            "violet", "cobalt", "emerald", "amber", "rose", "slate",
            " COBALT ", "user-theme-a", "user-theme-b", "",
        ].into_iter().map(normalize_theme_id).collect();
        assert_eq!(keys.len(), 6);
    }

    #[test]
    fn test_normalize_theme_id_and_distinct_rgb() {
        assert_eq!(normalize_theme_id("  COBALT "), "cobalt");
        assert_eq!(normalize_theme_id("unbounded-user-theme"), "violet");
        assert_eq!(normalize_theme_id("unknown"), "violet");
        assert_ne!(theme_gradient_rgb("violet"), theme_gradient_rgb("cobalt"));
        assert_ne!(theme_gradient_rgb("emerald"), theme_gradient_rgb("amber"));
        assert_ne!(theme_gradient_rgb("rose"), theme_gradient_rgb("slate"));
    }

    #[test]
    fn test_render_theme_icon_rgba_dimensions_and_center() {
        let rgba = render_theme_icon_rgba("emerald", 32);
        assert_eq!(rgba.len(), 32 * 32 * 4);
        // Corners outside rounded square should be transparent
        assert_eq!(rgba[3], 0);
        // Center pixel should be opaque white lens pupil
        let center_idx = ((16 * 32 + 16) * 4) as usize;
        assert_eq!(rgba[center_idx + 3], 255);
    }

    #[test]
    fn test_build_multi_size_ico_structure() {
        let ico = build_multi_size_ico("cobalt").expect("build ico");
        // ICONDIR header: reserved=0, type=1, count=4
        assert_eq!(&ico[0..6], &[0, 0, 1, 0, 4, 0]);
        // First directory entry: 16x16
        assert_eq!(ico[6], 16);
        assert_eq!(ico[7], 16);
        // Fourth directory entry (256x256 encoded as 0,0)
        let entry4 = 6 + 3 * 16;
        assert_eq!(ico[entry4], 0);
        assert_eq!(ico[entry4 + 1], 0);
        // Payload at offset 6 + 4*16 = 70 starts with PNG magic
        assert_eq!(&ico[70..78], b"\x89PNG\r\n\x1a\n");
    }
}
