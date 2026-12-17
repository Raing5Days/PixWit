import { expect, open, test } from "nsh/test";
import nshConfig from "./nsh.json";
import {
  applySelectionDrag,
  computeArrowWings,
  computeFloatingBarLayout,
  findWindowRectAtPoint,
  hitTestSelection,
  type DetectedWindow,
  type Rect,
} from "./selectionGeometry";
import {
  CAPTURE_SHORTCUTS,
  createEditWindowOptions,
  createStickyWindowOptions,
  REGION_OVERLAY_WINDOW_OPTIONS,
} from "./windowOptions";

test("renders obsidian-glass floating capsule with accessible icon buttons", async () => {
  const app = await open("./App.tsx");
  const tree = app.accessibility();
  const names: string[] = [];
  const collect = (node: typeof tree) => {
    if (!node) return;
    if (node.name) names.push(node.name);
    for (const child of node.children) collect(child);
  };
  collect(tree);

  expect(names).toContain("区域截图");
  expect(names).toContain("隐藏到系统托盘");
});

test("region overlay, sticky note, and edit window options allow input, focus, and escape", () => {
  expect(REGION_OVERLAY_WINDOW_OPTIONS.kind).toBe("overlay");
  expect(REGION_OVERLAY_WINDOW_OPTIONS.level).toBe("screenSaver");
  expect(REGION_OVERLAY_WINDOW_OPTIONS.pointerEvents).toBe("auto");
  expect(REGION_OVERLAY_WINDOW_OPTIONS.focusable).toBe(true);
  expect(REGION_OVERLAY_WINDOW_OPTIONS.activate).toBe(true);
  expect(REGION_OVERLAY_WINDOW_OPTIONS.closeOnEscape).toBe(true);

  const sticky = createStickyWindowOptions(240, 180, 360, 220);
  expect(sticky.kind).toBe("panel");
  expect(sticky.level).toBe("floating");
  expect(sticky.defaultPosition).toEqual({ x: 240, y: 180 });
  expect(sticky.defaultSize).toEqual({ width: 360, height: 220 });

  const editSmall = createEditWindowOptions(120, 80, 100, 100);
  expect(editSmall.focusable).toBe(true);
  expect(editSmall.activate).toBe(true);
  expect(editSmall.defaultSize?.width).toBeGreaterThanOrEqual(440);
});

test("nsh.json grants overlay, screenSaver, and desktop capabilities", () => {
  const caps = nshConfig.capabilities;
  expect(caps.application).toBe(true);
  expect(caps.clipboard).toBe(true);
  expect(caps.windows.overlay).toBe(true);
  expect(caps.windows.kinds).toContain("overlay");
  expect(caps.windows.kinds).toContain("panel");
  expect(caps.windows.levels).toContain("screenSaver");
  expect(caps.windows.levels).toContain("floating");
});

test("capture global shortcut is strictly restricted to alt+w", () => {
  expect([...CAPTURE_SHORTCUTS]).toEqual(["alt+w"]);
});

test("hitTestSelection and applySelectionDrag handle 8 resize handles and clamped moves", () => {
  const r: Rect = { x: 100, y: 100, w: 300, h: 200 };
  expect(hitTestSelection(102, 102, r)).toBe("nw");
  expect(hitTestSelection(250, 101, r)).toBe("n");
  expect(hitTestSelection(400, 100, r)).toBe("ne");
  expect(hitTestSelection(400, 200, r)).toBe("e");
  expect(hitTestSelection(400, 300, r)).toBe("se");
  expect(hitTestSelection(250, 300, r)).toBe("s");
  expect(hitTestSelection(100, 300, r)).toBe("sw");
  expect(hitTestSelection(100, 200, r)).toBe("w");
  expect(hitTestSelection(220, 180, r)).toBe("move");
  expect(hitTestSelection(40, 40, r)).toBe("new");

  const moved = applySelectionDrag("move", r, 200, 200, 1800, 1000, 1920, 1080);
  expect(moved).toEqual({ x: 1620, y: 880, w: 300, h: 200 });

  const resizedPastOpposite = applySelectionDrag("nw", r, 100, 100, 450, 350, 1920, 1080, 16);
  expect(resizedPastOpposite.w).toBeGreaterThanOrEqual(16);
  expect(resizedPastOpposite.h).toBeGreaterThanOrEqual(16);
  expect(resizedPastOpposite.x + resizedPastOpposite.w).toBe(400);
  expect(resizedPastOpposite.y + resizedPastOpposite.h).toBe(300);
});

test("computeFloatingBarLayout places below, flips above near bottom, and tucks inside fullscreen", () => {
  const normal = computeFloatingBarLayout(
    { x: 300, y: 200, w: 500, h: 300 },
    1920,
    1080,
    396,
    38,
    252,
    34,
    true,
  );
  expect(normal.mainTop).toBe(508);
  expect(normal.subTop).toBe(552);

  const nearBottom = computeFloatingBarLayout(
    { x: 300, y: 800, w: 500, h: 260 },
    1920,
    1080,
    396,
    38,
    252,
    34,
    true,
  );
  expect(nearBottom.mainTop).toBe(800 - 38 - 8);
  expect(nearBottom.subTop).toBe(nearBottom.mainTop - 34 - 6);

  const fullscreen = computeFloatingBarLayout(
    { x: 0, y: 0, w: 1920, h: 1080 },
    1920,
    1080,
    396,
    38,
    252,
    34,
    true,
  );
  expect(fullscreen.mainTop).toBe(1080 - 38 - 12);
  expect(fullscreen.subTop).toBe(fullscreen.mainTop - 34 - 6);
});

test("findWindowRectAtPoint maps DWM physical coords to overlay coords and skips full-desktop shell", () => {
  const windows: DetectedWindow[] = [
    { title: "PixWit", x: 100, y: 100, width: 120, height: 120 },
    { title: "Code", x: 200, y: 160, width: 1200, height: 800 },
    { title: "Program Manager", x: 0, y: 0, width: 2560, height: 1440 },
  ];

  // Physical monitor 2560x1440 rendered onto 1280x720 logical overlay (0.5x scale)
  const hit = findWindowRectAtPoint(windows, 350, 260, 0, 0, 1280, 720, 2560, 1440);
  expect(hit).toEqual({ x: 100, y: 80, w: 600, h: 400 });

  const miss = findWindowRectAtPoint(windows, 10, 10, 0, 0, 1280, 720, 2560, 1440);
  expect(miss).toBeNull();
});

test("computeArrowWings returns null for tiny drags and symmetric wings for directional arrows", () => {
  expect(computeArrowWings(10, 10, 11, 11, 4)).toBeNull();

  const wings = computeArrowWings(0, 0, 100, 0, 4);
  expect(wings).not.toBeNull();
  if (!wings) return;
  expect(wings.wx1).toBeLessThan(100);
  expect(wings.wx2).toBeLessThan(100);
  expect(Math.abs(wings.wx1 - wings.wx2)).toBeLessThan(1e-6);
  expect(Math.abs(wings.wy1 + wings.wy2)).toBeLessThan(1e-6);
});
