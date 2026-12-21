---
name: pixwit-visual-verify
description: >-
  Use whenever modifying or verifying PixWit image processing, freeze backdrop
  clarity, rolling long screenshots, annotation rasterization, watermarking,
  inpaint smudging, or viewer image export/cropping so the actual rendered PNG
  output, 1:1 resolution invariants, and real timing logs are verified rather
  than relying solely on synthetic unit tests.
---

# PixWit Visual & End-to-End Verification SOP

Synthetic unit tests can pass while real desktop UX fails (blurry downsampled backdrops, runaway auto-scroll timers, broken manual scroll, or slow `Window.open`). Apply these hard verification gates before reporting any visual/interactive feature as Done:

## Hard Verification Gates

1. **1:1 Resolution & Crispness Gate (Freeze / Capture / Export)**:
   - Decode the actual encoded preview/output bytes in tests and assert exact `1:1` dimensions (`out_w == src_w && out_h == src_h`) on HiDPI inputs (`>= 1920×1080`). Never accept header-only (`starts_with("data:image/...")`) checks.
2. **Real Timing Log Gate (Performance Claims)**:
   - Before claiming latency improvements (e.g., `Alt+W` startup), inspect `%LOCALAPPDATA%\PixWit\viewer_launch.log` for real millisecond breakdowns (`cap`, `jpeg`, `wins`, `freeze_ffi`, `open_win`, `first_layout`, `total`).
3. **State-Machine Termination Gate (Timers & Input Loops)**:
   - Any feature using timers or Win32 input simulation (e.g., auto-scroll / manual-scroll capture) must have tests proving failure, consecutive no-change, or `ESC` immediately stops the loop—never rely solely on pure math tests.
4. **Actual Output Image Inspection**:
   - Generate the rendered PNG artifact into `<artifact-dir>\scratch\` (never inside the repository), open it with `read_file`, and visually verify zero torn seams, zero duplicated floating buttons/footers, zero text blur, and zero black margins.
5. **Completion Evidence**
   - Verify both automated gates and real desktop behavior before marking an interactive desktop feature complete. Record the results in the corresponding GitHub Issue or PR.
