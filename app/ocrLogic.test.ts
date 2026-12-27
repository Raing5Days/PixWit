import { describe, expect, test } from "nsh/test";
import {
  buildSelectedOcrText,
  computeContainedImageRect,
  computeOcrProgressRatio,
  formatOcrProgressText,
  mapOcrBoxToStageRect,
  pickDefaultOcrView,
  resolveOcrCopyPayload,
  summarizeOcrLayout,
  type OcrBox,
} from "./ocrLogic";

describe("ocrLogic", () => {
  test("formats progress text and ratio for detecting, recognizing, and done", () => {
    expect(formatOcrProgressText("detecting", 0, 0)).toContain("检测");
    expect(formatOcrProgressText("recognizing", 3, 10)).toContain("3/10");
    expect(computeOcrProgressRatio("detecting", 0, 0)).toBeGreaterThan(0);
    expect(computeOcrProgressRatio("recognizing", 5, 10)).toBeGreaterThan(0.5);
    expect(computeOcrProgressRatio("done", 10, 10)).toBe(1);
  });

  test("maps OCR boxes accurately onto objectFit contain image rect", () => {
    // 200x100 image inside 400x400 container -> rendered 400x200 centered at y=100
    const rect = computeContainedImageRect(400, 400, 200, 100);
    expect(rect).toEqual({ left: 0, top: 100, width: 400, height: 200 });

    const mapped = mapOcrBoxToStageRect({ x: 50, y: 25, width: 40, height: 10 }, 200, 100, rect);
    expect(mapped).toEqual({ left: 100, top: 150, width: 80, height: 20 });
  });

  test("builds selected OCR text in reading order and prioritizes selection on copy", () => {
    const blocks: OcrBox[] = [
      { x: 0, y: 0, width: 100, height: 20, text: "第一行", score: 0.95 },
      { x: 0, y: 30, width: 100, height: 20, text: "第二行", score: 0.92 },
      { x: 0, y: 60, width: 100, height: 20, text: "第三行", score: 0.91 },
    ];
    expect(buildSelectedOcrText(blocks, [2, 0, 2, -1, 99])).toBe("第一行\n第三行");

    const sel = resolveOcrCopyPayload({
      view: "markdown",
      text: "第一行\n第二行\n第三行",
      markdown: "# 第一行\n\n第二行\n\n第三行",
      blocks,
      selectedIndices: [1],
    });
    expect(sel).toEqual({ content: "第二行", isSelection: true });

    const fullMd = resolveOcrCopyPayload({
      view: "markdown",
      text: "第一行",
      markdown: "# 第一行",
      blocks,
      selectedIndices: [],
    });
    expect(fullMd).toEqual({ content: "# 第一行", isSelection: false });
  });

  test("summarizes Stage B layout and chooses default view mode", () => {
    const summary = summarizeOcrLayout(
      [
        { kind: "heading", text: "标题", x: 0, y: 0, width: 100, height: 20 },
        { kind: "table", text: "| a | b |", x: 0, y: 20, width: 100, height: 40 },
        { kind: "formula", text: "$$x^2$$", x: 0, y: 60, width: 100, height: 20 },
      ],
      [{ index: 1, x: 10, y: 10, width: 100, height: 80, areaRatio: 0.1 }],
    );
    expect(summary).toEqual({ totalBlocks: 3, tables: 1, formulas: 1, figures: 1 });
    expect(pickDefaultOcrView("Hello", "# Hello")).toBe("markdown");
    expect(pickDefaultOcrView("Hello", "Hello")).toBe("text");
  });
});
