# PixWit (NSH Fork)

PixWit is a Windows screenshot, screen recording, and high-performance media viewer application. This repository is the NSH mixed-architecture fork of the GPL-3.0 upstream project: the UI is written in TSX and the native engine lives in the Rust `pixwit-native` extension. The legacy Qt6/C++ implementation has been removed from this branch.

- **Version**: `v2.1.7-nsh.1`
- **Development branch**: `perf/optimization`
- **Download (Windows x64 portable ZIP)**: [PixWit-v2.1.7-nsh.1-windows-x64.zip](https://github.com/Raing5Days/PixWit/releases/download/v2.1.7-nsh.1/PixWit-v2.1.7-nsh.1-windows-x64.zip)
- **Release notes**: [GitHub Releases](https://github.com/Raing5Days/PixWit/releases/tag/v2.1.7-nsh.1)
- **Project board**: [KANBAN.md](KANBAN.md)
- **Engineering knowledge base & constraints**: [docs/KNOWLEDGE_BASE.md](docs/KNOWLEDGE_BASE.md) (recurring defect patterns and regression guards), [docs/CONSTRAINTS.md](docs/CONSTRAINTS.md) (hard constraints and PR checklist; Chinese)
- **User guide (Chinese)**: [docs/USER_GUIDE.md](docs/USER_GUIDE.md)
- **License**: [GPL-3.0](LICENSE), retaining upstream attribution to `yun-cun-li/PixWit`

> ZIP SHA-256: `a03073451acab18277bc2cc7c78880ccd925711f1d29d7a3407d421fe243e085`

## Features

- **Fast screenshot**: one global capture shortcut (default `Alt+W`, user-recordable in Preferences with automatic fallback to `Alt+W` if registration fails); 1:1 frozen frame, DWM window snapping plus asynchronous UIA/MSAA child-control snapping, eight resize handles, and an 8x idle color picker (`C` copies HEX, `Shift+C` copies RGB).
- **In-place annotations**: rectangle, ellipse, arrow, line, brush, polyline, numbered step markers, mosaic, blur, smart redaction, custom tiled watermark, and text.
- **Scrolling capture**: manually driven vertical/horizontal two-stage stitching with `Esc` to stop.
- **Pinned notes**: 1:1 borderless always-on-top pins; wheel zoom, opacity toggle, background removal/restore, `Ctrl+X` local crop, `Esc` to close.
- **Screen recording**: current monitor, virtual desktop or screenshot selection to MP4; WGC hardware capture with GDI fallback; encoder detection (AMF/QSV/NVENC/libx264); WASAPI system audio loopback plus microphone mix with a shared QPC A/V clock; pause/resume, non-blocking stop with background finalization, live annotation (`Esc`/right-click to exit), click/key effects, and metadata in the status bar.
- **Gallery and unified viewer**: SQLite WAL index, zero-reencode original LRU cache, background thumbnails, search, favorites, folder opening and drag-and-drop; image viewer with rotation, copying, pinning, local OCR, info HUD, JPG/WebP/ICO/single-page PDF export, resize compression and quick crop.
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

- Implemented on this development branch (some items still pending live verification; see [KANBAN.md](KANBAN.md)): recording staging under `.pixwit-tmp` with validation and atomic promotion, configurable single global capture shortcut, OCR Markdown/basic LaTeX with `.md` export, system printing and preview-before-save for resize/quick crop, multi-segment cut removal/waveform + keyframe snapping/speed control, dark/light/system theme modes, partial zh-CN/en-US Preferences strings, and fully offline local image insight (dimensions/average color plus local OCR Markdown). Perspective correction has been removed. Not yet covered: frame-by-frame GIF editing, embedded image-region OCR extraction/Feishu-level layout analysis, the complete screenshot translation flow, online translation/cloud AI analysis, and full-window i18n.
- The development branch adds a Translate entry between OCR and recording in the selection toolbar. It currently shows a pending-feature notice and preserves the selection. The translation flow is tracked separately and has not been implemented.
- No QR/barcode scanning, no Baidu OCR, and no cloud AI services.
- Exactly one global capture shortcut is kept (default `Alt+W`, user-recordable in Preferences); failed registration falls back to `Alt+W`.
- Documentation site source lives in `docs/.vitepress`; see [README_WEB.md](README_WEB.md).

## Feedback and upstream attribution

- Issues: [GitHub Issues](https://github.com/Raing5Days/PixWit/issues)
- Upstream: [yun-cun-li/PixWit](https://github.com/yun-cun-li/PixWit)
- This fork remains distributed under GPL-3.0; keep the original copyright and license files.
