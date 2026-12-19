//! Shared wall-clock timeline for screen recording audio/video alignment.
//!
//! Audio packets and video frames are both mapped onto an *active* timeline:
//! paused spans contribute zero elapsed time, and a single stop timestamp freezes
//! both streams to the exact same active duration. `StartGate` holds both
//! capture workers until their devices are initialized so neither stream starts
//! ahead of the other.

use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
pub fn qpc_now_ticks() -> u64 {
    use windows::Win32::System::Performance::QueryPerformanceCounter;
    let mut value: i64 = 0;
    unsafe {
        let _ = QueryPerformanceCounter(&mut value);
    }
    if value > 0 { value as u64 } else { 0 }
}

#[cfg(windows)]
pub fn qpc_frequency() -> u64 {
    use windows::Win32::System::Performance::QueryPerformanceFrequency;
    let mut value: i64 = 0;
    unsafe {
        let _ = QueryPerformanceFrequency(&mut value);
    }
    if value > 0 { value as u64 } else { 10_000_000 }
}

#[cfg(not(windows))]
pub fn qpc_now_ticks() -> u64 {
    use std::sync::OnceLock;
    use std::time::Instant;
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    let epoch = EPOCH.get_or_init(Instant::now);
    epoch.elapsed().as_nanos().min(u64::MAX as u128) as u64
}

#[cfg(not(windows))]
pub fn qpc_frequency() -> u64 {
    1_000_000_000
}

/// Converts a QPC tick delta (possibly negative) to an integer frame count.
pub fn ticks_to_frames(ticks: i128, freq: u64, rate: u32) -> i128 {
    if freq == 0 || rate == 0 {
        return 0;
    }
    ticks * rate as i128 / freq as i128
}

/// Number of full frames of `rate` covered by a non-negative active tick span.
pub fn active_frames_for_ticks(active_ticks: i128, freq: u64, rate: u32) -> u64 {
    if active_ticks <= 0 || freq == 0 || rate == 0 {
        return 0;
    }
    ((active_ticks as u128).saturating_mul(rate as u128) / freq as u128)
        .min(u64::MAX as u128) as u64
}

/// Number of video frames that should have been captured by an active duration.
/// Frame 0 is captured at active time 0, frame k at `k / fps`; therefore the
/// count is `floor(D * fps) + 1`. Output duration differs from `D` by less than
/// one frame, matching audio written at `floor(D * sample_rate)` samples.
pub fn video_frames_due(active_ticks: i128, freq: u64, fps: u32) -> u64 {
    active_frames_for_ticks(active_ticks, freq, fps).saturating_add(1)
}

/// Active ticks needed before frame `frame_index` (`>= 1`) is due.
pub fn tick_threshold_for_video_frame(frame_index: u64, freq: u64, fps: u32) -> i128 {
    if freq == 0 || fps == 0 {
        return 0;
    }
    let numer = frame_index as i128 * freq as i128;
    (numer + fps as i128 - 1) / fps as i128
}

#[derive(Clone, Debug)]
pub struct ClockSnapshot {
    /// Total active ticks accumulated up to the requested time (frozen on stop).
    pub active_ticks: i128,
    /// Active ticks accumulated before the current mapping segment.
    pub segment_base_ticks: i128,
    /// QPC start of the current active segment, when a packet can be mapped.
    pub segment_start_qpc: Option<u64>,
    pub paused: bool,
    pub stopped: bool,
    pub stop_qpc: Option<u64>,
    pub generation: u64,
}

impl ClockSnapshot {
    pub fn active_frames(&self, freq: u64, rate: u32) -> u64 {
        active_frames_for_ticks(self.active_ticks, freq, rate)
    }

    pub fn active_seconds(&self, freq: u64) -> f64 {
        if freq == 0 || self.active_ticks <= 0 {
            0.0
        } else {
            self.active_ticks as f64 / freq as f64
        }
    }

    /// Maps a QPC packet timestamp onto the active timeline in audio frames.
    /// Returns `None` when no active segment is currently mappable (paused or
    /// stopped while paused). The result can be negative for packets preceding
    /// the shared start; callers trim those samples.
    pub fn frame_for_qpc(&self, qpc_pos: u64, freq: u64, rate: u32) -> Option<i128> {
        let seg_start = self.segment_start_qpc?;
        let rel = qpc_pos as i128 - seg_start as i128;
        let ticks = self.segment_base_ticks + rel;
        Some(ticks_to_frames(ticks, freq, rate))
    }

    pub fn segment_base_frames(&self, freq: u64, rate: u32) -> u64 {
        if self.segment_start_qpc.is_none() {
            return self.active_frames(freq, rate);
        }
        ticks_to_frames(self.segment_base_ticks, freq, rate).max(0) as u64
    }
}

struct ClockInner {
    base_ticks: i128,
    segment_start_qpc: Option<u64>,
    stop_qpc: Option<u64>,
    paused: bool,
    stopped: bool,
    generation: u64,
}

/// Thread-safe active recording clock shared by the video worker, WASAPI audio
/// thread, status queries and stop/toggle controls.
pub struct RecordingClock {
    freq: u64,
    inner: Mutex<ClockInner>,
}

impl RecordingClock {
    pub fn new(start_qpc: u64, freq: u64) -> Self {
        Self {
            freq: freq.max(1),
            inner: Mutex::new(ClockInner {
                base_ticks: 0,
                segment_start_qpc: Some(start_qpc),
                stop_qpc: None,
                paused: false,
                stopped: false,
                generation: 0,
            }),
        }
    }

    pub fn freq(&self) -> u64 {
        self.freq
    }

    pub fn snapshot(&self, now_qpc: u64) -> ClockSnapshot {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        snapshot_locked(&inner, now_qpc)
    }

    /// Returns the paused state at `now_qpc` without taking a snapshot clone.
    pub fn is_paused(&self, _now_qpc: u64) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.paused
    }

    pub fn is_stopped(&self) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.stopped
    }

    pub fn set_paused(&self, paused: bool, now_qpc: u64) -> ClockSnapshot {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.stopped && inner.paused != paused {
            if paused {
                if let Some(seg) = inner.segment_start_qpc {
                    let end = now_qpc.max(seg);
                    inner.base_ticks += (end as i128 - seg as i128).max(0);
                }
                inner.segment_start_qpc = None;
                inner.paused = true;
            } else {
                if inner.segment_start_qpc.is_none() {
                    inner.segment_start_qpc = Some(now_qpc);
                }
                inner.paused = false;
            }
            inner.generation = inner.generation.wrapping_add(1);
        }
        snapshot_locked(&inner, now_qpc)
    }

    /// Freezes the active timeline at `now_qpc`. Subsequent snapshots return
    /// the same active duration so audio flush and video trailing frames share
    /// one exact boundary.
    pub fn stop(&self, now_qpc: u64) -> ClockSnapshot {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.stopped {
            if !inner.paused {
                if let Some(seg) = inner.segment_start_qpc {
                    inner.stop_qpc = Some(now_qpc.max(seg));
                } else {
                    inner.stop_qpc = None;
                }
            } else {
                inner.segment_start_qpc = None;
                inner.stop_qpc = None;
            }
            inner.stopped = true;
            inner.generation = inner.generation.wrapping_add(1);
        }
        snapshot_locked(&inner, now_qpc)
    }
}

fn snapshot_locked(inner: &ClockInner, now_qpc: u64) -> ClockSnapshot {
    let active_ticks = if let Some(seg) = inner.segment_start_qpc {
        if inner.paused {
            inner.base_ticks
        } else {
            let end = if inner.stopped {
                inner.stop_qpc.unwrap_or(seg)
            } else {
                now_qpc
            };
            let rel = (end as i128 - seg as i128).max(0);
            inner.base_ticks + rel
        }
    } else {
        inner.base_ticks
    };
    ClockSnapshot {
        active_ticks,
        segment_base_ticks: inner.base_ticks,
        segment_start_qpc: if inner.paused {
            None
        } else {
            inner.segment_start_qpc
        },
        paused: inner.paused,
        stopped: inner.stopped,
        stop_qpc: inner.stop_qpc,
        generation: inner.generation,
    }
}

struct GateInner {
    ready: usize,
    open: bool,
    clock: Option<Arc<RecordingClock>>,
}

/// Rendezvous point where capture workers signal device readiness and then wait
/// for the shared recording epoch to open.
pub struct StartGate {
    inner: Mutex<GateInner>,
    cv: Condvar,
    expected: usize,
}

impl StartGate {
    pub fn new(expected: usize) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(GateInner {
                ready: 0,
                open: false,
                clock: None,
            }),
            cv: Condvar::new(),
            expected: expected.max(1),
        })
    }

    pub fn arrive(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.ready = g.ready.saturating_add(1);
        self.cv.notify_all();
    }

    /// Waits until all workers checked in (or `timeout` expires), then opens
    /// the gate with a fresh clock anchored at the current QPC time.
    pub fn open_when_ready(&self, timeout: Duration) -> Arc<RecordingClock> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let deadline = Instant::now() + timeout;
        while g.ready < self.expected && !g.open {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            let (next, wait_res) = self
                .cv
                .wait_timeout(g, rem)
                .unwrap_or_else(|e| e.into_inner());
            g = next;
            if wait_res.timed_out() {
                break;
            }
        }
        if let Some(clock) = g.clock.as_ref() {
            return Arc::clone(clock);
        }
        let clock = Arc::new(RecordingClock::new(qpc_now_ticks(), qpc_frequency()));
        g.clock = Some(Arc::clone(&clock));
        g.open = true;
        self.cv.notify_all();
        clock
    }

    /// Blocks the calling worker until the shared clock exists.
    pub fn wait_clock(&self) -> Arc<RecordingClock> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while !g.open {
            g = self.cv.wait(g).unwrap_or_else(|e| e.into_inner());
        }
        Arc::clone(g.clock.as_ref().expect("gate opened with clock"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FREQ: u64 = 10_000_000;

    #[test]
    fn clock_active_timeline_excludes_pauses_and_freezes_on_stop() {
        let clock = RecordingClock::new(1_000_000, FREQ);
        // 1s active -> pause at 1s
        let s = clock.set_paused(true, 11_000_000);
        assert_eq!(s.active_ticks, FREQ as i128);
        assert!(s.paused);
        assert_eq!(s.segment_start_qpc, None);
        // Still paused 5s later: active time must not advance.
        assert_eq!(clock.snapshot(61_000_000).active_ticks, FREQ as i128);
        // Resume for 0.5s, then stop.
        let r = clock.set_paused(false, 71_000_000);
        assert!(!r.paused);
        assert_eq!(r.segment_start_qpc, Some(71_000_000));
        let stopped = clock.stop(76_000_000);
        assert!(stopped.stopped);
        // Frozen even as wall clock advances.
        assert_eq!(stopped.active_ticks, FREQ as i128 + FREQ as i128 / 2);
        assert_eq!(clock.snapshot(90_000_000).active_ticks, stopped.active_ticks);
    }

    #[test]
    fn clock_maps_audio_packet_qpc_onto_active_frames_and_skips_pre_start() {
        let clock = RecordingClock::new(10_000_000, FREQ);
        // 0.5s after start: frame 24_000 at 48 kHz.
        let snap = clock.snapshot(15_000_000);
        assert_eq!(snap.frame_for_qpc(15_000_000, FREQ, 48_000), Some(24_000));
        // Packet captured 100ms before shared start is negative -> trimmed.
        assert_eq!(snap.frame_for_qpc(9_000_000, FREQ, 48_000), Some(-4_800));
        // Paused snapshots have no active packet mapping.
        let paused = clock.set_paused(true, 16_000_000);
        assert_eq!(paused.frame_for_qpc(15_500_000, FREQ, 48_000), None);
    }

    #[test]
    fn video_frame_grid_and_audio_duration_stay_within_one_frame() {
        let freq = FREQ;
        let fps = 60u32;
        let rate = 48_000u32;
        // 23.8s active: exactly 23.8s of audio samples. Frame 0 is captured at
        // t=0, so a stop that lands exactly on a frame boundary includes the
        // boundary frame; duration delta stays bounded by one frame period.
        let ticks = (freq as i128 * 238) / 10;
        let audio = active_frames_for_ticks(ticks, freq, rate);
        let video = video_frames_due(ticks, freq, fps);
        assert_eq!(audio, 1_142_400);
        assert_eq!(video, 1429);
        let video_duration = video as f64 / fps as f64;
        let audio_duration = audio as f64 / rate as f64;
        assert!(video_duration - audio_duration <= 1.0 / fps as f64 + 1e-6);
        assert!(audio_duration - 23.8 < 1e-6);

        // Non-integral duration: both durations differ by less than one frame.
        let ticks2 = (freq as i128 * 1005) / 1000; // 1.005s
        let audio_frames = active_frames_for_ticks(ticks2, freq, rate);
        let video_frames = video_frames_due(ticks2, freq, fps);
        let diff = ((video_frames as f64 / fps as f64) - (audio_frames as f64 / rate as f64)).abs();
        assert!(diff < 1.0 / fps as f64 + 1e-6, "diff={diff}");
        assert_eq!(
            tick_threshold_for_video_frame(1, freq, fps),
            (freq as i128 + fps as i128 - 1) / fps as i128
        );
    }

    #[test]
    fn start_gate_opens_after_timeout_and_releases_waiters() {
        let gate = StartGate::new(2);
        gate.arrive();
        let clock = gate.open_when_ready(Duration::from_millis(5));
        let waited = gate.wait_clock();
        assert_eq!(clock.freq(), waited.freq());
        assert!(!clock.is_stopped());
    }
}
