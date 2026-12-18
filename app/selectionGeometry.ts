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
  const mainLeft = Math.round(clamp(r.x + r.w - mainBarW, margin, Math.max(margin, maxW - mainBarW - margin)));
  const subLeft = Math.round(clamp(r.x + r.w - subBarW, margin, Math.max(margin, maxW - subBarW - margin)));

  let mainTop: number;
  const belowMainTop = r.y + r.h + 8;
  const aboveMainTop = r.y - mainBarH - 8;

  if (belowMainTop + mainBarH <= maxH - margin) {
    mainTop = belowMainTop;
  } else if (aboveMainTop >= margin) {
    mainTop = aboveMainTop;
  } else {
    mainTop = Math.round(clamp(r.y + r.h - mainBarH - 12, margin, Math.max(margin, maxH - mainBarH - 12)));
  }

  let subTop = mainTop + mainBarH + gap;
  const placedAboveOrInside = mainTop < r.y || mainTop + mainBarH <= r.y + r.h;
  if (placedAboveOrInside || subTop + subBarH > maxH - margin) {
    subTop = Math.max(margin, mainTop - subBarH - gap);
  }

  return {
    mainLeft,
    mainTop: Math.round(mainTop),
    subLeft,
    subTop: Math.round(subTop),
  };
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

const SUPPORTED_IMAGE_ARG_RE = /\.(png|jpe?g|webp|bmp|gif|ico)$/i;

const VALUE_TAKING_FLAGS = new Set(["--icon", "--dev-server", "--app-id", "--name", "-i"]);

export function extractImagePathFromArgs(args: ReadonlyArray<string>): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (!raw) continue;
    let candidate = raw.trim().replace(/^["']|["']$/g, "");
    if (!candidate) continue;
    if (candidate.startsWith("-")) {
      if (VALUE_TAKING_FLAGS.has(candidate.toLowerCase())) {
        i += 1;
      }
      continue;
    }
    if (/^file:\/\//i.test(candidate)) {
      try {
        let stripped = decodeURIComponent(candidate.replace(/^file:\/+/i, ""));
        if (/^[A-Za-z]:\//.test(stripped)) {
          stripped = stripped.replace(/\//g, "\\");
        } else if (!stripped.startsWith("/") && !stripped.startsWith("\\")) {
          stripped = `\\\\${stripped.replace(/\//g, "\\")}`;
        }
        candidate = stripped;
      } catch {
        continue;
      }
    }
    if (SUPPORTED_IMAGE_ARG_RE.test(candidate)) {
      return candidate;
    }
  }
  return null;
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
