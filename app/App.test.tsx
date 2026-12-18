import { expect, open, test } from "nsh/test";
import nshConfig from "./nsh.json";
import {
  applySelectionDrag,
  computeArrowWings,
  computeFloatingBarLayout,
  computeStickyDragOrigin,
  extractImagePathFromArgs,
  findWindowRectAtPoint,
  hitTestSelection,
  type DetectedWindow,
  type Rect,
} from "./selectionGeometry";
import {
  CAPTURE_SHORTCUTS,
  createEditWindowOptions,
  createFolderPickerWindowOptions,
  createMainCapsuleWindowOptions,
  createMediaStudioWindowOptions,
  createRecordingBarWindowOptions,
  createRegionOverlayWindowOptions,
  createSettingsWindowOptions,
  createStickyWindowOptions,
  createVideoPickerWindowOptions,
  createViewerWindowOptions,
  REGION_OVERLAY_WINDOW_OPTIONS,
} from "./windowOptions";
import { computeGridColumns, groupItemsIntoRows, type GalleryItem } from "./ViewerWindow";
import { activeThemeId, applyAppTheme, getTheme, normalizeThemeId, THEME_LIST } from "./theme";
import {
  buildDefaultOutputName,
  estimateExportMetrics,
  formatMediaTime,
  splitFilePath,
  validateClipRange,
} from "./mediaStudioLogic";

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

  const viewer = createViewerWindowOptions();
  expect(viewer.id).toBe("gallery-viewer");
  expect(viewer.kind).toBe("normal");
  expect(viewer.frame).toBe("none");
  expect(viewer.backdrop).toBe("none");
  expect(viewer.shadow).toBe(false);
  expect(viewer.defaultSize).toEqual({ width: 1080, height: 720 });
  expect(viewer.closeOnEscape).toBe(false);

  const recBar = createRecordingBarWindowOptions();
  expect(recBar.id).toBe("recording-bar");
  expect(recBar.level).toBe("floating");
  expect(recBar.defaultSize).toEqual({ width: 280, height: 42 });

  const studio = createMediaStudioWindowOptions();
  expect(studio.id).toBe("media-studio");
  expect(studio.kind).toBe("normal");
  expect(studio.frame).toBe("none");
  expect(studio.backdrop).toBe("none");
  expect(studio.shadow).toBe(false);
  expect(studio.closeOnEscape).toBe(false);

  const settings = createSettingsWindowOptions();
  expect(settings.id).toBe("settings-window");
  expect(settings.frame).toBe("none");
  expect(settings.transparent).toBe(true);
  expect(settings.backdrop).toBe("none");
  expect(settings.shadow).toBe(false);
  expect(settings.defaultSize?.height).toBeGreaterThanOrEqual(500);
  expect(settings.resizable).toBe(true);
  expect(settings.closeOnEscape).toBe(true);

  const folderPicker = createFolderPickerWindowOptions();
  expect(folderPicker.id).toBe("folder-picker");
  expect(folderPicker.kind).toBe("dialog");
  expect(folderPicker.frame).toBe("none");
  expect(folderPicker.transparent).toBe(true);
  expect(folderPicker.backdrop).toBe("none");
  expect(folderPicker.shadow).toBe(false);
  expect(folderPicker.closeOnEscape).toBe(true);

  const videoPicker = createVideoPickerWindowOptions();
  expect(videoPicker.id).toBe("video-picker");
  expect(videoPicker.kind).toBe("dialog");
  expect(videoPicker.frame).toBe("none");
  expect(videoPicker.transparent).toBe(true);
  expect(videoPicker.backdrop).toBe("none");
  expect(videoPicker.shadow).toBe(false);
  expect(videoPicker.closeOnEscape).toBe(true);
  expect(videoPicker.defaultSize?.width).toBeGreaterThanOrEqual(680);

  const customOverlay = createRegionOverlayWindowOptions(0, 0, 1920, 1080);
  expect(customOverlay.defaultMode).toBe("fullScreen");
  expect(customOverlay.backdrop).toBe("none");
  expect(customOverlay.shadow).toBe(false);
  expect(customOverlay.defaultSize).toEqual({ width: 1920, height: 1080 });

  const mainCapsule = createMainCapsuleWindowOptions({ x: 100, y: 200 });
  expect(mainCapsule.transparent).toBe(true);
  expect(mainCapsule.backdrop).toBe("none");
  expect(mainCapsule.shadow).toBe(false);
  expect(sticky.transparent).toBe(true);
  expect(sticky.backdrop).toBe("none");
  expect(sticky.shadow).toBe(false);
  expect(recBar.transparent).toBe(true);
  expect(recBar.backdrop).toBe("none");
  expect(recBar.shadow).toBe(false);
});

test("nsh.json grants overlay, screenSaver, singleInstance, and desktop capabilities", () => {
  const caps = nshConfig.capabilities;
  expect(nshConfig.singleInstance).toBe(true);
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

test("groupItemsIntoRows chunks gallery items into 4-column rows with stable indices", () => {
  const mk = (i: number): GalleryItem => ({
    path: `C:/shots/img_${i}.png`,
    folder: "C:/shots",
    filename: `img_${i}.png`,
    width: 1920,
    height: 1080,
    fileSize: 102400,
    modifiedTs: 1700000000 + i,
    ocrText: "",
  });
  const rows = groupItemsIntoRows([0, 1, 2, 3, 4].map(mk), 4);
  expect(rows.length).toBe(2);
  expect(rows[0].cells.length).toBe(4);
  expect(rows[1].cells.length).toBe(1);
  expect(rows[1].cells[0].index).toBe(4);
});

test("computeGridColumns adapts responsively across viewport widths", () => {
  expect(computeGridColumns(0)).toBe(4);
  expect(computeGridColumns(600)).toBe(2);
  expect(computeGridColumns(760)).toBe(3);
  expect(computeGridColumns(1080)).toBe(4);
  expect(computeGridColumns(1500)).toBe(6);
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

  // Verify DPI invariance: scaling coordinates and thickness by 1.5 scales wing geometry identically
  const dpi = 1.5;
  const scaled = computeArrowWings(0, 0, 100 * dpi, 0, 4 * dpi);
  expect(scaled).not.toBeNull();
  if (!scaled) return;
  expect(Math.abs(scaled.wx1 - wings.wx1 * dpi)).toBeLessThan(1e-6);
  expect(Math.abs(scaled.wy1 - wings.wy1 * dpi)).toBeLessThan(1e-6);
  expect(Math.abs(scaled.wx2 - wings.wx2 * dpi)).toBeLessThan(1e-6);
  expect(Math.abs(scaled.wy2 - wings.wy2 * dpi)).toBeLessThan(1e-6);
});

test("extractImagePathFromArgs parses quoted paths, file:// drop URIs, and skips flags or non-images", () => {
  expect(extractImagePathFromArgs(["--minimized", "C:\\notes\\readme.txt"])).toBeNull();
  expect(extractImagePathFromArgs(["-q", "\"D:\\shots\\screen_01.PNG\""])).toBe("D:\\shots\\screen_01.PNG");
  expect(extractImagePathFromArgs(["file:///D:/my%20pics/preview.webp"])).toBe("D:\\my pics\\preview.webp");
  expect(extractImagePathFromArgs(["C:\\icons\\app.ico"])).toBe("C:\\icons\\app.ico");
  expect(extractImagePathFromArgs(["C:\\bin\\tool.exe"])).toBeNull();
  expect(
    extractImagePathFromArgs([
      "--dev-server",
      "ws://127.0.0.1:8790/ws",
      "--app-id",
      "io.github.raing5days.pixwit",
      "--name",
      "PixWit",
      "--icon",
      "D:\\Proj\\PixWit_2开\\app\\.nsh\\windows\\icon.ico",
      "--",
    ]),
  ).toBeNull();
});

test("theme registry supports 6 presets, normalization, and reactive switching", () => {
  expect(THEME_LIST.length).toBe(6);
  const ids = new Set(THEME_LIST.map((t) => t.id));
  const swatches = new Set(THEME_LIST.map((t) => t.swatch));
  expect(ids.size).toBe(6);
  expect(swatches.size).toBe(6);

  expect(normalizeThemeId("Cobalt")).toBe("cobalt");
  expect(normalizeThemeId("  ROSE  ")).toBe("rose");
  expect(normalizeThemeId("unknown-color")).toBe("violet");

  const emerald = applyAppTheme("emerald", { syncNative: false });
  expect(activeThemeId()).toBe("emerald");
  expect(getTheme().id).toBe("emerald");
  expect(getTheme().accentSolid).toBe(emerald.accentSolid);

  applyAppTheme("violet", { syncNative: false });
  expect(getTheme().id).toBe("violet");
});

test("mediaStudioLogic validates ranges explicitly without silent fallback and estimates export metrics", () => {
  expect(formatMediaTime(65.3)).toBe("01:05.3");
  expect(formatMediaTime(-1)).toBe("00:00.0");

  expect(splitFilePath("C:\\Videos\\PixWit\\rec_01.mp4")).toEqual({
    dir: "C:\\Videos\\PixWit",
    fileName: "rec_01.mp4",
    stem: "rec_01",
  });

  const badKeep = validateClipRange({
    mode: "keep",
    durationSec: 8.8,
    startText: "-0.5",
    endText: "9.5",
    cutStartText: "1.0",
    cutEndText: "2.0",
  });
  expect(badKeep.ok).toBe(false);
  expect(badKeep.startError).not.toBeNull();
  expect(badKeep.endError).not.toBeNull();

  const blankKeep = validateClipRange({
    mode: "keep",
    durationSec: 8.8,
    startText: "",
    endText: "4.0",
    cutStartText: "1.0",
    cutEndText: "2.0",
  });
  expect(blankKeep.ok).toBe(false);
  expect(blankKeep.startError).not.toBeNull();

  const goodCut = validateClipRange({
    mode: "cut_middle",
    durationSec: 10,
    startText: "0",
    endText: "10",
    cutStartText: "2.5",
    cutEndText: "5.5",
  });
  expect(goodCut.ok).toBe(true);
  expect(Math.abs(goodCut.expectedDurationSec - 7.0)).toBeLessThan(1e-4);

  const gifEst = estimateExportMetrics({
    format: "gif",
    durationSec: 25,
    width: 1920,
    height: 1080,
    fps: 20,
    maxWidth: 960,
    mp4Crf: 21,
  });
  expect(gifEst.frames).toBe(500);
  expect(gifEst.warning).not.toBeNull();

  expect(buildDefaultOutputName("C:\\Videos\\clip.mp4", "keep", 1.2, 4.8, 0, 0)).toBe("clip_1.2-4.8");
  expect(buildDefaultOutputName("C:\\Videos\\clip.mp4", "cut_middle", 0, 10, 2.0, 5.0)).toBe("clip_cut_2.0-5.0");
});

test("computeStickyDragOrigin computes drift-free coordinates across DPI scales", () => {
  const startWin = { x: 240, y: 180 };
  const startCursor = { x: 500, y: 400 };

  // Repeated steps referencing the fixed drag-start snapshot never drift or oscillate
  expect(computeStickyDragOrigin(startWin, startCursor, { x: 525, y: 430 }, 1.0)).toEqual({ x: 265, y: 210 });
  expect(computeStickyDragOrigin(startWin, startCursor, { x: 525, y: 430 }, 1.0)).toEqual({ x: 265, y: 210 });

  // Fractional HiDPI scales (125%, 150%, 200%) map physical cursor delta to logical bounds cleanly
  expect(computeStickyDragOrigin(startWin, startCursor, { x: 625, y: 525 }, 1.25)).toEqual({ x: 340, y: 280 });
  expect(computeStickyDragOrigin(startWin, startCursor, { x: 650, y: 550 }, 1.5)).toEqual({ x: 340, y: 280 });
  expect(computeStickyDragOrigin(startWin, startCursor, { x: 700, y: 600 }, 2.0)).toEqual({ x: 340, y: 280 });
});
