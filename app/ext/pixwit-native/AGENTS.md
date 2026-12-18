# PixWit Native Engine Rules (`app/ext/pixwit-native/` — Rust & Win32 FFI)

- **1:1 Freeze Clarity Invariant**: Freeze preview encoding (`encode_fast_jpeg_preview_data_url`) must preserve **strict 1:1 native physical resolution** (`out_w == src_w && out_h == src_h`). Never silently downsample the freeze backdrop (which blurs on-screen text). Unit tests must decode the encoded preview and assert exact `1:1` dimensions on HiDPI sizes (`>= 1920×1080`).
- **Measure Before Optimizing**: `.nsh` root workspaces ignore `[profile.dev]` in child crates—do not add `[profile.dev]` to `Cargo.toml`. Before optimizing `Alt+W` or any interactive latency, log and inspect real end-to-end breakdown timings (`cap`, `encode`, `wins`, `Window.open`, `first_layout`) in `%LOCALAPPDATA%\PixWit\viewer_launch.log`.
- **E2E Verification Gate (No False-Done)**: Passing pure algorithm unit tests (e.g., `stitch_vertical_rgba` on synthetic slices) does **not** prove desktop feature readiness. Features involving timers, input simulation, or live scrolling must have state-machine termination tests (failure / no-change / `ESC` stops immediately) and real desktop visual acceptance before marking `[x]` in `KANBAN.md`.
- **Rolling Long Screenshot Stitching (`scroll_capture.rs`)**:
  - Detect end-of-scroll by comparing the full central interior (`10%–90%`), never a single bottom strip.
  - Use the 2-stage matcher (64-bin texture-weighted row/column signatures + Top-K 2D full-pixel RGB verification), splice at overlap midpoint, and clamp `keep_base_rows` / `keep_base_cols` to `MAX_STITCH_DIM`.
- **Non-Blocking Media Workers (`media.rs`)**: Video preview frame extraction and timeline filmstrip extraction must run on dedicated background worker threads with latest-request-wins coalescing (`request_*_async` / `poll_*`), never synchronously on the UI thread.
- **File Associations & Gallery Safety (`assoc.rs`, `gallery.rs`)**:
  - In NSH dev-host mode (`\.nsh\` / `nsh-host.exe`), treat existing registry commands as valid only when the target filename is `pixwit.exe` and the file exists on disk.
  - Ensure `crop_image_file` always clamps `cx <= iw - 1`, `cy <= ih - 1`, and `cw/ch >= 1` so tiny images never produce zero-dimension crops.
