//! Windows shell printing helpers for PixWit.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;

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
                        let Ok(mut st) = lock.lock() else { return; };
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
                            let should_store = st.latest_done.as_ref().is_none_or(|prev| req_id >= prev.request_id);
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
    let Ok(mut st) = lock.lock() else { return PrintToken { request_id: 0 }; };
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
        return AsyncPrintResult { ready: false, in_flight: false, request_id: 0, result: None };
    };
    let in_flight = st.busy || st.pending.is_some();
    if let Some(ref done) = st.latest_done {
        let mut out = done.clone();
        out.in_flight = in_flight || out.request_id < st.latest_seq;
        out.ready = out.request_id >= st.latest_seq && !in_flight;
        out
    } else {
        AsyncPrintResult { ready: false, in_flight, request_id: 0, result: None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn print_missing_file_reports_failure() {
        let res = print_image_file(Path::new("Z:/definitely-missing-pixwit-file.png"));
        assert!(!res.ok);
        assert!(!res.message.is_empty());
    }

    #[test]
    fn shell_execute_errors_are_actionable() {
        assert!(describe_shell_execute_error(5).contains("拒绝访问"));
        assert!(describe_shell_execute_error(31).contains("打印关联"));
        assert!(describe_shell_execute_error(32).contains("DLL"));
        assert!(describe_shell_execute_error(999).contains("999"));
    }
}
