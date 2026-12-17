# PixWit Fork 研发看板（待办任务）

> Fork：`Raing5Days/PixWit`（分支：`perf/optimization`）｜对标闭源 Target：`C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`（保留不删）
> 已解决的问题与技术避坑已沉淀至知识库：[NSH_KNOWLEDGE_BASE.md](file:///D:/Proj/PixWit_2开/docs/NSH_KNOWLEDGE_BASE.md)

---

## In Progress（正在做）

- [ ] **桌面实测验收 (`nsh run`)**
  - 在 `v2.1.0-nsh.1` 发版后启动 `nsh run`，人工实测超高速图片查看器、离线 OCR、全屏/区域录屏、视频裁剪/GIF 导出及偏好设置窗口。

---

## Backlog（扩展能力）

- [ ] **WGC 硬件帧捕获 & 系统音频混音录屏**
  - 在当前 GDI→`ffmpeg` rawvideo 管道基础上扩展 Windows Graphics Capture + WASAPI 系统/麦克风双轨混音。
- [ ] **冷启动与内存占用基准对比**
  - 对比 `v2.1.0-nsh.1` 独立包与旧版 `v1.22.3-perf.1` 的包体积、启动耗时及抓图/看图/OCR 峰值内存。

---

## Done（已收口里程碑，简记）

- [x] **Fork 与 Qt6/C++ 性能优化发版 (`v1.22.3-perf.1`)**：建立 `Raing5Days/PixWit` (`perf/optimization`) 并完成首批性能优化。
- [x] **紫色视觉品牌与 SVG 资产迁移**：生成紫色取景框图标并完成 13 枚工具栏 SVG 归一化。
- [x] **NSH Mixed 核心闭环与 Snipaste 一体化重构 (`v2.0.0-nsh.1`)**：完成 Win32 GDI/DWM 抓图、剪贴板去重、悬停窗口吸附、8 手柄精调、`Alt+W` 唯一热键、`<Canvas>` 实时标注预览与 1:1 原地贴图并发布 GitHub Release。
- [x] **清理旧版 Qt6/C++ 源码**：移除根目录 `src/`、`CMakeLists.txt`、`CMakeLists.txt.user`、`resources.qrc`。
- [x] **超高效图片查看器 + SQLite 历史画廊**：实现 SQLite WAL 索引、零重编码原图 LRU + 后台邻图预取、mpsc 后台缩略图队列及响应式 `<List>` 虚拟化网格/60fps 看图器。
- [x] **本地离线 OCR 文字识别**：集成 `ort`（动态加载 `onnxruntime.dll` 1.23 + PP-OCR 模型），打通选区遮罩就地 OCR 与看图器 OCR 写库检索。
- [x] **屏幕录制 + 视频剪辑与高清 GIF 导出**：实现 GDI `rawvideo` 管道无窗录屏（悬浮时间/暂停/停止条）及 `ffprobe` + 头尾裁剪/中间删段/`palettegen`+`paletteuse` 高清 GIF 导出。
- [x] **偏好设置面板 + `v2.1.0-nsh.1` 发版**：实现开机自启动、自动复制开关、默认录屏帧率与自定义历史目录持久化，完成便携包打包、分支推送与 GitHub Release 发布。
