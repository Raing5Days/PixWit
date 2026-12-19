import type { WindowOptions } from "nsh/desktop";

export const CAPTURE_SHORTCUTS = ["alt+w"] as const;

export function createRegionOverlayWindowOptions(
  originX: number,
  originY: number,
  width: number,
  height: number,
): WindowOptions {
  return {
    id: "region-selector",
    kind: "overlay",
    frame: "none",
    level: "screenSaver",
    defaultMode: "fullScreen",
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
    title: "PixWit",
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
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
  return {
    id: "sticky-note",
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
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
    title: "PixWit · 媒体查看器与历史画廊",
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
    defaultSize: { width: 1080, height: 720 },
    minSize: { width: 820, height: 600 },
    defaultPosition: "center",
  };
}

export function createRecordingBarWindowOptions(): WindowOptions {
  return {
    id: "recording-bar",
    title: "PixWit · 正在录屏",
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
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
    title: "PixWit · 录制范围框",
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
    title: "PixWit · 录制实时标注",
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
    title: "PixWit · 长截图控制条",
    kind: "panel",
    frame: "none",
    level: "floating",
    transparent: true,
    backdrop: "none",
    shadow: false,
    resizable: false,
    movable: true,
    focusable: true,
    activate: false,
    closeOnEscape: false,
    defaultSize: { width: 568, height: 58 },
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
    title: "PixWit · 长截图范围框",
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
    defaultPosition: { x: Math.round(x - pad), y: Math.round(y - pad) },
    defaultSize: { width: Math.max(48, Math.round(width + pad * 2)), height: Math.max(48, Math.round(height + pad * 2)) },
  };
}

export function createSettingsWindowOptions(): WindowOptions {
  return {
    id: "settings-window",
    title: "PixWit · 偏好设置",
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
    defaultSize: { width: 560, height: 640 },
    minSize: { width: 520, height: 540 },
    defaultPosition: "center",
  };
}

export function createFolderPickerWindowOptions(): WindowOptions {
  return {
    id: "folder-picker",
    title: "选择文件夹",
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
    title: "选择视频文件",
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
