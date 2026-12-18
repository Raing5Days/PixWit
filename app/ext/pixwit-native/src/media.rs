//! Native Win32 BGRA pipe screen recorder + FFmpeg video trimmer / GIF exporter.

use chrono::Local;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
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
    pub has_audio: bool,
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

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FramePreviewResult {
    pub ok: bool,
    pub time_sec: f64,
    pub data_url: String,
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilmstripFrame {
    pub time_sec: f64,
    pub data_url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilmstripResult {
    pub ok: bool,
    pub frames: Vec<FilmstripFrame>,
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncRequestToken {
    pub request_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncFramePreviewResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub ok: bool,
    pub time_sec: f64,
    pub data_url: String,
    pub error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncFilmstripResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub ok: bool,
    pub frames: Vec<FilmstripFrame>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub input_path: String,
    pub format: String,
    pub mode: String,
    pub start_sec: f64,
    pub end_sec: f64,
    pub cut_start: f64,
    pub cut_end: f64,
    #[serde(default = "default_export_fps")]
    pub fps: u32,
    #[serde(default = "default_export_width")]
    pub max_width: u32,
    #[serde(default = "default_mp4_crf")]
    pub mp4_crf: u32,
    #[serde(default = "default_keep_audio")]
    pub keep_audio: bool,
    #[serde(default)]
    pub output_dir: String,
    #[serde(default)]
    pub output_name: String,
    #[serde(default = "default_conflict_policy")]
    pub conflict_policy: String,
}

fn default_export_fps() -> u32 {
    15
}
fn default_export_width() -> u32 {
    640
}
fn default_mp4_crf() -> u32 {
    21
}
fn default_keep_audio() -> bool {
    true
}
fn default_conflict_policy() -> String {
    "rename".to_owned()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportJobStatus {
    pub ok: bool,
    pub active: bool,
    pub job_id: u64,
    pub stage: String,
    pub progress: f64,
    pub eta_sec: f64,
    pub elapsed_ms: f64,
    pub output_path: String,
    pub output_size: u64,
    pub output_duration_sec: f64,
    pub format: String,
    pub message: String,
}

impl Default for ExportJobStatus {
    fn default() -> Self {
        Self {
            ok: true,
            active: false,
            job_id: 0,
            stage: "idle".to_owned(),
            progress: 0.0,
            eta_sec: 0.0,
            elapsed_ms: 0.0,
            output_path: String::new(),
            output_size: 0,
            output_duration_sec: 0.0,
            format: String::new(),
            message: "就绪".to_owned(),
        }
    }
}

struct ExportController {
    status: Arc<Mutex<ExportJobStatus>>,
    cancel_flag: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
}

static EXPORT_CTRL: OnceLock<ExportController> = OnceLock::new();
static NEXT_JOB_ID: AtomicU64 = AtomicU64::new(1);

fn export_ctrl() -> &'static ExportController {
    EXPORT_CTRL.get_or_init(|| ExportController {
        status: Arc::new(Mutex::new(ExportJobStatus::default())),
        cancel_flag: Arc::new(AtomicBool::new(false)),
        child: Arc::new(Mutex::new(None)),
    })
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

pub fn build_cut_middle_audio_filter(cut_start: f64, cut_end: f64) -> String {
    let cs = cut_start.max(0.0);
    let ce = cut_end.max(cs + 0.1);
    format!(
        "[0:v]trim=0:{cs:.3},setpts=PTS-STARTPTS[v0];[0:a]atrim=0:{cs:.3},asetpts=PTS-STARTPTS[a0];[0:v]trim={ce:.3},setpts=PTS-STARTPTS[v1];[0:a]atrim={ce:.3},asetpts=PTS-STARTPTS[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]"
    )
}

pub fn build_cut_middle_gif_filter(cut_start: f64, cut_end: f64, fps: u32, max_width: u32) -> String {
    let cs = cut_start.max(0.0);
    let ce = cut_end.max(cs + 0.1);
    let safe_fps = fps.clamp(5, 30);
    let safe_w = max_width.clamp(240, 1920);
    format!(
        "[0:v]trim=0:{cs:.3},setpts=PTS-STARTPTS[v0];[0:v]trim={ce:.3},setpts=PTS-STARTPTS[v1];[v0][v1]concat=n=2:v=1:a=0,fps={safe_fps},scale='min({safe_w},iw)':-2:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer[gout]"
    )
}

pub fn validate_export_range(
    mode: &str,
    start_sec: f64,
    end_sec: f64,
    cut_start: f64,
    cut_end: f64,
    duration_sec: f64,
) -> Result<f64, String> {
    if !duration_sec.is_finite() || duration_sec <= 0.05 {
        return Err("视频总时长无效或过短".to_owned());
    }
    if mode == "cut_middle" {
        if !cut_start.is_finite() || !cut_end.is_finite() {
            return Err("删段起止时间必须是有效数字".to_owned());
        }
        if cut_start <= 0.05 {
            return Err("删段起点需大于 0.05 秒，以保留前段内容".to_owned());
        }
        if cut_end >= duration_sec - 0.05 {
            return Err("删段终点需早于视频结尾 0.05 秒，以保留后段内容".to_owned());
        }
        if cut_end <= cut_start + 0.1 {
            return Err("中间删除片段时长至少 0.1 秒".to_owned());
        }
        Ok((duration_sec - (cut_end - cut_start)).max(0.1))
    } else {
        if !start_sec.is_finite() || !end_sec.is_finite() {
            return Err("起止时间必须是有效数字".to_owned());
        }
        if start_sec < 0.0 {
            return Err("起点时间不能小于 0 秒".to_owned());
        }
        if end_sec > duration_sec + 0.05 {
            return Err(format!("终点时间不能超过视频总时长（{duration_sec:.2}s）"));
        }
        let clamped_end = end_sec.min(duration_sec);
        if clamped_end <= start_sec + 0.05 {
            return Err("终点时间必须晚于起点至少 0.05 秒".to_owned());
        }
        Ok((clamped_end - start_sec).max(0.05))
    }
}

pub fn resolve_output_path(
    input: &Path,
    output_dir: &str,
    output_name: &str,
    ext: &str,
    conflict_policy: &str,
) -> Result<PathBuf, String> {
    let dir = if output_dir.trim().is_empty() {
        input.parent().map(Path::to_path_buf).unwrap_or_else(videos_output_dir)
    } else {
        PathBuf::from(output_dir.trim())
    };
    fs::create_dir_all(&dir).map_err(|e| format!("创建输出目录失败: {e}"))?;

    let fallback_stem = input.file_stem().and_then(|s| s.to_str()).unwrap_or("video");
    let raw_name = output_name.trim();
    let base = if raw_name.is_empty() {
        format!("{fallback_stem}_clip_{}", Local::now().format("%H%M%S"))
    } else {
        let stripped = raw_name
            .strip_suffix(&format!(".{ext}"))
            .or_else(|| raw_name.strip_suffix(&format!(".{}", ext.to_ascii_uppercase())))
            .unwrap_or(raw_name);
        let sanitized: String = stripped
            .chars()
            .map(|c| {
                if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        let trimmed = sanitized.trim();
        if trimmed.is_empty() {
            format!("{fallback_stem}_clip")
        } else {
            trimmed.to_owned()
        }
    };

    let candidate = dir.join(format!("{base}.{ext}"));
    if conflict_policy == "overwrite" || !candidate.exists() {
        return Ok(candidate);
    }
    for idx in 1..10000 {
        let alt = dir.join(format!("{base}_{idx}.{ext}"));
        if !alt.exists() {
            return Ok(alt);
        }
    }
    Err("输出目录下重名文件过多，请更换文件名".to_owned())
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
            has_audio: false,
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
                has_audio: false,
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
                has_audio: false,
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
                has_audio: false,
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
    let mut has_audio = false;
    if let Some(streams) = v["streams"].as_array() {
        for s in streams {
            match s["codec_type"].as_str() {
                Some("video") if width == 0 => {
                    width = s["width"].as_u64().unwrap_or(0) as u32;
                    height = s["height"].as_u64().unwrap_or(0) as u32;
                }
                Some("audio") => {
                    has_audio = true;
                }
                _ => {}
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
        has_audio,
        error: None,
    }
}

static NEXT_FRAME_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn extract_video_frame(input: &Path, time_sec: f64, max_width: u32) -> FramePreviewResult {
    let safe_t = time_sec.max(0.0);
    let safe_w = max_width.clamp(120, 1280);
    let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
        return FramePreviewResult {
            ok: false,
            time_sec: safe_t,
            data_url: String::new(),
            error: Some("未找到 ffmpeg.exe".to_owned()),
        };
    };

    let seq = NEXT_FRAME_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_jpg = std::env::temp_dir().join(format!("pixwit_frame_{}_{}.jpg", std::process::id(), seq));

    let mut cmd = Command::new(ffmpeg);
    configure_hidden(&mut cmd);
    cmd.arg("-y")
        .args(["-loglevel", "error"])
        .args(["-ss", &format!("{safe_t:.3}")])
        .arg("-i")
        .arg(input)
        .args([
            "-frames:v",
            "1",
            "-vf",
            &format!("scale='min({safe_w},iw)':-2,format=yuvj420p"),
            "-f",
            "image2",
            "-update",
            "1",
            "-vcodec",
            "mjpeg",
            "-q:v",
            "4",
        ])
        .arg(&tmp_jpg)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let out = cmd.output();
    let res = match out {
        Ok(o) if o.status.success() && tmp_jpg.is_file() => match fs::read(&tmp_jpg) {
            Ok(bytes) if !bytes.is_empty() => FramePreviewResult {
                ok: true,
                time_sec: safe_t,
                data_url: format!("data:image/jpeg;base64,{}", crate::base64_encode(&bytes)),
                error: None,
            },
            _ => FramePreviewResult {
                ok: false,
                time_sec: safe_t,
                data_url: String::new(),
                error: Some("无法读取预览帧文件".to_owned()),
            },
        },
        Ok(o) => {
            let err_msg = String::from_utf8_lossy(&o.stderr).trim().to_owned();
            FramePreviewResult {
                ok: false,
                time_sec: safe_t,
                data_url: String::new(),
                error: Some(if err_msg.is_empty() {
                    "无法解码该时间点画面".to_owned()
                } else {
                    err_msg
                }),
            }
        }
        Err(e) => FramePreviewResult {
            ok: false,
            time_sec: safe_t,
            data_url: String::new(),
            error: Some(format!("抽帧失败: {e}")),
        },
    };
    let _ = fs::remove_file(&tmp_jpg);
    res
}

pub fn extract_video_filmstrip(input: &Path, duration_sec: f64, count: u32) -> FilmstripResult {
    let n = count.clamp(4, 10);
    let dur = duration_sec.max(0.2);
    if discover_tool("ffmpeg.exe").is_none() {
        return FilmstripResult {
            ok: false,
            frames: Vec::new(),
            error: Some("未找到 ffmpeg.exe".to_owned()),
        };
    }

    let mut frames = Vec::with_capacity(n as usize);
    for i in 0..n {
        let t = ((i as f64) + 0.5) / (n as f64) * dur;
        let res = extract_video_frame(input, t, 160);
        if res.ok && !res.data_url.is_empty() {
            frames.push(FilmstripFrame {
                time_sec: res.time_sec,
                data_url: res.data_url,
            });
        }
    }

    if frames.is_empty() {
        FilmstripResult {
            ok: false,
            frames,
            error: Some("无法提取时间轴缩略图".to_owned()),
        }
    } else {
        FilmstripResult {
            ok: true,
            frames,
            error: None,
        }
    }
}

struct PreviewWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf, f64, u32)>,
    latest_done: Option<AsyncFramePreviewResult>,
}

struct PreviewWorker {
    pair: Arc<(Mutex<PreviewWorkerState>, Condvar)>,
}

static PREVIEW_WORKER: OnceLock<PreviewWorker> = OnceLock::new();

fn preview_worker() -> &'static PreviewWorker {
    PREVIEW_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(PreviewWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        thread::spawn(move || {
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
                if let Some((req_id, path, time_sec, max_width)) = task {
                    let res = extract_video_frame(&path, time_sec, max_width);
                    if let Ok(mut st) = lock.lock() {
                        st.busy = st.pending.is_some();
                        let should_store = st
                            .latest_done
                            .as_ref()
                            .is_none_or(|prev| req_id >= prev.request_id);
                        if should_store {
                            st.latest_done = Some(AsyncFramePreviewResult {
                                ready: req_id >= st.latest_seq && !st.busy,
                                in_flight: st.busy || req_id < st.latest_seq,
                                request_id: req_id,
                                ok: res.ok,
                                time_sec: res.time_sec,
                                data_url: res.data_url,
                                error: res.error,
                            });
                        }
                    }
                }
            }
        });
        PreviewWorker { pair }
    })
}

pub fn request_video_preview_async(input: &Path, time_sec: f64, max_width: u32) -> AsyncRequestToken {
    let worker = preview_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return AsyncRequestToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, input.to_path_buf(), time_sec, max_width));
    cvar.notify_one();
    AsyncRequestToken { request_id: seq }
}

pub fn poll_video_preview() -> AsyncFramePreviewResult {
    let worker = preview_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncFramePreviewResult {
            ready: false,
            in_flight: false,
            request_id: 0,
            ok: false,
            time_sec: 0.0,
            data_url: String::new(),
            error: Some("预览工作线程锁异常".to_owned()),
        };
    };
    let in_flight = st.busy || st.pending.is_some();
    if let Some(ref done) = st.latest_done {
        let mut out = done.clone();
        out.in_flight = in_flight || out.request_id < st.latest_seq;
        out.ready = out.request_id >= st.latest_seq && !in_flight;
        out
    } else {
        AsyncFramePreviewResult {
            ready: false,
            in_flight,
            request_id: 0,
            ok: false,
            time_sec: 0.0,
            data_url: String::new(),
            error: None,
        }
    }
}

struct FilmstripWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf, f64, u32)>,
    latest_done: Option<AsyncFilmstripResult>,
}

struct FilmstripWorker {
    pair: Arc<(Mutex<FilmstripWorkerState>, Condvar)>,
}

static FILMSTRIP_WORKER: OnceLock<FilmstripWorker> = OnceLock::new();

fn filmstrip_worker() -> &'static FilmstripWorker {
    FILMSTRIP_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(FilmstripWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        thread::spawn(move || {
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
                if let Some((req_id, path, duration_sec, count)) = task {
                    let res = extract_video_filmstrip(&path, duration_sec, count);
                    if let Ok(mut st) = lock.lock() {
                        st.busy = st.pending.is_some();
                        let should_store = st
                            .latest_done
                            .as_ref()
                            .is_none_or(|prev| req_id >= prev.request_id);
                        if should_store {
                            st.latest_done = Some(AsyncFilmstripResult {
                                ready: req_id >= st.latest_seq && !st.busy,
                                in_flight: st.busy || req_id < st.latest_seq,
                                request_id: req_id,
                                ok: res.ok,
                                frames: res.frames,
                                error: res.error,
                            });
                        }
                    }
                }
            }
        });
        FilmstripWorker { pair }
    })
}

pub fn request_video_filmstrip_async(
    input: &Path,
    duration_sec: f64,
    count: u32,
) -> AsyncRequestToken {
    let worker = filmstrip_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return AsyncRequestToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, input.to_path_buf(), duration_sec, count));
    cvar.notify_one();
    AsyncRequestToken { request_id: seq }
}

pub fn poll_video_filmstrip() -> AsyncFilmstripResult {
    let worker = filmstrip_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncFilmstripResult {
            ready: false,
            in_flight: false,
            request_id: 0,
            ok: false,
            frames: Vec::new(),
            error: Some("缩略图工作线程锁异常".to_owned()),
        };
    };
    let in_flight = st.busy || st.pending.is_some();
    if let Some(ref done) = st.latest_done {
        let mut out = done.clone();
        out.in_flight = in_flight || out.request_id < st.latest_seq;
        out.ready = out.request_id >= st.latest_seq && !in_flight;
        out
    } else {
        AsyncFilmstripResult {
            ready: false,
            in_flight,
            request_id: 0,
            ok: false,
            frames: Vec::new(),
            error: None,
        }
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

fn spawn_export_ffmpeg(
    ffmpeg: &Path,
    req: &ExportRequest,
    out_path: &Path,
    has_audio: bool,
) -> Result<Child, String> {
    let input = Path::new(req.input_path.trim());
    let mut cmd = Command::new(ffmpeg);
    configure_hidden(&mut cmd);
    cmd.arg("-y").args(["-progress", "pipe:1", "-nostats", "-loglevel", "error"]);

    let crf_str = req.mp4_crf.clamp(16, 32).to_string();
    let is_gif = req.format.eq_ignore_ascii_case("gif");
    let is_cut_middle = req.mode == "cut_middle";

    if is_cut_middle {
        if is_gif {
            let filter = build_cut_middle_gif_filter(req.cut_start, req.cut_end, req.fps, req.max_width);
            cmd.arg("-i")
                .arg(input)
                .args(["-filter_complex", &filter, "-map", "[gout]"])
                .arg(out_path);
        } else if req.keep_audio && has_audio {
            let filter = build_cut_middle_audio_filter(req.cut_start, req.cut_end);
            cmd.arg("-i")
                .arg(input)
                .args([
                    "-filter_complex",
                    &filter,
                    "-map",
                    "[vout]",
                    "-map",
                    "[aout]",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-crf",
                    &crf_str,
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "aac",
                ])
                .arg(out_path);
        } else {
            let filter = build_cut_middle_filter(req.cut_start, req.cut_end);
            cmd.arg("-i")
                .arg(input)
                .args([
                    "-filter_complex",
                    &filter,
                    "-map",
                    "[vout]",
                    "-an",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-crf",
                    &crf_str,
                    "-pix_fmt",
                    "yuv420p",
                ])
                .arg(out_path);
        }
    } else {
        let s = req.start_sec.max(0.0);
        let dur = (req.end_sec - s).max(0.05);
        if s > 0.0 {
            cmd.args(["-ss", &format!("{s:.3}")]);
        }
        cmd.arg("-i").arg(input).args(["-t", &format!("{dur:.3}")]);
        if is_gif {
            let filter = build_gif_filter(req.fps, req.max_width);
            cmd.args(["-vf", &filter]).arg(out_path);
        } else {
            cmd.args([
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                &crf_str,
                "-pix_fmt",
                "yuv420p",
            ]);
            if req.keep_audio && has_audio {
                cmd.args(["-c:a", "aac"]);
            } else {
                cmd.arg("-an");
            }
            cmd.arg(out_path);
        }
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    cmd.spawn().map_err(|e| format!("启动导出进程失败: {e}"))
}

pub fn start_media_export(req: ExportRequest) -> ExportJobStatus {
    let ctrl = export_ctrl();
    {
        if let Ok(st) = ctrl.status.lock()
            && st.active
        {
            return st.clone();
        }
    }

    let format = if req.format.eq_ignore_ascii_case("gif") {
        "gif".to_owned()
    } else {
        "mp4".to_owned()
    };

    let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
        return ExportJobStatus {
            ok: false,
            stage: "failed".to_owned(),
            format,
            message: "未找到 ffmpeg.exe（请确认依赖目录）".to_owned(),
            ..Default::default()
        };
    };

    let input = Path::new(req.input_path.trim());
    let probe = probe_video(input);
    if !probe.ok {
        return ExportJobStatus {
            ok: false,
            stage: "failed".to_owned(),
            format,
            message: probe.error.unwrap_or_else(|| "无法读取源视频信息".to_owned()),
            ..Default::default()
        };
    }

    let expected_dur = match validate_export_range(
        &req.mode,
        req.start_sec,
        req.end_sec,
        req.cut_start,
        req.cut_end,
        probe.duration_sec,
    ) {
        Ok(d) => d,
        Err(msg) => {
            return ExportJobStatus {
                ok: false,
                stage: "failed".to_owned(),
                format,
                message: msg,
                ..Default::default()
            };
        }
    };

    let out_path = match resolve_output_path(
        input,
        &req.output_dir,
        &req.output_name,
        &format,
        &req.conflict_policy,
    ) {
        Ok(p) => p,
        Err(msg) => {
            return ExportJobStatus {
                ok: false,
                stage: "failed".to_owned(),
                format,
                message: msg,
                ..Default::default()
            };
        }
    };

    let job_id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
    ctrl.cancel_flag.store(false, Ordering::SeqCst);

    let initial = ExportJobStatus {
        ok: true,
        active: true,
        job_id,
        stage: "preparing".to_owned(),
        progress: 0.02,
        eta_sec: 0.0,
        elapsed_ms: 0.0,
        output_path: out_path.to_string_lossy().into_owned(),
        output_size: 0,
        output_duration_sec: expected_dur,
        format: format.clone(),
        message: if format == "gif" {
            "正在准备生成高质量 GIF...".to_owned()
        } else {
            "正在准备裁剪并导出 MP4...".to_owned()
        },
    };
    if let Ok(mut st) = ctrl.status.lock() {
        *st = initial.clone();
    }

    let child = match spawn_export_ffmpeg(&ffmpeg, &req, &out_path, probe.has_audio) {
        Ok(c) => c,
        Err(err) => {
            let fail = ExportJobStatus {
                ok: false,
                active: false,
                job_id,
                stage: "failed".to_owned(),
                progress: 0.0,
                eta_sec: 0.0,
                elapsed_ms: 0.0,
                output_path: String::new(),
                output_size: 0,
                output_duration_sec: 0.0,
                format,
                message: err,
            };
            if let Ok(mut st) = ctrl.status.lock() {
                *st = fail.clone();
            }
            return fail;
        }
    };

    let mut child = child;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    if let Ok(mut cslot) = ctrl.child.lock() {
        *cslot = Some(child);
    }

    let status_arc = Arc::clone(&ctrl.status);
    let cancel_arc = Arc::clone(&ctrl.cancel_flag);
    let child_arc = Arc::clone(&ctrl.child);
    let out_clone = out_path.clone();
    let fmt_clone = format.clone();

    thread::spawn(move || {
        let t0 = Instant::now();

        let status_reader = Arc::clone(&status_arc);
        let progress_handle = stdout.map(|out| {
            thread::spawn(move || {
                let reader = BufReader::new(out);
                for line in reader.lines().map_while(Result::ok) {
                    if let Some(us_str) = line.strip_prefix("out_time_us=")
                        && let Ok(us) = us_str.trim().parse::<f64>()
                    {
                        let encoded_sec = (us / 1_000_000.0).max(0.0);
                        let p = (encoded_sec / expected_dur).clamp(0.02, 0.98);
                        let elapsed = t0.elapsed().as_secs_f64();
                        let eta = if p > 0.03 {
                            (elapsed * (1.0 - p) / p).max(0.0)
                        } else {
                            0.0
                        };
                        if let Ok(mut st) = status_reader.lock() {
                            st.stage = "encoding".to_owned();
                            st.progress = p;
                            st.eta_sec = eta;
                            st.elapsed_ms = elapsed * 1000.0;
                            st.message = format!("正在导出（{}%）", (p * 100.0).round() as i32);
                        }
                    } else if line.trim() == "progress=end"
                        && let Ok(mut st) = status_reader.lock()
                    {
                        st.stage = "writing".to_owned();
                        st.progress = 0.99;
                        st.eta_sec = 0.0;
                        st.elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
                        st.message = "正在封装写入文件...".to_owned();
                    }
                }
            })
        });

        let stderr_handle = stderr.map(|err_io| {
            thread::spawn(move || {
                let mut buf = String::new();
                let mut reader = BufReader::new(err_io);
                let _ = std::io::Read::read_to_string(&mut reader, &mut buf);
                buf
            })
        });

        let mut exit_success = false;
        loop {
            if cancel_arc.load(Ordering::SeqCst) {
                if let Ok(mut cg) = child_arc.lock()
                    && let Some(ref mut ch) = *cg
                {
                    let _ = ch.kill();
                    let _ = ch.wait();
                }
                break;
            }
            let done_status = {
                let Ok(mut cg) = child_arc.lock() else {
                    break;
                };
                if let Some(ref mut ch) = *cg {
                    match ch.try_wait() {
                        Ok(Some(status)) => Some(status.success()),
                        Ok(None) => None,
                        Err(_) => Some(false),
                    }
                } else {
                    Some(false)
                }
            };
            if let Some(ok) = done_status {
                exit_success = ok;
                break;
            }
            if let Ok(mut st) = status_arc.lock() {
                st.elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
            }
            thread::sleep(Duration::from_millis(60));
        }

        if let Ok(mut cg) = child_arc.lock() {
            *cg = None;
        }
        if let Some(h) = progress_handle {
            let _ = h.join();
        }
        let stderr_text = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();

        let was_cancelled = cancel_arc.load(Ordering::SeqCst);
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

        if was_cancelled {
            let _ = fs::remove_file(&out_clone);
            if let Ok(mut st) = status_arc.lock() {
                st.ok = false;
                st.active = false;
                st.stage = "cancelled".to_owned();
                st.progress = 0.0;
                st.eta_sec = 0.0;
                st.elapsed_ms = elapsed_ms;
                st.output_path = String::new();
                st.output_size = 0;
                st.message = "已取消导出并清理临时文件".to_owned();
            }
            return;
        }

        if exit_success && out_clone.is_file() {
            let actual_size = fs::metadata(&out_clone).map(|m| m.len()).unwrap_or(0);
            let actual_dur = {
                let p = probe_video(&out_clone);
                if p.ok && p.duration_sec > 0.0 {
                    p.duration_sec
                } else {
                    expected_dur
                }
            };
            if let Ok(mut st) = status_arc.lock() {
                st.ok = true;
                st.active = false;
                st.stage = "completed".to_owned();
                st.progress = 1.0;
                st.eta_sec = 0.0;
                st.elapsed_ms = elapsed_ms;
                st.output_path = out_clone.to_string_lossy().into_owned();
                st.output_size = actual_size;
                st.output_duration_sec = actual_dur;
                st.message = if fmt_clone == "gif" {
                    format!("GIF 导出成功（{}ms）", elapsed_ms.round() as i64)
                } else {
                    format!("MP4 导出成功（{}ms）", elapsed_ms.round() as i64)
                };
            }
        } else {
            let _ = fs::remove_file(&out_clone);
            let err_tail = stderr_text.trim();
            if let Ok(mut st) = status_arc.lock() {
                st.ok = false;
                st.active = false;
                st.stage = "failed".to_owned();
                st.progress = 0.0;
                st.eta_sec = 0.0;
                st.elapsed_ms = elapsed_ms;
                st.output_path = String::new();
                st.output_size = 0;
                st.message = if err_tail.is_empty() {
                    "导出失败，请检查时间范围与源文件".to_owned()
                } else {
                    format!("导出失败: {err_tail}")
                };
            }
        }
    });

    initial
}

pub fn get_media_export_status() -> ExportJobStatus {
    export_ctrl()
        .status
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

pub fn cancel_media_export() -> ExportJobStatus {
    let ctrl = export_ctrl();
    ctrl.cancel_flag.store(true, Ordering::SeqCst);
    if let Ok(mut cg) = ctrl.child.lock()
        && let Some(ref mut ch) = *cg
    {
        let _ = ch.kill();
    }
    get_media_export_status()
}

pub fn open_file_in_os(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return false;
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd");
        configure_hidden(&mut cmd);
        return cmd.args(["/C", "start", "", trimmed]).spawn().is_ok();
    }
    #[cfg(not(windows))]
    {
        let _ = trimmed;
        false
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

        let cut_gif = build_cut_middle_gif_filter(1.5, 3.0, 12, 480);
        assert!(cut_gif.contains("trim=0:1.500"));
        assert!(cut_gif.contains("fps=12"));
        assert!(cut_gif.contains("[gout]"));
    }

    #[test]
    fn test_validate_export_range_and_output_path_conflicts() {
        assert!(validate_export_range("keep", -0.1, 2.0, 0.0, 0.0, 5.0).is_err());
        assert!(validate_export_range("keep", 1.0, 5.5, 0.0, 0.0, 5.0).is_err());
        assert!(validate_export_range("keep", 3.0, 2.0, 0.0, 0.0, 5.0).is_err());
        let d_keep = validate_export_range("keep", 1.0, 3.5, 0.0, 0.0, 5.0).unwrap();
        assert!((d_keep - 2.5).abs() < 1e-6);

        assert!(validate_export_range("cut_middle", 0.0, 5.0, 0.0, 2.0, 5.0).is_err());
        assert!(validate_export_range("cut_middle", 0.0, 5.0, 1.0, 5.0, 5.0).is_err());
        let d_cut = validate_export_range("cut_middle", 0.0, 5.0, 1.5, 3.0, 5.0).unwrap();
        assert!((d_cut - 3.5).abs() < 1e-6);

        let dir = std::env::temp_dir().join("pixwit_media_path_conflict_test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("demo.mp4");
        fs::write(&dir.join("clip_out.mp4"), b"existing").unwrap();

        let renamed = resolve_output_path(
            &src,
            &dir.to_string_lossy(),
            "clip_out.mp4",
            "mp4",
            "rename",
        )
        .unwrap();
        assert!(renamed.ends_with("clip_out_1.mp4"));

        let overwritten = resolve_output_path(
            &src,
            &dir.to_string_lossy(),
            "clip_out",
            "mp4",
            "overwrite",
        )
        .unwrap();
        assert!(overwritten.ends_with("clip_out.mp4"));

        let _ = fs::remove_dir_all(&dir);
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
        let mut child = spawn_ffmpeg_raw_mp4(&ffmpeg, w, h, 20, &mp4_path).expect("spawn ffmpeg");
        {
            let mut stdin = child.stdin.take().expect("stdin piped");
            let frame = vec![160u8; (w * h * 4) as usize];
            for _ in 0..40 {
                stdin.write_all(&frame).expect("write bgra frame");
            }
        }
        let status = child.wait().expect("wait ffmpeg");
        assert!(status.success());

        let probe = probe_video(&mp4_path);
        assert!(probe.ok, "probe failed: {:?}", probe.error);
        assert_eq!((probe.width, probe.height), (64, 48));
        assert!(probe.duration_sec > 1.5);

        let frame_prev = extract_video_frame(&mp4_path, 0.5, 320);
        assert!(frame_prev.ok, "frame_prev failed: {:?}", frame_prev.error);
        assert!(frame_prev.data_url.starts_with("data:image/jpeg;base64,"));

        let strip = extract_video_filmstrip(&mp4_path, probe.duration_sec, 4);
        assert!(strip.ok);
        assert_eq!(strip.frames.len(), 4);

        // Verify MP4 and GIF cut-middle exports preserve matching trimmed durations
        let wait_job = |req: ExportRequest| -> ExportJobStatus {
            let st0 = start_media_export(req);
            assert!(st0.ok, "start failed: {}", st0.message);
            for _ in 0..200 {
                let st = get_media_export_status();
                if !st.active {
                    return st;
                }
                thread::sleep(Duration::from_millis(50));
            }
            panic!("export timed out");
        };

        let mp4_cut = wait_job(ExportRequest {
            input_path: mp4_path.to_string_lossy().into_owned(),
            format: "mp4".to_owned(),
            mode: "cut_middle".to_owned(),
            start_sec: 0.0,
            end_sec: probe.duration_sec,
            cut_start: 0.5,
            cut_end: 1.0,
            fps: 10,
            max_width: 64,
            mp4_crf: 21,
            keep_audio: false,
            output_dir: base.to_string_lossy().into_owned(),
            output_name: "cut_check".to_owned(),
            conflict_policy: "overwrite".to_owned(),
        });
        assert!(mp4_cut.ok, "mp4 cut failed: {}", mp4_cut.message);

        let gif_cut = wait_job(ExportRequest {
            input_path: mp4_path.to_string_lossy().into_owned(),
            format: "gif".to_owned(),
            mode: "cut_middle".to_owned(),
            start_sec: 0.0,
            end_sec: probe.duration_sec,
            cut_start: 0.5,
            cut_end: 1.0,
            fps: 10,
            max_width: 64,
            mp4_crf: 21,
            keep_audio: false,
            output_dir: base.to_string_lossy().into_owned(),
            output_name: "cut_check".to_owned(),
            conflict_policy: "overwrite".to_owned(),
        });
        assert!(gif_cut.ok, "gif cut failed: {}", gif_cut.message);
        let gif_bytes = fs::read(&gif_cut.output_path).expect("read gif");
        assert!(gif_bytes.starts_with(b"GIF89a"));
        assert!((mp4_cut.output_duration_sec - gif_cut.output_duration_sec).abs() < 0.35);

        let _ = fs::remove_dir_all(&base);
    }
}
