export type ImageEditorTool =
  | "pen"
  | "highlighter"
  | "marker"
  | "arrow"
  | "rect"
  | "circle"
  | "mosaic_brush"
  | "mosaic";

export interface ImageToneState {
  brightness: number; // -100..100
  contrast: number;   // -100..100
  saturation: number; // -100..100
  warmth: number;     // -100..100
}

export interface ImageStrokeOp {
  tool: ImageEditorTool;
  color: string;
  widthRatio: number;
  alpha: number;
  blockSize: number;
  points: Array<[number, number]>;
}

export interface ImageEditorSnapshot {
  tone: ImageToneState;
  rotateQuarters: number;
  flipH: boolean;
  flipV: boolean;
  maxWidth: number;
  strokes: ImageStrokeOp[];
}

export interface FittedImageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TonePreset {
  id: string;
  labelZh: string;
  labelEn: string;
  tone: ImageToneState;
}

export const DEFAULT_IMAGE_TONE: ImageToneState = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  warmth: 0,
};

export const IMAGE_TONE_PRESETS: TonePreset[] = [
  { id: "original", labelZh: "原图", labelEn: "Original", tone: { brightness: 0, contrast: 0, saturation: 0, warmth: 0 } },
  { id: "vivid", labelZh: "鲜艳", labelEn: "Vivid", tone: { brightness: 6, contrast: 18, saturation: 28, warmth: 4 } },
  { id: "soft", labelZh: "柔和", labelEn: "Soft", tone: { brightness: 10, contrast: -12, saturation: -14, warmth: 8 } },
  { id: "bw", labelZh: "黑白", labelEn: "B&W", tone: { brightness: 4, contrast: 20, saturation: -100, warmth: 0 } },
  { id: "warm", labelZh: "暖阳", labelEn: "Warm", tone: { brightness: 6, contrast: 8, saturation: 12, warmth: 36 } },
  { id: "cool", labelZh: "冷调", labelEn: "Cool", tone: { brightness: 0, contrast: 10, saturation: -6, warmth: -34 } },
];

export const IMAGE_EDITOR_COLORS = [
  "#EF4444",
  "#F97316",
  "#FACC15",
  "#22C55E",
  "#06B6D4",
  "#3B82F6",
  "#A855F7",
  "#FFFFFF",
  "#111827",
];

export function clampToneValue(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-100, Math.min(100, Math.round(value)));
}

export function isFreehandImageTool(tool: ImageEditorTool): boolean {
  return tool === "pen" || tool === "highlighter" || tool === "marker" || tool === "mosaic_brush";
}

export function isMosaicImageTool(tool: ImageEditorTool): boolean {
  return tool === "mosaic" || tool === "mosaic_brush";
}

export function strokeAlphaForTool(tool: ImageEditorTool): number {
  if (tool === "highlighter") return 0.36;
  return 1.0;
}

export function strokeWidthRatioForTool(tool: ImageEditorTool, sizeLevel: number): number {
  const base = sizeLevel <= 1 ? 0.005 : sizeLevel === 2 ? 0.01 : sizeLevel === 3 ? 0.018 : 0.03;
  if (tool === "highlighter") return base * 2.4;
  if (tool === "marker") return base * 1.75;
  if (tool === "mosaic_brush") return base * 2.1;
  return base;
}

export function computeFittedImageRect(
  stageW: number,
  stageH: number,
  imgW: number,
  imgH: number,
  rotateQuarters = 0,
  padding = 12,
): FittedImageRect {
  const availW = Math.max(1, stageW - padding * 2);
  const availH = Math.max(1, stageH - padding * 2);
  const swapped = Math.abs(rotateQuarters) % 2 === 1;
  const effW = Math.max(1, swapped ? imgH : imgW);
  const effH = Math.max(1, swapped ? imgW : imgH);
  const scale = Math.min(availW / effW, availH / effH);
  const width = Math.max(1, Math.round(effW * scale));
  const height = Math.max(1, Math.round(effH * scale));
  const x = Math.round((stageW - width) * 0.5);
  const y = Math.round((stageH - height) * 0.5);
  return { x, y, width, height };
}

export function pointerToNormalizedImagePoint(
  localX: number,
  localY: number,
  rect: FittedImageRect,
): [number, number] | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const nx = (localX - rect.x) / rect.width;
  const ny = (localY - rect.y) / rect.height;
  return [
    Number(Math.max(0, Math.min(1, nx)).toFixed(4)),
    Number(Math.max(0, Math.min(1, ny)).toFixed(4)),
  ];
}

export function cloneImageEditorSnapshot(snap: ImageEditorSnapshot): ImageEditorSnapshot {
  return {
    tone: { ...snap.tone },
    rotateQuarters: snap.rotateQuarters,
    flipH: snap.flipH,
    flipV: snap.flipV,
    maxWidth: snap.maxWidth,
    strokes: snap.strokes.map((s) => ({
      ...s,
      points: s.points.map((pt) => [pt[0], pt[1]] as [number, number]),
    })),
  };
}

export function hasImageEdits(snap: ImageEditorSnapshot): boolean {
  const t = snap.tone;
  return (
    Math.abs(t.brightness) > 0 ||
    Math.abs(t.contrast) > 0 ||
    Math.abs(t.saturation) > 0 ||
    Math.abs(t.warmth) > 0 ||
    ((snap.rotateQuarters % 4) + 4) % 4 !== 0 ||
    snap.flipH ||
    snap.flipV ||
    snap.maxWidth > 0 ||
    snap.strokes.length > 0
  );
}

export function buildCompositeSpecJson(snap: ImageEditorSnapshot): string {
  return JSON.stringify({
    brightness: clampToneValue(snap.tone.brightness),
    contrast: clampToneValue(snap.tone.contrast),
    saturation: clampToneValue(snap.tone.saturation),
    warmth: clampToneValue(snap.tone.warmth),
    rotateQuarters: ((snap.rotateQuarters % 4) + 4) % 4,
    flipH: snap.flipH,
    flipV: snap.flipV,
    maxWidth: Math.max(0, Math.round(snap.maxWidth)),
    strokes: snap.strokes,
  });
}
