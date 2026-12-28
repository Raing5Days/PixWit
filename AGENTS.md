# PixWit Fork Workspace Invariants

- **Capture Shortcut**: There is exactly **one** global capture shortcut, default `alt+w`, configurable by the user in Preferences (`captureShortcut`). Never register a second capture hotkey unless explicitly requested. The recording-annotation `Esc` shortcut is temporary and separate, not a capture hotkey.
- **Feature Scope**: Keep local offline OCR enabled; do **not** add QR/barcode scanning; honor persistent `showFloatingCapsule`.
- **Protected Targets** (also hard-guarded by `.agents/hooks.json`):
  - The legacy closed-source `C:\Users\wty80\AppData\Local\PixWit\PixWit.exe` was uninstalled with explicit user authorization; never recreate, restore, or overwrite it. The current production installation is `C:\Users\wty80\AppData\Local\Programs\PixWit\PixWit.exe`.
  - Never revert, stage, or commit pre-existing root `.gitignore` `.openbitfun/` entries unless asked.
- **Verification**: Verify headlessly via `nsh check` & `nsh test`; reserve `nsh run` strictly for user-requested live inspection.
- **Knowledge & Constraints**: Before fixing/reviewing, search `docs/KNOWLEDGE_BASE.md` and `docs/CONSTRAINTS.md`; after a fix, add/update the matching `KB-xx`/`C-xx` entry and regression test.

## Progressive Disclosure Map
- Recurring defect patterns, root causes & prevention -> `docs/KNOWLEDGE_BASE.md`
- Non-negotiable engineering constraints & PR checklist -> `docs/CONSTRAINTS.md`
- Release workflow steps, build timing baseline & mandatory periodic release checks -> `docs/WORKFLOW_REFERENCE.md` (§2.1)
- Frontend NSH TSX windows, reactive themes, sticky notes & overlay UX -> `app/AGENTS.md`
- Rust native engine, Win32 FFI, scroll stitching, async media & associations -> `app/ext/pixwit-native/AGENTS.md`
- Visual output verification for screenshots, annotations & scroll stitching -> skill `pixwit-visual-verify`
