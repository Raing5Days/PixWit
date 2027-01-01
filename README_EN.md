# PixWit (NSH Fork)

PixWit is a Windows screenshot, screen recording, and high-performance media viewer application. This repository is the NSH mixed-architecture fork of the GPL-3.0 upstream project: the UI is written in TSX and the native engine lives in the Rust `pixwit-native` extension. The legacy Qt6/C++ implementation has been removed from this branch.

- **Version**: `v2.4.0-nsh.8`
- **Development branch**: `perf/optimization`
- **Download (Windows x64 portable ZIP)**: [PixWit-2.3.1-windows-x64.zip](https://github.com/Raing5Days/PixWit/releases/download/v2.3.1-nsh.7/PixWit-2.3.1-windows-x64.zip)
- **Release notes**: [GitHub Releases](https://github.com/Raing5Days/PixWit/releases/tag/v2.3.1-nsh.7)
- Track bugs, feature requests and optimization progress in [GitHub Issues](https://github.com/Raing5Days/PixWit/issues)
- **Engineering knowledge base & constraints**: [docs/KNOWLEDGE_BASE.md](docs/KNOWLEDGE_BASE.md) (recurring defect patterns and regression guards), [docs/CONSTRAINTS.md](docs/CONSTRAINTS.md) (hard constraints and PR checklist; Chinese)
- **User guide (Chinese)**: [docs/USER_GUIDE.md](docs/USER_GUIDE.md)
- **License**: [GPL-3.0](LICENSE), retaining upstream attribution to `yun-cun-li/PixWit`

> ZIP SHA-256: `75ab6e761472f36240df308e4c637e5ba800f5041c929c3b5a4cff694fbcfa98`

## Features

- **Fast & delayed screenshot**: one global capture shortcut (default `Alt+W`, user-recordable in Preferences with automatic fallback to `Alt+W`) plus 3s/5s delayed region/fullscreen/recording countdowns from the tray; 1:1 frozen frame, helper overlays excluded from capture (`capture: false`), DWM window snapping plus async UIA/MSAA child-control snapping, eight resize handles, 8x idle color picker, and retry-hardened single-press clipboard copy.
- **In-place annotations**: common tools (rectangle, ellipse, arrow, line, brush, mosaic, text) stay on the main bar while polyline, step markers, blur, smart redaction, and watermark live under "More"; main/sub bars and OCR panels clamp inside the taskbar-aware visible work area, with persistent color/thickness across sessions.
- **Scrolling capture**: manual wheel or Auto Scroll with in-bar vertical/horizontal switching and Finish to Pin or Copy; two-stage 2D RGB verification rejects zero/reverse-motion mismatches, horizontal auto-scroll falls back to `Shift+Wheel`, and `Esc` stops.
- **Pinned notes**: 1:1 borderless always-on-top pins with locked aspect ratio, context menu, wheel zoom, opacity toggle, background removal/restore, `Ctrl+X` local crop, `Esc` to close.
- **Screen recording**: current monitor, virtual desktop or screenshot selection to MP4; WGC hardware capture with GDI fallback; encoder detection (AMF/QSV/NVENC/libx264); WASAPI system audio loopback plus microphone mix with a shared QPC A/V clock; worker wake lock, pause/resume, non-blocking stop with clickable completion notifications, live annotation (`Esc`/right-click to exit), click/key effects, and status metadata.
- **Gallery and unified viewer**: SQLite WAL index, zero-reencode original LRU cache, background thumbnails, remembered window bounds, `Ctrl+K` command palette and context menu; simplified image toolbar (zoom/rotate/Edit/OCR/Copy) plus Windows taskbar progress for image/video/GIF exports.
- **Built-in image editor**: opened on demand from the viewer's Edit button, with pen, highlighter, marker, arrow, rectangle, ellipse, mosaic brush/box, brightness/contrast/saturation/warmth adjustments, rotate/flip and resize; vector strokes stay live on Canvas and are composited in Rust on save/copy, with Save as New and Overwrite Original modes.
- **Video viewing and on-demand inline editing**: MP4/M4V/MKV/MOV/AVI/WebM playback in the unified viewer. Press `E` or click Edit to open the embedded editor for keep-range / remove-middle-range editing, thumbnail timeline, async MP4/GIF export, progress and cancellation.
- **Offline OCR**: local PaddleOCR ONNX models with `onnxruntime`; no network or cloud upload.
- **Themes and preferences**: six themes with app/icon integration; launch at login, floating capsule toggle, default recording FPS, system/microphone audio toggles, storage directory and file associations.
- **File associations**: 13 extensions (7 image + 6 video) registered under HKCU without administrator rights, subject to Windows `UserChoice` rules for default apps.

## Quick start

1. Download the Windows x64 ZIP from [Releases](https://github.com/Raing5Days/PixWit/releases) and extract it anywhere.
2. Run `PixWit.exe`. The app stays in the system tray by default (the floating capsule can be toggled in Preferences).
3. Press the configured capture shortcut (default `Alt+W`) to capture, or use the tray menu for capture, recording, gallery, and settings.

## Requirements and local dependencies

- Windows 10 1809+ x64 or Windows 11 x64.
- **Recording finalization, video editing/probing and GIF export** require `ffmpeg.exe` and `ffprobe.exe`.
- **Offline OCR** requires `onnxruntime.dll`, PaddleOCR models/dictionary, and the VC++ x64 runtime.
- Dependencies may live next to the app or under `%LOCALAPPDATA%\PixWit`; Preferences provides a runtime/dependency diagnostic panel.
- User data defaults to `%LOCALAPPDATA%\PixWit` (`settings.json`, `history.db`, screenshot history, caches, logs) and the screenshot directory is configurable.

## Verify and package from source

```powershell
Set-Location app
nsh check
nsh test
nsh run      # only for live UI verification
```

Windows release packaging:

```powershell
Set-Location app
nsh package --target windows
```

Release finalization lives in `app/scripts/finalize-release.ps1`; see [app/README.md](app/README.md).

## Current scope

- Implemented features include validated recording staging with atomic promotion, one configurable global capture shortcut, system printing, preview-before-save for resize/quick crop, copying rotated images, multi-segment video cuts, asynchronous waveform/keyframe extraction with snapping, speed control, frame-by-frame GIF editing, dark/light/system themes and offline image insight. Perspective correction has been removed. Some windows still have incomplete Chinese/English localization.
- Selection-toolbar OCR and viewer/editor OCR now share the same async pipeline and result panel: background recognition with live progress, Markdown / plain-text switching, clickable Live Text boxes copied in reading order, re-run bypassing cache, heuristic Markdown, basic LaTeX, tables and figure-region export (the viewer also exports `.md`); complex layouts and formulas still need quality work. Document output is tracked in [#5](https://github.com/Raing5Days/PixWit/issues/5) and output quality in [#19](https://github.com/Raing5Days/PixWit/issues/19). Both are deferred at the user's request.
- The Translate entry appears between OCR and recording in the selection toolbar. It currently shows a pending-feature notice and preserves the selection. The complete flow is tracked in [#37](https://github.com/Raing5Days/PixWit/issues/37), with the provider and interaction design still to be decided.
- Opening a video takes under one second in local acceptance testing but still feels uneven. Further work remains tracked in [#22](https://github.com/Raing5Days/PixWit/issues/22). General memory and interaction-response optimization is collected in [#43](https://github.com/Raing5Days/PixWit/issues/43).
- No QR/barcode scanning, no Baidu OCR, and no cloud AI services.
- Exactly one global capture shortcut is kept (default `Alt+W`, user-recordable in Preferences); failed registration falls back to `Alt+W`.

## Feedback and upstream attribution

- Issues: [GitHub Issues](https://github.com/Raing5Days/PixWit/issues)
- Upstream: [yun-cun-li/PixWit](https://github.com/yun-cun-li/PixWit)
- This fork remains distributed under GPL-3.0; keep the original copyright and license files.
