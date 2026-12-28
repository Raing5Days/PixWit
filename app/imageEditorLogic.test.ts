import { expect, test } from "nsh/test";

import {
  buildCompositeSpecJson,
  clampToneValue,
  computeFittedImageRect,
  DEFAULT_IMAGE_TONE,
  hasImageEdits,
  pointerToNormalizedImagePoint,
  strokeAlphaForTool,
  strokeWidthRatioForTool,
  type ImageEditorSnapshot,
} from "./imageEditorLogic";

test("computeFittedImageRect preserves aspect ratio and swaps dimensions on 90° rotation", () => {
  const normal = computeFittedImageRect(800, 600, 1600, 800, 0, 20);
  expect(normal.width).toBe(760);
  expect(normal.height).toBe(380);
  expect(normal.x).toBe(20);
  expect(normal.y).toBe(110);

  const rotated = computeFittedImageRect(800, 600, 1600, 800, 1, 20);
  expect(rotated.height).toBe(560);
  expect(rotated.width).toBe(280);
  expect(rotated.x).toBe(260);
  expect(rotated.y).toBe(20);
});

test("pointerToNormalizedImagePoint clamps coordinates into [0, 1]", () => {
  const rect = { x: 100, y: 50, width: 400, height: 200 };
  expect(pointerToNormalizedImagePoint(300, 150, rect)).toEqual([0.5, 0.5]);
  expect(pointerToNormalizedImagePoint(0, 999, rect)).toEqual([0, 1]);
});

test("hasImageEdits and buildCompositeSpecJson track tone, transform, and strokes", () => {
  const clean: ImageEditorSnapshot = {
    tone: { ...DEFAULT_IMAGE_TONE },
    rotateQuarters: 0,
    flipH: false,
    flipV: false,
    maxWidth: 0,
    strokes: [],
  };
  expect(hasImageEdits(clean)).toBe(false);

  const edited: ImageEditorSnapshot = {
    ...clean,
    tone: { brightness: 15, contrast: -10, saturation: 25, warmth: 120 },
    strokes: [
      {
        tool: "highlighter",
        color: "#FACC15",
        widthRatio: strokeWidthRatioForTool("highlighter", 2),
        alpha: strokeAlphaForTool("highlighter"),
        blockSize: 14,
        points: [[0.1, 0.2], [0.6, 0.2]],
      },
    ],
  };
  expect(hasImageEdits(edited)).toBe(true);
  expect(clampToneValue(120)).toBe(100);
  const parsed = JSON.parse(buildCompositeSpecJson(edited));
  expect(parsed.warmth).toBe(100);
  expect(parsed.strokes.length).toBe(1);
  expect(parsed.strokes[0].tool).toBe("highlighter");
  expect(parsed.strokes[0].alpha).toBe(0.36);
});
