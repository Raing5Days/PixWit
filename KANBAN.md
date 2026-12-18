# PixWit Fork 研发看板（待办与功能对齐）

> Fork：`Raing5Days/PixWit`（分支：`perf/optimization`，最新发布：`v2.1.6-nsh.1`）｜对标闭源 Target：`C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`（保留不删；不含扫码能力）
> 已解决的问题与技术避坑已沉淀至知识库：[NSH_KNOWLEDGE_BASE.md](file:///D:/Proj/PixWit_2开/docs/NSH_KNOWLEDGE_BASE.md)

---

## P0 — 当前阻塞项

> 暂无（前期全部 P0 与 `v2.1.6-nsh.1` 核心修复已实机验收并归档至 Done）。

---

## P1 — 下一阶段功能对齐（对标闭源 PixWit，不含扫码）

- [ ] **MSAA / UIA 控件级选区探测**：在现有 DWM 顶层窗口吸附基础上，补齐窗口内子控件边界探测（输入框、按钮、侧栏、标签页等精细吸附）。
- [ ] **贴图增强（局部裁剪 & 快捷键）**：在已完成的「剪贴板图文直贴」与「去底透明」基础上，补齐贴图二次局部裁剪；评估是否开放剪贴板直贴快捷键（需先核准热键规则）。
- [ ] **WGC 硬件帧捕获 & WASAPI 双轨混音录屏**：升级 GDI 抓帧为 Windows Graphics Capture + 硬件编码、支持系统声/麦克风混音、录制红框闪烁、鼠标点击/按键高亮特效与录制实时标注。

---

## P2 — 进阶编辑与扩展工具

- [ ] **看图编辑补全（透视矫正 & 打印）**：在已完成的收藏筛选、多格式/单页 PDF 导出、比例压缩与快速裁剪基础上，补齐四角透视矫正与系统打印。
- [ ] **专业音视频 / GIF 剪辑增强**：在已完成的单段/中间删段 + 胶片时间轴 + 异步进度导出基础上，补齐多段删减、音频波形与关键帧吸附、倍速调速与 GIF 逐帧编辑。
- [ ] **扩展与效率工具**：表格识别导出、数学公式识别、多语言翻译、AI 图像解读、多语言 i18n 与明暗主题切换。

---

## Done（已收口里程碑）

- [x] **v2.1.6-nsh.1 — 1:1 极速 `Alt+W`、滚动长截图重做与全窗口即时主题 (`bdaf8ea`)**
  - 新增 [gdiplus_jpeg.rs](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/src/gdiplus_jpeg.rs) 原生 `gdiplus.dll` SIMD Q90 JPEG 编码，严格保留 1:1 清晰度；`2560×1600` 实测编码 `1,052.7ms → 36.8–44.2ms`，`Alt+W` 端到端 `1,143ms → 137–150ms`（提速 ~8.3×），并修复 `--icon` 启动参数误弹看图器；
  - 彻底重做 [scroll_capture.rs](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/src/scroll_capture.rs)（纵/横）：独立 Rust 后台线程自动监听手动滚轮并两阶段拼接（纹素加权 + 2D 像素对齐），自动滚配备 `ESC`/点击/移出选区/连续 2 帧无进展三重安全停机，搭配四角穿透范围框与非阻塞控制条；
  - 修复全应用 6 个窗口主题切换即时刷新、贴图拖动全局坐标零抖动、录屏与剪辑解耦及后台异步抽帧/胶片队列；
  - 补齐折线标注、谐波智能涂抹、自定义平铺水印与看图器单页 PDF 导出/比例压缩/快速裁剪；补齐 `PerMonitorV2` + `longPathAware` 清单、渐进式披露 `AGENTS.md` 与安全 Hook 护栏（53/53 无头测试通过）。
- [x] **v2.1.5-nsh.1 — MediaStudio 可视化重构、跨屏录屏与屏幕拾色器 (`2b6df41`)**
  - 完成 [MediaStudioWindow.tsx](file:///D:/Proj/PixWit_2开/app/MediaStudioWindow.tsx) 影院预览区、8 帧缩略图胶片双滑块时间轴、MP4/GIF 剪辑语义统一、异步 `-progress` 导出与取消、导出估算与快捷键；
  - 完成全屏跨屏/副屏录屏、自研暗色 [VideoPickerWindow.tsx](file:///D:/Proj/PixWit_2开/app/VideoPickerWindow.tsx)、便携依赖诊断与 `finalize-release.ps1`；
  - 完成选区 8× 像素放大镜拾色器（`C` 复制 `#HEX` / `Shift+C` 复制 `RGB`）、自由画笔/序号步标/局部模糊、剪贴板图文直贴与贴图去底、看图收藏与多格式导出及 [BENCHMARK_V2.md](file:///D:/Proj/PixWit_2开/docs/BENCHMARK_V2.md)（空载内存 `~10.1 MB` vs 闭源 `~141.4 MB`，降低 ~93%）。
- [x] **v2.1.4-nsh.1 — 6 套颜色主题预设与 4 层动态图标切换 (`1392ede`, `40ef9c2`)**
  - 完成紫罗兰/钴蓝/翠绿/琥珀/绯红/极简灰 6 套主题与托盘/标题栏/任务栏 `WM_SETICON`/关联后缀 `.ico` 四层联动切色；
  - 完成单实例队列 IPC 原子化、文件关联路径精确校验、SQLite `busy_timeout`、全应用暗色无边框窗框与 `ESC` 分级回退。
- [x] **v2.1.2-nsh.1 — 独立图片预览器 + HKCU 免 UAC 后缀关联 (`d764a1f`)**
  - 新增 [assoc.rs](file:///D:/Proj/PixWit_2开/app/ext/pixwit-native/src/assoc.rs) 注册 `.png/.jpg/.jpeg/.webp/.bmp/.gif/.ico` 并检测 Win11 24H2 `UserChoiceLatest\ProgId`；打通单实例直开/拖放打开与全套看图快捷键。
- [x] **v2.1.1 — 自研暗紫目录选择器 & HiDPI / 贴图体验修复**
  - 替换 WinForms 目录窗为 [FolderPickerWindow.tsx](file:///D:/Proj/PixWit_2开/app/FolderPickerWindow.tsx)；修复全屏遮罩挤压与箭头 1:1 比例；支持贴图滚轮等比缩放与双击关闭。
- [x] **v2.1.0-nsh.1 — 超高效图片查看器 + 本地离线 OCR + 屏幕录制 + 偏好设置**
  - SQLite WAL 索引 + 零重编码原图 LRU + mpsc 缩略图队列；`ort` 本地离线 PaddleOCR；GDI `rawvideo` 无窗录屏与高清 GIF 导出；持久化偏好设置。
- [x] **v2.0.0-nsh.1 — NSH Mixed 核心闭环与紫色品牌重构**
  - 完成 Win32 GDI/DWM 抓图、剪贴板去重、悬停窗口吸附、8 手柄精调、`Alt+W` 唯一热键、`<Canvas>` 实时标注预览与 1:1 原地贴图，移除旧版 Qt6/C++ 源码。
- [x] **v1.22.3-perf.1 — Fork 与 Qt6/C++ 首批性能优化发版**
