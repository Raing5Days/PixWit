//! Perspective rectification: maps a user-selected convex quadrilateral in the
//! source image to a rectangular output via a projective homography, plus
//! Windows shell printing helpers.

use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerspectiveResult {
    pub ok: bool,
    pub output_path: String,
    pub width: u32,
    pub height: u32,
    pub message: String,
}

fn cross(a: Point, b: Point, c: Point) -> f64 {
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

fn signed_area(q: &[Point; 4]) -> f64 {
    let mut sum = 0.0;
    for i in 0..4 {
        let a = q[i];
        let b = q[(i + 1) % 4];
        sum += a.x * b.y - b.x * a.y;
    }
    sum * 0.5
}

fn dist(a: Point, b: Point) -> f64 {
    ((a.x - b.x).powi(2) + (a.y - b.y).powi(2)).sqrt()
}

/// Validates corners in TL, TR, BR, BL order and returns output dimensions.
pub fn validate_quad(corners: &[Point; 4], src_w: u32, src_h: u32) -> Result<(u32, u32), String> {
    let max_x = (src_w.saturating_sub(1)) as f64;
    let max_y = (src_h.saturating_sub(1)) as f64;
    for p in corners {
        if !p.x.is_finite() || !p.y.is_finite() {
            return Err("角点坐标不是有效数字".to_owned());
        }
        if p.x < 0.0 || p.y < 0.0 || p.x > max_x || p.y > max_y {
            return Err("角点超出原图范围".to_owned());
        }
    }
    let area = signed_area(corners);
    if area <= 0.0 {
        return Err("角点需按 左上→右上→右下→左下 的顺时针凸四边形排列".to_owned());
    }
    for i in 0..4 {
        let c = cross(corners[i], corners[(i + 1) % 4], corners[(i + 2) % 4]);
        if c.abs() < 1e-3 {
            return Err("四边形角点退化或共线".to_owned());
        }
        if c * area <= 0.0 {
            return Err("角点需按 左上→右上→右下→左下 的顺时针凸四边形排列".to_owned());
        }
    }
    if area < 16.0 {
        return Err("透视选区面积过小".to_owned());
    }
    let top = dist(corners[0], corners[1]);
    let bottom = dist(corners[3], corners[2]);
    let left = dist(corners[0], corners[3]);
    let right = dist(corners[1], corners[2]);
    // Corners use inclusive pixel coordinates, so an exact full-image rectangle
    // spans `w - 1` pixels and still needs `w` output pixels.
    let out_w = (top.max(bottom).round() + 1.0).clamp(16.0, 8192.0) as u32;
    let out_h = (left.max(right).round() + 1.0).clamp(16.0, 8192.0) as u32;
    Ok((out_w, out_h))
}

fn solve_linear(mut a: [[f64; 8]; 8], mut b: [f64; 8]) -> Result<[f64; 8], String> {
    for col in 0..8 {
        let mut pivot = col;
        let mut best = a[col][col].abs();
        for row in (col + 1)..8 {
            let v = a[row][col].abs();
            if v > best {
                best = v;
                pivot = row;
            }
        }
        if best < 1e-12 {
            return Err("四边形无法求解单应矩阵".to_owned());
        }
        if pivot != col {
            a.swap(col, pivot);
            b.swap(col, pivot);
        }
        let div = a[col][col];
        for j in col..8 {
            a[col][j] /= div;
        }
        b[col] /= div;
        for row in 0..8 {
            if row == col {
                continue;
            }
            let factor = a[row][col];
            if factor == 0.0 {
                continue;
            }
            for j in col..8 {
                a[row][j] -= factor * a[col][j];
            }
            b[row] -= factor * b[col];
        }
    }
    Ok(b)
}

/// Solves homography mapping the unit square (0,0),(1,0),(1,1),(0,1) to `quad`.
pub fn homography_from_unit_square(quad: &[Point; 4]) -> Result<[f64; 8], String> {
    let src = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)];
    let mut a = [[0.0f64; 8]; 8];
    let mut b = [0.0f64; 8];
    for i in 0..4 {
        let (u, v) = src[i];
        let p = quad[i];
        let r = i * 2;
        a[r] = [u, v, 1.0, 0.0, 0.0, 0.0, -p.x * u, -p.x * v];
        b[r] = p.x;
        a[r + 1] = [0.0, 0.0, 0.0, u, v, 1.0, -p.y * u, -p.y * v];
        b[r + 1] = p.y;
    }
    solve_linear(a, b)
}

fn sample_bilinear(src: &RgbaImage, x: f64, y: f64) -> Rgba<u8> {
    let max_x = src.width() as f64 - 1.0;
    let max_y = src.height() as f64 - 1.0;
    let sx = x.clamp(0.0, max_x);
    let sy = y.clamp(0.0, max_y);
    let x0 = sx.floor() as u32;
    let y0 = sy.floor() as u32;
    let x1 = (x0 + 1).min(src.width().saturating_sub(1));
    let y1 = (y0 + 1).min(src.height().saturating_sub(1));
    let fx = sx - x0 as f64;
    let fy = sy - y0 as f64;
    let p00 = src.get_pixel(x0, y0);
    let p10 = src.get_pixel(x1, y0);
    let p01 = src.get_pixel(x0, y1);
    let p11 = src.get_pixel(x1, y1);
    let mut out = [0u8; 4];
    for c in 0..4 {
        let top = p00[c] as f64 * (1.0 - fx) + p10[c] as f64 * fx;
        let bottom = p01[c] as f64 * (1.0 - fx) + p11[c] as f64 * fx;
        out[c] = (top * (1.0 - fy) + bottom * fy).round().clamp(0.0, 255.0) as u8;
    }
    Rgba(out)
}

/// Warps `img` using corners in TL, TR, BR, BL order and returns the rectified image.
pub fn warp_perspective_image(
    img: &RgbaImage,
    corners: &[Point; 4],
) -> Result<RgbaImage, String> {
    let (out_w, out_h) = validate_quad(corners, img.width(), img.height())?;
    let h = homography_from_unit_square(corners)?;
    let mut out = RgbaImage::new(out_w, out_h);
    let denom_w = out_w.saturating_sub(1).max(1) as f64;
    let denom_h = out_h.saturating_sub(1).max(1) as f64;
    for dy in 0..out_h {
        let v = dy as f64 / denom_h;
        for dx in 0..out_w {
            let u = dx as f64 / denom_w;
            let w = h[6] * u + h[7] * v + 1.0;
            if w.abs() < 1e-9 {
                continue;
            }
            let sx = (h[0] * u + h[1] * v + h[2]) / w;
            let sy = (h[3] * u + h[4] * v + h[5]) / w;
            out.put_pixel(dx, dy, sample_bilinear(img, sx, sy));
        }
    }
    Ok(out)
}

pub fn perspective_image_file(src_path: &Path, corners: &[Point; 4]) -> PerspectiveResult {
    let src = match image::open(src_path) {
        Ok(i) => i.to_rgba8(),
        Err(e) => {
            return PerspectiveResult {
                ok: false,
                output_path: String::new(),
                width: 0,
                height: 0,
                message: format!("读取源图片失败: {e}"),
            };
        }
    };
    let warped = match warp_perspective_image(&src, corners) {
        Ok(i) => i,
        Err(msg) => {
            return PerspectiveResult {
                ok: false,
                output_path: String::new(),
                width: 0,
                height: 0,
                message: msg,
            };
        }
    };
    let (w, h) = (warped.width(), warped.height());
    let dyn_img = image::DynamicImage::ImageRgba8(warped);
    let src_ext = src_path.extension().and_then(|s| s.to_str()).unwrap_or("png");
    let (ext, bytes) = match super::gallery::encode_preserving_ext(&dyn_img, src_ext, 94) {
        Ok(v) => v,
        Err(msg) => {
            return PerspectiveResult {
                ok: false,
                output_path: String::new(),
                width: w,
                height: h,
                message: msg,
            };
        }
    };
    let out_path = super::gallery::unique_sibling_path(src_path, "warp", ext);
    let partial = out_path.with_file_name(format!(
        ".{}.pixwit-part-{}",
        out_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("warp"),
        std::process::id()
    ));
    if let Err(e) = fs::write(&partial, &bytes) {
        let _ = fs::remove_file(&partial);
        return PerspectiveResult {
            ok: false,
            output_path: String::new(),
            width: w,
            height: h,
            message: format!("写入透视校正文件失败: {e}"),
        };
    }
    if let Err(e) = fs::rename(&partial, &out_path) {
        let _ = fs::remove_file(&partial);
        return PerspectiveResult {
            ok: false,
            output_path: String::new(),
            width: w,
            height: h,
            message: format!("保存透视校正文件失败: {e}"),
        };
    }
    let is_animated_gif = src_ext.eq_ignore_ascii_case("gif")
        && fs::metadata(src_path)
            .map(|m| m.len() > 0)
            .unwrap_or(false);
    PerspectiveResult {
        ok: true,
        output_path: out_path.to_string_lossy().into_owned(),
        width: w,
        height: h,
        message: if is_animated_gif {
            format!(
                "透视校正已保存：{w}×{h}（{} KB；GIF 仅取首帧并另存为 PNG）",
                (bytes.len() / 1024).max(1)
            )
        } else {
            format!("透视校正已保存：{w}×{h}（{} KB）", (bytes.len() / 1024).max(1))
        },
    }
}

/// Parses and validates a 4-corner JSON payload (TL, TR, BR, BL).
pub fn parse_quad_json(corners_json: &str) -> Result<[Point; 4], String> {
    let points = serde_json::from_str::<Vec<Point>>(corners_json)
        .map_err(|e| format!("角点 JSON 无效: {e}"))?;
    if points.len() != 4 {
        return Err(format!("透视校正需要恰好 4 个角点（收到 {} 个）", points.len()));
    }
    Ok([points[0], points[1], points[2], points[3]])
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerspectiveToken {
    pub request_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncPerspectiveResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<PerspectiveResult>,
}

struct PerspectiveWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf, [Point; 4])>,
    latest_done: Option<AsyncPerspectiveResult>,
}

struct PerspectiveWorker {
    pair: Arc<(Mutex<PerspectiveWorkerState>, Condvar)>,
}

static PERSPECTIVE_WORKER: OnceLock<PerspectiveWorker> = OnceLock::new();

fn perspective_worker() -> &'static PerspectiveWorker {
    PERSPECTIVE_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(PerspectiveWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let _ = thread::Builder::new()
            .name("pixwit-perspective".to_owned())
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
                    if let Some((req_id, path, corners)) = task {
                        let res = perspective_image_file(&path, &corners);
                        if let Ok(mut st) = lock.lock() {
                            st.busy = st.pending.is_some();
                            let should_store = st
                                .latest_done
                                .as_ref()
                                .is_none_or(|prev| req_id >= prev.request_id);
                            if should_store {
                                st.latest_done = Some(AsyncPerspectiveResult {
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
        PerspectiveWorker { pair }
    })
}

pub fn request_perspective_async(input: &Path, corners: [Point; 4]) -> PerspectiveToken {
    let worker = perspective_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return PerspectiveToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, input.to_path_buf(), corners));
    cvar.notify_one();
    PerspectiveToken { request_id: seq }
}

pub fn poll_perspective() -> AsyncPerspectiveResult {
    let worker = perspective_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncPerspectiveResult {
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
        AsyncPerspectiveResult {
            ready: false,
            in_flight,
            request_id: 0,
            result: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintResult {
    pub ok: bool,
    pub message: String,
}

/// Sends the image file to the Windows default print handler via `ShellExecuteW("print")`.
pub fn print_image_file(path: &Path) -> PrintResult {
    let trimmed = path.to_string_lossy().into_owned();
    if !path.is_file() {
        return PrintResult {
            ok: false,
            message: format!("待打印文件不存在: {trimmed}"),
        };
    }
    #[cfg(windows)]
    {
        use std::ptr::null;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let file: Vec<u16> = trimmed.encode_utf16().chain(Some(0)).collect();
        let mut failures: Vec<String> = Vec::new();
        for verb_name in ["print", "printto"] {
            let verb: Vec<u16> = verb_name.encode_utf16().chain(Some(0)).collect();
            let result = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    verb.as_ptr(),
                    file.as_ptr(),
                    null(),
                    null(),
                    1,
                )
            };
            if result as usize > 32 {
                return PrintResult {
                    ok: true,
                    message: if verb_name == "print" {
                        "已调用系统打印处理程序".to_owned()
                    } else {
                        "已通过 printto 回退调用系统打印处理程序".to_owned()
                    },
                };
            }
            failures.push(format!(
                "{verb_name}: {}（ShellExecuteW code={}）",
                describe_shell_execute_error(result as usize),
                result as usize
            ));
        }
        return PrintResult {
            ok: false,
            message: format!("系统打印调用失败：{}", failures.join("；")),
        };
    }
    #[cfg(not(windows))]
    PrintResult {
        ok: false,
        message: "当前平台不支持 Windows 打印".to_owned(),
    }
}

/// Decodes ShellExecuteW return values <= 32 into actionable diagnostics.
pub fn describe_shell_execute_error(code: usize) -> String {
    match code {
        0 => "系统资源不足".to_owned(),
        2 => "SE_ERR_FNF：文件未找到".to_owned(),
        3 => "SE_ERR_PNF：路径未找到".to_owned(),
        5 => "SE_ERR_ACCESSDENIED：拒绝访问".to_owned(),
        8 => "SE_ERR_OOM：内存不足".to_owned(),
        26 => "SE_ERR_SHARE：存在共享冲突".to_owned(),
        27 => "SE_ERR_ASSOCINCOMPLETE：文件关联不完整".to_owned(),
        28 => "SE_ERR_DDETIMEOUT：DDE 超时".to_owned(),
        29 => "SE_ERR_DDEFAIL：DDE 失败".to_owned(),
        30 => "SE_ERR_DDEBUSY：DDE 忙碌".to_owned(),
        31 => "SE_ERR_NOASSOC：没有可用的打印关联程序".to_owned(),
        32 => "SE_ERR_DLLNOTFOUND：找不到所需 DLL".to_owned(),
        other => format!("未知错误（code={other}）"),
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintToken {
    pub request_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncPrintResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<PrintResult>,
}

struct PrintWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf)>,
    latest_done: Option<AsyncPrintResult>,
}

struct PrintWorker {
    pair: Arc<(Mutex<PrintWorkerState>, Condvar)>,
}

static PRINT_WORKER: OnceLock<PrintWorker> = OnceLock::new();

fn print_worker() -> &'static PrintWorker {
    PRINT_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(PrintWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let _ = thread::Builder::new()
            .name("pixwit-print".to_owned())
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
                    if let Some((req_id, path)) = task {
                        let res = print_image_file(&path);
                        if let Ok(mut st) = lock.lock() {
                            st.busy = st.pending.is_some();
                            let should_store = st
                                .latest_done
                                .as_ref()
                                .is_none_or(|prev| req_id >= prev.request_id);
                            if should_store {
                                st.latest_done = Some(AsyncPrintResult {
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
        PrintWorker { pair }
    })
}

pub fn request_print_async(input: &Path) -> PrintToken {
    let worker = print_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return PrintToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, input.to_path_buf()));
    cvar.notify_one();
    PrintToken { request_id: seq }
}

pub fn poll_print() -> AsyncPrintResult {
    let worker = print_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncPrintResult {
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
        AsyncPrintResult {
            ready: false,
            in_flight: false,
            request_id: 0,
            result: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect_quad(w: f64, h: f64) -> [Point; 4] {
        [
            Point { x: 0.0, y: 0.0 },
            Point { x: w - 1.0, y: 0.0 },
            Point { x: w - 1.0, y: h - 1.0 },
            Point { x: 0.0, y: h - 1.0 },
        ]
    }

    #[test]
    fn identity_quad_preserves_dimensions_and_pixels() {
        let w = 32u32;
        let h = 24u32;
        let mut img = RgbaImage::new(w, h);
        for y in 0..h {
            for x in 0..w {
                img.put_pixel(x, y, Rgba([(x * 7) as u8, (y * 9) as u8, ((x + y) * 3) as u8, 255]));
            }
        }
        let quad = rect_quad(w as f64, h as f64);
        let (out_w, out_h) = validate_quad(&quad, w, h).unwrap();
        assert_eq!((out_w, out_h), (w, h));
        let out = warp_perspective_image(&img, &quad).unwrap();
        assert_eq!((out.width(), out.height()), (w, h));
        for y in 1..h - 1 {
            for x in 1..w - 1 {
                let a = img.get_pixel(x, y);
                let b = out.get_pixel(x, y);
                for c in 0..4 {
                    assert!((a[c] as i32 - b[c] as i32).abs() <= 1, "mismatch at {x},{y}");
                }
            }
        }
    }

    #[test]
    fn rejects_invalid_and_out_of_bounds_quads() {
        let w = 100;
        let h = 80;
        let reversed = [
            Point { x: 0.0, y: 0.0 },
            Point { x: 0.0, y: 79.0 },
            Point { x: 99.0, y: 79.0 },
            Point { x: 99.0, y: 0.0 },
        ];
        assert!(validate_quad(&reversed, w, h).is_err());
        let outside = [
            Point { x: -5.0, y: 0.0 },
            Point { x: 99.0, y: 0.0 },
            Point { x: 99.0, y: 79.0 },
            Point { x: 0.0, y: 79.0 },
        ];
        assert!(validate_quad(&outside, w, h).is_err());
        let degenerate = [Point { x: 10.0, y: 10.0 }; 4];
        assert!(validate_quad(&degenerate, w, h).is_err());
        // Strict pixel bounds reject even a small overshoot beyond w-1/h-1.
        let overshoot = [
            Point { x: 0.0, y: 0.0 },
            Point { x: 99.5, y: 0.0 },
            Point { x: 99.0, y: 79.0 },
            Point { x: 0.0, y: 79.0 },
        ];
        assert!(validate_quad(&overshoot, w, h).is_err());
    }

    #[test]
    fn parses_corner_json_and_reports_shell_errors() {
        let quad = parse_quad_json(
            r#"[{"x":0,"y":0},{"x":9,"y":0},{"x":9,"y":9},{"x":0,"y":9}]"#,
        )
        .unwrap();
        assert_eq!(quad[2], Point { x: 9.0, y: 9.0 });
        assert!(parse_quad_json("[{\"x\":0,\"y\":0}]").is_err());
        assert!(parse_quad_json("not-json").is_err());
        assert!(describe_shell_execute_error(5).contains("拒绝访问"));
        assert!(describe_shell_execute_error(31).contains("打印关联"));
        assert!(describe_shell_execute_error(32).contains("DLL"));
        assert!(describe_shell_execute_error(999).contains("999"));
    }

    #[test]
    fn async_perspective_worker_writes_readable_png() {
        let dir = std::env::temp_dir().join("pixwit_perspective_async_test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.png");
        let mut img = RgbaImage::new(40, 30);
        for y in 0..30 {
            for x in 0..40 {
                img.put_pixel(x, y, Rgba([(x * 5) as u8, (y * 6) as u8, 120, 255]));
            }
        }
        image::DynamicImage::ImageRgba8(img).save(&src).unwrap();
        let quad = [
            Point { x: 2.0, y: 2.0 },
            Point { x: 37.0, y: 2.0 },
            Point { x: 37.0, y: 27.0 },
            Point { x: 2.0, y: 27.0 },
        ];
        let token = request_perspective_async(&src, quad);
        assert!(token.request_id > 0);
        let mut res = poll_perspective();
        for _ in 0..200 {
            res = poll_perspective();
            if res.ready || (!res.in_flight && res.result.is_some()) {
                break;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(!res.in_flight);
        let result = res.result.expect("perspective result");
        assert!(result.ok, "async warp failed: {}", result.message);
        let out = Path::new(&result.output_path);
        assert!(out.is_file());
        let decoded = image::open(out).expect("decode warped output");
        assert_eq!(decoded.width(), result.width);
        assert_eq!(decoded.height(), result.height);
        assert!(result.output_path.ends_with("_warp.png"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn warps_synthetic_quad_to_rectangle() {
        let w = 120u32;
        let h = 90u32;
        let mut img = RgbaImage::new(w, h);
        for y in 0..h {
            for x in 0..w {
                img.put_pixel(x, y, Rgba([(x * 2) as u8, (y * 2) as u8, 128, 255]));
            }
        }
        let quad = [
            Point { x: 20.0, y: 10.0 },
            Point { x: 95.0, y: 15.0 },
            Point { x: 100.0, y: 75.0 },
            Point { x: 15.0, y: 80.0 },
        ];
        let out = warp_perspective_image(&img, &quad).unwrap();
        assert!(out.width() >= 76 && out.height() >= 60);
        // Left region should stay darker than right region after rectification.
        let left = out.get_pixel(2, out.height() / 2)[0];
        let right = out.get_pixel(out.width() - 3, out.height() / 2)[0];
        assert!(right > left, "left={left} right={right}");
    }

    #[test]
    fn print_missing_file_reports_failure() {
        let res = print_image_file(Path::new("Z:/definitely-missing-pixwit-file.png"));
        assert!(!res.ok);
        assert!(!res.message.is_empty());
    }
}
