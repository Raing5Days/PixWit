//! Local offline OCR engine using `ort` (`load-dynamic`) + PaddleOCR ONNX models.

use image::imageops::FilterType;
use image::{DynamicImage, ImageBuffer, Rgba};
use ort::session::Session;
use ort::value::Tensor;
use serde::Serialize;
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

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

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrResult {
    pub ok: bool,
    pub text: String,
    pub markdown: String,
    pub blocks: Vec<OcrBox>,
    pub elapsed_ms: f64,
    pub error: Option<String>,
}

struct OcrEngine {
    det_session: Session,
    rec_session: Session,
    dict: Vec<String>,
}

static OCR_ENGINE: OnceLock<Mutex<Option<OcrEngine>>> = OnceLock::new();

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
    let mut guard = engine_slot()
        .lock()
        .map_err(|_| "OCR 引擎锁异常".to_owned())?;
    if guard.is_some() {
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

    // Sort top-to-bottom (grouping text on the same line within 12px) then left-to-right.
    boxes.sort_by(|a, b| {
        if (a.y - b.y).abs() <= 12 {
            a.x.cmp(&b.x)
        } else {
            a.y.cmp(&b.y)
        }
    });
    boxes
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
        return OcrResult {
            ok: false,
            text: String::new(),
            blocks: Vec::new(),
            markdown: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            error: Some(err),
        };
    }

    let img = match bgra_bottom_up_to_rgb_image(width, height, bgra) {
        Ok(i) => i,
        Err(err) => {
            return OcrResult {
                ok: false,
                text: String::new(),
                blocks: Vec::new(),
            markdown: String::new(),
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                error: Some(err),
            };
        }
    };

    let mut guard = match engine_slot().lock() {
        Ok(g) => g,
        Err(_) => {
            return OcrResult {
                ok: false,
                text: String::new(),
                blocks: Vec::new(),
            markdown: String::new(),
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                error: Some("OCR 引擎锁异常".to_owned()),
            };
        }
    };
    let Some(engine) = guard.as_mut() else {
        return OcrResult {
            ok: false,
            text: String::new(),
            blocks: Vec::new(),
            markdown: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            error: Some("OCR 引擎未初始化".to_owned()),
        };
    };

    let (dw, dh, det_data) = prepare_det_tensor(&img);
    let det_tensor = match Tensor::from_array((vec![1usize, 3, dh, dw], det_data)) {
        Ok(t) => t,
        Err(e) => {
            return OcrResult {
                ok: false,
                text: String::new(),
                blocks: Vec::new(),
            markdown: String::new(),
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                error: Some(format!("构建 DET 张量失败: {e}")),
            };
        }
    };

    let mut boxes = {
        let det_outputs = match engine.det_session.run(ort::inputs![det_tensor]) {
            Ok(o) => o,
            Err(e) => {
                return OcrResult {
                    ok: false,
                    text: String::new(),
                    blocks: Vec::new(),
            markdown: String::new(),
                    elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    error: Some(format!("DET 推理失败: {e}")),
                };
            }
        };
        let (shape, prob_map) = match det_outputs[0].try_extract_tensor::<f32>() {
            Ok(p) => p,
            Err(e) => {
                return OcrResult {
                    ok: false,
                    text: String::new(),
                    blocks: Vec::new(),
            markdown: String::new(),
                    elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                    error: Some(format!("提取 DET 输出失败: {e}")),
                };
            }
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
        if !text.is_empty() {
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
    OcrResult {
        ok: true,
        text: joined,
        markdown,
        blocks: results,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        error: None,
    }
}

pub fn ocr_image_file(db_path: &Path, path: &Path) -> OcrResult {
    let t0 = Instant::now();
    let (w, h, bgra) = match super::gallery::decode_to_bgra_bottom_up(path) {
        Ok(d) => d,
        Err(err) => {
            return OcrResult {
                ok: false,
                text: String::new(),
                blocks: Vec::new(),
            markdown: String::new(),
                elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
                error: Some(err),
            };
        }
    };
    let res = ocr_bgra_bottom_up(w, h, &bgra);
    if res.ok
        && !res.text.is_empty()
        && let Ok(conn) = super::gallery::open_db(db_path)
    {
        let path_str = path.to_string_lossy().into_owned();
        let _ = conn.execute(
            "UPDATE images SET ocr_text = ?1 WHERE path = ?2",
            rusqlite::params![res.text, path_str],
        );
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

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
