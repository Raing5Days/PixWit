#[cfg(windows)]
use windows_sys::core::BOOL;
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    UI::WindowsAndMessaging::{
        EnumWindows, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SendMessageTimeoutW,
        SetForegroundWindow, ShowWindow, SMTO_ABORTIFHUNG, SMTO_BLOCK, SW_RESTORE, WM_GETTEXT,
    },
};

// NSH 0.11.0 opens its built-in updater outside the TSX window registry.
const UPDATER_TITLE: &str = "Software Update";
#[cfg(windows)]
const TITLE_QUERY_TIMEOUT_MS: u32 = 50;

fn is_updater(process: u32, current_process: u32, visible: bool, title: &str) -> bool {
    visible && process == current_process && title == UPDATER_TITLE
}

#[cfg(windows)]
unsafe fn read_window_title_nonblocking(window: HWND) -> Option<String> {
    let mut title = [0u16; 64];
    let mut written: usize = 0;
    // Use SendMessageTimeoutW instead of GetWindowTextW so a busy or modal updater
    // thread in the same process can never block the main UI thread indefinitely.
    let ok = unsafe {
        SendMessageTimeoutW(
            window,
            WM_GETTEXT,
            title.len() as WPARAM,
            title.as_mut_ptr() as LPARAM,
            SMTO_ABORTIFHUNG | SMTO_BLOCK,
            TITLE_QUERY_TIMEOUT_MS,
            &mut written,
        )
    };
    if ok == 0 || written == 0 {
        return None;
    }
    let len = written.min(title.len().saturating_sub(1));
    Some(String::from_utf16_lossy(&title[..len]))
}

#[cfg(windows)]
unsafe extern "system" fn find_updater(window: HWND, target: LPARAM) -> BOOL {
    if target == 0 {
        return 0;
    }
    let mut process = 0;
    let current = std::process::id();
    // SAFETY: EnumWindows supplies a live HWND and target points to the caller's HWND slot.
    unsafe {
        GetWindowThreadProcessId(window, &mut process);
        if process != current {
            return 1;
        }
        // Ignore hidden helper/closed windows; minimized windows still report visible = true.
        if IsWindowVisible(window) == 0 {
            return 1;
        }
        if let Some(title) = read_window_title_nonblocking(window)
            && is_updater(process, current, true, &title)
        {
            *(target as *mut HWND) = window;
            return 0;
        }
    }
    1
}

#[cfg(windows)]
pub(crate) fn focus_existing() -> bool {
    let mut window: HWND = std::ptr::null_mut();
    // SAFETY: EnumWindows calls back synchronously while the HWND slot is alive.
    unsafe {
        EnumWindows(Some(find_updater), &mut window as *mut HWND as LPARAM);
        if window.is_null() {
            return false;
        }
        if IsIconic(window) != 0 {
            ShowWindow(window, SW_RESTORE);
        }
        // An existing window still prevents a new check if Windows denies focus.
        SetForegroundWindow(window);
    }
    true
}

#[cfg(not(windows))]
pub(crate) fn focus_existing() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn detects_only_visible_local_updater_window_and_releases_it_after_close() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, SetWindowTextW, ShowWindow, SW_HIDE, SW_SHOWNOACTIVATE,
        };

        struct TestWindow(HWND);
        impl Drop for TestWindow {
            fn drop(&mut self) {
                // SAFETY: this test owns the window and drops it on its creating thread.
                unsafe { DestroyWindow(self.0) };
            }
        }

        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let initial_title: Vec<u16> = "PixWit updater test\0".encode_utf16().collect();
        // SAFETY: strings are NUL-terminated and the built-in STATIC class needs no instance.
        let window = TestWindow(unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                initial_title.as_ptr(),
                0,
                0,
                0,
                100,
                100,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        });
        assert!(!window.0.is_null());
        assert!(!focus_existing());

        let updater_title: Vec<u16> = format!("{UPDATER_TITLE}\0").encode_utf16().collect();
        // SAFETY: the test window is alive and title is NUL-terminated.
        assert_ne!(unsafe { SetWindowTextW(window.0, updater_title.as_ptr()) }, 0);
        // Hidden window with matching title must NOT block future update checks.
        assert!(!focus_existing());

        unsafe { ShowWindow(window.0, SW_SHOWNOACTIVATE) };
        assert!(focus_existing());

        unsafe { ShowWindow(window.0, SW_HIDE) };
        assert!(!focus_existing());

        drop(window);
        assert!(!focus_existing());
    }

    #[test]
    fn only_matches_visible_current_process_and_exact_updater_title() {
        assert!(is_updater(42, 42, true, "Software Update"));
        assert!(!is_updater(42, 42, false, "Software Update"));
        assert!(!is_updater(43, 42, true, "Software Update"));
        assert!(!is_updater(42, 42, true, "PixWit"));
        assert!(!is_updater(42, 42, true, "Software Update - Other"));
    }
}
