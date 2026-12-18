# PixWit NSH Fork 性能与内存基准对比 (`v2.1.5-nsh.1`)

> 对比对象：本机闭源原版 `C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`（仅作只读对比基准） vs 自研紫/主题定制 Fork `PixWit NSH (v2.1.5-nsh.1)`。

---

## 1. 空载常驻内存与二进制体积

| 指标 | 闭源原版 Target | NSH Fork (`v2.1.4` / `v2.1.5`) | 实测变化 |
| --- | --- | --- | --- |
| 空载常驻内存（Working Set） | `~141.4 MB` | `~9.9 – 10.1 MB`（`PID 13596` / `30196` 实测） | **约 -92.9%** |
| 主程序体积（`.exe` 单文件） | `12.34 MB` | —（NSH Release 包含打包资源） | — |

---

## 2. 原生 Rust 引擎核心算子回归基准 (`cargo test --release`)

在 Release 优化编译（`target(s) in 2m 40s`）下连续执行全套 **31 项原生单元与集成测试**（涵盖以下真实管线），总耗时 **`1.18s`**：

- **全屏冻结与 8× 拾色放大镜采样**：`sample_frozen_pixel_from_bgra`（11×11 局部放大至 88×88 PNG Data URL）
- **SDF 抗锯齿标注光栅化**：矩形 / 椭圆 / 箭头 / 自由画笔 / 序号步标 / 马赛克 / 2-pass 局部模糊 / Win32 GDI 文字渲染
- **本地离线 OCR 推理**：动态加载 `onnxruntime.dll` 1.23 + PP-OCR 模型对 Win32 GDI 渲染文字进行真实推理识别
- **SQLite WAL 画廊与多格式转码**：WAL 索引同步、零重编码原图 LRU 缓存、后台线程缩略图生成、收藏筛选，以及 JPG / WebP / BMP / ICO 四格式同步导出
- **FFmpeg 异步媒体管线**：H.264 编码生成、FFprobe 元数据探测、视频抽帧与 4 帧缩略图提取、MP4 & GIF「删去中间片段拼接」导出一致性实测

---

## 3. 架构级性能收益说明

1. **零浏览器内核开销**：相比 Electron / Chromium WebView 方案，NSH + GPUI + Rust 原生窗口仅驻留轻量文本/图元管线与系统托盘，空载内存稳定维持在 `~10 MB` 量级。
2. **异步流水线不阻塞 UI**：缩略图生成采用独立 `mpsc` 后台队列，视频裁剪 / GIF 导出使用独立工作线程 + `-progress pipe:1` 实时回传进度，支持毫秒级 `kill()` 取消与半成品清理。
3. **剪贴板与缩略图缓存去重**：截图写入剪贴板前比对序列号与修改标记；看图器保留 12 帧零重编码原图 LRU 与磁盘缩略图缓存，避免重复解码。
