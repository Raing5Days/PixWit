//! WASAPI dual-track audio capture (system loopback + microphone) mixed to a WAV file.
//!
//! Both streams are initialized in shared mode with `AUTOCONVERTPCM` to a common
//! 48 kHz stereo 16-bit PCM format. Each packet carries the system QPC timestamp
//! of its first sample, so both tracks are placed onto one shared timeline and
//! written at real-time pace with a small write delay to absorb device latency.
//! The mixed PCM is written to a temporary WAV that `stop_recording` muxes into
//! the recorded MP4 with `-c:v copy -c:a aac`.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

pub const AUDIO_SAMPLE_RATE: u32 = 48_000;
pub const AUDIO_CHANNELS: u16 = 2;

/// Frames buffered ahead of the wall clock before appending to the WAV. WASAPI
/// packet timestamps are the capture time of their first frame, which may reach
/// us tens of milliseconds later; keeping a margin prevents late packets from
/// being scheduled behind the write cursor and dropped.
const WRITE_DELAY_MS: u64 = 150;
const WRITE_DELAY_FRAMES: u64 = AUDIO_SAMPLE_RATE as u64 * WRITE_DELAY_MS / 1000;
const MAX_GAP_FRAMES: u64 = AUDIO_SAMPLE_RATE as u64 * 2;

/// Converts a delta in QPC ticks to a signed number of audio frames at `rate`.
pub fn qpc_ticks_to_frames(delta_ticks: i128, freq: u64, rate: u32) -> i128 {
    crate::recording_clock::ticks_to_frames(delta_ticks, freq, rate)
}

/// Sums 16-bit stereo tracks sample-by-sample with saturation. Missing samples in
/// shorter tracks are treated as silence. Returns interleaved stereo samples.
pub fn mix_pcm16_tracks(tracks: &[Vec<i16>], frames: usize) -> Vec<i16> {
    let mut out = vec![0i16; frames * 2];
    for f in 0..frames {
        let mut l: i32 = 0;
        let mut r: i32 = 0;
        for track in tracks {
            let base = f * 2;
            if base + 1 < track.len() {
                l += track[base] as i32;
                r += track[base + 1] as i32;
            }
        }
        out[f * 2] = l.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
        out[f * 2 + 1] = r.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
    }
    out
}

pub fn wav_header_bytes(sample_rate: u32, channels: u16, data_bytes: u32) -> [u8; 44] {
    let bits_per_sample: u16 = 16;
    let block_align = channels * (bits_per_sample / 8);
    let byte_rate = sample_rate * block_align as u32;
    let mut h = [0u8; 44];
    h[0..4].copy_from_slice(b"RIFF");
    h[4..8].copy_from_slice(&(36u32.saturating_add(data_bytes)).to_le_bytes());
    h[8..12].copy_from_slice(b"WAVE");
    h[12..16].copy_from_slice(b"fmt ");
    h[16..20].copy_from_slice(&16u32.to_le_bytes());
    h[20..22].copy_from_slice(&1u16.to_le_bytes()); // PCM
    h[22..24].copy_from_slice(&channels.to_le_bytes());
    h[24..28].copy_from_slice(&sample_rate.to_le_bytes());
    h[28..32].copy_from_slice(&byte_rate.to_le_bytes());
    h[32..34].copy_from_slice(&block_align.to_le_bytes());
    h[34..36].copy_from_slice(&bits_per_sample.to_le_bytes());
    h[36..40].copy_from_slice(b"data");
    h[40..44].copy_from_slice(&data_bytes.to_le_bytes());
    h
}

/// Mux arguments for combining the silent rawvideo MP4 with the mixed WAV.
pub fn build_mux_args(video: &Path, wav: &Path, out: &Path) -> Vec<String> {
    vec![
        "-y".to_owned(),
        "-hide_banner".to_owned(),
        "-loglevel".to_owned(),
        "error".to_owned(),
        "-i".to_owned(),
        video.to_string_lossy().into_owned(),
        "-i".to_owned(),
        wav.to_string_lossy().into_owned(),
        "-map".to_owned(),
        "0:v:0".to_owned(),
        "-map".to_owned(),
        "1:a:0".to_owned(),
        "-c:v".to_owned(),
        "copy".to_owned(),
        "-c:a".to_owned(),
        "aac".to_owned(),
        "-b:a".to_owned(),
        "192k".to_owned(),
        "-shortest".to_owned(),
        "-movflags".to_owned(),
        "+faststart".to_owned(),
        out.to_string_lossy().into_owned(),
    ]
}

/// Per-stream PCM queue positioned on the shared recording frame timeline.
/// Packets are inserted at their QPC-derived absolute frame, with silence gaps
/// padded and overlapping samples trimmed, so both tracks stay aligned even
/// when packets arrive in bursts or loopback produces no packets while idle.
#[derive(Default)]
struct TimedStreamBuffer {
    samples: VecDeque<i16>,
    start_frame: u64,
    last_end_frame: Option<u64>,
}

impl TimedStreamBuffer {
    fn is_empty(&self) -> bool {
        self.samples.is_empty()
    }

    fn frames(&self) -> usize {
        self.samples.len() / 2
    }

    fn clear(&mut self) {
        self.samples.clear();
        self.start_frame = 0;
        self.last_end_frame = None;
    }

    fn fallback_start_frame(&self, estimated: u64) -> u64 {
        let floor = estimated.saturating_sub(AUDIO_SAMPLE_RATE as u64 / 2);
        match self.last_end_frame {
            Some(end) if end >= floor => end,
            _ => estimated,
        }
    }

    fn schedule_packet(&mut self, abs_start: u64, pcm: &[i16]) {
        let total_frames = pcm.len() / 2;
        if total_frames == 0 {
            return;
        }
        let packet_end = abs_start.saturating_add(total_frames as u64);
        if self.samples.is_empty() {
            self.samples.extend(pcm.iter().copied());
            self.start_frame = abs_start;
            self.last_end_frame = Some(packet_end);
            return;
        }

        let cur_start = self.start_frame;
        let cur_frames = self.frames() as u64;
        let cur_end = cur_start.saturating_add(cur_frames);
        let mut skip_frames: usize = 0;
        let mut incoming = abs_start;

        if incoming < cur_start {
            let skip = (cur_start - incoming) as usize;
            if skip >= total_frames {
                return;
            }
            skip_frames = skip;
            incoming = cur_start;
        }

        if incoming > cur_end {
            let gap = incoming - cur_end;
            if gap > MAX_GAP_FRAMES {
                self.samples.clear();
                self.samples.extend(pcm[skip_frames * 2..].iter().copied());
                self.start_frame = incoming;
                let end = incoming + (total_frames - skip_frames) as u64;
                self.last_end_frame = Some(end);
                return;
            }
            self.samples
                .extend(std::iter::repeat_n(0i16, (gap as usize) * 2));
        } else {
            let overlap = (cur_end - incoming) as usize;
            let remaining = total_frames - skip_frames;
            if overlap >= remaining {
                let end = incoming + remaining as u64;
                self.last_end_frame = Some(self.last_end_frame.unwrap_or(end).max(end));
                return;
            }
            skip_frames += overlap;
            incoming += overlap as u64;
        }

        let remaining = total_frames - skip_frames;
        if remaining == 0 {
            return;
        }
        self.samples
            .extend(pcm[skip_frames * 2..].iter().copied());
        let end = incoming + remaining as u64;
        self.last_end_frame = Some(self.last_end_frame.unwrap_or(end).max(end));
    }

    /// Mixes this stream's samples covering absolute frames `[from, to)` into
    /// `mix` and drops everything before `to`. `mix` is indexed relative to
    /// `from` and accumulates as i32 so multiple tracks can be summed before
    /// clipping. Gain is applied as `sample * gain_num / gain_den`.
    fn consume_into(
        &mut self,
        from: u64,
        to: u64,
        mix: &mut [i32],
        gain_num: i32,
        gain_den: i32,
    ) {
        if to <= from || self.samples.is_empty() {
            return;
        }
        let mut start = self.start_frame;
        if start < from {
            let drop_frames = (from - start).min(self.frames() as u64) as usize;
            self.samples.drain(..drop_frames * 2);
            start += drop_frames as u64;
            self.start_frame = start;
            if self.samples.len() < 2 {
                return;
            }
        }
        let q_frames = self.frames() as u64;
        let end = start.saturating_add(q_frames);
        if start >= to {
            return;
        }
        let mix_start = start.max(from);
        let mix_end = end.min(to);
        if mix_end > mix_start {
            let q_off = (mix_start - start) as usize;
            let m_off = (mix_start - from) as usize;
            let count = (mix_end - mix_start) as usize;
            for i in 0..count {
                let q_idx = (q_off + i) * 2;
                let m_idx = (m_off + i) * 2;
                if q_idx + 1 >= self.samples.len() || m_idx + 1 >= mix.len() {
                    break;
                }
                let l = self.samples[q_idx] as i32;
                let r = self.samples[q_idx + 1] as i32;
                let (sl, sr) = if gain_den == 1 {
                    (l * gain_num, r * gain_num)
                } else {
                    (l * gain_num / gain_den, r * gain_num / gain_den)
                };
                mix[m_idx] += sl;
                mix[m_idx + 1] += sr;
            }
        }
        let consume_to = to.min(end);
        if consume_to > start {
            let n = (consume_to - start).min(self.frames() as u64) as usize;
            self.samples.drain(..n * 2);
            self.start_frame = start + n as u64;
        }
    }
}

pub struct AudioSession {
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<Option<PathBuf>>>,
}

impl AudioSession {
    #[cfg(test)]
    pub(crate) fn from_test_worker(handle: std::thread::JoinHandle<Option<PathBuf>>) -> Self {
        Self { stop: Arc::new(AtomicBool::new(false)), handle: Some(handle) }
    }

    fn stop_inner(&mut self) -> Option<PathBuf> {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        self.handle.take().and_then(|h| h.join().ok()).flatten()
    }

    /// Signals the capture thread to stop and returns the mixed WAV path if any
    /// audio frames were written.
    pub fn stop(mut self) -> Option<PathBuf> {
        self.stop_inner()
    }
}

impl Drop for AudioSession {
    fn drop(&mut self) {
        let _ = self.stop_inner();
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::recording_clock::{ClockSnapshot, StartGate, qpc_now_ticks};
    use std::fs::File;
    use std::io::{BufWriter, Seek, SeekFrom, Write};
    use std::sync::atomic::Ordering;
    use std::thread;
    use std::time::Duration;
    use windows::Win32::Media::Audio::{
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
        AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, IAudioCaptureClient,
        IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator, WAVEFORMATEX, WAVE_FORMAT_PCM,
        eCapture, eConsole, eRender,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
    };

    struct ComApartment {
        initialized: bool,
        uninitialize: fn(),
        _thread_bound: std::marker::PhantomData<std::rc::Rc<()>>,
    }
    fn uninitialize_com() { unsafe { CoUninitialize() } }
    impl ComApartment {
        fn initialize() -> Result<Self, String> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Self::from_hresult(hr, uninitialize_com)
        }
        fn from_hresult(hr: windows::core::HRESULT, uninitialize: fn()) -> Result<Self, String> {
            if hr.is_ok() {
                Ok(Self { initialized: true, uninitialize, _thread_bound: std::marker::PhantomData })
            } else { Err(format!("CoInitializeEx failed: {hr}")) }
        }
    }
    impl Drop for ComApartment {
        fn drop(&mut self) { if self.initialized { (self.uninitialize)(); } }
    }

    #[cfg(test)]
    mod apartment_tests {
        use super::*;
        use std::sync::atomic::{AtomicUsize, Ordering};
        #[test]
        fn apartment_drop_balances_s_ok_s_false_and_skips_failed_init() {
            static UNINITIALIZES: AtomicUsize = AtomicUsize::new(0);
            fn uninitialize() { UNINITIALIZES.fetch_add(1, Ordering::SeqCst); }
            UNINITIALIZES.store(0, Ordering::SeqCst);
            for raw in [0, 1, 0x80010106u32 as i32, 0x80004005u32 as i32] {
                let before = UNINITIALIZES.load(Ordering::SeqCst);
                let result = ComApartment::from_hresult(windows::core::HRESULT(raw), uninitialize);
                assert_eq!(result.is_ok(), raw >= 0);
                drop(result);
                assert_eq!(UNINITIALIZES.load(Ordering::SeqCst) - before, usize::from(raw >= 0));
            }
        }
    }

    struct CaptureStream {
        client: IAudioClient,
        capture: IAudioCaptureClient,
        timeline: TimedStreamBuffer,
    }

    impl CaptureStream {
        fn open(loopback: bool) -> Result<Self, String> {
            unsafe {
                let enumerator: IMMDeviceEnumerator =
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                        .map_err(|e| format!("创建音频设备枚举器失败: {e}"))?;
                let device = if loopback {
                    enumerator
                        .GetDefaultAudioEndpoint(eRender, eConsole)
                        .map_err(|e| format!("获取系统播放设备失败: {e}"))?
                } else {
                    enumerator
                        .GetDefaultAudioEndpoint(eCapture, eConsole)
                        .map_err(|e| format!("获取麦克风设备失败: {e}"))?
                };
                let client: IAudioClient = device
                    .Activate(CLSCTX_ALL, None)
                    .map_err(|e| format!("激活音频客户端失败: {e}"))?;

                let format = WAVEFORMATEX {
                    wFormatTag: WAVE_FORMAT_PCM as u16,
                    nChannels: AUDIO_CHANNELS,
                    nSamplesPerSec: AUDIO_SAMPLE_RATE,
                    nAvgBytesPerSec: AUDIO_SAMPLE_RATE * AUDIO_CHANNELS as u32 * 2,
                    nBlockAlign: AUDIO_CHANNELS * 2,
                    wBitsPerSample: 16,
                    cbSize: 0,
                };
                let mut flags =
                    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
                if loopback {
                    flags |= AUDCLNT_STREAMFLAGS_LOOPBACK;
                }
                client
                    .Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        flags,
                        2_000_000, // 200ms buffer in 100ns units
                        0,
                        &format,
                        None,
                    )
                    .map_err(|e| format!("初始化音频流失败: {e}"))?;
                let capture: IAudioCaptureClient = client
                    .GetService()
                    .map_err(|e| format!("获取音频采集服务失败: {e}"))?;
                Ok(Self {
                    client,
                    capture,
                    timeline: TimedStreamBuffer::default(),
                })
            }
        }

        fn start(&self) -> Result<(), String> {
            unsafe {
                self.client
                    .Start()
                    .map_err(|e| format!("启动音频流失败: {e}"))
            }
        }

        /// Drains currently available packets into the timeline queue. Packets
        /// are scheduled onto the shared active recording timeline by QPC capture
        /// time; while paused (`keep == false`) they are discarded.
        fn poll(&mut self, keep: bool, snap: &ClockSnapshot, freq: u64, _now_qpc: u64) {
            unsafe {
                loop {
                    let next = match self.capture.GetNextPacketSize() {
                        Ok(n) => n,
                        Err(_) => break,
                    };
                    if next == 0 {
                        break;
                    }
                    let mut pdata: *mut u8 = std::ptr::null_mut();
                    let mut frames: u32 = 0;
                    let mut flags: u32 = 0;
                    let mut qpc_pos: u64 = 0;
                    if self
                        .capture
                        .GetBuffer(
                            &mut pdata,
                            &mut frames,
                            &mut flags,
                            None,
                            Some(&mut qpc_pos),
                        )
                        .is_err()
                    {
                        break;
                    }
                    let frame_count = frames as usize;
                    if keep
                        && frame_count > 0
                        && snap.segment_start_qpc.is_some()
                    {
                        let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || pdata.is_null();
                        let mut pcm: Vec<i16> = Vec::with_capacity(frame_count * 2);
                        if silent {
                            pcm.resize(frame_count * 2, 0);
                        } else {
                            let byte_len = frame_count * (AUDIO_CHANNELS as usize) * 2;
                            let bytes = std::slice::from_raw_parts(pdata, byte_len);
                            for chunk in bytes.chunks_exact(2) {
                                pcm.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                            }
                        }

                        let now_abs = snap.active_frames(freq, AUDIO_SAMPLE_RATE);
                        let segment_base = snap.segment_base_frames(freq, AUDIO_SAMPLE_RATE);
                        let estimated = now_abs.saturating_sub(AUDIO_SAMPLE_RATE as u64 / 50);
                        let mut schedule: i128 = if qpc_pos != 0 {
                            snap.frame_for_qpc(qpc_pos, freq, AUDIO_SAMPLE_RATE)
                                .unwrap_or(estimated as i128)
                        } else {
                            self.timeline.fallback_start_frame(estimated) as i128
                        };
                        // Guard only against bogus device timestamps far in the future.
                        let max_sane = now_abs.saturating_add(AUDIO_SAMPLE_RATE as u64) as i128;
                        if schedule > max_sane {
                            schedule = self.timeline.fallback_start_frame(estimated) as i128;
                        }

                        if schedule < segment_base as i128 {
                            let skip_i = segment_base as i128 - schedule;
                            if skip_i < frame_count as i128 {
                                let skip = skip_i as usize;
                                pcm.drain(..skip * 2);
                                self.timeline.schedule_packet(segment_base, &pcm);
                            }
                        } else {
                            self.timeline.schedule_packet(schedule as u64, &pcm);
                        }
                    }
                    if self.capture.ReleaseBuffer(frames).is_err() {
                        break;
                    }
                }
            }
        }
    }

    impl Drop for CaptureStream {
        fn drop(&mut self) {
            unsafe {
                let _ = self.client.Stop();
            }
        }
    }

    fn write_mix_range(
        file: &mut BufWriter<File>,
        streams: &mut [CaptureStream],
        written_frames: &mut u64,
        target_frame: u64,
        gain_num: i32,
        gain_den: i32,
        data_bytes_written: &mut u64,
    ) -> bool {
        if target_frame <= *written_frames {
            return true;
        }
        let total = target_frame - *written_frames;
        let chunk_cap = (AUDIO_SAMPLE_RATE as u64 * 2) as usize; // 2 seconds per chunk
        let mut done: u64 = 0;
        while done < total {
            let chunk = (total - done).min(chunk_cap as u64) as usize;
            let from = *written_frames + done;
            let to = from + chunk as u64;
            let mut mix = vec![0i32; chunk * AUDIO_CHANNELS as usize];
            for s in streams.iter_mut() {
                s.timeline
                    .consume_into(from, to, &mut mix, gain_num, gain_den);
            }
            let mut bytes = Vec::with_capacity(chunk * AUDIO_CHANNELS as usize * 2);
            for sample in mix {
                let v = sample.clamp(i16::MIN as i32, i16::MAX as i32) as i16;
                bytes.extend_from_slice(&v.to_le_bytes());
            }
            if file.write_all(&bytes).is_err() {
                return false;
            }
            *data_bytes_written += bytes.len() as u64;
            done += chunk as u64;
        }
        *written_frames = target_frame;
        true
    }

    fn capture_thread(
        system: bool,
        mic: bool,
        stop: Arc<AtomicBool>,
        gate: Arc<StartGate>,
        out_wav: PathBuf,
    ) -> Option<PathBuf> {
        unsafe {
            let _com = match ComApartment::initialize() {
                Ok(guard) => guard,
                Err(_) => { gate.arrive(); return None; }
            };

            let mut opened: Vec<CaptureStream> = Vec::new();
            if system {
                if let Ok(s) = CaptureStream::open(true) {
                    opened.push(s);
                }
            }
            if mic {
                if let Ok(s) = CaptureStream::open(false) {
                    opened.push(s);
                }
            }
            // Start all streams back-to-back so their device timelines begin together.
            let mut streams: Vec<CaptureStream> = Vec::new();
            for s in opened {
                if s.start().is_ok() {
                    streams.push(s);
                }
            }
            if streams.is_empty() {
                gate.arrive();
                return None;
            }

            let (gain_num, gain_den) = if streams.len() > 1 { (3, 4) } else { (1, 1) };
            let raw_file = match File::create(&out_wav) {
                Ok(f) => f,
                Err(_) => {
                    gate.arrive();
                    drop(streams);
                    return None;
                }
            };
            let mut file = BufWriter::new(raw_file);
            if file.write_all(&[0u8; 44]).is_err() {
                gate.arrive();
                drop(streams);
                let _ = std::fs::remove_file(&out_wav);
                return None;
            }

            // Release both capture workers at the same shared epoch so audio and
            // video timelines start together (pre-epoch packets are trimmed).
            gate.arrive();
            let clock = gate.wait_clock();
            let freq = clock.freq();
            let mut written_frames: u64 = 0;
            let mut data_bytes_written: u64 = 0;
            let mut was_paused = false;
            let mut write_failed = false;

            while !stop.load(Ordering::Relaxed) {
                let now_qpc = qpc_now_ticks();
                let snap = clock.snapshot(now_qpc);
                if snap.paused {
                    for s in streams.iter_mut() {
                        s.poll(false, &snap, freq, now_qpc);
                    }
                    if !was_paused {
                        // Pause boundary is frozen by the shared clock; flush audio
                        // exactly to it so resumed segments continue without drift.
                        let boundary = snap.active_frames(freq, AUDIO_SAMPLE_RATE);
                        if !write_mix_range(
                            &mut file,
                            &mut streams,
                            &mut written_frames,
                            boundary,
                            gain_num,
                            gain_den,
                            &mut data_bytes_written,
                        ) {
                            write_failed = true;
                            break;
                        }
                        for s in streams.iter_mut() {
                            s.timeline.clear();
                        }
                        was_paused = true;
                    }
                } else {
                    if was_paused {
                        for s in streams.iter_mut() {
                            s.timeline.clear();
                        }
                        was_paused = false;
                    }
                    for s in streams.iter_mut() {
                        s.poll(true, &snap, freq, now_qpc);
                    }
                    let active = snap.active_frames(freq, AUDIO_SAMPLE_RATE);
                    let target = active.saturating_sub(WRITE_DELAY_FRAMES);
                    if target > written_frames
                        && !write_mix_range(
                            &mut file,
                            &mut streams,
                            &mut written_frames,
                            target,
                            gain_num,
                            gain_den,
                            &mut data_bytes_written,
                        )
                    {
                        write_failed = true;
                        break;
                    }
                }
                thread::sleep(Duration::from_millis(5));
            }

            if !write_failed {
                let now_qpc = qpc_now_ticks();
                let snap = clock.snapshot(now_qpc);
                let keep = !snap.paused && snap.segment_start_qpc.is_some();
                for s in streams.iter_mut() {
                    s.poll(keep, &snap, freq, now_qpc);
                }
                let final_target = snap.active_frames(freq, AUDIO_SAMPLE_RATE);
                if final_target > written_frames
                    && !write_mix_range(
                        &mut file,
                        &mut streams,
                        &mut written_frames,
                        final_target,
                        gain_num,
                        gain_den,
                        &mut data_bytes_written,
                    )
                {
                    write_failed = true;
                }
            }

            drop(streams);
            if write_failed || data_bytes_written == 0 {
                let _ = std::fs::remove_file(&out_wav);
                return None;
            }
            let header = wav_header_bytes(
                AUDIO_SAMPLE_RATE,
                AUDIO_CHANNELS,
                data_bytes_written.min(u32::MAX as u64) as u32,
            );
            if file.flush().is_err()
                || file.seek(SeekFrom::Start(0)).is_err()
                || file.write_all(&header).is_err()
                || file.flush().is_err()
            {
                let _ = std::fs::remove_file(&out_wav);
                return None;
            }
            Some(out_wav)
        }
    }

    pub fn start_audio_capture(
        system: bool,
        mic: bool,
        stop: Arc<AtomicBool>,
        gate: Arc<StartGate>,
        out_wav: &Path,
    ) -> Option<AudioSession> {
        if !system && !mic {
            return None;
        }
        let stop_clone = Arc::clone(&stop);
        let wav = out_wav.to_path_buf();
        let handle = thread::Builder::new()
            .name("pixwit-wasapi-audio".to_owned())
            .spawn(move || capture_thread(system, mic, stop, gate, wav))
            .ok()?;
        Some(AudioSession {
            stop: stop_clone,
            handle: Some(handle),
        })
    }
}

#[cfg(windows)]
pub use imp::start_audio_capture;

#[cfg(not(windows))]
pub fn start_audio_capture(
    _system: bool,
    _mic: bool,
    _stop: Arc<AtomicBool>,
    _gate: Arc<crate::recording_clock::StartGate>,
    _out_wav: &Path,
) -> Option<AudioSession> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_wav_header_layout() {
        let h = wav_header_bytes(48_000, 2, 192_000);
        assert_eq!(&h[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(h[4..8].try_into().unwrap()), 36 + 192_000);
        assert_eq!(&h[8..12], b"WAVE");
        assert_eq!(&h[12..16], b"fmt ");
        assert_eq!(u16::from_le_bytes(h[20..22].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes(h[22..24].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(h[24..28].try_into().unwrap()), 48_000);
        assert_eq!(u32::from_le_bytes(h[28..32].try_into().unwrap()), 192_000);
        assert_eq!(u16::from_le_bytes(h[32..34].try_into().unwrap()), 4);
        assert_eq!(u16::from_le_bytes(h[34..36].try_into().unwrap()), 16);
        assert_eq!(&h[36..40], b"data");
        assert_eq!(u32::from_le_bytes(h[40..44].try_into().unwrap()), 192_000);
    }

    #[test]
    fn test_mix_pcm16_sums_and_saturates() {
        let a = vec![10_000i16, -10_000, 30_000, 0];
        let b = vec![5_000i16, -5_000];
        let mixed = mix_pcm16_tracks(&[a, b], 2);
        assert_eq!(mixed, vec![15_000, -15_000, 30_000, 0]);
        let loud = vec![i16::MAX, i16::MIN, 1, -1];
        let loud2 = vec![10_000i16, -10_000, 0, 0];
        let clipped = mix_pcm16_tracks(&[loud, loud2], 2);
        assert_eq!(clipped[0], i16::MAX);
        assert_eq!(clipped[1], i16::MIN);
        assert_eq!(clipped[2], 1);
    }

    #[test]
    fn test_mux_args_copy_video_and_aac_audio() {
        let args = build_mux_args(
            Path::new("rec.mp4"),
            Path::new("rec.wav"),
            Path::new("out.mp4"),
        );
        let joined = args.join(" ");
        assert!(joined.contains("-c:v copy"));
        assert!(joined.contains("-c:a aac"));
        assert!(joined.contains("-shortest"));
        assert!(joined.contains("-movflags +faststart"));
        assert!(joined.contains("out.mp4"));
    }

    #[test]
    fn test_mix_empty_tracks_is_silence() {
        let out = mix_pcm16_tracks(&[], 3);
        assert_eq!(out, vec![0; 6]);
    }

    #[test]
    fn test_qpc_ticks_to_frames_handles_sign_and_rounding() {
        let freq = 10_000_000u64;
        assert_eq!(qpc_ticks_to_frames(10_000_000, freq, 48_000), 48_000);
        assert_eq!(qpc_ticks_to_frames(240_000, freq, 48_000), 1_152);
        assert_eq!(qpc_ticks_to_frames(-100_000, freq, 48_000), -480);
        assert_eq!(qpc_ticks_to_frames(123, 0, 48_000), 0);
    }

    #[test]
    fn test_timed_buffer_aligns_streams_and_pads_gaps() {
        let mut system = TimedStreamBuffer::default();
        let mut mic = TimedStreamBuffer::default();
        // System packet starts at frame 100 (2 stereo frames), mic packet at 102.
        system.schedule_packet(100, &[100, -100, 200, -200]);
        mic.schedule_packet(102, &[10, -10]);

        // Mix timeline frames 100..104: mic frames 100-101 are silence,
        // mic frame 102 is aligned with system frame 102 (not shifted).
        let mut mix = vec![0i32; 8];
        system.consume_into(100, 104, &mut mix, 1, 1);
        mic.consume_into(100, 104, &mut mix, 1, 1);
        assert_eq!(mix, vec![100, -100, 200, -200, 10, -10, 0, 0]);
    }

    #[test]
    fn test_timed_buffer_pads_idle_gap_and_trims_overlap() {
        let mut buf = TimedStreamBuffer::default();
        buf.schedule_packet(10, &[1, 2]);
        // Gap between frame 11 and 14 -> frames 11, 12, 13 become silence.
        buf.schedule_packet(14, &[5, 6, 7, 8]);
        // Overlapping packet starting at frame 15: frame 15 is already queued,
        // so its first sample is trimmed and the rest lands at frame 16.
        buf.schedule_packet(15, &[9, 9, 11, 12]);
        let mut mix = vec![0i32; (10..18).len() * 2];
        buf.consume_into(10, 18, &mut mix, 1, 1);
        assert_eq!(
            mix,
            vec![1, 2, 0, 0, 0, 0, 0, 0, 5, 6, 7, 8, 11, 12, 0, 0]
        );
    }

    #[test]
    fn test_timed_buffer_drops_stale_and_mixes_with_gain() {
        let mut buf = TimedStreamBuffer::default();
        buf.schedule_packet(0, &[1000, 1000, 1000, 1000]);
        buf.schedule_packet(2, &[2000, 2000, 2000, 2000]);
        // Writing from frame 1 drops frame 0, applies 3/4 gain to frames 1..4.
        let mut mix = vec![0i32; 6];
        buf.consume_into(1, 4, &mut mix, 3, 4);
        assert_eq!(mix, vec![750, 750, 1500, 1500, 1500, 1500]);
        assert!(buf.is_empty());
    }
}
