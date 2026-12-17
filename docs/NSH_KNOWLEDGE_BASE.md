# PixWit × NSH (Windows Mixed Mode) 踩坑与实战知识库

> 本文档沉淀项目从 Qt6/C++ 迁移至 `longbridge/nsh`（TSX + Rust `ext/` 混合架构）过程中的真实问题、根因与已验证解法。
> 待办与后续排期请见 [KANBAN.md](file:///D:/Proj/PixWit_2开/KANBAN.md)。

---

## 1. NSH `capabilities.windows` 权限与全屏遮罩崩溃

- **现象**：点击「区域截图」触发 `Window.open(RegionSelectorOverlay, { kind: "overlay", level: "screenSaver", ... })` 时抛出未捕获异常，错误直接渲染进 `56×104` 的悬浮胶囊内：
  ```text
  Error: Window.open: a window of kind `overlay` is not granted by capabilities.windows (overlays need `overlay: true`)
  ```
- **根因**：
  1. 在 NSH 中，**即使 `nsh.json` 完全不写 `"capabilities"`**，安全引擎也**不会**默认授予 `overlay` 窗口权限与 `"screenSaver"` 层级，必须显式声明。
  2. 一旦在 `nsh.json` 中添加了 `"capabilities"` 字段，应用就会从“全放行”切换为**白名单模式**，未列出的能力（如 `application`、`clipboard`、`picker`、`notifications`）都会被拒绝。
- **解法**：
  1. 在 [app/nsh.json](file:///D:/Proj/PixWit_2开/app/nsh.json#L7-L18) 中显式声明完整白名单：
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
  2. 在 [app/App.tsx](file:///D:/Proj/PixWit_2开/app/App.tsx#L209-L222) 中用 `openWindowSafely`（`try/catch`）包裹所有 `Window.open(...)` 调用（选区遮罩、就地编辑浮窗、贴图窗），捕获异常时记录错误并调用 `showCapsule()` 恢复主胶囊，避免错误界面把迷你胶囊撑爆。

### 1.2 `kind: "overlay"` 默认点击穿透与不聚焦导致的“整屏卡死”

- **现象**：授予 `overlay` 权限后，点击截图出现全屏冻结画面，但无法拖拽选区、无法点击完成/取消，连按 `ESC` 也没反应——整个屏幕看似“静止卡死”，只能 `Win+D` 切回桌面从托盘退出程序。
- **根因**：NSH 文档定义 `"overlay"` 默认适用于 HUD / 桌面宠物，因此默认开启：
  - `pointerEvents: "none"`（鼠标事件全部穿透到底层桌面窗口，抓手视图根本收不到点击）；
  - `focusable: false`、`activate: false`（窗口不获取键盘焦点，`closeOnEscape: true` 收不到 `ESC`）。
- **解法**：
  1. 在 [app/windowOptions.ts](file:///D:/Proj/PixWit_2开/app/windowOptions.ts) 中为选区遮罩显式声明：
     `pointerEvents: "auto"`、`focusable: true`、`activate: true`、`closeOnEscape: true`，并在打开后调用 `overlayWin.focus()`，同时监听 `overlayWin.on("close", ...)` 在 `ESC` 退出时恢复胶囊。
  2. 为 `overlayPan` 容器增加 `pointerEvents: "box-only"`，防止子层遮罩/角标/尺寸胶囊拦截或偏移指针事件；编辑窗也显式开启 `focusable: true` 与 `activate: true`。

---

## 2. NSH v0.10 窗口管理与 API 类型差异

- **现象 1**：早期尝试在 `mount()` 中用声明式 `<Window open={overlayOpen()} />` 动态开关副窗，实际运行时副窗无法可靠弹出或销毁。
  - **解法**：改用命令式 API `Window.open(Component, options)` 与 `Window.get(id)?.close()`，由信号和事件驱动多窗口生命周期。
- **现象 2**：NSH v0.10 TypeScript 定义与常见直觉存在差异，编译检查阶段容易报错。
  - **已验证约定**（见 [desktop.d.ts](file:///D:/Proj/PixWit_2开/app/.nsh/types/nsh/desktop.d.ts)）：
    - 窗口初始尺寸字段为 `defaultSize`（而非 `size`）。
    - 窗口边界回调事件中的尺寸位于 `e.bounds.size.width` / `e.bounds.size.height`。
    - 托盘菜单项点击回调字段为 `onSelect`（而非 `onClick`）。
    - `app.accessibility()` 返回值可空，使用前需判空或可选链保护。
    - 动画/过渡样式对象常量需要加 `as const` 以通过严格联合类型校验。

---

## 3. 工具链版本 (`rustc >= 1.97`) 与编译耗时特征

- **现象**：本机初始 `rustc 1.96.0` 运行 `nsh` 时触发 MSRV 版本报错；且使用 `huacnlee/cargo`（`0.103.0-2`）首次执行 `nsh run` 编译 `nsh-platform-windows` 宿主仍耗时约 410s。
- **解法与结论**：
  1. NSH v0.10.0 要求 `rustc >= 1.97`。已在 [app/rust-toolchain.toml](file:///D:/Proj/PixWit_2开/app/rust-toolchain.toml) 与 [app/ext/pixwit-native/rust-toolchain.toml](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/rust-toolchain.toml) 中锁定 `channel = "1.100.1"`。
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
- **预览图竞态规避**：`<Image>` 预览使用纯 Rust（`flate2` + `crc32fast` + RFC 4648 Base64）在内存中直接生成 `data:image/png;base64,...`，规避临时文件尚未落盘或路径缓存导致的白屏/旧图闪烁。

---

## 5. Windows 11 家庭版与无头测试 / 中文路径守则

- **家庭版不支持“第二桌面”自动化（ParaDesk / RDP Child Sessions）**：本机系统为 Windows 11 Home China（`CoreCountrySpecific`），缺乏 RDP Child Sessions 支持。
  - **规则**：日常自动化验证统一使用无头 `nsh check` + `nsh test` + `cargo test`；仅在需要人工视觉验收时运行 `nsh run`，严禁在无头单测中弹出桌面窗口。
- **无头评测盲区防线（必须补足契约测试）**：`nsh test` 运行在 `isAvailable === false` 的无头沙盒中，既没有真实 Win32 HWND 与输入焦点循环，也不会执行 `Window.open`。仅测主胶囊按钮渲染会漏过 `capabilities` 缺失和 `overlay` 点击穿透问题。
  - **规范**：将窗口配置抽离为纯模块（如 [app/windowOptions.ts](file:///D:/Proj/PixWit_2开/app/windowOptions.ts)），并在 [app/App.test.tsx](file:///D:/Proj/PixWit_2开/app/App.test.tsx) 中对 `WindowOptions`（`pointerEvents`、`focusable`、`activate`、`closeOnEscape`）及 [app/nsh.json](file:///D:/Proj/PixWit_2开/app/nsh.json) 权限清单做强断言。
- **含非 ASCII 字符工作目录 (`PixWit_2开`)**：Windows PowerShell 5.1 默认工作目录可能回退到 `C:\Users\<user>`。执行 `git`、`nsh` 或 `cargo` 命令前，必须显式加上 `Set-Location 'D:\Proj\PixWit_2开\app';`。

---

## 6. 截图工具 UI/UX 避坑（Obsidian Glass 设计原则）

- **形态忌讳**：截图工具不是后台管理面板，不能做成全尺寸白底表单窗口（早期版本视觉反差大、占屏且无工具感）。
- **核心设计约定**（见 [app/App.tsx](file:///D:/Proj/PixWit_2开/app/App.tsx)）：
  1. **轻量入口**：常驻 `56×104` 暗色磨砂胶囊（`rgba(19, 17, 28, 0.80)` + `#7C3AED` 紫罗兰高亮），通过 `desktop={{ windowDrag: true }}` 拖动，常规通过 `F1` / `Alt+A` 或托盘唤醒。
  2. **图标规范**：从旧工程迁出的 SVG 必须将非 `none` 的描边/填充归一化为 `#FFFFFF`，交由 NSH `tintColor` 动态染色，否则图标会保持黑色在暗底隐身。
  3. **手势不互咬**：全屏选区遮罩的确认/取消浮条必须与 `PanResponder` 抓手**分离为兄弟节点**，防止点击按钮被拖拽手势拦截。
  4. **就地浮窗与贴图克制**：编辑窗宽度锁定 `minWidth >= 440px`，采用单行 SVG 工具栏 + 渐进式展开二级样式条（粗细/颜色/文字输入框）；贴图窗默认零边框，仅鼠标悬停时显示顶部缩放/透明度/复制/保存/关闭控制条。
