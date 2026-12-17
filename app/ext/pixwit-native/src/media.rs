//! Native Win32 BGRA pipe screen recorder + FFmpeg video trimmer / GIF exporter.

use chrono::Local;
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordStatusResult {
    pub ok: bool,
    pub recording: bool,
    pub paused: bool,
    pub elapsed_sec: u64,
    pub file_path: String,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoProbeResult {
    pub ok: bool,
    pub path: String,
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
    pub file_size: u64,
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaOpResult {
    pub ok: bool,
    pub output_path: String,
    pub elapsed_ms: f64,
    pub message: String,
}

struct ActiveRecorder {
    file_path: String,
    paused: Arc<AtomicBool>,
    stop_flag: Arc<AtomicBool>,
    started_at: Instant,
    worker: Option<JoinHandle<()>>,
}

static RECORDER: OnceLock<Mutex<Option<ActiveRecorder>>> = OnceLock::new();

fn recorder_slot() -> &'static Mutex<Option<ActiveRecorder>> {
    RECORDER.get_or_init(|| Mutex::new(None))
}

pub fn round_even_dim(val: i32, min_val: i32) -> i32 {
    let clamped = val.max(min_val);
    let even = clamped & !1;
    even.max(min_val)
}

pub fn videos_output_dir() -> PathBuf {
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        return PathBuf::from(profile).join("Videos").join("PixWit");
    }
    super::gallery::app_data_dir().join("Videos")
}

pub fn discover_tool(exe_name: &str) -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe()
        && let Some(parent) = exe.parent()
    {
        let p = parent.join(exe_name);
        if p.is_file() {
            return Some(p);
        }
    }
    let local_pixwit = super::gallery::app_data_dir().join(exe_name);
    if local_pixwit.is_file() {
        return Some(local_pixwit);
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join(exe_name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn configure_hidden(cmd: &mut Command) {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    #[cfg(not(windows))]
    let _ = cmd;
}

pub fn build_gif_filter(fps: u32, max_width: u32) -> String {
    let safe_fps = fps.clamp(5, 30);
    let safe_w = max_width.clamp(240, 1920);
    format!(
        "fps={safe_fps},scale='min({safe_w},iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer"
    )
}

pub fn build_cut_middle_filter(cut_start: f64, cut_end: f64) -> String {
    let cs = cut_start.max(0.0);
    let ce = cut_end.max(cs + 0.1);
    format!(
        "[0:v]trim=0:{cs:.3},setpts=PTS-STARTPTS[v0];[0:v]trim={ce:.3},setpts=PTS-STARTPTS[v1];[v0][v1]concat=n=2:v=1:a=0[vout]"
    )
}

#[cfg(windows)]
mod gdi_pipe {
    use std::ffi::c_void;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CreateCompatibleDC, CreateDIBSection,
        DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, HBITMAP, HDC, ReleaseDC, SRCCOPY,
        SelectObject,
    };

    pub struct GdiFrameGrabber {
        screen_dc: HDC,
        mem_dc: HDC,
        hbmp: HBITMAP,
        old_obj: *mut c_void,
        bits_ptr: *const u8,
        byte_len: usize,
        src_x: i32,
        src_y: i32,
        width: i32,
        height: i32,
    }

    impl GdiFrameGrabber {
        pub fn new(src_x: i32, src_y: i32, width: i32, height: i32) -> Result<Self, String> {
            unsafe {
                let screen_dc = GetDC(null_mut() as HWND);
                if screen_dc.is_null() {
                    return Err("GetDC failed".to_owned());
                }
                let mem_dc = CreateCompatibleDC(screen_dc);
                if mem_dc.is_null() {
                    ReleaseDC(null_mut() as HWND, screen_dc);
                    return Err("CreateCompatibleDC failed".to_owned());
                }

                let mut bmi: BITMAPINFO = std::mem::zeroed();
                bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
                bmi.bmiHeader.biWidth = width;
                // Negative biHeight requests top-down DIB rows directly matching ffmpeg rawvideo bgra.
                bmi.bmiHeader.biHeight = -height;
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = BI_RGB;

                let mut bits: *mut c_void = null_mut();
                let hbmp = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
                if hbmp.is_null() || bits.is_null() {
                    DeleteDC(mem_dc);
                    ReleaseDC(null_mut() as HWND, screen_dc);
                    return Err("CreateDIBSection failed".to_owned());
                }
                let old_obj = SelectObject(mem_dc, hbmp);
                let byte_len = (width as usize) * (height as usize) * 4;

                Ok(Self {
                    screen_dc,
                    mem_dc,
                    hbmp,
                    old_obj,
                    bits_ptr: bits.cast(),
                    byte_len,
                    src_x,
                    src_y,
                    width,
                    height,
                })
            }
        }

        pub fn grab_frame_into(&self, out: &mut Vec<u8>) -> bool {
            unsafe {
                if BitBlt(
                    self.mem_dc,
                    0,
                    0,
                    self.width,
                    self.height,
                    self.screen_dc,
                    self.src_x,
                    self.src_y,
                    SRCCOPY,
                ) == 0
                {
                    return false;
                }
                out.resize(self.byte_len, 0);
                let src = std::slice::from_raw_parts(self.bits_ptr, self.byte_len);
                out.copy_from_slice(src);
                true
            }
        }
    }

    impl Drop for GdiFrameGrabber {
        fn drop(&mut self) {
            unsafe {
                SelectObject(self.mem_dc, self.old_obj);
                DeleteObject(self.hbmp);
                DeleteDC(self.mem_dc);
                ReleaseDC(null_mut() as HWND, self.screen_dc);
            }
        }
    }
}

pub fn spawn_ffmpeg_raw_mp4(
    ffmpeg: &Path,
    width: i32,
    height: i32,
    fps: i32,
    out_path: &Path,
) -> Result<Child, String> {
    let mut cmd = Command::new(ffmpeg);
    configure_hidden(&mut cmd);
    cmd.args([
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgra",
        "-s",
        &format!("{width}x{height}"),
        "-r",
        &fps.to_string(),
        "-i",
        "pipe:0",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
    ])
    .arg(out_path)
    .stdin(Stdio::piped())
    .stdout(Stdio::null())
    .stderr(Stdio::null());

    cmd.spawn().map_err(|e| format!("启动 ffmpeg 录屏失败: {e}"))
}

pub fn start_recording(x: i32, y: i32, width: i32, height: i32, fps: i32) -> RecordStatusResult {
    let mut guard = match recorder_slot().lock() {
        Ok(g) => g,
        Err(_) => {
            return RecordStatusResult {
                ok: false,
                recording: false,
                paused: false,
                elapsed_sec: 0,
                file_path: String::new(),
                message: "录屏状态锁异常".to_owned(),
            };
        }
    };

    if guard.is_some() {
        return RecordStatusResult {
            ok: false,
            recording: true,
            paused: false,
            elapsed_sec: 0,
            file_path: String::new(),
            message: "已有录屏正在进行".to_owned(),
        };
    }

    let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
        return RecordStatusResult {
            ok: false,
            recording: false,
            paused: false,
            elapsed_sec: 0,
            file_path: String::new(),
            message: "未找到 ffmpeg.exe（请置于程序目录或 %LOCALAPPDATA%\\PixWit）".to_owned(),
        };
    };

    let out_dir = videos_output_dir();
    if let Err(e) = fs::create_dir_all(&out_dir) {
        return RecordStatusResult {
            ok: false,
            recording: false,
            paused: false,
            elapsed_sec: 0,
            file_path: String::new(),
            message: format!("创建视频目录失败: {e}"),
        };
    }

    let w = round_even_dim(width, 16);
    let h = round_even_dim(height, 16);
    let safe_fps = fps.clamp(10, 60);
    let out_path = out_dir.join(format!("rec_{}.mp4", Local::now().format("%Y%m%d_%H%M%S")));
    let out_str = out_path.to_string_lossy().into_owned();

    let mut child = match spawn_ffmpeg_raw_mp4(&ffmpeg, w, h, safe_fps, &out_path) {
        Ok(c) => c,
        Err(err) => {
            return RecordStatusResult {
                ok: false,
                recording: false,
                paused: false,
                elapsed_sec: 0,
                file_path: String::new(),
                message: err,
            };
        }
    };

    let paused = Arc::new(AtomicBool::new(false));
    let stop_flag = Arc::new(AtomicBool::new(false));
    let p_clone = Arc::clone(&paused);
    let s_clone = Arc::clone(&stop_flag);

    let worker = thread::spawn(move || {
        let mut stdin = child.stdin.take();
        #[cfg(windows)]
        {
            if let Ok(grabber) = gdi_pipe::GdiFrameGrabber::new(x, y, w, h) {
                let frame_interval = Duration::from_millis((1000 / safe_fps as u64).max(16));
                let mut frame_buf = Vec::with_capacity((w as usize) * (h as usize) * 4);
                while !s_clone.load(Ordering::Relaxed) {
                    let tick_t0 = Instant::now();
                    if !p_clone.load(Ordering::Relaxed)
                        && grabber.grab_frame_into(&mut frame_buf)
                        && let Some(ref mut pipe) = stdin
                        && pipe.write_all(&frame_buf).is_err()
                    {
                        break;
                    }
                    let spent = tick_t0.elapsed();
                    if spent < frame_interval {
                        thread::sleep(frame_interval - spent);
                    }
                }
            }
        }
        #[cfg(not(windows))]
        {
            while !s_clone.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(50));
            }
        }
        drop(stdin);
        let _ = child.wait();
    });

    *guard = Some(ActiveRecorder {
        file_path: out_str.clone(),
        paused,
        stop_flag,
        started_at: Instant::now(),
        worker: Some(worker),
    });

    RecordStatusResult {
        ok: true,
        recording: true,
        paused: false,
        elapsed_sec: 0,
        file_path: out_str,
        message: "正在录屏".to_owned(),
    }
}

pub fn toggle_pause_recording() -> RecordStatusResult {
    let guard = match recorder_slot().lock() {
        Ok(g) => g,
        Err(_) => {
            return RecordStatusResult {
                ok: false,
                recording: false,
                paused: false,
                elapsed_sec: 0,
                file_path: String::new(),
                message: "录屏状态锁异常".to_owned(),
            };
        }
    };
    let Some(rec) = guard.as_ref() else {
        return RecordStatusResult {
            ok: false,
            recording: false,
            paused: false,
            elapsed_sec: 0,
            file_path: String::new(),
            message: "当前未在录屏".to_owned(),
        };
    };
    let prev = rec.paused.load(Ordering::Relaxed);
    let next = !prev;
    rec.paused.store(next, Ordering::Relaxed);
    RecordStatusResult {
        ok: true,
        recording: true,
        paused: next,
        elapsed_sec: rec.started_at.elapsed().as_secs(),
        file_path: rec.file_path.clone(),
        message: if next { "已暂停录屏" } else { "已恢复录屏" }.to_owned(),
    }
}

pub fn get_recording_status() -> RecordStatusResult {
    let Ok(guard) = recorder_slot().lock() else {
        return RecordStatusResult {
            ok: false,
            recording: false,
            paused: false,
            elapsed_sec: 0,
            file_path: String::new(),
            message: "状态异常".to_owned(),
        };
    };
    let Some(rec) = guard.as_ref() else {
        return RecordStatusResult {
            ok: true,
            recording: false,
            paused: false,
            elapsed_sec: 0,
            file_path: String::new(),
            message: "空闲".to_owned(),
        };
    };
    RecordStatusResult {
        ok: true,
        recording: true,
        paused: rec.paused.load(Ordering::Relaxed),
        elapsed_sec: rec.started_at.elapsed().as_secs(),
        file_path: rec.file_path.clone(),
        message: "正在录屏".to_owned(),
    }
}

pub fn stop_recording() -> RecordStatusResult {
    let active = {
        let mut guard = match recorder_slot().lock() {
            Ok(g) => g,
            Err(_) => {
                return RecordStatusResult {
                    ok: false,
                    recording: false,
                    paused: false,
                    elapsed_sec: 0,
                    file_path: String::new(),
                    message: "录屏状态锁异常".to_owned(),
                };
            }
        };
        guard.take()
    };

    let Some(mut rec) = active else {
        return RecordStatusResult {
            ok: false,
            recording: false,
            paused: false,
            elapsed_sec: 0,
            file_path: String::new(),
            message: "当前未在录屏".to_owned(),
        };
    };

    rec.stop_flag.store(true, Ordering::Relaxed);
    if let Some(worker) = rec.worker.take() {
        let _ = worker.join();
    }

    RecordStatusResult {
        ok: true,
        recording: false,
        paused: false,
        elapsed_sec: rec.started_at.elapsed().as_secs(),
        file_path: rec.file_path,
        message: "录屏已保存".to_owned(),
    }
}

pub fn probe_video(path: &Path) -> VideoProbeResult {
    let path_str = path.to_string_lossy().into_owned();
    let Some(ffprobe) = discover_tool("ffprobe.exe") else {
        return VideoProbeResult {
            ok: false,
            path: path_str,
            duration_sec: 0.0,
            width: 0,
            height: 0,
            file_size: 0,
            error: Some("未找到 ffprobe.exe".to_owned()),
        };
    };

    let mut cmd = Command::new(ffprobe);
    configure_hidden(&mut cmd);
    cmd.args(["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path);

    let out = match cmd.output() {
        Ok(o) if o.status.success() => o,
        Ok(o) => {
            return VideoProbeResult {
                ok: false,
                path: path_str,
                duration_sec: 0.0,
                width: 0,
                height: 0,
                file_size: 0,
                error: Some(format!("ffprobe 解析失败: {:?}", o.status.code())),
            };
        }
        Err(e) => {
            return VideoProbeResult {
                ok: false,
                path: path_str,
                duration_sec: 0.0,
                width: 0,
                height: 0,
                file_size: 0,
                error: Some(format!("执行 ffprobe 失败: {e}")),
            };
        }
    };

    let v: serde_json::Value = match serde_json::from_slice(&out.stdout) {
        Ok(val) => val,
        Err(e) => {
            return VideoProbeResult {
                ok: false,
                path: path_str,
                duration_sec: 0.0,
                width: 0,
                height: 0,
                file_size: 0,
                error: Some(format!("JSON 解析失败: {e}")),
            };
        }
    };

    let duration_sec = v["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    let file_size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);

    let mut width = 0u32;
    let mut height = 0u32;
    if let Some(streams) = v["streams"].as_array() {
        for s in streams {
            if s["codec_type"].as_str() == Some("video") {
                width = s["width"].as_u64().unwrap_or(0) as u32;
                height = s["height"].as_u64().unwrap_or(0) as u32;
                break;
            }
        }
    }

    VideoProbeResult {
        ok: true,
        path: path_str,
        duration_sec,
        width,
        height,
        file_size,
        error: None,
    }
}

pub fn trim_video(
    input: &Path,
    start_sec: f64,
    end_sec: f64,
    cut_middle: bool,
    cut_start: f64,
    cut_end: f64,
) -> MediaOpResult {
    let t0 = Instant::now();
    let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
        return MediaOpResult {
            ok: false,
            output_path: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "未找到 ffmpeg.exe".to_owned(),
        };
    };

    let parent = input.parent().map(Path::to_path_buf).unwrap_or_else(videos_output_dir);
    let stem = input.file_stem().and_then(|s| s.to_str()).unwrap_or("video");
    let out_path = parent.join(format!("{stem}_trim_{}.mp4", Local::now().format("%H%M%S")));

    let mut cmd = Command::new(ffmpeg);
    configure_hidden(&mut cmd);

    if cut_middle {
        let filter = build_cut_middle_filter(cut_start, cut_end);
        cmd.arg("-y")
            .arg("-i")
            .arg(input)
            .args([
                "-filter_complex",
                &filter,
                "-map",
                "[vout]",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "21",
                "-pix_fmt",
                "yuv420p",
            ])
            .arg(&out_path);
    } else {
        let s = start_sec.max(0.0);
        cmd.arg("-y").args(["-ss", &format!("{s:.3}")]).arg("-i").arg(input);
        if end_sec > s + 0.05 {
            cmd.args(["-to", &format!("{end_sec:.3}")]);
        }
        cmd.args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p"])
            .arg(&out_path);
    }

    match cmd.output() {
        Ok(o) if o.status.success() => MediaOpResult {
            ok: true,
            output_path: out_path.to_string_lossy().into_owned(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "视频裁剪导出成功".to_owned(),
        },
        Ok(o) => MediaOpResult {
            ok: false,
            output_path: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: format!("裁剪失败: {}", String::from_utf8_lossy(&o.stderr).trim()),
        },
        Err(e) => MediaOpResult {
            ok: false,
            output_path: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: format!("启动裁剪进程失败: {e}"),
        },
    }
}

pub fn export_video_to_gif(
    input: &Path,
    start_sec: f64,
    end_sec: f64,
    fps: u32,
    max_width: u32,
) -> MediaOpResult {
    let t0 = Instant::now();
    let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
        return MediaOpResult {
            ok: false,
            output_path: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "未找到 ffmpeg.exe".to_owned(),
        };
    };

    let parent = input.parent().map(Path::to_path_buf).unwrap_or_else(videos_output_dir);
    let stem = input.file_stem().and_then(|s| s.to_str()).unwrap_or("video");
    let out_path = parent.join(format!("{stem}_{}.gif", Local::now().format("%H%M%S")));

    let mut cmd = Command::new(ffmpeg);
    configure_hidden(&mut cmd);
    let s = start_sec.max(0.0);
    cmd.arg("-y");
    if s > 0.0 {
        cmd.args(["-ss", &format!("{s:.3}")]);
    }
    if end_sec > s + 0.05 {
        cmd.args(["-to", &format!("{end_sec:.3}")]);
    }
    let filter = build_gif_filter(fps, max_width);
    cmd.arg("-i").arg(input).args(["-vf", &filter]).arg(&out_path);

    match cmd.output() {
        Ok(o) if o.status.success() => MediaOpResult {
            ok: true,
            output_path: out_path.to_string_lossy().into_owned(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "高清 GIF 导出成功".to_owned(),
        },
        Ok(o) => MediaOpResult {
            ok: false,
            output_path: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: format!("GIF 导出失败: {}", String::from_utf8_lossy(&o.stderr).trim()),
        },
        Err(e) => MediaOpResult {
            ok: false,
            output_path: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: format!("启动 GIF 导出进程失败: {e}"),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_even_dim_and_filter_builders() {
        assert_eq!(round_even_dim(101, 16), 100);
        assert_eq!(round_even_dim(5, 16), 16);

        let gif_filter = build_gif_filter(15, 640);
        assert!(gif_filter.contains("fps=15"));
        assert!(gif_filter.contains("palettegen=stats_mode=diff"));
        assert!(gif_filter.contains("paletteuse=dither=bayer"));

        let cut_filter = build_cut_middle_filter(1.5, 3.0);
        assert!(cut_filter.contains("trim=0:1.500"));
        assert!(cut_filter.contains("trim=3.000"));
        assert!(cut_filter.contains("concat=n=2:v=1:a=0"));
    }

    #[test]
    fn test_ffmpeg_pipe_probe_trim_and_gif_roundtrip() {
        let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
            return;
        };
        let Some(_ffprobe) = discover_tool("ffprobe.exe") else {
            return;
        };

        let base = std::env::temp_dir().join("pixwit_media_roundtrip_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let mp4_path = base.join("raw_test.mp4");

        let w = 64i32;
        let h = 48i32;
        let mut child = spawn_ffmpeg_raw_mp4(&ffmpeg, w, h, 10, &mp4_path).expect("spawn ffmpeg");
        {
            let mut stdin = child.stdin.take().expect("stdin piped");
            let frame = vec![160u8; (w * h * 4) as usize];
            for _ in 0..10 {
                stdin.write_all(&frame).expect("write bgra frame");
            }
        }
        let status = child.wait().expect("wait ffmpeg");
        assert!(status.success());

        let probe = probe_video(&mp4_path);
        assert!(probe.ok, "probe failed: {:?}", probe.error);
        assert_eq!((probe.width, probe.height), (64, 48));
        assert!(probe.duration_sec > 0.5);

        let trimmed = trim_video(&mp4_path, 0.1, 0.6, false, 0.0, 0.0);
        assert!(trimmed.ok, "trim failed: {}", trimmed.message);
        assert!(Path::new(&trimmed.output_path).is_file());

        let gif = export_video_to_gif(&mp4_path, 0.0, 0.5, 10, 64);
        assert!(gif.ok, "gif failed: {}", gif.message);
        let gif_bytes = fs::read(&gif.output_path).expect("read gif");
        assert!(gif_bytes.starts_with(b"GIF89a"));

        let _ = fs::remove_dir_all(&base);
    }
}
