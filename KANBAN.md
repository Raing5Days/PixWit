# PixWit Fork 研发看板（待办与功能对齐）

> Fork：`Raing5Days/PixWit`（分支：`perf/optimization`）｜对标闭源 Target：`C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`（保留不删；不含扫码能力）
> 已解决的问题与技术避坑已沉淀至知识库：[NSH_KNOWLEDGE_BASE.md](file:///D:/Proj/PixWit_2开/docs/NSH_KNOWLEDGE_BASE.md)

---

## P0 — 优先修复（UI/UX 与 Windows 兼容性阻塞项）

- [ ] **便携包外部依赖兜底（干净机器可运行）**
  - 当前便携包仅含 `PixWit.exe` + `dxcompiler.dll`，离线 OCR（`onnxruntime.dll` + PP-OCR 模型）与录屏/剪辑（`ffmpeg.exe` / `ffprobe.exe`）仍回退读取本机 `%LOCALAPPDATA%\PixWit`；需补充依赖随包/首次缺失引导与 VC++ 运行库检测。
- [ ] **混合 DPI 多屏对齐与跨屏录屏**
  - 修复 `findMonitorLogicalBounds` 以 `origin * scaleFactor` 匹配 Win32 物理 `rcMonitor` 在异缩放副屏上的错位偏差；支持副屏与跨屏区域录屏（当前 `startFullscreenRecording` 仅取主屏）。
- [ ] **选区复制开关边界 & 操作反馈轻提示**
  - 修复 `autoCopyOnCapture: false` 且未提前提交选区时，`handleOverlayCopy` 跳过 `copyLastCapture()` 导致未写入剪贴板却静默成功的问题。
  - 在选区遮罩、贴图窗及看图器渲染 `statusHint` 轻提示 Toast；看图器删除动作（`Delete` / 「删除」）前增加二次确认或改为移入系统回收站。
- [ ] **全应用暗色标题栏统一 & `ESC` 分级回退**
  - 将 `ViewerWindow` 与 `MediaStudioWindow` 从原生白色 `frame: "default"` 统一升级为无边框 Obsidian Glass 暗色标题栏（与 `SettingsWindow` / `FolderPickerWindow` 一致）。
  - 将 `ESC` 从直接关窗（`closeOnEscape: true`）改为与右键一致的分级回退：看图大图模式退回网格 / 关闭浮层，选区遮罩先退回工具/重选再退出。

---

## P1 — 交互打磨与系统健壮性

- [ ] **单实例 IPC 原子化与长路径支持**
  - 将 `pending_open.txt` 改为唯一队列文件 / 命名管道或追加写入 + TTL/PID 校验（避免连开文件 <180ms 竞争丢路径及崩溃残留误触发）；为 `PixWit.exe` Manifest 开启 `longPathAware`。
- [ ] **文件关联校验与卸载清理**
  - 读取关联状态时同步校验 `HKCU\Software\Classes\PixWit.Image\shell\open\command` 是否仍指向当前 EXE 路径；取消关联时还原先前的 `UserChoice` 默认值；完善 `PixWit.iss` 卸载清理注册表项。
- [ ] **SQLite 并发锁、内存释放与后台进程托管**
  - `open_db` 统一配置 `busy_timeout` 防 `SQLITE_BUSY`；退出遮罩及时释放 `FROZEN_FRAME` 与 20 层 `UNDO_STACK`；删除图片清理 `thumb_cache`；限制 `viewer_launch.log` 体积轮转；退出应用时确保 `stop_recording()` 清理 `ffmpeg` 子进程，`cut_middle` 保留音轨；`EnumWindows` 过滤 `DWMWA_CLOAKED` 隐身窗口。
- [ ] **全窗口 Token 归一化与控件细节打磨**
  - 收敛 `App.tsx` / `ViewerWindow` / `SettingsWindow` / `FolderPickerWindow` / `MediaStudioWindow` 5 套色板与投影 (`boxShadow`)；补齐常用快捷键（`Ctrl+C` / `Ctrl+Z` / `Enter`）。
  - `SettingsWindow` 增加关联未保存状态标示与拖拽改尺寸手柄；`FolderPickerWindow` 新建文件夹自动聚焦与底部路径可编辑；`pick_video_file` 替换为自研暗色文件选择器。
  - `ViewerWindow` 区分「适应窗口」与「100% 原始像素」、换用独立旋转图标、增加文件拖放高亮框与 OCR 文本框滚动/选词复制；`MediaStudioWindow` 修复裁剪模式与 GIF 导出状态错位并增加视频预览与拖放。
  - `StickyNoteView` 优化极窄贴图悬浮胶囊防裁切及不随贴图透明度变暗；`RecordingBarView` 动态居中定位。

---

## 未对齐闭源 PixWit 功能清单（不含扫码）

- [ ] **滚动长截图（纵 / 横）**：自动滚屏与手动滚动拼接、尾部微调与 1:1 贴图。
- [ ] **屏幕拾色器**：8× 像素放大镜、方向键像素微调、`RGB / #HEX / HEX` 一键复制。
- [ ] **标注与选区元素探测补全**：自由画笔（已有 `pen.svg`）、折线、序号步标、模糊与智能涂抹（Inpaint）、自定义水印；MSAA/UIA 控件边界探测与滚轮切换父/子层。
- [ ] **贴图增强**：`Ctrl+Shift+V` 剪贴板图片/纯文本直贴、贴图边缘拖拽缩放与局部裁剪、纯色背景一键透明。
- [ ] **WGC 硬件帧捕获 & WASAPI 双轨混音录屏**：WGC 捕获 + 硬件编码、系统声/麦克风混音、录制红框闪烁、鼠标点击/按键高亮特效与录制实时标注。
- [ ] **看图编辑与格式转换**：多格式导出（JPG / WebP / BMP / ICO / PDF）、无损压缩调尺寸、看图裁剪/透视矫正/原地标注/打印、收藏筛选。
- [ ] **专业音视频 / GIF 剪辑**：多段删减、音频波形时间轴与关键帧吸附、倍速调速与多格式导出、GIF 逐帧编辑与去重优化。
- [ ] **扩展与效率工具**：表格识别导出、数学公式识别、多语言翻译、AI 图像解读、多语言 i18n 与明暗主题切换。
- [ ] **冷启动与内存占用基准对比**：对比 `v2.1.2-nsh.1`（当前空载 ~10.8 MB vs 闭源 ~141.4 MB）在冷启动、抓图、看图、OCR、录屏场景下的耗时与峰值内存。

---

## Done（已收口里程碑）

- [x] **Fork 与 Qt6/C++ 性能优化发版 (`v1.22.3-perf.1`)**：建立 `Raing5Days/PixWit` (`perf/optimization`) 并完成首批性能优化。
- [x] **紫色视觉品牌与 SVG 资产迁移**：生成紫色取景框图标并完成工具栏 SVG 归一化（统一 `1.6px` 描边）。
- [x] **NSH Mixed 核心闭环与 Snipaste 一体化重构 (`v2.0.0-nsh.1`)**：完成 Win32 GDI/DWM 抓图、剪贴板去重、悬停窗口吸附、8 手柄精调、`Alt+W` 唯一热键、`<Canvas>` 实时标注预览与 1:1 原地贴图并发布 GitHub Release。
- [x] **清理旧版 Qt6/C++ 源码**：移除根目录 `src/`、`CMakeLists.txt`、`CMakeLists.txt.user`、`resources.qrc`。
- [x] **超高效图片查看器 + SQLite 历史画廊**：实现 SQLite WAL 索引、零重编码原图 LRU + 后台邻图预取、mpsc 后台缩略图队列及响应式 `<List>` 虚拟化网格/60fps 看图器。
- [x] **本地离线 OCR 文字识别**：集成 `ort`（动态加载 `onnxruntime.dll` 1.23 + PP-OCR 模型），打通选区遮罩就地 OCR 与看图器 OCR 写库检索。
- [x] **屏幕录制 + 视频剪辑与高清 GIF 导出**：实现 GDI `rawvideo` 管道无窗录屏（悬浮时间/暂停/停止条）及 `ffprobe` + 头尾裁剪/中间删段/`palettegen`+`paletteuse` 高清 GIF 导出。
- [x] **偏好设置面板 + `v2.1.0-nsh.1` 发版**：实现开机自启动、自动复制开关、默认录屏帧率与自定义历史目录持久化并发布 Release。
- [x] **自研暗紫目录选择器 & HiDPI / 贴图体验修复 (`v2.1.1`)**：替换原生 WinForms 目录窗为 [FolderPickerWindow.tsx](file:///D:/Proj/PixWit_2开/app/FolderPickerWindow.tsx)；恢复全屏遮罩 `defaultMode: "fullScreen"` 修复工作区挤压与双任务栏；统一 `<Canvas>` 与 Rust SDF 抗锯齿光栅化箭头 1:1 比例；支持贴图滚轮等比缩放窗口与双击快速关闭；应用 Obsidian & Violet 视觉重构。
- [x] **独立图片预览器 + HKCU 免 UAC 后缀关联 (`v2.1.2-nsh.1`)**：新增 [assoc.rs](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/src/assoc.rs) 注册 `.png/.jpg/.jpeg/.webp/.bmp/.gif/.ico` 并检测 Win11 24H2 `UserChoiceLatest\ProgId`；打通 Rust `OpenMutexW` + `pending_open.txt` 单实例直开与拖放打开；补全键盘快捷键（`←/→`/`↑/↓`/`0`/`R`/`I`/`P`/`F`/`Delete`）、双击缩放切换、元信息 HUD 与看图一键贴图。
