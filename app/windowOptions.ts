import type { WindowOptions } from "nsh/desktop";

import { t } from "./i18n";

export const CAPTURE_SHORTCUTS = ["alt+w"] as const;

/** Resolves the single active global capture hotkey list. PixWit registers at
 * most one capture shortcut; user preferences may replace the default Alt+W. */
export function resolveCaptureShortcutList(activeShortcut: string): readonly string[] {
  const normalized = activeShortcut.trim().toLowerCase();
  return [normalized || CAPTURE_SHORTCUTS[0]];
}

export function createRegionOverlayWindowOptions(
  originX: number,
  originY: number,
  width: number,
  height: number,
  displayId?: string,
): WindowOptions {
  const trimmedDisplay = displayId?.trim();
  return {
    id: "region-selector",
    kind: "overlay",
    frame: "none",
    level: "screenSaver",
    defaultMode: "fullScreen",
    ...(trimmedDisplay ? { display: trimmedDisplay } : {}),
    transparent: true,
    backdrop: "none",
    shadow: false,
    resizable: false,
    movable: false,
    pointerEvents: "auto",
    focusable: true,
    activate: true,
    closeOnEscape: true,
    defaultPosition: {
      x: Math.round(originX),
      y: Math.round(originY),
    },
    defaultSize: {
      width: Math.max(320, Math.round(width)),
      height: Math.max(200, Math.round(height)),
    },
  };
}

export const REGION_OVERLAY_WINDOW_OPTIONS: WindowOptions = createRegionOverlayWindowOptions(0, 0, 1920, 1080);

export function createMainCapsuleWindowOptions(pos: { x: number; y: number }): WindowOptions {
  return {
    id: "main",
    title: t("window.main"),
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    capture: false,
    resizable: false,
    movable: true,
    defaultSize: { width: 48, height: 92 },
    defaultPosition: pos,
  };
}

export function createStickyWindowOptions(
  x: number,
  y: number,
  width: number,
  height: number,
): WindowOptions {
  const ratio = width > 0 && height > 0 ? Number((width / height).toFixed(4)) : null;
  return {
    id: "sticky-note",
    title: t("window.sticker"),
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    aspectRatio: ratio,
    resizable: true,
    movable: true,
    maximizable: false,
    focusable: true,
    activate: true,
    closeOnEscape: true,
    defaultSize: {
      width: Math.max(80, Math.round(width)),
      height: Math.max(60, Math.round(height)),
    },
    defaultPosition: {
      x: Math.round(x),
      y: Math.round(y),
    },
  };
}

export function createEditWindowOptions(
  width: number,
  height: number,
  targetX: number,
  targetY: number,
): WindowOptions {
  const w = Math.max(440, Math.min(1280, width > 0 ? width + 16 : 640));
  const h = Math.max(180, Math.min(760, height > 0 ? height + 16 : 400)) + 54;
  const pos = targetX >= 0 && targetY >= 0 ? { x: targetX, y: targetY } : ("center" as const);

  return {
    id: "edit-window",
    title: t("window.edit"),
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    shadow: true,
    backdrop: "hud",
    resizable: false,
    movable: true,
    focusable: true,
    activate: true,
    closeOnEscape: true,
    defaultSize: { width: w, height: h },
    defaultPosition: pos,
  };
}

export function createViewerWindowOptions(): WindowOptions {
  return {
    id: "gallery-viewer",
    title: t("window.viewer"),
    kind: "normal",
    frame: "none",
    level: "normal",
    transparent: true,
    backdrop: "none",
    shadow: false,
    resizable: true,
    movable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
    focusable: true,
    activate: true,
    closeOnEscape: false,
    restoreBounds: true,
    defaultSize: { width: 1080, height: 720 },
    minSize: { width: 820, height: 600 },
    defaultPosition: "center",
  };
}

export function createRecordingBarWindowOptions(): WindowOptions {
  return {
    id: "recording-bar",
    title: t("window.recordingBar"),
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    capture: false,
    resizable: false,
    movable: true,
    focusable: true,
    activate: false,
    defaultSize: { width: 430, height: 44 },
    defaultPosition: { x: 520, y: 18 },
  };
}

/** Blinking recording frame placed `pad` points outside the captured rect so
 * the border never appears inside recorded frames (WGC/GDI capture the region). */
export function createRecordingFrameWindowOptions(
  x: number,
  y: number,
  width: number,
  height: number,
): WindowOptions {
  const pad = 5;
  return {
    id: "recording-frame",
    title: t("window.recordingFrame"),
    kind: "overlay",
    frame: "none",
    level: "screenSaver",
    transparent: true,
    backdrop: "none",
    shadow: false,
    resizable: false,
    movable: false,
    focusable: false,
    activate: false,
    pointerEvents: "none",
    closeOnEscape: false,
    defaultPosition: { x: Math.round(x - pad), y: Math.round(y - pad) },
    defaultSize: {
      width: Math.max(48, Math.round(width + pad * 2)),
      height: Math.max(48, Math.round(height + pad * 2)),
    },
  };
}

/** Transparent annotation overlay exactly over the recorded region. Starts
 * click-through (`pointerEvents: "none"`) and is switched to `"auto"` while
 * realtime annotation mode is active. */
export function createRecordingAnnotationWindowOptions(
  x: number,
  y: number,
  width: number,
  height: number,
): WindowOptions {
  return {
    id: "recording-annot",
    title: t("window.recordingAnnot"),
    kind: "overlay",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    resizable: false,
    movable: false,
    focusable: false,
    activate: false,
    pointerEvents: "none",
    closeOnEscape: false,
    defaultPosition: { x: Math.round(x), y: Math.round(y) },
    defaultSize: {
      width: Math.max(32, Math.round(width)),
      height: Math.max(32, Math.round(height)),
    },
  };
}

export function createScrollCaptureBarWindowOptions(pos?: { x: number; y: number }): WindowOptions {
  return {
    id: "scroll-bar",
    title: t("window.scrollBar"),
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    capture: false,
    resizable: false,
    movable: true,
    focusable: true,
    activate: false,
    closeOnEscape: false,
    defaultSize: { width: 604, height: 58 },
    defaultPosition: pos ?? { x: 380, y: 20 },
  };
}

export function createScrollFrameOverlayWindowOptions(
  x: number,
  y: number,
  width: number,
  height: number,
): WindowOptions {
  const pad = 6;
  return {
    id: "scroll-frame",
    title: t("window.scrollFrame"),
    kind: "overlay",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    capture: false,
    resizable: false,
    movable: false,
    focusable: false,
    activate: false,
    pointerEvents: "none",
    closeOnEscape: false,
    defaultPosition: { x: Math.round(x - pad), y: Math.round(y - pad) },
    defaultSize: { width: Math.max(48, Math.round(width + pad * 2)), height: Math.max(48, Math.round(height + pad * 2)) },
  };
}

export function createSettingsWindowOptions(): WindowOptions {
  return {
    id: "settings-window",
    title: t("window.settings"),
    kind: "normal",
    frame: "none",
    level: "normal",
    transparent: true,
    backdrop: "none",
    shadow: false,
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    closable: true,
    focusable: true,
    activate: true,
    // SettingsWindow consumes Esc in layers (recording cancels first; normal state closes).
    closeOnEscape: false,
    restoreBounds: true,
    defaultSize: { width: 560, height: 640 },
    minSize: { width: 520, height: 540 },
    defaultPosition: "center",
  };
}

export function createDelayedCaptureCountdownWindowOptions(): WindowOptions {
  return {
    id: "delay-countdown",
    title: t("window.main"),
    kind: "overlay",
    frame: "none",
    level: "screenSaver",
    transparent: true,
    backdrop: "none",
    shadow: false,
    capture: false,
    resizable: false,
    movable: false,
    focusable: true,
    activate: true,
    closeOnEscape: false,
    defaultSize: { width: 230, height: 152 },
    defaultPosition: "center",
  };
}

export function createFolderPickerWindowOptions(): WindowOptions {
  return {
    id: "folder-picker",
    title: t("window.folderPicker"),
    kind: "dialog",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    resizable: false,
    movable: true,
    focusable: true,
    activate: true,
    closeOnEscape: true,
    defaultSize: { width: 560, height: 420 },
    defaultPosition: "center",
  };
}

export function createVideoPickerWindowOptions(): WindowOptions {
  return {
    id: "video-picker",
    title: t("window.videoPicker"),
    kind: "dialog",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    resizable: false,
    movable: true,
    focusable: true,
    activate: true,
    closeOnEscape: true,
    defaultSize: { width: 700, height: 480 },
    defaultPosition: "center",
  };
}
