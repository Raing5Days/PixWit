# PixWit × NSH (Windows Mixed Mode) 踩坑与实战知识库

> 本文档沉淀项目从 Qt6/C++ 迁移至 `longbridge/nsh`（TSX + Rust `ext/` 混合架构）过程中的真实问题、根因与已验证解法。当前适用版本：应用 `v2.1.9-nsh.4`；NSH 工具链基线 `0.11.0`（CLI `nsh 0.11.0`、`nsh-core 0.11.0`，CI 固定安装 v0.11.0，自 0.10.0 升级，要点见 §9）。
> 通用缺陷模式见 [KNOWLEDGE_BASE.md](KNOWLEDGE_BASE.md)，硬约束与 PR 检查单见 [CONSTRAINTS.md](CONSTRAINTS.md)，待办、后续排期与验收记录统一见 [GitHub Issues](https://github.com/Raing5Days/PixWit/issues)。

---

## 1. NSH `capabilities.windows` 权限与全屏遮罩崩溃

- **现象**：点击「区域截图」触发 `Window.open(RegionSelectorOverlay, { kind: "overlay", level: "screenSaver", ... })` 时抛出未捕获异常，错误会直接渲染进悬浮胶囊窗口内：
  ```text
  Error: Window.open: a window of kind `overlay` is not granted by capabilities.windows (overlays need `overlay: true`)
  ```
- **根因**：
  1. 在 NSH 中，**即使 `nsh.json` 完全不写 `"capabilities"`**，安全引擎也**不会**默认授予 `overlay` 窗口权限与 `"screenSaver"` 层级，必须显式声明。
  2. 一旦在 `nsh.json` 中添加了 `"capabilities"` 字段，应用就会从“全放行”切换为**白名单模式**，未列出的能力（如 `application`、`clipboard`、`picker`、`notifications`）都会被拒绝。
- **解法**：
  1. 在 [app/nsh.json](../app/nsh.json#L7-L18) 中显式声明完整白名单：
     ```json
     "capabilities": {
       "application": true,
       "clipboard": true,
       "picker": true,
       "notifications": true,
       "windows": {
         "kinds": ["normal", "dialog", "panel", "popup", "overlay"],
         "levels": ["normal", "floating", "aboveDock", "desktopIcon", "screenSaver"],
         "overlay": true
       }
     }
     ```
  2. 在 [app/App.tsx](../app/App.tsx#L209-L222) 中用 `openWindowSafely`（`try/catch`）包裹所有 `Window.open(...)` 调用（选区遮罩、就地编辑浮窗、贴图窗），捕获异常时记录错误并调用 `showCapsule()` 恢复主胶囊，避免错误界面把迷你胶囊撑爆。

### 1.2 `kind: "overlay"` 默认点击穿透与不聚焦导致的“整屏卡死”

- **现象**：授予 `overlay` 权限后，点击截图出现全屏冻结画面，但无法拖拽选区、无法点击完成/取消，连按 `ESC` 也没反应——整个屏幕看似“静止卡死”，只能 `Win+D` 切回桌面从托盘退出程序。
- **根因**：NSH 文档定义 `"overlay"` 默认适用于 HUD / 桌面宠物，因此默认开启：
  - `pointerEvents: "none"`（鼠标事件全部穿透到底层桌面窗口，抓手视图根本收不到点击）；
  - `focusable: false`、`activate: false`（窗口不获取键盘焦点，`closeOnEscape: true` 收不到 `ESC`）。
- **解法**：
  1. 在 [app/windowOptions.ts](../app/windowOptions.ts) 中为选区遮罩显式声明：
     `pointerEvents: "auto"`、`focusable: true`、`activate: true`、`closeOnEscape: true`，并在打开后调用 `overlayWin.focus()`，同时监听 `overlayWin.on("close", ...)` 在 `ESC` 退出时恢复胶囊。
  2. 为 `overlayPan` 容器增加 `pointerEvents: "box-only"`，防止子层遮罩/角标/尺寸胶囊拦截或偏移指针事件；编辑窗也显式开启 `focusable: true` 与 `activate: true`。

---

## 2. NSH v0.10 窗口管理与 API 类型差异

- **现象 1**：早期尝试在 `mount()` 中用声明式 `<Window open={overlayOpen()} />` 动态开关副窗，实际运行时副窗无法可靠弹出或销毁。
  - **解法**：改用命令式 API `Window.open(Component, options)` 与 `Window.get(id)?.close()`，由信号和事件驱动多窗口生命周期。
- **现象 2**：NSH v0.10 TypeScript 定义与常见直觉存在差异，编译检查阶段容易报错。
  - **已验证约定**（见 [desktop.d.ts](../app/.nsh/types/nsh/desktop.d.ts)）：
    - 窗口初始尺寸字段为 `defaultSize`（而非 `size`）。
    - 窗口边界回调事件中的尺寸位于 `e.bounds.size.width` / `e.bounds.size.height`。
    - 托盘菜单项点击回调字段为 `onSelect`（而非 `onClick`）。
    - `app.accessibility()` 返回值可空，使用前需判空或可选链保护。
    - 动画/过渡样式对象常量需要加 `as const` 以通过严格联合类型校验。

---

## 3. 工具链版本 (`rustc >= 1.97`) 与编译耗时特征

- **现象**：本机初始 `rustc 1.96.0` 运行 `nsh` 时触发 MSRV 版本报错；且使用 `huacnlee/cargo`（`0.103.0-2`）首次执行 `nsh run` 编译 `nsh-platform-windows` 宿主仍耗时约 410s。
- **解法与结论**：
  1. NSH v0.10.0 要求 `rustc >= 1.97`。已在 [app/rust-toolchain.toml](../app/rust-toolchain.toml) 与 [app/ext/pixwit-native/rust-toolchain.toml](../app/ext/pixwit-native/rust-toolchain.toml) 中锁定 `channel = "1.100.1"`。
  2. `nsh-platform-windows` 仅在首次/底层 Rust 依赖变更时触发全量编译；宿主编好后，日常修改 TSX 后通过 `nsh check` / `nsh test` / `nsh run` 的热构建仅需 **35–70ms**。

---

## 4. Win32 Rust (`windows-sys 0.61+`) 与多屏 / 图像传输陷阱

- **`EnumWindowsProc` 签名变化**：`windows-sys 0.61.2` 不再从 `Foundation` 导出旧用法期望的 `BOOL` 返回类型，`enum_window_proc` 回调必须直接返回 `i32`。
- **多屏虚拟桌面负坐标与选区偏移**：
  - 主屏左侧或上侧存在副屏时，`SM_XVIRTUALSCREEN` / `SM_YVIRTUALSCREEN` 可能为负值。
  - 冻结屏幕（`freeze_screen`）需通过 `GetCursorPos` + `MonitorFromPoint` + `GetMonitorInfoW` 定位光标所在显示器做 1:1 冻结；区域裁剪则必须基于虚拟桌面原点做偏移对齐。
- **窗口探测与剪贴板去重**：
  - 窗口自动探测需通过 `DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)` 获取真实可见边框，避免 Win10/11 阴影外框偏移。
  - 复制菜单响应慢与重复写入问题，在 Rust 侧通过 `CF_DIB` + `GetClipboardSequenceNumber()` 指纹比对直接去重，并用后台 `std::thread` 异步写入 PNG 历史。
- **控件探测（UIA/MSAA）性能**：截图 overlay 的鼠标事件回调严禁同步调用 UIA/MSAA 等跨进程 COM 遍历；统一走 Rust 后台线程 + latest-wins 请求 + 前端轻量轮询（`request_ui_probe` / `poll_ui_probe`）。`PixWitCore::probe_ui_controls` 同步 FFI 导出已移除，防止 UI 线程误用（内部 `ui_probe::probe_ui_controls` 仅供后台工作线程与单测使用）；异步化只解决 UI 线程阻塞，若悬停高亮仍迟滞，属于 UIA 单次探测耗时本身，需单独排查遍历成本、sibling 数量、MSAA 回退与缓存策略。
- **预览图竞态规避**：`<Image>` 预览使用纯 Rust（`flate2` + `crc32fast` + RFC 4648 Base64）在内存中直接生成 `data:image/png;base64,...`，规避临时文件尚未落盘或路径缓存导致的白屏/旧图闪烁。

---

## 5. Windows 11 家庭版与无头测试 / 中文路径守则

- **家庭版不支持“第二桌面”自动化（ParaDesk / RDP Child Sessions）**：本机系统为 Windows 11 Home China（`CoreCountrySpecific`），缺乏 RDP Child Sessions 支持。
  - **规则**：日常自动化验证统一使用无头 `nsh check` + `nsh test` + `cargo test`；仅在需要人工视觉验收时运行 `nsh run`，严禁在无头单测中弹出桌面窗口。
- **无头评测盲区防线（必须补足契约测试）**：`nsh test` 运行在 `isAvailable === false` 的无头沙盒中，既没有真实 Win32 HWND 与输入焦点循环，也不会执行 `Window.open`。仅测主胶囊按钮渲染会漏过 `capabilities` 缺失和 `overlay` 点击穿透问题。
  - **规范**：将窗口配置抽离为纯模块（如 [app/windowOptions.ts](../app/windowOptions.ts)），并在 [app/App.test.tsx](../app/App.test.tsx) 中对 `WindowOptions`（`pointerEvents`、`focusable`、`activate`、`closeOnEscape`）及 [app/nsh.json](../app/nsh.json) 权限清单做强断言。
- **含非 ASCII 字符工作目录 (`PixWit_2开`)**：Windows PowerShell 5.1 默认工作目录可能回退到 `C:\Users\<user>`。执行 `git`、`nsh` 或 `cargo` 命令前，必须显式加上 `Set-Location 'D:\Proj\PixWit_2开\app';`。

---

## 6. 截图工具 UI/UX 避坑（Obsidian Glass 设计原则）

- **形态忌讳**：截图工具不是后台管理面板，不能做成全尺寸白底表单窗口（早期版本视觉反差大、占屏且无工具感）。
- **核心设计约定**（见 [app/App.tsx](../app/App.tsx)）：
  1. **轻量入口**：默认托盘常驻；悬浮胶囊由持久化设置 `showFloatingCapsule` 控制（暗色磨砂胶囊 + 主题色高亮，可在偏好设置关闭并通过托盘菜单重新显示），通过 `desktop` 的 `windowDrag: true` 配置拖动，常规通过唯一全局捕获快捷键（默认 `Alt+W`，可在偏好设置录制替换并持久化到 `captureShortcut`）或托盘菜单唤醒。
  2. **图标规范**：从旧工程迁出的 SVG 必须将非 `none` 的描边/填充归一化为 `#FFFFFF`，交由 NSH `tintColor` 动态染色，否则图标会保持黑色在暗底隐身。
  3. **手势不互咬**：全屏选区遮罩的确认/取消浮条必须与 `PanResponder` 抓手**分离为兄弟节点**，防止点击按钮被拖拽手势拦截。
  4. **就地浮窗与贴图克制**：编辑窗宽度锁定 `minWidth >= 440px`，采用单行 SVG 工具栏 + 渐进式展开二级样式条（粗细/颜色/文字输入框）；贴图窗默认零边框，仅鼠标悬停时显示顶部缩放/透明度/复制/保存/关闭控制条。

---

## 7. NSH Windows 原生 `<Video>` 避坑

- **现象**：视频查看器一直停在「正在加载视频...」，但 `onLoad` 实际已成功带回 duration/size。根因是 `<Video>` 的 `src` 与渲染分支依赖了频繁变化的画廊信号（`galleryItems()` / `selectedIndex()` / `currentIsVideo()`）：加载成功回调里回写画廊元数据会重新求值 `src`/分支，触发 Windows Media Foundation 重新打开媒体，紧接着 `onLoadStart` 把 `viewerVideoLoaded` 置回 `false`，形成约 150ms 一次的重载死循环。
- **解法**：
  1. 用独立稳定信号（`viewerVideoSrc` / `viewerShowsVideo`）驱动 `<Video src>` 与视频/图片分支，不依赖画廊数组或选中索引；仅在切换媒体时显式更新，画廊元数据更新不再触碰视频源。
  2. `onLoad` 回调保持幂等：宽高/时长确有变化才回写 `galleryItems`，且仅当恢复位置 > 0 时才 `seek`，避免 `seek(0)` 触发额外加载。
  3. `onLoadStart` 仍重置 `viewerVideoLoaded(false)` 以支持重试/切项，但前提是源与分支稳定；本地绝对路径（含中文/空格）配合 `fs.read: ["/"]` 可直接播放，无需手动转 `file://`。

### 7.2 Windows `<Video>` 首开/切源延迟下限（上游 `IMFMediaEngine` 重建）

- **现象**：排除重载死循环与前端画廊同步阻塞后，本地 SSD 上的小体积 H.264 MP4 在 Windows 11 上仍存在明显起播延迟：首次冷开约 `444 ms`，同进程再次直开约 `193–196 ms`，同 `<Video>` 节点切换 `src` 仍有约 `151–178 ms`（8 次均值 `164.8 ms`）下限，其中 `onLoadStart → onLoad` 占 `143–171 ms`（均值 `156.4 ms`）。
- **根因**：检查 `longbridge/nsh` `crates/nsh-platform-windows/src/native/video.rs`（`0.10.0` 及 `main` `389e781`），`VideoItem::open()` 每次切换或打开源都会调用 `self.close()`（`Pause()` + `Shutdown()`）并在 UI 线程同步重建 `IMFMediaEngine`（`make_engine()`：`MFStartup` + `IMFDXGIDeviceManager` + `CLSID_MFMediaEngineClassFactory` + `CreateInstance`），因回调对象 `Notify` 在创建时按值捕获了 `serial: u64`。
- **本地缓解与上游跟踪**：
  1. PixWit 侧已落地后台异步预热 `MFStartup` + `CLSID_MFMediaEngineClassFactory`（`PixWitCore::prewarm_media_foundation`，幂等不阻塞 UI）与录制/导出 MP4 统一启用 `-movflags +faststart`（`moov` 前置），将首开 `to_loaded` 从 `444 ms` 降至 `369 ms`（`to_load_start` 从 `38 ms` 降至 `23 ms`），`viewer_launch.log` 记录 `video_open` 分段耗时。
  2. 剩余约 `156 ms` 引擎重建与首次 DXGI/MFT 初始化开销属于 NSH 宿主层限制，已提交上游 Issue [longbridge/nsh#7489](https://github.com/longbridge/nsh/issues/7489) 建议通过共享原子 `serial` 复用 `IMFMediaEngine`。

---

## 8. 开发宿主与正式运行时的文件关联差异（Windows）

- **现象**：在 `nsh run` 开发实例中把图片/视频后缀关联到当前程序后，从资源管理器「打开方式 → PixWit」实际打开文件，会弹出 Windows Terminal/控制台窗口并打印 `WARN nsh_windows_host unknown argument <path>`，同时还额外启动一个独立开发宿主窗口。
- **根因**：
  1. `nsh-windows-host` 开发宿主是控制台子系统（没有 `#![windows_subsystem = "windows"]`），所以 Explorer/第三方文件管理器直接拉起它必然创建控制台。
  2. 开发宿主的 `main()` 只解析 `--dev-server`/`--bundle` 等宿主参数，不读取打包 `nsh/app.json` 里的 `singleInstance` 与 `fileTypes`，会把 `%1` 文件路径当作未知参数忽略，然后连接到默认 dev server 再启动一个实例。
  3. 正式包 `PixWit.exe`（`nsh-windows-app`，`windows_subsystem = "windows"`）才会读取 `singleInstance`，通过 `Local\nsh-app-<id>` 互斥量与 `WM_COPYDATA` 将第二次启动参数转给首个实例；无控制台窗口。
- **解法（当前实现）**：
  1. `assoc.rs` 在 `is_dev_host_exe(exe_path)` 时不再把调试宿主路径写入关联命令；改为生成 `%LOCALAPPDATA%\PixWit\dev-open-bridge.vbs`，注册 `"<SystemRoot>\System32\wscript.exe" //nologo "<script>" "%1"`。
  2. VBS 先通过 WMI 检查当前开发宿主进程是否在跑；不在则提示先执行 `nsh run`，否则原子写入 `%LOCALAPPDATA%\PixWit\open_queue\<stamp>_<rand>.txt`（UTF-16LE），由运行中实例的 180ms `takePendingOpenFile()` 轮询消费并调用 `openImageFileInViewer`。
  3. `take_pending_open_file` 兼容 UTF-8 与带 BOM 的 UTF-16LE/BE，桥接脚本无需引入额外依赖；正式包模式仍注册 `"<PixWit.exe>" "%1"` 并保持单实例转发。
- **实测**：开发模式用 `wscript` 命令打开测试 MP4，无新宿主进程、无控制台窗口/警告，现有实例日志出现 `ipcPendingOpen`/`openImageFileInViewer` 且视频查看器正常显示；`nsh check` 与 `nsh test`（含新增桥接命令/UTF-16 解码单测）通过。
- **本机正式版切换（2026-12-19）**：正式版安装到 `C:\Users\wty80\AppData\Local\Programs\PixWit\PixWit.exe` 后，HKCU 13 项图片/视频关联命令均已切换至正式版 exe，并清理了 `dev-open-bridge.vbs`、`open_queue` 与 `Applications\nsh-app-pixwit-native-windows-host.exe` 旧注册；上述开发桥接逻辑仅用于 `nsh run` 开发调试。

---

## 9. NSH 0.11.0 升级要点

- **基线变化**（详见 [app/ext/pixwit-native/Cargo.toml](../app/ext/pixwit-native/Cargo.toml)、[.github/workflows/ci.yml](../.github/workflows/ci.yml)）：
  - 原生 crate `nsh-core` `0.10.0 → 0.11.0`；用锁定工具链（`rust-toolchain.toml` 的 `1.100.1`）刷新 `Cargo.lock`：`nsh-core` / `nsh-macros` 到 `0.11.0`，`taffy` `0.16.1 → 0.17.0`（0.11 的传递依赖）。
  - CI 固定安装 NSH v0.11.0：下载 `https://github.com/longbridge/nsh/releases/download/v0.11.0/nsh-windows-x86_64.zip` 并校验 SHA-256 `3872f4cb9644823488c3324f5f98fb683cda577813d0f3163d3d110a228822f6`；`rust-cache` 的 `prefix-key` 更新为 `v1-rust-nsh-0.11.0`（缓存键必须随 NSH 版本变化）。
- **类型与测试面无破坏**：升级后 `nsh check` 通过（TS 侧 0 type errors；`pixwit-native` 仍打印既有 Rust 警告，`Checked` 17 条 / `Built` 12 条，均为 `dead_code` / `unused_unsafe` 等既有项，未由本次改动新增），`nsh test` 172/172，`cargo +1.100.1 test --locked --manifest-path app/ext/pixwit-native/Cargo.toml` 122/122；`nsh check` 在 0.11 下没有报出任何 TSX/TS 类型错误。本次需处理的行为差异是下方 9.1 的 `autoCorrect`（已在升级中修掉）与 9.2 的 `tooltip` 告警（未修，另行跟踪）；9.3 的 WIC EXIF 方向为待实机抽查项，升级排查未发现受影响入口。

### 9.1 Windows `Input` 默认开启即时拼写纠正（[longbridge/nsh #7387](https://github.com/longbridge/nsh/issues/7387)）

- **现象/根因**：0.11 在 Windows 上 `Input` 的 `autoCorrect` 默认开启，输入过程会做即时拼写纠正（0.10 无此行为），会篡改文件名、路径、数字与标注文字。
- **解法**：12 处 `Input` 全部显式 `autoCorrect={false}`，与 0.10 行为等价：
  - [app/App.tsx](../app/App.tsx) `:3426`（水印文字）、`:3464`（标注文字）
  - [app/FolderPickerWindow.tsx](../app/FolderPickerWindow.tsx) `:425`（新建文件夹名）
  - [app/GifFrameEditor.tsx](../app/GifFrameEditor.tsx) `:378`（GIF 输出文件名）、`:501`（帧延时 ms）
  - [app/MediaEditor.tsx](../app/MediaEditor.tsx) `:1754`（倍速）、`:2109` / `:2127`（裁剪起止秒）、`:2183` / `:2216`（保留/删除区间起止秒）、`:2445`（输出文件名）
  - [app/ViewerWindow.tsx](../app/ViewerWindow.tsx) `:2432`（搜索框）
- **约定**：新增 `Input` 只要承载文件名、路径、数字、标注文本或搜索词，一律显式 `autoCorrect={false}`；只有面向自然语言长文本输入才考虑开启。见 C-26。

### 9.2 `tooltip` 只接受元素：字符串静默失效且打 warn（44 处，Issue #48）

- **现象**：0.11 下每次挂载带字符串 `tooltip=` 的组件都会打印
  `warn 'tooltip' takes an element: text goes in a 'Tooltip' of 'nsh/base'`，且鼠标悬停无提示气泡。
- **根因**：0.11 类型为 `tooltip?: JSX.Element`（`app/.nsh/types/nsh/types.d.ts:1043-1044`；正确用法见 `base.d.ts:6044-6054` 的 `<Tooltip>`），运行时把纯文本当作"没有元素"，只忽略并打 warn；同时 0.11 的 `JSX.Element` 联合类型包含 `string | number | boolean | null | undefined`（`types.d.ts:195`），**字符串在类型上合法，`nsh check` 拦不住**，只能靠人工或源码级检查。
- **影响面**：全应用 44 处字符串 `tooltip=`：`App.tsx` 21 处（胶囊、选区/标注工具条、贴图与缩放条、录制实时标注条）、`ViewerWindow.tsx` 21 处、`FolderPickerWindow.tsx:320`、`SelectionTranslateButton.tsx:19`；11 个窗口/浮层的图标按钮快捷键提示全部不显示。
- **本次处置**：该用法自 0.10 起即被静默忽略，升级不改变行为；补齐 `<Tooltip>` 需要统一主题气泡样式与实机验收，属独立视觉/交互改造，本次未纳入，已建 [Issue #48](https://github.com/Raing5Days/PixWit/issues/48) 跟踪。新代码禁止再传字符串（见 C-26）。

### 9.3 Windows WIC 图片解码应用 EXIF 方向（[longbridge/nsh #7056](https://github.com/longbridge/nsh/issues/7056)）

- 0.11 起 Windows WIC 解码会按 EXIF Orientation 应用旋转。PixWit 的图片显示/预览/复制导出走 Rust 解码 + data URL 路径，升级排查未发现受影响入口。
- **验收项**：带 EXIF 旋转标记的 JPEG 在查看器显示、画廊缩略图、贴图、旋转后复制与 OCR 预处理上仍需实机抽查；该路径无法被无头测试覆盖，升级说明中已注明未在无头中验证。

### 9.4 Windows 打包运行时不再依赖 `dxcompiler.dll`（27 文件布局）

- 0.11.0 的 Windows release runner 已移除 `wgpu`/DX12 后端，导入表仅保留 Skia/D2D1 后端（`d2d1`/`d3d11`/`dcomp`/`dxgi` 等），不再引用 `dxcompiler`。
- 因此 `nsh package --target windows` 产出 **27 个文件**，不再附带 `dxcompiler.dll` 及 `dxcompiler.LICENSE-LLVM/MIT/MS.txt` 三个许可证（旧 0.10 时代为 31 个文件）。`~/.nsh/runtime/windows/` 下残留的 `dxcompiler.dll` 为旧版遗留，打包不再拷贝。
- 该变化属 NSH 0.11 运行时正常行为，非打包失败；发布校验和/文件集合按 27 文件核对。
