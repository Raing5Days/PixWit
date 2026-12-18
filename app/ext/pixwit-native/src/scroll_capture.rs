//! Rolling / panoramic screenshot capture (vertical & horizontal) with:
//! - Dedicated background worker thread (never blocks QuickJS UI thread)
//! - Automatic live manual-scroll watching (scroll naturally inside the frame -> auto-stitches)
//! - Triple-safety auto-scroll (stops immediately on ESC, mouse click, mouse move-away,
//!   reaching page end, or 2 consecutive unmatched/stalled frames)
//! - Two-stage texture-weighted signature + 2D pixel-exact overlap stitching

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const MAX_STITCH_DIM: u32 = 16_000;
const MATCH_DIFF_THRESHOLD: f64 = 22.0;
const SAME_FRAME_THRESHOLD: f64 = 1.2;
const SIG_BINS: usize = 64;
const MAX_CONSECUTIVE_STALLS: usize = 2;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ScrollDirection {
    Vertical,
    Horizontal,
}

impl ScrollDirection {
    pub fn parse(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("horizontal") {
            Self::Horizontal
        } else {
            Self::Vertical
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vertical => "vertical",
            Self::Horizontal => "horizontal",
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollCaptureStatus {
    pub ok: bool,
    pub active: bool,
    pub auto_running: bool,
    pub direction: String,
    pub width: i32,
    pub height: i32,
    pub frames_count: usize,
    pub reached_end: bool,
    pub preview_url: String,
    pub message: String,
}

pub struct StitchOutcome {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub delta: u32,
    pub reached_end: bool,
    pub matched: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScrollStepMachine {
    pub auto_scroll: bool,
    pub reached_end: bool,
    pub consecutive_stalls: usize,
    pub frames_count: usize,
}

/// Pure deterministic state-machine transition for auto-scroll & manual-watch steps.
/// Guarantees auto-scroll terminates cleanly on end-of-page OR `MAX_CONSECUTIVE_STALLS`
/// consecutive unchanged/unmatched frames (never runs away indefinitely).
pub fn apply_scroll_step_state(
    machine: &mut ScrollStepMachine,
    is_auto_step: bool,
    same_frame: bool,
    matched: bool,
    delta: u32,
    hit_dim_cap: bool,
) -> String {
    if same_frame {
        if is_auto_step {
            machine.consecutive_stalls += 1;
            if machine.consecutive_stalls >= MAX_CONSECUTIVE_STALLS {
                machine.auto_scroll = false;
                machine.reached_end = true;
                return "已到达页面底部/边界，自动滚屏已停止".to_owned();
            }
            return "检测到底部边界，再次确认中...".to_owned();
        }
        return String::new();
    }

    if !matched {
        if is_auto_step {
            machine.consecutive_stalls += 1;
            if machine.consecutive_stalls >= MAX_CONSECUTIVE_STALLS {
                machine.auto_scroll = false;
                return "连续未匹配到重叠区，已自动停止（可手动慢滚）".to_owned();
            }
            return "未匹配到重叠区，重试中...".to_owned();
        }
        return "滚动较快未匹配到重叠区，请稍微回滚一点".to_owned();
    }

    if delta > 0 {
        machine.frames_count += 1;
        machine.consecutive_stalls = 0;
        if hit_dim_cap {
            machine.reached_end = true;
            machine.auto_scroll = false;
            return format!("已达最大长图尺寸上限（{} 帧）", machine.frames_count);
        }
        return format!("已拼接第 {} 帧", machine.frames_count);
    }

    if is_auto_step {
        machine.consecutive_stalls += 1;
        if machine.consecutive_stalls >= MAX_CONSECUTIVE_STALLS {
            machine.auto_scroll = false;
            machine.reached_end = true;
            return "已到达边界，自动滚屏已停止".to_owned();
        }
    }
    String::new()
}

struct ScrollSessionData {
    origin_x: i32,
    origin_y: i32,
    view_w: u32,
    view_h: u32,
    direction: ScrollDirection,
    canvas_w: u32,
    canvas_h: u32,
    canvas_rgba: Vec<u8>,
    prev_frame_rgba: Vec<u8>,
    machine: ScrollStepMachine,
    auto_started_at: Option<Instant>,
    auto_ticks: usize,
    message: String,
}

struct ActiveScrollSession {
    data: Arc<Mutex<ScrollSessionData>>,
    stop_flag: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

static SCROLL_SESSION: OnceLock<Mutex<Option<ActiveScrollSession>>> = OnceLock::new();

fn session_lock() -> &'static Mutex<Option<ActiveScrollSession>> {
    SCROLL_SESSION.get_or_init(|| Mutex::new(None))
}

pub fn bgra_bottom_up_to_rgba_top_down(width: u32, height: u32, bgra: &[u8]) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let row_bytes = w * 4;
    let mut out = vec![0u8; row_bytes * h];
    for top_y in 0..h {
        let dib_y = h - 1 - top_y;
        let src_row = &bgra[dib_y * row_bytes..(dib_y + 1) * row_bytes];
        let dst_row = &mut out[top_y * row_bytes..(top_y + 1) * row_bytes];
        for (s, d) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
            d[0] = s[2];
            d[1] = s[1];
            d[2] = s[0];
            d[3] = 255;
        }
    }
    out
}

pub fn rgba_top_down_to_bgra_bottom_up(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let row_bytes = w * 4;
    let mut out = vec![0u8; row_bytes * h];
    for top_y in 0..h {
        let dib_y = h - 1 - top_y;
        let src_row = &rgba[top_y * row_bytes..(top_y + 1) * row_bytes];
        let dst_row = &mut out[dib_y * row_bytes..(dib_y + 1) * row_bytes];
        for (s, d) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
            d[0] = s[2];
            d[1] = s[1];
            d[2] = s[0];
            d[3] = 255;
        }
    }
    out
}

fn frames_interior_nearly_identical(w: u32, h: u32, a: &[u8], b: &[u8]) -> bool {
    let wu = w as usize;
    let hu = h as usize;
    if a.len() < wu * hu * 4 || b.len() < wu * hu * 4 {
        return false;
    }
    let x0 = wu / 10;
    let x1 = (wu * 9 / 10).max(x0 + 1).min(wu);
    let y0 = hu / 10;
    let y1 = (hu * 9 / 10).max(y0 + 1).min(hu);
    let x_step = ((x1 - x0) / 96).max(1);
    let y_step = ((y1 - y0) / 96).max(1);

    let mut sad = 0u64;
    let mut cnt = 0u64;
    for y in (y0..y1).step_by(y_step) {
        let row = y * wu * 4;
        for x in (x0..x1).step_by(x_step) {
            let i = row + x * 4;
            sad += a[i].abs_diff(b[i]) as u64
                + a[i + 1].abs_diff(b[i + 1]) as u64
                + a[i + 2].abs_diff(b[i + 2]) as u64;
            cnt += 3;
        }
    }
    cnt > 0 && (sad as f64 / cnt as f64) < SAME_FRAME_THRESHOLD
}

fn build_row_signatures(w: usize, h: usize, rgba: &[u8]) -> (Vec<[u8; SIG_BINS]>, Vec<u32>) {
    let x0 = (w * 8 / 100).min(w.saturating_sub(2));
    let x1 = (w * 92 / 100).max(x0 + 1).min(w);
    let span = (x1 - x0).max(1);

    let mut sigs = vec![[0u8; SIG_BINS]; h];
    let mut weights = vec![0u32; h];

    for y in 0..h {
        let row_off = y * w * 4;
        let mut bins = [0u8; SIG_BINS];
        let mut min_l = 255u8;
        let mut max_l = 0u8;
        let mut edge_sum = 0u32;

        for b in 0..SIG_BINS {
            let bx0 = x0 + (b * span) / SIG_BINS;
            let bx1 = (x0 + ((b + 1) * span) / SIG_BINS).max(bx0 + 1).min(x1);
            let step = ((bx1 - bx0) / 4).max(1);
            let mut sum = 0u32;
            let mut cnt = 0u32;
            let mut x = bx0;
            while x < bx1 {
                let i = row_off + x * 4;
                let luma = (77u32 * rgba[i] as u32 + 150u32 * rgba[i + 1] as u32 + 29u32 * rgba[i + 2] as u32) >> 8;
                sum += luma;
                cnt += 1;
                x += step;
            }
            let val = if cnt > 0 { (sum / cnt) as u8 } else { 255 };
            bins[b] = val;
            if val < min_l {
                min_l = val;
            }
            if val > max_l {
                max_l = val;
            }
            if b > 0 {
                let d = val.abs_diff(bins[b - 1]) as u32;
                if d >= 4 {
                    edge_sum += d;
                }
            }
        }

        sigs[y] = bins;
        let contrast = max_l.saturating_sub(min_l) as u32;
        weights[y] = if contrast >= 10 { edge_sum + contrast } else { 0 };
    }

    (sigs, weights)
}

fn build_col_signatures(w: usize, h: usize, rgba: &[u8]) -> (Vec<[u8; SIG_BINS]>, Vec<u32>) {
    let y0 = (h * 8 / 100).min(h.saturating_sub(2));
    let y1 = (h * 92 / 100).max(y0 + 1).min(h);
    let span = (y1 - y0).max(1);

    let mut sigs = vec![[0u8; SIG_BINS]; w];
    let mut weights = vec![0u32; w];

    for x in 0..w {
        let mut bins = [0u8; SIG_BINS];
        let mut min_l = 255u8;
        let mut max_l = 0u8;
        let mut edge_sum = 0u32;

        for b in 0..SIG_BINS {
            let by0 = y0 + (b * span) / SIG_BINS;
            let by1 = (y0 + ((b + 1) * span) / SIG_BINS).max(by0 + 1).min(y1);
            let step = ((by1 - by0) / 4).max(1);
            let mut sum = 0u32;
            let mut cnt = 0u32;
            let mut y = by0;
            while y < by1 {
                let i = (y * w + x) * 4;
                let luma = (77u32 * rgba[i] as u32 + 150u32 * rgba[i + 1] as u32 + 29u32 * rgba[i + 2] as u32) >> 8;
                sum += luma;
                cnt += 1;
                y += step;
            }
            let val = if cnt > 0 { (sum / cnt) as u8 } else { 255 };
            bins[b] = val;
            if val < min_l {
                min_l = val;
            }
            if val > max_l {
                max_l = val;
            }
            if b > 0 {
                let d = val.abs_diff(bins[b - 1]) as u32;
                if d >= 4 {
                    edge_sum += d;
                }
            }
        }

        sigs[x] = bins;
        let contrast = max_l.saturating_sub(min_l) as u32;
        weights[x] = if contrast >= 10 { edge_sum + contrast } else { 0 };
    }

    (sigs, weights)
}

#[inline]
fn sig_l1_diff(a: &[u8; SIG_BINS], b: &[u8; SIG_BINS]) -> f64 {
    let mut sum = 0u32;
    for i in 0..SIG_BINS {
        sum += a[i].abs_diff(b[i]) as u32;
    }
    sum as f64 / SIG_BINS as f64
}

pub fn stitch_vertical_rgba(
    base_w: u32,
    base_h: u32,
    base: &[u8],
    next_w: u32,
    next_h: u32,
    next: &[u8],
) -> StitchOutcome {
    if base_w != next_w || base_w < 8 || base_h < 8 || next_h < 8 {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: false,
            matched: false,
        };
    }

    let wu = base_w as usize;
    let bhu = base_h as usize;
    let nhu = next_h as usize;
    let row_bytes = wu * 4;

    let prev_start_row = bhu.saturating_sub(nhu);
    let prev_h = bhu - prev_start_row;
    let prev_slice = &base[prev_start_row * row_bytes..bhu * row_bytes];

    if prev_h == nhu && frames_interior_nearly_identical(base_w, next_h, prev_slice, next) {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: true,
            matched: true,
        };
    }

    let (prev_sigs, prev_w) = build_row_signatures(wu, prev_h, prev_slice);
    let (next_sigs, next_w_arr) = build_row_signatures(wu, nhu, next);

    let min_ov = (prev_h.min(nhu) / 8).clamp(16, 48);
    let max_delta = prev_h.min(nhu).saturating_sub(min_ov);
    if max_delta < 4 {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: false,
            matched: false,
        };
    }

    let mut candidates: Vec<(usize, f64)> = Vec::with_capacity(max_delta);

    for delta in 4..=max_delta {
        let ov = prev_h.min(nhu).saturating_sub(delta);
        if ov < min_ov {
            break;
        }
        let margin = if ov > 96 { (ov / 10).min(40) } else { 0 };
        let r_start = margin;
        let r_end = ov.saturating_sub(margin);
        let r_step = if r_end - r_start > 160 { 2 } else { 1 };

        let mut weighted_err = 0.0f64;
        let mut total_weight = 0.0f64;
        let mut textured = 0usize;

        let mut r = r_start;
        while r < r_end {
            let py = delta + r;
            let ny = r;
            let rw = prev_w[py].max(next_w_arr[ny]);
            if rw > 0 {
                let d = sig_l1_diff(&prev_sigs[py], &next_sigs[ny]);
                weighted_err += d * (rw as f64);
                total_weight += rw as f64;
                textured += 1;
            }
            r += r_step;
        }

        if textured >= 4 && total_weight > 0.0 {
            candidates.push((delta, weighted_err / total_weight));
        }
    }

    candidates.sort_by(|a, b| a.1.total_cmp(&b.1));
    candidates.truncate(12);

    let x0 = (wu * 8 / 100).min(wu.saturating_sub(2));
    let x1 = (wu * 92 / 100).max(x0 + 1).min(wu);
    let x_step = if x1 - x0 > 400 { 2 } else { 1 };

    let mut best_delta = 0usize;
    let mut best_score = f64::MAX;

    for (delta, _coarse) in candidates {
        let ov = prev_h.min(nhu).saturating_sub(delta);
        let margin = if ov > 96 { (ov / 10).min(40) } else { 0 };
        let r_start = margin;
        let r_end = ov.saturating_sub(margin);
        let r_step = if r_end - r_start > 140 { 2 } else { 1 };

        let mut sad = 0u64;
        let mut cnt = 0u64;
        let mut r = r_start;
        while r < r_end {
            let py = delta + r;
            let ny = r;
            if prev_w[py].max(next_w_arr[ny]) > 0 {
                let p_off = py * row_bytes;
                let n_off = ny * row_bytes;
                let mut x = x0;
                while x < x1 {
                    let pi = p_off + x * 4;
                    let ni = n_off + x * 4;
                    sad += prev_slice[pi].abs_diff(next[ni]) as u64
                        + prev_slice[pi + 1].abs_diff(next[ni + 1]) as u64
                        + prev_slice[pi + 2].abs_diff(next[ni + 2]) as u64;
                    cnt += 3;
                    x += x_step;
                }
            }
            r += r_step;
        }
        if cnt > 0 {
            let fine = sad as f64 / cnt as f64;
            if fine < best_score {
                best_score = fine;
                best_delta = delta;
            }
        }
    }

    if best_delta == 0 || best_score > MATCH_DIFF_THRESHOLD {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: false,
            matched: false,
        };
    }

    let allowed_delta = (best_delta as u32).min(MAX_STITCH_DIM.saturating_sub(base_h));
    if allowed_delta == 0 {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: true,
            matched: true,
        };
    }

    let ov = prev_h.min(nhu).saturating_sub(best_delta);
    let split_in_next = ov / 2;
    let max_h = MAX_STITCH_DIM as usize;
    let keep_base_rows = (prev_start_row + best_delta + split_in_next).min(bhu).min(max_h);
    let next_tail_rows = nhu.saturating_sub(split_in_next);
    let actual_tail = next_tail_rows.min(max_h.saturating_sub(keep_base_rows));
    let new_h = keep_base_rows + actual_tail;

    let mut stitched = Vec::with_capacity(new_h * row_bytes);
    stitched.extend_from_slice(&base[0..keep_base_rows * row_bytes]);
    stitched.extend_from_slice(&next[split_in_next * row_bytes..(split_in_next + actual_tail) * row_bytes]);

    StitchOutcome {
        width: base_w,
        height: new_h as u32,
        rgba: stitched,
        delta: (new_h as u32).saturating_sub(base_h),
        reached_end: new_h as u32 >= MAX_STITCH_DIM,
        matched: true,
    }
}

pub fn stitch_horizontal_rgba(
    base_w: u32,
    base_h: u32,
    base: &[u8],
    next_w: u32,
    next_h: u32,
    next: &[u8],
) -> StitchOutcome {
    if base_h != next_h || base_h < 8 || base_w < 8 || next_w < 8 {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: false,
            matched: false,
        };
    }

    let bwu = base_w as usize;
    let nwu = next_w as usize;
    let hu = base_h as usize;

    let prev_start_col = bwu.saturating_sub(nwu);
    let prev_w = bwu - prev_start_col;
    let mut prev_slice = Vec::with_capacity(prev_w * hu * 4);
    for y in 0..hu {
        let s = (y * bwu + prev_start_col) * 4;
        prev_slice.extend_from_slice(&base[s..s + prev_w * 4]);
    }

    if prev_w == nwu && frames_interior_nearly_identical(next_w, base_h, &prev_slice, next) {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: true,
            matched: true,
        };
    }

    let (prev_sigs, prev_wt) = build_col_signatures(prev_w, hu, &prev_slice);
    let (next_sigs, next_wt) = build_col_signatures(nwu, hu, next);

    let min_ov = (prev_w.min(nwu) / 8).clamp(16, 48);
    let max_delta = prev_w.min(nwu).saturating_sub(min_ov);
    if max_delta < 4 {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: false,
            matched: false,
        };
    }

    let mut best_delta = 0usize;
    let mut best_score = f64::MAX;

    for delta in 4..=max_delta {
        let ov = prev_w.min(nwu).saturating_sub(delta);
        if ov < min_ov {
            break;
        }
        let margin = if ov > 96 { (ov / 10).min(40) } else { 0 };
        let c_start = margin;
        let c_end = ov.saturating_sub(margin);
        let c_step = if c_end - c_start > 160 { 2 } else { 1 };

        let mut weighted_err = 0.0f64;
        let mut total_weight = 0.0f64;
        let mut textured = 0usize;

        let mut c = c_start;
        while c < c_end {
            let px = delta + c;
            let nx = c;
            let cw = prev_wt[px].max(next_wt[nx]);
            if cw > 0 {
                let d = sig_l1_diff(&prev_sigs[px], &next_sigs[nx]);
                weighted_err += d * (cw as f64);
                total_weight += cw as f64;
                textured += 1;
            }
            c += c_step;
        }

        if textured >= 4 && total_weight > 0.0 {
            let score = weighted_err / total_weight;
            if score < best_score {
                best_score = score;
                best_delta = delta;
            }
        }
    }

    if best_delta == 0 || best_score > MATCH_DIFF_THRESHOLD {
        return StitchOutcome {
            width: base_w,
            height: base_h,
            rgba: base.to_vec(),
            delta: 0,
            reached_end: false,
            matched: false,
        };
    }

    let ov = prev_w.min(nwu).saturating_sub(best_delta);
    let split_in_next = ov / 2;
    let max_w = MAX_STITCH_DIM as usize;
    let keep_base_cols = (prev_start_col + best_delta + split_in_next).min(bwu).min(max_w);
    let next_tail_cols = nwu.saturating_sub(split_in_next);
    let actual_tail = next_tail_cols.min(max_w.saturating_sub(keep_base_cols));
    let new_w = keep_base_cols + actual_tail;

    let mut stitched = Vec::with_capacity(new_w * hu * 4);
    for y in 0..hu {
        let b_off = y * bwu * 4;
        stitched.extend_from_slice(&base[b_off..b_off + keep_base_cols * 4]);
        let n_off = (y * nwu + split_in_next) * 4;
        stitched.extend_from_slice(&next[n_off..n_off + actual_tail * 4]);
    }

    StitchOutcome {
        width: new_w as u32,
        height: base_h,
        rgba: stitched,
        delta: (new_w as u32).saturating_sub(base_w),
        reached_end: new_w as u32 >= MAX_STITCH_DIM,
        matched: true,
    }
}

#[cfg(windows)]
fn is_user_interrupt_key_down(check_mouse_buttons: bool) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON, VK_RBUTTON,
    };
    unsafe {
        if (GetAsyncKeyState(VK_ESCAPE as i32) as u16 & 0x8000) != 0 {
            return true;
        }
        if check_mouse_buttons {
            if (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0
                || (GetAsyncKeyState(VK_RBUTTON as i32) as u16 & 0x8000) != 0
            {
                return true;
            }
        }
        false
    }
}

#[cfg(not(windows))]
fn is_user_interrupt_key_down(_check_mouse_buttons: bool) -> bool {
    false
}

#[cfg(windows)]
fn dispatch_scroll_wheel(cx: i32, cy: i32, dir: ScrollDirection) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos;

    unsafe {
        let _ = SetCursorPos(cx, cy);
        let (flags, delta) = match dir {
            ScrollDirection::Vertical => (MOUSEEVENTF_WHEEL, (-120i32) as u32),
            ScrollDirection::Horizontal => (MOUSEEVENTF_HWHEEL, 120u32),
        };
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: delta,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let _ = SendInput(1, &input, std::mem::size_of::<INPUT>() as i32);
    }
}

#[cfg(not(windows))]
fn dispatch_scroll_wheel(_cx: i32, _cy: i32, _dir: ScrollDirection) {}

fn sleep_interruptible(total_ms: u64, stop_flag: &AtomicBool, check_esc: bool) -> bool {
    let mut slept = 0u64;
    while slept < total_ms {
        if stop_flag.load(Ordering::Relaxed) {
            return true;
        }
        if check_esc && is_user_interrupt_key_down(false) {
            return true;
        }
        let step = (total_ms - slept).min(40);
        thread::sleep(Duration::from_millis(step));
        slept += step;
    }
    false
}

fn snapshot_status(d: &ScrollSessionData) -> ScrollCaptureStatus {
    ScrollCaptureStatus {
        ok: true,
        active: true,
        auto_running: d.machine.auto_scroll,
        direction: d.direction.as_str().to_owned(),
        width: d.canvas_w as i32,
        height: d.canvas_h as i32,
        frames_count: d.machine.frames_count,
        reached_end: d.machine.reached_end,
        preview_url: String::new(),
        message: d.message.clone(),
    }
}

fn process_captured_frame(d: &mut ScrollSessionData, next_rgba: Vec<u8>, is_auto_step: bool) {
    let same = frames_interior_nearly_identical(d.view_w, d.view_h, &d.prev_frame_rgba, &next_rgba);
    if same {
        let msg = apply_scroll_step_state(&mut d.machine, is_auto_step, true, true, 0, false);
        if !msg.is_empty() {
            d.message = msg;
        }
        return;
    }

    let outcome = match d.direction {
        ScrollDirection::Vertical => stitch_vertical_rgba(
            d.canvas_w,
            d.canvas_h,
            &d.canvas_rgba,
            d.view_w,
            d.view_h,
            &next_rgba,
        ),
        ScrollDirection::Horizontal => stitch_horizontal_rgba(
            d.canvas_w,
            d.canvas_h,
            &d.canvas_rgba,
            d.view_w,
            d.view_h,
            &next_rgba,
        ),
    };

    let msg = apply_scroll_step_state(
        &mut d.machine,
        is_auto_step,
        false,
        outcome.matched,
        outcome.delta,
        outcome.reached_end,
    );
    if outcome.matched && outcome.delta > 0 {
        d.canvas_w = outcome.width;
        d.canvas_h = outcome.height;
        d.canvas_rgba = outcome.rgba;
        d.prev_frame_rgba = next_rgba;
        d.message = format!("{}（{}×{}）", msg, d.canvas_w, d.canvas_h);
    } else if !msg.is_empty() {
        d.message = msg;
    }
}

fn stop_and_take_session() -> Option<ActiveScrollSession> {
    let mut sess = match session_lock().lock() {
        Ok(mut g) => g.take(),
        Err(_) => None,
    };
    if let Some(ref mut active) = sess {
        active.stop_flag.store(true, Ordering::SeqCst);
        if let Some(handle) = active.worker.take() {
            let _ = handle.join();
        }
    }
    sess
}

pub fn start_scroll_capture(
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    direction: &str,
) -> ScrollCaptureStatus {
    let _ = stop_and_take_session();

    let safe_w = w.max(32);
    let safe_h = h.max(32);
    let dir = ScrollDirection::parse(direction);
    let (_ox, _oy, cw, ch, bgra) = match crate::win32::capture_rect_bgra(x, y, safe_w, safe_h) {
        Ok(v) => v,
        Err(e) => {
            return ScrollCaptureStatus {
                ok: false,
                active: false,
                auto_running: false,
                direction: dir.as_str().to_owned(),
                width: 0,
                height: 0,
                frames_count: 0,
                reached_end: false,
                preview_url: String::new(),
                message: format!("长截图首帧捕获失败: {e}"),
            };
        }
    };

    let rgba = bgra_bottom_up_to_rgba_top_down(cw as u32, ch as u32, &bgra);
    let data = Arc::new(Mutex::new(ScrollSessionData {
        origin_x: x,
        origin_y: y,
        view_w: cw as u32,
        view_h: ch as u32,
        direction: dir,
        canvas_w: cw as u32,
        canvas_h: ch as u32,
        prev_frame_rgba: rgba.clone(),
        canvas_rgba: rgba,
        machine: ScrollStepMachine {
            auto_scroll: false,
            reached_end: false,
            consecutive_stalls: 0,
            frames_count: 1,
        },
        auto_started_at: None,
        auto_ticks: 0,
        message: "自动监听滚屏中：直接在框内滚动即可自动拼接，或点「自动滚」".to_owned(),
    }));

    let stop_flag = Arc::new(AtomicBool::new(false));
    let w_data = Arc::clone(&data);
    let w_stop = Arc::clone(&stop_flag);

    let worker = thread::spawn(move || {
        while !w_stop.load(Ordering::Relaxed) {
            let (ox, oy, vw, vh, dir, is_auto, check_mouse_interrupt, auto_ticks) = {
                let Ok(d) = w_data.lock() else {
                    break;
                };
                let past_grace = d
                    .auto_started_at
                    .is_some_and(|t0| t0.elapsed() >= Duration::from_millis(380));
                (
                    d.origin_x,
                    d.origin_y,
                    d.view_w,
                    d.view_h,
                    d.direction,
                    d.machine.auto_scroll,
                    past_grace,
                    d.auto_ticks,
                )
            };

            if is_auto {
                let cx = ox + (vw as i32) / 2;
                let cy = oy + (vh as i32) / 2;

                // Triple safety stop: ESC key, mouse click (after 380ms click-release grace), or mouse moved away
                let moved_away = if auto_ticks > 0 {
                    let (mx, my) = crate::win32::get_cursor_screen_pos();
                    (mx - cx).abs() > 140 || (my - cy).abs() > 140
                } else {
                    false
                };
                if is_user_interrupt_key_down(check_mouse_interrupt) || moved_away {
                    if let Ok(mut d) = w_data.lock() {
                        d.machine.auto_scroll = false;
                        d.message = "已中断自动滚屏，可继续手动滚动或点完成".to_owned();
                    }
                    continue;
                }

                dispatch_scroll_wheel(cx, cy, dir);
                if let Ok(mut d) = w_data.lock() {
                    d.auto_ticks += 1;
                }
                if sleep_interruptible(260, &w_stop, true) {
                    if !w_stop.load(Ordering::Relaxed)
                        && let Ok(mut d) = w_data.lock()
                    {
                        d.machine.auto_scroll = false;
                        d.message = "已按 ESC 停止自动滚屏".to_owned();
                    }
                    continue;
                }
                if let Ok((_x, _y, nw, nh, next_bgra)) =
                    crate::win32::capture_rect_bgra(ox, oy, vw as i32, vh as i32)
                    && nw as u32 == vw
                    && nh as u32 == vh
                {
                    let next_rgba = bgra_bottom_up_to_rgba_top_down(vw, vh, &next_bgra);
                    if let Ok(mut d) = w_data.lock() {
                        if d.machine.auto_scroll {
                            process_captured_frame(&mut d, next_rgba, true);
                        }
                    }
                }
            } else {
                // Live manual-scroll auto-watch mode: detect viewport changes automatically
                if sleep_interruptible(150, &w_stop, false) {
                    break;
                }
                if let Ok((_x, _y, nw, nh, probe_bgra)) =
                    crate::win32::capture_rect_bgra(ox, oy, vw as i32, vh as i32)
                    && nw as u32 == vw
                    && nh as u32 == vh
                {
                    let probe_rgba = bgra_bottom_up_to_rgba_top_down(vw, vh, &probe_bgra);
                    let changed = {
                        let Ok(d) = w_data.lock() else {
                            break;
                        };
                        !d.machine.auto_scroll
                            && !frames_interior_nearly_identical(vw, vh, &d.prev_frame_rgba, &probe_rgba)
                    };
                    if changed {
                        // Wait briefly for smooth-scroll animation to settle before stitching
                        if sleep_interruptible(140, &w_stop, false) {
                            break;
                        }
                        if let Ok((_x2, _y2, sw, sh, settled_bgra)) =
                            crate::win32::capture_rect_bgra(ox, oy, vw as i32, vh as i32)
                            && sw as u32 == vw
                            && sh as u32 == vh
                        {
                            let settled_rgba = bgra_bottom_up_to_rgba_top_down(vw, vh, &settled_bgra);
                            if let Ok(mut d) = w_data.lock() {
                                if !d.machine.auto_scroll {
                                    process_captured_frame(&mut d, settled_rgba, false);
                                }
                            }
                        }
                    }
                }
            }
        }
    });

    let initial_status = data
        .lock()
        .map(|d| snapshot_status(&d))
        .unwrap_or(ScrollCaptureStatus {
            ok: true,
            active: true,
            auto_running: false,
            direction: dir.as_str().to_owned(),
            width: cw,
            height: ch,
            frames_count: 1,
            reached_end: false,
            preview_url: String::new(),
            message: "已启动长截图".to_owned(),
        });

    if let Ok(mut guard) = session_lock().lock() {
        *guard = Some(ActiveScrollSession {
            data,
            stop_flag,
            worker: Some(worker),
        });
    }

    initial_status
}

pub fn get_scroll_capture_status() -> ScrollCaptureStatus {
    let Ok(guard) = session_lock().lock() else {
        return ScrollCaptureStatus {
            ok: false,
            active: false,
            auto_running: false,
            direction: "vertical".to_owned(),
            width: 0,
            height: 0,
            frames_count: 0,
            reached_end: false,
            preview_url: String::new(),
            message: "长截图状态锁异常".to_owned(),
        };
    };
    if let Some(ref active) = *guard
        && let Ok(d) = active.data.lock()
    {
        return snapshot_status(&d);
    }
    ScrollCaptureStatus {
        ok: false,
        active: false,
        auto_running: false,
        direction: "vertical".to_owned(),
        width: 0,
        height: 0,
        frames_count: 0,
        reached_end: false,
        preview_url: String::new(),
        message: "当前没有进行中的长截图".to_owned(),
    }
}

pub fn set_scroll_auto_mode(enabled: bool) -> ScrollCaptureStatus {
    let Ok(guard) = session_lock().lock() else {
        return get_scroll_capture_status();
    };
    if let Some(ref active) = *guard
        && let Ok(mut d) = active.data.lock()
    {
        d.machine.auto_scroll = enabled;
        d.machine.consecutive_stalls = 0;
        if enabled {
            d.machine.reached_end = false;
            d.auto_started_at = Some(Instant::now());
            d.auto_ticks = 0;
            d.message = "自动滚屏中（按 ESC / 点击 / 移开鼠标即停）".to_owned();
        } else {
            d.auto_started_at = None;
            d.message = "已暂停自动滚，可直接在框内手动滚动".to_owned();
        }
        return snapshot_status(&d);
    }
    get_scroll_capture_status()
}

pub fn set_scroll_direction(direction: &str) -> ScrollCaptureStatus {
    let Ok(guard) = session_lock().lock() else {
        return get_scroll_capture_status();
    };
    if let Some(ref active) = *guard
        && let Ok(mut d) = active.data.lock()
    {
        d.direction = ScrollDirection::parse(direction);
        d.machine.auto_scroll = false;
        d.machine.consecutive_stalls = 0;
        d.message = if d.direction == ScrollDirection::Vertical {
            "已切换为纵向长截图".to_owned()
        } else {
            "已切换为横向长截图".to_owned()
        };
        return snapshot_status(&d);
    }
    get_scroll_capture_status()
}

pub fn step_scroll_capture(auto_wheel: bool, direction_override: &str) -> ScrollCaptureStatus {
    if !direction_override.trim().is_empty() {
        let _ = set_scroll_direction(direction_override);
    }
    if auto_wheel {
        return set_scroll_auto_mode(true);
    }
    let Ok(guard) = session_lock().lock() else {
        return get_scroll_capture_status();
    };
    if let Some(ref active) = *guard
        && let Ok(mut d) = active.data.lock()
        && let Ok((_x, _y, nw, nh, bgra)) =
            crate::win32::capture_rect_bgra(d.origin_x, d.origin_y, d.view_w as i32, d.view_h as i32)
        && nw as u32 == d.view_w
        && nh as u32 == d.view_h
    {
        let next_rgba = bgra_bottom_up_to_rgba_top_down(d.view_w, d.view_h, &bgra);
        process_captured_frame(&mut d, next_rgba, false);
        return snapshot_status(&d);
    }
    get_scroll_capture_status()
}

pub fn finish_scroll_capture() -> ScrollCaptureStatus {
    let Some(active) = stop_and_take_session() else {
        return ScrollCaptureStatus {
            ok: false,
            active: false,
            auto_running: false,
            direction: "vertical".to_owned(),
            width: 0,
            height: 0,
            frames_count: 0,
            reached_end: false,
            preview_url: String::new(),
            message: "没有可完成的长截图".to_owned(),
        };
    };

    let Ok(d) = active.data.lock() else {
        return ScrollCaptureStatus {
            ok: false,
            active: false,
            auto_running: false,
            direction: "vertical".to_owned(),
            width: 0,
            height: 0,
            frames_count: 0,
            reached_end: false,
            preview_url: String::new(),
            message: "读取长截图数据失败".to_owned(),
        };
    };

    let bgra = rgba_top_down_to_bgra_bottom_up(d.canvas_w, d.canvas_h, &d.canvas_rgba);
    let preview_url = crate::commit_external_capture_bgra(d.canvas_w as i32, d.canvas_h as i32, bgra);

    ScrollCaptureStatus {
        ok: !preview_url.is_empty(),
        active: false,
        auto_running: false,
        direction: d.direction.as_str().to_owned(),
        width: d.canvas_w as i32,
        height: d.canvas_h as i32,
        frames_count: d.machine.frames_count,
        reached_end: true,
        preview_url,
        message: format!("长截图完成：{}×{}（{}帧）", d.canvas_w, d.canvas_h, d.machine.frames_count),
    }
}

pub fn cancel_scroll_capture() {
    let _ = stop_and_take_session();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_textured_rgba(w: u32, h: u32) -> Vec<u8> {
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) as usize) * 4;
                buf[idx] = ((x * 7 + y * 13) % 251) as u8;
                buf[idx + 1] = ((x * 3 + y * 19) % 241) as u8;
                buf[idx + 2] = ((x * 11 + y * 5) % 233) as u8;
                buf[idx + 3] = 255;
            }
        }
        buf
    }

    #[test]
    fn test_scroll_state_machine_stops_on_consecutive_stalls_and_failures() {
        // 1. Consecutive unchanged frames stop auto-scroll deterministically
        let mut m = ScrollStepMachine {
            auto_scroll: true,
            reached_end: false,
            consecutive_stalls: 0,
            frames_count: 1,
        };
        let _ = apply_scroll_step_state(&mut m, true, true, true, 0, false);
        assert!(m.auto_scroll);
        assert_eq!(m.consecutive_stalls, 1);
        let _ = apply_scroll_step_state(&mut m, true, true, true, 0, false);
        assert!(!m.auto_scroll, "auto-scroll must stop after 2 consecutive unchanged frames");
        assert!(m.reached_end);

        // 2. Consecutive match failures stop auto-scroll deterministically (no infinite loop)
        let mut m2 = ScrollStepMachine {
            auto_scroll: true,
            reached_end: false,
            consecutive_stalls: 0,
            frames_count: 2,
        };
        let _ = apply_scroll_step_state(&mut m2, true, false, false, 0, false);
        assert!(m2.auto_scroll);
        let _ = apply_scroll_step_state(&mut m2, true, false, false, 0, false);
        assert!(!m2.auto_scroll, "auto-scroll must stop after 2 consecutive match failures");

        // 3. Successful manual stitch increments frames and clears stall counter
        m2.consecutive_stalls = 1;
        let _ = apply_scroll_step_state(&mut m2, false, false, true, 120, false);
        assert_eq!(m2.frames_count, 3);
        assert_eq!(m2.consecutive_stalls, 0);
    }

    #[test]
    fn test_vertical_stitch_overlap_and_end_detection() {
        let full = make_textured_rgba(120, 260);
        let row_bytes = 120 * 4;
        let frame1 = &full[0..140 * row_bytes];
        let frame2 = &full[40 * row_bytes..180 * row_bytes];

        let res1 = stitch_vertical_rgba(120, 140, frame1, 120, 140, frame2);
        assert!(res1.matched);
        assert!(!res1.reached_end);
        assert_eq!(res1.width, 120);
        assert_eq!(res1.height, 180);
        assert_eq!(res1.delta, 40);
        assert_eq!(res1.rgba.as_slice(), &full[0..180 * row_bytes]);

        let res_end = stitch_vertical_rgba(120, res1.height, &res1.rgba, 120, 140, frame2);
        assert!(res_end.matched);
        assert!(res_end.reached_end);
        assert_eq!(res_end.delta, 0);
        assert_eq!(res_end.height, 180);
    }

    #[test]
    fn test_vertical_stitch_realistic_white_doc_with_floating_button_and_large_step() {
        let w = 860u32;
        let doc_h = 1320u32;
        let view_h = 480u32;
        let mut bgra = vec![255u8; (w * doc_h * 4) as usize];
        for line_idx in 0..24i32 {
            let y = 28 + line_idx * 52;
            let text = format!(
                "{:02}. PixWit 长截图拼接验收行 — Section {} [offset={}px]",
                line_idx + 1,
                (b'A' + (line_idx as u8 % 26)) as char,
                y
            );
            let color = if line_idx % 4 == 0 {
                [180, 60, 20, 255]
            } else {
                [35, 35, 40, 255]
            };
            let _ = crate::win32::draw_text_on_bgra(
                &mut bgra,
                w as i32,
                doc_h as i32,
                40 + (line_idx % 3) * 28,
                y,
                &text,
                color,
                22,
            );
        }
        let doc_rgba = bgra_bottom_up_to_rgba_top_down(w, doc_h, &bgra);
        let row_bytes = (w as usize) * 4;

        let capture_viewport = |scroll_y: usize| -> Vec<u8> {
            let mut f = doc_rgba[scroll_y * row_bytes..(scroll_y + view_h as usize) * row_bytes].to_vec();
            for y in 4..32usize {
                for x in (w as usize / 2 - 14)..(w as usize / 2 + 14) {
                    let i = y * row_bytes + x * 4;
                    f[i..i + 4].copy_from_slice(&[235, 235, 240, 255]);
                }
            }
            for y in (view_h as usize - 28)..(view_h as usize) {
                for x in 0..(w as usize) {
                    let i = y * row_bytes + x * 4;
                    f[i..i + 4].copy_from_slice(&[250, 250, 252, 255]);
                }
            }
            f
        };

        let f0 = capture_viewport(0);
        let f1 = capture_viewport(160);
        let f2 = capture_viewport(460);
        let f3 = capture_viewport(740);

        let r1 = stitch_vertical_rgba(w, view_h, &f0, w, view_h, &f1);
        assert!(r1.matched && r1.delta == 160, "step 1 failed: delta={}", r1.delta);

        let r2 = stitch_vertical_rgba(w, r1.height, &r1.rgba, w, view_h, &f2);
        assert!(r2.matched && r2.delta == 300, "step 2 large jump failed: delta={}", r2.delta);

        let r3 = stitch_vertical_rgba(w, r2.height, &r2.rgba, w, view_h, &f3);
        assert!(r3.matched && r3.delta == 280, "step 3 failed: delta={}", r3.delta);
        assert_eq!(r3.height, 1220);

        if let Ok(out_dir) = std::env::var("PIXWIT_SCROLL_VERIFY_DIR") {
            let out_bgra = rgba_top_down_to_bgra_bottom_up(w, r3.height, &r3.rgba);
            if let Ok(png) = crate::encode_bgra_bottom_up_to_png(w, r3.height, &out_bgra) {
                let _ = std::fs::create_dir_all(&out_dir);
                let _ = std::fs::write(std::path::Path::new(&out_dir).join("scroll_verify_output.png"), png);
            }
        }
    }

    #[test]
    fn test_horizontal_stitch_overlap() {
        let full = make_textured_rgba(240, 100);
        let crop_cols = |x0: usize, w: usize| -> Vec<u8> {
            let mut out = Vec::with_capacity(w * 100 * 4);
            for y in 0..100 {
                let s = (y * 240 + x0) * 4;
                out.extend_from_slice(&full[s..s + w * 4]);
            }
            out
        };

        let frame1 = crop_cols(0, 140);
        let frame2 = crop_cols(35, 140);
        let res = stitch_horizontal_rgba(140, 100, &frame1, 140, 100, &frame2);
        assert!(res.matched);
        assert!(!res.reached_end);
        assert_eq!(res.width, 175);
        assert_eq!(res.height, 100);
        assert_eq!(res.delta, 35);
        assert_eq!(res.rgba, crop_cols(0, 175));
    }
}
