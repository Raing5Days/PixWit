---
title: 安装与运行
description: PixWit 下载、解压运行、本地依赖与数据目录
---

# 安装与运行

## 下载与启动

1. 打开 [下载页](/download)，在 Release 页面下载 `PixWit-v2.1.7-nsh.2-windows-x64.zip`。
2. 解压到普通目录（不要直接在 ZIP 内运行）。
3. 双击 `PixWit.exe`。程序启动后驻留系统托盘，默认不显示主窗口。
4. 按当前截图快捷键（默认 `Alt+W`）截图，或右键托盘图标使用截图、录屏、历史画廊、偏好设置等功能。

当前版本为便携运行方式，不包含旧版 Qt 安装程序；旧分支的 Qt/CMake/Inno Setup 脚本已从仓库移除。

## 系统要求

- Windows 10 1809 及以上 x64，或 Windows 11 x64。
- 需要系统媒体组件与可用的显卡驱动；录屏优先使用 WGC 硬件捕获与可用硬件编码器（AMF/QSV/NVENC），失败时回退 GDI / `libx264`。

## 本地依赖

应用本体不捆绑 FFmpeg 与 OCR 模型。以下文件可放在程序目录或 `%LOCALAPPDATA%\PixWit`：

| 功能 | 需要的文件 |
| --- | --- |
| 录屏封装、视频剪辑/抽帧、GIF 导出 | `ffmpeg.exe`、`ffprobe.exe` |
| 本地离线 OCR | `onnxruntime.dll`、PP-OCR 模型与字典文件、VC++ x64 运行库 |

打开「偏好设置 → 运行环境与离线依赖」可查看诊断结果、缺项并打开依赖目录。缺项时对应功能会给出提示，不影响其他功能启动。

## 首次配置建议

- **主题**：在偏好设置选择紫罗兰、钴蓝、翠绿、琥珀、绯红或极简灰；主题会联动托盘/标题栏/任务栏/关联图标配色。
- **开机自启动**：按需开启，登录后托盘常驻。
- **悬浮胶囊**：设置项 `showFloatingCapsule` 持久化控制；关闭后仍可从托盘菜单「显示悬浮胶囊」恢复。
- **录屏偏好**：选择默认帧率（15/24/30/60），按需开启「录制系统声」「录制麦克风」。
- **存储目录**：查看或修改默认图片历史目录；录屏默认输出到 `%USERPROFILE%\Videos\PixWit`。
- **文件关联**：按图片/视频分组管理 13 种后缀，详见 [文件关联](/guide/faq#文件关联)。

## 数据目录

| 内容 | 默认位置 |
| --- | --- |
| 偏好设置、索引、缓存、日志 | `%LOCALAPPDATA%\PixWit` |
| 截图历史 | `%LOCALAPPDATA%\PixWit\ScreenshotHistory`（可在设置修改） |
| 录屏输出 | `%USERPROFILE%\Videos\PixWit` |
| 依赖与模型（可选放置） | 程序目录或 `%LOCALAPPDATA%\PixWit` |

升级到新版本时替换程序文件即可保留用户数据。清理缩略图缓存可删除 `thumb_cache`，请保留 `settings.json`、`history.db` 与本地依赖模型。

## 更新与校验

- 新版本从 [GitHub Releases](https://github.com/Raing5Days/PixWit/releases) 获取；本版本 ZIP SHA-256 为 `374cacfde82c93a3159d69829995177a11a748aff136245da297759a37df5baf`。
- 可用 PowerShell 校验：
  ```powershell
  Get-FileHash .\PixWit-v2.1.7-nsh.2-windows-x64.zip -Algorithm SHA256
  ```
- 本分支不兼容旧版 Qt/闭源安装目录结构；如系统里残留旧关联路径，请在「偏好设置 → 文件关联」重新应用并刷新。
