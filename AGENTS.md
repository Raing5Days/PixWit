# PixWit Fork Workspace Rules

- **Capture Shortcut**: Use `alt+w` as the **sole** global capture shortcut (`CAPTURE_SHORTCUTS = ["alt+w"]`). Do not register `F1`, `Alt+A`, or extra capture hotkeys unless explicitly requested.
- **UX Baseline**: Preserve the Snipaste-style single-stage in-place overlay workflow (`App.tsx` + `selectionGeometry.ts` + `windowOptions.ts`): clean idle freeze, hover DWM window snap, 8-handle adjust, in-place annotation, sticky note detachment, and right-click/ESC step-back.
- **Sticky Note UX**: Sticky notes (`StickyNoteView`) must support mouse-wheel proportional window resizing (`setBounds({ size })` with `objectFit: "fill"`), drag-to-move with zero black margins, and double-click (plus `ESC`) to close (`maximizable: false`).
- **In-App Dark UI & Feature Scope**: Use custom in-app Obsidian Glass dialogs (such as `FolderPickerWindow.tsx`) instead of WinForms dialogs; honor the persistent `showFloatingCapsule` preference; keep local offline OCR enabled and do **not** add QR/barcode scanning.
- **Protected Files**:
  - Never delete or overwrite the closed-source target binary at `C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`.
  - Never revert or commit the user's pre-existing `.gitignore` `.openbitfun/` entries unless asked.
