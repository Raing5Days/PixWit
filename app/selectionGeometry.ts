import { extractMediaPathFromArgs } from "./mediaKinds";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type HandleKind = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export type DragMode = "none" | "new" | "move" | HandleKind | "annotate";

export interface DetectedWindow {
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  hwnd?: number;
}

export interface UiControlProbe {
  hwnd?: number;
  title?: string;
  controlType: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  source?: string;
}

export interface UiControlHover {
  rect: Rect;
  controlType: string;
  name: string;
  source: string;
}

export interface HandlePoint {
  kind: HandleKind;
  x: number;
  y: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function clampRectToBounds(r: Rect, maxW: number, maxH: number, minSize = 16): Rect {
  const safeMaxW = Math.max(minSize, maxW);
  const safeMaxH = Math.max(minSize, maxH);
  const w = clamp(r.w, minSize, safeMaxW);
  const h = clamp(r.h, minSize, safeMaxH);
  const x = clamp(r.x, 0, safeMaxW - w);
  const y = clamp(r.y, 0, safeMaxH - h);
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

export function getSelectionHandles(r: Rect): HandlePoint[] {
  const midX = r.x + r.w * 0.5;
  const midY = r.y + r.h * 0.5;
  const right = r.x + r.w;
  const bottom = r.y + r.h;
  return [
    { kind: "nw", x: r.x, y: r.y },
    { kind: "n", x: midX, y: r.y },
    { kind: "ne", x: right, y: r.y },
    { kind: "e", x: right, y: midY },
    { kind: "se", x: right, y: bottom },
    { kind: "s", x: midX, y: bottom },
    { kind: "sw", x: r.x, y: bottom },
    { kind: "w", x: r.x, y: midY },
  ];
}

export function hitTestSelection(
  px: number,
  py: number,
  r: Rect,
  handleRadius = 10,
): Exclude<DragMode, "none" | "annotate"> {
  if (r.w <= 0 || r.h <= 0) {
    return "new";
  }

  for (const h of getSelectionHandles(r)) {
    if (Math.abs(px - h.x) <= handleRadius && Math.abs(py - h.y) <= handleRadius) {
      return h.kind;
    }
  }

  if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) {
    return "move";
  }

  return "new";
}

export function applySelectionDrag(
  mode: DragMode,
  startRect: Rect,
  originX: number,
  originY: number,
  curX: number,
  curY: number,
  maxW: number,
  maxH: number,
  minSize = 16,
): Rect {
  const clampedCurX = clamp(curX, 0, maxW);
  const clampedCurY = clamp(curY, 0, maxH);
  const clampedOriginX = clamp(originX, 0, maxW);
  const clampedOriginY = clamp(originY, 0, maxH);

  if (mode === "new") {
    const x = Math.min(clampedOriginX, clampedCurX);
    const y = Math.min(clampedOriginY, clampedCurY);
    const w = Math.max(1, Math.abs(clampedCurX - clampedOriginX));
    const h = Math.max(1, Math.abs(clampedCurY - clampedOriginY));
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
  }

  if (mode === "move") {
    const dx = clampedCurX - clampedOriginX;
    const dy = clampedCurY - clampedOriginY;
    return clampRectToBounds(
      {
        x: startRect.x + dx,
        y: startRect.y + dy,
        w: startRect.w,
        h: startRect.h,
      },
      maxW,
      maxH,
      minSize,
    );
  }

  let left = startRect.x;
  let top = startRect.y;
  let right = startRect.x + startRect.w;
  let bottom = startRect.y + startRect.h;

  if (mode === "nw" || mode === "w" || mode === "sw") {
    left = clamp(clampedCurX, 0, right - minSize);
  }
  if (mode === "ne" || mode === "e" || mode === "se") {
    right = clamp(clampedCurX, left + minSize, maxW);
  }
  if (mode === "nw" || mode === "n" || mode === "ne") {
    top = clamp(clampedCurY, 0, bottom - minSize);
  }
  if (mode === "sw" || mode === "s" || mode === "se") {
    bottom = clamp(clampedCurY, top + minSize, maxH);
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    w: Math.round(Math.max(minSize, right - left)),
    h: Math.round(Math.max(minSize, bottom - top)),
  };
}

export interface ViewportSize {
  width: number;
  height: number;
}

/**
 * The area the overlay's floating bars are allowed to live in: the root view
 * size the layout reported, capped by the logical bounds of the monitor the
 * freeze came from. Neither source alone is safe — before the first layout
 * pass (or when a platform opens the overlay window larger than its monitor)
 * the measured size is a placeholder such as 1920×1080, and trusting it places
 * the toolbar off screen on smaller/scaled displays (e.g. 2560×1600 @200% ⇒
 * 1280×800 points). Missing/zero sides fall back to the other source, and a
 * total miss keeps a 1×1 box so the caller still clamps to its own margins.
 */
export function resolveOverlayViewport(measured: ViewportSize, monitor: ViewportSize): ViewportSize {
  const pick = (a: number, b: number): number => {
    const validA = Number.isFinite(a) && a > 0 ? a : 0;
    const validB = Number.isFinite(b) && b > 0 ? b : 0;
    if (validA > 0 && validB > 0) {
      return Math.min(validA, validB);
    }
    return validA > 0 ? validA : validB > 0 ? validB : 1;
  };
  return {
    width: pick(measured.width, monitor.width),
    height: pick(measured.height, monitor.height),
  };
}

export function computeFloatingBarLayout(
  r: Rect,
  maxW: number,
  maxH: number,
  mainBarW: number,
  mainBarH: number,
  subBarW: number,
  subBarH: number,
  showSubBar: boolean,
): { mainLeft: number; mainTop: number; subLeft: number; subTop: number } {
  const margin = 8;
  const gap = 6;
  const safeMaxW = Math.max(margin * 2 + 1, maxW);
  const safeMaxH = Math.max(margin * 2 + 1, maxH);
  const effMainW = Math.min(Math.max(1, mainBarW), Math.max(1, safeMaxW - margin * 2));
  const effMainH = Math.min(Math.max(1, mainBarH), Math.max(1, safeMaxH - margin * 2));
  const effSubW = Math.min(Math.max(1, subBarW), Math.max(1, safeMaxW - margin * 2));
  const effSubH = Math.min(Math.max(1, subBarH), Math.max(1, safeMaxH - margin * 2));

  const mainLeft = Math.round(clamp(r.x + r.w - effMainW, margin, Math.max(margin, safeMaxW - effMainW - margin)));
  const subLeft = Math.round(clamp(r.x + r.w - effSubW, margin, Math.max(margin, safeMaxW - effSubW - margin)));

  const maxMainTop = Math.max(margin, safeMaxH - effMainH - margin);
  const maxSubTop = Math.max(margin, safeMaxH - effSubH - margin);

  let mainTop: number;
  const belowMainTop = r.y + r.h + 8;
  const aboveMainTop = r.y - effMainH - 8;

  if (belowMainTop >= margin && belowMainTop + effMainH <= safeMaxH - margin) {
    mainTop = belowMainTop;
  } else if (aboveMainTop >= margin && aboveMainTop + effMainH <= safeMaxH - margin) {
    mainTop = aboveMainTop;
  } else {
    mainTop = clamp(r.y + r.h - effMainH - 12, margin, Math.max(margin, safeMaxH - effMainH - 12));
  }
  mainTop = Math.round(clamp(mainTop, margin, maxMainTop));

  const belowSubTop = mainTop + effMainH + gap;
  const aboveSubTop = mainTop - effSubH - gap;
  const placedAboveOrInside = mainTop < r.y || mainTop + effMainH <= r.y + r.h;

  let subTop: number;
  if (placedAboveOrInside) {
    if (aboveSubTop >= margin) {
      subTop = aboveSubTop;
    } else if (belowSubTop + effSubH <= safeMaxH - margin) {
      subTop = belowSubTop;
    } else {
      subTop = margin;
    }
  } else if (belowSubTop + effSubH <= safeMaxH - margin) {
    subTop = belowSubTop;
  } else if (aboveSubTop >= margin) {
    subTop = aboveSubTop;
  } else {
    subTop = maxSubTop;
  }
  subTop = Math.round(clamp(subTop, margin, maxSubTop));

  return {
    mainLeft,
    mainTop,
    subLeft,
    subTop,
  };
}

export function computeScrollBarPosition(
  logicalBox: Rect,
  visibleBounds: { origin: { x: number; y: number }; size: { width: number; height: number } },
  barW: number,
  barH: number,
): { x: number; y: number } {
  const margin = 12;
  const minX = visibleBounds.origin.x + margin;
  const maxX = Math.max(minX, visibleBounds.origin.x + visibleBounds.size.width - barW - margin);
  const minY = visibleBounds.origin.y + margin;
  const maxY = Math.max(minY, visibleBounds.origin.y + visibleBounds.size.height - barH - margin);

  const barX = Math.round(clamp(logicalBox.x + (logicalBox.w - barW) / 2, minX, maxX));
  const belowY = Math.round(logicalBox.y + logicalBox.h + 14);
  const aboveY = Math.round(logicalBox.y - barH - 14);

  let barY: number;
  if (belowY >= minY && belowY <= maxY) {
    barY = belowY;
  } else if (aboveY >= minY && aboveY <= maxY) {
    barY = aboveY;
  } else {
    barY = clamp(aboveY, minY, maxY);
  }

  return { x: barX, y: Math.round(clamp(barY, minY, maxY)) };
}

export function findWindowRectAtPoint(
  windows: ReadonlyArray<DetectedWindow>,
  px: number,
  py: number,
  frozenOriginX: number,
  frozenOriginY: number,
  overlayW: number,
  overlayH: number,
  frozenW: number,
  frozenH: number,
): Rect | null {
  if (overlayW <= 0 || overlayH <= 0) {
    return null;
  }
  const scaleX = frozenW > 0 ? overlayW / frozenW : 1;
  const scaleY = frozenH > 0 ? overlayH / frozenH : 1;
  const overlayArea = overlayW * overlayH;

  for (const win of windows) {
    if (win.title === "PixWit") {
      continue;
    }
    const rawX = (win.x - frozenOriginX) * scaleX;
    const rawY = (win.y - frozenOriginY) * scaleY;
    const rawRight = rawX + win.width * scaleX;
    const rawBottom = rawY + win.height * scaleY;

    const x = clamp(rawX, 0, overlayW);
    const y = clamp(rawY, 0, overlayH);
    const right = clamp(rawRight, 0, overlayW);
    const bottom = clamp(rawBottom, 0, overlayH);
    const w = right - x;
    const h = bottom - y;

    if (w < 40 || h < 40) {
      continue;
    }
    if (w * h >= overlayArea * 0.98) {
      continue;
    }
    if (px >= x && px <= right && py >= y && py <= bottom) {
      return {
        x: Math.round(x),
        y: Math.round(y),
        w: Math.round(w),
        h: Math.round(h),
      };
    }
  }

  return null;
}

export function findDetectedWindowAtPoint(
  windows: ReadonlyArray<DetectedWindow>,
  px: number,
  py: number,
  frozenOriginX: number,
  frozenOriginY: number,
  overlayW: number,
  overlayH: number,
  frozenW: number,
  frozenH: number,
): DetectedWindow | null {
  if (overlayW <= 0 || overlayH <= 0) {
    return null;
  }
  const scaleX = frozenW > 0 ? overlayW / frozenW : 1;
  const scaleY = frozenH > 0 ? overlayH / frozenH : 1;
  const overlayArea = overlayW * overlayH;

  for (const win of windows) {
    if (win.title === "PixWit") {
      continue;
    }
    const rawX = (win.x - frozenOriginX) * scaleX;
    const rawY = (win.y - frozenOriginY) * scaleY;
    const rawRight = rawX + win.width * scaleX;
    const rawBottom = rawY + win.height * scaleY;

    const x = clamp(rawX, 0, overlayW);
    const y = clamp(rawY, 0, overlayH);
    const right = clamp(rawRight, 0, overlayW);
    const bottom = clamp(rawBottom, 0, overlayH);
    const w = right - x;
    const h = bottom - y;

    if (w < 40 || h < 40) {
      continue;
    }
    if (w * h >= overlayArea * 0.98) {
      continue;
    }
    if (px >= x && px <= right && py >= y && py <= bottom) {
      return win;
    }
  }

  return null;
}

function isRectInsideRect(inner: Rect, outer: Rect, tolerance: number): boolean {
  return (
    inner.x >= outer.x - tolerance &&
    inner.y >= outer.y - tolerance &&
    inner.x + inner.w <= outer.x + outer.w + tolerance &&
    inner.y + inner.h <= outer.y + outer.h + tolerance
  );
}

export function pickControlHoverRect(
  controls: ReadonlyArray<UiControlProbe>,
  windowRect: Rect | null,
  frozenOriginX: number,
  frozenOriginY: number,
  overlayW: number,
  overlayH: number,
  frozenW: number,
  frozenH: number,
): UiControlHover | null {
  if (!windowRect || overlayW <= 0 || overlayH <= 0) {
    return null;
  }
  const scaleX = frozenW > 0 ? overlayW / frozenW : 1;
  const scaleY = frozenH > 0 ? overlayH / frozenH : 1;
  const windowArea = windowRect.w * windowRect.h;
  let best: UiControlHover | null = null;
  let bestArea = Number.POSITIVE_INFINITY;

  for (const ctrl of controls) {
    if (!ctrl || ctrl.source === "hwnd") {
      continue;
    }
    if (
      !Number.isFinite(ctrl.x) ||
      !Number.isFinite(ctrl.y) ||
      !Number.isFinite(ctrl.width) ||
      !Number.isFinite(ctrl.height) ||
      ctrl.width <= 0 ||
      ctrl.height <= 0
    ) {
      continue;
    }
    const rawX = (ctrl.x - frozenOriginX) * scaleX;
    const rawY = (ctrl.y - frozenOriginY) * scaleY;
    const x = clamp(rawX, 0, overlayW);
    const y = clamp(rawY, 0, overlayH);
    const right = clamp(rawX + ctrl.width * scaleX, 0, overlayW);
    const bottom = clamp(rawY + ctrl.height * scaleY, 0, overlayH);
    const w = right - x;
    const h = bottom - y;
    if (w < 20 || h < 14) {
      continue;
    }
    const rect: Rect = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
    if (rect.w < 20 || rect.h < 14) {
      continue;
    }
    if (!isRectInsideRect(rect, windowRect, 4)) {
      continue;
    }
    const area = rect.w * rect.h;
    if (area >= windowArea * 0.96) {
      continue;
    }
    if (area >= bestArea) {
      continue;
    }
    bestArea = area;
    best = {
      rect,
      controlType: (ctrl.controlType || "控件").trim() || "控件",
      name: (ctrl.name || "").trim(),
      source: (ctrl.source || "uia").trim() || "uia",
    };
  }
  return best;
}

export function formatControlLabel(controlType: string, name: string, maxChars = 24): string {
  const kind = controlType.trim() || "控件";
  const label = name.trim().replace(/\s+/g, " ");
  if (!label) {
    return kind.length > maxChars ? `${kind.slice(0, Math.max(1, maxChars - 1))}…` : kind;
  }
  const combined = `${kind} · ${label}`;
  if (combined.length <= maxChars) {
    return combined;
  }
  return `${combined.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function shouldRefreshControlProbe(
  prevKey: string,
  prevX: number,
  prevY: number,
  prevTs: number,
  nextKey: string,
  nextX: number,
  nextY: number,
  now: number,
  idleCooldown = false,
): boolean {
  if (!nextKey) {
    return false;
  }
  if (prevKey !== nextKey) {
    return true;
  }
  const minInterval = idleCooldown ? 160 : 80;
  const minDistance = idleCooldown ? 12 : 6;
  return now - prevTs >= minInterval && Math.hypot(nextX - prevX, nextY - prevY) >= minDistance;
}

/** While the pointer stays inside the already highlighted child control of the
 * same top-level window, skip re-probing (UIA/MSAA traversal is the hot path). */
export function shouldSkipControlProbe(
  prevKey: string,
  prevHover: UiControlHover | null,
  nextKey: string,
  px: number,
  py: number,
): boolean {
  if (!prevHover || !prevKey || prevKey !== nextKey) {
    return false;
  }
  const r = prevHover.rect;
  return px >= r.x - 2 && px <= r.x + r.w + 2 && py >= r.y - 2 && py <= r.y + r.h + 2;
}

/** Value equality for hover highlights so identical probe results do not
 * trigger redundant overlay re-renders. */
export function sameControlHover(a: UiControlHover | null, b: UiControlHover | null): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.rect.x === b.rect.x &&
    a.rect.y === b.rect.y &&
    a.rect.w === b.rect.w &&
    a.rect.h === b.rect.h &&
    a.controlType === b.controlType &&
    a.name === b.name &&
    a.source === b.source
  );
}

export function mapStickyCropToPixels(
  rect: Rect,
  layoutW: number,
  layoutH: number,
  imgW: number,
  imgH: number,
  minLogicalSize = 8,
): { x: number; y: number; width: number; height: number } | null {
  if (layoutW <= 4 || layoutH <= 4 || imgW <= 0 || imgH <= 0) {
    return null;
  }
  const x = clamp(rect.x, 0, layoutW);
  const y = clamp(rect.y, 0, layoutH);
  const right = clamp(rect.x + rect.w, 0, layoutW);
  const bottom = clamp(rect.y + rect.h, 0, layoutH);
  const w = right - x;
  const h = bottom - y;
  if (w < minLogicalSize || h < minLogicalSize) {
    return null;
  }
  const sx = imgW / layoutW;
  const sy = imgH / layoutH;
  const px = clamp(Math.round(x * sx), 0, imgW - 1);
  const py = clamp(Math.round(y * sy), 0, imgH - 1);
  const pw = clamp(Math.round(w * sx), 1, imgW - px);
  const ph = clamp(Math.round(h * sy), 1, imgH - py);
  if (pw < 4 || ph < 4) {
    return null;
  }
  return { x: px, y: py, width: pw, height: ph };
}

export function computeCroppedStickySize(
  currentW: number,
  currentH: number,
  oldImgW: number,
  oldImgH: number,
  newImgW: number,
  newImgH: number,
): { width: number; height: number } {
  const safeW = Math.max(80, Math.round(currentW));
  const safeH = Math.max(60, Math.round(currentH));
  if (oldImgW <= 0 || oldImgH <= 0 || newImgW <= 0 || newImgH <= 0) {
    return { width: safeW, height: safeH };
  }
  const scale = Math.min(safeW / oldImgW, safeH / oldImgH);
  const aspect = newImgW / newImgH;
  let width = Math.round(newImgW * scale);
  let height = Math.round(newImgH * scale);
  if (width < 80) {
    width = 80;
    height = Math.round(width / aspect);
  }
  if (height < 60) {
    height = 60;
    width = Math.round(height * aspect);
  }
  if (width < 80) {
    width = 80;
    height = Math.max(60, Math.round(width / aspect));
  }
  width = Math.min(width, 2400);
  height = Math.min(height, 2000);
  return { width: Math.max(80, width), height: Math.max(60, height) };
}

export function computeArrowWings(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness: number,
): { wx1: number; wy1: number; wx2: number; wy2: number } | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 4) {
    return null;
  }
  const angle = Math.atan2(dy, dx);
  const headLen = Math.min(thickness * 3.8, len * 0.6);
  const wing = Math.PI / 6;
  return {
    wx1: x2 - headLen * Math.cos(angle - wing),
    wy1: y2 - headLen * Math.sin(angle - wing),
    wx2: x2 - headLen * Math.cos(angle + wing),
    wy2: y2 - headLen * Math.sin(angle + wing),
  };
}

export function extractImagePathFromArgs(args: ReadonlyArray<string>): string | null {
  return extractMediaPathFromArgs(args);
}

export function computeStickyDragOrigin(
  startWin: { x: number; y: number },
  startCursor: { x: number; y: number },
  currentCursor: { x: number; y: number },
  scaleFactor: number,
): { x: number; y: number } {
  const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    x: Math.round(startWin.x + (currentCursor.x - startCursor.x) / sf),
    y: Math.round(startWin.y + (currentCursor.y - startCursor.y) / sf),
  };
}
