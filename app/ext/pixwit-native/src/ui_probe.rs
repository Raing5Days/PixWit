//! UIA / MSAA child-control probing on top of the DWM top-level window snap.
//!
//! The region overlay is topmost while the user hovers, so a desktop
//! `ElementFromPoint` would hit PixWit itself. Instead the probe is scoped to
//! the underlying window handle reported by the freeze snapshot and walks the
//! UIA control view tree (pruning subtrees that do not contain the cursor),
//! falling back to MSAA `accHitTest` and finally the plain window rect.

use serde::Serialize;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiControlInfo {
    pub hwnd: usize,
    pub title: String,
    pub control_type: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub source: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiProbeResult {
    pub ok: bool,
    pub controls: Vec<UiControlInfo>,
    pub source: String,
    pub elapsed_ms: f64,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiProbeRequestToken {
    pub request_id: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncUiProbeResult {
    pub request_id: u64,
    pub in_flight: bool,
    pub result: Option<UiProbeResult>,
}

pub fn uia_control_type_label(raw: i32) -> &'static str {
    match raw {
        50000 => "按钮",
        50001 => "日历",
        50002 => "复选框",
        50003 => "下拉框",
        50004 => "输入框",
        50005 => "超链接",
        50006 => "图片",
        50007 => "列表项",
        50008 => "列表",
        50009 => "菜单",
        50010 => "菜单栏",
        50011 => "菜单项",
        50012 => "进度条",
        50013 => "单选按钮",
        50014 => "滚动条",
        50015 => "滑块",
        50016 => "数值框",
        50017 => "状态栏",
        50018 => "标签页",
        50019 => "标签项",
        50020 => "文本",
        50021 => "工具栏",
        50022 => "提示框",
        50023 => "树",
        50024 => "树项",
        50025 => "自定义控件",
        50026 => "分组",
        50027 => "缩略图",
        50028 => "数据表格",
        50029 => "数据项",
        50030 => "文档",
        50031 => "拆分按钮",
        50032 => "窗口",
        50033 => "面板",
        50034 => "表头",
        50035 => "表头项",
        50036 => "表格",
        50037 => "标题栏",
        50038 => "分隔符",
        50039 => "语义缩放",
        50040 => "应用栏",
        _ => "控件",
    }
}

/// Legacy MSAA role identifiers mapped onto the same friendly labels.
pub fn msaa_role_label(raw: i32) -> &'static str {
    match raw {
        9 => "窗口",
        10 => "客户区",
        12 => "菜单项",
        15 => "文档",
        16 => "面板",
        22 => "工具栏",
        28 => "图片",
        30 => "超链接",
        33 => "列表",
        34 => "列表项",
        37 => "标签项",
        38 => "标签页",
        42 => "文本",
        43 => "按钮",
        44 => "复选框",
        45 => "单选按钮",
        46 => "下拉框",
        47 => "进度条",
        51 => "滑块",
        _ => "控件",
    }
}

pub fn rect_contains_point(rect: (i32, i32, i32, i32), px: i32, py: i32) -> bool {
    let (x, y, w, h) = rect;
    w > 0 && h > 0 && px >= x && px < x + w && py >= y && py < y + h
}

/// Picks the smallest containing rect (used to choose the deepest sibling when
/// sibling control rects overlap, e.g. transparent overlays inside a pane).
pub fn pick_smallest_containing(
    rects: &[(i32, i32, i32, i32)],
    px: i32,
    py: i32,
) -> Option<usize> {
    let mut best: Option<(usize, i64)> = None;
    for (idx, rect) in rects.iter().enumerate() {
        if !rect_contains_point(*rect, px, py) {
            continue;
        }
        let area = (rect.2 as i64) * (rect.3 as i64);
        if best.map(|(_, best_area)| area < best_area).unwrap_or(true) {
            best = Some((idx, area));
        }
    }
    best.map(|(idx, _)| idx)
}

pub fn dedupe_controls(controls: Vec<UiControlInfo>) -> Vec<UiControlInfo> {
    let mut out: Vec<UiControlInfo> = Vec::new();
    for item in controls {
        if item.width <= 0 || item.height <= 0 {
            continue;
        }
        let duplicate = out.iter().any(|prev| {
            prev.x == item.x
                && prev.y == item.y
                && prev.width == item.width
                && prev.height == item.height
        });
        if !duplicate {
            out.push(item);
        }
    }
    out
}

/// Thread-local UI Automation cache. Creating `IUIAutomation` and balancing
/// `CoInitializeEx`/`CoUninitialize` on every mouse-move probe was a major
/// latency source; the walker is thread-affine so one cached pair per thread
/// matches COM's apartment rules.
#[cfg(windows)]
mod win_cache {
    use std::cell::RefCell;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationCondition,
        UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_IsOffscreenPropertyId,
        UIA_NamePropertyId, UIA_NativeWindowHandlePropertyId,
    };

    struct Cache {
        com_ready: bool,
        owns_com: bool,
        uia: Option<IUIAutomation>,
        rect_req: Option<IUIAutomationCacheRequest>,
        meta_req: Option<IUIAutomationCacheRequest>,
        true_cond: Option<IUIAutomationCondition>,
    }

    thread_local! {
        static CACHE: RefCell<Cache> = const {
            RefCell::new(Cache {
                com_ready: false,
                owns_com: false,
                uia: None,
                rect_req: None,
                meta_req: None,
                true_cond: None,
            })
        };
    }

    pub fn clear_if_idle() {
        CACHE.with(|cell| {
            let mut cache = cell.borrow_mut();
            cache.true_cond = None;
            cache.meta_req = None;
            cache.rect_req = None;
            cache.uia = None;
            if cache.owns_com {
                unsafe { windows::Win32::System::Com::CoUninitialize() };
                cache.owns_com = false;
            }
            cache.com_ready = false;
        });
    }

    pub fn with_uia<R>(
        f: impl FnOnce(
            &IUIAutomation,
            &IUIAutomationCacheRequest,
            &IUIAutomationCacheRequest,
            &IUIAutomationCondition,
        ) -> R,
    ) -> Option<R> {
        CACHE.with(|cell| {
            let mut cache = cell.borrow_mut();
            if !cache.com_ready {
                // A successful call, including S_FALSE, adds one matching
                // uninitialize obligation to this worker thread. A failed call
                // leaves the cache unavailable for this probe.
                let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                if hr.is_ok() {
                    cache.owns_com = true;
                    cache.com_ready = true;
                } else {
                    return None;
                }
            }
            if cache.uia.is_none() {
                let uia: IUIAutomation =
                    unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
                // Traversal only needs bounding rects for all sibling candidates;
                // metadata (Name/NativeWindowHandle/...) is fetched later only
                // for the small chain of nodes under the cursor. Caching every
                // sibling's metadata makes FindAllBuildCache ~4x slower because
                // providers compute Name/HWND for the whole child list.
                let rect_req = unsafe { uia.CreateCacheRequest() }.ok()?;
                unsafe { rect_req.AddProperty(UIA_BoundingRectanglePropertyId) }.ok()?;
                let meta_req = unsafe { uia.CreateCacheRequest() }.ok()?;
                for prop in [
                    UIA_ControlTypePropertyId,
                    UIA_NamePropertyId,
                    UIA_IsOffscreenPropertyId,
                    UIA_NativeWindowHandlePropertyId,
                ] {
                    unsafe { meta_req.AddProperty(prop) }.ok()?;
                }
                let cond = unsafe { uia.CreateTrueCondition() }.ok()?;
                cache.uia = Some(uia);
                cache.rect_req = Some(rect_req);
                cache.meta_req = Some(meta_req);
                cache.true_cond = Some(cond);
            }
            let uia = cache.uia.as_ref()?;
            let rect_req = cache.rect_req.as_ref()?;
            let meta_req = cache.meta_req.as_ref()?;
            let cond = cache.true_cond.as_ref()?;
            Some(f(uia, rect_req, meta_req, cond))
        })
    }
}

/// Thread-local lazy control-tree cache for the UIA probe worker.
///
/// Walking to the cursor needs direct children of each level, and each
/// `FindAllBuildCache` provider call costs ~0.5–1ms per child in Chromium /
/// Electron / Explorer. Moving the pointer inside the same top-level window
/// only changes which branch is chosen; caching rects and discovered child
/// lists per window (short TTL) makes subsequent probes resolve locally and
/// only fetch newly visited branches. Metadata (Name/type/HWND/offscreen) is
/// loaded on demand for the small cursor chain and cached on the node.
#[cfg(windows)]
mod tree_cache {
    use std::cell::RefCell;
    use std::time::{Duration, Instant};
    use windows::core::{BSTR, Interface};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Accessibility::{
        IUIAutomation, IUIAutomationCacheRequest, IUIAutomationCondition, IUIAutomationElement,
        TreeScope_Children,
    };

    use super::{rect_contains_point, uia_control_type_label, UiControlInfo};

    const CACHE_TTL: Duration = Duration::from_millis(600);
    const CACHE_MAX_AGE: Duration = Duration::from_millis(1800);
    const MAX_WINDOWS: usize = 4;
    const MAX_CHILDREN: i32 = 180;

    struct NodeMeta {
        control_type: &'static str,
        name: String,
        hwnd: usize,
        offscreen: bool,
    }

    struct CachedNode {
        rect: (i32, i32, i32, i32),
        element: IUIAutomationElement,
        meta: Option<NodeMeta>,
        children: Option<Vec<CachedNode>>,
    }

    fn is_cache_fresh(now: Instant, created_at: Instant, last_used: Instant) -> bool {
        now.duration_since(last_used) < CACHE_TTL
            && now.duration_since(created_at) < CACHE_MAX_AGE
    }

    struct WindowCache {
        hwnd: usize,
        created_at: Instant,
        last_used: Instant,
        root: CachedNode,
    }

    thread_local! {
        static CACHES: RefCell<Vec<WindowCache>> = const { RefCell::new(Vec::new()) };
    }

    unsafe fn element_rect(elem: &IUIAutomationElement) -> Option<(i32, i32, i32, i32)> {
        let rect = unsafe { elem.CachedBoundingRectangle() }.ok()?;
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w > 0 && h > 0 {
            Some((rect.left, rect.top, w, h))
        } else {
            None
        }
    }

    fn ensure_meta<'a>(
        node: &'a mut CachedNode,
        meta_req: &IUIAutomationCacheRequest,
    ) -> Option<&'a NodeMeta> {
        if node.meta.is_none() {
            let cached = unsafe { node.element.BuildUpdatedCache(meta_req) }.ok()?;
            let offscreen = unsafe { cached.CachedIsOffscreen() }
                .map(|b| b.as_bool())
                .unwrap_or(false);
            let control_type = unsafe { cached.CachedControlType() }
                .map(|id| uia_control_type_label(id.0))
                .unwrap_or("控件");
            let name = unsafe { cached.CachedName() }
                .map(|b: BSTR| b.to_string())
                .unwrap_or_default();
            let hwnd = unsafe { cached.CachedNativeWindowHandle() }
                .ok()
                .map(|h| h.0 as usize)
                .unwrap_or(0);
            node.meta = Some(NodeMeta {
                control_type,
                name: name.trim().to_owned(),
                hwnd,
                offscreen,
            });
        }
        node.meta.as_ref()
    }

    fn load_children(
        node: &mut CachedNode,
        cond: &IUIAutomationCondition,
        rect_req: &IUIAutomationCacheRequest,
    ) {
        if node.children.is_some() {
            return;
        }
        let mut list = Vec::new();
        if let Ok(array) = unsafe {
            node.element
                .FindAllBuildCache(TreeScope_Children, cond, rect_req)
        } {
            let count = unsafe { array.Length() }.unwrap_or(0).clamp(0, MAX_CHILDREN);
            list.reserve(count as usize);
            for idx in 0..count {
                let Ok(child) = (unsafe { array.GetElement(idx) }) else {
                    continue;
                };
                if child.as_raw().is_null() {
                    continue;
                }
                let Some(child_rect) = (unsafe { element_rect(&child) }) else {
                    continue;
                };
                list.push(CachedNode {
                    rect: child_rect,
                    element: child,
                    meta: None,
                    children: None,
                });
            }
        }
        node.children = Some(list);
    }

    fn push_chain(
        node: &mut CachedNode,
        path: &[usize],
        meta_req: &IUIAutomationCacheRequest,
        title: &str,
        fallback_hwnd: usize,
        out: &mut Vec<UiControlInfo>,
    ) {
        if let Some((&idx, rest)) = path.split_first() {
            let Some(children) = node.children.as_mut() else {
                return;
            };
            let Some(child) = children.get_mut(idx) else {
                return;
            };
            push_chain(child, rest, meta_req, title, fallback_hwnd, out);
        }
        let rect = node.rect;
        if rect.2 <= 0 || rect.3 <= 0 {
            return;
        }
        let Some(meta) = ensure_meta(node, meta_req) else {
            return;
        };
        if meta.offscreen {
            return;
        }
        let hwnd = if meta.hwnd != 0 { meta.hwnd } else { fallback_hwnd };
        out.push(UiControlInfo {
            hwnd,
            title: title.to_owned(),
            control_type: meta.control_type.to_owned(),
            name: meta.name.clone(),
            x: rect.0,
            y: rect.1,
            width: rect.2,
            height: rect.3,
            source: "uia".to_owned(),
        });
    }

    pub fn clear_all() {
        CACHES.with(|cell| cell.borrow_mut().clear());
    }

    pub fn probe_window(
        win: HWND,
        hwnd: usize,
        title: &str,
        screen_x: i32,
        screen_y: i32,
        uia: &IUIAutomation,
        rect_req: &IUIAutomationCacheRequest,
        meta_req: &IUIAutomationCacheRequest,
        true_cond: &IUIAutomationCondition,
        out: &mut Vec<UiControlInfo>,
    ) -> bool {
        let now = Instant::now();
        CACHES.with(|cell| {
            let mut caches = cell.borrow_mut();
            caches.retain(|c| is_cache_fresh(now, c.created_at, c.last_used));
            if let Some(pos) = caches.iter().position(|c| c.hwnd == hwnd) {
                // Keep MRU order and extend the idle TTL while the pointer is
                // still moving; the hard max age bounds stale layout exposure.
                let mut entry = caches.remove(pos);
                entry.last_used = now;
                caches.push(entry);
            } else {
                let Ok(root) = (unsafe { uia.ElementFromHandleBuildCache(win, rect_req) }) else {
                    return false;
                };
                if root.as_raw().is_null() {
                    return false;
                }
                let Some(rect) = (unsafe { element_rect(&root) }) else {
                    return false;
                };
                if caches.len() >= MAX_WINDOWS {
                    caches.remove(0);
                }
                caches.push(WindowCache {
                    hwnd,
                    created_at: now,
                    last_used: now,
                    root: CachedNode {
                        rect,
                        element: root,
                        meta: None,
                        children: None,
                    },
                });
            }

            let entry = caches.last_mut().expect("window cache just ensured");
            if !rect_contains_point(entry.root.rect, screen_x, screen_y) {
                return false;
            }

            let mut path: Vec<usize> = Vec::new();
            let mut node = &mut entry.root;
            for _depth in 0..10 {
                load_children(node, true_cond, rect_req);
                let Some(children) = node.children.as_ref() else {
                    break;
                };
                let mut best: Option<(usize, i64)> = None;
                for (idx, child) in children.iter().enumerate() {
                    if !rect_contains_point(child.rect, screen_x, screen_y) {
                        continue;
                    }
                    let area = (child.rect.2 as i64) * (child.rect.3 as i64);
                    if best.map(|(_, best_area)| area < best_area).unwrap_or(true) {
                        best = Some((idx, area));
                    }
                }
                let Some((idx, _)) = best else {
                    break;
                };
                path.push(idx);
                node = match node.children.as_mut().and_then(|c| c.get_mut(idx)) {
                    Some(child) => child,
                    None => break,
                };
            }

            let before = out.len();
            push_chain(&mut entry.root, &path, meta_req, title, hwnd, out);
            out.len() > before
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn test_cache_freshness_slides_idle_ttl_with_hard_age_cap() {
            let created = Instant::now();
            let at = |ms: u64| created + Duration::from_millis(ms);
            // Idle expiry is sliding from the last probe.
            assert!(is_cache_fresh(at(599), created, at(0)));
            assert!(!is_cache_fresh(at(600), created, at(0)));
            assert!(is_cache_fresh(at(1199), created, at(600)));
            // Continuous use still expires at the hard max age.
            assert!(is_cache_fresh(at(1799), created, at(1798)));
            assert!(!is_cache_fresh(at(1800), created, at(1799)));
        }
    }
}

#[cfg(windows)]
pub fn probe_ui_controls(hwnd: usize, screen_x: i32, screen_y: i32) -> UiProbeResult {
    use std::ffi::c_void;
    use std::mem::zeroed;
    use std::ptr::null_mut;
    use std::time::Instant;
    use windows::core::{Interface, BSTR};
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::System::Variant::{VARIANT, VT_DISPATCH, VT_I4};
    use windows::Win32::UI::Accessibility::{AccessibleObjectFromWindow, IAccessible};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, GetWindowTextW};

    let t0 = Instant::now();
    if hwnd == 0 {
        return UiProbeResult {
            ok: false,
            controls: Vec::new(),
            source: String::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            message: "无效窗口句柄".to_owned(),
        };
    }
    let win = HWND(hwnd as *mut c_void);

    unsafe fn window_title(win: HWND) -> String {
        let mut buf = [0u16; 256];
        let len = unsafe { GetWindowTextW(win, &mut buf) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..(len as usize).min(buf.len())])
            .trim()
            .to_owned()
    }

    unsafe fn window_rect(win: HWND) -> Option<(i32, i32, i32, i32)> {
        let mut rect = RECT::default();
        unsafe { GetWindowRect(win, &mut rect) }.ok()?;
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w > 0 && h > 0 {
            Some((rect.left, rect.top, w, h))
        } else {
            None
        }
    }

    let title = unsafe { window_title(win) };

    let mut controls: Vec<UiControlInfo> = Vec::new();
    let mut source = String::new();
    let mut message = String::new();

    // 1) UI Automation control view walk (primary, covers WinUI/UWP/browsers).
    // Uses the thread-local lazy tree cache so repeated probes in the same
    // window only fetch newly visited branches and cursor-chain metadata.
    let found = win_cache::with_uia(|uia, rect_req, meta_req, true_cond| {
        tree_cache::probe_window(
            win,
            hwnd,
            &title,
            screen_x,
            screen_y,
            uia,
            rect_req,
            meta_req,
            true_cond,
            &mut controls,
        )
    });
    if found.unwrap_or(false) {
        source = "uia".to_owned();
    }

    // 2) MSAA accHitTest fallback (classic Win32 / Electron apps).
    if controls.len() <= 1 {
        unsafe {
            let mut raw: *mut c_void = null_mut();
            let ok = AccessibleObjectFromWindow(
                win,
                0xFFFF_FFFC, // OBJID_CLIENT
                &IAccessible::IID,
                &mut raw,
            )
            .is_ok()
                && !raw.is_null();
            if ok {
                let acc = IAccessible::from_raw(raw);
                if let Ok(hit) = acc.accHitTest(screen_x, screen_y) {
                    let vt = hit.Anonymous.Anonymous.vt.0;
                    let mut child_var: Option<VARIANT> = None;
                    let mut child_acc: Option<IAccessible> = None;
                    if vt == VT_I4.0 {
                        let child_id = hit.Anonymous.Anonymous.Anonymous.lVal;
                        if child_id != 0 {
                            let mut var: VARIANT = zeroed();
                            (*var.Anonymous.Anonymous).vt = VT_I4;
                            (*var.Anonymous.Anonymous).Anonymous.lVal = child_id;
                            child_var = Some(var);
                        }
                    } else if vt == VT_DISPATCH.0 {
                        let disp = &hit.Anonymous.Anonymous.Anonymous.pdispVal;
                        if let Some(d) = disp.as_ref().and_then(|d| d.cast::<IAccessible>().ok()) {
                            child_acc = Some(d);
                        }
                    }
                    let mut located: Option<(i32, i32, i32, i32, String)> = None;
                    if let Some(var) = child_var.as_ref() {
                        let (mut l, mut t, mut w, mut h) = (0, 0, 0, 0);
                        if acc
                            .accLocation(&mut l, &mut t, &mut w, &mut h, var)
                            .is_ok()
                            && w > 0
                            && h > 0
                        {
                            let name = acc
                                .get_accName(var)
                                .map(|b: BSTR| b.to_string())
                                .unwrap_or_default();
                            let role = acc
                                .get_accRole(var)
                                .ok()
                                .map(|v| {
                                    if v.Anonymous.Anonymous.vt.0 == VT_I4.0 {
                                        msaa_role_label(v.Anonymous.Anonymous.Anonymous.lVal)
                                    } else {
                                        "控件"
                                    }
                                })
                                .unwrap_or("控件");
                            located = Some((l, t, w, h, format!("{role}|{name}")));
                        }
                    } else if let Some(cacc) = child_acc.as_ref() {
                        let var: VARIANT = zeroed(); // vt == VT_EMPTY acts as CHILDID_SELF
                        let (mut l, mut t, mut w, mut h) = (0, 0, 0, 0);
                        if cacc
                            .accLocation(&mut l, &mut t, &mut w, &mut h, &var)
                            .is_ok()
                            && w > 0
                            && h > 0
                        {
                            let name = cacc
                                .get_accName(&var)
                                .map(|b: BSTR| b.to_string())
                                .unwrap_or_default();
                            let role = cacc
                                .get_accRole(&var)
                                .ok()
                                .map(|v| {
                                    if v.Anonymous.Anonymous.vt.0 == VT_I4.0 {
                                        msaa_role_label(v.Anonymous.Anonymous.Anonymous.lVal)
                                    } else {
                                        "控件"
                                    }
                                })
                                .unwrap_or("控件");
                            located = Some((l, t, w, h, format!("{role}|{name}")));
                        }
                    }
                    if let Some((l, t, w, h, meta)) = located {
                        let (role, name) = meta.split_once('|').unwrap_or(("控件", ""));
                        controls.push(UiControlInfo {
                            hwnd,
                            title: title.clone(),
                            control_type: role.to_owned(),
                            name: name.to_owned(),
                            x: l,
                            y: t,
                            width: w,
                            height: h,
                            source: "msaa".to_owned(),
                        });
                        source = "msaa".to_owned();
                    }
                }
            }
        }
    }

    // 3) Guarantee at least the top-level window rect as a fallback snap.
    if let Some((x, y, w, h)) = unsafe { window_rect(win) } {
        controls.push(UiControlInfo {
            hwnd,
            title: title.clone(),
            control_type: "窗口".to_owned(),
            name: title.clone(),
            x,
            y,
            width: w,
            height: h,
            source: "hwnd".to_owned(),
        });
        if source.is_empty() {
            source = "hwnd".to_owned();
        }
    }

    let controls = dedupe_controls(controls);
    let ok = !controls.is_empty();
    if ok && message.is_empty() {
        let child_count = controls
            .iter()
            .filter(|c| c.source != "hwnd" && c.source != "ui-root")
            .count();
        message = if source == "uia" {
            format!("UIA 探测到 {} 个控件", child_count.max(1))
        } else if source == "msaa" {
            format!("MSAA 探测到 {} 个控件", child_count.max(1))
        } else {
            "仅探测到顶层窗口边界".to_owned()
        };
    }
    if !ok {
        message = "未探测到可见控件".to_owned();
    }

    UiProbeResult {
        ok,
        controls,
        source,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        message,
    }
}

#[cfg(not(windows))]
pub fn probe_ui_controls(_hwnd: usize, _screen_x: i32, _screen_y: i32) -> UiProbeResult {
    UiProbeResult {
        ok: false,
        controls: Vec::new(),
        source: String::new(),
        elapsed_ms: 0.0,
        message: "仅支持 Windows 控件探测".to_owned(),
    }
}

struct ProbeTask {
    request_id: u64,
    hwnd: usize,
    screen_x: i32,
    screen_y: i32,
}

struct ProbeWorkerState {
    latest_seq: u64,
    busy: bool,
    pending: Option<ProbeTask>,
    latest_done: Option<(u64, UiProbeResult)>,
}

struct ProbeWorker {
    pair: Arc<(Mutex<ProbeWorkerState>, Condvar)>,
}

static PROBE_WORKER: OnceLock<ProbeWorker> = OnceLock::new();

/// Single background probe worker. UIA/MSAA calls are cross-process COM calls
/// that can stall for tens or hundreds of milliseconds; keeping them off the
/// UI thread and coalescing to the latest request prevents mouse-move stalls.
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
        thread::Builder::new()
            .name("pixwit-ui-probe".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*worker_pair;
                loop {
                    let task = {
                        let Ok(mut st) = lock.lock() else {
                            return;
                        };
                        if st.pending.is_none() {
                            let (guard, timeout) = match cvar.wait_timeout_while(
                                st, Duration::from_millis(650), |s| s.pending.is_none(),
                            ) {
                                Ok(result) => result,
                                Err(_) => return,
                            };
                            st = guard;
                            if timeout.timed_out() && st.pending.is_none() {
                                drop(st);
                                #[cfg(windows)]
                                {
                                    // Release all tree interfaces before their apartment.
                                    tree_cache::clear_all();
                                    win_cache::clear_if_idle();
                                }
                                // Check for requests that arrived during cleanup before sleeping.
                                let Ok(guard) = lock.lock() else { return; };
                                st = match cvar.wait_while(guard, |s| s.pending.is_none()) {
                                    Ok(guard) => guard,
                                    Err(_) => return,
                                };
                            }
                        }
                        st.busy = true;
                        st.pending.take()
                    };
                    let Some(task) = task else {
                        continue;
                    };
                    let result = probe_ui_controls(task.hwnd, task.screen_x, task.screen_y);
                    if let Ok(mut st) = lock.lock() {
                        st.busy = false;
                        st.latest_done = Some((task.request_id, result));
                    }
                }
            })
            .ok();
        ProbeWorker { pair }
    })
}

/// Queues an async control probe. If a newer request arrives before the old
/// one starts, only the newest request is run (latest-wins).
pub fn request_ui_probe(hwnd: usize, screen_x: i32, screen_y: i32) -> UiProbeRequestToken {
    let worker = probe_worker();
    let (lock, cvar) = &*worker.pair;
    let Ok(mut st) = lock.try_lock() else {
        return UiProbeRequestToken { request_id: 0 };
    };
    st.latest_seq = st.latest_seq.saturating_add(1);
    let seq = st.latest_seq;
    st.pending = Some(ProbeTask {
        request_id: seq,
        hwnd,
        screen_x,
        screen_y,
    });
    cvar.notify_one();
    UiProbeRequestToken { request_id: seq }
}

/// Returns the latest completed async probe without blocking on the worker.
pub fn poll_ui_probe() -> AsyncUiProbeResult {
    let worker = probe_worker();
    let (lock, _) = &*worker.pair;
    let Ok(st) = lock.try_lock() else {
        return AsyncUiProbeResult {
            request_id: 0,
            in_flight: false,
            result: None,
        };
    };
    let in_flight = st.busy || st.pending.is_some();
    let (request_id, result) = match &st.latest_done {
        Some((id, res)) if *id == st.latest_seq => (*id, Some(res.clone())),
        Some((id, _)) => (*id, None),
        None => (0, None),
    };
    AsyncUiProbeResult {
        request_id,
        in_flight,
        result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_control_type_and_role_labels() {
        assert_eq!(uia_control_type_label(50004), "输入框");
        assert_eq!(uia_control_type_label(50000), "按钮");
        assert_eq!(uia_control_type_label(50019), "标签项");
        assert_eq!(uia_control_type_label(50032), "窗口");
        assert_eq!(uia_control_type_label(70000), "控件");
        assert_eq!(msaa_role_label(43), "按钮");
        assert_eq!(msaa_role_label(42), "文本");
    }

    #[test]
    fn test_rect_contains_and_smallest_choice() {
        assert!(rect_contains_point((10, 10, 100, 50), 10, 10));
        assert!(!rect_contains_point((10, 10, 100, 50), 110, 10));
        assert!(!rect_contains_point((10, 10, 0, 50), 12, 12));
        let rects = [(0, 0, 1000, 800), (100, 100, 200, 40), (120, 110, 30, 20)];
        assert_eq!(pick_smallest_containing(&rects, 125, 115), Some(2));
        assert_eq!(pick_smallest_containing(&rects, 50, 50), Some(0));
        assert_eq!(pick_smallest_containing(&rects, -5, 50), None);
    }

    #[test]
    fn test_dedupe_controls_filters_empty_and_duplicates() {
        let mk = |x: i32, y: i32, w: i32, h: i32| UiControlInfo {
            hwnd: 1,
            title: "t".to_owned(),
            control_type: "按钮".to_owned(),
            name: String::new(),
            x,
            y,
            width: w,
            height: h,
            source: "uia".to_owned(),
        };
        let out = dedupe_controls(vec![
            mk(1, 1, 100, 30),
            mk(1, 1, 100, 30),
            mk(5, 5, 0, 10),
            mk(2, 2, 50, 20),
        ]);
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn test_probe_invalid_handle_is_safe() {
        let res = probe_ui_controls(0, 10, 10);
        assert!(!res.ok);
        assert!(res.controls.is_empty());
    }

    #[test]
    fn test_async_probe_worker_completes_latest_request() {
        let token = request_ui_probe(0, 10, 10);
        assert!(token.request_id > 0);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let mut completed = None;
        while std::time::Instant::now() < deadline {
            let polled = poll_ui_probe();
            if polled.request_id == token.request_id {
                completed = polled.result;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let result = completed.expect("async probe should complete");
        assert!(!result.ok);
        assert!(result.controls.is_empty());
    }
}
