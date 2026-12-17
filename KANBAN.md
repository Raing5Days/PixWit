# PixWit Fork 研发看板（待办与功能对齐）

> Fork：`Raing5Days/PixWit`（分支：`perf/optimization`）｜对标闭源 Target：`C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`（保留不删；不含扫码能力）
> 已解决的问题与技术避坑已沉淀至知识库：[NSH_KNOWLEDGE_BASE.md](file:///D:/Proj/PixWit_2开/docs/NSH_KNOWLEDGE_BASE.md)

---

## P0 — 优先修复（UI/UX 与 Windows 兼容性阻塞项）

- [ ] **便携包外部依赖兜底（干净机器可运行）**
  - 当前便携包仅含 `PixWit.exe` + `dxcompiler.dll`，离线 OCR（`onnxruntime.dll` + PP-OCR 模型）与录屏/剪辑（`ffmpeg.exe` / `ffprobe.exe`）仍回退读取本机 `%LOCALAPPDATA%\PixWit`；需补充依赖随包/首次缺失引导与 VC++ 运行库检测。
- [ ] **跨屏区域与副屏直接录屏**
  - `startFullscreenRecording` 当前仅采集主屏，需支持按光标所在显示器或跨屏区域录制。
- [x] **混合 DPI 多屏遮罩对齐**：已改用距显示器中心距离 + 物理范围加权匹配 `findMonitorLogicalBounds`，修正异缩放副屏计算错位。
- [x] **选区复制开关边界 & 操作反馈轻提示**：已修复 `autoCopyOnCapture: false` 时 `handleOverlayCopy` 跳过写入剪贴板的缺陷；遮罩与贴图窗均已渲染浮动 Toast；看图器删除前新增两步确认。
- [x] **全应用暗色标题栏统一 & `ESC` 分级回退**：`ViewerWindow` 与 `MediaStudioWindow` 已统一为无边框 Obsidian Glass 暗色窗框；看图器与选区均已支持 `ESC` 逐级回退（关 HUD → 退网格 → 关窗 / 退工具 → 清选区 → 退出）。

---

## P1 — 交互打磨与系统健壮性

- [x] **单实例 IPC 原子化与过期保护**：已升级为 `%LOCALAPPDATA%\PixWit\open_queue\<timestamp>_<pid>.txt` 独立队列文件 + 15 秒过期清理，避免连开丢失与崩溃残留误触发。
- [x] **文件关联命令路径精确校验**：已修复 `.jpeg(PixWit.exe)` / `.gif(PixWit.exe)` 误报（校验 `Applications\PixWit.exe\shell\open\command` 与 `PixWit.Image\shell\open\command` 是否匹配当前 EXE）。
- [x] **SQLite 并发锁、内存释放与窗口枚举清理**：`open_db` 已加 `PRAGMA busy_timeout=5000`；退出遮罩释放 `FROZEN_FRAME` 与 `UNDO_STACK`；删图同步清理 `thumb_cache/*.jpg`；截图文件名加毫秒防同秒覆盖；日志上限 512KB；应用退出停止录屏防 `ffmpeg` 残留；`EnumWindows` 过滤 `DWMWA_CLOAKED` 隐身窗。
- [x] **全窗口交互与细节打磨**：补齐遮罩 `Ctrl+Z`/`Ctrl+C`/`Enter`、看图 `Ctrl+C`/拖放高亮/OCR 滚动选字/旋转独立符号、视频剪辑窗拖放与红字报错、`StickyNoteView` 悬浮条不随贴图变暗及窄窗防裁切、`SettingsWindow` 关联未保存提示、`FolderPickerWindow` 回车新建文件夹。
- [ ] **长路径清单、`pick_video_file` 去 WinForms 与卸载注册表清理**
  - 为 `PixWit.exe` Manifest 补充 `longPathAware`；将 `pick_video_file` 替换为自研暗色文件选择器；完善 `PixWit.iss` 卸载清理注册表项。
- [ ] **颜色主题选择与动态图标切换**
  - 在偏好设置新增主题色预设（如紫罗兰 / 钴蓝 / 翠绿 / 琥珀 / 极简灰），持久化 `themeId` 并联动全应用高亮色、选区框色与品牌图标；
  - 动态图标分层实现：托盘图标通过 `Tray.set({ icon })` 运行时传入主题 SVG/PNG 即时切换；应用内标题栏/胶囊图标通过 `tintColor`/SVG 响应式更新；任务栏与 `Alt+Tab` 窗口图标通过 Rust Win32 `SendMessageW(hwnd, WM_SETICON, ICON_SMALL/ICON_BIG, hicon)` 动态替换；关联图片后缀图标通过切换 `HKCU\Software\Classes\PixWit.Image\DefaultIcon` 指向对应主题 `.ico` 并触发 `SHChangeNotify(SHCNE_ASSOCCHANGED)` 刷新（仅 `PixWit.exe` 文件本身的静态 PE 资源图标无法运行时修改）。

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
