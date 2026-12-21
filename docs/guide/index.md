---
title: 使用手册
description: PixWit v2.1.7-nsh.2 使用手册导航与快速上手
---

# 使用手册

本手册适用于 **PixWit `v2.1.7-nsh.2`**（Windows 10 1809+ x64 / Windows 11 x64）。PixWit 使用 NSH 界面与 Rust 原生引擎，提供 `Alt+W` 截图、滚动长截图、贴图、WGC/WASAPI 录屏、高性能历史画廊、统一图片/视频查看器与本地离线 OCR。

## 30 秒上手

1. 从 [下载页](/download) 获取 Windows x64 便携 ZIP，解压后运行 `PixWit.exe`。
2. 程序驻留系统托盘；按当前全局截图快捷键（默认 **`Alt+W`**）或在托盘右键选择「区域截图」。
3. 拖动选区并使用工具栏完成标注、OCR、录屏或贴图；`Enter` / `Ctrl+C` 复制完成，`Esc` / 右键逐级退出。
4. 托盘菜单还提供全屏截图、剪贴板贴图、当前显示器/虚拟桌面录屏、历史画廊/媒体查看器与偏好设置。
5. 首次使用建议打开「偏好设置」，选择主题、检查「运行环境与离线依赖」，并按需应用文件关联。

## 功能导航

| 功能 | 入口 | 详细说明 |
| --- | --- | --- |
| 截图、标注、拾色、滚动长截图、贴图 | `Alt+W` / 托盘 | [截图与贴图](/guide/screenshot) |
| 历史画廊、搜索、收藏与统一查看器 | 托盘「历史画廊 / 媒体查看器」 | [历史画廊与查看器](/guide/screenshot-hist) |
| WGC 硬件捕获 + WASAPI 混音录屏 | 托盘 / 截图选区工具栏 | [录屏](/guide/recording) |
| 图片查看、导出、尺寸压缩与快速裁剪 | 画廊 / 拖放打开 | [图片查看与快编](/guide/image) |
| 视频原生播放与按需内嵌剪辑 | 画廊 / 拖放视频文件 | [视频查看与剪辑](/guide/video) |
| 本地离线 OCR | 截图工具栏 / 图片查看器 | [离线 OCR](/guide/ocr) |

## 核心约定

- **唯一全局捕获快捷键**：默认 `Alt+W`，可在偏好设置中录制替换（始终仅保留一个全局捕获键）；录屏实时标注仅在标注模式临时注册 `Esc`/右键退出。
- **图片/视频统一查看**：打开媒体默认查看或原生播放，不自动启动编辑器；点击「编辑」或按 `E` 才进入剪辑。
- **文件关联**：图片 7 项 + 视频 6 项共 13 种后缀，写入 HKCU，无需管理员权限。
- **本地离线优先**：OCR 不联网；不包含二维码/条码扫描和云端 AI 服务。
- **当前未覆盖**：GIF 逐帧编辑、OCR 内嵌图片提取与类飞书版面分析、完整翻译链路/在线多语言翻译、云端 AI 解读与全窗口完整 i18n。其余本批新增能力（原子录屏、自定义快捷键、OCR Markdown/基础 LaTeX、系统打印与预览后保存、多段删减/波形关键帧/倍速、明暗主题与本地离线图像解读）已实现，部分尚待实机验收，状态以 [KANBAN.md](https://github.com/Raing5Days/PixWit/blob/perf/optimization/KANBAN.md) 或 GitHub Issues 为准。

## 进一步阅读

- [安装与运行](/guide/installation)
- [快捷键总表](/guide/shortcuts)
- [使用技巧](/guide/tips)
- [常见问题](/guide/faq)
- 仓库完整手册与项目看板：[USER_GUIDE.md](https://github.com/Raing5Days/PixWit/blob/perf/optimization/docs/USER_GUIDE.md)、[KANBAN.md](https://github.com/Raing5Days/PixWit/blob/perf/optimization/KANBAN.md)
