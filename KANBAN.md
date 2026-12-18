# PixWit Fork 研发看板（待办与功能对齐）

> Fork：`Raing5Days/PixWit`（分支：`perf/optimization`）｜对标闭源 Target：`C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`（保留不删；不含扫码能力）
> 已解决的问题与技术避坑已沉淀至知识库：[NSH_KNOWLEDGE_BASE.md](file:///D:/Proj/PixWit_2开/docs/NSH_KNOWLEDGE_BASE.md)

---

## P0 — 优先修复（UI/UX 与 Windows 兼容性阻塞项）

- [x] **修复 Alt+W 冻结遮罩模糊与启动速度慢**
  - 已彻底移除 2× 预览降采样并新增 [gdiplus_jpeg.rs](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/src/gdiplus_jpeg.rs)（直接对 bottom-up BGRA 负步长调用 Windows 原生 `gdiplus.dll` SIMD Q90 JPEG 编码），保留严格 **1:1 原生像素清晰度**；
  - 实机 `2560×1600` 日志实测（`viewer_launch.log`）：JPEG 编码从 `1,052.7ms` 降至 **`36.8–44.2ms`**，`Alt+W` 端到端总耗时从 `1,143ms` 降至 **`137–150ms`**（提速 **8.3×**），同步修复 `--icon` 启动参数误弹看图器；已通过实机验收。
- [x] **滚动长截图彻底重做（修复自动滚停不住 & 手动滚无效果）**
  - 已重写 [scroll_capture.rs](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/src/scroll_capture.rs) 为独立 Rust 后台工作线程 + 非阻塞原子状态轮询，默认开启 **手动滚动自动监听拼接**（`150ms` 轮询变化 + `140ms` 惯性稳定后自动两阶段拼接）；
  - 自动滚移入后台线程并配备 **三重安全停机**（`ESC`、点击鼠标、鼠标移出选区中心 `>140px`、到达底部或连续 2 帧无进展/失配立即停机）；已通过状态机单测、拼图 PNG 视觉核查与实机验收。
- [x] **视频剪辑与视频录制解耦（排查剪辑模块问题）**
  - 已将录制主链路与 [MediaStudioWindow.tsx](file:///D:/Proj/PixWit_2开/app/MediaStudioWindow.tsx) 彻底解耦：`RecordingBarView` 停止录屏后直接保存 `.mp4` 并定位文件、同步托盘「定位最近录屏」菜单项，不再强行弹出剪辑窗；
  - 已在 [media.rs](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/src/media.rs) 新增后台抽帧与胶片队列（`request_video_preview_async` / `poll_video_preview` / `request_video_filmstrip_async` / `poll_video_filmstrip`），最新请求合并覆盖，消除拖动时间轴与加载视频时的 UI 阻塞并加入播放防堆积保护；时间轴遮罩与播放头改用基于 `timelineWidth()` 的像素坐标定位以与 `PanResponder` 1:1 对齐。
- [x] **修复贴图拖动时来回晃动（窗口坐标抖动）**
  - 已在 [lib.rs](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/src/lib.rs) 新增 `get_cursor_screen_pos` 读取全局 Win32 鼠标物理坐标，并在 [selectionGeometry.ts](file:///D:/Proj/PixWit_2开/app/selectionGeometry.ts) 抽离 `computeStickyDragOrigin`；`StickyNoteView` 在按下时记录固定起拖窗口位置、鼠标全局坐标与所在显示器 `scaleFactor`，拖动期间基于固定起点增量算坐标并仅在变化时调用 `setBounds`，彻底消除异步坐标反馈回路与来回晃动。
- [x] **便携包外部依赖兜底（干净机器可运行）**
  - 已在 `lib.rs` 新增 `collect_runtime_diagnostics` / `get_runtime_diagnostics`（检测 FFmpeg/FFprobe、ONNX Runtime + PP-OCR 模型与 VC++ 运行库）及 `open_app_data_dir`；在 [SettingsWindow.tsx](file:///D:/Proj/PixWit_2开/app/SettingsWindow.tsx) 新增「运行环境与离线依赖」卡片与一键打开目录；并新增 `app/scripts/finalize-release.ps1` 支持 `-IncludeDeps` 自动随包拷贝外部依赖。
- [x] **跨屏区域与副屏直接录屏**
  - 已新增 `get_cursor_monitor_rect` / `get_virtual_screen_rect` 与 `PixWitCore.getRecordingTargetBounds`；托盘菜单升级为「录屏：当前显示器」与「录屏：全跨屏虚拟桌面」，支持副屏直接全屏录屏及跨屏区域录屏。
- [x] **混合 DPI 多屏遮罩对齐**：已改用距显示器中心距离 + 物理范围加权匹配 `findMonitorLogicalBounds`，修正异缩放副屏计算错位。
- [x] **选区复制开关边界 & 操作反馈轻提示**：已修复 `autoCopyOnCapture: false` 时 `handleOverlayCopy` 跳过写入剪贴板的缺陷；遮罩与贴图窗均已渲染浮动 Toast；看图器删除前新增两步确认。
- [x] **全应用暗色标题栏统一 & `ESC` 分级回退**：`ViewerWindow` 与 `MediaStudioWindow` 已统一为无边框 Obsidian Glass 暗色窗框；看图器与选区均已支持 `ESC` 逐级回退（关 HUD → 退网格 → 关窗 / 退工具 → 清选区 → 退出）。

---

## P1 — 交互打磨与系统健壮性

- [x] **单实例 IPC 原子化与过期保护**：已升级为 `%LOCALAPPDATA%\PixWit\open_queue\<timestamp>_<pid>.txt` 独立队列文件 + 15 秒过期清理，避免连开丢失与崩溃残留误触发。
- [x] **文件关联命令路径精确校验**：已修复 `.jpeg(PixWit.exe)` / `.gif(PixWit.exe)` 误报（校验 `Applications\PixWit.exe\shell\open\command` 与 `PixWit.Image\shell\open\command` 是否匹配当前 EXE）。
- [x] **SQLite 并发锁、内存释放与窗口枚举清理**：`open_db` 已加 `PRAGMA busy_timeout=5000`；退出遮罩释放 `FROZEN_FRAME` 与 `UNDO_STACK`；删图同步清理 `thumb_cache/*.jpg`；截图文件名加毫秒防同秒覆盖；日志上限 512KB；应用退出停止录屏防 `ffmpeg` 残留；`EnumWindows` 过滤 `DWMWA_CLOAKED` 隐身窗。
- [x] **全窗口交互与细节打磨**：补齐遮罩 `Ctrl+Z`/`Ctrl+C`/`Enter`、看图 `Ctrl+C`/拖放高亮/OCR 滚动选字/旋转独立符号、视频剪辑窗拖放与红字报错、`StickyNoteView` 悬浮条不随贴图变暗及窄窗防裁切、`SettingsWindow` 关联未保存提示、`FolderPickerWindow` 回车新建文件夹。
- [x] **长路径清单、`pick_video_file` 去 WinForms 与卸载注册表清理**
  - 已新建 [PixWit.manifest](file:///D:/Proj/PixWit_2开/app/assets/PixWit.manifest)（启用 `PerMonitorV2` 与 `longPathAware`）；新建自研暗色视频文件选择器 [VideoPickerWindow.tsx](file:///D:/Proj/PixWit_2开/app/VideoPickerWindow.tsx) 彻底替换 `MediaStudioWindow` 的 WinForms `pickVideoFile` 弹窗；并在 `app/scripts/finalize-release.ps1` 自动向 `PixWit.iss` 注入 `[UninstallRun]` HKCU 注册表清理命令。
- [x] **颜色主题选择与动态图标切换**
  - 已在偏好设置顶部新增「外观与主题」区块与 6 套预设（紫罗兰 / 钴蓝 / 翠绿 / 琥珀 / 绯红 / 极简灰），持久化 `themeId` 并联动全应用配色、选区框色、悬浮胶囊与品牌图标；
  - 已实现 4 层动态图标切换：托盘图标通过 `Tray.set({ icon })` 即时切色；应用内标题栏图标响应式更新；任务栏与 `Alt+Tab` 窗口图标通过 Rust Win32 `CreateIconFromResourceEx` + `SendMessageW(hwnd, WM_SETICON)` 动态替换；关联图片后缀图标同步更新 `%LOCALAPPDATA%\PixWit\icons\pixwit_<theme>.ico` 与 `PixWit.Image\DefaultIcon` 并触发 `SHChangeNotify(SHCNE_ASSOCCHANGED)`。

---

## 视频剪辑与高清 GIF（MediaStudioWindow）UI/UX 专项重构（Astra 6.3 拷问结果）

### P0 — 必须重做（核心心智与盲剪修复）

- [x] **建立可视化视频预览区**：已在 `media.rs` 实现 `extract_video_frame` 实时抽帧（JPEG Data URL）并在 [MediaStudioWindow.tsx](file:///D:/Proj/PixWit_2开/app/MediaStudioWindow.tsx) 顶部内置 210px 影院预览区与播放/暂停/±0.5s 逐帧控制栏。
- [x] **时间轴 + 双滑块替代纯手输秒数**：已在 `media.rs` 新增 `extract_video_filmstrip` 提取 8 张缩略图胶片条，结合 `PanResponder` 实现可拖拽播放头与入出点手柄，秒数框与滑块双向同步并显示 `MM:SS.d / MM:SS.d`。
- [x] **重做两种剪辑模式的图形化表达**：「保留一段」以高亮边框标出保留区、其余压暗；「删除中间一段」以红色半透明「删去拼接」区间明确区分，切换模式保留时间上下文。
- [x] **统一 MP4 与 GIF 的剪辑语义（修复数据不一致 Bug）**：已在 `media.rs` 新增 `build_cut_middle_gif_filter` 与统一 `ExportRequest` / `validate_export_range`，MP4 与 GIF 共用「保留一段 / 删除中间一段」最终保留区间（自动检测音轨避免无声录屏报错）。
- [x] **改为真正异步导出任务 + 进度与取消**：已实现 `start_media_export` / `get_media_export_status` / `cancel_media_export`，通过 FFmpeg `-progress pipe:1` 实时汇报阶段、百分比、ETA，并支持「取消导出」即时终止进程并清理半成品。
- [x] **重构窗口主结构消除底部大留白**：已重构为 `920×700`（`minSize: 760×600`）的「文件信息条 → 可视化预览区 → 缩略图时间轴 → 格式参数与导出进度 → 产物结果卡」紧凑工作流布局。

### P1 — 体验关键补齐

- [x] **优化输入文件信息层级**：文件名作主标题、目录路径作次级省略文本，分辨率/时长/体积拆为独立信息标签，补齐「复制路径」与高亮拖放边框。
- [x] **输出目录与文件名可见可改**：支持通过自研暗紫 [FolderPickerWindow.tsx](file:///D:/Proj/PixWit_2开/app/FolderPickerWindow.tsx) 选择导出目录、自定义输出文件名（`.mp4`/`.gif`）及重名冲突策略（「重名递增 / 覆盖同名」）。
- [x] **先选输出格式再展开参数，隐藏技术术语**：格式切换器解耦 MP4（高清/标准/小体积 + 保留音频）与 GIF（帧率 10/15/20fps + 宽度 480/640/960px）参数，移除 `palettegen + paletteuse` 等技术术语并改为通俗提示。
- [x] **导出前估算提示**：已在 [mediaStudioLogic.ts](file:///D:/Proj/PixWit_2开/app/mediaStudioLogic.ts) 实现 `estimateExportMetrics`，导出前实时显示成片时长、预计帧数、估算体积区间及超 10MB/360 帧 GIF 风险提示。
- [x] **显式输入校验与错误恢复**：已移除 `parseFloat(...) || 0` 静默归零回退，实现 `validateClipRange` 显式越界检查与字段旁红框提示，保留用户原始输入。
- [x] **键盘快捷键与连续剪辑流**：支持 `Space` 播放/暂停、`←/→` 微调（±0.2s）、`I/O` 设入出点、`Enter` 导出、`Esc` 取消导出或关窗、`Ctrl+Z`/`Ctrl+Y` 撤销重做区间，且导出 MP4 后可一键「继续剪辑」。
- [x] **产物结果卡片**：导出完成后展示格式徽标、文件名、实际时长、文件大小与完整路径，提供「打开文件 / 打开目录 / 复制路径 / 继续剪辑」快捷动作。

### P2 — 进阶打磨

- [x] **视觉层级、间距对齐与可访问性收敛**：主操作收敛为单一主题色 CTA（次要动作中性化），统一表单间距与等宽数字对齐，标题栏补充快捷键提示与最小化按钮，统一「保留一段 / 删除中间一段 / 导出 MP4 / 导出 GIF」任务导向文案。
- [x] **导出一致性自动化测试**：已在 `media.rs` 与 [App.test.tsx](file:///D:/Proj/PixWit_2开/app/App.test.tsx) 覆盖越界拒绝、重名递增/覆盖冲突、缩略图/抽帧提取、估算校验，以及普通裁剪与中间删段模式下 MP4 与 GIF 时长一致性实测。

---

## 未对齐闭源 PixWit 功能清单（不含扫码）

- [x] **滚动长截图（纵 / 横）**：已完成后台自动监听手动滚屏拼接、三重安全停机自动滚、两阶段纹素加权 + 2D 像素对齐拼接与四角穿透范围框，并已通过实机验收。
- [x] **屏幕拾色器**：已完成选区空闲态 8× 像素放大镜（88×88 网格 + 中心高亮）、方向键逐像素微调、`C` 复制 `#HEX` / `Shift+C` 复制 `RGB`。
- [ ] **标注与选区元素探测补全**：已完成自由画笔（`pen.svg`）、折线（多顶点交互）、序号步标、2-pass 局部模糊、谐波智能涂抹（`add_inpaint_smudge`）与自定义平铺水印（`add_watermark_annotation`）；待补 MSAA/UIA 控件边界探测。
- [ ] **贴图增强**：已完成托盘「剪贴板图文直贴为贴图」与悬浮条「去底」纯色背景一键透明；待补 `Ctrl+Shift+V` 全局快捷键（需先核准热键规则）与贴图局部裁剪。
- [ ] **WGC 硬件帧捕获 & WASAPI 双轨混音录屏**：WGC 捕获 + 硬件编码、系统声/麦克风混音、录制红框闪烁、鼠标点击/按键高亮特效与录制实时标注。
- [ ] **看图编辑与格式转换**：已完成收藏筛选（SQLite `favorite` 列 + `★ 收藏`）、JPG / WebP / BMP / ICO / 单页 PDF 导出（`encode_image_as_pdf`）、比例压缩调尺寸（`resize_and_compress_image`）与快速裁剪（`crop_image_file`）；待补透视矫正与打印。
- [ ] **专业音视频 / GIF 剪辑**：已完成单段/中间删段 + 胶片时间轴 + 异步进度/取消（见上文专项重构）；待补多段删减、音频波形与关键帧吸附、倍速调速、GIF 逐帧编辑。
- [ ] **扩展与效率工具**：表格识别导出、数学公式识别、多语言翻译、AI 图像解读、多语言 i18n 与明暗主题切换。
- [x] **冷启动与内存占用基准对比**：已完成对比实测与原生 Release 基准，详见 [BENCHMARK_V2.md](file:///D:/Proj/PixWit_2开/docs/BENCHMARK_V2.md)（NSH 空载 `~10.1 MB` vs 闭源 `~141.4 MB`，内存降低约 93%；31 项 Release 原生测试耗时 `1.18s`）。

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
