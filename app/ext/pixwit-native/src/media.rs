//! Native Win32 BGRA pipe screen recorder + FFmpeg video trimmer / GIF exporter.

use chrono::Local;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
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
    pub capture_mode: String,
    pub encoder: String,
    pub audio: String,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordFinalizeTiming {
    pub queue_ms: f64,
    // null means a stage was interrupted before a complete measurement.
    pub worker_join_ms: Option<f64>,
    pub audio_flush_ms: Option<f64>,
    pub muxing_ms: Option<f64>,
    pub validating_ms: Option<f64>,
    pub saving_ms: Option<f64>,
    pub cleanup_ms: f64,
    pub cleanup_deferred: bool,
    pub total_ms: f64,
}

impl RecordFinalizeTiming {
    fn started(requested_at: Instant) -> Self {
        Self {
            queue_ms: requested_at.elapsed().as_secs_f64() * 1000.0,
            worker_join_ms: Some(0.0),
            audio_flush_ms: Some(0.0),
            muxing_ms: Some(0.0),
            validating_ms: Some(0.0),
            saving_ms: Some(0.0),
            cleanup_ms: 0.0,
            cleanup_deferred: false,
            total_ms: 0.0,
        }
    }
}

fn measure_finalize_stage<T>(slot: &mut Option<f64>, operation: impl FnOnce() -> T) -> T {
    *slot = None;
    let started = Instant::now();
    let result = operation();
    *slot = Some(started.elapsed().as_secs_f64() * 1000.0);
    result
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordCleanupWarning {
    pub file_path: String,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordCleanupStatus {
    pub pending: bool,
    pub warnings: Vec<RecordCleanupWarning>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordFinalizeStatus {
    pub active: bool,
    pub done: bool,
    pub stage: String,
    pub error: Option<String>,
    pub result: Option<RecordStatusResult>,
    pub timings: Option<RecordFinalizeTiming>,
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

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncVideoProbeResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<VideoProbeResult>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncVideoTimelineResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<VideoTimelineResult>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GifFramePreview {
    pub index: u32,
    pub delay_ms: u32,
    pub width: u32,
    pub height: u32,
    pub data_url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GifFramesResult {
    pub ok: bool,
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub total_duration_ms: u64,
    pub frames: Vec<GifFramePreview>,
    pub truncated: bool,
    pub error: Option<String>,
    pub message: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncGifFramesResult {
    pub ready: bool,
    pub in_flight: bool,
    pub request_id: u64,
    pub result: Option<GifFramesResult>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GifFrameEdit {
    pub source_index: u32,
    #[serde(default = "default_gif_delay_ms")]
    pub delay_ms: u32,
}

fn default_gif_delay_ms() -> u32 {
    100
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GifEditRequest {
    pub input_path: String,
    #[serde(default)]
    pub output_dir: String,
    #[serde(default)]
    pub output_name: String,
    #[serde(default = "default_conflict_policy")]
    pub conflict_policy: String,
    pub frames: Vec<GifFrameEdit>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GifEditStatus {
    pub ok: bool,
    pub active: bool,
    pub output_path: String,
    pub frame_count: u32,
    pub message: String,
}

impl Default for GifEditStatus {
    fn default() -> Self {
        Self {
            ok: true,
            active: false,
            output_path: String::new(),
            frame_count: 0,
            message: "就绪".to_owned(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSegment {
    pub start_sec: f64,
    pub end_sec: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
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
    /// Optional list of kept segments (multi-cut export). When non-empty it
    /// takes precedence over `mode` / start-end / cut-middle.
    #[serde(default)]
    pub segments: Vec<ExportSegment>,
    /// Playback speed multiplier applied before encoding (0.25..=4.0).
    #[serde(default = "default_export_speed")]
    pub speed: f64,
}

fn default_export_speed() -> f64 {
    1.0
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
    /// Final user-visible path returned to the UI; the file only appears here
    /// after the staging file has been muxed, validated and atomically renamed.
    file_path: String,
    /// Staging container (`Videos/PixWit/.pixwit-tmp/<stamp>_N/`).
    stage_dir: PathBuf,
    /// Raw ffmpeg recorder output inside the staging directory.
    work_path: PathBuf,
    stop_flag: Arc<AtomicBool>,
    clock: Arc<crate::recording_clock::RecordingClock>,
    worker: Option<JoinHandle<bool>>,
    audio: Option<crate::wasapi_audio::AudioSession>,
    capture_mode: String,
    encoder: String,
    audio_label: String,
    cleanup_on_drop: bool,
}

struct FinalizeState {
    active: bool,
    stage: String,
    result: Option<RecordStatusResult>,
    timings: Option<RecordFinalizeTiming>,
    pending_cleanup: usize,
    final_log_pending: bool,
}

struct FinalizeOutcome {
    result: RecordStatusResult,
    timings: RecordFinalizeTiming,
    cleanup_stage: Option<PathBuf>,
}

fn finalize_published(state: &FinalizeState) -> bool {
    !state.active && state.result.is_some()
}

fn finalize_drained(state: &FinalizeState) -> bool {
    finalize_published(state) && state.pending_cleanup == 0 && !state.final_log_pending
}

fn finalize_idle(state: &FinalizeState) -> bool {
    !state.active && state.pending_cleanup == 0 && !state.final_log_pending
}

fn finalize_in_flight(state: &FinalizeState) -> bool {
    state.active || state.pending_cleanup != 0 || state.final_log_pending
}

impl Drop for ActiveRecorder {
    fn drop(&mut self) {
        if !self.cleanup_on_drop {
            return;
        }
        self.stop_flag.store(true, Ordering::Relaxed);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
        if let Some(audio) = self.audio.take() {
            let _ = audio.stop();
        }
        let _ = cleanup_recording_stage(&self.stage_dir);
    }
}

struct AudioJoinGuard {
    holder: Arc<Mutex<Option<crate::wasapi_audio::AudioSession>>>,
    handle: Option<JoinHandle<(Option<PathBuf>, f64)>>,
}

impl AudioJoinGuard {
    fn join(mut self) -> (Option<PathBuf>, Option<f64>) {
        self.handle
            .take()
            .and_then(|handle| handle.join().ok())
            .map(|(wav, ms)| (wav, Some(ms)))
            .unwrap_or((None, None))
    }
}

impl Drop for AudioJoinGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        } else if let Ok(mut slot) = self.holder.lock() {
            if let Some(audio) = slot.take() {
                let _ = audio.stop();
            }
        }
    }
}

pub const RECORD_STAGING_DIR_NAME: &str = ".pixwit-tmp";

pub fn recording_staging_root() -> PathBuf {
    videos_output_dir().join(RECORD_STAGING_DIR_NAME)
}

static RECORDER: OnceLock<Mutex<Option<ActiveRecorder>>> = OnceLock::new();
static RECORD_FINALIZE: OnceLock<(Mutex<FinalizeState>, Condvar)> = OnceLock::new();
static RECORD_CLEANUP_WARNINGS: OnceLock<Mutex<VecDeque<RecordCleanupWarning>>> = OnceLock::new();

fn cleanup_warnings() -> &'static Mutex<VecDeque<RecordCleanupWarning>> {
    RECORD_CLEANUP_WARNINGS.get_or_init(|| Mutex::new(VecDeque::new()))
}

/// Warning delivery is independent of the latest recording result, which a
/// subsequent start resets. Draining the queue delivers every warning once.
pub fn poll_recording_cleanup() -> RecordCleanupStatus {
    let state = finalize_slot().0.lock().unwrap_or_else(|e| e.into_inner());
    let warnings = cleanup_warnings().lock().unwrap_or_else(|e| e.into_inner())
        .drain(..).collect();
    RecordCleanupStatus { pending: finalize_in_flight(&state), warnings }
}

fn apply_finalize_cleanup(
    state: &mut FinalizeState,
    stage_dir: &Path,
    cleanup_result: Result<(), String>,
    cleanup_ms: f64,
    deferred: bool,
) -> Option<RecordCleanupWarning> {
    state.pending_cleanup = state.pending_cleanup.saturating_sub(1);
    if let Some(timings) = state.timings.as_mut() {
        timings.cleanup_ms = cleanup_ms;
        timings.cleanup_deferred = deferred;
    }
    if let Err(err) = cleanup_result {
        state.stage = "done_cleanup_failed".to_owned();
        return state.result.as_ref().filter(|result| result.ok).map(|result| RecordCleanupWarning {
            file_path: result.file_path.clone(),
            message: format!("视频已保存至 {}，暂存清理失败（残留目录 {}）：{err}", result.file_path, stage_dir.display()),
        });
    }
    None
}

fn recorder_slot() -> &'static Mutex<Option<ActiveRecorder>> {
    RECORDER.get_or_init(|| Mutex::new(None))
}

fn finalize_slot() -> &'static (Mutex<FinalizeState>, Condvar) {
    RECORD_FINALIZE.get_or_init(|| {
        (
            Mutex::new(FinalizeState {
                active: false,
                stage: "idle".to_owned(),
                result: None,
                timings: None,
                pending_cleanup: 0,
                final_log_pending: false,
            }),
            Condvar::new(),
        )
    })
}

fn next_unique_recording_path(out_dir: &Path, stem: &str) -> PathBuf {
    let first = out_dir.join(format!("{stem}.mp4"));
    if !first.exists() {
        return first;
    }
    for idx in 2..10_000 {
        let cand = out_dir.join(format!("{stem}_{idx}.mp4"));
        if !cand.exists() {
            return cand;
        }
    }
    out_dir.join(format!("{stem}_{}.mp4", Local::now().format("%H%M%S%3f")))
}

fn create_recording_stage_dir(out_dir: &Path, stamp: &str) -> Result<PathBuf, String> {
    let root = out_dir.join(RECORD_STAGING_DIR_NAME);
    fs::create_dir_all(&root).map_err(|e| format!("创建录屏暂存目录失败: {e}"))?;
    for idx in 0..1000 {
        let dir = if idx == 0 {
            root.join(stamp)
        } else {
            root.join(format!("{stamp}_{idx}"))
        };
        match fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("创建录屏暂存会话失败: {e}")),
        }
    }
    Err("录屏暂存目录冲突过多".to_owned())
}

/// Validates the top-level MP4 boxes without scanning media payloads. Every
/// header and boundary is checked, including boxes after an early `moov`.
pub fn validate_mp4_container(path: &Path) -> Result<u64, String> {
    use std::io::{Read, Seek, SeekFrom};
    let len = fs::metadata(path).map_err(|e| format!("录屏临时文件不存在: {e}"))?.len();
    if len < 32 {
        return Err(format!("录屏临时文件过小（{len} B），判定为未完成"));
    }
    let mut file = fs::File::open(path).map_err(|e| format!("读取录屏临时文件失败: {e}"))?;
    let mut header = [0u8; 16];
    let mut offset = 0u64;
    let mut box_index = 0usize;
    let mut has_mdat = false;
    let mut has_moov = false;
    let mut moov_has_mvhd = false;
    let mut moov_has_trak = false;

    while offset < len {
        if len - offset < 8 {
            return Err("录屏 MP4 尾部不足一个 box 头".to_owned());
        }
        file.seek(SeekFrom::Start(offset)).map_err(|e| format!("定位录屏 box 失败: {e}"))?;
        file.read_exact(&mut header[..8]).map_err(|e| format!("读取录屏 box 头失败: {e}"))?;
        let size32 = u32::from_be_bytes(header[..4].try_into().unwrap()) as u64;
        let kind = header[4..8].to_owned();
        let (header_size, box_size) = if size32 == 1 {
            if len - offset < 16 {
                return Err("录屏 MP4 扩展 box 头被截断".to_owned());
            }
            file.read_exact(&mut header[8..16]).map_err(|e| format!("读取录屏扩展 box 头失败: {e}"))?;
            (16u64, u64::from_be_bytes(header[8..16].try_into().unwrap()))
        } else if size32 == 0 {
            (8u64, len - offset)
        } else {
            (8u64, size32)
        };
        if box_size < header_size || box_size > len - offset {
            return Err(format!("录屏 MP4 box 边界无效（索引 {box_index}）"));
        }
        let payload_size = box_size - header_size;
        if box_index == 0 {
            if kind != b"ftyp" || payload_size < 8 || (payload_size - 8) % 4 != 0 {
                return Err("录屏临时文件缺少有效的 MP4 ftyp 头".to_owned());
            }
            // major_brand plus minor_version must be present; this rejects an
            // empty marker while avoiding a scan of compatible brands.
            file.seek(SeekFrom::Start(offset + header_size)).map_err(|e| format!("定位 ftyp 失败: {e}"))?;
            file.read_exact(&mut header[..8]).map_err(|e| format!("读取 ftyp 内容失败: {e}"))?;
            if !header[..4].iter().any(|b| b.is_ascii_alphanumeric()) {
                return Err("录屏临时文件的 ftyp brand 无效".to_owned());
            }
        }
        if kind == b"mdat" && payload_size > 0 {
            has_mdat = true;
        } else if kind == b"moov" && payload_size > 0 {
            has_moov = true;
            let end = offset + box_size;
            let mut child = offset + header_size;
            while child < end {
                if end - child < 8 {
                    return Err("录屏 MP4 moov 子 box 被截断".to_owned());
                }
                file.seek(SeekFrom::Start(child)).map_err(|e| format!("定位 moov 子 box 失败: {e}"))?;
                file.read_exact(&mut header[..8]).map_err(|e| format!("读取 moov 子 box 失败: {e}"))?;
                let child_size32 = u32::from_be_bytes(header[..4].try_into().unwrap()) as u64;
                let (child_header, child_len) = if child_size32 == 1 {
                    if end - child < 16 {
                        return Err("录屏 MP4 扩展 moov 子 box 被截断".to_owned());
                    }
                    file.read_exact(&mut header[8..16])
                        .map_err(|e| format!("读取 moov 扩展头失败: {e}"))?;
                    (16u64, u64::from_be_bytes(header[8..16].try_into().unwrap()))
                } else if child_size32 == 0 {
                    // A child size=0 is legal only as the final child of moov.
                    (8u64, end - child)
                } else {
                    (8u64, child_size32)
                };
                if child_len < child_header || child_len > end - child { return Err("录屏 MP4 moov 子 box 边界无效".to_owned()); }
                if &header[4..8] == b"mvhd" && child_len > child_header { moov_has_mvhd = true; }
                if &header[4..8] == b"trak" && child_len > child_header { moov_has_trak = true; }
                child += child_len;
            }
        }
        offset += box_size;
        box_index += 1;
    }
    if !has_mdat { return Err("录屏临时文件缺少非空 mdat".to_owned()); }
    if !has_moov || !moov_has_mvhd || !moov_has_trak {
        return Err("录屏临时文件缺少有效 moov（需要 mvhd 和 trak）".to_owned());
    }
    Ok(len)
}

struct RemovePartialOnDrop(Option<PathBuf>);

impl Drop for RemovePartialOnDrop {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

fn partial_sibling_path(final_path: &Path) -> PathBuf {
    let name = final_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("recording");
    let parent = final_path.parent().unwrap_or_else(|| Path::new("."));
    parent.join(format!(
        ".{name}.pixwit-part-{}-{}",
        std::process::id(),
        Local::now().format("%H%M%S%3f")
    ))
}

/// Copies a staged file to a hidden partial sibling, verifies the byte count,
/// then atomically renames the partial into `final_path`. On any failure the
/// partial is removed so a half-written final file is never left behind.
pub fn copy_via_partial_then_rename(staged: &Path, final_path: &Path) -> Result<(), String> {
    let parent = final_path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(videos_output_dir);
    fs::create_dir_all(&parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    let expected = fs::metadata(staged)
        .map_err(|e| format!("读取暂存文件信息失败: {e}"))?
        .len();
    let partial = partial_sibling_path(final_path);
    let copy_res = fs::copy(staged, &partial);
    if let Err(e) = copy_res {
        let _ = fs::remove_file(&partial);
        return Err(format!("复制暂存文件失败: {e}"));
    }
    let actual = fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
    if actual != expected {
        let _ = fs::remove_file(&partial);
        return Err(format!(
            "暂存文件复制不完整（期望 {expected} B，实际 {actual} B）"
        ));
    }
    if let Err(e) = fs::rename(&partial, final_path) {
        let _ = fs::remove_file(&partial);
        return Err(format!("原子重命名落盘失败: {e}"));
    }
    Ok(())
}

/// Promotes a validated staging file to its final user-visible path. Tries a
/// same-volume rename first and falls back to a partial-sibling copy+rename.
pub fn promote_staged_file(staged: &Path, final_path: &Path) -> Result<(), String> {
    match fs::rename(staged, final_path) {
        Ok(()) => Ok(()),
        Err(rename_err) => {
            copy_via_partial_then_rename(staged, final_path)
                .map_err(|copy_err| format!("{rename_err}；{copy_err}"))?;
            let _ = fs::remove_file(staged);
            Ok(())
        }
    }
}

/// Removes only this recording's staging directory. The shared staging root is
/// intentionally never pruned because another recording may be creating a child.
pub fn cleanup_recording_stage(stage_dir: &Path) -> Result<(), String> {
    match fs::remove_dir_all(stage_dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("删除录屏暂存目录失败: {e}")),
    }
}

/// Available bytes on the volume containing `path` (Windows only; returns
/// `None` on other platforms or query failure).
pub fn available_disk_bytes(path: &Path) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut free_available: u64 = 0;
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut free_available,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok != 0 { Some(free_available) } else { None }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        None
    }
}

pub const RECORDING_MIN_FREE_BYTES: u64 = 128 * 1024 * 1024;

pub fn format_disk_bytes(bytes: u64) -> String {
    if bytes >= 1024 * 1024 * 1024 {
        format!("{:.1} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    } else {
        format!("{:.0} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// Removes stale staging files left by an interrupted previous process. Only
/// the dedicated `.pixwit-tmp` directory is touched; user-visible recordings
/// in `Videos/PixWit` are never deleted.
pub fn cleanup_stale_recording_temps() -> usize {
    let recorder_guard = match recorder_slot().lock() {
        Ok(guard) if guard.is_none() => guard,
        _ => return 0,
    };
    let finalize_guard = match finalize_slot().0.lock() {
        Ok(guard) if finalize_idle(&guard) => guard,
        _ => return 0,
    };
    // Keep both guards through cleanup. start_recording takes them in the same
    // order, so a new staging directory cannot be created after the idle check
    // and then removed as if it were stale.
    let root = recording_staging_root();
    let mut removed = 0usize;
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let p = entry.path();
            let ok = if p.is_dir() {
                fs::remove_dir_all(&p).is_ok()
            } else {
                fs::remove_file(&p).is_ok()
            };
            if ok {
                removed += 1;
            }
        }
    }
    drop(finalize_guard);
    drop(recorder_guard);
    removed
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

pub fn normalize_export_speed(raw: f64) -> f64 {
    if !raw.is_finite() || raw < 0.25 || raw > 4.0 {
        1.0
    } else {
        raw
    }
}

fn atempo_filter_chain(speed: f64) -> String {
    let mut remaining = speed.clamp(0.25, 4.0);
    let mut parts: Vec<String> = Vec::new();
    while remaining > 2.0 + 1e-9 {
        parts.push("atempo=2.0".to_owned());
        remaining /= 2.0;
    }
    while remaining < 0.5 - 1e-9 {
        parts.push("atempo=0.5".to_owned());
        remaining /= 0.5;
    }
    parts.push(format!("atempo={remaining:.4}"));
    parts.join(",")
}

fn setpts_filter(speed: f64) -> String {
    if (speed - 1.0).abs() < 1e-6 {
        "setpts=PTS-STARTPTS".to_owned()
    } else {
        format!("setpts=(PTS-STARTPTS)/{speed:.4}")
    }
}

/// Builds a filter_complex graph for concatenating kept segments (MP4).
pub fn build_segments_filter(
    segments: &[ExportSegment],
    speed: f64,
    keep_audio: bool,
    has_audio: bool,
) -> String {
    let sp = normalize_export_speed(speed);
    let single = segments.len() == 1;
    let mut chains: Vec<String> = Vec::new();
    let mut labels: Vec<String> = Vec::new();
    for (i, seg) in segments.iter().enumerate() {
        let s = seg.start_sec.max(0.0);
        let e = seg.end_sec.max(s + 0.001);
        let v_label = if single { "vout".to_owned() } else { format!("v{i}") };
        if keep_audio && has_audio {
            let a_label = if single { "aout".to_owned() } else { format!("a{i}") };
            let afx = if (sp - 1.0).abs() < 1e-6 {
                "asetpts=PTS-STARTPTS".to_owned()
            } else {
                format!("asetpts=PTS-STARTPTS,{}", atempo_filter_chain(sp))
            };
            chains.push(format!(
                "[0:v]trim={s:.3}:{e:.3},{}[{v_label}];[0:a]atrim={s:.3}:{e:.3},{afx}[{a_label}]",
                setpts_filter(sp)
            ));
            if !single {
                labels.push(format!("[v{i}][a{i}]"));
            }
        } else {
            chains.push(format!(
                "[0:v]trim={s:.3}:{e:.3},{}[{v_label}]",
                setpts_filter(sp)
            ));
            if !single {
                labels.push(format!("[v{i}]"));
            }
        }
    }
    // A one-segment graph already emits the final [vout]/[aout] labels; ffmpeg's
    // concat filter rejects n=1, so bypass it entirely (with or without audio).
    if single {
        return chains.join(";");
    }
    let concat = if keep_audio && has_audio {
        format!("{}concat=n={}:v=1:a=1[vout][aout]", labels.join(""), segments.len())
    } else {
        format!("{}concat=n={}:v=1:a=0[vout]", labels.join(""), segments.len())
    };
    format!("{};{}", chains.join(";"), concat)
}

/// Builds a filter_complex graph for GIF export over kept segments.
pub fn build_segments_gif_filter(
    segments: &[ExportSegment],
    speed: f64,
    fps: u32,
    max_width: u32,
) -> String {
    let sp = normalize_export_speed(speed);
    let safe_fps = fps.clamp(5, 30);
    let safe_w = max_width.clamp(240, 1920);
    let mut chains: Vec<String> = Vec::new();
    let mut labels = String::new();
    for (i, seg) in segments.iter().enumerate() {
        let s = seg.start_sec.max(0.0);
        let e = seg.end_sec.max(s + 0.001);
        chains.push(format!(
            "[0:v]trim={s:.3}:{e:.3},{}[v{i}]",
            setpts_filter(sp)
        ));
        labels.push_str(&format!("[v{i}]"));
    }
    let head = if segments.len() == 1 {
        chains[0].trim_end_matches("[v0]").to_owned()
    } else {
        format!(
            "{};{}concat=n={}:v=1:a=0[vcat]",
            chains.join(";"),
            labels,
            segments.len()
        )
    };
    format!(
        "{head},fps={safe_fps},scale='min({safe_w},iw)':-2:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer[gout]"
    )
}

/// Validates multi-segment / speed configuration and returns expected output
/// duration. Falls back to `validate_export_range` when no segments are given.
pub fn validate_export_config(req: &ExportRequest, duration_sec: f64) -> Result<f64, String> {
    if !duration_sec.is_finite() || duration_sec <= 0.05 {
        return Err("视频总时长无效或过短".to_owned());
    }
    if !req.speed.is_finite() || req.speed < 0.25 || req.speed > 4.0 {
        return Err("倍速需在 0.25x 到 4x 之间".to_owned());
    }
    if req.segments.is_empty() {
        let raw = validate_export_range(
            &req.mode,
            req.start_sec,
            req.end_sec,
            req.cut_start,
            req.cut_end,
            duration_sec,
        )?;
        return Ok((raw / req.speed).max(0.05));
    }
    let mut prev_end = 0.0f64;
    let mut total = 0.0f64;
    for (i, seg) in req.segments.iter().enumerate() {
        if !seg.start_sec.is_finite() || !seg.end_sec.is_finite() {
            return Err(format!("第 {} 段起止时间必须是有效数字", i + 1));
        }
        if seg.start_sec < 0.0 {
            return Err(format!("第 {} 段起点不能小于 0 秒", i + 1));
        }
        if seg.end_sec > duration_sec + 0.05 {
            return Err(format!("第 {} 段终点超过视频总时长（{duration_sec:.2}s）", i + 1));
        }
        let end = seg.end_sec.min(duration_sec);
        if end <= seg.start_sec + 0.05 {
            return Err(format!("第 {} 段时长至少 0.05 秒", i + 1));
        }
        if i > 0 && seg.start_sec < prev_end - 1e-4 {
            return Err(format!("第 {} 段与上一段重叠或未按时间排序", i + 1));
        }
        total += end - seg.start_sec;
        prev_end = end;
    }
    if total <= 0.05 {
        return Err("保留片段总时长过短".to_owned());
    }
    Ok((total / req.speed).max(0.05))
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

/// Ordered H.264 encoder candidates: hardware encoders first, software x264 fallback.
pub const H264_ENCODER_CANDIDATES: [&str; 4] =
    ["h264_amf", "h264_qsv", "h264_nvenc", "libx264"];

pub fn h264_encoder_args(encoder: &str) -> Vec<String> {
    let args: &[&str] = match encoder {
        "h264_amf" => &["-c:v", "h264_amf", "-quality", "speed", "-pix_fmt", "yuv420p"],
        "h264_qsv" => &["-c:v", "h264_qsv", "-preset", "veryfast", "-pix_fmt", "yuv420p"],
        "h264_nvenc" => &["-c:v", "h264_nvenc", "-preset", "p1", "-pix_fmt", "yuv420p"],
        _ => &["-c:v", "libx264", "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p"],
    };
    args.iter().map(|s| (*s).to_owned()).collect()
}

fn probe_h264_encoder(ffmpeg: &Path, encoder: &str) -> bool {
    if encoder == "libx264" {
        return true;
    }
    let mut cmd = Command::new(ffmpeg);
    configure_hidden(&mut cmd);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgra",
        "-s",
        "256x256",
        "-r",
        "10",
        "-i",
        "pipe:0",
        "-frames:v",
        "2",
    ])
    .args(h264_encoder_args(encoder))
    .args(["-f", "null", "-"])
    .stdin(Stdio::piped())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    if let Some(mut stdin) = child.stdin.take() {
        let sample = vec![0u8; 256 * 256 * 4];
        for _ in 0..2 {
            if stdin.write_all(&sample).is_err() {
                break;
            }
        }
    }
    matches!(child.wait(), Ok(status) if status.success())
}

static ENCODER_CACHE: OnceLock<Mutex<Option<(String, String)>>> = OnceLock::new();

/// Probes hardware H.264 encoders once per ffmpeg binary and caches the first that works.
pub fn detect_h264_encoder(ffmpeg: &Path) -> String {
    let key = ffmpeg.to_string_lossy().into_owned();
    let cache = ENCODER_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock()
        && let Some((cached_path, enc)) = guard.as_ref()
        && *cached_path == key
    {
        return enc.clone();
    }
    let mut picked = "libx264".to_owned();
    for cand in ["h264_amf", "h264_qsv", "h264_nvenc"] {
        if probe_h264_encoder(ffmpeg, cand) {
            picked = cand.to_owned();
            break;
        }
    }
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((key, picked.clone()));
    }
    picked
}

pub fn spawn_ffmpeg_raw_mp4(
    ffmpeg: &Path,
    width: i32,
    height: i32,
    fps: i32,
    out_path: &Path,
) -> Result<Child, String> {
    spawn_ffmpeg_raw_mp4_encoder(ffmpeg, width, height, fps, out_path, "libx264")
}

pub fn spawn_ffmpeg_raw_mp4_encoder(
    ffmpeg: &Path,
    width: i32,
    height: i32,
    fps: i32,
    out_path: &Path,
    encoder: &str,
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
    ])
    .args(h264_encoder_args(encoder))
    .args(["-movflags", "+faststart"])
    .arg(out_path)
    .stdin(Stdio::piped())
    .stdout(Stdio::null())
    .stderr(Stdio::null());

    cmd.spawn().map_err(|e| format!("启动 ffmpeg 录屏失败: {e}"))
}

/// Formats a human-readable key combination badge label, e.g. `Ctrl + Shift + C`.
pub fn format_key_badge(key: &str, ctrl: bool, alt: bool, shift: bool, win: bool) -> String {
    let mut parts: Vec<&str> = Vec::new();
    if ctrl {
        parts.push("Ctrl");
    }
    if alt {
        parts.push("Alt");
    }
    if shift {
        parts.push("Shift");
    }
    if win {
        parts.push("Win");
    }
    let trimmed = key.trim();
    if !trimmed.is_empty() {
        parts.push(trimmed);
    }
    parts.join(" + ")
}

fn blend_pixel(buf: &mut [u8], idx: usize, color: [u8; 4], alpha: f32) {
    if idx + 3 >= buf.len() || alpha <= 0.0 {
        return;
    }
    let a = alpha.clamp(0.0, 1.0);
    for c in 0..3 {
        let dst = buf[idx + c] as f32;
        let src = color[c] as f32;
        buf[idx + c] = (dst + (src - dst) * a).round().clamp(0.0, 255.0) as u8;
    }
    buf[idx + 3] = 255;
}

#[allow(clippy::too_many_arguments)]
pub fn draw_ring_top_left(
    buf: &mut [u8],
    w: i32,
    h: i32,
    cx: f32,
    cy: f32,
    radius: f32,
    thickness: f32,
    color: [u8; 4],
    alpha: f32,
) {
    if w <= 0 || h <= 0 || buf.len() < (w as usize) * (h as usize) * 4 {
        return;
    }
    let outer = radius + thickness * 0.5 + 1.0;
    let x0 = (cx - outer).floor() as i32;
    let x1 = (cx + outer).ceil() as i32;
    let y0 = (cy - outer).floor() as i32;
    let y1 = (cy + outer).ceil() as i32;
    let half_t = thickness * 0.5;
    for yy in y0.max(0)..=y1.min(h - 1) {
        for xx in x0.max(0)..=x1.min(w - 1) {
            let dx = xx as f32 + 0.5 - cx;
            let dy = yy as f32 + 0.5 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            let delta = (dist - radius).abs() - half_t;
            let coverage = (1.0 - delta.max(0.0)).clamp(0.0, 1.0);
            if coverage > 0.01 {
                let idx = ((yy * w + xx) * 4) as usize;
                blend_pixel(buf, idx, color, alpha * coverage);
            }
        }
    }
}

fn blit_bottom_up_alpha(
    dst: &mut [u8],
    dw: i32,
    dh: i32,
    src: &[u8],
    sw: i32,
    sh: i32,
    dx: i32,
    dy: i32,
    alpha: f32,
) {
    for v in 0..sh {
        let dy_row = dy + v;
        if dy_row < 0 || dy_row >= dh {
            continue;
        }
        let sy = sh - 1 - v;
        for sx in 0..sw {
            let dx_col = dx + sx;
            if dx_col < 0 || dx_col >= dw {
                continue;
            }
            let si = ((sy * sw + sx) * 4) as usize;
            let di = ((dy_row * dw + dx_col) * 4) as usize;
            if si + 3 >= src.len() || di + 3 >= dst.len() {
                continue;
            }
            for c in 0..3 {
                let d = dst[di + c] as f32;
                let s = src[si + c] as f32;
                dst[di + c] = (d + (s - d) * alpha).round().clamp(0.0, 255.0) as u8;
            }
            dst[di + 3] = 255;
        }
    }
}

fn build_badge_image(label: &str) -> (i32, i32, Vec<u8>) {
    let chars = label.chars().count() as i32;
    let bw = (chars * 11 + 28).clamp(88, 460);
    let bh = 30;
    let mut buf = vec![0u8; (bw * bh * 4) as usize];
    for px in buf.chunks_exact_mut(4) {
        px[0] = 0x2A;
        px[1] = 0x1C;
        px[2] = 0x20;
        px[3] = 255;
    }
    let _ = crate::win32::draw_text_on_bgra(&mut buf, bw, bh, 14, 7, label, [0xF5, 0xF4, 0xF4, 255], 16);
    (bw, bh, buf)
}

#[derive(Clone, Debug)]
enum FxKind {
    Click {
        screen_x: i32,
        screen_y: i32,
        button: u8,
    },
    Key {
        label: String,
    },
}

struct FxEvent {
    kind: FxKind,
    at: Instant,
}

struct ActiveRipple {
    cx: f32,
    cy: f32,
    started: Instant,
    button: u8,
}

struct ActiveBadge {
    label: String,
    started: Instant,
}

#[derive(Default)]
struct FxRenderState {
    ripples: Vec<ActiveRipple>,
    badge: Option<ActiveBadge>,
    badge_cache: Option<(String, i32, i32, Vec<u8>)>,
}

impl FxRenderState {
    fn ingest(&mut self, events: &Arc<Mutex<VecDeque<FxEvent>>>, region_x: i32, region_y: i32) {
        let drained: Vec<FxEvent> = match events.lock() {
            Ok(mut q) => q.drain(..).collect(),
            Err(_) => Vec::new(),
        };
        for ev in drained {
            match ev.kind {
                FxKind::Click {
                    screen_x,
                    screen_y,
                    button,
                } => {
                    self.ripples.push(ActiveRipple {
                        cx: (screen_x - region_x) as f32,
                        cy: (screen_y - region_y) as f32,
                        started: ev.at,
                        button,
                    });
                }
                FxKind::Key { label } => {
                    self.badge = Some(ActiveBadge {
                        label,
                        started: ev.at,
                    });
                }
            }
        }
        if self.ripples.len() > 16 {
            let drop_n = self.ripples.len() - 16;
            self.ripples.drain(..drop_n);
        }
    }

    fn render(&mut self, buf: &mut [u8], w: i32, h: i32) {
        let now = Instant::now();
        let life = 0.45f32;
        self.ripples
            .retain(|r| now.saturating_duration_since(r.started).as_secs_f32() < life);
        for r in &self.ripples {
            let t = (now.saturating_duration_since(r.started).as_secs_f32() / life).clamp(0.0, 1.0);
            let radius = 7.0 + 30.0 * t;
            let thickness = 3.2 - 1.4 * t;
            let alpha = (1.0 - t).clamp(0.0, 1.0) * 0.78;
            let color = match r.button {
                1 => [0xF6, 0x82, 0x3B, 255], // right click: blue #3B82F6
                2 => [0x0B, 0x9E, 0xF5, 255], // middle click: amber #F59E0B
                _ => [0x5E, 0x3F, 0xF4, 255], // left click: coral #F43F5E
            };
            draw_ring_top_left(buf, w, h, r.cx, r.cy, radius, thickness, color, alpha);
        }
        if let Some(b) = self.badge.as_ref() {
            let age = now.saturating_duration_since(b.started).as_secs_f32();
            if age >= 1.15 {
                self.badge = None;
            } else {
                let fade = if age > 0.85 {
                    ((1.15 - age) / 0.30).clamp(0.0, 1.0)
                } else {
                    1.0
                };
                let label = b.label.clone();
                let (bw, bh, img) = self.ensure_badge(&label);
                let bx = ((w - bw) / 2).max(0);
                let by = (h - bh - 14).max(0);
                blit_bottom_up_alpha(buf, w, h, &img, bw, bh, bx, by, fade * 0.92);
            }
        }
    }

    fn ensure_badge(&mut self, label: &str) -> (i32, i32, Vec<u8>) {
        if let Some((cached_label, bw, bh, img)) = self.badge_cache.as_ref()
            && cached_label == label
        {
            return (*bw, *bh, img.clone());
        }
        let (bw, bh, img) = build_badge_image(label);
        self.badge_cache = Some((label.to_owned(), bw, bh, img.clone()));
        (bw, bh, img)
    }
}

#[cfg(windows)]
fn spawn_fx_sampler(
    stop: Arc<AtomicBool>,
) -> (Arc<Mutex<VecDeque<FxEvent>>>, Option<JoinHandle<()>>) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

    let events: Arc<Mutex<VecDeque<FxEvent>>> = Arc::new(Mutex::new(VecDeque::new()));
    let ev_out = Arc::clone(&events);
    let handle = thread::Builder::new()
        .name("pixwit-fx".to_owned())
        .spawn(move || {
            let is_down = |vk: i32| -> bool { unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 } };
            let mut tracked: Vec<(i32, String)> = Vec::new();
            for vk in 0x41..=0x5A {
                tracked.push((vk, ((vk as u8) as char).to_string()));
            }
            for vk in 0x30..=0x39 {
                tracked.push((vk, ((vk as u8) as char).to_string()));
            }
            for (vk, label) in [
                (0x20, "Space"),
                (0x0D, "Enter"),
                (0x1B, "Esc"),
                (0x09, "Tab"),
                (0x08, "Backspace"),
                (0x2E, "Delete"),
                (0x25, "←"),
                (0x26, "↑"),
                (0x27, "→"),
                (0x28, "↓"),
            ] {
                tracked.push((vk, label.to_owned()));
            }
            let mut prev_keys = vec![false; tracked.len()];
            let mut prev_mouse = [false; 3];
            let mouse_vks = [0x01i32, 0x02, 0x04];
            while !stop.load(Ordering::Relaxed) {
                let mut pos = POINT::default();
                unsafe {
                    let _ = GetCursorPos(&mut pos);
                }
                let mut pressed_mouse = [false; 3];
                for i in 0..3 {
                    let down = is_down(mouse_vks[i]);
                    pressed_mouse[i] = down && !prev_mouse[i];
                    prev_mouse[i] = down;
                }
                for (i, pressed) in pressed_mouse.iter().enumerate() {
                    if *pressed
                        && let Ok(mut q) = ev_out.lock()
                        && q.len() < 32
                    {
                        q.push_back(FxEvent {
                            kind: FxKind::Click {
                                screen_x: pos.x,
                                screen_y: pos.y,
                                button: i as u8,
                            },
                            at: Instant::now(),
                        });
                    }
                }
                let ctrl = is_down(0x11) || is_down(0xA2) || is_down(0xA3);
                let alt = is_down(0x12) || is_down(0xA4) || is_down(0xA5);
                let shift = is_down(0x10) || is_down(0xA0) || is_down(0xA1);
                let win = is_down(0x5B) || is_down(0x5C);
                for (i, (vk, label)) in tracked.iter().enumerate() {
                    let down = is_down(*vk);
                    if down && !prev_keys[i] {
                        let full = format_key_badge(label, ctrl, alt, shift, win);
                        if let Ok(mut q) = ev_out.lock()
                            && q.len() < 32
                        {
                            q.push_back(FxEvent {
                                kind: FxKind::Key { label: full },
                                at: Instant::now(),
                            });
                        }
                    }
                    prev_keys[i] = down;
                }
                thread::sleep(Duration::from_millis(8));
            }
        })
        .ok();
    (events, handle)
}

#[cfg(not(windows))]
fn spawn_fx_sampler(
    _stop: Arc<AtomicBool>,
) -> (Arc<Mutex<VecDeque<FxEvent>>>, Option<JoinHandle<()>>) {
    (Arc::new(Mutex::new(VecDeque::new())), None)
}

#[cfg(windows)]
enum CaptureSource {
    Wgc(crate::wgc_capture::WgcFrameGrabber),
    Gdi(gdi_pipe::GdiFrameGrabber),
}

pub fn start_recording(
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    fps: i32,
    system_audio: bool,
    mic_audio: bool,
) -> RecordStatusResult {
    let empty_status = |recording: bool, message: String| RecordStatusResult {
        ok: false,
        recording,
        paused: false,
        elapsed_sec: 0,
        file_path: String::new(),
        capture_mode: String::new(),
        encoder: String::new(),
        audio: String::new(),
        message,
    };

    let mut guard = match recorder_slot().lock() {
        Ok(g) => g,
        Err(_) => return empty_status(false, "录屏状态锁异常".to_owned()),
    };

    if guard.is_some() {
        return empty_status(true, "已有录屏正在进行".to_owned());
    }
    {
        let (fmu, _) = finalize_slot();
        if let Ok(mut state) = fmu.lock() {
            if state.active || state.pending_cleanup != 0 || state.final_log_pending {
                return empty_status(false, "上一段录屏正在保存，请稍候".to_owned());
            }
            state.active = false;
            state.stage = "idle".to_owned();
            state.result = None;
            state.timings = None;
            state.final_log_pending = false;
        }
    }

    let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
        return empty_status(
            false,
            "未找到 ffmpeg.exe（请置于程序目录或 %LOCALAPPDATA%\\PixWit）".to_owned(),
        );
    };

    let out_dir = videos_output_dir();
    if let Err(e) = fs::create_dir_all(&out_dir) {
        return empty_status(false, format!("创建视频目录失败: {e}"));
    }
    if let Some(free) = available_disk_bytes(&out_dir)
        && free < RECORDING_MIN_FREE_BYTES
    {
        return empty_status(
            false,
            format!(
                "磁盘可用空间不足（剩 {}，至少需要 {}）",
                format_disk_bytes(free),
                format_disk_bytes(RECORDING_MIN_FREE_BYTES)
            ),
        );
    }

    let w = round_even_dim(width, 16);
    let h = round_even_dim(height, 16);
    let safe_fps = fps.clamp(10, 60);
    let stamp = Local::now().format("%Y%m%d_%H%M%S").to_string();
    let out_path = next_unique_recording_path(&out_dir, &format!("rec_{stamp}"));
    let out_str = out_path.to_string_lossy().into_owned();
    let stage_dir = match create_recording_stage_dir(&out_dir, &stamp) {
        Ok(d) => d,
        Err(err) => return empty_status(false, err),
    };
    let work_path = stage_dir.join("recording.mp4");
    let wav_path = stage_dir.join("audio.wav");

    let encoder = detect_h264_encoder(&ffmpeg);
    let mut child = match spawn_ffmpeg_raw_mp4_encoder(&ffmpeg, w, h, safe_fps, &work_path, &encoder)
    {
        Ok(c) => c,
        Err(err) => {
            let _ = fs::remove_dir_all(&stage_dir);
            return empty_status(false, err);
        }
    };

    let stop_flag = Arc::new(AtomicBool::new(false));
    let s_clone = Arc::clone(&stop_flag);

    let audio_label = match (system_audio, mic_audio) {
        (true, true) => "system+mic",
        (true, false) => "system",
        (false, true) => "mic",
        _ => "off",
    }
    .to_owned();
    let audio_enabled = audio_label != "off";
    let gate = crate::recording_clock::StartGate::new(if audio_enabled { 2 } else { 1 });
    let audio = if audio_enabled {
        let session = crate::wasapi_audio::start_audio_capture(
            system_audio,
            mic_audio,
            Arc::clone(&stop_flag),
            Arc::clone(&gate),
            &wav_path,
        );
        if session.is_none() {
            // Audio worker failed to spawn; release the video worker instead of
            // letting the rendezvous wait for a participant that never arrives.
            gate.arrive();
        }
        session
    } else {
        None
    };

    let (mode_tx, mode_rx) = std::sync::mpsc::channel::<String>();
    let gate_worker = Arc::clone(&gate);
    let worker = thread::spawn(move || {
        let _wake_lock = crate::wake_lock::WakeLockGuard::acquire_display();
        let mut stdin = child.stdin.take();
        let mut frame_buf: Vec<u8> = Vec::with_capacity((w as usize) * (h as usize) * 4);
        let mut capture_mode = "gdi".to_owned();
        #[cfg(windows)]
        let mut source: Option<CaptureSource> = {
            let mut picked: Option<CaptureSource> = None;
            if let Ok(mut wgc) = crate::wgc_capture::WgcFrameGrabber::new(x, y, w, h)
                && wgc.grab_frame_into(&mut frame_buf)
            {
                capture_mode = "wgc".to_owned();
                picked = Some(CaptureSource::Wgc(wgc));
            }
            if picked.is_none()
                && let Ok(gdi) = gdi_pipe::GdiFrameGrabber::new(x, y, w, h)
            {
                let _ = gdi.grab_frame_into(&mut frame_buf);
                capture_mode = "gdi".to_owned();
                picked = Some(CaptureSource::Gdi(gdi));
            }
            picked
        };
        let _ = mode_tx.send(capture_mode);
        gate_worker.arrive();
        let clock = gate_worker.wait_clock();
        let freq = clock.freq();
        // Discard the pre-start probe frame; frame 0 is captured at the shared
        // recording epoch so video and audio timestamps begin together.
        let mut have_frame = false;
        let (fx_events, fx_thread) = spawn_fx_sampler(Arc::clone(&s_clone));
        let mut fx_state = FxRenderState::default();
        let mut frames_written: u64 = 0;
        let mut pipe_ok = true;

        loop {
            if s_clone.load(Ordering::Relaxed) {
                break;
            }
            let now_qpc = crate::recording_clock::qpc_now_ticks();
            let snap = clock.snapshot(now_qpc);
            if snap.stopped {
                break;
            }
            if snap.paused {
                thread::sleep(Duration::from_millis(4));
                continue;
            }
            let due = crate::recording_clock::video_frames_due(
                snap.active_ticks,
                freq,
                safe_fps as u32,
            );
            if frames_written < due {
                let mut grabbed = false;
                let mut source_dead = false;
                #[cfg(windows)]
                {
                    match source.as_mut() {
                        Some(CaptureSource::Wgc(g)) => {
                            if g.grab_frame_into(&mut frame_buf) {
                                grabbed = true;
                            }
                        }
                        Some(CaptureSource::Gdi(g)) => {
                            if g.grab_frame_into(&mut frame_buf) {
                                grabbed = true;
                            } else {
                                source_dead = true;
                            }
                        }
                        None => {}
                    }
                }
                if source_dead {
                    break;
                }
                if grabbed {
                    have_frame = true;
                    fx_state.ingest(&fx_events, x, y);
                    fx_state.render(&mut frame_buf, w, h);
                }
                if have_frame {
                    let after =
                        clock.snapshot(crate::recording_clock::qpc_now_ticks());
                    let target_due = crate::recording_clock::video_frames_due(
                        after.active_ticks,
                        freq,
                        safe_fps as u32,
                    );
                    if let Some(ref mut pipe) = stdin {
                        while frames_written < target_due {
                            if pipe.write_all(&frame_buf).is_err() {
                                pipe_ok = false;
                                break;
                            }
                            frames_written += 1;
                        }
                    } else {
                        pipe_ok = false;
                    }
                    if !pipe_ok {
                        break;
                    }
                } else {
                    thread::sleep(Duration::from_millis(4));
                }
            } else {
                let needed = crate::recording_clock::tick_threshold_for_video_frame(
                    frames_written,
                    freq,
                    safe_fps as u32,
                );
                let remain = needed - snap.active_ticks;
                if remain > 0 {
                    let ns = ((remain as u128).saturating_mul(1_000_000_000u128)
                        / freq.max(1) as u128)
                        .max(1) as u64;
                    thread::sleep(Duration::from_nanos(ns).min(Duration::from_millis(4)));
                } else {
                    thread::sleep(Duration::from_millis(1));
                }
            }
        }

        // Fill any frames still due at the shared stop boundary with the last
        // captured frame so video duration matches the audio active timeline.
        if pipe_ok {
            let final_snap =
                clock.snapshot(crate::recording_clock::qpc_now_ticks());
            let final_due = crate::recording_clock::video_frames_due(
                final_snap.active_ticks,
                freq,
                safe_fps as u32,
            );
            if have_frame
                && frames_written < final_due
                && let Some(ref mut pipe) = stdin
            {
                while frames_written < final_due {
                    if pipe.write_all(&frame_buf).is_err() {
                        pipe_ok = false;
                        break;
                    }
                    frames_written += 1;
                }
            }
        }
        if let Some(h) = fx_thread {
            let _ = h.join();
        }
        drop(stdin);
        let encoder_ok = child.wait().map(|status| status.success()).unwrap_or(false);
        pipe_ok && encoder_ok
    });

    let capture_mode = mode_rx
        .recv_timeout(Duration::from_millis(1800))
        .unwrap_or_else(|_| "gdi".to_owned());
    let clock = gate.open_when_ready(Duration::from_millis(1200));
    let message = format!("正在录屏 · {} · {}", capture_mode, encoder);

    *guard = Some(ActiveRecorder {
        file_path: out_str.clone(),
        stage_dir,
        work_path,
        stop_flag,
        clock,
        worker: Some(worker),
        audio,
        capture_mode: capture_mode.clone(),
        encoder: encoder.clone(),
        audio_label: audio_label.clone(),
        cleanup_on_drop: true,
    });

    RecordStatusResult {
        ok: true,
        recording: true,
        paused: false,
        elapsed_sec: 0,
        file_path: out_str,
        capture_mode,
        encoder,
        audio: audio_label,
        message,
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
                capture_mode: String::new(),
                encoder: String::new(),
                audio: String::new(),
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
            capture_mode: String::new(),
            encoder: String::new(),
            audio: String::new(),
            message: "当前未在录屏".to_owned(),
        };
    };
    let now = crate::recording_clock::qpc_now_ticks();
    let prev = rec.clock.snapshot(now).paused;
    let next = !prev;
    let snap = rec.clock.set_paused(next, now);
    RecordStatusResult {
        ok: true,
        recording: true,
        paused: next,
        elapsed_sec: snap.active_seconds(rec.clock.freq()) as u64,
        file_path: rec.file_path.clone(),
        capture_mode: rec.capture_mode.clone(),
        encoder: rec.encoder.clone(),
        audio: rec.audio_label.clone(),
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
            capture_mode: String::new(),
            encoder: String::new(),
            audio: String::new(),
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
            capture_mode: String::new(),
            encoder: String::new(),
            audio: String::new(),
            message: "空闲".to_owned(),
        };
    };
    let snap = rec
        .clock
        .snapshot(crate::recording_clock::qpc_now_ticks());
    RecordStatusResult {
        ok: true,
        recording: true,
        paused: snap.paused,
        elapsed_sec: snap.active_seconds(rec.clock.freq()) as u64,
        file_path: rec.file_path.clone(),
        capture_mode: rec.capture_mode.clone(),
        encoder: rec.encoder.clone(),
        audio: rec.audio_label.clone(),
        message: "正在录屏".to_owned(),
    }
}

pub fn poll_recording_finalize() -> RecordFinalizeStatus {
    let (mu, _) = finalize_slot();
    let Ok(state) = mu.lock() else {
        return RecordFinalizeStatus {
            active: false,
            done: false,
            stage: "failed".to_owned(),
            error: Some("录屏保存状态锁异常".to_owned()),
            result: None,
            timings: None,
        };
    };
    let result = if state.active {
        None
    } else {
        state.result.clone()
    };
    let error = result
        .as_ref()
        .filter(|r| !r.ok)
        .map(|r| r.message.clone());
    RecordFinalizeStatus {
        active: state.active,
        done: finalize_published(&state) && result.is_some(),
        stage: state.stage.clone(),
        error,
        result,
        timings: state.timings.clone(),
    }
}

fn set_finalize_stage(stage: &str) {
    let (mu, _) = finalize_slot();
    if let Ok(mut state) = mu.lock() {
        state.stage = stage.to_owned();
    }
}

fn finalize_failure(rec: &mut ActiveRecorder, elapsed_sec: u64, msg: String, mut timings: RecordFinalizeTiming) -> FinalizeOutcome {
    let cleanup_started = Instant::now();
    let cleanup_result = cleanup_recording_stage(&rec.stage_dir);
    timings.cleanup_ms = cleanup_started.elapsed().as_secs_f64() * 1000.0;
    timings.cleanup_deferred = false;
    timings.total_ms += timings.cleanup_ms;
    // The attempt above is authoritative, including failure. Drop must not
    // silently retry and make the reported cleanup duration inaccurate.
    rec.cleanup_on_drop = false;
    let message = match cleanup_result {
        Ok(()) => format!("{msg}，已清理临时文件"),
        Err(err) => format!("{msg}；暂存清理失败（{}）：{err}", rec.stage_dir.display()),
    };
    FinalizeOutcome {
        result: RecordStatusResult {
            ok: false,
            recording: false,
            paused: false,
            elapsed_sec,
            file_path: String::new(),
            capture_mode: rec.capture_mode.clone(),
            encoder: rec.encoder.clone(),
            audio: rec.audio_label.clone(),
            message,
        },
        timings,
        cleanup_stage: None,
    }
}

fn reap_failed_recorder(rec: &mut ActiveRecorder, timings: &mut RecordFinalizeTiming) {
    rec.stop_flag.store(true, Ordering::Relaxed);
    if let Some(worker) = rec.worker.take() {
        measure_finalize_stage(&mut timings.worker_join_ms, || { let _ = worker.join(); });
    }
    if let Some(audio) = rec.audio.take() {
        measure_finalize_stage(&mut timings.audio_flush_ms, || { let _ = audio.stop(); });
    }
}

fn finalize_active_recorder(
    rec: &mut ActiveRecorder,
    elapsed_sec: u64,
    requested_at: Instant,
    timings: &mut RecordFinalizeTiming,
) -> FinalizeOutcome {
    rec.stop_flag.store(true, Ordering::Relaxed);
    timings.audio_flush_ms = None;
    let audio_holder = Arc::new(Mutex::new(rec.audio.take()));
    let audio_for_join = Arc::clone(&audio_holder);
    let audio_join = thread::Builder::new()
        .name("pixwit-audio-flush".to_owned())
        .spawn(move || {
            let started = Instant::now();
            let wav = audio_for_join
                .lock()
                .ok()
                .and_then(|mut slot| slot.take())
                .and_then(|audio| audio.stop());
            (wav, started.elapsed().as_secs_f64() * 1000.0)
        });
    let mut audio_guard = audio_join.ok().map(|handle| AudioJoinGuard {
        holder: Arc::clone(&audio_holder),
        handle: Some(handle),
    });
    let worker_ok = measure_finalize_stage(&mut timings.worker_join_ms, || {
        rec.worker.take().map(|worker| worker.join().unwrap_or(false)).unwrap_or(false)
    });
    let audio_started = Instant::now();
    let audio_wav = match audio_guard.take() {
        Some(guard) => {
            let (wav, flush_ms) = guard.join();
            timings.audio_flush_ms = flush_ms;
            wav
        }
        None => {
            let wav = audio_holder
                .lock()
                .ok()
                .and_then(|mut slot| slot.take())
                .and_then(|audio| audio.stop());
            timings.audio_flush_ms = Some(audio_started.elapsed().as_secs_f64() * 1000.0);
            wav
        }
    };
    if !worker_ok {
        timings.total_ms = requested_at.elapsed().as_secs_f64() * 1000.0;
        return finalize_failure(rec, elapsed_sec, "录屏编码器未正常完成".to_owned(), timings.clone());
    }

    let mut message = "录屏已保存".to_owned();
    let mut staged_video = rec.work_path.clone();
    let mut mux_failed = false;
    if let Some(wav) = audio_wav {
        let wav_has_data = wav.exists()
            && fs::metadata(&wav).map(|m| m.len() > 44).unwrap_or(false);
        if wav_has_data {
            set_finalize_stage("muxing");
            let muxed = rec.stage_dir.join("muxed.mp4");
            let mux_started = Instant::now();
            timings.muxing_ms = None;
            match mux_audio_to_file(&rec.work_path, &wav, &muxed) {
                Ok(true) => {
                    staged_video = muxed;
                    message = "录屏已保存（已合并音频）".to_owned();
                }
                Ok(false) => {
                    mux_failed = true;
                    message = "录屏已保存（音频合并失败，保留纯视频）".to_owned();
                }
                Err(_) => {
                    mux_failed = true;
                    message = "录屏已保存（音频合并失败，保留纯视频）".to_owned();
                }
            }
            timings.muxing_ms = Some(mux_started.elapsed().as_secs_f64() * 1000.0);
        } else {
            message = "录屏已保存（未捕获到音频）".to_owned();
        }
        let _ = fs::remove_file(&wav);
    }

    set_finalize_stage("validating");
    let validating_started = Instant::now();
    timings.validating_ms = None;
    if let Err(err) = validate_mp4_container(&staged_video) {
        timings.validating_ms = Some(validating_started.elapsed().as_secs_f64() * 1000.0);
        timings.total_ms = requested_at.elapsed().as_secs_f64() * 1000.0;
        return finalize_failure(rec, elapsed_sec, format!("录屏校验失败（{err}）"), timings.clone());
    }
    timings.validating_ms = Some(validating_started.elapsed().as_secs_f64() * 1000.0);

    set_finalize_stage("saving");
    let saving_started = Instant::now();
    timings.saving_ms = None;
    let desired = PathBuf::from(&rec.file_path);
    let parent = desired
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(videos_output_dir);
    let stem = desired
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("rec");
    let final_path = if desired.exists() {
        next_unique_recording_path(&parent, stem)
    } else {
        desired
    };
    if let Err(e) = promote_staged_file(&staged_video, &final_path) {
        timings.saving_ms = Some(saving_started.elapsed().as_secs_f64() * 1000.0);
        timings.total_ms = requested_at.elapsed().as_secs_f64() * 1000.0;
        return finalize_failure(rec, elapsed_sec, format!("录屏落盘失败（{e}）"), timings.clone());
    }
    timings.saving_ms = Some(saving_started.elapsed().as_secs_f64() * 1000.0);
    let final_str = final_path.to_string_lossy().into_owned();
    if mux_failed {
        message = "录屏已保存（音频合并失败，保留纯视频）".to_owned();
    }
    timings.cleanup_deferred = true;
    timings.total_ms = requested_at.elapsed().as_secs_f64() * 1000.0;
    rec.cleanup_on_drop = false;

    FinalizeOutcome {
        result: RecordStatusResult {
            ok: true,
            recording: false,
            paused: false,
            elapsed_sec,
            file_path: final_str,
            capture_mode: rec.capture_mode.clone(),
            encoder: rec.encoder.clone(),
            audio: rec.audio_label.clone(),
            message,
        },
        timings: timings.clone(),
        cleanup_stage: Some(rec.stage_dir.clone()),
    }
}

fn finalize_guarded_with(
    mut rec: ActiveRecorder,
    elapsed_sec: u64,
    requested_at: Instant,
    operation: impl FnOnce(&mut ActiveRecorder, u64, Instant, &mut RecordFinalizeTiming) -> FinalizeOutcome,
) -> FinalizeOutcome {
    // Keep ownership outside the unwind boundary. Reaping and cleanup now run
    // once here on panic, so their real timings survive instead of measuring
    // an empty second cleanup after ActiveRecorder::drop.
    let mut timings = RecordFinalizeTiming::started(requested_at);
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        operation(&mut rec, elapsed_sec, requested_at, &mut timings)
    })) {
        Ok(outcome) => outcome,
        Err(_) => {
            reap_failed_recorder(&mut rec, &mut timings);
            timings.total_ms = requested_at.elapsed().as_secs_f64() * 1000.0;
            finalize_failure(&mut rec, elapsed_sec, "录屏封装异常中止".to_owned(), timings)
        }
    }
}

fn finalize_guarded(rec: ActiveRecorder, elapsed_sec: u64, requested_at: Instant) -> FinalizeOutcome {
    finalize_guarded_with(rec, elapsed_sec, requested_at, finalize_active_recorder)
}

fn finalize_spawn_failure(mut rec: ActiveRecorder, elapsed_sec: u64, requested_at: Instant, error: String) -> FinalizeOutcome {
    let mut timings = RecordFinalizeTiming::started(requested_at);
    reap_failed_recorder(&mut rec, &mut timings);
    timings.total_ms = requested_at.elapsed().as_secs_f64() * 1000.0;
    finalize_failure(&mut rec, elapsed_sec, format!("启动后台保存线程失败（{error}）"), timings)
}

fn format_finalize_stage_ms(value: Option<f64>) -> String {
    value.map(|ms| format!("{ms:.1}ms")).unwrap_or_else(|| "na".to_owned())
}

fn emit_finalize_log(result: &RecordStatusResult, timings: &RecordFinalizeTiming) {
    let log_message = format!(
        "record_finalize ok={} total={:.1}ms queue={:.1}ms worker_join={} audio_flush={} muxing={} validating={} saving={} cleanup={:.1}ms cleanup_deferred={} path={} message={:?}",
        result.ok,
        timings.total_ms,
        timings.queue_ms,
        format_finalize_stage_ms(timings.worker_join_ms),
        format_finalize_stage_ms(timings.audio_flush_ms),
        format_finalize_stage_ms(timings.muxing_ms),
        format_finalize_stage_ms(timings.validating_ms),
        format_finalize_stage_ms(timings.saving_ms),
        timings.cleanup_ms,
        timings.cleanup_deferred,
        result.file_path,
        result.message
    );
    let _ = super::PixWitCore::log_viewer_event(log_message);
}

static MF_PREWARM_STARTED: AtomicBool = AtomicBool::new(false);

/// Starts a one-shot background pre-warm of Windows Media Foundation and the
/// `IMFMediaEngineClassFactory` COM server so the first `<Video>` open avoids
/// cold DLL/runtime initialization on the UI thread.
pub fn prewarm_media_foundation() -> bool {
    #[cfg(not(windows))]
    {
        false
    }
    #[cfg(windows)]
    {
        if MF_PREWARM_STARTED.swap(true, Ordering::AcqRel) {
            return false;
        }
        let spawned = thread::Builder::new()
            .name("pixwit-mf-prewarm".to_owned())
            .spawn(|| {
                use windows::Win32::Foundation::S_OK;
                use windows::Win32::Media::MediaFoundation::{
                    CLSID_MFMediaEngineClassFactory, IMFMediaEngineClassFactory, MFSTARTUP_FULL,
                    MFStartup, MF_VERSION,
                };
                use windows::Win32::System::Com::{
                    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
                    CoUninitialize,
                };

                let started = Instant::now();
                let (mf_ok, factory_ok) = unsafe {
                    let init_hr = CoInitializeEx(None, COINIT_MULTITHREADED);
                    let should_uninit = init_hr == S_OK;
                    // Intentionally keep Media Foundation started for the lifetime of the
                    // process (matching nsh-platform-windows) so its refcount stays > 0.
                    let mf_ok = MFStartup(MF_VERSION, MFSTARTUP_FULL).is_ok();
                    let factory_ok = if mf_ok {
                        CoCreateInstance::<_, IMFMediaEngineClassFactory>(
                            &CLSID_MFMediaEngineClassFactory,
                            None,
                            CLSCTX_INPROC_SERVER,
                        )
                        .is_ok()
                    } else {
                        false
                    };
                    if should_uninit {
                        CoUninitialize();
                    }
                    (mf_ok, factory_ok)
                };
                let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
                let _ = super::PixWitCore::log_viewer_event(format!(
                    "mf_prewarm ok={mf_ok} factory={factory_ok} elapsed={elapsed_ms:.1}ms"
                ));
            });
        spawned.is_ok()
    }
}

fn finish_finalize(outcome: FinalizeOutcome) {
    let FinalizeOutcome { result, timings, cleanup_stage } = outcome;
    let (mu, cv) = finalize_slot();
    if cleanup_stage.is_some() {
        if let Ok(mut state) = mu.lock() {
            state.pending_cleanup += 1;
        }
    }
    if let Ok(mut state) = mu.lock() {
        state.active = false;
        state.stage = if result.ok { "done" } else { "failed" }.to_owned();
        state.result = Some(result);
        state.timings = Some(timings);
        state.final_log_pending = true;
    }

    let complete_cleanup = |mu: &'static Mutex<FinalizeState>, cv: &'static Condvar,
                            stage_dir: &Path, cleanup_result: Result<(), String>, cleanup_ms: f64, deferred: bool| {
        let mut terminal_log = None;
        if let Ok(mut state) = mu.lock() {
            let warning = apply_finalize_cleanup(&mut state, stage_dir, cleanup_result, cleanup_ms, deferred);
            if let Some(warning) = warning.as_ref() {
                cleanup_warnings().lock().unwrap_or_else(|e| e.into_inner()).push_back(warning.clone());
            }
            if let (Some(mut result), Some(timings)) = (state.result.clone(), state.timings.clone()) {
                // Preserve the saved result's success message. The independent
                // warning queue owns UI delivery, while the log keeps details.
                if let Some(warning) = warning {
                    result.message.push_str(&format!("；{}", warning.message));
                }
                terminal_log = Some((result, timings));
            }
        }
        if let Some((result, timings)) = terminal_log {
            emit_finalize_log(&result, &timings);
        }
        if let Ok(mut state) = mu.lock() {
            state.final_log_pending = false;
            cv.notify_all();
        }
    };

    if let Some(stage_dir) = cleanup_stage {
        let cleanup_started = Instant::now();
        let cleanup_state = mu;
        let cleanup_cv = cv;
        let stage_for_thread = stage_dir.clone();
        let cleanup_job = thread::Builder::new()
            .name("pixwit-record-cleanup".to_owned())
            .spawn(move || {
                let cleanup_result = cleanup_recording_stage(&stage_for_thread);
                complete_cleanup(
                    cleanup_state,
                    cleanup_cv,
                    &stage_for_thread,
                    cleanup_result,
                    cleanup_started.elapsed().as_secs_f64() * 1000.0,
                    true,
                );
            });
        if cleanup_job.is_err() {
            let cleanup_result = cleanup_recording_stage(&stage_dir);
            complete_cleanup(
                mu,
                cv,
                &stage_dir,
                cleanup_result,
                cleanup_started.elapsed().as_secs_f64() * 1000.0,
                false,
            );
        }
    } else {
        let terminal_log = mu.lock().ok().and_then(|state| {
            state.result.clone().zip(state.timings.clone())
        });
        if let Some((result, timings)) = terminal_log {
            emit_finalize_log(&result, &timings);
        }
        if let Ok(mut state) = mu.lock() {
            state.final_log_pending = false;
            cv.notify_all();
        }
    }
}

/// Requests recording stop without blocking on worker join, WAV flush, or mux.
/// The slow finalization runs on a background thread and is observed through
/// [`poll_recording_finalize`] (or awaited via [`stop_recording_blocking`]).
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
                    capture_mode: String::new(),
                    encoder: String::new(),
                    audio: String::new(),
                    message: "录屏状态锁异常".to_owned(),
                };
            }
        };
        let Some(rec) = guard.take() else {
            return RecordStatusResult {
                ok: false,
                recording: false,
                paused: false,
                elapsed_sec: 0,
                file_path: String::new(),
                capture_mode: String::new(),
                encoder: String::new(),
                audio: String::new(),
                message: "当前未在录屏".to_owned(),
            };
        };
        // Mark finalization active while still holding the recorder slot lock so
        // a concurrent start cannot race ahead of this segment's pending save.
        if let Ok(mut state) = finalize_slot().0.lock() {
            state.active = true;
            state.stage = "finalizing".to_owned();
            state.result = None;
            state.timings = None;
        }
        rec
    };

    let stop_qpc = crate::recording_clock::qpc_now_ticks();
    let snap = active.clock.stop(stop_qpc);
    active.stop_flag.store(true, Ordering::Relaxed);
    let elapsed_sec = snap.active_seconds(active.clock.freq()) as u64;
    let file_path = active.file_path.clone();
    let capture_mode = active.capture_mode.clone();
    let encoder = active.encoder.clone();
    let audio = active.audio_label.clone();

    let requested_at = Instant::now();
    let retained = Arc::new(Mutex::new(Some(active)));
    let retained_for_worker = Arc::clone(&retained);
    let spawn_res = thread::Builder::new()
        .name("pixwit-record-finalize".to_owned())
        .spawn(move || {
            let Some(active) = retained_for_worker.lock().ok().and_then(|mut slot| slot.take()) else {
                return;
            };
            let result = finalize_guarded(active, elapsed_sec, requested_at);
            finish_finalize(result);
        });

    if let Err(spawn_err) = spawn_res {
        let active = retained.lock().unwrap_or_else(|e| e.into_inner())
            .take().expect("recorder retained after finalize spawn failure");
        let outcome = finalize_spawn_failure(active, elapsed_sec, requested_at, spawn_err.to_string());
        let failure = outcome.result.clone();
        finish_finalize(outcome);
        return failure;
    }

    RecordStatusResult {
        ok: true,
        recording: false,
        paused: false,
        elapsed_sec,
        file_path,
        capture_mode,
        encoder,
        audio,
        message: "正在保存录屏…".to_owned(),
    }
}

/// Synchronous variant used on application exit: requests stop if needed and
/// waits for the pending finalization (worker join + audio flush + mux).
pub fn stop_recording_blocking() -> RecordStatusResult {
    let has_active = recorder_slot()
        .lock()
        .map(|g| g.is_some())
        .unwrap_or(false);
    let stop_response = if has_active {
        Some(stop_recording())
    } else {
        None
    };
    let (mu, cv) = finalize_slot();
    let mut state = match mu.lock() {
        Ok(s) => s,
        Err(_) => {
            return RecordStatusResult {
                ok: false,
                recording: false,
                paused: false,
                elapsed_sec: 0,
                file_path: String::new(),
                capture_mode: String::new(),
                encoder: String::new(),
                audio: String::new(),
                message: "录屏保存状态锁异常".to_owned(),
            };
        }
    };
    if stop_response.is_none() && !finalize_in_flight(&state) {
        return RecordStatusResult {
            ok: true,
            recording: false,
            paused: false,
            elapsed_sec: 0,
            file_path: String::new(),
            capture_mode: String::new(),
            encoder: String::new(),
            audio: String::new(),
            message: "当前没有待完成的录屏".to_owned(),
        };
    }
    while !finalize_drained(&state) {
        state = match cv.wait(state) {
            Ok(s) => s,
            Err(poisoned) => poisoned.into_inner(),
        };
    }
    if let Some(result) = state.result.clone() {
        if let Some(mut immediate) = stop_response
            && immediate.ok
            && result.ok
        {
            immediate.file_path = result.file_path;
            immediate.capture_mode = result.capture_mode;
            immediate.encoder = result.encoder;
            immediate.audio = result.audio;
            immediate.elapsed_sec = result.elapsed_sec;
            immediate.message = result.message;
            return immediate;
        }
        return result;
    }
    RecordStatusResult {
        ok: false,
        recording: false,
        paused: false,
        elapsed_sec: 0,
        file_path: String::new(),
        capture_mode: String::new(),
        encoder: String::new(),
        audio: String::new(),
        message: "当前未在录屏".to_owned(),
    }
}

/// Muxes a recorded WAV track into the staged video and writes a fresh MP4
/// inside the staging directory. The user-visible final path is untouched
/// until the container passes validation and is atomically renamed.
fn mux_audio_to_file(video_path: &Path, wav_path: &Path, out_path: &Path) -> Result<bool, String> {
    let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
        return Err("ffmpeg missing".to_owned());
    };
    let _ = fs::remove_file(out_path);

    let mut cmd = Command::new(&ffmpeg);
    configure_hidden(&mut cmd);
    for arg in crate::wasapi_audio::build_mux_args(video_path, wav_path, out_path) {
        cmd.arg(arg);
    }
    let status = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("mux spawn failed: {e}"))?;
    if !status.success()
        || !out_path.exists()
        || fs::metadata(out_path).map(|m| m.len() == 0).unwrap_or(true)
    {
        let _ = fs::remove_file(out_path);
        return Ok(false);
    }
    Ok(true)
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

pub fn extract_video_frame_bytes(input: &Path, time_sec: f64, max_width: u32) -> Result<Vec<u8>, String> {
    let safe_t = time_sec.max(0.0);
    let safe_w = max_width.clamp(120, 1280);
    let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
        return Err("未找到 ffmpeg.exe".to_owned());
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

    let result = match cmd.output() {
        Ok(o) if o.status.success() && tmp_jpg.is_file() => match fs::read(&tmp_jpg) {
            Ok(bytes) if !bytes.is_empty() => Ok(bytes),
            _ => Err("无法读取预览帧文件".to_owned()),
        },
        Ok(o) => {
            let err_msg = String::from_utf8_lossy(&o.stderr).trim().to_owned();
            Err(if err_msg.is_empty() {
                "无法解码该时间点画面".to_owned()
            } else {
                err_msg
            })
        }
        Err(e) => Err(format!("抽帧失败: {e}")),
    };
    let _ = fs::remove_file(&tmp_jpg);
    result
}

pub fn extract_video_frame(input: &Path, time_sec: f64, max_width: u32) -> FramePreviewResult {
    let safe_t = time_sec.max(0.0);
    match extract_video_frame_bytes(input, safe_t, max_width) {
        Ok(bytes) => FramePreviewResult {
            ok: true,
            time_sec: safe_t,
            data_url: format!("data:image/jpeg;base64,{}", crate::base64_encode(&bytes)),
            error: None,
        },
        Err(err) => FramePreviewResult {
            ok: false,
            time_sec: safe_t,
            data_url: String::new(),
            error: Some(err),
        },
    }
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
                        let should_store = req_id == st.latest_seq;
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
                        let should_store = req_id == st.latest_seq;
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

struct ProbeWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf)>,
    latest_done: Option<AsyncVideoProbeResult>,
}

struct ProbeWorker {
    pair: Arc<(Mutex<ProbeWorkerState>, Condvar)>,
}

static PROBE_WORKER: OnceLock<ProbeWorker> = OnceLock::new();

fn probe_worker() -> &'static ProbeWorker {
    PROBE_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(ProbeWorkerState {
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
                if let Some((req_id, path)) = task {
                    let res = probe_video(&path);
                    if let Ok(mut st) = lock.lock() {
                        st.busy = st.pending.is_some();
                        let should_store = req_id == st.latest_seq;
                        if should_store {
                            st.latest_done = Some(AsyncVideoProbeResult {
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
        ProbeWorker { pair }
    })
}

pub fn request_video_probe_async(input: &Path) -> AsyncRequestToken {
    let worker = probe_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return AsyncRequestToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, input.to_path_buf()));
    cvar.notify_one();
    AsyncRequestToken { request_id: seq }
}

pub fn poll_video_probe() -> AsyncVideoProbeResult {
    let worker = probe_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncVideoProbeResult {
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
        AsyncVideoProbeResult {
            ready: false,
            in_flight,
            request_id: 0,
            result: None,
        }
    }
}

struct TimelineWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf, f64)>,
    latest_done: Option<AsyncVideoTimelineResult>,
}

struct TimelineWorker {
    pair: Arc<(Mutex<TimelineWorkerState>, Condvar)>,
}

static TIMELINE_WORKER: OnceLock<TimelineWorker> = OnceLock::new();

fn timeline_worker() -> &'static TimelineWorker {
    TIMELINE_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(TimelineWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let _ = thread::Builder::new()
            .name("pixwit-timeline".to_owned())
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
                    if let Some((req_id, path, duration)) = task {
                        let res = extract_video_timeline(&path, duration);
                        if let Ok(mut st) = lock.lock() {
                            st.busy = st.pending.is_some();
                            let should_store = req_id == st.latest_seq;
                            if should_store {
                                st.latest_done = Some(AsyncVideoTimelineResult {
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
        TimelineWorker { pair }
    })
}

pub fn request_video_timeline_async(
    input: &Path,
    duration_sec: f64,
) -> AsyncRequestToken {
    let worker = timeline_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return AsyncRequestToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, input.to_path_buf(), duration_sec));
    cvar.notify_one();
    AsyncRequestToken { request_id: seq }
}

pub fn poll_video_timeline() -> AsyncVideoTimelineResult {
    let worker = timeline_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncVideoTimelineResult {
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
        AsyncVideoTimelineResult {
            ready: false,
            in_flight,
            request_id: 0,
            result: None,
        }
    }
}

// Do not start unused workers, wait for decoding, or cancel confirmed exports.
macro_rules! invalidate_viewer_worker {
    ($slot:expr) => {
        if let Some(worker) = $slot.get() {
            let mut state = worker.pair.0.lock().unwrap_or_else(|err| err.into_inner());
            state.latest_seq = state.latest_seq.saturating_add(1);
            state.pending = None;
            state.latest_done = None;
            state.busy = false;
        }
    };
}

pub fn release_viewer_resources() {
    invalidate_viewer_worker!(PREVIEW_WORKER);
    invalidate_viewer_worker!(FILMSTRIP_WORKER);
    invalidate_viewer_worker!(PROBE_WORKER);
    invalidate_viewer_worker!(TIMELINE_WORKER);
    invalidate_viewer_worker!(GIF_FRAMES_WORKER);
}

pub const GIF_MAX_DECODE_FRAMES: usize = 240;
const GIF_PREVIEW_WIDTH: u32 = 96;

fn decode_gif_frames_impl(path: &Path, with_previews: bool) -> GifFramesResult {
    use image::AnimationDecoder;
    let path_str = path.to_string_lossy().into_owned();
    let fail = |msg: String| GifFramesResult {
        ok: false,
        path: path_str.clone(),
        width: 0,
        height: 0,
        total_duration_ms: 0,
        frames: Vec::new(),
        truncated: false,
        error: Some(msg.clone()),
        message: msg,
    };
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) => return fail(format!("无法打开 GIF 文件: {e}")),
    };
    let decoder = match image::codecs::gif::GifDecoder::new(BufReader::new(file)) {
        Ok(d) => d,
        Err(e) => return fail(format!("无法解析 GIF 文件: {e}")),
    };
    let mut frames: Vec<GifFramePreview> = Vec::new();
    let mut truncated = false;
    let mut canvas_w = 0u32;
    let mut canvas_h = 0u32;
    let mut total_ms: u64 = 0;
    for frame_res in decoder.into_frames() {
        let frame = match frame_res {
            Ok(f) => f,
            Err(e) => return fail(format!("解码 GIF 帧失败: {e}")),
        };
        if frames.len() >= GIF_MAX_DECODE_FRAMES {
            truncated = true;
            break;
        }
        let delay_ms = u32::try_from(
            std::time::Duration::from(frame.delay()).as_millis().min(u32::MAX as u128),
        )
        .unwrap_or(u32::MAX);
        let buffer = frame.buffer();
        let fw = buffer.width();
        let fh = buffer.height();
        canvas_w = canvas_w.max(fw);
        canvas_h = canvas_h.max(fh);
        let data_url = if with_previews {
            let thumb = image::imageops::thumbnail(buffer, GIF_PREVIEW_WIDTH, GIF_PREVIEW_WIDTH);
            let mut bytes: Vec<u8> = Vec::new();
            let dyn_img = image::DynamicImage::ImageRgba8(thumb);
            if let Err(e) = dyn_img.write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            ) {
                return fail(format!("生成 GIF 帧预览失败: {e}"));
            }
            format!("data:image/png;base64,{}", super::base64_encode(&bytes))
        } else {
            String::new()
        };
        total_ms = total_ms.saturating_add(delay_ms as u64);
        frames.push(GifFramePreview {
            index: frames.len() as u32,
            delay_ms,
            width: fw,
            height: fh,
            data_url,
        });
    }
    if frames.is_empty() {
        return fail("GIF 中没有可编辑的动画帧".to_owned());
    }
    GifFramesResult {
        ok: true,
        path: path_str,
        width: canvas_w,
        height: canvas_h,
        total_duration_ms: total_ms,
        message: format!(
            "已解码 {} 帧（{}×{}，{} ms）{}",
            frames.len(),
            canvas_w,
            canvas_h,
            total_ms,
            if truncated { "，已截断至预览上限" } else { "" }
        ),
        frames,
        truncated,
        error: None,
    }
}

pub fn decode_gif_frames(path: &Path) -> GifFramesResult {
    decode_gif_frames_impl(path, true)
}

fn run_gif_decode(path: &Path, decode: impl FnOnce(&Path) -> GifFramesResult) -> GifFramesResult {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| decode(path)))
        .unwrap_or_else(|_| GifFramesResult {
            ok: false,
            path: path.to_string_lossy().into_owned(),
            width: 0,
            height: 0,
            total_duration_ms: 0,
            frames: Vec::new(),
            truncated: false,
            error: Some("GIF 解码线程异常退出".to_owned()),
            message: "GIF 解码失败".to_owned(),
        })
}

fn run_gif_edit(edit: impl FnOnce() -> GifEditStatus) -> GifEditStatus {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(edit))
        .unwrap_or_else(|_| GifEditStatus {
            ok: false,
            active: false,
            output_path: String::new(),
            frame_count: 0,
            message: "GIF 导出线程异常退出".to_owned(),
        })
}

struct GifFramesWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<(u64, PathBuf)>,
    latest_done: Option<AsyncGifFramesResult>,
}

struct GifFramesWorker {
    pair: Arc<(Mutex<GifFramesWorkerState>, Condvar)>,
}

static GIF_FRAMES_WORKER: OnceLock<GifFramesWorker> = OnceLock::new();

fn gif_frames_worker() -> &'static GifFramesWorker {
    GIF_FRAMES_WORKER.get_or_init(|| {
        let pair = Arc::new((
            Mutex::new(GifFramesWorkerState {
                latest_seq: 0,
                busy: false,
                pending: None,
                latest_done: None,
            }),
            Condvar::new(),
        ));
        let worker_pair = Arc::clone(&pair);
        let _ = thread::Builder::new()
            .name("pixwit-gif-decode".to_owned())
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
                        let res = run_gif_decode(&path, decode_gif_frames);
                        if let Ok(mut st) = lock.lock() {
                            st.busy = st.pending.is_some();
                            let should_store = req_id == st.latest_seq;
                            if should_store {
                                st.latest_done = Some(AsyncGifFramesResult {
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
        GifFramesWorker { pair }
    })
}

pub fn request_gif_frames_async(path: &Path) -> AsyncRequestToken {
    let worker = gif_frames_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.lock() else {
        return AsyncRequestToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.busy = true;
    st.pending = Some((seq, path.to_path_buf()));
    cvar.notify_one();
    AsyncRequestToken { request_id: seq }
}

pub fn poll_gif_frames() -> AsyncGifFramesResult {
    let worker = gif_frames_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.lock() else {
        return AsyncGifFramesResult {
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
        AsyncGifFramesResult {
            ready: false,
            in_flight,
            request_id: 0,
            result: None,
        }
    }
}

/// Edits an animated GIF frame-by-frame: the ordered `frames` list selects and
/// duplicates source frame indices, optionally overriding per-frame delays.
/// Encoding happens into a hidden partial sibling and is promoted atomically.
pub fn edit_gif_frames(req: &GifEditRequest) -> GifEditStatus {
    use image::AnimationDecoder;
    let input = Path::new(req.input_path.trim());
    if !input.is_file() {
        return GifEditStatus {
            ok: false,
            active: false,
            output_path: String::new(),
            frame_count: 0,
            message: format!("GIF 文件不存在: {}", req.input_path),
        };
    }
    if req.frames.is_empty() {
        return GifEditStatus {
            ok: false,
            active: false,
            output_path: String::new(),
            frame_count: 0,
            message: "至少保留一帧".to_owned(),
        };
    }
    let file = match fs::File::open(input) {
        Ok(f) => f,
        Err(e) => {
            return GifEditStatus {
                ok: false,
                active: false,
                output_path: String::new(),
                frame_count: 0,
                message: format!("无法打开 GIF: {e}"),
            };
        }
    };
    let decoder = match image::codecs::gif::GifDecoder::new(BufReader::new(file)) {
        Ok(d) => d,
        Err(e) => {
            return GifEditStatus {
                ok: false,
                active: false,
                output_path: String::new(),
                frame_count: 0,
                message: format!("无法解析 GIF: {e}"),
            };
        }
    };
    let mut source_frames: Vec<(image::RgbaImage, u32)> = Vec::new();
    for frame_res in decoder.into_frames() {
        match frame_res {
            Ok(frame) => {
                let delay_ms = std::time::Duration::from(frame.delay())
                    .as_millis()
                    .min(u32::MAX as u128) as u32;
                source_frames.push((frame.into_buffer(), delay_ms));
                if source_frames.len() >= GIF_MAX_DECODE_FRAMES {
                    break;
                }
            }
            Err(e) => {
                return GifEditStatus {
                    ok: false,
                    active: false,
                    output_path: String::new(),
                    frame_count: 0,
                    message: format!("解码 GIF 帧失败: {e}"),
                };
            }
        }
    }
    if source_frames.is_empty() {
        return GifEditStatus {
            ok: false,
            active: false,
            output_path: String::new(),
            frame_count: 0,
            message: "GIF 中没有动画帧".to_owned(),
        };
    }
    for (pos, item) in req.frames.iter().enumerate() {
        if item.source_index as usize >= source_frames.len() {
            return GifEditStatus {
                ok: false,
                active: false,
                output_path: String::new(),
                frame_count: 0,
                message: format!(
                    "第 {} 项引用了不存在的源帧 {}（共 {} 帧）",
                    pos + 1,
                    item.source_index,
                    source_frames.len()
                ),
            };
        }
    }
    let format = "gif".to_owned();
    let out_path = match resolve_output_path(
        input,
        req.output_dir.trim(),
        req.output_name.trim(),
        &format,
        &req.conflict_policy,
    ) {
        Ok(p) => p,
        Err(msg) => {
            return GifEditStatus {
                ok: false,
                active: false,
                output_path: String::new(),
                frame_count: 0,
                message: msg,
            };
        }
    };
    let partial = partial_sibling_path(&out_path);
    let encode_res: Result<(), String> = (|| {
        let out_file = fs::OpenOptions::new().write(true).create_new(true).open(&partial)
            .map_err(|e| format!("创建 GIF 临时文件失败: {e}"))?;
        let mut partial_cleanup = RemovePartialOnDrop(Some(partial.clone()));
        let mut encoder = image::codecs::gif::GifEncoder::new_with_speed(out_file, 10);
        encoder
            .set_repeat(image::codecs::gif::Repeat::Infinite)
            .map_err(|e| format!("写入 GIF 循环标记失败: {e}"))?;
        for item in &req.frames {
            let src = &source_frames[item.source_index as usize];
            let delay_ms = if item.delay_ms == 0 {
                src.1.max(10)
            } else {
                item.delay_ms.clamp(10, 60_000)
            };
            let delay = image::Delay::from_numer_denom_ms(delay_ms, 1);
            let frame = image::Frame::from_parts(src.0.clone(), 0, 0, delay);
            encoder
                .encode_frame(frame)
                .map_err(|e| format!("编码 GIF 帧失败: {e}"))?;
        }
        drop(encoder);
        let written = fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
        if written < 16 {
            return Err("GIF 输出文件为空".to_owned());
        }
        let bytes = fs::read(&partial).map_err(|e| format!("读取 GIF 临时文件失败: {e}"))?;
        if !bytes.starts_with(b"GIF87a") && !bytes.starts_with(b"GIF89a") {
            return Err("GIF 输出缺少文件头".to_owned());
        }
        if let Err(e) = fs::rename(&partial, &out_path) {
            return Err(format!("写入最终 GIF 失败: {e}"));
        }
        partial_cleanup.0 = None;
        Ok(())
    })();
    if let Err(msg) = encode_res {
        return GifEditStatus {
            ok: false,
            active: false,
            output_path: String::new(),
            frame_count: 0,
            message: msg,
        };
    }
    GifEditStatus {
        ok: true,
        active: false,
        output_path: out_path.to_string_lossy().into_owned(),
        frame_count: req.frames.len() as u32,
        message: format!("GIF 逐帧导出成功（{} 帧）", req.frames.len()),
    }
}

static GIF_EDIT_STATUS: OnceLock<Mutex<GifEditStatus>> = OnceLock::new();

fn gif_edit_status_slot() -> &'static Mutex<GifEditStatus> {
    GIF_EDIT_STATUS.get_or_init(|| Mutex::new(GifEditStatus::default()))
}

pub fn start_gif_frame_export(req: GifEditRequest) -> GifEditStatus {
    {
        let Ok(mut st) = gif_edit_status_slot().lock() else {
            return GifEditStatus {
                ok: false,
                active: false,
                output_path: String::new(),
                frame_count: 0,
                message: "GIF 导出状态锁异常".to_owned(),
            };
        };
        if st.active {
            return st.clone();
        }
        *st = GifEditStatus {
            ok: true,
            active: true,
            output_path: String::new(),
            frame_count: req.frames.len() as u32,
            message: "正在逐帧编码 GIF...".to_owned(),
        };
    }
    let spawn_res = thread::Builder::new()
        .name("pixwit-gif-edit".to_owned())
        .spawn(move || {
            let result = run_gif_edit(|| edit_gif_frames(&req));
            if let Ok(mut st) = gif_edit_status_slot().lock() {
                *st = result;
            }
        });
    if let Err(e) = spawn_res {
        let fail = GifEditStatus {
            ok: false,
            active: false,
            output_path: String::new(),
            frame_count: 0,
            message: format!("启动 GIF 导出线程失败: {e}"),
        };
        if let Ok(mut st) = gif_edit_status_slot().lock() {
            *st = fail.clone();
        }
        return fail;
    }
    gif_edit_status_slot()
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default()
}

pub fn get_gif_frame_export_status() -> GifEditStatus {
    gif_edit_status_slot()
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default()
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
                "-movflags",
                "+faststart",
            ])
            .arg(&out_path);
    } else {
        let s = start_sec.max(0.0);
        cmd.arg("-y").args(["-ss", &format!("{s:.3}")]).arg("-i").arg(input);
        if end_sec > s + 0.05 {
            cmd.args(["-to", &format!("{end_sec:.3}")]);
        }
        cmd.args([
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "21",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
        ])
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
    let _wake_lock = crate::wake_lock::WakeLockGuard::acquire_system();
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
    duration_sec: f64,
) -> Result<Child, String> {
    let input = Path::new(req.input_path.trim());
    let mut cmd = Command::new(ffmpeg);
    configure_hidden(&mut cmd);
    cmd.arg("-y").args(["-progress", "pipe:1", "-nostats", "-loglevel", "error"]);

    let crf_str = req.mp4_crf.clamp(16, 32).to_string();
    let is_gif = req.format.eq_ignore_ascii_case("gif");
    let is_cut_middle = req.mode == "cut_middle";
    let speed = normalize_export_speed(req.speed);
    let speed_changed = (speed - 1.0).abs() > 1e-6;

    // Effective segments: explicit multi-cuts win; speed-adjusted cut_middle is
    // rewritten into the same segment pipeline so audio tempo stays in sync.
    let mut effective_segments = req.segments.clone();
    if effective_segments.is_empty() && is_cut_middle && speed_changed {
        let cs = req.cut_start.max(0.05).min(duration_sec - 0.1);
        let ce = req.cut_end.min(duration_sec - 0.05).max(cs + 0.1);
        effective_segments.push(ExportSegment {
            start_sec: 0.0,
            end_sec: cs,
        });
        if ce < duration_sec - 0.05 {
            effective_segments.push(ExportSegment {
                start_sec: ce,
                end_sec: duration_sec,
            });
        }
    }

    if !effective_segments.is_empty() {
        if is_gif {
            let filter = build_segments_gif_filter(&effective_segments, speed, req.fps, req.max_width);
            cmd.arg("-i")
                .arg(input)
                .args(["-filter_complex", &filter, "-map", "[gout]"])
                .arg(out_path);
        } else if req.keep_audio && has_audio {
            let filter = build_segments_filter(&effective_segments, speed, true, true);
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
                    "-movflags",
                    "+faststart",
                ])
                .arg(out_path);
        } else {
            let filter = build_segments_filter(&effective_segments, speed, false, has_audio);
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
                    "-movflags",
                    "+faststart",
                ])
                .arg(out_path);
        }
    } else if is_cut_middle {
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
                    "-movflags",
                    "+faststart",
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
                    "-movflags",
                    "+faststart",
                ])
                .arg(out_path);
        }
    } else {
        let s = req.start_sec.max(0.0);
        let dur = (req.end_sec - s).max(0.05);
        // Trim the *input* segment before filters so slow motion (speed < 1)
        // is allowed to expand beyond the source duration. Using `-t` after
        // `-i` would truncate the output to `dur` and cut off slow-mo tails.
        if s > 0.0 {
            cmd.args(["-ss", &format!("{s:.3}")]);
        }
        cmd.args(["-t", &format!("{dur:.3}")]).arg("-i").arg(input);
        if is_gif {
            let filter = if speed_changed {
                format!("setpts=PTS/{speed:.4},{}", build_gif_filter(req.fps, req.max_width))
            } else {
                build_gif_filter(req.fps, req.max_width)
            };
            cmd.args(["-vf", &filter]).arg(out_path);
        } else {
            if speed_changed {
                cmd.args(["-vf", &format!("setpts=PTS/{speed:.4}")]);
            }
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
                if speed_changed {
                    cmd.args(["-af", &atempo_filter_chain(speed)]);
                }
                cmd.args(["-c:a", "aac"]);
            } else {
                cmd.arg("-an");
            }
            cmd.args(["-movflags", "+faststart"]).arg(out_path);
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

    let expected_dur = match validate_export_config(&req, probe.duration_sec) {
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

    let child = match spawn_export_ffmpeg(&ffmpeg, &req, &out_path, probe.has_audio, probe.duration_sec) {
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
        let _wake_lock = crate::wake_lock::WakeLockGuard::acquire_system();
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

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoTimelineResult {
    pub ok: bool,
    pub path: String,
    pub duration_sec: f64,
    pub keyframes_sec: Vec<f64>,
    pub audio_peaks: Vec<f64>,
    pub peaks_per_sec: f64,
    pub message: String,
}

/// Computes RMS-normalized audio peaks from signed 16-bit mono PCM samples.
pub fn compute_audio_peaks(
    pcm: &[i16],
    sample_rate: u32,
    peaks_per_sec: u32,
    max_peaks: usize,
) -> Vec<f64> {
    let pps = peaks_per_sec.clamp(4, 100);
    let window = ((sample_rate / pps).max(1)) as usize;
    if pcm.is_empty() || window == 0 {
        return Vec::new();
    }
    let mut rms_values: Vec<f64> = Vec::new();
    for chunk in pcm.chunks(window) {
        if chunk.is_empty() {
            continue;
        }
        let sum_sq: f64 = chunk
            .iter()
            .map(|&v| {
                let f = v as f64 / 32768.0;
                f * f
            })
            .sum();
        rms_values.push((sum_sq / chunk.len() as f64).sqrt());
        if rms_values.len() >= max_peaks.max(1) {
            break;
        }
    }
    let max = rms_values.iter().cloned().fold(0.0f64, f64::max);
    if max <= 1e-6 {
        return vec![0.0; rms_values.len()];
    }
    rms_values
        .into_iter()
        .map(|v| ((v / max) * 1000.0).round() / 1000.0)
        .collect()
}

/// Extracts video keyframe timestamps (ffprobe) and a compact peak waveform
/// (ffmpeg mono 8 kHz PCM) for timeline/waveform rendering.
pub fn extract_video_timeline(path: &Path, duration_hint_sec: f64) -> VideoTimelineResult {
    let path_str = path.to_string_lossy().into_owned();
    let fail = |msg: String| VideoTimelineResult {
        ok: false,
        path: path_str.clone(),
        duration_sec: duration_hint_sec.max(0.0),
        keyframes_sec: Vec::new(),
        audio_peaks: Vec::new(),
        peaks_per_sec: 20.0,
        message: msg,
    };
    if !path.is_file() {
        return fail(format!("视频文件不存在: {path_str}"));
    }
    let duration = if duration_hint_sec.is_finite() && duration_hint_sec > 0.05 {
        duration_hint_sec
    } else {
        probe_video(path).duration_sec
    };

    let mut keyframes: Vec<f64> = Vec::new();
    if let Some(ffprobe) = discover_tool("ffprobe.exe") {
        let mut cmd = Command::new(ffprobe);
        configure_hidden(&mut cmd);
        cmd.args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-skip_frame",
            "nokey",
            "-show_entries",
            "frame=pts_time",
            "-of",
            "csv=p=0",
        ])
        .arg(path);
        if let Ok(out) = cmd.output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let token = line.split(',').next().unwrap_or("").trim();
                if let Ok(t) = token.parse::<f64>()
                    && t.is_finite()
                    && t >= 0.0
                    && (duration <= 0.0 || t <= duration + 0.05)
                {
                    if keyframes.last().map(|&p| (t - p).abs() < 0.02).unwrap_or(false) {
                        continue;
                    }
                    keyframes.push((t * 1000.0).round() / 1000.0);
                    if keyframes.len() >= 800 {
                        break;
                    }
                }
            }
        }
    }

    let mut peaks: Vec<f64> = Vec::new();
    let mut audio_error: Option<String> = None;
    if let Some(ffmpeg) = discover_tool("ffmpeg.exe") {
        let mut cmd = Command::new(ffmpeg);
        configure_hidden(&mut cmd);
        cmd.args(["-v", "error", "-i"])
            .arg(path)
            .args(["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]);
        match cmd.output() {
            Ok(out) if out.status.success() => {
                let mut samples: Vec<i16> = Vec::with_capacity(out.stdout.len() / 2);
                for pair in out.stdout.chunks_exact(2) {
                    samples.push(i16::from_le_bytes([pair[0], pair[1]]));
                }
                let max_peaks = ((duration.max(1.0) * 20.0).ceil() as usize).clamp(20, 2400);
                peaks = compute_audio_peaks(&samples, 8000, 20, max_peaks);
            }
            Ok(out) => {
                audio_error = Some(format!(
                    "音频解码失败: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ));
            }
            Err(e) => audio_error = Some(format!("启动音频解码失败: {e}")),
        }
    } else {
        audio_error = Some("未找到 ffmpeg.exe".to_owned());
    }

    let message = match (&audio_error, peaks.is_empty(), keyframes.len()) {
        (_, true, k) if k == 0 => format!("未提取到关键帧或音频波形（视频可能无音轨）: {}", audio_error.unwrap_or_default()),
        (_, true, k) => format!("已提取 {k} 个关键帧（无音轨或音频不可用）"),
        (_, false, k) => format!("已提取 {k} 个关键帧与 {} 个音频峰值", peaks.len()),
    };
    VideoTimelineResult {
        ok: true,
        path: path_str,
        duration_sec: duration,
        keyframes_sec: keyframes,
        audio_peaks: peaks,
        peaks_per_sec: 20.0,
        message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gif_partial_cleanup_on_panic_preserves_final_output() {
        let dir = std::env::temp_dir().join(format!("pixwit-gif-panic-{}-{}", std::process::id(), NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&dir).unwrap();
        let output = dir.join("confirmed.gif");
        let partial = dir.join("partial.gif");
        fs::write(&output, b"existing output").unwrap();
        let result = std::panic::catch_unwind(|| {
            let _cleanup = RemovePartialOnDrop(Some(partial.clone()));
            let mut file = fs::File::create(&partial).unwrap();
            file.write_all(b"incomplete GIF").unwrap();
            panic!("injected GIF encoder panic");
        });
        assert!(result.is_err());
        assert!(!partial.exists());
        assert_eq!(fs::read(&output).unwrap(), b"existing output");

        // A later successful job promotes and disarms its cleanup guard.
        let mut cleanup = RemovePartialOnDrop(Some(partial.clone()));
        fs::write(&partial, b"completed GIF").unwrap();
        let completed = dir.join("completed.gif");
        fs::rename(&partial, &completed).unwrap();
        cleanup.0 = None;
        drop(cleanup);
        assert_eq!(fs::read(&completed).unwrap(), b"completed GIF");
        assert_eq!(fs::read(&output).unwrap(), b"existing output");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn viewer_release_invalidates_late_media_results() {
        let slot = OnceLock::<PreviewWorker>::new();
        invalidate_viewer_worker!(slot);
        assert!(slot.get().is_none());
        let worker = slot.get_or_init(|| PreviewWorker {
            pair: Arc::new((Mutex::new(PreviewWorkerState {
                latest_seq: 12, busy: true,
                pending: Some((12, PathBuf::from("old.mp4"), 0.0, 96)),
                latest_done: Some(AsyncFramePreviewResult {
                    ready: true, in_flight: false, request_id: 11, ok: true,
                    time_sec: 0.0, data_url: "data:image/png;base64,AAAA".to_owned(), error: None,
                }),
            }), Condvar::new())),
        });
        invalidate_viewer_worker!(slot);
        let state = worker.pair.0.lock().unwrap();
        assert_ne!(state.latest_seq, 12);
        assert!(!state.busy && state.pending.is_none() && state.latest_done.is_none());
    }

    #[test]
    fn gif_worker_panics_return_failures_and_unlock_export() {
        let path = Path::new("input.gif");
        let decoded = run_gif_decode(path, |_| panic!("injected decode panic"));
        assert!(!decoded.ok && decoded.frames.is_empty());
        assert_eq!(decoded.path, "input.gif");
        assert!(decoded.error.is_some());
        let edited = run_gif_edit(|| panic!("injected export panic"));
        assert!(!edited.active && !edited.ok);
        assert!(edited.output_path.is_empty());
    }

    #[test]
    fn test_h264_encoder_args_and_fx_overlay_rendering() {
        assert_eq!(H264_ENCODER_CANDIDATES.last().copied(), Some("libx264"));
        let amf = h264_encoder_args("h264_amf");
        assert!(amf.windows(2).any(|w| w[0] == "-c:v" && w[1] == "h264_amf"));
        assert!(amf.windows(2).any(|w| w[0] == "-pix_fmt" && w[1] == "yuv420p"));
        let software = h264_encoder_args("libx264");
        assert!(software.windows(2).any(|w| w[0] == "-c:v" && w[1] == "libx264"));
        assert!(software.windows(2).any(|w| w[0] == "-preset" && w[1] == "ultrafast"));
        let unknown = h264_encoder_args("unknown_codec");
        assert_eq!(unknown[1], "libx264");

        assert_eq!(format_key_badge("C", true, false, true, false), "Ctrl + Shift + C");
        assert_eq!(format_key_badge("F5", false, true, false, false), "Alt + F5");
        assert_eq!(format_key_badge(" A ", true, true, true, true), "Ctrl + Alt + Shift + Win + A");
        assert_eq!(format_key_badge("", true, false, false, false), "Ctrl");

        // Click ripple: only the ring band is blended, the center stays untouched.
        let (w, h) = (100i32, 100i32);
        let mut buf = vec![0u8; (w * h * 4) as usize];
        draw_ring_top_left(&mut buf, w, h, 50.0, 50.0, 20.0, 3.0, [0x5E, 0x3F, 0xF4, 255], 0.8);
        let center_idx = ((50 * w + 50) * 4) as usize;
        assert_eq!(&buf[center_idx..center_idx + 4], &[0, 0, 0, 0]);
        let ring_idx = ((30 * w + 50) * 4) as usize;
        assert!(buf[ring_idx] > 60 && buf[ring_idx + 1] > 40 && buf[ring_idx + 2] > 150);
        assert_eq!(buf[ring_idx + 3], 255);
        // Out-of-bounds centers and tiny buffers are handled defensively.
        draw_ring_top_left(&mut buf, w, h, -50.0, 500.0, 10.0, 2.0, [255, 255, 255, 255], 1.0);
        draw_ring_top_left(&mut [], w, h, 10.0, 10.0, 5.0, 1.0, [255, 255, 255, 255], 1.0);
    }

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
    fn test_async_probe_result_serializes_nested_probe() {
        let res = AsyncVideoProbeResult {
            ready: true,
            in_flight: false,
            request_id: 7,
            result: Some(VideoProbeResult {
                ok: true,
                path: "C:\\videos\\demo.mp4".to_owned(),
                duration_sec: 4.5,
                width: 1280,
                height: 720,
                file_size: 1024,
                has_audio: true,
                error: None,
            }),
        };
        let value = serde_json::to_value(&res).expect("serialize async probe");
        assert_eq!(value["requestId"], 7);
        assert_eq!(value["ready"], true);
        assert_eq!(value["inFlight"], false);
        assert_eq!(value["result"]["durationSec"], 4.5);
        assert_eq!(value["result"]["hasAudio"], true);
    }

    #[test]
    fn test_compute_audio_peaks_normalization() {
        // 8000 Hz, 20 windows/sec => 400 samples per window.
        // First half silence, second half full-scale square wave.
        let mut pcm = vec![0i16; 8000 * 2];
        for s in &mut pcm[8000..] {
            *s = 16000;
        }
        let peaks = compute_audio_peaks(&pcm, 8000, 20, 100);
        assert_eq!(peaks.len(), 40);
        assert_eq!(peaks[0], 0.0);
        assert_eq!(peaks[19], 0.0);
        assert_eq!(peaks[20], 1.0);
        assert_eq!(peaks[39], 1.0);
        let capped = compute_audio_peaks(&pcm, 8000, 20, 10);
        assert_eq!(capped.len(), 10);
        assert!(compute_audio_peaks(&[], 8000, 20, 10).is_empty());
        assert!(compute_audio_peaks(&vec![0i16; 1600], 8000, 20, 10).iter().all(|&p| p == 0.0));
    }

    #[test]
    fn test_extract_video_timeline_missing_file_fails() {
        let res = extract_video_timeline(Path::new("Z:/missing-pixwit-video.mp4"), 0.0);
        assert!(!res.ok);
        assert!(res.keyframes_sec.is_empty());
        assert!(res.audio_peaks.is_empty());
    }

    #[test]
    fn test_segments_speed_validation_and_filters() {
        let base_req = |segments: Vec<ExportSegment>, speed: f64| ExportRequest {
            input_path: "C:\\videos\\demo.mp4".to_owned(),
            format: "mp4".to_owned(),
            mode: "keep".to_owned(),
            start_sec: 0.0,
            end_sec: 10.0,
            cut_start: 0.0,
            cut_end: 0.0,
            fps: 15,
            max_width: 640,
            mp4_crf: 21,
            keep_audio: true,
            output_dir: String::new(),
            output_name: "out".to_owned(),
            conflict_policy: "rename".to_owned(),
            segments,
            speed,
        };
        let segs = vec![
            ExportSegment { start_sec: 0.0, end_sec: 2.0 },
            ExportSegment { start_sec: 5.0, end_sec: 8.0 },
        ];
        let req = base_req(segs.clone(), 1.5);
        let dur = validate_export_config(&req, 10.0).expect("segments valid");
        assert!((dur - (5.0 / 1.5)).abs() < 1e-3, "dur={dur}");

        let overlap = vec![
            ExportSegment { start_sec: 0.0, end_sec: 4.0 },
            ExportSegment { start_sec: 3.0, end_sec: 6.0 },
        ];
        assert!(validate_export_config(&base_req(overlap, 1.0), 10.0).is_err());
        assert!(validate_export_config(&base_req(segs.clone(), 8.0), 10.0).is_err());
        let oob = vec![ExportSegment { start_sec: 9.0, end_sec: 12.0 }];
        assert!(validate_export_config(&base_req(oob, 1.0), 10.0).is_err());

        let filter = build_segments_filter(&segs, 1.5, true, true);
        assert!(filter.contains("trim=0.000:2.000"), "filter={filter}");
        assert!(filter.contains("trim=5.000:8.000"), "filter={filter}");
        assert!(filter.contains("atempo=1.5000"), "filter={filter}");
        assert!(filter.contains("concat=n=2:v=1:a=1[vout][aout]"), "filter={filter}");
        let video_only = build_segments_filter(&segs, 2.0, false, true);
        assert!(video_only.contains("concat=n=2:v=1:a=0[vout]"), "filter={video_only}");
        assert!(!video_only.contains("atempo"));
        let gif = build_segments_gif_filter(&segs, 1.0, 12, 320);
        assert!(gif.contains("concat=n=2:v=1:a=0[vcat]"), "gif={gif}");
        assert!(gif.contains("palettegen"));

        // Serde backwards-compatibility: legacy request JSON without new fields.
        let legacy = r#"{"inputPath":"a.mp4","format":"mp4","mode":"keep","startSec":0,"endSec":2,"cutStart":0,"cutEnd":0}"#;
        let parsed: ExportRequest = serde_json::from_str(legacy).expect("legacy json");
        assert!(parsed.segments.is_empty());
        assert!((parsed.speed - 1.0).abs() < 1e-9);
        let full = serde_json::to_string(&base_req(segs, 1.25)).unwrap();
        let reparsed: ExportRequest = serde_json::from_str(&full).unwrap();
        assert_eq!(reparsed.segments.len(), 2);
        assert!((reparsed.speed - 1.25).abs() < 1e-9);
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
        assert!(validate_mp4_container(&mp4_path).is_ok());
        let raw_boxes = mp4_top_level_boxes(&mp4_path);
        let raw_moov = raw_boxes.iter().position(|b| b == b"moov").expect("raw moov");
        let raw_mdat = raw_boxes.iter().position(|b| b == b"mdat").expect("raw mdat");
        assert!(raw_moov < raw_mdat, "recorded MP4 should place moov before mdat: {raw_boxes:?}");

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
            segments: Vec::new(),
            speed: 1.0,
        });
        assert!(mp4_cut.ok, "mp4 cut failed: {}", mp4_cut.message);
        let cut_boxes = mp4_top_level_boxes(Path::new(&mp4_cut.output_path));
        let cut_moov = cut_boxes.iter().position(|b| b == b"moov").expect("cut moov");
        let cut_mdat = cut_boxes.iter().position(|b| b == b"mdat").expect("cut mdat");
        assert!(cut_moov < cut_mdat, "exported MP4 should place moov before mdat: {cut_boxes:?}");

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
            segments: Vec::new(),
            speed: 1.0,
        });
        assert!(gif_cut.ok, "gif cut failed: {}", gif_cut.message);
        let gif_bytes = fs::read(&gif_cut.output_path).expect("read gif");
        assert!(gif_bytes.starts_with(b"GIF89a"));
        assert!((mp4_cut.output_duration_sec - gif_cut.output_duration_sec).abs() < 0.35);

        let _ = fs::remove_dir_all(&base);
    }

    fn finalize_test_dir(name: &str) -> PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!("pixwit-finalize-{name}-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn finalize_test_recorder(stage_dir: PathBuf) -> ActiveRecorder {
        ActiveRecorder {
            file_path: stage_dir.parent().unwrap().join("final.mp4").to_string_lossy().into_owned(),
            work_path: stage_dir.join("recording.mp4"),
            stage_dir,
            stop_flag: Arc::new(AtomicBool::new(false)),
            clock: Arc::new(crate::recording_clock::RecordingClock::new(0, 1)),
            worker: None,
            audio: None,
            capture_mode: "test".to_owned(),
            encoder: "test".to_owned(),
            audio_label: "off".to_owned(),
            cleanup_on_drop: true,
        }
    }

    #[test]
    fn test_finalize_panic_preserves_queue_and_measures_resource_reaping() {
        let base = finalize_test_dir("panic");
        let stage = base.join("stage");
        fs::create_dir(&stage).unwrap();
        fs::write(stage.join("temporary"), b"temp").unwrap();
        let mut rec = finalize_test_recorder(stage.clone());
        let (worker_tx, worker_rx) = std::sync::mpsc::channel();
        let (audio_tx, audio_rx) = std::sync::mpsc::channel();
        rec.worker = Some(thread::spawn(move || { worker_rx.recv().unwrap(); true }));
        rec.audio = Some(crate::wasapi_audio::AudioSession::from_test_worker(thread::spawn(move || {
            audio_rx.recv().unwrap();
            None
        })));
        let request = Instant::now() - Duration::from_millis(5);
        let mut queue_at_entry = 0.0;
        let outcome = finalize_guarded_with(rec, 1, request, |_, _, _, timings| {
            queue_at_entry = timings.queue_ms;
            // Release both resources after entry. A busy test runner may let
            // either resource finish before its join starts, so only total
            // elapsed time has a lower bound. Each join must still be measured.
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(30));
                worker_tx.send(()).unwrap();
                thread::sleep(Duration::from_millis(30));
                audio_tx.send(()).unwrap();
            });
            panic!("injected finalize panic");
        });
        assert!(!outcome.result.ok);
        assert_eq!(outcome.timings.queue_ms, queue_at_entry);
        assert!(outcome.timings.worker_join_ms.unwrap() > 0.0);
        assert!(outcome.timings.audio_flush_ms.unwrap() > 0.0);
        assert!(outcome.timings.cleanup_ms > 0.0);
        assert!(outcome.timings.total_ms > outcome.timings.queue_ms + 40.0);
        assert!(!stage.exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn test_finalize_panic_during_stage_serializes_unmeasured_as_null() {
        let stage = finalize_test_dir("interrupted");
        let outcome = finalize_guarded_with(finalize_test_recorder(stage.clone()), 1, Instant::now(), |_, _, _, timings| {
            measure_finalize_stage(&mut timings.muxing_ms, || panic!("injected mux panic"))
        });
        assert!(!outcome.result.ok);
        assert_eq!(outcome.timings.muxing_ms, None);
        assert_eq!(outcome.timings.worker_join_ms, Some(0.0));
        let value = serde_json::to_value(&outcome.timings).unwrap();
        assert!(value["muxingMs"].is_null());
        assert_eq!(format_finalize_stage_ms(outcome.timings.muxing_ms), "na");
        assert!(!stage.exists());
    }

    #[test]
    fn test_finalize_spawn_failure_measures_worker_audio_and_single_cleanup() {
        let base = finalize_test_dir("spawn");
        let stage = base.join("stage");
        fs::create_dir(&stage).unwrap();
        let mut rec = finalize_test_recorder(stage.clone());
        let (tx, rx) = std::sync::mpsc::channel();
        rec.worker = Some(thread::spawn(move || { rx.recv().unwrap(); true }));
        rec.audio = Some(crate::wasapi_audio::AudioSession::from_test_worker(thread::spawn(|| {
            thread::sleep(Duration::from_millis(70));
            None
        })));
        thread::spawn(move || { thread::sleep(Duration::from_millis(30)); tx.send(()).unwrap(); });
        let outcome = finalize_spawn_failure(rec, 2, Instant::now(), "injected spawn failure".to_owned());
        assert!(!outcome.result.ok);
        assert!(outcome.result.message.contains("injected spawn failure"));
        assert!(outcome.timings.worker_join_ms.unwrap() > 0.0);
        assert!(outcome.timings.audio_flush_ms.unwrap() > 0.0);
        assert!(outcome.timings.cleanup_ms > 0.0);
        assert!(!outcome.timings.cleanup_deferred);
        assert!(outcome.timings.total_ms >= outcome.timings.queue_ms + outcome.timings.worker_join_ms.unwrap() + outcome.timings.audio_flush_ms.unwrap());
        assert_eq!(outcome.timings.muxing_ms, Some(0.0));
        assert!(!stage.exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn test_finalize_cleanup_warning_is_once_only_and_survives_next_recording() {
        let base = finalize_test_dir("warning");
        let stage = base.join("stage");
        fs::create_dir(&stage).unwrap();
        let final_path = base.join("saved.mp4");
        fs::write(&final_path, b"already promoted video").unwrap();
        let saved_bytes = fs::read(&final_path).unwrap();
        let mut state = FinalizeState {
            active: false,
            stage: "done".to_owned(),
            result: Some(RecordStatusResult {
                ok: true, recording: false, paused: false, elapsed_sec: 1,
                file_path: final_path.to_string_lossy().into_owned(),
                capture_mode: String::new(), encoder: String::new(), audio: String::new(),
                message: "录屏已保存".to_owned(),
            }),
            timings: Some(RecordFinalizeTiming::started(Instant::now())),
            pending_cleanup: 1,
            final_log_pending: true,
        };
        assert!(finalize_published(&state));
        assert!(final_path.is_file());
        assert!(!finalize_drained(&state));
        let warning = apply_finalize_cleanup(&mut state, &stage, Err("injected access denied".to_owned()), 17.0, true).unwrap();
        assert!(state.result.as_ref().unwrap().ok);
        assert_eq!(state.result.as_ref().unwrap().message, "录屏已保存");
        assert_eq!(state.timings.as_ref().unwrap().cleanup_ms, 17.0);
        assert!(warning.message.contains("视频已保存"));
        assert!(warning.message.contains("暂存清理失败"));
        assert!(warning.message.contains(&stage.display().to_string()));
        cleanup_warnings().lock().unwrap().push_back(warning);
        // A fresh recording clears the finalize result but never the queue.
        state.result = None;
        state.stage = "idle".to_owned();
        state.final_log_pending = false;
        let status = poll_recording_cleanup();
        assert_eq!(status.warnings.len(), 1);
        assert_eq!(status.warnings[0].file_path, final_path.to_string_lossy());
        assert!(poll_recording_cleanup().warnings.is_empty());
        assert_eq!(fs::read(&final_path).unwrap(), saved_bytes);
        state.pending_cleanup = 1;
        assert!(apply_finalize_cleanup(&mut state, &stage, Ok(()), 2.0, true).is_none());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn test_finalize_failed_cleanup_keeps_residual_and_does_not_claim_removed() {
        let base = finalize_test_dir("cleanup-error");
        // remove_dir_all on a file fails deterministically on supported targets.
        let residual = base.join("stage-file");
        fs::write(&residual, b"must remain").unwrap();
        let outcome = finalize_spawn_failure(finalize_test_recorder(residual.clone()), 1, Instant::now(), "injected".to_owned());
        assert!(!outcome.result.ok);
        assert!(outcome.result.message.contains("暂存清理失败"));
        assert!(!outcome.result.message.contains("已清理临时文件"));
        assert!(outcome.timings.cleanup_ms > 0.0);
        assert!(residual.exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn test_finalize_idle_allows_startup_stale_cleanup_without_result() {
        let state = FinalizeState {
            active: false,
            stage: "idle".to_owned(),
            result: None,
            timings: None,
            pending_cleanup: 0,
            final_log_pending: false,
        };
        assert!(finalize_idle(&state));
        assert!(!finalize_in_flight(&state));
    }

    #[test]
    fn test_finalize_idle_rejects_active_cleanup_or_log() {
        let mut state = FinalizeState {
            active: true,
            stage: "finalizing".to_owned(),
            result: None,
            timings: None,
            pending_cleanup: 0,
            final_log_pending: false,
        };
        assert!(!finalize_idle(&state));
        assert!(finalize_in_flight(&state));
        state.active = false;
        state.pending_cleanup = 1;
        assert!(!finalize_idle(&state));
        assert!(finalize_in_flight(&state));
        state.pending_cleanup = 0;
        state.final_log_pending = true;
        assert!(!finalize_idle(&state));
        assert!(finalize_in_flight(&state));
    }

    #[test]
    fn test_finalize_published_before_cleanup_drains() {
        let state = FinalizeState {
            active: false,
            stage: "done".to_owned(),
            result: Some(RecordStatusResult {
                ok: true,
                recording: false,
                paused: false,
                elapsed_sec: 1,
                file_path: "final.mp4".to_owned(),
                capture_mode: String::new(),
                encoder: String::new(),
                audio: String::new(),
                message: String::new(),
            }),
            timings: None,
            pending_cleanup: 1,
            final_log_pending: true,
        };
        assert!(finalize_published(&state));
        assert!(!finalize_drained(&state));
    }

    #[test]
    fn test_finalize_drained_waits_for_cleanup_and_log() {
        let mut state = FinalizeState {
            active: false,
            stage: "done".to_owned(),
            result: Some(RecordStatusResult {
                ok: true,
                recording: false,
                paused: false,
                elapsed_sec: 1,
                file_path: "final.mp4".to_owned(),
                capture_mode: String::new(),
                encoder: String::new(),
                audio: String::new(),
                message: String::new(),
            }),
            timings: None,
            pending_cleanup: 1,
            final_log_pending: true,
        };
        assert!(!finalize_drained(&state));
        state.pending_cleanup = 0;
        assert!(!finalize_drained(&state));
        state.final_log_pending = false;
        assert!(finalize_drained(&state));
    }

    #[test]
    fn test_record_finalize_timing_serializes_camel_case_fields() {
        let timing = RecordFinalizeTiming {
            queue_ms: 1.0,
            worker_join_ms: Some(2.0),
            audio_flush_ms: Some(3.0),
            muxing_ms: Some(4.0),
            validating_ms: Some(5.0),
            saving_ms: Some(6.0),
            cleanup_ms: 7.0,
            cleanup_deferred: true,
            total_ms: 28.0,
        };
        let value = serde_json::to_value(&timing).expect("serialize finalize timing");
        assert_eq!(value["queueMs"], 1.0);
        assert_eq!(value["workerJoinMs"], 2.0);
        assert_eq!(value["audioFlushMs"], 3.0);
        assert_eq!(value["cleanupDeferred"], true);
        assert_eq!(value["totalMs"], 28.0);
    }

    #[test]
    fn test_recording_staging_validation_and_atomic_helpers() {
        let base = std::env::temp_dir().join("pixwit_recording_stage_unit_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        // Stage dir names collide safely per timestamp.
        let s1 = create_recording_stage_dir(&base, "20261220_010203").unwrap();
        let s2 = create_recording_stage_dir(&base, "20261220_010203").unwrap();
        assert_ne!(s1, s2);
        assert!(s1.is_dir() && s2.is_dir());
        assert!(s1.ends_with("20261220_010203"));
        assert!(s2.ends_with("20261220_010203_1"));

        // Final recording path never silently overwrites.
        let stem = "rec_20261220_010203";
        assert!(next_unique_recording_path(&base, stem).ends_with("rec_20261220_010203.mp4"));
        fs::write(base.join(format!("{stem}.mp4")), b"old").unwrap();
        assert!(next_unique_recording_path(&base, stem).ends_with("rec_20261220_010203_2.mp4"));
        fs::write(base.join(format!("{stem}_2.mp4")), b"old").unwrap();
        assert!(next_unique_recording_path(&base, stem).ends_with("rec_20261220_010203_3.mp4"));

        // Structural validation accepts a large mdat payload without scanning it.
        let good = base.join("good.mp4");
        let mut data = Vec::new();
        data.extend_from_slice(&(16u32).to_be_bytes());
        data.extend_from_slice(b"ftyp");
        data.extend_from_slice(b"isom");
        data.extend_from_slice(&0u32.to_be_bytes());
        data.extend_from_slice(&(200 * 1024u32 + 8).to_be_bytes());
        data.extend_from_slice(b"mdat");
        data.extend(std::iter::repeat_n(0u8, 200 * 1024));
        data.extend_from_slice(&(32u32).to_be_bytes());
        data.extend_from_slice(b"moov");
        data.extend_from_slice(&(12u32).to_be_bytes());
        data.extend_from_slice(b"mvhd");
        data.extend_from_slice(&[0u8; 4]);
        data.extend_from_slice(&(12u32).to_be_bytes());
        data.extend_from_slice(b"trak");
        data.extend_from_slice(&[0u8; 4]);
        fs::write(&good, &data).unwrap();
        assert_eq!(validate_mp4_container(&good).unwrap(), data.len() as u64);

        let no_moov = base.join("no_moov.mp4");
        let mut bad = Vec::new();
        bad.extend_from_slice(&(8u32).to_be_bytes());
        bad.extend_from_slice(b"ftyp");
        bad.extend_from_slice(&(1024u32 + 8).to_be_bytes());
        bad.extend_from_slice(b"mdat");
        bad.extend(std::iter::repeat_n(0u8, 1024));
        fs::write(&no_moov, &bad).unwrap();
        assert!(validate_mp4_container(&no_moov).is_err());

        // A truncated moov header must not pass merely because its type is present.
        let truncated_moov = base.join("truncated_moov.mp4");
        let mut truncated = Vec::new();
        truncated.extend_from_slice(&(8u32).to_be_bytes());
        truncated.extend_from_slice(b"ftyp");
        truncated.extend_from_slice(&(48u32).to_be_bytes());
        truncated.extend_from_slice(b"mdat");
        truncated.extend(std::iter::repeat_n(0u8, 40));
        truncated.extend_from_slice(&(32u32).to_be_bytes());
        truncated.extend_from_slice(b"moov");
        assert_eq!(truncated.len(), 64);
        fs::write(&truncated_moov, &truncated).unwrap();
        assert!(validate_mp4_container(&truncated_moov).is_err());

        // Extended moov child sizes use the parsed 64-bit length, not size32=1.
        let extended_child = base.join("extended_child.mp4");
        let mut extended_data = data[..16 + 8 + 200 * 1024].to_vec();
        extended_data.extend_from_slice(&(44u32).to_be_bytes());
        extended_data.extend_from_slice(b"moov");
        extended_data.extend_from_slice(&(1u32).to_be_bytes());
        extended_data.extend_from_slice(b"mvhd");
        extended_data.extend_from_slice(&(24u64).to_be_bytes());
        extended_data.extend_from_slice(&[0u8; 8]);
        extended_data.extend_from_slice(&(12u32).to_be_bytes());
        extended_data.extend_from_slice(b"trak");
        extended_data.extend_from_slice(&[0u8; 4]);
        fs::write(&extended_child, &extended_data).unwrap();
        assert!(validate_mp4_container(&extended_child).is_ok());

        // Extended 64-bit sizes are accepted only when their full box fits.
        let invalid_extended = base.join("invalid_extended.mp4");
        let mut extended = Vec::new();
        extended.extend_from_slice(&(8u32).to_be_bytes());
        extended.extend_from_slice(b"ftyp");
        extended.extend_from_slice(&(1u32).to_be_bytes());
        extended.extend_from_slice(b"mdat");
        extended.extend_from_slice(&(128u64).to_be_bytes());
        extended.extend(std::iter::repeat_n(0u8, 48));
        fs::write(&invalid_extended, &extended).unwrap();
        assert!(validate_mp4_container(&invalid_extended).is_err());

        // A size-zero mdat consumes EOF, including a terminal moov container.
        let zero_sized = base.join("zero_sized.mp4");
        let mut zero = Vec::new();
        zero.extend_from_slice(&(16u32).to_be_bytes());
        zero.extend_from_slice(b"ftyp");
        zero.extend_from_slice(b"isom");
        zero.extend_from_slice(&0u32.to_be_bytes());
        zero.extend_from_slice(&0u32.to_be_bytes());
        zero.extend_from_slice(b"mdat");
        zero.extend(std::iter::repeat_n(0u8, 48));
        fs::write(&zero_sized, &zero).unwrap();
        assert!(validate_mp4_container(&zero_sized).is_err());

        // A terminal size-zero moov is legal and must consume the rest of EOF.
        let zero_moov = base.join("zero_moov.mp4");
        let mut terminal = data[..16 + 8 + 200 * 1024].to_vec();
        terminal.extend_from_slice(&0u32.to_be_bytes());
        terminal.extend_from_slice(b"moov");
        terminal.extend_from_slice(&(12u32).to_be_bytes());
        terminal.extend_from_slice(b"mvhd");
        terminal.extend_from_slice(&[0u8; 4]);
        terminal.extend_from_slice(&(12u32).to_be_bytes());
        terminal.extend_from_slice(b"trak");
        terminal.extend_from_slice(&[0u8; 4]);
        // size-zero moov must be terminal, so its declared payload includes children.
        fs::write(&zero_moov, &terminal).unwrap();
        assert!(validate_mp4_container(&zero_moov).is_ok());

        let trailing_garbage = base.join("trailing_garbage.mp4");
        let mut garbage = data.clone();
        garbage.extend_from_slice(&[1, 2, 3]);
        fs::write(&trailing_garbage, garbage).unwrap();
        assert!(validate_mp4_container(&trailing_garbage).is_err());

        let too_small = base.join("small.mp4");
        fs::write(&too_small, b"ftyp").unwrap();
        assert!(validate_mp4_container(&too_small).is_err());

        // Atomic promotion: rename path and partial-copy path.
        let staged = s1.join("staged.mp4");
        fs::write(&staged, &data).unwrap();
        let final_a = base.join("final_a.mp4");
        promote_staged_file(&staged, &final_a).unwrap();
        assert!(!staged.exists());
        assert_eq!(fs::read(&final_a).unwrap(), data);

        let staged2 = s2.join("staged2.mp4");
        fs::write(&staged2, &data).unwrap();
        let final_b = base.join("final_b.mp4");
        copy_via_partial_then_rename(&staged2, &final_b).unwrap();
        assert!(staged2.exists(), "copy helper leaves cleanup to caller");
        assert_eq!(fs::read(&final_b).unwrap(), data);
        assert!(fs::read_dir(&base)
            .unwrap()
            .flatten()
            .all(|e| !e.file_name().to_string_lossy().contains(".pixwit-part-")));

        // Failure branch leaves neither final nor partial sibling behind.
        let missing = base.join("missing_stage.mp4");
        let final_c = base.join("final_c.mp4");
        assert!(copy_via_partial_then_rename(&missing, &final_c).is_err());
        assert!(!final_c.exists());
        assert!(fs::read_dir(&base)
            .unwrap()
            .flatten()
            .all(|e| !e.file_name().to_string_lossy().contains(".pixwit-part-")));

        let _ = cleanup_recording_stage(&s1);
        let _ = cleanup_recording_stage(&s2);
        assert!(!s1.exists() && !s2.exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_single_segment_filter_audio_bypasses_concat() {
        let seg = vec![ExportSegment {
            start_sec: 1.0,
            end_sec: 3.0,
        }];
        let with_audio = build_segments_filter(&seg, 0.5, true, true);
        assert!(with_audio.contains("[vout]"), "filter={with_audio}");
        assert!(with_audio.contains("[aout]"), "filter={with_audio}");
        assert!(!with_audio.contains("concat="), "filter={with_audio}");
        assert!(with_audio.contains("atempo=0.5"), "filter={with_audio}");
        let video_only = build_segments_filter(&seg, 2.0, false, true);
        assert!(video_only.contains("[vout]"), "filter={video_only}");
        assert!(!video_only.contains("concat="), "filter={video_only}");
        assert!(!video_only.contains("[aout]"), "filter={video_only}");
    }

    #[test]
    fn test_gif_frame_decode_and_edit_roundtrip() {
        let base = std::env::temp_dir().join("pixwit_gif_edit_unit_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let src_path = base.join("source.gif");
        {
            let file = fs::File::create(&src_path).unwrap();
            let mut enc = image::codecs::gif::GifEncoder::new_with_speed(file, 10);
            enc.set_repeat(image::codecs::gif::Repeat::Infinite).unwrap();
            let delays = [100u32, 200, 300];
            for (i, delay) in delays.iter().enumerate() {
                let mut img = image::RgbaImage::new(16, 12);
                for (x, y, p) in img.enumerate_pixels_mut() {
                    *p = image::Rgba([(i as u8) * 80, (x * 10) as u8, (y * 10) as u8, 255]);
                }
                let frame = image::Frame::from_parts(
                    img,
                    0,
                    0,
                    image::Delay::from_numer_denom_ms(*delay, 1),
                );
                enc.encode_frame(frame).unwrap();
            }
        }
        let decoded = decode_gif_frames(&src_path);
        assert!(decoded.ok, "decode failed: {}", decoded.message);
        assert_eq!(decoded.frames.len(), 3);
        assert_eq!(decoded.width, 16);
        assert_eq!(decoded.height, 12);
        assert!(decoded.frames[0].data_url.starts_with("data:image/png;base64,"));
        assert_eq!(decoded.frames[1].delay_ms, 200);

        // Reorder + duplicate + per-frame delay override.
        let req = GifEditRequest {
            input_path: src_path.to_string_lossy().into_owned(),
            output_dir: base.to_string_lossy().into_owned(),
            output_name: "edited".to_owned(),
            conflict_policy: "rename".to_owned(),
            frames: vec![
                GifFrameEdit { source_index: 2, delay_ms: 50 },
                GifFrameEdit { source_index: 0, delay_ms: 0 },
                GifFrameEdit { source_index: 0, delay_ms: 250 },
            ],
        };
        let status = start_gif_frame_export(req.clone());
        assert!(status.active, "expected async export to start");
        let mut done = status;
        for _ in 0..200 {
            done = get_gif_frame_export_status();
            if !done.active {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert!(done.ok, "gif edit failed: {}", done.message);
        assert_eq!(done.frame_count, 3);
        assert!(Path::new(&done.output_path).is_file());
        let edited = decode_gif_frames(Path::new(&done.output_path));
        assert!(edited.ok, "re-decode failed: {}", edited.message);
        assert_eq!(edited.frames.len(), 3);
        assert_eq!(edited.frames[0].delay_ms, 50);
        assert_eq!(edited.frames[1].delay_ms, 100);
        assert_eq!(edited.frames[2].delay_ms, 250);

        // Invalid source index fails cleanly without creating output.
        let bad_req = GifEditRequest {
            output_name: "bad_edit".to_owned(),
            frames: vec![GifFrameEdit { source_index: 99, delay_ms: 100 }],
            ..req.clone()
        };
        let bad = edit_gif_frames(&bad_req);
        assert!(!bad.ok);
        assert!(bad.output_path.is_empty());
        assert!(!base.join("bad_edit.gif").exists());

        // async timeline worker returns terminal failure for a missing path.
        let token = request_video_timeline_async(Path::new("Z:/missing-pixwit-video.mp4"), 0.0);
        assert!(token.request_id > 0);
        let mut tl = poll_video_timeline();
        for _ in 0..200 {
            tl = poll_video_timeline();
            if tl.ready || (!tl.in_flight && tl.result.is_some()) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(tl.in_flight == false, "timeline worker stayed in flight");
        assert_eq!(tl.request_id, token.request_id);
        let tr = tl.result.expect("timeline result");
        assert!(!tr.ok);
        assert!(tr.keyframes_sec.is_empty());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_ffmpeg_single_segment_audio_and_slow_motion_duration() {
        let Some(ffmpeg) = discover_tool("ffmpeg.exe") else {
            return;
        };
        let Some(_ffprobe) = discover_tool("ffprobe.exe") else {
            return;
        };
        let base = std::env::temp_dir().join("pixwit_media_slowmo_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let src = base.join("av_source.mp4");
        let gen_cmd = Command::new(&ffmpeg)
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=64x48:rate=15:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=2",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&src)
            .output();
        let Ok(gen_out) = gen_cmd else {
            let _ = fs::remove_dir_all(&base);
            return;
        };
        if !gen_out.status.success() || !src.is_file() {
            // Environment ffmpeg may lack lavfi/libx264; skip gracefully.
            let _ = fs::remove_dir_all(&base);
            return;
        }
        let wait_job = |req: ExportRequest| -> ExportJobStatus {
            let st0 = start_media_export(req);
            assert!(st0.ok, "start failed: {}", st0.message);
            for _ in 0..300 {
                let st = get_media_export_status();
                if !st.active {
                    return st;
                }
                thread::sleep(Duration::from_millis(50));
            }
            panic!("export timed out");
        };

        // Explicit single kept segment with audio at 0.5x must not use concat=n=1
        // and must stretch a 1.0s source span to about 2.0s.
        let slow = wait_job(ExportRequest {
            input_path: src.to_string_lossy().into_owned(),
            format: "mp4".to_owned(),
            mode: "keep".to_owned(),
            start_sec: 0.0,
            end_sec: 1.0,
            cut_start: 0.0,
            cut_end: 0.0,
            fps: 10,
            max_width: 64,
            mp4_crf: 24,
            keep_audio: true,
            output_dir: base.to_string_lossy().into_owned(),
            output_name: "slow_single_segment".to_owned(),
            conflict_policy: "overwrite".to_owned(),
            segments: vec![ExportSegment { start_sec: 0.0, end_sec: 1.0 }],
            speed: 0.5,
        });
        assert!(slow.ok, "single-segment audio slow export failed: {}", slow.message);
        assert!(
            (slow.output_duration_sec - 2.0).abs() < 0.35,
            "expected ~2.0s slow-motion duration, got {}",
            slow.output_duration_sec
        );
        let slow_probe = probe_video(Path::new(&slow.output_path));
        assert!(slow_probe.ok && slow_probe.has_audio, "slow-motion output should keep audio");

        // Non-segment keep slow-motion path (previously truncated by output -t).
        let slow_keep = wait_job(ExportRequest {
            input_path: src.to_string_lossy().into_owned(),
            format: "mp4".to_owned(),
            mode: "keep".to_owned(),
            start_sec: 0.0,
            end_sec: 1.0,
            cut_start: 0.0,
            cut_end: 0.0,
            fps: 10,
            max_width: 64,
            mp4_crf: 24,
            keep_audio: true,
            output_dir: base.to_string_lossy().into_owned(),
            output_name: "slow_keep".to_owned(),
            conflict_policy: "overwrite".to_owned(),
            segments: Vec::new(),
            speed: 0.5,
        });
        assert!(slow_keep.ok, "keep slow export failed: {}", slow_keep.message);
        assert!(
            (slow_keep.output_duration_sec - 2.0).abs() < 0.35,
            "expected ~2.0s keep slow-motion duration, got {}",
            slow_keep.output_duration_sec
        );
        let _ = fs::remove_dir_all(&base);
    }

    fn mp4_top_level_boxes(path: &Path) -> Vec<[u8; 4]> {
        use std::io::{Read, Seek, SeekFrom};
        let len = fs::metadata(path).unwrap().len();
        let mut file = fs::File::open(path).unwrap();
        let mut offset = 0u64;
        let mut header = [0u8; 16];
        let mut boxes = Vec::new();
        while offset + 8 <= len {
            file.seek(SeekFrom::Start(offset)).unwrap();
            file.read_exact(&mut header[..8]).unwrap();
            let size32 = u32::from_be_bytes(header[..4].try_into().unwrap()) as u64;
            let kind: [u8; 4] = header[4..8].try_into().unwrap();
            let box_size = if size32 == 1 {
                file.read_exact(&mut header[8..16]).unwrap();
                u64::from_be_bytes(header[8..16].try_into().unwrap())
            } else if size32 == 0 {
                len - offset
            } else {
                size32
            };
            boxes.push(kind);
            if box_size < 8 || offset + box_size > len {
                break;
            }
            offset += box_size;
        }
        boxes
    }

    #[test]
    fn test_prewarm_media_foundation_is_idempotent_and_nonblocking() {
        let first = prewarm_media_foundation();
        #[cfg(windows)]
        assert!(first, "first prewarm call should spawn background thread");
        #[cfg(not(windows))]
        assert!(!first);
        assert!(!prewarm_media_foundation(), "subsequent prewarm calls must be no-op");
    }
}
