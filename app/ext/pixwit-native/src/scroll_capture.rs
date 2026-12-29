//! Rolling / panoramic screenshot capture (vertical & horizontal) with:
//! - Dedicated background worker thread (never blocks QuickJS UI thread)
//! - Automatic live manual-scroll watching (scroll naturally inside the frame -> auto-stitches)
//! - Triple-safety auto-scroll (stops immediately on ESC, mouse click, mouse move-away,
//!   reaching page end, or 2 consecutive unmatched/stalled frames)
//! - Two-stage texture-weighted signature + 2D pixel-exact overlap stitching

use crc32fast::Hasher as Crc32;
use flate2::{Compression, write::ZlibEncoder};
use serde::Serialize;
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const MAX_STITCH_DIM: u32 = 16_000;
const MATCH_DIFF_THRESHOLD: f64 = 10.0;
const SMALL_OVERLAP_DIFF_THRESHOLD: f64 = 6.5;
const MIN_PIXEL_MATCH_RATIO: f64 = 0.80;
const PIXEL_CLOSE_CHANNEL_DIFF: u8 = 20;
const ZERO_SHIFT_IMPROVEMENT_RATIO: f64 = 0.72;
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
    pub reversed: bool,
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

/// Incremental zlib compressor for vertical long screenshots: as each new frame
/// stitches onto the bottom, all finalized top rows above the overlap window are
/// compressed immediately in the background worker so finish only encodes the last frame.
struct StreamingPngState {
    width: u32,
    encoded_rows: u32,
    encoder: ZlibEncoder<Vec<u8>>,
    row_scratch: Vec<u8>,
}

impl StreamingPngState {
    fn new(width: u32) -> Self {
        let stride = (width as usize) * 4;
        Self {
            width,
            encoded_rows: 0,
            encoder: ZlibEncoder::new(Vec::new(), Compression::fast()),
            row_scratch: Vec::with_capacity(stride + 1),
        }
    }

    fn feed_rows(&mut self, canvas_w: u32, rgba: &[u8], start_row: u32, end_row: u32) -> Result<(), String> {
        if canvas_w != self.width || end_row <= start_row {
            return Ok(());
        }
        let stride = (canvas_w as usize) * 4;
        for y in start_row..end_row {
            let row_start = (y as usize) * stride;
            let row_end = row_start + stride;
            if row_end > rgba.len() {
                return Err("Streaming PNG buffer too small".to_owned());
            }
            self.row_scratch.clear();
            self.row_scratch.push(0); // PNG filter type 0 (None)
            for px in rgba[row_start..row_end].chunks_exact(4) {
                self.row_scratch.push(px[0]);
                self.row_scratch.push(px[1]);
                self.row_scratch.push(px[2]);
                self.row_scratch.push(255);
            }
            self.encoder
                .write_all(&self.row_scratch)
                .map_err(|e| format!("streaming zlib write failed: {e}"))?;
        }
        self.encoded_rows = end_row;
        Ok(())
    }

    fn finish_with_tail(mut self, total_h: u32, tail_rgba: &[u8]) -> Result<Vec<u8>, String> {
        let remaining_rows = total_h.saturating_sub(self.encoded_rows);
        let stride = (self.width as usize) * 4;
        if remaining_rows > 0 {
            let expected = (remaining_rows as usize) * stride;
            if tail_rgba.len() < expected {
                return Err("Streaming PNG tail buffer too small".to_owned());
            }
            for y in 0..remaining_rows {
                let row_start = (y as usize) * stride;
                let row_end = row_start + stride;
                self.row_scratch.clear();
                self.row_scratch.push(0);
                for px in tail_rgba[row_start..row_end].chunks_exact(4) {
                    self.row_scratch.push(px[0]);
                    self.row_scratch.push(px[1]);
                    self.row_scratch.push(px[2]);
                    self.row_scratch.push(255);
                }
                self.encoder
                    .write_all(&self.row_scratch)
                    .map_err(|e| format!("streaming zlib tail write failed: {e}"))?;
            }
        }
        let idat = self
            .encoder
            .finish()
            .map_err(|e| format!("streaming zlib finish failed: {e}"))?;
        Ok(wrap_png_idat(self.width, total_h, &idat))
    }
}

fn write_png_chunk_local(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut crc = Crc32::new();
    crc.update(chunk_type);
    crc.update(data);
    out.extend_from_slice(&crc.finalize().to_be_bytes());
}

fn wrap_png_idat(width: u32, height: u32, idat: &[u8]) -> Vec<u8> {
    let mut png = Vec::with_capacity(idat.len() + 64);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(6); // RGBA
    ihdr.push(0); // compression
    ihdr.push(0); // filter
    ihdr.push(0); // interlace
    write_png_chunk_local(&mut png, b"IHDR", &ihdr);
    write_png_chunk_local(&mut png, b"IDAT", idat);
    write_png_chunk_local(&mut png, b"IEND", &[]);
    png
}

fn encode_rgba_top_down_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let mut sp = StreamingPngState::new(width);
    sp.feed_rows(width, rgba, 0, height)?;
    sp.finish_with_tail(height, &[])
}

fn flush_streaming_png_rows(d: &mut ScrollSessionData) {
    if d.direction != ScrollDirection::Vertical {
        d.streaming_png = None;
        return;
    }
    let safe_rows = d.canvas_h.saturating_sub(d.view_h);
    if safe_rows == 0 {
        return;
    }
    let sp = d
        .streaming_png
        .get_or_insert_with(|| StreamingPngState::new(d.canvas_w));
    if sp.width != d.canvas_w {
        d.streaming_png = None;
        return;
    }
    if safe_rows > sp.encoded_rows {
        let start = sp.encoded_rows;
        if sp.feed_rows(d.canvas_w, &d.canvas_rgba, start, safe_rows).is_err() {
            d.streaming_png = None;
        }
    }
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
    streaming_png: Option<StreamingPngState>,
    machine: ScrollStepMachine,
    auto_started_at: Option<Instant>,
    auto_ticks: usize,
    use_shift_wheel: bool,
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

fn eval_vertical_2d_rgb(
    prev_slice: &[u8],
    next: &[u8],
    prev_w: &[u32],
    next_w: &[u32],
    row_bytes: usize,
    x0: usize,
    x1: usize,
    x_step: usize,
    py_base: usize,
    ny_base: usize,
    ov: usize,
) -> Option<(f64, f64)> {
    let margin = if ov > 96 { (ov / 10).min(40) } else { 0 };
    let r_start = margin;
    let r_end = ov.saturating_sub(margin);
    if r_end <= r_start {
        return None;
    }
    let r_step = if r_end - r_start > 140 { 2 } else { 1 };

    let mut sad = 0u64;
    let mut cnt = 0u64;
    let mut close_pixels = 0u64;
    let mut total_pixels = 0u64;
    let mut r = r_start;
    while r < r_end {
        let py = py_base + r;
        let ny = ny_base + r;
        if prev_w[py].max(next_w[ny]) > 0 {
            let p_off = py * row_bytes;
            let n_off = ny * row_bytes;
            let mut x = x0;
            while x < x1 {
                let pi = p_off + x * 4;
                let ni = n_off + x * 4;
                let dr = prev_slice[pi].abs_diff(next[ni]);
                let dg = prev_slice[pi + 1].abs_diff(next[ni + 1]);
                let db = prev_slice[pi + 2].abs_diff(next[ni + 2]);
                sad += dr as u64 + dg as u64 + db as u64;
                cnt += 3;
                if dr <= PIXEL_CLOSE_CHANNEL_DIFF
                    && dg <= PIXEL_CLOSE_CHANNEL_DIFF
                    && db <= PIXEL_CLOSE_CHANNEL_DIFF
                {
                    close_pixels += 1;
                }
                total_pixels += 1;
                x += x_step;
            }
        }
        r += r_step;
    }
    if cnt == 0 || total_pixels == 0 {
        return None;
    }
    Some((sad as f64 / cnt as f64, close_pixels as f64 / total_pixels as f64))
}

fn eval_horizontal_2d_rgb(
    prev_slice: &[u8],
    prev_w_cols: usize,
    next: &[u8],
    next_w_cols: usize,
    prev_wt: &[u32],
    next_wt: &[u32],
    y0: usize,
    y1: usize,
    y_step: usize,
    px_base: usize,
    nx_base: usize,
    ov: usize,
) -> Option<(f64, f64)> {
    let margin = if ov > 96 { (ov / 10).min(40) } else { 0 };
    let c_start = margin;
    let c_end = ov.saturating_sub(margin);
    if c_end <= c_start {
        return None;
    }
    let c_step = if c_end - c_start > 140 { 2 } else { 1 };

    let mut sad = 0u64;
    let mut cnt = 0u64;
    let mut close_pixels = 0u64;
    let mut total_pixels = 0u64;
    let mut c = c_start;
    while c < c_end {
        let px = px_base + c;
        let nx = nx_base + c;
        if prev_wt[px].max(next_wt[nx]) > 0 {
            let mut y = y0;
            while y < y1 {
                let pi = (y * prev_w_cols + px) * 4;
                let ni = (y * next_w_cols + nx) * 4;
                let dr = prev_slice[pi].abs_diff(next[ni]);
                let dg = prev_slice[pi + 1].abs_diff(next[ni + 1]);
                let db = prev_slice[pi + 2].abs_diff(next[ni + 2]);
                sad += dr as u64 + dg as u64 + db as u64;
                cnt += 3;
                if dr <= PIXEL_CLOSE_CHANNEL_DIFF
                    && dg <= PIXEL_CLOSE_CHANNEL_DIFF
                    && db <= PIXEL_CLOSE_CHANNEL_DIFF
                {
                    close_pixels += 1;
                }
                total_pixels += 1;
                y += y_step;
            }
        }
        c += c_step;
    }
    if cnt == 0 || total_pixels == 0 {
        return None;
    }
    Some((sad as f64 / cnt as f64, close_pixels as f64 / total_pixels as f64))
}

fn effective_diff_threshold(ov: usize, frame_dim: usize) -> f64 {
    if ov * 100 < frame_dim * 18 {
        SMALL_OVERLAP_DIFF_THRESHOLD
    } else {
        MATCH_DIFF_THRESHOLD
    }
}

pub fn stitch_vertical_rgba(
    base_w: u32,
    base_h: u32,
    base: &[u8],
    next_w: u32,
    next_h: u32,
    next: &[u8],
) -> StitchOutcome {
    let unchanged = |reached_end: bool, matched: bool, reversed: bool| StitchOutcome {
        width: base_w,
        height: base_h,
        rgba: base.to_vec(),
        delta: 0,
        reached_end,
        matched,
        reversed,
    };

    if base_w != next_w || base_w < 8 || base_h < 8 || next_h < 8 {
        return unchanged(false, false, false);
    }

    let wu = base_w as usize;
    let bhu = base_h as usize;
    let nhu = next_h as usize;
    let row_bytes = wu * 4;

    let prev_start_row = bhu.saturating_sub(nhu);
    let prev_h = bhu - prev_start_row;
    let prev_slice = &base[prev_start_row * row_bytes..bhu * row_bytes];

    if prev_h == nhu && frames_interior_nearly_identical(base_w, next_h, prev_slice, next) {
        return unchanged(true, true, false);
    }

    let (prev_sigs, prev_w) = build_row_signatures(wu, prev_h, prev_slice);
    let (next_sigs, next_w_arr) = build_row_signatures(wu, nhu, next);

    let frame_dim = prev_h.min(nhu);
    let min_ov = (frame_dim / 8).clamp(16, 48);
    let max_delta = frame_dim.saturating_sub(min_ov);
    if max_delta < 4 {
        return unchanged(false, false, false);
    }

    let mut fwd_candidates: Vec<(usize, f64)> = Vec::with_capacity(max_delta);
    let mut rev_candidates: Vec<(usize, f64)> = Vec::with_capacity(max_delta);

    for delta in 4..=max_delta {
        let ov = frame_dim.saturating_sub(delta);
        if ov < min_ov {
            break;
        }
        let margin = if ov > 96 { (ov / 10).min(40) } else { 0 };
        let r_start = margin;
        let r_end = ov.saturating_sub(margin);
        let r_step = if r_end - r_start > 160 { 2 } else { 1 };

        let mut fwd_err = 0.0f64;
        let mut fwd_weight = 0.0f64;
        let mut fwd_tex = 0usize;

        let mut rev_err = 0.0f64;
        let mut rev_weight = 0.0f64;
        let mut rev_tex = 0usize;

        let mut r = r_start;
        while r < r_end {
            let py_f = delta + r;
            let ny_f = r;
            let rw_f = prev_w[py_f].max(next_w_arr[ny_f]);
            if rw_f > 0 {
                let d = sig_l1_diff(&prev_sigs[py_f], &next_sigs[ny_f]);
                fwd_err += d * (rw_f as f64);
                fwd_weight += rw_f as f64;
                fwd_tex += 1;
            }

            let py_r = r;
            let ny_r = delta + r;
            let rw_r = prev_w[py_r].max(next_w_arr[ny_r]);
            if rw_r > 0 {
                let d = sig_l1_diff(&prev_sigs[py_r], &next_sigs[ny_r]);
                rev_err += d * (rw_r as f64);
                rev_weight += rw_r as f64;
                rev_tex += 1;
            }
            r += r_step;
        }

        if fwd_tex >= 4 && fwd_weight > 0.0 {
            fwd_candidates.push((delta, fwd_err / fwd_weight));
        }
        if rev_tex >= 4 && rev_weight > 0.0 {
            rev_candidates.push((delta, rev_err / rev_weight));
        }
    }

    fwd_candidates.sort_by(|a, b| a.1.total_cmp(&b.1));
    fwd_candidates.truncate(12);
    rev_candidates.sort_by(|a, b| a.1.total_cmp(&b.1));
    rev_candidates.truncate(4);

    let x0 = (wu * 8 / 100).min(wu.saturating_sub(2));
    let x1 = (wu * 92 / 100).max(x0 + 1).min(wu);
    let x_step = if x1 - x0 > 400 { 2 } else { 1 };

    let zero_score = eval_vertical_2d_rgb(
        prev_slice,
        next,
        &prev_w,
        &next_w_arr,
        row_bytes,
        x0,
        x1,
        x_step,
        0,
        0,
        frame_dim,
    )
    .map(|(s, _)| s)
    .unwrap_or(f64::MAX);

    let mut best_delta = 0usize;
    let mut best_score = f64::MAX;
    let mut best_ratio = 0.0f64;

    for (delta, _coarse) in fwd_candidates {
        let ov = frame_dim.saturating_sub(delta);
        if let Some((fine, ratio)) = eval_vertical_2d_rgb(
            prev_slice,
            next,
            &prev_w,
            &next_w_arr,
            row_bytes,
            x0,
            x1,
            x_step,
            delta,
            0,
            ov,
        ) && fine < best_score
        {
            best_score = fine;
            best_ratio = ratio;
            best_delta = delta;
        }
    }

    let mut best_rev_score = f64::MAX;
    let mut best_rev_ratio = 0.0f64;
    for (rev_delta, _coarse) in rev_candidates {
        let ov = frame_dim.saturating_sub(rev_delta);
        if let Some((fine, ratio)) = eval_vertical_2d_rgb(
            prev_slice,
            next,
            &prev_w,
            &next_w_arr,
            row_bytes,
            x0,
            x1,
            x_step,
            0,
            rev_delta,
            ov,
        ) && fine < best_rev_score
        {
            best_rev_score = fine;
            best_rev_ratio = ratio;
        }
    }

    // Reject reverse (upward) scroll before accepting any forward candidate
    if best_rev_score <= MATCH_DIFF_THRESHOLD
        && best_rev_ratio >= MIN_PIXEL_MATCH_RATIO
        && best_rev_score <= best_score * 1.15
        && best_rev_score < zero_score * ZERO_SHIFT_IMPROVEMENT_RATIO
    {
        return unchanged(false, false, true);
    }

    if best_delta == 0 {
        return unchanged(false, false, false);
    }

    let ov = frame_dim.saturating_sub(best_delta);
    let threshold = effective_diff_threshold(ov, frame_dim);
    if best_score > threshold || best_ratio < MIN_PIXEL_MATCH_RATIO {
        return unchanged(false, false, false);
    }
    // Reject phantom shift when frame actually stayed in place (e.g., cursor/hover/caret change)
    if zero_score <= MATCH_DIFF_THRESHOLD && best_score >= zero_score * ZERO_SHIFT_IMPROVEMENT_RATIO {
        return unchanged(false, false, false);
    }

    let allowed_delta = (best_delta as u32).min(MAX_STITCH_DIM.saturating_sub(base_h));
    if allowed_delta == 0 {
        return unchanged(true, true, false);
    }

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
        reversed: false,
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
    let unchanged = |reached_end: bool, matched: bool, reversed: bool| StitchOutcome {
        width: base_w,
        height: base_h,
        rgba: base.to_vec(),
        delta: 0,
        reached_end,
        matched,
        reversed,
    };

    if base_h != next_h || base_h < 8 || base_w < 8 || next_w < 8 {
        return unchanged(false, false, false);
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
        return unchanged(true, true, false);
    }

    let (prev_sigs, prev_wt) = build_col_signatures(prev_w, hu, &prev_slice);
    let (next_sigs, next_wt) = build_col_signatures(nwu, hu, next);

    let frame_dim = prev_w.min(nwu);
    let min_ov = (frame_dim / 8).clamp(16, 48);
    let max_delta = frame_dim.saturating_sub(min_ov);
    if max_delta < 4 {
        return unchanged(false, false, false);
    }

    let mut fwd_candidates: Vec<(usize, f64)> = Vec::with_capacity(max_delta);
    let mut rev_candidates: Vec<(usize, f64)> = Vec::with_capacity(max_delta);

    for delta in 4..=max_delta {
        let ov = frame_dim.saturating_sub(delta);
        if ov < min_ov {
            break;
        }
        let margin = if ov > 96 { (ov / 10).min(40) } else { 0 };
        let c_start = margin;
        let c_end = ov.saturating_sub(margin);
        let c_step = if c_end - c_start > 160 { 2 } else { 1 };

        let mut fwd_err = 0.0f64;
        let mut fwd_weight = 0.0f64;
        let mut fwd_tex = 0usize;

        let mut rev_err = 0.0f64;
        let mut rev_weight = 0.0f64;
        let mut rev_tex = 0usize;

        let mut c = c_start;
        while c < c_end {
            let px_f = delta + c;
            let nx_f = c;
            let cw_f = prev_wt[px_f].max(next_wt[nx_f]);
            if cw_f > 0 {
                let d = sig_l1_diff(&prev_sigs[px_f], &next_sigs[nx_f]);
                fwd_err += d * (cw_f as f64);
                fwd_weight += cw_f as f64;
                fwd_tex += 1;
            }

            let px_r = c;
            let nx_r = delta + c;
            let cw_r = prev_wt[px_r].max(next_wt[nx_r]);
            if cw_r > 0 {
                let d = sig_l1_diff(&prev_sigs[px_r], &next_sigs[nx_r]);
                rev_err += d * (cw_r as f64);
                rev_weight += cw_r as f64;
                rev_tex += 1;
            }
            c += c_step;
        }

        if fwd_tex >= 4 && fwd_weight > 0.0 {
            fwd_candidates.push((delta, fwd_err / fwd_weight));
        }
        if rev_tex >= 4 && rev_weight > 0.0 {
            rev_candidates.push((delta, rev_err / rev_weight));
        }
    }

    fwd_candidates.sort_by(|a, b| a.1.total_cmp(&b.1));
    fwd_candidates.truncate(12);
    rev_candidates.sort_by(|a, b| a.1.total_cmp(&b.1));
    rev_candidates.truncate(4);

    let y0 = (hu * 8 / 100).min(hu.saturating_sub(2));
    let y1 = (hu * 92 / 100).max(y0 + 1).min(hu);
    let y_step = if y1 - y0 > 400 { 2 } else { 1 };

    let zero_score = eval_horizontal_2d_rgb(
        &prev_slice,
        prev_w,
        next,
        nwu,
        &prev_wt,
        &next_wt,
        y0,
        y1,
        y_step,
        0,
        0,
        frame_dim,
    )
    .map(|(s, _)| s)
    .unwrap_or(f64::MAX);

    let mut best_delta = 0usize;
    let mut best_score = f64::MAX;
    let mut best_ratio = 0.0f64;

    for (delta, _coarse) in fwd_candidates {
        let ov = frame_dim.saturating_sub(delta);
        if let Some((fine, ratio)) = eval_horizontal_2d_rgb(
            &prev_slice,
            prev_w,
            next,
            nwu,
            &prev_wt,
            &next_wt,
            y0,
            y1,
            y_step,
            delta,
            0,
            ov,
        ) && fine < best_score
        {
            best_score = fine;
            best_ratio = ratio;
            best_delta = delta;
        }
    }

    let mut best_rev_score = f64::MAX;
    let mut best_rev_ratio = 0.0f64;
    for (rev_delta, _coarse) in rev_candidates {
        let ov = frame_dim.saturating_sub(rev_delta);
        if let Some((fine, ratio)) = eval_horizontal_2d_rgb(
            &prev_slice,
            prev_w,
            next,
            nwu,
            &prev_wt,
            &next_wt,
            y0,
            y1,
            y_step,
            0,
            rev_delta,
            ov,
        ) && fine < best_rev_score
        {
            best_rev_score = fine;
            best_rev_ratio = ratio;
        }
    }

    // Reject reverse (leftward) scroll before accepting any forward candidate
    if best_rev_score <= MATCH_DIFF_THRESHOLD
        && best_rev_ratio >= MIN_PIXEL_MATCH_RATIO
        && best_rev_score <= best_score * 1.15
        && best_rev_score < zero_score * ZERO_SHIFT_IMPROVEMENT_RATIO
    {
        return unchanged(false, false, true);
    }

    if best_delta == 0 {
        return unchanged(false, false, false);
    }

    let ov = frame_dim.saturating_sub(best_delta);
    let threshold = effective_diff_threshold(ov, frame_dim);
    if best_score > threshold || best_ratio < MIN_PIXEL_MATCH_RATIO {
        return unchanged(false, false, false);
    }
    if zero_score <= MATCH_DIFF_THRESHOLD && best_score >= zero_score * ZERO_SHIFT_IMPROVEMENT_RATIO {
        return unchanged(false, false, false);
    }

    let allowed_delta = (best_delta as u32).min(MAX_STITCH_DIM.saturating_sub(base_w));
    if allowed_delta == 0 {
        return unchanged(true, true, false);
    }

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
        reversed: false,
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
fn dispatch_scroll_wheel(cx: i32, cy: i32, dir: ScrollDirection, use_shift_wheel: bool) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
        MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput, VK_SHIFT,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos;

    unsafe {
        let _ = SetCursorPos(cx, cy);
        if dir == ScrollDirection::Horizontal && use_shift_wheel {
            // Fallback for Chrome/Edge/VS Code/Electron horizontal containers that ignore WM_MOUSEHWHEEL.
            let inputs = [
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VK_SHIFT,
                            wScan: 0,
                            dwFlags: 0,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: 0,
                            dy: 0,
                            mouseData: (-120i32) as u32,
                            dwFlags: MOUSEEVENTF_WHEEL,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
                INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VK_SHIFT,
                            wScan: 0,
                            dwFlags: KEYEVENTF_KEYUP,
                            time: 0,
                            dwExtraInfo: 0,
                        },
                    },
                },
            ];
            let _ = SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            );
            return;
        }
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
fn dispatch_scroll_wheel(_cx: i32, _cy: i32, _dir: ScrollDirection, _use_shift_wheel: bool) {}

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

fn process_captured_frame(d: &mut ScrollSessionData, next_rgba: Vec<u8>, is_auto_step: bool) -> bool {
    let same = frames_interior_nearly_identical(d.view_w, d.view_h, &d.prev_frame_rgba, &next_rgba);
    if same {
        if is_auto_step && d.direction == ScrollDirection::Horizontal && !d.use_shift_wheel {
            // Native WM_MOUSEHWHEEL did not scroll the target; retry with Shift+Wheel before counting a stall.
            d.use_shift_wheel = true;
            d.machine.consecutive_stalls = 0;
            d.message = "切换 Shift+滚轮 继续横向自动滚屏...".to_owned();
            return false;
        }
        let msg = apply_scroll_step_state(&mut d.machine, is_auto_step, true, true, 0, false);
        if !msg.is_empty() {
            d.message = msg;
        }
        return false;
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

    if outcome.reversed {
        if !is_auto_step {
            d.message = if d.direction == ScrollDirection::Vertical {
                "检测到向上回滚，已忽略（请继续向下滚动）".to_owned()
            } else {
                "检测到向左回滚，已忽略（请继续向右滚动）".to_owned()
            };
        }
        return false;
    }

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
        flush_streaming_png_rows(d);
        d.message = format!("{}（{}×{}）", msg, d.canvas_w, d.canvas_h);
        return true;
    } else if !msg.is_empty() {
        d.message = msg;
    }
    false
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
    let streaming_png = if dir == ScrollDirection::Vertical {
        Some(StreamingPngState::new(cw as u32))
    } else {
        None
    };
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
        streaming_png,
        machine: ScrollStepMachine {
            auto_scroll: false,
            reached_end: false,
            consecutive_stalls: 0,
            frames_count: 1,
        },
        auto_started_at: None,
        auto_ticks: 0,
        use_shift_wheel: false,
        message: "自动监听滚屏中：直接在框内滚动即可自动拼接，或点「自动滚」".to_owned(),
    }));

    let stop_flag = Arc::new(AtomicBool::new(false));
    let w_data = Arc::clone(&data);
    let w_stop = Arc::clone(&stop_flag);

    let worker = thread::spawn(move || {
        while !w_stop.load(Ordering::Relaxed) {
            let (ox, oy, vw, vh, dir, is_auto, check_mouse_interrupt, auto_ticks, use_shift_wheel) = {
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
                    d.use_shift_wheel,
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

                dispatch_scroll_wheel(cx, cy, dir, use_shift_wheel);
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
                            let _ = process_captured_frame(&mut d, next_rgba, true);
                        }
                    }
                }
            } else {
                // Live manual-scroll auto-watch mode: wait for scroll motion to settle,
                // while preserving an intermediate bridge frame during continuous scrolling.
                if sleep_interruptible(100, &w_stop, false) {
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
                        let first_moved = probe_rgba;
                        let mut last_frame = first_moved.clone();
                        let mut settled = false;
                        for _ in 0..2 {
                            if sleep_interruptible(90, &w_stop, false) {
                                break;
                            }
                            if let Ok((_x2, _y2, sw, sh, next_bgra)) =
                                crate::win32::capture_rect_bgra(ox, oy, vw as i32, vh as i32)
                                && sw as u32 == vw
                                && sh as u32 == vh
                            {
                                let cur_rgba = bgra_bottom_up_to_rgba_top_down(vw, vh, &next_bgra);
                                if frames_interior_nearly_identical(vw, vh, &last_frame, &cur_rgba) {
                                    last_frame = cur_rgba;
                                    settled = true;
                                    break;
                                }
                                last_frame = cur_rgba;
                            } else {
                                break;
                            }
                        }
                        if w_stop.load(Ordering::Relaxed) {
                            break;
                        }
                        if let Ok(mut d) = w_data.lock() {
                            if !d.machine.auto_scroll {
                                if settled {
                                    // Try the settled frame directly; if the user scrolled far while settling,
                                    // bridge through first_moved first so we keep continuous overlap.
                                    if !process_captured_frame(&mut d, last_frame.clone(), false)
                                        && !frames_interior_nearly_identical(vw, vh, &first_moved, &last_frame)
                                        && process_captured_frame(&mut d, first_moved, false)
                                    {
                                        let _ = process_captured_frame(&mut d, last_frame, false);
                                    }
                                } else {
                                    // Still scrolling continuously: bridge via first_moved, then latest.
                                    let _ = process_captured_frame(&mut d, first_moved, false);
                                    let _ = process_captured_frame(&mut d, last_frame, false);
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
            d.use_shift_wheel = false;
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
        let next_dir = ScrollDirection::parse(direction);
        if d.direction != next_dir {
            d.direction = next_dir;
            d.streaming_png = if next_dir == ScrollDirection::Vertical && d.canvas_h == d.view_h {
                Some(StreamingPngState::new(d.canvas_w))
            } else {
                None
            };
        }
        d.machine.auto_scroll = false;
        d.machine.consecutive_stalls = 0;
        d.use_shift_wheel = false;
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
    finish_scroll_capture_mode(true)
}

pub fn finish_scroll_capture_mode(as_sticky: bool) -> ScrollCaptureStatus {
    // Signal worker to exit immediately without blocking the UI thread on handle.join().
    let active = match session_lock().lock() {
        Ok(mut g) => g.take(),
        Err(_) => None,
    };
    let Some(mut active) = active else {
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
    active.stop_flag.store(true, Ordering::SeqCst);
    // Detach the worker thread: it checks stop_flag every <=20ms and exits cleanly.
    let _ = active.worker.take();

    let (canvas_w, canvas_h, direction, frames_count, canvas_rgba, streaming_png) = {
        let Ok(mut d) = active.data.lock() else {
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
        d.machine.auto_scroll = false;
        (
            d.canvas_w,
            d.canvas_h,
            d.direction,
            d.machine.frames_count,
            std::mem::take(&mut d.canvas_rgba),
            d.streaming_png.take(),
        )
    };

    if canvas_w == 0 || canvas_h == 0 || canvas_rgba.is_empty() {
        return ScrollCaptureStatus {
            ok: false,
            active: false,
            auto_running: false,
            direction: direction.as_str().to_owned(),
            width: 0,
            height: 0,
            frames_count,
            reached_end: true,
            preview_url: String::new(),
            message: "长截图画布为空".to_owned(),
        };
    }

    // Dispatch PNG disk persistence to a background thread. For vertical captures with
    // incremental compression active, only the unencoded bottom tail (~1 frame) is copied.
    let file_path = crate::next_history_png_path();
    if let Some(sp) = streaming_png.filter(|s| s.width == canvas_w && s.encoded_rows <= canvas_h) {
        let stride = (canvas_w as usize) * 4;
        let tail_start = (sp.encoded_rows as usize) * stride;
        let tail_rgba = if tail_start < canvas_rgba.len() {
            canvas_rgba[tail_start..].to_vec()
        } else {
            Vec::new()
        };
        thread::spawn(move || {
            if let Ok(png_bytes) = sp.finish_with_tail(canvas_h, &tail_rgba) {
                let _ = crate::persist_png_bytes_and_index(
                    canvas_w as i32,
                    canvas_h as i32,
                    png_bytes,
                    file_path,
                );
            }
        });
    } else {
        let rgba_for_disk = canvas_rgba.clone();
        thread::spawn(move || {
            if let Ok(png_bytes) = encode_rgba_top_down_to_png(canvas_w, canvas_h, &rgba_for_disk) {
                let _ = crate::persist_png_bytes_and_index(
                    canvas_w as i32,
                    canvas_h as i32,
                    png_bytes,
                    file_path,
                );
            }
        });
    }

    let bgra = rgba_top_down_to_bgra_bottom_up(canvas_w, canvas_h, &canvas_rgba);
    drop(canvas_rgba);
    let (ok, preview_url) = crate::commit_scroll_capture_state(
        canvas_w as i32,
        canvas_h as i32,
        bgra,
        as_sticky,
    );

    ScrollCaptureStatus {
        ok,
        active: false,
        auto_running: false,
        direction: direction.as_str().to_owned(),
        width: canvas_w as i32,
        height: canvas_h as i32,
        frames_count,
        reached_end: true,
        preview_url,
        message: format!("长截图完成：{}×{}（{}帧）", canvas_w, canvas_h, frames_count),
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
        assert!(!res.reversed);
        assert_eq!(res.width, 175);
        assert_eq!(res.height, 100);
        assert_eq!(res.delta, 35);
        assert_eq!(res.rgba, crop_cols(0, 175));
    }

    #[test]
    fn test_vertical_and_horizontal_reject_reverse_scroll_without_overlap() {
        // Vertical reverse scroll (scrolling back up) must be ignored instead of overlapping
        let full_v = make_textured_rgba(120, 260);
        let row_bytes = 120 * 4;
        let f_down = &full_v[60 * row_bytes..200 * row_bytes];
        let f_back_up = &full_v[20 * row_bytes..160 * row_bytes];
        let rv = stitch_vertical_rgba(120, 140, f_down, 120, 140, f_back_up);
        assert!(!rv.matched, "reverse vertical scroll must not stitch");
        assert!(rv.reversed, "reverse vertical scroll must be flagged as reversed");
        assert_eq!(rv.height, 140);
        assert_eq!(rv.delta, 0);

        // Horizontal reverse scroll (scrolling back left) must be ignored instead of overlapping
        let full_h = make_textured_rgba(260, 100);
        let crop_cols = |x0: usize, w: usize| -> Vec<u8> {
            let mut out = Vec::with_capacity(w * 100 * 4);
            for y in 0..100 {
                let s = (y * 260 + x0) * 4;
                out.extend_from_slice(&full_h[s..s + w * 4]);
            }
            out
        };
        let f_right = crop_cols(60, 140);
        let f_back_left = crop_cols(20, 140);
        let rh = stitch_horizontal_rgba(140, 100, &f_right, 140, 100, &f_back_left);
        assert!(!rh.matched, "reverse horizontal scroll must not stitch");
        assert!(rh.reversed, "reverse horizontal scroll must be flagged as reversed");
        assert_eq!(rh.width, 140);
        assert_eq!(rh.delta, 0);
    }

    #[test]
    fn test_static_frame_with_local_ui_change_does_not_phantom_stitch() {
        // Simulates hovering a button or blinking cursor without scrolling:
        // interior diff exceeds SAME_FRAME_THRESHOLD (1.2), but true scroll delta is 0.
        let mut frame1 = make_textured_rgba(160, 180);
        // Make repeating horizontal bands so a loose matcher would be tempted to shift by a band
        for y in 0..180usize {
            let band = y % 24;
            for x in 0..160usize {
                let idx = (y * 160 + x) * 4;
                if band < 4 {
                    frame1[idx] = 240;
                    frame1[idx + 1] = 240;
                    frame1[idx + 2] = 245;
                }
            }
        }
        let mut frame2 = frame1.clone();
        // Paint a 36x28 hover highlight box inside the frame (zero scroll)
        for y in 70..98usize {
            for x in 50..86usize {
                let idx = (y * 160 + x) * 4;
                frame2[idx] = 40;
                frame2[idx + 1] = 120;
                frame2[idx + 2] = 240;
            }
        }
        let res = stitch_vertical_rgba(160, 180, &frame1, 160, 180, &frame2);
        assert!(
            !res.matched || res.delta == 0,
            "local hover change without scrolling must never stitch a shifted duplicate (delta={})",
            res.delta
        );
        assert_eq!(res.height, 180);
    }

    #[test]
    fn test_horizontal_multi_step_stitch_with_disjoint_rejection() {
        let full = make_textured_rgba(480, 120);
        let crop_cols = |x0: usize, w: usize| -> Vec<u8> {
            let mut out = Vec::with_capacity(w * 120 * 4);
            for y in 0..120 {
                let s = (y * 480 + x0) * 4;
                out.extend_from_slice(&full[s..s + w * 4]);
            }
            out
        };

        let f0 = crop_cols(0, 160);
        let f1 = crop_cols(80, 160);
        let f2 = crop_cols(180, 160);
        let f_disjoint = crop_cols(320, 160); // no overlap with f0 (0..160)

        let r_bad = stitch_horizontal_rgba(160, 120, &f0, 160, 120, &f_disjoint);
        assert!(!r_bad.matched, "disjoint horizontal frames must not false-match");

        let r1 = stitch_horizontal_rgba(160, 120, &f0, 160, 120, &f1);
        assert!(r1.matched && r1.delta == 80 && r1.width == 240);

        let r2 = stitch_horizontal_rgba(r1.width, 120, &r1.rgba, 160, 120, &f2);
        assert!(r2.matched && r2.delta == 100 && r2.width == 340);
        assert_eq!(r2.rgba, crop_cols(0, 340));
    }

    #[test]
    fn test_streaming_png_matches_full_encode_pixel_for_pixel() {
        let w = 96u32;
        let h = 220u32;
        let rgba = make_textured_rgba(w, h);
        let stride = (w as usize) * 4;

        // Incrementally feed rows 0..70, then 70..140, then finish with only tail rows 140..220.
        let mut sp = StreamingPngState::new(w);
        sp.feed_rows(w, &rgba, 0, 70).expect("feed chunk 1");
        sp.feed_rows(w, &rgba, 70, 140).expect("feed chunk 2");
        let tail = rgba[140 * stride..].to_vec();
        let streamed_png = sp.finish_with_tail(h, &tail).expect("finish streaming png");

        let bgra = rgba_top_down_to_bgra_bottom_up(w, h, &rgba);
        let full_png = crate::encode_bgra_bottom_up_to_png(w, h, &bgra).expect("full png");

        let dec_streamed = image::load_from_memory(&streamed_png).expect("decode streamed").to_rgba8();
        let dec_full = image::load_from_memory(&full_png).expect("decode full").to_rgba8();
        assert_eq!(dec_streamed.dimensions(), (w, h));
        assert_eq!(dec_streamed.as_raw(), dec_full.as_raw());
    }
}
