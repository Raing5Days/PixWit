//! Zero-UAC HKCU Windows file association management for PixWit's standalone media viewer.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

pub const SUPPORTED_MEDIA_EXTS: &[&str] = crate::media_kinds::MEDIA_EXTENSIONS;
const PROG_ID: &str = "PixWit.Image";

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtAssocEntry {
    pub ext: String,
    pub registered: bool,
    pub active_prog_id: String,
    pub is_system_default: bool,
    pub points_to_other_pixwit: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileAssocStatus {
    pub ok: bool,
    pub exe_path: String,
    pub entries: Vec<ExtAssocEntry>,
    pub message: String,
}

pub fn normalize_extensions(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for item in raw {
        let trimmed = item.trim().to_ascii_lowercase();
        if trimmed.is_empty() {
            continue;
        }
        let with_dot = if trimmed.starts_with('.') {
            trimmed
        } else {
            format!(".{trimmed}")
        };
        if SUPPORTED_MEDIA_EXTS.contains(&with_dot.as_str()) && !out.contains(&with_dot) {
            out.push(with_dot);
        }
    }
    out
}

pub fn command_matches_current_exe(cmd: &str, exe_path: &str) -> bool {
    let clean_exe = exe_path.trim().trim_matches('"').to_ascii_lowercase();
    if clean_exe.is_empty() {
        return false;
    }
    cmd.to_ascii_lowercase().contains(&clean_exe)
}

pub fn dev_open_bridge_script_path() -> PathBuf {
    crate::gallery::app_data_dir().join("dev-open-bridge.vbs")
}

pub fn command_invokes_dev_bridge(cmd: &str, bridge_path: &Path) -> bool {
    let script = bridge_path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    if script.is_empty() {
        return false;
    }
    let normalized_cmd = cmd.replace('/', "\\").to_ascii_lowercase();
    normalized_cmd.contains(&script) && normalized_cmd.contains("wscript")
}

fn decode_pending_open_text(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(windows)]
mod win_reg {
    use super::{
        ExtAssocEntry, FileAssocStatus, PROG_ID, SUPPORTED_MEDIA_EXTS, command_matches_current_exe,
    };
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW,
    };
    use windows_sys::Win32::UI::Shell::{SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn current_exe_path_string() -> String {
        std::env::current_exe()
            .ok()
            .map(|p| {
                let s = p.to_string_lossy().into_owned();
                s.strip_prefix("\\\\?\\").map(str::to_owned).unwrap_or(s)
            })
            .unwrap_or_default()
    }

    fn reg_set_sz(subkey: &str, value_name: Option<&str>, data: &str) -> Result<(), String> {
        let subkey_w = to_wide(subkey);
        let data_w = to_wide(data);
        let name_w = value_name.map(to_wide);
        unsafe {
            let mut hkey: HKEY = null_mut();
            let rc = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                0,
                null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                null(),
                &mut hkey,
                null_mut(),
            );
            if rc != ERROR_SUCCESS {
                return Err(format!("写入注册表键失败 ({subkey}): code={rc}"));
            }
            let rc2 = RegSetValueExW(
                hkey,
                name_w.as_ref().map_or(null(), |v| v.as_ptr()),
                0,
                REG_SZ,
                data_w.as_ptr().cast::<u8>(),
                (data_w.len() * std::mem::size_of::<u16>()) as u32,
            );
            RegCloseKey(hkey);
            if rc2 != ERROR_SUCCESS {
                return Err(format!("写入注册表值失败 ({subkey}): code={rc2}"));
            }
            Ok(())
        }
    }

    fn reg_get_sz(subkey: &str, value_name: Option<&str>) -> Option<String> {
        let subkey_w = to_wide(subkey);
        let name_w = value_name.map(to_wide);
        unsafe {
            let mut hkey: HKEY = null_mut();
            if RegOpenKeyExW(HKEY_CURRENT_USER, subkey_w.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey)
                != ERROR_SUCCESS
            {
                return None;
            }
            let mut dtype: u32 = 0;
            let mut byte_len: u32 = 0;
            let name_ptr = name_w.as_ref().map_or(null(), |v| v.as_ptr());
            if RegQueryValueExW(hkey, name_ptr, null_mut(), &mut dtype, null_mut(), &mut byte_len)
                != ERROR_SUCCESS
                || byte_len < 2
            {
                RegCloseKey(hkey);
                return None;
            }
            let mut buf = vec![0u16; (byte_len as usize) / 2 + 1];
            let rc = RegQueryValueExW(
                hkey,
                name_ptr,
                null_mut(),
                &mut dtype,
                buf.as_mut_ptr().cast::<u8>(),
                &mut byte_len,
            );
            RegCloseKey(hkey);
            if rc != ERROR_SUCCESS {
                return None;
            }
            let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            Some(String::from_utf16_lossy(&buf[..end]))
        }
    }

    fn reg_delete_value(subkey: &str, value_name: Option<&str>) {
        let subkey_w = to_wide(subkey);
        let name_w = value_name.map(to_wide);
        unsafe {
            let mut hkey: HKEY = null_mut();
            if RegOpenKeyExW(HKEY_CURRENT_USER, subkey_w.as_ptr(), 0, KEY_SET_VALUE, &mut hkey)
                == ERROR_SUCCESS
            {
                let _ = RegDeleteValueW(hkey, name_w.as_ref().map_or(null(), |v| v.as_ptr()));
                RegCloseKey(hkey);
            }
        }
    }

    fn is_dev_host_exe(exe_path: &str) -> bool {
        let lower = exe_path.trim().to_ascii_lowercase();
        lower.contains("\\.nsh\\")
            || lower.ends_with("nsh-host.exe")
            || lower.contains("\\target\\debug\\")
    }

    fn exe_file_name(exe_path: &str) -> Option<String> {
        std::path::Path::new(exe_path)
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::to_owned)
    }

    fn wscript_exe_path() -> String {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_owned());
        format!("{root}\\System32\\wscript.exe")
    }

    fn write_dev_bridge_script(host_process: &str) -> Result<std::path::PathBuf, String> {
        let script_path = super::dev_open_bridge_script_path();
        if let Some(parent) = script_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("无法创建开发模式桥接目录：{e}"))?;
        }
        let process_wql = host_process.replace('\'', "''");
        let script = format!(
            r#"Option Explicit
Dim fso, sh, queueDir, parentDir, i, stamp, tmpName, tmpPath, txtPath, f, svc, procs, hasHost
If WScript.Arguments.Count = 0 Then WScript.Quit 0
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

hasHost = True
On Error Resume Next
Set svc = GetObject("winmgmts:\\.\root\cimv2")
Set procs = svc.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name='{process_wql}'")
If Err.Number = 0 Then
  hasHost = (procs.Count > 0)
End If
Err.Clear
On Error GoTo 0

If Not hasHost Then
  MsgBox "PixWit 开发实例尚未运行，请先在项目目录执行 nsh run 后再试。", vbInformation, "PixWit"
  WScript.Quit 0
End If

queueDir = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\PixWit\open_queue"
parentDir = fso.GetParentFolderName(queueDir)
If Not fso.FolderExists(parentDir) Then fso.CreateFolder(parentDir)
If Not fso.FolderExists(queueDir) Then fso.CreateFolder(queueDir)
stamp = CStr(DateDiff("s", "1970-01-01 00:00:00", Now))
For i = 0 To WScript.Arguments.Count - 1
  tmpName = fso.GetTempName()
  tmpPath = queueDir & "\" & tmpName
  txtPath = queueDir & "\" & stamp & "_" & CStr(i) & "_" & fso.GetBaseName(tmpName) & ".txt"
  Set f = fso.CreateTextFile(tmpPath, True, True)
  f.WriteLine WScript.Arguments(i)
  f.Close
  fso.MoveFile tmpPath, txtPath
Next
"#,
            process_wql = process_wql
        );
        let mut bytes = vec![0xFFu8, 0xFE];
        for unit in script.encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        std::fs::write(&script_path, bytes)
            .map_err(|e| format!("无法写入开发模式桥接脚本：{e}"))?;
        Ok(script_path)
    }

    fn dev_bridge_open_command(exe_path: &str) -> Result<String, String> {
        let host_name = exe_file_name(exe_path)
            .unwrap_or_else(|| "nsh-app-pixwit-native-windows-host.exe".to_owned());
        let script_path = write_dev_bridge_script(&host_name)?;
        Ok(format!(
            "\"{}\" //nologo \"{}\" \"%1\"",
            wscript_exe_path(),
            script_path.to_string_lossy()
        ))
    }

    fn application_key_names(exe_path: &str) -> Vec<String> {
        let mut names = vec!["PixWit.exe".to_owned()];
        if is_dev_host_exe(exe_path) {
            if let Some(name) = exe_file_name(exe_path) {
                if !names.iter().any(|n| n.eq_ignore_ascii_case(&name)) {
                    names.push(name);
                }
            }
        }
        names
    }

    fn register_application_entry(
        app_name: &str,
        display_name: &str,
        default_icon: &str,
        open_cmd: &str,
    ) -> Result<(), String> {
        let base = format!("Software\\Classes\\Applications\\{app_name}");
        reg_set_sz(&base, None, display_name)
            .and_then(|_| reg_set_sz(&base, Some("FriendlyAppName"), display_name))
            .and_then(|_| reg_set_sz(&format!("{base}\\DefaultIcon"), None, default_icon))
            .and_then(|_| reg_set_sz(&format!("{base}\\shell\\open\\command"), None, open_cmd))
    }

    pub(crate) fn command_target_is_existing_pixwit(cmd: &str) -> bool {
        let trimmed = cmd.trim();
        let exe_part = if let Some(rest) = trimmed.strip_prefix('"') {
            rest.split('"').next().unwrap_or("")
        } else {
            trimmed.split_whitespace().next().unwrap_or("")
        };
        let path = std::path::Path::new(exe_part);
        let is_pixwit_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("pixwit.exe"));
        is_pixwit_name && path.is_file()
    }

    pub fn get_file_associations() -> FileAssocStatus {
        let exe_path = current_exe_path_string();
        let dev_mode = is_dev_host_exe(&exe_path);
        let app_names = application_key_names(&exe_path);
        let bridge_path = super::dev_open_bridge_script_path();
        let cmd_matches = |subkey: &str| {
            reg_get_sz(subkey, None)
                .map(|cmd| {
                    command_matches_current_exe(&cmd, &exe_path)
                        || (dev_mode
                            && (command_target_is_existing_pixwit(&cmd)
                                || super::command_invokes_dev_bridge(&cmd, &bridge_path)))
                })
                .unwrap_or(false)
        };
        let prog_cmd_ok = cmd_matches(&format!("Software\\Classes\\{PROG_ID}\\shell\\open\\command"));
        let app_cmd_ok = cmd_matches("Software\\Classes\\Applications\\PixWit.exe\\shell\\open\\command");
        let dev_app_cmd_ok = app_names
            .iter()
            .filter(|name| !name.eq_ignore_ascii_case("PixWit.exe"))
            .any(|name| cmd_matches(&format!("Software\\Classes\\Applications\\{name}\\shell\\open\\command")));

        let entries = SUPPORTED_MEDIA_EXTS
            .iter()
            .map(|&ext| {
                let cap_matches = reg_get_sz("Software\\PixWit\\Capabilities\\FileAssociations", Some(ext))
                    .map(|v| v == PROG_ID)
                    .unwrap_or(false)
                    && prog_cmd_ok;
                let user_choice_latest_key = format!(
                    "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{ext}\\UserChoiceLatest\\ProgId"
                );
                let user_choice_key = format!(
                    "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{ext}\\UserChoice"
                );
                let ext_key = format!("Software\\Classes\\{ext}");
                let active_prog_id = reg_get_sz(&user_choice_latest_key, Some("ProgId"))
                    .filter(|s| !s.is_empty())
                    .or_else(|| reg_get_sz(&user_choice_key, Some("ProgId")).filter(|s| !s.is_empty()))
                    .or_else(|| reg_get_sz(&ext_key, None))
                    .unwrap_or_default();
                let is_listed_pixwit_app = active_prog_id.eq_ignore_ascii_case("Applications\\PixWit.exe")
                    || active_prog_id.eq_ignore_ascii_case("PixWit.exe");
                let is_dev_pixwit_app = app_names.iter().any(|name| {
                    !name.eq_ignore_ascii_case("PixWit.exe")
                        && (active_prog_id.eq_ignore_ascii_case(&format!("Applications\\{name}"))
                            || active_prog_id.eq_ignore_ascii_case(name))
                });
                let is_pixwit_prog = active_prog_id.eq_ignore_ascii_case(PROG_ID)
                    || is_listed_pixwit_app
                    || is_dev_pixwit_app;
                let is_system_default = (active_prog_id.eq_ignore_ascii_case(PROG_ID) && prog_cmd_ok)
                    || (is_listed_pixwit_app && app_cmd_ok)
                    || (is_dev_pixwit_app && dev_app_cmd_ok);
                ExtAssocEntry {
                    ext: ext.to_owned(),
                    registered: cap_matches,
                    active_prog_id,
                    is_system_default,
                    points_to_other_pixwit: is_pixwit_prog && !is_system_default,
                }
            })
            .collect();

        FileAssocStatus {
            ok: true,
            exe_path,
            entries,
            message: "已读取当前用户图片/视频关联状态".to_owned(),
        }
    }

    pub fn set_file_associations(selected: &[String]) -> FileAssocStatus {
        let exe_path = current_exe_path_string();
        if exe_path.is_empty() {
            return FileAssocStatus {
                ok: false,
                exe_path,
                entries: get_file_associations().entries,
                message: "无法获取当前可执行文件路径".to_owned(),
            };
        }

        let dev_mode = is_dev_host_exe(&exe_path);
        let open_cmd = if dev_mode && !selected.is_empty() {
            match dev_bridge_open_command(&exe_path) {
                Ok(cmd) => cmd,
                Err(message) => {
                    return FileAssocStatus {
                        ok: false,
                        exe_path,
                        entries: get_file_associations().entries,
                        message,
                    };
                }
            }
        } else {
            format!("\"{exe_path}\" \"%1\"")
        };
        let app_names = application_key_names(&exe_path);
        let theme_id = crate::load_saved_theme_id();
        let default_icon = crate::theme_icon::write_theme_ico_file(&theme_id)
            .map(|p| format!("\"{}\",0", p.to_string_lossy()))
            .unwrap_or_else(|_| format!("\"{exe_path}\",0"));

        if !selected.is_empty() {
            let mut reg_error = reg_set_sz(&format!("Software\\Classes\\{PROG_ID}"), None, "PixWit")
                .and_then(|_| reg_set_sz(&format!("Software\\Classes\\{PROG_ID}\\DefaultIcon"), None, &default_icon))
                .and_then(|_| reg_set_sz(&format!("Software\\Classes\\{PROG_ID}\\shell\\open\\command"), None, &open_cmd))
                .and_then(|_| reg_set_sz("Software\\PixWit\\Capabilities", Some("ApplicationName"), "PixWit"))
                .and_then(|_| reg_set_sz("Software\\PixWit\\Capabilities", Some("ApplicationDescription"), "PixWit 超高速图片/视频查看器与截图工具"))
                .and_then(|_| reg_set_sz("Software\\RegisteredApplications", Some("PixWit"), "Software\\PixWit\\Capabilities"))
                .err();
            if reg_error.is_none() {
                for app_name in &app_names {
                    if let Err(e) = register_application_entry(app_name, "PixWit", &default_icon, &open_cmd) {
                        reg_error = Some(e);
                        break;
                    }
                }
            }
            if let Some(e) = reg_error {
                return FileAssocStatus {
                    ok: false,
                    exe_path,
                    entries: get_file_associations().entries,
                    message: e,
                };
            }
        }

        for &ext in SUPPORTED_MEDIA_EXTS {
            let is_selected = selected.iter().any(|s| s == ext);
            let ext_key = format!("Software\\Classes\\{ext}");
            let owp_key = format!("Software\\Classes\\{ext}\\OpenWithProgids");

            if is_selected {
                let _ = reg_set_sz("Software\\PixWit\\Capabilities\\FileAssociations", Some(ext), PROG_ID);
                let _ = reg_set_sz(&owp_key, Some(PROG_ID), "");
                for app_name in &app_names {
                    let _ = reg_set_sz(
                        &format!("Software\\Classes\\Applications\\{app_name}\\SupportedTypes"),
                        Some(ext),
                        "",
                    );
                }
                let _ = reg_set_sz(&ext_key, None, PROG_ID);
            } else {
                reg_delete_value("Software\\PixWit\\Capabilities\\FileAssociations", Some(ext));
                reg_delete_value(&owp_key, Some(PROG_ID));
                for app_name in &app_names {
                    reg_delete_value(
                        &format!("Software\\Classes\\Applications\\{app_name}\\SupportedTypes"),
                        Some(ext),
                    );
                }
                if reg_get_sz(&ext_key, None).as_deref() == Some(PROG_ID) {
                    reg_delete_value(&ext_key, None);
                }
            }
        }

        unsafe {
            SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, null(), null());
        }

        let mut updated = get_file_associations();
        let locked: Vec<String> = updated
            .entries
            .iter()
            .filter(|e| e.registered && !e.is_system_default)
            .map(|e| e.ext.clone())
            .collect();
        updated.message = if selected.is_empty() {
            "已取消 PixWit 的图片/视频后缀关联".to_owned()
        } else if locked.is_empty() {
            format!("已应用 {} 项图片/视频格式关联并生效", selected.len())
        } else {
            format!(
                "已注册 {} 项「打开方式」；{} 项尚未设为系统默认（Windows UserChoice 锁定），请在系统默认应用中确认",
                selected.len(),
                locked.join("/")
            )
        };
        updated
    }

    pub fn open_default_apps_settings() -> bool {
        let mut cmd = Command::new("cmd");
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.args(["/C", "start", "", "ms-settings:defaultapps"])
            .spawn()
            .is_ok()
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenMutexW(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            lp_name: *const u16,
        ) -> *mut std::ffi::c_void;
        fn CloseHandle(h_object: *mut std::ffi::c_void) -> i32;
    }

    pub fn is_primary_instance_running() -> bool {
        let name = to_wide("Local\\nsh-app-io.github.raing5days.pixwit");
        unsafe {
            let h = OpenMutexW(0x0010_0000, 0, name.as_ptr());
            if h.is_null() {
                false
            } else {
                CloseHandle(h);
                true
            }
        }
    }

    pub fn update_default_icon_if_registered(ico_path: &std::path::Path) {
        let prog_key = format!("Software\\Classes\\{PROG_ID}");
        if reg_get_sz(&prog_key, None).is_none() {
            return;
        }
        let icon_val = format!("\"{}\",0", ico_path.to_string_lossy());
        if reg_set_sz(&format!("{prog_key}\\DefaultIcon"), None, &icon_val).is_ok() {
            unsafe {
                SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, null(), null());
            }
        }
    }
}

#[cfg(not(windows))]
mod win_reg {
    use super::{ExtAssocEntry, FileAssocStatus, SUPPORTED_MEDIA_EXTS};

    pub fn get_file_associations() -> FileAssocStatus {
        FileAssocStatus {
            ok: false,
            exe_path: String::new(),
            entries: SUPPORTED_MEDIA_EXTS
                .iter()
                .map(|&ext| ExtAssocEntry {
                    ext: ext.to_owned(),
                    registered: false,
                    active_prog_id: String::new(),
                    is_system_default: false,
                    points_to_other_pixwit: false,
                })
                .collect(),
            message: "Windows file associations are only supported on Windows".to_owned(),
        }
    }

    pub fn set_file_associations(_selected: &[String]) -> FileAssocStatus {
        get_file_associations()
    }

    pub fn open_default_apps_settings() -> bool {
        false
    }

    pub fn is_primary_instance_running() -> bool {
        false
    }

    pub fn update_default_icon_if_registered(_ico_path: &std::path::Path) {}
}

pub fn extract_image_arg_from_list(args: &[String], cwd: Option<&Path>) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let candidate = args[i].trim().trim_matches(|c| c == '"' || c == '\'');
        i += 1;
        if candidate.is_empty() {
            continue;
        }
        if candidate.starts_with('-') {
            let lower_flag = candidate.to_ascii_lowercase();
            if matches!(
                lower_flag.as_str(),
                "--icon" | "--dev-server" | "--app-id" | "--name" | "-i"
            ) {
                i += 1;
            }
            continue;
        }
        if !crate::media_kinds::is_supported_media_name(candidate) {
            continue;
        }
        let p = Path::new(candidate);
        if p.is_absolute() {
            return Some(candidate.to_owned());
        }
        if let Some(base) = cwd {
            return Some(base.join(p).to_string_lossy().into_owned());
        }
        return Some(candidate.to_owned());
    }
    None
}

pub fn pending_open_queue_dir() -> PathBuf {
    crate::gallery::app_data_dir().join("open_queue")
}

pub fn forward_launch_arg_if_running() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        return;
    }
    let cwd = std::env::current_dir().ok();
    let Some(img_path) = extract_image_arg_from_list(&args, cwd.as_deref()) else {
        return;
    };
    if !win_reg::is_primary_instance_running() {
        return;
    }
    let dir = pending_open_queue_dir();
    let _ = fs::create_dir_all(&dir);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let pid = std::process::id();
    let file = dir.join(format!("{stamp}_{pid}.txt"));
    let _ = fs::write(&file, format!("{img_path}\n"));
}

pub fn take_pending_open_file() -> String {
    let dir = pending_open_queue_dir();
    let Ok(entries) = fs::read_dir(&dir) else {
        return String::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("txt"))
        .collect();
    if files.is_empty() {
        return String::new();
    }
    files.sort();
    let now = std::time::SystemTime::now();
    for path in files {
        let is_stale = fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|mt| now.duration_since(mt).ok())
            .map(|age| age.as_secs() > 15)
            .unwrap_or(false);
        let content = fs::read(&path)
            .ok()
            .map(|bytes| decode_pending_open_text(&bytes));
        let _ = fs::remove_file(&path);
        if is_stale {
            continue;
        }
        if let Some(raw) = content
            && let Some(line) = raw.lines().map(str::trim).find(|l| !l.is_empty())
        {
            return line.to_owned();
        }
    }
    String::new()
}

pub fn get_file_associations() -> FileAssocStatus {
    win_reg::get_file_associations()
}

pub fn set_file_associations(exts: &[String]) -> FileAssocStatus {
    let normalized = normalize_extensions(exts);
    win_reg::set_file_associations(&normalized)
}

pub fn open_default_apps_settings() -> bool {
    win_reg::open_default_apps_settings()
}

pub fn update_default_icon_if_registered(ico_path: &Path) {
    win_reg::update_default_icon_if_registered(ico_path);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_extensions_filters_and_dedups() {
        let input = vec![
            "PNG".to_owned(),
            ".png".to_owned(),
            "  jpg ".to_owned(),
            ".WebP".to_owned(),
            "ico".to_owned(),
            "MP4".to_owned(),
            ".mkv".to_owned(),
            "  .WebM ".to_owned(),
            ".mov".to_owned(),
            ".exe".to_owned(),
            "".to_owned(),
        ];
        assert_eq!(
            normalize_extensions(&input),
            vec![".png", ".jpg", ".webp", ".ico", ".mp4", ".mkv", ".webm", ".mov"]
        );
    }

    #[test]
    fn test_get_file_associations_lists_images_and_videos() {
        let status = get_file_associations();
        let exts: Vec<&str> = status.entries.iter().map(|e| e.ext.as_str()).collect();
        for expected in [".png", ".jpg", ".webp", ".ico", ".mp4", ".mkv", ".mov", ".avi", ".webm"] {
            assert!(exts.contains(&expected), "missing association entry {expected}");
        }
        assert_eq!(exts.len(), crate::media_kinds::MEDIA_EXTENSIONS.len());
    }

    #[test]
    fn test_extract_image_arg_from_list_handles_quotes_cn_and_relative() {
        let cwd = Path::new("C:\\Users\\test\\Desktop");
        assert_eq!(
            extract_image_arg_from_list(&["--flag".to_owned(), "readme.txt".to_owned()], Some(cwd)),
            None
        );
        assert_eq!(
            extract_image_arg_from_list(
                &["\"C:\\Users\\wty80\\Desktop\\images\\记录-cloudmatrix384\\image.png\"".to_owned()],
                Some(cwd)
            ),
            Some("C:\\Users\\wty80\\Desktop\\images\\记录-cloudmatrix384\\image.png".to_owned())
        );
        assert_eq!(
            extract_image_arg_from_list(&["shot.JPG".to_owned()], Some(cwd)),
            Some("C:\\Users\\test\\Desktop\\shot.JPG".to_owned())
        );
        assert_eq!(
            extract_image_arg_from_list(
                &["C:\\Videos\\录制 片段.MP4".to_owned()],
                Some(cwd)
            ),
            Some("C:\\Videos\\录制 片段.MP4".to_owned())
        );
        assert_eq!(
            extract_image_arg_from_list(&["clip.webm".to_owned()], Some(cwd)),
            Some("C:\\Users\\test\\Desktop\\clip.webm".to_owned())
        );
    }

    #[test]
    fn test_command_invokes_dev_bridge_matches_generated_script_only() {
        let script = Path::new("C:\\Users\\wty80\\AppData\\Local\\PixWit\\dev-open-bridge.vbs");
        let cmd = "\"C:\\Windows\\System32\\wscript.exe\" //nologo \"C:\\Users\\wty80\\AppData\\Local\\PixWit\\dev-open-bridge.vbs\" \"%1\"";
        assert!(command_invokes_dev_bridge(cmd, script));
        assert!(!command_invokes_dev_bridge(
            "\"C:\\Windows\\System32\\wscript.exe\" //nologo \"C:\\Other\\dev-open-bridge.vbs\" \"%1\"",
            script
        ));
        assert!(!command_invokes_dev_bridge(
            "\"D:\\PixWit\\PixWit.exe\" \"%1\"",
            script
        ));
    }

    #[test]
    fn test_decode_pending_open_text_supports_utf8_and_utf16le() {
        let path = "C:\\Videos\\演示-测试视频.mp4";
        assert_eq!(decode_pending_open_text(path.as_bytes()), path);
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in path.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(decode_pending_open_text(&utf16), path);
    }

    #[test]
    fn test_command_matches_current_exe_case_insensitive() {
        assert!(command_matches_current_exe(
            "\"D:\\Proj\\PixWit_2开\\app\\.nsh\\out\\PixWit\\PixWit.exe\" \"%1\"",
            "D:\\Proj\\PixWit_2开\\app\\.nsh\\out\\PixWit\\pixwit.exe"
        ));
        assert!(!command_matches_current_exe(
            "\"C:\\Other\\PixWit.exe\" \"%1\"",
            "D:\\Proj\\PixWit_2开\\app\\.nsh\\out\\PixWit\\PixWit.exe"
        ));
    }

    #[cfg(windows)]
    #[test]
    fn test_command_target_is_existing_pixwit() {
        let base = std::env::temp_dir().join("pixwit_assoc_target_test");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let real_pixwit = base.join("PixWit.exe");
        let other_app = base.join("OtherViewer.exe");
        fs::write(&real_pixwit, b"stub").unwrap();
        fs::write(&other_app, b"stub").unwrap();

        assert!(win_reg::command_target_is_existing_pixwit(&format!(
            "\"{}\" \"%1\"",
            real_pixwit.to_string_lossy()
        )));
        assert!(!win_reg::command_target_is_existing_pixwit(&format!(
            "\"{}\" \"%1\"",
            other_app.to_string_lossy()
        )));
        assert!(!win_reg::command_target_is_existing_pixwit(
            "\"C:\\NonExistent\\PixWit.exe\" \"%1\""
        ));

        let _ = fs::remove_dir_all(&base);
    }
}
