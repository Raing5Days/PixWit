# PixWit（NSH 重构版）

PixWit 是面向 Windows 的截图、录屏与高性能媒体查看器。当前仓库是上游 GPL-3.0 项目的 NSH 混合架构分支：界面使用 TSX，原生能力由 Rust `pixwit-native` 实现，旧 Qt6/C++ 实现已从当前分支代码中移除。

- **当前版本**：`v2.4.0-nsh.8`
- **开发分支**：`perf/optimization`
- **下载（Windows x64 便携包）**：[PixWit-2.4.0-windows-x64.zip](https://github.com/Raing5Days/PixWit/releases/download/v2.4.0-nsh.8/PixWit-2.4.0-windows-x64.zip)
- **发布与更新日志**：[GitHub Releases](https://github.com/Raing5Days/PixWit/releases/tag/v2.4.0-nsh.8)
- 缺陷、需求与优化进度统一在 [GitHub Issues](https://github.com/Raing5Days/PixWit/issues) 跟踪
- **研发知识库 / 约束库**：[docs/KNOWLEDGE_BASE.md](docs/KNOWLEDGE_BASE.md)（缺陷模式与回归防护）、[docs/CONSTRAINTS.md](docs/CONSTRAINTS.md)（硬约束与 PR 检查单）
- **术语表**：[GLOSSARY.md](GLOSSARY.md)（遮罩、选区、主工具条、贴图、查看器等本项目的领域词汇）；**工程速查**：[docs/WORKFLOW_REFERENCE.md](docs/WORKFLOW_REFERENCE.md)（`KB-xx`/`C-xx` 代号、`nsh` 命令、坐标与日志字段）
- **完整使用手册**：[docs/USER_GUIDE.md](docs/USER_GUIDE.md)
- **许可证**：[GPL-3.0](LICENSE)（保留上游 `yun-cun-li/PixWit` 的开源归属）

> 下载包 SHA-256：`6d788c4ace41905f344b1e40d217f3da0b087b1eb002b43f3580b0e067a12b4c`

## 功能概览

- **极速截图与延时采集**：唯一全局捕获快捷键（默认 `Alt+W`，可在偏好设置中录制替换，注册失败自动回退 `Alt+W`）及托盘 3 秒/5 秒延时区域截图、全屏截图与录屏；全屏冻结 1:1 画面、辅助浮窗自动排除抓屏（`capture: false`）、DWM 窗口吸附与异步 UIA/MSAA 子控件吸附、8 手柄精调、8× 放大镜拾色器，以及带退避重试的单次可靠剪贴板复制。
- **就地标注**：矩形、椭圆、箭头、直线、画笔、马赛克、文字等常用工具直显，折线、序号步标、模糊、智能涂抹、自定义水印收进「更多」分组；主/副工具条与 OCR 面板按扣除任务栏后的真实工作区安全收敛，颜色与粗细跨会话自动记忆，支持撤销。
- **滚动长截图**：手动滚动或「自动滚」驱动，控制条可切换纵向/横向并直接「贴图」或「复制」完成；纵/横共用双阶段 2D 校验并拒接零位移/反向误匹配，横向自动滚兼容 `Shift+滚轮` 回退，`Esc` 退出。
- **贴图**：1:1 无边框置顶、锁定宽高比缩放、拖动移动、滚轮等比缩放、右键快捷菜单、透明度切换、去底透明/恢复、`Ctrl+X` 局部裁剪、`Esc` 退出。
- **录屏**：当前显示器、跨屏虚拟桌面或截图选区录制 MP4；WGC 硬件帧捕获（失败回退 GDI）、编码器探测（AMF/QSV/NVENC/libx264）、WASAPI 系统声 + 麦克风双轨混音与共享 QPC 音画同步时钟；后台防休眠锁、暂停/恢复、非阻塞停止并后台封装、完成通知点击直达文件；实时标注（`Esc`/右键退出）、点击/按键特效与状态条元数据。
- **高性能历史画廊与统一查看器**：SQLite WAL 索引、原图 LRU 缓存与后台缩略图队列；窗口尺寸位置记忆、`Ctrl+K` 命令面板与右键菜单；搜索、收藏、文件夹与拖放打开；精简图片查看工具栏（缩放/旋转/编辑/OCR/复制），导出图片/视频/GIF 联动 Windows 任务栏进度条。
- **内置图片编辑器**：查看器点击「编辑」按需进入（支持画笔、荧光笔、粗笔、箭头、矩形、椭圆、马赛克笔/框、亮度/对比/饱和/色温调色、旋转翻转与缩放），实时矢量绘制、保存/复制时由 Rust 抗锯齿合成，支持「另存为新图」与「覆盖原图」。
- **视频查看与按需内嵌编辑**：统一支持 6 种常见视频后缀（`mp4`/`m4v`/`mkv`/`mov`/`avi`/`webm`），默认原生查看/播放；点击「编辑」或按 `E` 才进入内嵌剪辑面板，支持保留一段/删除中间一段、缩略图时间轴、异步导出 MP4/GIF、进度与取消。
- **本地离线 OCR**：基于 PaddleOCR ONNX 模型 + `onnxruntime`，不联网、不上传云端。
- **主题与偏好设置**：6 套主题（紫罗兰/钴蓝/翠绿/琥珀/绯红/极简灰）四层联动（托盘/标题栏/任务栏/关联图标）；开机自启动、悬浮胶囊开关、默认帧率、系统声/麦克风开关、存储目录与文件关联等设置持久化。
- **文件关联**：图片 7 项 + 视频 6 项共 13 种后缀；通过 HKCU 注册，无需管理员权限（受 Windows `UserChoice` 限制的默认应用由系统规则决定）。

## 快速开始

1. 从 [Releases](https://github.com/Raing5Days/PixWit/releases) 下载 Windows x64 ZIP 并解压到任意目录。
2. 运行 `PixWit.exe`；程序默认托盘常驻（可在偏好设置中开启/关闭悬浮胶囊）。
3. 按当前截图快捷键（默认 `Alt+W`）开始截图，或右键托盘图标使用截图、录屏、历史画廊、偏好设置等入口。

当前为便携运行方式，不包含旧版 Qt 安装程序；旧分支的 Inno Setup 脚本已移除。

### 运行要求与本地依赖

- Windows 10 1809+ x64 / Windows 11 x64。
- **录屏封装、视频剪辑/抽帧与 GIF 导出**：需要 `ffmpeg.exe`、`ffprobe.exe`。
- **离线 OCR**：需要 `onnxruntime.dll`、PP-OCR 模型与字典文件，以及 VC++ x64 运行库。
- 上述依赖可放在程序目录或 `%LOCALAPPDATA%\PixWit`；在「偏好设置 → 运行环境与离线依赖」中可查看诊断结果与依赖目录。
- 用户数据默认位于 `%LOCALAPPDATA%\PixWit`（`settings.json`、`history.db`、截图历史、缓存与日志），可在偏好设置中修改截图目录。

## 从源码验证与打包

```powershell
Set-Location app
nsh check
nsh test
nsh run      # 仅在需要实机界面验收时使用
```

Windows Release 打包：

```powershell
Set-Location app
nsh package --target windows
```

发布整理脚本位于 `app/scripts/finalize-release.ps1`，详见 [app/README.md](app/README.md)。

签名发布也可在 GitHub Actions 中执行：先在仓库 Secrets 配置 `PIXWIT_UPDATE_SECRET_B64`（`update.secret` 原始字节的 Base64，私钥不进仓库），再在默认分支手动运行 `Release Build` 工作流并填写尚未创建的标签（如 `v2.4.0-nsh.8`）。工作流会校验版本、运行无头测试、生成签名产物并创建 Latest Release，最后核对远端 `latest.json` 与本地一致。标签必须由工作流创建，不要在运行前手动打 tag。

## 当前范围与已知限制

- 已实现录屏暂存与校验后原子落盘、自定义唯一全局截图快捷键、系统打印、调整尺寸/快速裁剪的预览后保存、旋转后复制、多段视频删减、异步波形/关键帧吸附、倍速调速、GIF 逐帧编辑、暗/浅/跟随系统主题及本地离线图像解读。透视校正已移除，部分界面尚未完整接入中英文切换。
- 截图选区菜单与查看器/编辑器 OCR 已共用同一套异步管线与结果面板：后台识别并显示进度、Markdown / 纯文本切换、原文热区多选按阅读顺序复制、重识（绕过缓存）、启发式 Markdown、基础 LaTeX、表格及图区块导出（查看器另支持导出 `.md`），复杂版面和公式的准确度仍需改进。文档化输出由 [#5](https://github.com/Raing5Days/PixWit/issues/5) 跟踪，输出质量由 [#19](https://github.com/Raing5Days/PixWit/issues/19) 跟踪，均按用户决定延期。
- 选区工具栏的「翻译」入口位于 OCR 后、录屏前，当前仅提示功能待接入并保持选区。完整链路由 [#37](https://github.com/Raing5Days/PixWit/issues/37) 跟踪，提供方与交互方案尚待明确。
- 视频打开实际不到 1 秒但仍有顿挫感，优化由 [#22](https://github.com/Raing5Days/PixWit/issues/22) 保留跟踪。内存占用与交互响应的通用优化由 [#43](https://github.com/Raing5Days/PixWit/issues/43) 汇总。
- 不包含二维码/条码扫描；不提供百度 OCR 或云端 AI 服务。
- 始终只保留一个全局捕获快捷键（默认 `Alt+W`，可在偏好设置中录制替换）；新快捷键被占用或注册失败时提示并回退 `Alt+W`。

## 贡献、反馈与上游归属

- 问题反馈与功能建议：[GitHub Issues](https://github.com/Raing5Days/PixWit/issues)
- 上游项目：[yun-cun-li/PixWit](https://github.com/yun-cun-li/PixWit)
- 本分支基于原项目的 GPL-3.0 许可继续分发；请保留原始版权与许可证文件。
