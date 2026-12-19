//! Perspective rectification: maps a user-selected convex quadrilateral in the
//! source image to a rectangular output via a projective homography, plus
//! Windows shell printing helpers.

use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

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
    let w = src_w as f64;
    let h = src_h as f64;
    for p in corners {
        if !p.x.is_finite() || !p.y.is_finite() {
            return Err("角点坐标不是有效数字".to_owned());
        }
        if p.x < -1.0 || p.y < -1.0 || p.x > w + 1.0 || p.y > h + 1.0 {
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
    if let Err(e) = fs::write(&out_path, &bytes) {
        return PerspectiveResult {
            ok: false,
            output_path: String::new(),
            width: w,
            height: h,
            message: format!("写入透视校正文件失败: {e}"),
        };
    }
    PerspectiveResult {
        ok: true,
        output_path: out_path.to_string_lossy().into_owned(),
        width: w,
        height: h,
        message: format!("透视校正已保存：{w}×{h}（{} KB）", (bytes.len() / 1024).max(1)),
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
        let verb: Vec<u16> = "print\0".encode_utf16().collect();
        let file: Vec<u16> = trimmed.encode_utf16().chain(Some(0)).collect();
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
                message: "已调用系统打印处理程序".to_owned(),
            };
        }
        return PrintResult {
            ok: false,
            message: format!("系统打印调用失败（ShellExecuteW code={}）", result as usize),
        };
    }
    #[cfg(not(windows))]
    PrintResult {
        ok: false,
        message: "当前平台不支持 Windows 打印".to_owned(),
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
