export interface PerspectivePoint {
  x: number;
  y: number;
}

export interface ContainRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function createDefaultPerspectiveCorners(): PerspectivePoint[] {
  return [
    { x: 0.08, y: 0.1 },
    { x: 0.92, y: 0.1 },
    { x: 0.92, y: 0.9 },
    { x: 0.08, y: 0.9 },
  ];
}

export function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function findNearestCornerIndex(corners: readonly PerspectivePoint[], x: number, y: number): number {
  let best = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < corners.length; i += 1) {
    const dx = corners[i].x - x;
    const dy = corners[i].y - y;
    const d = dx * dx + dy * dy;
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

export function movePerspectiveCorner(
  corners: readonly PerspectivePoint[],
  index: number,
  x: number,
  y: number,
): PerspectivePoint[] {
  return corners.map((p, i) => (i === index ? { x: clampUnit(x), y: clampUnit(y) } : { x: p.x, y: p.y }));
}

export function cornersToImagePixels(
  corners: readonly PerspectivePoint[],
  imageWidth: number,
  imageHeight: number,
): PerspectivePoint[] {
  const w = Math.max(1, imageWidth);
  const h = Math.max(1, imageHeight);
  return corners.map((p) => ({
    x: Math.round(clampUnit(p.x) * (w - 1) * 1000) / 1000,
    y: Math.round(clampUnit(p.y) * (h - 1) * 1000) / 1000,
  }));
}

export function fitImageContainRect(
  containerWidth: number,
  containerHeight: number,
  imageWidth: number,
  imageHeight: number,
): ContainRect {
  const cw = Math.max(1, containerWidth);
  const ch = Math.max(1, containerHeight);
  const iw = imageWidth > 0 ? imageWidth : 16;
  const ih = imageHeight > 0 ? imageHeight : 9;
  const scale = Math.min(cw / iw, ch / ih);
  const width = Math.max(1, Math.round(iw * scale));
  const height = Math.max(1, Math.round(ih * scale));
  return {
    left: Math.round((cw - width) / 2),
    top: Math.round((ch - height) / 2),
    width,
    height,
  };
}
