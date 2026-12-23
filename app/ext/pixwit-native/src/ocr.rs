//! Local offline OCR engine using `ort` (`load-dynamic`) + PaddleOCR ONNX models.

use image::imageops::FilterType;
use image::{DynamicImage, ImageBuffer, Rgba};
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrBox {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub text: String,
    pub score: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrFigure {
    pub index: u32,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub area_ratio: f32,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrResult {
    pub ok: bool,
    pub text: String,
    pub markdown: String,
    pub blocks: Vec<OcrBox>,
    /// Heuristic document blocks (title/heading/paragraph/list/table/code/formula)
    /// for Stage B layout summaries and rich-document export.
    pub layout: Vec<super::ocr_markdown::LayoutBlock>,
    /// Detected non-text image regions (cropped into Markdown assets on export).
    pub figures: Vec<OcrFigure>,
    pub elapsed_ms: f64,
    pub error: Option<String>,
}

fn empty_failure(t0: Instant, err: String) -> OcrResult {
    OcrResult {
        ok: false,
        text: String::new(),
        markdown: String::new(),
        blocks: Vec::new(),
        layout: Vec::new(),
        figures: Vec::new(),
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        error: Some(err),
    }
}

struct OcrEngine {
    det_session: Session,
    rec_session: Session,
    dict: Vec<String>,
}

static OCR_ENGINE: OnceLock<Mutex<Option<OcrEngine>>> = OnceLock::new();
static OCR_ENGINE_LAST_USED: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
static OCR_IDLE_REAPER_STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn record_ocr_engine_use() {
    if let Ok(mut last_used) = OCR_ENGINE_LAST_USED.get_or_init(|| Mutex::new(None)).lock() {
        *last_used = Some(Instant::now());
    }
}

fn start_ocr_idle_reaper() {
    use std::sync::atomic::Ordering;
    if OCR_IDLE_REAPER_STARTED.swap(true, Ordering::AcqRel) { return; }
    let spawned = thread::Builder::new().name("pixwit-ocr-idle".to_owned()).spawn(|| loop {
        thread::sleep(Duration::from_secs(5));
        if let (Some(engine), Some(last_used)) = (OCR_ENGINE.get(), OCR_ENGINE_LAST_USED.get()) {
            unload_idle_engine(engine, last_used, Instant::now());
        }
    });
    if spawned.is_err() { OCR_IDLE_REAPER_STARTED.store(false, Ordering::Release); }
}

/// Uses the same engine-to-timestamp lock order as inference. A busy engine
/// keeps its timestamp so the next reaper tick can retry.
fn unload_idle_engine<T>(engine: &Mutex<Option<T>>, last_used: &Mutex<Option<Instant>>, now: Instant) -> bool {
    let Ok(mut engine) = engine.try_lock() else { return false; };
    let Ok(mut last_used) = last_used.try_lock() else { return false; };
    if !ocr_idle_expired(*last_used, now) { return false; }
    let retired = engine.take();
    *last_used = None;
    drop(last_used);
    drop(engine);
    drop(retired);
    true
}

struct OcrEngineUse;

impl Drop for OcrEngineUse {
    fn drop(&mut self) { record_ocr_engine_use(); }
}

fn engine_slot() -> &'static Mutex<Option<OcrEngine>> {
    OCR_ENGINE.get_or_init(|| Mutex::new(None))
}

fn candidate_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(parent) = exe.parent()
    {
        dirs.push(parent.to_path_buf());
        dirs.push(parent.join("models"));
    }
    let app_dir = super::gallery::app_data_dir();
    dirs.push(app_dir.clone());
    dirs.push(app_dir.join("models"));
    dirs
}

fn find_asset(names: &[&str]) -> Option<PathBuf> {
    for dir in candidate_search_dirs() {
        for name in names {
            let p = dir.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

pub fn check_ocr_assets() -> (bool, bool) {
    let ort_ready = find_asset(&["onnxruntime.dll"]).is_some();
    let models_ready = find_asset(&["det.onnx", "PP-OCRv6_det_tiny.onnx"]).is_some()
        && find_asset(&["rec.onnx", "PP-OCRv6_rec_tiny.onnx"]).is_some()
        && find_asset(&["ocr_dict.txt", "ppocrv5_dict.txt"]).is_some();
    (ort_ready, models_ready)
}

fn load_dict(path: &Path) -> Result<Vec<String>, String> {
    let content = fs::read_to_string(path).map_err(|e| format!("读取词表失败: {e}"))?;
    let mut dict = Vec::with_capacity(18400);
    dict.push(String::new()); // Index 0 reserved for CTC blank token.
    for line in content.lines() {
        let ch = line.trim_end_matches('\r');
        dict.push(ch.to_owned());
    }
    dict.push(" ".to_owned());
    Ok(dict)
}

fn ensure_engine_loaded() -> Result<(), String> {
    let mut guard = engine_slot().lock().map_err(|_| "OCR 引擎锁异常".to_owned())?;
    if guard.is_some() {
        record_ocr_engine_use();
        start_ocr_idle_reaper();
        return Ok(());
    }

    let dll_path = find_asset(&["onnxruntime.dll"])
        .ok_or_else(|| "未找到 onnxruntime.dll（请置于程序目录或 %LOCALAPPDATA%\\PixWit）".to_owned())?;
    let det_path = find_asset(&["det.onnx", "PP-OCRv6_det_tiny.onnx"])
        .ok_or_else(|| "未找到检测模型 det.onnx".to_owned())?;
    let rec_path = find_asset(&["rec.onnx", "PP-OCRv6_rec_tiny.onnx"])
        .ok_or_else(|| "未找到识别模型 rec.onnx".to_owned())?;
    let dict_path = find_asset(&["ocr_dict.txt", "ppocrv5_dict.txt"])
        .ok_or_else(|| "未找到字典文件 ocr_dict.txt".to_owned())?;

    let _ = ort::init_from(&dll_path)
        .map_err(|e| format!("加载 onnxruntime.dll 失败: {e}"))?
        .commit();

    let det_session = Session::builder()
        .map_err(|e| format!("创建 DET 会话失败: {e}"))?
        .with_intra_threads(4)
        .map_err(|e| format!("设置 DET 线程失败: {e}"))?
        .commit_from_file(&det_path)
        .map_err(|e| format!("加载 det.onnx 失败: {e}"))?;

    let rec_session = Session::builder()
        .map_err(|e| format!("创建 REC 会话失败: {e}"))?
        .with_intra_threads(4)
        .map_err(|e| format!("设置 REC 线程失败: {e}"))?
        .commit_from_file(&rec_path)
        .map_err(|e| format!("加载 rec.onnx 失败: {e}"))?;

    let dict = load_dict(&dict_path)?;
    *guard = Some(OcrEngine {
        det_session,
        rec_session,
        dict,
    });
    record_ocr_engine_use();
    start_ocr_idle_reaper();
    Ok(())
}

fn bgra_bottom_up_to_rgb_image(width: i32, height: i32, bgra: &[u8]) -> Result<DynamicImage, String> {
    if width <= 0 || height <= 0 {
        return Err("图像尺寸无效".to_owned());
    }
    let w = width as usize;
    let h = height as usize;
    if bgra.len() < w * h * 4 {
        return Err("像素缓冲区长度不足".to_owned());
    }

    let mut rgba_top_down = vec![0u8; w * h * 4];
    let row_bytes = w * 4;
    for top_y in 0..h {
        let dib_y = h - 1 - top_y;
        let src_row = &bgra[dib_y * row_bytes..(dib_y + 1) * row_bytes];
        let dst_row = &mut rgba_top_down[top_y * row_bytes..(top_y + 1) * row_bytes];
        for (s, d) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
            d[0] = s[2];
            d[1] = s[1];
            d[2] = s[0];
            d[3] = 255;
        }
    }

    let buf = ImageBuffer::<Rgba<u8>, Vec<u8>>::from_raw(width as u32, height as u32, rgba_top_down)
        .ok_or_else(|| "构造 RGB 图像失败".to_owned())?;
    Ok(DynamicImage::ImageRgba8(buf))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PixelRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Extracts and expands text line bounding boxes from a binary/probability map.
pub fn extract_boxes_from_prob_map(
    prob: &[f32],
    mw: usize,
    mh: usize,
    orig_w: u32,
    orig_h: u32,
    thresh: f32,
) -> Vec<PixelRect> {
    if mw == 0 || mh == 0 || prob.len() < mw * mh {
        return Vec::new();
    }

    let mut visited = vec![false; mw * mh];
    let mut boxes = Vec::new();
    let scale_x = orig_w as f32 / mw as f32;
    let scale_y = orig_h as f32 / mh as f32;

    for sy in 0..mh {
        for sx in 0..mw {
            let start_idx = sy * mw + sx;
            if visited[start_idx] || prob[start_idx] <= thresh {
                continue;
            }
            let mut queue = VecDeque::new();
            queue.push_back((sx, sy));
            visited[start_idx] = true;

            let mut min_x = sx;
            let mut max_x = sx;
            let mut min_y = sy;
            let mut max_y = sy;

            while let Some((cx, cy)) = queue.pop_front() {
                min_x = min_x.min(cx);
                max_x = max_x.max(cx);
                min_y = min_y.min(cy);
                max_y = max_y.max(cy);

                let neighbors = [
                    (cx.wrapping_sub(1), cy, cx > 0),
                    (cx + 1, cy, cx + 1 < mw),
                    (cx, cy.wrapping_sub(1), cy > 0),
                    (cx, cy + 1, cy + 1 < mh),
                ];
                for (nx, ny, valid) in neighbors {
                    if !valid {
                        continue;
                    }
                    let nidx = ny * mw + nx;
                    if !visited[nidx] && prob[nidx] > thresh {
                        visited[nidx] = true;
                        queue.push_back((nx, ny));
                    }
                }
            }

            let raw_w = (max_x - min_x + 1) as f32 * scale_x;
            let raw_h = (max_y - min_y + 1) as f32 * scale_y;
            if raw_w < 6.0 || raw_h < 6.0 {
                continue;
            }

            // PaddleOCR DBNet unclip expansion
            let pad_y = (raw_h * 0.35).clamp(4.0, 18.0);
            let pad_x = (raw_h * 0.45).clamp(5.0, 24.0);

            let x0 = ((min_x as f32 * scale_x) - pad_x).max(0.0).floor() as i32;
            let y0 = ((min_y as f32 * scale_y) - pad_y).max(0.0).floor() as i32;
            let x1 = (((max_x + 1) as f32 * scale_x) + pad_x)
                .min(orig_w as f32)
                .ceil() as i32;
            let y1 = (((max_y + 1) as f32 * scale_y) + pad_y)
                .min(orig_h as f32)
                .ceil() as i32;

            if x1 > x0 + 4 && y1 > y0 + 4 {
                boxes.push(PixelRect {
                    x: x0,
                    y: y0,
                    width: x1 - x0,
                    height: y1 - y0,
                });
            }
        }
    }

    // Deterministic total order: sort by vertical position then x, then merge
    // overlapping rows with a bounded tolerance. A fuzzy comparator comparing
    // `|a.y - b.y| <= 12` with `x` is non-transitive and can panic in sort.
    boxes.sort_by(|a, b| a.y.cmp(&b.y).then(a.x.cmp(&b.x)));
    let mut rows: Vec<Vec<PixelRect>> = Vec::new();
    for rect in boxes {
        let placed = rows.iter_mut().rev().find(|row| {
            let anchor = row[0].y;
            (anchor - rect.y).abs() <= 12
        });
        if let Some(row) = placed {
            row.push(rect);
        } else {
            rows.push(vec![rect]);
        }
    }
    rows.sort_by_key(|row| row.iter().map(|r| r.y).min().unwrap_or(0));
    for row in &mut rows {
        row.sort_by(|a, b| a.x.cmp(&b.x).then(a.y.cmp(&b.y)));
    }
    rows.into_iter().flatten().collect()
}

/// Greedy CTC decoder for PaddleOCR output `[steps, vocab_size]`.
pub fn ctc_greedy_decode(logits: &[f32], steps: usize, vocab_size: usize, dict: &[String]) -> (String, f32) {
    if steps == 0 || vocab_size == 0 || logits.len() < steps * vocab_size {
        return (String::new(), 0.0);
    }
    let mut text = String::new();
    let mut prev_idx: Option<usize> = None;
    let mut score_sum = 0.0f32;
    let mut count = 0usize;

    for t in 0..steps {
        let row = &logits[t * vocab_size..(t + 1) * vocab_size];
        let mut best_idx = 0usize;
        let mut best_val = f32::NEG_INFINITY;
        for (idx, &val) in row.iter().enumerate() {
            if val > best_val {
                best_val = val;
                best_idx = idx;
            }
        }
        if best_idx != 0 && Some(best_idx) != prev_idx {
            if let Some(ch) = dict.get(best_idx) {
                text.push_str(ch);
            }
            score_sum += best_val.clamp(0.0, 1.0);
            count += 1;
        }
        prev_idx = Some(best_idx);
    }

    let avg_score = if count > 0 { score_sum / count as f32 } else { 0.0 };
    (text.trim().to_owned(), avg_score)
}

fn prepare_det_tensor(img: &DynamicImage) -> (usize, usize, Vec<f32>) {
    let w = img.width().max(1);
    let h = img.height().max(1);
    let max_side = 960.0f32;
    let ratio = if w.max(h) as f32 > max_side {
        max_side / (w.max(h) as f32)
    } else {
        1.0
    };
    let dw = (((w as f32 * ratio) / 32.0).ceil() as u32 * 32).max(32);
    let dh = (((h as f32 * ratio) / 32.0).ceil() as u32 * 32).max(32);

    let resized = img.resize_exact(dw, dh, FilterType::Triangle).to_rgb8();
    let raw = resized.as_raw();
    let plane = (dw * dh) as usize;
    let mut data = vec![0.0f32; 3 * plane];
    let mean = [0.485f32, 0.456f32, 0.406f32];
    let std = [0.229f32, 0.224f32, 0.225f32];

    for idx in 0..plane {
        let base = idx * 3;
        data[idx] = (raw[base] as f32 / 255.0 - mean[0]) / std[0];
        data[plane + idx] = (raw[base + 1] as f32 / 255.0 - mean[1]) / std[1];
        data[2 * plane + idx] = (raw[base + 2] as f32 / 255.0 - mean[2]) / std[2];
    }

    (dw as usize, dh as usize, data)
}

fn prepare_rec_tensor(crop: &DynamicImage) -> (usize, Vec<f32>) {
    let cw = crop.width().max(1);
    let ch = crop.height().max(1);
    let target_h = 48u32;
    let target_w = ((cw as f32 * target_h as f32 / ch as f32).ceil() as u32).clamp(16, 1024);

    let resized = crop.resize_exact(target_w, target_h, FilterType::Triangle).to_rgb8();
    let raw = resized.as_raw();
    let plane = (target_w * target_h) as usize;
    let mut data = vec![0.0f32; 3 * plane];

    for idx in 0..plane {
        let base = idx * 3;
        data[idx] = (raw[base] as f32 / 255.0 - 0.5) / 0.5;
        data[plane + idx] = (raw[base + 1] as f32 / 255.0 - 0.5) / 0.5;
        data[2 * plane + idx] = (raw[base + 2] as f32 / 255.0 - 0.5) / 0.5;
    }

    (target_w as usize, data)
}

pub fn ocr_bgra_bottom_up(width: i32, height: i32, bgra: &[u8]) -> OcrResult {
    let t0 = Instant::now();
    if let Err(err) = ensure_engine_loaded() {
        return empty_failure(t0, err);
    }

    let img = match bgra_bottom_up_to_rgb_image(width, height, bgra) {
        Ok(i) => i,
        Err(err) => return empty_failure(t0, err),
    };

    let mut guard = match engine_slot().lock() {
        Ok(g) => g,
        Err(_) => return empty_failure(t0, "OCR 引擎锁异常".to_owned()),
    };
    let Some(engine) = guard.as_mut() else {
        return empty_failure(t0, "OCR 引擎未初始化".to_owned());
    };
    // Declared after the engine guard so all returns and unwinds refresh the
    // shared idle clock before the inference mutex is released.
    let _engine_use = OcrEngineUse;

    let (dw, dh, det_data) = prepare_det_tensor(&img);
    let det_tensor = match Tensor::from_array((vec![1usize, 3, dh, dw], det_data)) {
        Ok(t) => t,
        Err(e) => return empty_failure(t0, format!("构建 DET 张量失败: {e}")),
    };

    let mut boxes = {
        let det_outputs = match engine.det_session.run(ort::inputs![det_tensor]) {
            Ok(o) => o,
            Err(e) => return empty_failure(t0, format!("DET 推理失败: {e}")),
        };
        let (shape, prob_map) = match det_outputs[0].try_extract_tensor::<f32>() {
            Ok(p) => p,
            Err(e) => return empty_failure(t0, format!("提取 DET 输出失败: {e}")),
        };
        let mh = shape.get(2).copied().unwrap_or(dh as i64).max(1) as usize;
        let mw = shape.get(3).copied().unwrap_or(dw as i64).max(1) as usize;
        extract_boxes_from_prob_map(prob_map, mw, mh, img.width(), img.height(), 0.30)
    };

    if boxes.is_empty() {
        boxes.push(PixelRect {
            x: 0,
            y: 0,
            width: img.width() as i32,
            height: img.height() as i32,
        });
    }

    let mut results = Vec::new();
    for b in boxes {
        let crop = img.crop_imm(b.x as u32, b.y as u32, b.width as u32, b.height as u32);
        let (rw, rec_data) = prepare_rec_tensor(&crop);
        let Ok(rec_tensor) = Tensor::from_array((vec![1usize, 3, 48, rw], rec_data)) else {
            continue;
        };
        let Ok(rec_outputs) = engine.rec_session.run(ort::inputs![rec_tensor]) else {
            continue;
        };
        let Ok((rec_shape, logits)) = rec_outputs[0].try_extract_tensor::<f32>() else {
            continue;
        };
        let steps = rec_shape.get(1).copied().unwrap_or(0).max(0) as usize;
        let vocab_size = rec_shape.get(2).copied().unwrap_or(0).max(0) as usize;
        let (text, score) = ctc_greedy_decode(logits, steps, vocab_size, &engine.dict);
        if !text.is_empty() && score >= 0.20 {
            results.push(OcrBox {
                x: b.x,
                y: b.y,
                width: b.width,
                height: b.height,
                text,
                score,
            });
        }
    }

    let joined = results
        .iter()
        .map(|b| b.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    let markdown = super::ocr_markdown::markdown_from_blocks(&results);
    let layout = super::ocr_markdown::layout_blocks_from_boxes(&results);
    let figures = detect_figure_regions(&img.to_rgba8(), &results);
    OcrResult {
        ok: true,
        text: joined,
        markdown,
        blocks: results,
        layout,
        figures,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        error: None,
    }
}

/// Heuristic Stage B figure-region detector. It estimates the page background
/// from border pixels, masks out OCR text boxes, groups remaining non-background
/// connected components, and keeps substantial non-bordering blocks as figures.
pub fn detect_figure_regions(rgba: &image::RgbaImage, ocr_boxes: &[OcrBox]) -> Vec<OcrFigure> {
    let w = rgba.width();
    let h = rgba.height();
    if w < 32 || h < 32 {
        return Vec::new();
    }
    let scale = (w.max(h) as f32 / 256.0).max(1.0);
    let sw = ((w as f32 / scale).ceil() as u32).max(8);
    let sh = ((h as f32 / scale).ceil() as u32).max(8);
    let small = image::imageops::thumbnail(rgba, sw, sh);

    // Estimate background color from border pixels using a quantized histogram.
    let mut buckets: std::collections::HashMap<(u8, u8, u8), (u32, [u64; 3])> =
        std::collections::HashMap::new();
    let border_step = (sw.min(sh) / 32).max(1);
    let mut border_pixels: Vec<[u8; 3]> = Vec::new();
    for y in (0..sh).step_by(border_step as usize) {
        for x in (0..sw).step_by(border_step as usize) {
            let on_border = x == 0 || y == 0 || x + 1 >= sw || y + 1 >= sh || x < 2 || y < 2 || x + 3 >= sw || y + 3 >= sh;
            if !on_border {
                continue;
            }
            let p = small.get_pixel(x, y);
            let rgb = [p[0], p[1], p[2]];
            border_pixels.push(rgb);
            let key = (p[0] >> 4, p[1] >> 4, p[2] >> 4);
            let entry = buckets.entry(key).or_insert((0, [0, 0, 0]));
            entry.0 += 1;
            entry.1[0] += p[0] as u64;
            entry.1[1] += p[1] as u64;
            entry.1[2] += p[2] as u64;
        }
    }
    let Some((_, (count, sum))) = buckets.iter().max_by_key(|(_, (c, _))| *c) else {
        return Vec::new();
    };
    if *count < 8 {
        return Vec::new();
    }
    let bg = [
        (sum[0] / *count as u64) as i32,
        (sum[1] / *count as u64) as i32,
        (sum[2] / *count as u64) as i32,
    ];
    // If the page border is not mostly uniform (e.g. a full-bleed photo), skip
    // figure detection to avoid flagging arbitrary photo content as figures.
    let near_bg = border_pixels
        .iter()
        .filter(|rgb| {
            (rgb[0] as i32 - bg[0]).abs()
                + (rgb[1] as i32 - bg[1]).abs()
                + (rgb[2] as i32 - bg[2]).abs()
                <= 72
        })
        .count();
    if near_bg * 100 < border_pixels.len() * 55 {
        return Vec::new();
    }

    let sxi = sw as usize;
    let syi = sh as usize;
    let mut mask = vec![false; sxi * syi];
    for y in 0..syi {
        for x in 0..sxi {
            let p = small.get_pixel(x as u32, y as u32);
            let diff = (p[0] as i32 - bg[0]).abs()
                + (p[1] as i32 - bg[1]).abs()
                + (p[2] as i32 - bg[2]).abs();
            mask[y * sxi + x] = diff > 48;
        }
    }
    // Exclude OCR text regions with a small padding.
    for b in ocr_boxes {
        let x0 = ((b.x as f32 / scale).floor() as i32 - 2).max(0) as usize;
        let y0 = ((b.y as f32 / scale).floor() as i32 - 2).max(0) as usize;
        let x1 = (((b.x + b.width) as f32 / scale).ceil() as i32 + 2)
            .clamp(0, sxi as i32) as usize;
        let y1 = (((b.y + b.height) as f32 / scale).ceil() as i32 + 2)
            .clamp(0, syi as i32) as usize;
        for y in y0..y1 {
            for x in x0..x1 {
                mask[y * sxi + x] = false;
            }
        }
    }

    let mut visited = vec![false; sxi * syi];
    let mut comps: Vec<(usize, usize, usize, usize, usize)> = Vec::new(); // minx,miny,maxx,maxy,count
    for sy in 0..syi {
        for sx in 0..sxi {
            let idx = sy * sxi + sx;
            if visited[idx] || !mask[idx] {
                continue;
            }
            let mut stack = vec![(sx, sy)];
            visited[idx] = true;
            let (mut minx, mut maxx, mut miny, mut maxy, mut count) = (sx, sx, sy, sy, 0usize);
            while let Some((cx, cy)) = stack.pop() {
                count += 1;
                minx = minx.min(cx);
                maxx = maxx.max(cx);
                miny = miny.min(cy);
                maxy = maxy.max(cy);
                if cx > 0 {
                    let ni = cy * sxi + cx - 1;
                    if mask[ni] && !visited[ni] {
                        visited[ni] = true;
                        stack.push((cx - 1, cy));
                    }
                }
                if cx + 1 < sxi {
                    let ni = cy * sxi + cx + 1;
                    if mask[ni] && !visited[ni] {
                        visited[ni] = true;
                        stack.push((cx + 1, cy));
                    }
                }
                if cy > 0 {
                    let ni = (cy - 1) * sxi + cx;
                    if mask[ni] && !visited[ni] {
                        visited[ni] = true;
                        stack.push((cx, cy - 1));
                    }
                }
                if cy + 1 < syi {
                    let ni = (cy + 1) * sxi + cx;
                    if mask[ni] && !visited[ni] {
                        visited[ni] = true;
                        stack.push((cx, cy + 1));
                    }
                }
            }
            if count >= 24 {
                comps.push((minx, miny, maxx, maxy, count));
            }
        }
    }
    if comps.is_empty() {
        return Vec::new();
    }
    // Merge nearby components (e.g. multi-part illustration / chart legend).
    loop {
        let mut merged = false;
        'outer: for i in 0..comps.len() {
            for j in (i + 1)..comps.len() {
                let a = comps[i];
                let b = comps[j];
                let gap_x = (a.0 as i32 - b.2 as i32).max(b.0 as i32 - a.2 as i32).max(0);
                let gap_y = (a.1 as i32 - b.3 as i32).max(b.1 as i32 - a.3 as i32).max(0);
                if gap_x <= 4 && gap_y <= 4 {
                    comps[i] = (
                        a.0.min(b.0),
                        a.1.min(b.1),
                        a.2.max(b.2),
                        a.3.max(b.3),
                        a.4 + b.4,
                    );
                    comps.remove(j);
                    merged = true;
                    break 'outer;
                }
            }
        }
        if !merged {
            break;
        }
    }

    let small_area = (sxi * syi) as f32;
    let mut figures: Vec<OcrFigure> = Vec::new();
    for (minx, miny, maxx, maxy, count) in comps {
        let bw = maxx - minx + 1;
        let bh = maxy - miny + 1;
        if bw < 12 || bh < 12 {
            continue;
        }
        let bbox_ratio = (bw * bh) as f32 / small_area;
        if bbox_ratio > 0.78 || count as f32 / small_area < 0.006 {
            continue;
        }
        let px = ((minx as f32 * scale).floor() as i32).clamp(0, w as i32 - 1);
        let py = ((miny as f32 * scale).floor() as i32).clamp(0, h as i32 - 1);
        let px2 = (((maxx + 1) as f32 * scale).ceil() as i32).clamp(px + 1, w as i32);
        let py2 = (((maxy + 1) as f32 * scale).ceil() as i32).clamp(py + 1, h as i32);
        let fw = px2 - px;
        let fh = py2 - py;
        if fw < 24 || fh < 24 {
            continue;
        }
        // Skip regions almost entirely occupied by OCR text boxes.
        let mut covered = 0i64;
        for b in ocr_boxes {
            let ix0 = (b.x).max(px);
            let iy0 = (b.y).max(py);
            let ix1 = (b.x + b.width).min(px2);
            let iy1 = (b.y + b.height).min(py2);
            if ix1 > ix0 && iy1 > iy0 {
                covered += (ix1 - ix0) as i64 * (iy1 - iy0) as i64;
            }
        }
        if covered as f64 > 0.6 * (fw as f64 * fh as f64) {
            continue;
        }
        figures.push(OcrFigure {
            index: 0,
            x: px,
            y: py,
            width: fw,
            height: fh,
            area_ratio: (fw * fh) as f32 / (w * h) as f32,
        });
    }
    figures.sort_by(|a, b| a.y.cmp(&b.y).then(a.x.cmp(&b.x)));
    figures.truncate(8);
    for (i, f) in figures.iter_mut().enumerate() {
        f.index = (i + 1) as u32;
    }
    figures
}

pub fn ocr_image_file_internal(db_path: Option<&Path>, path: &Path) -> OcrResult {
    let t0 = Instant::now();
    let (w, h, bgra) = match super::gallery::decode_to_bgra_bottom_up(path) {
        Ok(d) => d,
        Err(err) => return empty_failure(t0, err),
    };
    let res = ocr_bgra_bottom_up(w, h, &bgra);
    if res.ok
        && !res.text.is_empty()
        && let Some(db_path) = db_path
        && let Ok(conn) = super::gallery::open_db(db_path)
    {
        let path_str = path.to_string_lossy().into_owned();
        let layout_json = serde_json::to_string(&res.layout).unwrap_or_default();
        let _ = conn.execute(
            "UPDATE images SET ocr_text = ?1, ocr_markdown = ?2, ocr_layout = ?3 WHERE path = ?4",
            rusqlite::params![res.text, res.markdown, layout_json, path_str],
        );
    }
    res
}

pub fn ocr_image_file(db_path: &Path, path: &Path) -> OcrResult {
    ocr_image_file_internal(Some(db_path), path)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrToken {
    pub request_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncOcrResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<OcrResult>,
}

struct OcrWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf, Option<PathBuf>)>,
    latest_done: Option<AsyncOcrResult>,
}

struct OcrWorker {
    pair: Arc<(Mutex<OcrWorkerState>, Condvar)>,
}

const OCR_ENGINE_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

fn ocr_idle_expired(last_used: Option<Instant>, now: Instant) -> bool {
    last_used.is_some_and(|at| now.saturating_duration_since(at) >= OCR_ENGINE_IDLE_TIMEOUT)
}

static OCR_WORKER: OnceLock<OcrWorker> = OnceLock::new();

fn ocr_worker() -> &'static OcrWorker {
    OCR_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(OcrWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let _ = thread::Builder::new()
            .name("pixwit-ocr".to_owned())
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
                    if let Some((req_id, path, db)) = task {
                        let res = ocr_image_file_internal(db.as_deref(), &path);
                        if let Ok(mut st) = lock.lock() {
                            st.busy = st.pending.is_some();
                            let should_store = req_id == st.latest_seq;
                            if should_store {
                                st.latest_done = Some(AsyncOcrResult {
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
        OcrWorker { pair }
    })
}

/// Drops viewer OCR state and invalidates any in-progress worker publication.
/// Does not create the worker when OCR has never been requested.
pub fn release_viewer_resources() {
    if let Some(worker) = OCR_WORKER.get() {
        if let Ok(mut state) = worker.pair.0.lock() {
            invalidate_ocr_session(&mut state);
        }
    }
}

fn invalidate_ocr_session(state: &mut OcrWorkerState) {
    state.latest_seq = state.latest_seq.saturating_add(1);
    state.pending = None;
    state.latest_done = None;
    state.busy = false;
}

pub fn request_ocr_image_async(path: &Path, persist_to_history: bool) -> OcrToken {
    let worker = ocr_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return OcrToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((
        seq,
        path.to_path_buf(),
        if persist_to_history {
            Some(super::gallery::default_history_db_path())
        } else {
            None
        },
    ));
    cvar.notify_one();
    OcrToken { request_id: seq }
}

pub fn poll_ocr_image() -> AsyncOcrResult {
    let worker = ocr_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncOcrResult {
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
        AsyncOcrResult {
            ready: false,
            in_flight,
            request_id: 0,
            result: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ocr_idle_timeout_helper_does_not_load_engine() {
        let now = Instant::now();
        assert!(!ocr_idle_expired(None, now));
        assert!(!ocr_idle_expired(Some(now - Duration::from_secs(59)), now));
        assert!(ocr_idle_expired(Some(now - Duration::from_secs(60)), now));
    }

    #[test]
    fn capture_only_idle_unload_retries_busy_engine_and_preserves_recent_use() {
        // Exercise the shared reaper helper without an OCR worker or model.
        let now = Instant::now();
        let engine = Mutex::new(Some(vec![1u8, 2, 3]));
        let last_used = Mutex::new(Some(now - OCR_ENGINE_IDLE_TIMEOUT));
        let busy = engine.lock().unwrap();
        assert!(!unload_idle_engine(&engine, &last_used, now));
        assert!(last_used.lock().unwrap().is_some());
        drop(busy);
        assert!(unload_idle_engine(&engine, &last_used, now));
        assert!(engine.lock().unwrap().is_none());
        assert!(last_used.lock().unwrap().is_none());

        *engine.lock().unwrap() = Some(vec![4]);
        *last_used.lock().unwrap() = Some(now);
        assert!(!unload_idle_engine(&engine, &last_used, now));
        assert_eq!(*engine.lock().unwrap(), Some(vec![4]));
        assert!(unload_idle_engine(&engine, &last_used, now + OCR_ENGINE_IDLE_TIMEOUT));
    }

    #[test]
    fn ocr_release_invalidates_in_progress_result() {
        let mut state = OcrWorkerState {
            latest_seq: 4, busy: true, pending: Some((4, PathBuf::from("old.png"), None)),
            latest_done: None,
        };
        invalidate_ocr_session(&mut state);
        assert!(!state.busy && state.pending.is_none());
        assert_eq!(state.latest_seq, 5);
        assert!(state.latest_done.is_none());
    }

    #[test]
    fn test_ctc_greedy_decode_dedup_and_blank() {
        let dict = vec![
            String::new(),
            "P".to_owned(),
            "i".to_owned(),
            "x".to_owned(),
        ];
        // Steps: [P, P, blank, i, x, x] -> "Pix"
        let vocab = 4;
        let steps = 6;
        let mut logits = vec![0.0f32; steps * vocab];
        let seq = [1usize, 1, 0, 2, 3, 3];
        for (t, &idx) in seq.iter().enumerate() {
            logits[t * vocab + idx] = 0.95;
        }
        let (text, score) = ctc_greedy_decode(&logits, steps, vocab, &dict);
        assert_eq!(text, "Pix");
        assert!(score > 0.9);
    }

    #[test]
    fn test_connected_components_box_extraction() {
        let mw = 64usize;
        let mh = 64usize;
        let mut prob = vec![0.0f32; mw * mh];
        // Draw two separated horizontal blocks
        for y in 10..18 {
            for x in 8..32 {
                prob[y * mw + x] = 0.9;
            }
        }
        for y in 36..44 {
            for x in 12..40 {
                prob[y * mw + x] = 0.85;
            }
        }

        let boxes = extract_boxes_from_prob_map(&prob, mw, mh, 128, 128, 0.30);
        assert_eq!(boxes.len(), 2);
        assert!(boxes[0].y < boxes[1].y);
        assert!(boxes[0].width > 40);
    }

    #[test]
    fn test_detect_figure_regions_and_reading_order() {
        // Synthetic white "document page" with a colored figure block plus a
        // text line that must be masked out via OCR boxes.
        let mut page = image::RgbaImage::from_pixel(320, 240, image::Rgba([250, 250, 250, 255]));
        for y in 142..202 {
            for x in 40..160 {
                page.put_pixel(x, y, image::Rgba([200, 60, 40, 255]));
            }
        }
        for y in 24..40 {
            for x in 24..210 {
                page.put_pixel(x, y, image::Rgba([25, 25, 25, 255]));
            }
        }
        let text_box = OcrBox {
            x: 20,
            y: 20,
            width: 200,
            height: 24,
            text: "标题文字".to_owned(),
            score: 0.9,
        };
        let figs = detect_figure_regions(&page, &[text_box]);
        assert_eq!(figs.len(), 1, "figs={figs:?}");
        let f = &figs[0];
        assert!((f.x - 40).abs() <= 4, "f={f:?}");
        assert!((f.y - 142).abs() <= 4, "f={f:?}");
        assert!((f.width - 120).abs() <= 8, "f={f:?}");
        assert!((f.height - 60).abs() <= 8, "f={f:?}");
        assert_eq!(f.index, 1);

        // Full-bleed non-uniform border (photo) should not yield false figures.
        let mut photo = image::RgbaImage::from_pixel(200, 160, image::Rgba([10, 20, 30, 255]));
        for y in 0..160 {
            for x in 0..200 {
                photo.put_pixel(
                    x,
                    y,
                    image::Rgba([
                        ((x * 7 + y * 3) % 256) as u8,
                        ((x * 3 + y * 11) % 256) as u8,
                        ((x + y * 5) % 256) as u8,
                        255,
                    ]),
                );
            }
        }
        assert!(detect_figure_regions(&photo, &[]).is_empty());

        // Same-row boxes group by x regardless of input y ordering.
        let mw = 64usize;
        let mh = 64usize;
        let mut prob = vec![0.0f32; mw * mh];
        for y in 10..14 {
            for x in 30..40 {
                prob[y * mw + x] = 0.9;
            }
        }
        for y in 15..19 {
            for x in 5..15 {
                prob[y * mw + x] = 0.9;
            }
        }
        for y in 40..44 {
            for x in 20..30 {
                prob[y * mw + x] = 0.9;
            }
        }
        let boxes = extract_boxes_from_prob_map(&prob, mw, mh, 128, 128, 0.3);
        assert_eq!(boxes.len(), 3);
        assert!(boxes[0].x < boxes[1].x, "boxes={boxes:?}");
        assert!(boxes[2].y > boxes[1].y, "boxes={boxes:?}");
    }

    #[test]
    fn async_ocr_missing_file_reports_failure() {
        let token = request_ocr_image_async(Path::new("Z:/missing-pixwit-ocr.png"), false);
        assert!(token.request_id > 0);
        let mut res = poll_ocr_image();
        for _ in 0..200 {
            res = poll_ocr_image();
            if res.ready || (!res.in_flight && res.result.is_some()) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(!res.in_flight);
        assert_eq!(res.request_id, token.request_id);
        let result = res.result.expect("ocr result");
        assert!(!result.ok);
        assert!(result.figures.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn test_ocr_real_models_on_gdi_text() {
        if find_asset(&["onnxruntime.dll"]).is_none() || find_asset(&["det.onnx"]).is_none() {
            return;
        }
        let w = 360;
        let h = 100;
        let mut buf = vec![250u8; (w * h * 4) as usize];
        super::super::win32::draw_text_on_bgra(&mut buf, w, h, 20, 24, "PixWit OCR 2026", [20, 20, 20, 255], 34)
            .expect("GDI draw text ok");

        let res = ocr_bgra_bottom_up(w, h, &buf);
        assert!(res.ok, "OCR failed: {:?}", res.error);
        let lower = res.text.to_ascii_lowercase();
        assert!(
            lower.contains("pixwit") || lower.contains("2026"),
            "unexpected OCR output: {}",
            res.text
        );
    }
}
