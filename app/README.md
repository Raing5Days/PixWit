# PixWit App（NSH TSX + Rust）

这是 PixWit 的 NSH 应用工程。窗口界面由 TSX 编写，截图/录屏/查看器/关联等原生能力由 Rust 扩展 `ext/pixwit-native` 提供。

## 常用命令

```powershell
Set-Location app
nsh check        # 类型与静态检查
nsh test         # 无头测试
nsh run          # 启动开发实例，仅用于人工实机验收
```

Windows Release 打包与发布整理：

```powershell
Set-Location app
nsh package --target windows
.\scripts\finalize-release.ps1
```

发布脚本会整理便携 ZIP 与校验信息；详细参数以脚本内说明为准。

## 目录结构

- `App.tsx`：主入口、托盘菜单、捕获遮罩/标注/贴图/录屏/滚动长截屏浮层
- `SettingsWindow.tsx`：偏好设置（主题、开机启动、悬浮胶囊、录屏音频、存储目录、文件关联、依赖诊断）
- `ViewerWindow.tsx`：统一图片/视频查看器与历史画廊
- `MediaEditor.tsx`：查看器内嵌视频剪辑面板与导出控件（点击「编辑」/`E` 进入）
- `FolderPickerWindow.tsx`：自研暗色目录选择器
- `VideoPickerWindow.tsx`：跨屏/显示区域选择器
- `theme.ts`：6 套主题预设与图标/配色派生
- `mediaKinds.ts`：图片与视频后缀分类、关联扩展名统一表
- `windowOptions.ts`：各窗口的 NSH 窗口选项与契约
- `selectionGeometry.ts`、`recordingLogic.ts`、`videoPlayerLogic.ts`：选区几何、录屏逻辑与视频播放纯函数
- `scripts/finalize-release.ps1`：Release 目录整理与便携包打包
- `ext/pixwit-native/`：Rust 原生引擎（Win32 FFI、截图、UIA/MSAA 控件探测、滚动长截图、媒体处理、WGC 录屏、WASAPI 音频、SQLite 画廊、文件关联、离线 OCR、GDI+ JPEG、主题图标）

## 行为约束与规范

- 始终只保留一个全局捕获快捷键（默认 `Alt+W`，可在偏好设置中录制替换并持久化到 `captureShortcut`）；不新增第二个采集热键，录屏标注的临时 `Esc` 不属于采集热键。
- 保留本地离线 OCR，不添加二维码/条码扫描。
- 尊重持久化设置 `showFloatingCapsule`（默认托盘常驻、悬浮胶囊可关闭）。
- 渲染边界、异步化和性能优化的具体约定见：
  - [AGENTS.md](../AGENTS.md)
  - [app/AGENTS.md](AGENTS.md)
  - [app/ext/pixwit-native/AGENTS.md](ext/pixwit-native/AGENTS.md)
  - [docs/NSH_KNOWLEDGE_BASE.md](../docs/NSH_KNOWLEDGE_BASE.md)

## 本地依赖

- `ffmpeg.exe` / `ffprobe.exe`：录屏封装、视频探测/剪辑/抽帧、GIF 导出
- `onnxruntime.dll` + PP-OCR 模型：离线 OCR
- VC++ x64 运行库：本地依赖运行环境

依赖可放在程序目录或 `%LOCALAPPDATA%\PixWit`；偏好设置中的「运行环境与离线依赖」可用于检查缺项并打开依赖目录。
