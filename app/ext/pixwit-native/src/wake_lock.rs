//! Thread-local RAII wake lock for Windows (`SetThreadExecutionState`).
//!
//! Keeps the system (and optionally the display) awake for the lifetime of a
//! background recording or media export worker thread. Because Win32's
//! `SetThreadExecutionState` is per-thread, `WakeLockGuard` is `!Send` so it
//! must be acquired and dropped on the same worker thread.

use std::cell::RefCell;
use std::marker::PhantomData;

pub const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
pub const ES_DISPLAY_REQUIRED: u32 = 0x0000_0002;
pub const ES_CONTINUOUS: u32 = 0x8000_0000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WakeLockMode {
    System,
    SystemAndDisplay,
}

#[derive(Default)]
struct ThreadWakeCounts {
    system_refs: u32,
    display_refs: u32,
}

impl ThreadWakeCounts {
    fn current_flags(&self) -> u32 {
        let mut flags = ES_CONTINUOUS;
        if self.system_refs > 0 || self.display_refs > 0 {
            flags |= ES_SYSTEM_REQUIRED;
        }
        if self.display_refs > 0 {
            flags |= ES_DISPLAY_REQUIRED;
        }
        flags
    }

    fn acquire(&mut self, mode: WakeLockMode) -> u32 {
        match mode {
            WakeLockMode::System => self.system_refs = self.system_refs.saturating_add(1),
            WakeLockMode::SystemAndDisplay => {
                self.display_refs = self.display_refs.saturating_add(1);
            }
        }
        self.current_flags()
    }

    fn release(&mut self, mode: WakeLockMode) -> u32 {
        match mode {
            WakeLockMode::System => self.system_refs = self.system_refs.saturating_sub(1),
            WakeLockMode::SystemAndDisplay => {
                self.display_refs = self.display_refs.saturating_sub(1);
            }
        }
        self.current_flags()
    }
}

thread_local! {
    static THREAD_WAKE_COUNTS: RefCell<ThreadWakeCounts> = RefCell::new(ThreadWakeCounts::default());
}

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetThreadExecutionState(es_flags: u32) -> u32;
}

#[cfg(target_os = "windows")]
fn apply_thread_execution_state(flags: u32) {
    // SAFETY: Win32 `SetThreadExecutionState` only mutates the calling thread's
    // power-request bitmask and has no pointer arguments.
    unsafe {
        let _ = SetThreadExecutionState(flags);
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_thread_execution_state(_flags: u32) {}

/// Scoped wake lock that restores the thread's execution state on drop.
/// Intentionally `!Send` because `SetThreadExecutionState` is per-thread.
pub struct WakeLockGuard {
    mode: WakeLockMode,
    _not_send: PhantomData<*const ()>,
}

impl WakeLockGuard {
    pub fn acquire(mode: WakeLockMode) -> Self {
        let flags = THREAD_WAKE_COUNTS.with(|cell| cell.borrow_mut().acquire(mode));
        apply_thread_execution_state(flags);
        Self {
            mode,
            _not_send: PhantomData,
        }
    }

    /// Prevent system sleep (for background video/GIF export workers).
    pub fn acquire_system() -> Self {
        Self::acquire(WakeLockMode::System)
    }

    /// Prevent both system sleep and display off (for active screen recording).
    pub fn acquire_display() -> Self {
        Self::acquire(WakeLockMode::SystemAndDisplay)
    }
}

impl Drop for WakeLockGuard {
    fn drop(&mut self) {
        let flags = THREAD_WAKE_COUNTS.with(|cell| cell.borrow_mut().release(self.mode));
        apply_thread_execution_state(flags);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_wake_counts_tracks_nesting_and_resets_to_continuous() {
        let mut counts = ThreadWakeCounts::default();
        assert_eq!(counts.current_flags(), ES_CONTINUOUS);

        assert_eq!(
            counts.acquire(WakeLockMode::System),
            ES_CONTINUOUS | ES_SYSTEM_REQUIRED
        );
        assert_eq!(
            counts.acquire(WakeLockMode::SystemAndDisplay),
            ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
        );
        assert_eq!(
            counts.release(WakeLockMode::System),
            ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
        );
        assert_eq!(counts.release(WakeLockMode::SystemAndDisplay), ES_CONTINUOUS);
    }

    #[test]
    fn wake_lock_guard_restores_counts_on_drop() {
        {
            let _sys = WakeLockGuard::acquire_system();
            {
                let _disp = WakeLockGuard::acquire_display();
                THREAD_WAKE_COUNTS.with(|cell| {
                    let c = cell.borrow();
                    assert_eq!(c.system_refs, 1);
                    assert_eq!(c.display_refs, 1);
                    assert_eq!(
                        c.current_flags(),
                        ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
                    );
                });
            }
            THREAD_WAKE_COUNTS.with(|cell| {
                let c = cell.borrow();
                assert_eq!(c.system_refs, 1);
                assert_eq!(c.display_refs, 0);
                assert_eq!(c.current_flags(), ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
            });
        }
        THREAD_WAKE_COUNTS.with(|cell| {
            let c = cell.borrow();
            assert_eq!(c.system_refs, 0);
            assert_eq!(c.display_refs, 0);
            assert_eq!(c.current_flags(), ES_CONTINUOUS);
        });
    }
}
