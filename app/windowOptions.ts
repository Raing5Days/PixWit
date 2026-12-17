import type { WindowOptions } from "nsh/desktop";

export const CAPTURE_SHORTCUTS = ["alt+w"] as const;

export const REGION_OVERLAY_WINDOW_OPTIONS: WindowOptions = {
  id: "region-selector",
  kind: "overlay",
  frame: "none",
  level: "screenSaver",
  defaultMode: "fullScreen",
  pointerEvents: "auto",
  focusable: true,
  activate: true,
  closeOnEscape: true,
};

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
    shadow: true,
    resizable: true,
    movable: true,
    focusable: true,
    activate: true,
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
