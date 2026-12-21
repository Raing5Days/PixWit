---
title: 下载
description: 下载 PixWit v2.1.7-nsh.2 Windows x64 便携包
---

# 下载 PixWit

当前正式版本为 **v2.1.7-nsh.2**，提供 Windows x64 便携 ZIP 包，解压即可运行。

<Download />

## 系统要求

- Windows 10 1809 及以上 x64，或 Windows 11 x64。
- 需要可用的显卡驱动与系统媒体组件；录屏会优先尝试 WGC 硬件捕获与硬件编码，失败时自动回退到 GDI / 软件编码。

## 第一次运行

1. 解压 ZIP 到任意目录（不要直接在压缩包内运行）。
2. 双击 `PixWit.exe`。程序默认驻留系统托盘。
3. 按当前截图快捷键（默认 `Alt+W`）开始截图，或右键托盘图标使用截图、录屏、历史画廊与偏好设置。
4. 在「偏好设置」中按需开启开机自启动、关闭/显示悬浮胶囊、选择主题与设置文件关联。

## 本地依赖

程序本体不捆绑 FFmpeg 与 OCR 模型，相关功能依赖以下本地文件（可放在程序目录或 `%LOCALAPPDATA%\PixWit`）：

| 功能 | 依赖 |
| --- | --- |
| 录屏封装、视频剪辑/抽帧、GIF 导出 | `ffmpeg.exe`、`ffprobe.exe` |
| 本地离线 OCR | `onnxruntime.dll`、PP-OCR 模型与字典、VC++ x64 运行库 |

在「偏好设置 → 运行环境与离线依赖」中可以查看缺项、打开依赖目录；详见 [安装与运行](/guide/installation)。

## 校验下载

Release 页面附带 ZIP 的 SHA-256。可在 PowerShell 中核对：

```powershell
Get-FileHash .\PixWit-v2.1.7-nsh.2-windows-x64.zip -Algorithm SHA256
```

本版本校验值：`374cacfde82c93a3159d69829995177a11a748aff136245da297759a37df5baf`。

- [查看 GitHub Release](https://github.com/Raing5Days/PixWit/releases/tag/v2.1.7-nsh.2)
- [全部历史版本](https://github.com/Raing5Days/PixWit/releases)
