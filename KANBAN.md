# PixWit Fork 研发看板（待办任务）

> Fork：`Raing5Days/PixWit`（分支：`perf/optimization`）｜对标闭源 Target：`C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`（保留不删）
> 已解决的问题与技术避坑已沉淀至知识库：[NSH_KNOWLEDGE_BASE.md](file:///D:/Proj/PixWit_2开/docs/NSH_KNOWLEDGE_BASE.md)

---

## Next Up（马上要做）

- [ ] **归档或移除旧版 Qt6/C++ 代码**
  - 确认 `v2.0.0-nsh.1` 独立便携包在桌面端稳定运行后，清理或归档根目录旧版 `src/` 与 `CMakeLists.txt` 构建残留。
- [ ] **启动 Phase 3：本地 OCR 文字识别（对标闭源版）**
  - 接入 `ort`（`onnxruntime`）并复用/适配检测与识别模型，实现选区一键 OCR 识字与自动复制。
- [ ] **二选一跟进：二维码 / 条形码扫描**
  - 接入 `rxing` 或 `zbar`，在就地工具条增加一键解码按钮。

---

## Backlog（对齐本地闭源版 Target 能力）

- [ ] **全屏与区域录屏**
  - 基于 Windows Graphics Capture (WGC) / DXGI + `ffmpeg` 实现低开销区域/全屏录制、暂停恢复、系统音频/麦克风采集与鼠标高亮。
- [ ] **简易视频剪辑与 GIF 导出**
  - 视频时间轴缩略图 + 音频波形展示、头尾裁剪、中间段删除拼接、`palettegen`/`paletteuse` 高质量 GIF 转换。
- [ ] **历史截图画廊（SQLite）**
  - 为 `%LOCALAPPDATA%\PixWit\ScreenshotHistory` 建立 SQLite 索引，提供缩略图瀑布流浏览、关键词/时间筛选、二次标注与快捷复制。
- [ ] **偏好设置面板**
  - 开机自启动（`Application.setLaunchAtLogin`）、历史保存路径与自动复制策略配置。
- [ ] **冷启动与内存占用基准对比**
  - 对比 `v2.0.0-nsh.1` 独立包与旧版 `v1.22.3-perf.1` 的包体积、启动耗时及抓图峰值内存。

---

## Done（已收口里程碑，简记）

- [x] **Fork 与 Qt6/C++ 性能优化发版 (`v1.22.3-perf.1`)**：建立 `Raing5Days/PixWit` (`perf/optimization`) 并完成首批性能优化。
- [x] **紫色视觉品牌与 SVG 资产迁移**：生成紫色取景框图标并完成 13 枚工具栏 SVG 归一化。
- [x] **NSH Mixed 核心闭环与 Snipaste 一体化重构**：完成 Win32 GDI/DWM 抓图、剪贴板去重、悬停窗口吸附、8 手柄精调、`Alt+W` 唯一热键、`<Canvas>` 实时标注预览与 1:1 原地贴图，通过 `nsh check` 与 `nsh test` (16/16)。
- [x] **NSH v2.0.0-nsh.1 便携版打包与发版**：完成 `nsh package --target windows` 构建（便携包 `23.1 MB`）并发布 Release `v2.0.0-nsh.1`。
