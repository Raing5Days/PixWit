import { expect, open, test } from "nsh/test";
import nshConfig from "./nsh.json";
import {
  applySelectionDrag,
  computeArrowWings,
  computeCroppedStickySize,
  computeFloatingBarLayout,
  computeOverlayOcrPanelRect,
  computeScrollBarPosition,
  computeStickyDragOrigin,
  DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE,
  estimateOverlaySubBarWidth,
  extractImagePathFromArgs,
  findDetectedWindowAtPoint,
  findWindowRectAtPoint,
  formatControlLabel,
  hitTestSelection,
  mapStickyCropToPixels,
  matchFrozenMonitorDisplay,
  pickControlHoverRect,
  resolveOverlayCopyAction,
  resolveOverlaySafeArea,
  resolveOverlayViewport,
  sameControlHover,
  shouldRefreshControlProbe,
  shouldSkipControlProbe,
  type DetectedWindow,
  type Rect,
  type UiControlProbe,
} from "./selectionGeometry";
import {
  CAPTURE_SHORTCUTS,
  createEditWindowOptions,
  createFolderPickerWindowOptions,
  createMainCapsuleWindowOptions,
  createRecordingAnnotationWindowOptions,
  createRecordingBarWindowOptions,
  createRecordingFrameWindowOptions,
  createRegionOverlayWindowOptions,
  createSettingsWindowOptions,
  createStickyWindowOptions,
  createVideoPickerWindowOptions,
  createViewerWindowOptions,
  REGION_OVERLAY_WINDOW_OPTIONS,
} from "./windowOptions";
import {
  consumeRecordingCleanupStatus,
  formatRecordingFinalizeUiLog,
  formatRecordingMeta,
  physicalRectToLogicalRect,
} from "./recordingLogic";
import { resolveSettingsEscapeAction } from "./settingsWindowLogic";
import {
  computeGridColumns,
  computeViewerPanOffset,
  createGalleryGridContentStyle,
  createGalleryGridRowStyle,
  GALLERY_GRID_GAP,
  GALLERY_GRID_PADDING,
  groupItemsIntoRows,
  isLatestGalleryResponse,
  isThumbRequestablePath,
  mergeFolderMediaItems,
  viewerPanSurfacePoint,
  type GalleryItem,
} from "./ViewerWindow";
import {
  captureTrackOriginPageX,
  captureTrackOriginPageY,
  trackXFromPointer,
  trackYFromPointer,
} from "./pointerTrackLogic";
import {
  canApplyViewerOcrResult,
  canApplyViewerEditResult,
  canExportViewerOcrSession,
  findMediaIndexByPath,
  normalizeMediaPathKey,
  resolveGallerySelectionAfterUpdate,
  resolveViewerOcrTargetPath,
} from "./viewerLogic";
import { classifyMediaPath, extractMediaPathFromArgs, fileExtension, isImagePath, isVideoPath } from "./mediaKinds";
import { createVideoProgressInteractionPolicy } from "./videoProgressLogic";
import {
  createVideoOpenTrace,
  formatVideoOpenTimingLog,
  markVideoOpenError,
  markVideoOpenFirstProgress,
  markVideoOpenLoaded,
  markVideoOpenLoadStart,
  markVideoOpenPlayRequested,
} from "./videoOpenTiming";
import {
  clampPlaybackTime,
  createVideoSeekGate,
  formatPlaybackTime,
  isPlaybackAtEnd,
  nextPlaybackRate,
  playheadFraction,
  seekTimeFromRatio,
  shouldApplyVideoProgress,
  stepPlaybackTime,
  stepVolume,
  VIDEO_PLAYBACK_RATES,
  VIDEO_SEEK_MATCH_TOLERANCE_SEC,
  VIDEO_SEEK_SETTLE_MS,
} from "./videoPlayerLogic";
import {
  activeThemeId,
  activeThemeMode,
  applyAppTheme,
  applyThemeMode,
  getTheme,
  LIGHT_THEMES,
  normalizeThemeId,
  normalizeThemeMode,
  registerThemeChangedHandler,
  resolveDisabledControlColors,
  resolveThemeMode,
  setSystemLightTheme,
  THEME_LIST,
  THEMES,
} from "./theme";
import {
  audioWaveformBars,
  buildDefaultOutputName,
  buildMultiCutOutputName,
  durationAtSpeed,
  estimateExportMetrics,
  formatMediaTime,
  normalizeEditorSpeed,
  resolveEditorSnapTime,
  snapToKeyframe,
  splitFilePath,
  validateClipRange,
  validateMultiCutRanges,
} from "./mediaStudioLogic";
import {
  captureShortcutKeycaps,
  formatShortcutLabel,
  normalizeCaptureShortcut,
  shortcutFromKeyEvent,
} from "./captureShortcut";
import {
  activeLocale,
  interpolate,
  isCatalogComplete,
  normalizeLocale,
  t,
  tr,
  translateWithLocale,
} from "./i18n";
import {
  buildGifEditRequest,
  clampGifDelay,
  createGifEditFrames,
  duplicateGifFrame,
  gifTimelineDurationMs,
  moveGifFrame,
  removeGifFrame,
  updateGifFrameDelay,
} from "./gifEditorLogic";
import { createViewerImageCopyRequest } from "./viewerCopyLogic";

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
  expect(viewer.minSize?.width).toBeGreaterThanOrEqual(820);
  expect(viewer.minSize?.height).toBeGreaterThanOrEqual(600);
  expect(viewer.closeOnEscape).toBe(false);

  const recBar = createRecordingBarWindowOptions();
  expect(recBar.id).toBe("recording-bar");
  expect(recBar.level).toBe("floating");
  expect(recBar.defaultSize).toEqual({ width: 430, height: 44 });

  const recFrame = createRecordingFrameWindowOptions(300, 200, 640, 360);
  expect(recFrame.id).toBe("recording-frame");
  expect(recFrame.level).toBe("screenSaver");
  expect(recFrame.pointerEvents).toBe("none");
  expect(recFrame.focusable).toBe(false);
  expect(recFrame.defaultPosition).toEqual({ x: 295, y: 195 });
  expect(recFrame.defaultSize).toEqual({ width: 650, height: 370 });

  const recAnnot = createRecordingAnnotationWindowOptions(300, 200, 640, 360);
  expect(recAnnot.id).toBe("recording-annot");
  expect(recAnnot.pointerEvents).toBe("none");
  expect(recAnnot.focusable).toBe(false);
  expect(recAnnot.defaultPosition).toEqual({ x: 300, y: 200 });
  expect(recAnnot.defaultSize).toEqual({ width: 640, height: 360 });

  const settings = createSettingsWindowOptions();
  expect(settings.id).toBe("settings-window");
  expect(settings.frame).toBe("none");
  expect(settings.transparent).toBe(true);
  expect(settings.backdrop).toBe("none");
  expect(settings.shadow).toBe(false);
  expect(settings.defaultSize?.height).toBeGreaterThanOrEqual(500);
  expect(settings.resizable).toBe(true);
  expect(settings.closeOnEscape).toBe(false);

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
  expect(caps.fs.read).toContain("/");
  expect(caps.windows.overlay).toBe(true);
  expect(caps.windows.kinds).toContain("overlay");
  expect(caps.windows.kinds).toContain("panel");
  expect(caps.windows.levels).toContain("screenSaver");
  expect(caps.windows.levels).toContain("floating");
});

test("built-in capture shortcut remains the single default alt+w", () => {
  expect([...CAPTURE_SHORTCUTS]).toEqual(["alt+w"]);
});

test("settings escape layers shortcut cancellation ahead of closing the window", () => {
  expect(createSettingsWindowOptions().closeOnEscape).toBe(false);
  expect(resolveSettingsEscapeAction(true)).toBe("cancel-recording");
  expect(resolveSettingsEscapeAction(false)).toBe("close-window");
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

test("floating toolbar uses measured width and wrapped height within viewport margins", () => {
  for (const viewportWidth of [640, 1024, 1920]) {
    for (const measured of [{ width: viewportWidth - 16, height: 78 }, { width: 540, height: 40 }]) {
      const layout = computeFloatingBarLayout(
        { x: viewportWidth - 100, y: 650, w: 100, h: 60 },
        viewportWidth, 720, measured.width, measured.height, 252, 34, true,
      );
      expect(layout.mainLeft).toBeGreaterThanOrEqual(8);
      expect(layout.mainLeft + measured.width).toBeLessThanOrEqual(viewportWidth - 8);
      expect(layout.mainTop + measured.height).toBeLessThanOrEqual(712);
      expect(layout.subTop + 34 + 6).toBeLessThanOrEqual(layout.mainTop);
    }
  }
});

test("resolveOverlayViewport caps the stale 1920x1080 placeholder by real monitor bounds", () => {
  // 2560x1600 @200% 单屏实测环境：逻辑屏幕只有 1280x800 points。
  expect(resolveOverlayViewport({ width: 1920, height: 1080 }, { width: 1280, height: 800 })).toEqual({
    width: 1280,
    height: 800,
  });
  // 布局已回传且小于显示器（例如遮罩只覆盖任务栏之上的可用区）时保留实测值。
  expect(resolveOverlayViewport({ width: 1280, height: 752 }, { width: 1280, height: 800 })).toEqual({
    width: 1280,
    height: 752,
  });
  // 无头/显示器未知（monitor 为 0）时退回实测值；两侧都缺时保留 1x1 安全框。
  expect(resolveOverlayViewport({ width: 1024, height: 768 }, { width: 0, height: 0 })).toEqual({
    width: 1024,
    height: 768,
  });
  expect(resolveOverlayViewport({ width: 0, height: 0 }, { width: 1280, height: 800 })).toEqual({
    width: 1280,
    height: 800,
  });
  expect(resolveOverlayViewport({ width: 0, height: 0 }, { width: 0, height: 0 })).toEqual({
    width: 1,
    height: 1,
  });
  expect(
    resolveOverlayViewport({ width: Number.NaN, height: -5 }, { width: 1280, height: 800 }),
  ).toEqual({ width: 1280, height: 800 });
});

test("floating bars stay on screen for a 200% scaled single display (1280x800 points)", () => {
  const monitor = { width: 1280, height: 800 };
  const sel: Rect = { x: 900, y: 560, w: 360, h: 220 };
  const bar = { width: 890, height: 40 };
  const subBar = { width: 347, height: 34 };

  // 修复前：视口停在 1920x1080 兜底值，工具条被放到 800 points 的屏幕外。
  const stale = computeFloatingBarLayout(
    sel,
    1920,
    1080,
    bar.width,
    bar.height,
    subBar.width,
    subBar.height,
    true,
  );
  expect(stale.mainTop + bar.height).toBeGreaterThan(monitor.height);

  // 修复后：视口收敛到真实屏幕，主条与二级条都完整落在屏内。
  const view = resolveOverlayViewport({ width: 1920, height: 1080 }, monitor);
  const layout = computeFloatingBarLayout(
    sel,
    view.width,
    view.height,
    bar.width,
    bar.height,
    subBar.width,
    subBar.height,
    true,
  );
  expect(layout.mainLeft).toBeGreaterThanOrEqual(8);
  expect(layout.mainLeft + bar.width).toBeLessThanOrEqual(view.width - 8);
  expect(layout.mainTop).toBeGreaterThanOrEqual(8);
  expect(layout.mainTop + bar.height).toBeLessThanOrEqual(view.height - 8);
  expect(layout.subLeft + subBar.width).toBeLessThanOrEqual(view.width - 8);
  expect(layout.subTop + subBar.height).toBeLessThanOrEqual(view.height - 8);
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

test("gallery async polling only accepts the latest ready response", () => {
  expect(isLatestGalleryResponse(7, 7, true, false)).toBe(true);
  // Still indexing or stale request ids must be ignored by the viewer.
  expect(isLatestGalleryResponse(7, 7, false, false)).toBe(false);
  expect(isLatestGalleryResponse(7, 7, true, true)).toBe(false);
  expect(isLatestGalleryResponse(7, 6, true, false)).toBe(false);
  expect(isLatestGalleryResponse(0, 0, true, false)).toBe(false);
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

test("gallery grid uses List content spacing and requests both image and video thumbnails", () => {
  const content = createGalleryGridContentStyle();
  expect(content.padding).toBe(GALLERY_GRID_PADDING);
  expect(content.gap).toBe(GALLERY_GRID_GAP);
  expect(content.padding).toBeGreaterThanOrEqual(12);
  expect(content.gap).toBeGreaterThanOrEqual(12);

  const row = createGalleryGridRowStyle();
  expect(row.flexDirection).toBe("row");
  expect(row.gap).toBe(content.gap);
  expect("marginBottom" in row).toBe(false);

  expect(isThumbRequestablePath("C:\\videos\\clip.mp4")).toBe(true);
  expect(isThumbRequestablePath("C:\\shots\\screen.png")).toBe(true);
  expect(isThumbRequestablePath("C:\\notes\\readme.txt")).toBe(false);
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

test("viewer pan ignores transformed target location and stays stable on surface coordinates", () => {
  const start = viewerPanSurfacePoint({ pageX: 400, pageY: 300, locationX: 120, locationY: 80 });
  expect(start).toEqual({ x: 400, y: 300 });

  const baseOffset = { x: 10, y: -5 };
  const moved = computeViewerPanOffset(
    baseOffset,
    start,
    viewerPanSurfacePoint({ pageX: 425, pageY: 318, locationX: 5, locationY: 2 }),
  );
  expect(moved).toEqual({ x: 35, y: 13 });

  // As the image moves under a stationary cursor, its target-local coordinates
  // swing wildly; the computed offset must depend only on surface movement.
  const afterFeedbackSwing = computeViewerPanOffset(
    baseOffset,
    start,
    viewerPanSurfacePoint({ pageX: 425, pageY: 318, locationX: 197, locationY: 144 }),
  );
  expect(afterFeedbackSwing).toEqual(moved);
});

test("control-level snapping picks deepest UIA/MSAA child control inside hovered window", () => {
  const windows: DetectedWindow[] = [
    { title: "PixWit", x: 0, y: 0, width: 2000, height: 2000, hwnd: 1 },
    { title: "Settings", x: 100, y: 100, width: 800, height: 600, hwnd: 42 },
  ];
  const foundWin = findDetectedWindowAtPoint(windows, 250, 250, 0, 0, 2000, 2000, 2000, 2000);
  expect(foundWin?.hwnd).toBe(42);
  expect(findDetectedWindowAtPoint(windows, 250, 250, 0, 0, 0, 0, 2000, 2000)).toBeNull();

  const winRect: Rect = { x: 100, y: 100, w: 800, h: 600 };
  // Physical coordinates double the logical overlay (frozen 2000x2000 -> overlay 1000x1000).
  const controls: UiControlProbe[] = [
    { controlType: "面板", name: "整窗", x: 200, y: 200, width: 1600, height: 1200, source: "uia" },
    { controlType: "输入框", name: "搜索", x: 600, y: 800, width: 600, height: 72, source: "uia" },
    { controlType: "按钮", name: "确定", x: 600, y: 1000, width: 200, height: 80, source: "uia" },
    { controlType: "控件", name: "窗口", x: 200, y: 200, width: 1600, height: 1200, source: "hwnd" },
    { controlType: "按钮", name: "过小", x: 620, y: 1020, width: 20, height: 20, source: "uia" },
  ];
  const picked = pickControlHoverRect(controls, winRect, 0, 0, 1000, 1000, 2000, 2000);
  expect(picked).not.toBeNull();
  expect(picked?.controlType).toBe("按钮");
  expect(picked?.name).toBe("确定");
  expect(picked?.rect).toEqual({ x: 300, y: 500, w: 100, h: 40 });
  // Whole-window controls are rejected and fall back to window snap (null control hover).
  const onlyWindow = pickControlHoverRect(
    [
      { controlType: "面板", name: "整窗", x: 200, y: 200, width: 1600, height: 1200, source: "uia" },
      { controlType: "控件", name: "窗口", x: 200, y: 200, width: 1600, height: 1200, source: "hwnd" },
    ],
    winRect,
    0,
    0,
    1000,
    1000,
    2000,
    2000,
  );
  expect(onlyWindow).toBeNull();

  expect(formatControlLabel("按钮", "确定")).toBe("按钮 · 确定");
  expect(formatControlLabel("按钮", "   ")).toBe("按钮");
  const longLabel = formatControlLabel("输入框", "一个非常非常非常非常长的搜索框名称用于测试截断", 16);
  expect(longLabel.endsWith("…")).toBe(true);
  expect(longLabel.length).toBeLessThanOrEqual(16);

  expect(shouldRefreshControlProbe("", 0, 0, 0, "42", 10, 10, 1000)).toBe(true);
  expect(shouldRefreshControlProbe("42", 10, 10, 1000, "42", 12, 12, 1050)).toBe(false);
  expect(shouldRefreshControlProbe("42", 10, 10, 1000, "42", 20, 20, 1050)).toBe(false);
  expect(shouldRefreshControlProbe("42", 10, 10, 1000, "42", 20, 20, 1120)).toBe(true);
  expect(shouldRefreshControlProbe("42", 10, 10, 1000, "", 20, 20, 1200)).toBe(false);
  // Empty probes back off further (160ms / 12px) to avoid hammering UIA on apps without child controls.
  expect(shouldRefreshControlProbe("42", 10, 10, 1000, "42", 20, 20, 1120, true)).toBe(false);
  expect(shouldRefreshControlProbe("42", 10, 10, 1000, "42", 20, 20, 1150, true)).toBe(false);
  expect(shouldRefreshControlProbe("42", 10, 10, 1000, "42", 25, 25, 1170, true)).toBe(true);

  // Staying inside an already highlighted child control of the same window skips re-probing.
  expect(shouldSkipControlProbe("42", picked, "42", 350, 520)).toBe(true);
  expect(shouldSkipControlProbe("42", picked, "43", 350, 520)).toBe(false);
  expect(shouldSkipControlProbe("42", picked, "42", 420, 520)).toBe(false);
  expect(shouldSkipControlProbe("42", null, "42", 350, 520)).toBe(false);
  expect(sameControlHover(picked, picked ? { ...picked, rect: { ...picked.rect } } : null)).toBe(true);
  expect(sameControlHover(picked, picked ? { ...picked, name: "取消" } : null)).toBe(false);
  expect(sameControlHover(null, picked)).toBe(false);
  expect(sameControlHover(null, null)).toBe(true);
});

test("sticky crop helpers clamp to image bounds and keep window aspect under min sizes", () => {
  const mapped = mapStickyCropToPixels({ x: 100, y: 75, w: 200, h: 150 }, 400, 300, 800, 600);
  expect(mapped).toEqual({ x: 200, y: 150, width: 400, height: 300 });

  expect(mapStickyCropToPixels({ x: 10, y: 10, w: 4, h: 40 }, 400, 300, 800, 600)).toBeNull();
  expect(mapStickyCropToPixels({ x: 10, y: 10, w: 20, h: 20 }, 0, 300, 800, 600)).toBeNull();

  const clamped = mapStickyCropToPixels({ x: 380, y: 280, w: 80, h: 80 }, 400, 300, 800, 600);
  expect(clamped).toEqual({ x: 760, y: 560, width: 40, height: 40 });

  const half = computeCroppedStickySize(400, 300, 800, 600, 400, 300);
  expect(half).toEqual({ width: 200, height: 150 });

  const tiny = computeCroppedStickySize(400, 300, 800, 600, 40, 30);
  expect(tiny.width).toBeGreaterThanOrEqual(80);
  expect(tiny.height).toBeGreaterThanOrEqual(60);
  expect(Math.abs(tiny.width / tiny.height - 40 / 30)).toBeLessThan(0.1);

  const wide = computeCroppedStickySize(400, 400, 1000, 1000, 500, 50);
  expect(wide.width).toBeGreaterThanOrEqual(80);
  expect(wide.height).toBeGreaterThanOrEqual(60);
  expect(Math.abs(wide.width / wide.height - 10)).toBeLessThan(0.3);

  const fallback = computeCroppedStickySize(120, 90, 0, 0, 40, 40);
  expect(fallback).toEqual({ width: 120, height: 90 });
});

test("recording helpers convert physical regions across DPI and format tech metadata", () => {
  const displays = [
    {
      bounds: { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1200 } },
      scaleFactor: 1.5,
      primary: true,
    },
    {
      bounds: { origin: { x: 1920, y: 0 }, size: { width: 1920, height: 1080 } },
      scaleFactor: 1,
      primary: false,
    },
  ];
  const primaryRect = physicalRectToLogicalRect({ x: 300, y: 150, width: 960, height: 600 }, displays);
  expect(primaryRect).toEqual({ x: 200, y: 100, width: 640, height: 400 });

  const secondaryRect = physicalRectToLogicalRect({ x: 3000, y: 100, width: 300, height: 200 }, displays);
  expect(secondaryRect).toEqual({ x: 3000, y: 100, width: 300, height: 200 });

  expect(physicalRectToLogicalRect({ x: 10, y: 20, width: 300, height: 200 }, [])).toEqual({
    x: 10,
    y: 20,
    width: 300,
    height: 200,
  });

  expect(formatRecordingMeta("wgc", "h264_amf", "system+mic")).toBe("WGC · AMF · 系统+麦");
  expect(formatRecordingMeta("gdi", "libx264", "off")).toBe("GDI · x264 · 无声");
  expect(formatRecordingMeta("wgc", "h264_nvenc", "mic")).toBe("WGC · NVENC · 麦克风");
  expect(formatRecordingMeta("wgc", "h264_qsv", "system")).toBe("WGC · QSV · 系统声");
});

test("recording finalize UI log separates request response and UI completion elapsed fields", () => {
  const log = formatRecordingFinalizeUiLog({
    outcome: "success",
    requestAt: 100,
    responseAt: 135.25,
    uiDoneAt: 180.75,
    timings: {
      totalMs: 40,
      queueMs: 1,
      workerJoinMs: 2,
      audioFlushMs: 3,
      muxingMs: 4,
      validatingMs: 5,
      savingMs: 6,
      cleanupMs: 7,
      cleanupDeferred: true,
    },
  });
  expect(log).toContain("outcome=success");
  expect(log).toContain("request_to_response=35.3ms");
  expect(log).toContain("request_to_ui_done=80.8ms");
  expect(log).toContain("response_to_ui_done=45.5ms");
  expect(log).toContain("total=40.0ms queue=1.0ms workerJoin=2.0ms audioFlush=3.0ms muxing=4.0ms validating=5.0ms saving=6.0ms cleanup=7.0ms cleanupDeferred=true");
  expect(log).not.toContain("native_error=");
});

test("recording finalize UI log serializes failure result and all missing timing fields factually", () => {
  const log = formatRecordingFinalizeUiLog({
    outcome: "failure",
    requestAt: 10,
    responseAt: 20,
    uiDoneAt: 35,
    timings: { queueMs: 1, cleanupMs: 9, cleanupDeferred: false },
    nativeError: "worker exited",
    nativeResult: "录屏校验失败",
  });
  expect(log).toContain("outcome=failure");
  expect(log).toContain("request_to_response=10.0ms request_to_ui_done=25.0ms");
  expect(log).toContain("total=na queue=1.0ms workerJoin=na audioFlush=na muxing=na validating=na saving=na cleanup=9.0ms cleanupDeferred=false");
  expect(log).toContain('native_error="worker exited" native_result="录屏校验失败"');
});

test("recording cleanup warnings arrive after save without repeating completion or delaying availability", () => {
  const notifications: string[] = [];
  const notify = (warning: { filePath: string; message: string }) => notifications.push(warning.message);
  // Video publication is independent. Polling cleanup only consumes warnings.
  expect(consumeRecordingCleanupStatus({ pending: true, warnings: [] }, notify)).toBe(true);
  expect(notifications).toEqual([]);
  const message = "视频已保存，暂存清理失败";
  expect(consumeRecordingCleanupStatus({ pending: false, warnings: [{ filePath: "saved.mp4", message }] }, notify)).toBe(false);
  expect(notifications).toEqual([message]);
  expect(consumeRecordingCleanupStatus({ pending: false, warnings: [] }, notify)).toBe(false);
  expect(notifications).toEqual([message]);
  // An older recording warning remains meaningful while a newer task is pending.
  expect(consumeRecordingCleanupStatus({ pending: true, warnings: [{ filePath: "older.mp4", message: "older cleanup" }] }, notify)).toBe(true);
  expect(notifications).toEqual([message, "older cleanup"]);
});

test("recording finalize null timing remains unmeasured in UI diagnostics", () => {
  const log = formatRecordingFinalizeUiLog({
    outcome: "failure",
    timings: { queueMs: 2, workerJoinMs: null, audioFlushMs: null, muxingMs: null, validatingMs: 0, savingMs: 0, cleanupMs: 3, totalMs: 25 },
  });
  expect(log).toContain("queue=2.0ms workerJoin=na audioFlush=na muxing=na validating=0.0ms saving=0.0ms cleanup=3.0ms");
  expect(log).toContain("total=25.0ms");
});

test("translation entry keeps SVG button sizing, neighbor actions and reactive theme colors", async () => {
  const app = await open("./tests/SelectionTranslateHarness.tsx", { width: 900, platform: "windows", clock: {} });
  const expectedOrder = ["OCR", "翻译", "录屏", "长截图"];
  let previousRight = 0;
  for (const label of expectedOrder) {
    const bounds = app.layout(`label:${label}`)!;
    expect(bounds.x).toBeGreaterThanOrEqual(previousRight);
    previousRight = bounds.x + bounds.width;
  }
  expect(app.layout("label:翻译")!.height).toBe(28);
  expect(app.viewStyle("label:翻译")!.borderWidths).toEqual([1, 1, 1, 1]);
  expect(app.viewStyle("label:翻译")!.cornerRadii).toEqual([7, 7, 7, 7]);
  const darkColor = app.spanStyle("text:翻译").color;
  for (let index = 0; index < THEME_LIST.length * 2; index++) {
    const style = app.spanStyle("text:翻译");
    expect(style.fontSize).toBe(11.5);
    expect(style.color.length).toBeGreaterThan(0);
    if (index === THEME_LIST.length) expect(style.color).not.toBe(darkColor);
    await app.hover("label:翻译");
    await app.press("label:下一主题");
  }
  await app.press("label:翻译");
  expect(app.texts()).toContain("翻译功能待接入，当前选区保持不变");
  for (const label of ["OCR", "录屏", "长截图"]) {
    await app.press(`label:${label}`);
    expect(app.texts()).toContain(label);
  }
  await app.press("label:English");
  await app.press("label:Translate");
  expect(app.texts()).toContain("Translation is not available yet. Your selection is unchanged.");
  expect(app.requests()).toEqual([]);
});

test("mediaKinds classifies images/videos, extracts launch/drop args, and rejects lookalikes", () => {
  expect(isImagePath("C:\\shots\\screen.PNG")).toBe(true);
  expect(isImagePath("C:\\shots\\anim.gif")).toBe(true);
  expect(isVideoPath("D:\\videos\\clip.MP4")).toBe(true);
  expect(isVideoPath("D:\\videos\\phone.m4v")).toBe(true);
  expect(isVideoPath("D:\\videos\\demo.MKV")).toBe(true);
  expect(isVideoPath("D:\\videos\\demo.mov")).toBe(true);
  expect(isVideoPath("D:\\videos\\demo.AVI")).toBe(true);
  expect(isVideoPath("D:\\videos\\demo.webm")).toBe(true);
  expect(isVideoPath("D:\\videos\\notes.mp4.txt")).toBe(false);
  expect(classifyMediaPath("C:\\bin\\tool.exe")).toBeNull();
  expect(fileExtension("D:\\videos\\clip.MP4")).toBe("mp4");
  expect(fileExtension("D:\\videos\\clip")).toBe("");

  expect(extractMediaPathFromArgs(["D:\\videos\\演示 视频.MP4"])).toBe("D:\\videos\\演示 视频.MP4");
  expect(extractMediaPathFromArgs(["file:///D:/my%20videos/%E6%BC%94%E7%A4%BA.webm"])).toBe(
    "D:\\my videos\\演示.webm",
  );
  expect(extractMediaPathFromArgs(["--icon", "D:\\app\\icon.ico", "--minimized", "C:\\notes\\a.txt"])).toBeNull();
  expect(extractMediaPathFromArgs(["-q", "\"D:\\videos\\clip.MOV\""])).toBe("D:\\videos\\clip.MOV");
});

test("videoPlayerLogic clamps, formats, seeks, steps rates/volume, and detects end", () => {
  expect([...VIDEO_PLAYBACK_RATES]).toEqual([1, 1.5, 2]);
  expect(clampPlaybackTime(-2, 10)).toBe(0);
  expect(clampPlaybackTime(12, 10)).toBe(10);
  expect(clampPlaybackTime(NaN, 10)).toBe(0);
  expect(formatPlaybackTime(65.9)).toBe("01:05");
  expect(formatPlaybackTime(-1)).toBe("00:00");
  expect(seekTimeFromRatio(50, 100, 20)).toBe(10);
  expect(seekTimeFromRatio(500, 100, 20)).toBe(20);
  expect(seekTimeFromRatio(10, 0, 20)).toBe(0);
  expect(stepPlaybackTime(9.5, 1, 10)).toBe(10);
  expect(stepPlaybackTime(0.5, -1, 10)).toBe(0);
  expect(nextPlaybackRate(1)).toBe(1.5);
  expect(nextPlaybackRate(1.5)).toBe(2);
  expect(nextPlaybackRate(2)).toBe(1);
  expect(nextPlaybackRate(7)).toBe(1);
  expect(stepVolume(0.95, 0.1)).toBe(1);
  expect(stepVolume(0.05, -0.1)).toBe(0);
  expect(Math.abs(stepVolume(0.5, 0.1) - 0.6) < 0.0001).toBe(true);
  expect(isPlaybackAtEnd(9.96, 10)).toBe(true);
  expect(isPlaybackAtEnd(9.8, 10)).toBe(false);
  expect(playheadFraction(5, 20)).toBe(0.25);
  expect(playheadFraction(5, 0)).toBe(0);
});

test("video progress track keeps the track as the only hit target", () => {
  expect(createVideoProgressInteractionPolicy()).toEqual({
    trackPointerEvents: "box-only",
    visualPointerEvents: "none",
    captureResponder: true,
    stableTrackHost: true,
    mouseFallbackOnAncestor: true,
  });
});

test("video seek gate keeps drag and seek target from being overwritten by stale progress", () => {
  const duration = 108;
  const width = 150;
  // Dragging from the knob would previously report locationX relative to the 10px knob.
  // With box-only hit testing, locationX spans the whole track (e.g. 111px -> ~79.9s).
  const target = seekTimeFromRatio(111, width, duration);
  expect(Math.abs(target - 79.92) < 0.02).toBe(true);
  expect(seekTimeFromRatio(0, width, duration)).toBe(0);
  expect(seekTimeFromRatio(150, width, duration)).toBe(duration);

  const gate = createVideoSeekGate(target, 1000);
  expect(gate).toEqual({ targetSec: target, untilMs: 1000 + VIDEO_SEEK_SETTLE_MS });

  // While dragging, or while a debounced seek is pending, progress events are ignored.
  expect(
    shouldApplyVideoProgress({
      dragging: true,
      pendingSeek: null,
      gate: null,
      currentSec: 51,
      nowMs: 1000,
    }),
  ).toBe(false);
  expect(
    shouldApplyVideoProgress({
      dragging: false,
      pendingSeek: target,
      gate: null,
      currentSec: 51,
      nowMs: 1000,
    }),
  ).toBe(false);

  // Playback continues emitting the old position right after seek; keep the dragged target on screen.
  expect(
    shouldApplyVideoProgress({
      dragging: false,
      pendingSeek: null,
      gate,
      currentSec: 51.2,
      nowMs: 1050,
    }),
  ).toBe(false);

  // Once the engine reports near the target, live progress may take over again.
  expect(
    shouldApplyVideoProgress({
      dragging: false,
      pendingSeek: null,
      gate,
      currentSec: target - VIDEO_SEEK_MATCH_TOLERANCE_SEC + 0.05,
      nowMs: 1200,
    }),
  ).toBe(true);
  expect(
    shouldApplyVideoProgress({
      dragging: false,
      pendingSeek: null,
      gate,
      currentSec: target + VIDEO_SEEK_MATCH_TOLERANCE_SEC + 0.05,
      nowMs: 1200,
    }),
  ).toBe(false);

  // Invalid progress never overwrites the displayed time; an expired gate always yields.
  expect(
    shouldApplyVideoProgress({
      dragging: false,
      pendingSeek: null,
      gate: null,
      currentSec: NaN,
      nowMs: 1200,
    }),
  ).toBe(false);
  expect(
    shouldApplyVideoProgress({
      dragging: false,
      pendingSeek: null,
      gate,
      currentSec: 51.2,
      nowMs: gate.untilMs,
    }),
  ).toBe(true);

  // Paused-state seeks (no progress events) still accept the next live update once resumed or expired.
  expect(
    shouldApplyVideoProgress({
      dragging: false,
      pendingSeek: null,
      gate: createVideoSeekGate(0, 2000),
      currentSec: 0.2,
      nowMs: 2100,
    }),
  ).toBe(true);
});

test("horizontal track dragging uses a fixed page-space origin even when locationX shrinks to child pixels", () => {
  // Viewer progress track: pointer down at local 50px; origin must stay fixed
  // when the move event hits a 10px knob and reports locationX=3.
  const origin = captureTrackOriginPageX({ pageX: 500, locationX: 50 });
  expect(origin).toBe(450);
  expect(trackXFromPointer({ pageX: 500, locationX: 50 }, origin)).toBe(50);
  const movedTrackX = trackXFromPointer({ pageX: 530, locationX: 3 }, origin);
  expect(movedTrackX).toBe(80);
  const movedSec = seekTimeFromRatio(movedTrackX, 150, 10);
  expect(Math.abs(movedSec - 5.3333) < 0.01).toBe(true);
  // Raw locationX=3 would have mapped to ~0.2s and jumped back to the start.
  expect(Math.abs(seekTimeFromRatio(3, 150, 10) - 0.2) < 0.001).toBe(true);
  expect(seekTimeFromRatio(trackXFromPointer({ pageX: 700, locationX: 2 }, origin), 150, 10)).toBe(10);
  expect(trackXFromPointer({ pageX: 430, locationX: 2 }, origin)).toBe(-20);

  // Graceful fallback only when the host does not expose pageX.
  expect(captureTrackOriginPageX({ locationX: 42 })).toBeNull();
  expect(trackXFromPointer({ locationX: 42 }, null)).toBe(42);
  expect(trackXFromPointer({}, origin)).toBe(0);

  // Editor timeline: thumbnails must be hit-transparent so locationX stays
  // track-local; even if a move reports thumbnail-local x=12, page-space
  // mapping lands at 6.0s and snaps to the nearby 5.92 keyframe, not 0.
  const timelineOrigin = captureTrackOriginPageX({ pageX: 400, locationX: 200 });
  const timelineX = trackXFromPointer({ pageX: 540, locationX: 12 }, timelineOrigin);
  expect(timelineX).toBe(340);
  const rawSec = (timelineX / 680) * 12;
  expect(Math.abs(rawSec - 6) < 0.001).toBe(true);
  expect(resolveEditorSnapTime(rawSec, true, [0, 5.92, 8.2], 12, 0.35)).toBe(5.9);
  const staleLocalRawSec = (12 / 680) * 12;
  expect(resolveEditorSnapTime(staleLocalRawSec, true, [0, 5.92, 8.2], 12, 0.35)).toBe(0);
});

test("vertical track dragging uses a fixed pageY origin even when locationY shrinks to child pixels", () => {
  const originY = captureTrackOriginPageY({ pageY: 320, locationY: 80 });
  expect(originY).toBe(240);
  expect(trackYFromPointer({ pageY: 320, locationY: 80 }, originY)).toBe(80);
  expect(trackYFromPointer({ pageY: 420, locationY: 5 }, originY)).toBe(180);
  expect(captureTrackOriginPageY({ locationY: 36 })).toBeNull();
  expect(trackYFromPointer({ locationY: 36 }, null)).toBe(36);
  expect(trackYFromPointer({}, originY)).toBe(0);
});

test("gallery refresh remaps selection to the displayed path and reloads when it disappears", () => {
  const taskCard = "C:\\PixWit\\task-card.png";
  const newCapture = "C:\\PixWit\\20261220_114143_070.png";
  const refreshed = [
    { path: newCapture },
    { path: taskCard },
    { path: "C:\\PixWit\\a.png" },
  ];
  // New capture inserted at the head shifts task-card from index 0 to 1.
  const resolved = resolveGallerySelectionAfterUpdate(refreshed, taskCard, 0);
  expect(resolved).toEqual({ index: 1, matched: true });
  expect(normalizeMediaPathKey(refreshed[resolved.index].path)).toBe("c:\\pixwit\\task-card.png");
  // Path comparison tolerates slash/case differences.
  expect(resolveGallerySelectionAfterUpdate(refreshed, "C:/PixWit/Task-Card.PNG", 0).index).toBe(1);
  expect(findMediaIndexByPath(refreshed, "c:/pixwit/20261220_114143_070.png")).toBe(0);
  expect(findMediaIndexByPath(refreshed, "")).toBe(-1);
  // Displayed item vanished because of a filter/search: fallback index is clamped
  // and matched=false signals the caller to reload the displayed media.
  expect(resolveGallerySelectionAfterUpdate([{ path: "C:\\PixWit\\a.png" }], taskCard, 9)).toEqual({
    index: 0,
    matched: false,
  });
  expect(resolveGallerySelectionAfterUpdate([], taskCard, 3)).toEqual({ index: 0, matched: false });
  expect(resolveGallerySelectionAfterUpdate(refreshed, "D:\\other\\x.png", 2)).toEqual({
    index: 2,
    matched: false,
  });
});

test("viewer OCR targets the displayed image and drops stale or mismatched results", () => {
  const taskCard = "C:/PixWit/task-card.png";
  const tinyCapture = "C:/PixWit/20261220_114143_070.png";
  const displayedTaskCard = { path: "C:\\PixWit\\task-card.png", ok: true, dataUrl: "data:image/png;base64,AAA" };

  // Displayed image + metadata agree: OCR targets the displayed path.
  expect(resolveViewerOcrTargetPath({
    currentItemPath: taskCard,
    currentItemKind: "image",
    displayedImage: displayedTaskCard,
  })).toBe(taskCard);

  // Incident state: metadata shifted to a new tiny screenshot (enhancement)
  // while the viewer still renders the task card -> never OCR the wrong file.
  expect(resolveViewerOcrTargetPath({
    currentItemPath: tinyCapture,
    currentItemKind: "image",
    displayedImage: displayedTaskCard,
  })).toBeNull();
  expect(resolveViewerOcrTargetPath({
    currentItemPath: taskCard,
    currentItemKind: "image",
    displayedImage: { ...displayedTaskCard, ok: false },
  })).toBeNull();
  expect(resolveViewerOcrTargetPath({
    currentItemPath: taskCard,
    currentItemKind: "image",
    displayedImage: { ...displayedTaskCard, dataUrl: "" },
  })).toBeNull();
  expect(resolveViewerOcrTargetPath({
    currentItemPath: taskCard,
    currentItemKind: "video",
    displayedImage: displayedTaskCard,
  })).toBeNull();

  const gate = {
    activeRequestId: 7,
    responseRequestId: 7,
    requestPath: taskCard,
    displayedPath: "c:\\pixwit\\task-card.png",
    selectedPath: taskCard,
  };
  expect(canApplyViewerOcrResult(gate)).toBe(true);
  // Request A -> switch to B -> A returns (new request id, different displayed path).
  expect(canApplyViewerOcrResult({ ...gate, activeRequestId: 8 })).toBe(false);
  expect(canApplyViewerOcrResult({
    ...gate,
    displayedPath: "C:/PixWit/B.png",
    selectedPath: "C:/PixWit/B.png",
  })).toBe(false);
  // Displayed image and selected metadata differ: drop the result.
  expect(canApplyViewerOcrResult({ ...gate, selectedPath: tinyCapture })).toBe(false);
  expect(canApplyViewerOcrResult({ ...gate, requestPath: "C:/PixWit/B.png" })).toBe(false);
  expect(canApplyViewerOcrResult({ ...gate, activeRequestId: 0, responseRequestId: 0 })).toBe(false);

  // Export must use the same OCR session path and only when it still matches.
  expect(canExportViewerOcrSession({
    sessionPath: taskCard,
    displayedPath: "c:\\pixwit\\task-card.png",
    selectedPath: taskCard,
  })).toBe(true);
  expect(canExportViewerOcrSession({
    sessionPath: taskCard,
    displayedPath: "C:/PixWit/B.png",
    selectedPath: taskCard,
  })).toBe(false);
  expect(canExportViewerOcrSession({
    sessionPath: taskCard,
    displayedPath: taskCard,
    selectedPath: tinyCapture,
  })).toBe(false);
  expect(canExportViewerOcrSession({
    sessionPath: "",
    displayedPath: taskCard,
    selectedPath: taskCard,
  })).toBe(false);
});

test("mergeFolderMediaItems keeps SQLite images, filters/sorts videos, and dedupes", () => {
  const image = (path: string, modifiedTs: number, favorite = false): GalleryItem => ({
    path,
    folder: "C:/media",
    filename: path.slice(path.lastIndexOf("/") + 1),
    width: 1920,
    height: 1080,
    fileSize: 1000,
    modifiedTs,
    ocrText: "ocr-keep",
    favorite,
  });
  const images = [
    image("C:/media/a.png", 100, true),
    image("C:/media/b.jpg", 300),
  ];
  const videos = [
    { path: "C:/media/demo.MP4", fileSize: 5000, modifiedTs: 200 },
    { path: "C:\\media\\clip.MOV", fileSize: 4000, modifiedTs: 400 },
    { path: "C:/media/notes.txt", fileSize: 1, modifiedTs: 500 },
    { path: "C:/media/demo.mp4", fileSize: 5000, modifiedTs: 200 },
  ];
  const all = mergeFolderMediaItems(images, videos);
  expect(all.map((it) => it.filename)).toEqual(["clip.MOV", "b.jpg", "demo.MP4", "a.png"]);
  expect(all.find((it) => it.filename === "a.png")?.ocrText).toBe("ocr-keep");
  expect(all.find((it) => it.filename === "a.png")?.favorite).toBe(true);
  const demo = all.find((it) => it.filename === "demo.MP4");
  expect(demo?.mediaKind).toBe("video");
  expect(demo?.ocrText).toBe("");
  expect(demo?.width).toBe(0);

  const onlyClip = mergeFolderMediaItems([], videos, "clip");
  expect(onlyClip.map((it) => it.filename)).toEqual(["clip.MOV"]);
  // Image rows keep SQLite/OCR query semantics (the SQLite query already filtered them).
  const withImageQuery = mergeFolderMediaItems([images[0]], videos, "a.png");
  expect(withImageQuery.map((it) => it.filename)).toEqual(["a.png"]);
});

test("capture shortcut normalization accepts configurable chords while defaulting invalid input to alt+w", () => {
  expect(normalizeCaptureShortcut("Shift+Ctrl+P")).toBe("ctrl+shift+p");
  expect(normalizeCaptureShortcut("win+alt+9")).toBe("alt+win+9");
  expect(normalizeCaptureShortcut("w")).toBe("alt+w");
  expect(normalizeCaptureShortcut("ctrl+alt+shift+win+f12")).toBe("ctrl+alt+shift+win+f12");
  expect(normalizeCaptureShortcut("alt+p+ctrl")).toBe("ctrl+alt+p");
  expect(normalizeCaptureShortcut("ctrl+alt+ctrl")).toBe("alt+w");
  expect(normalizeCaptureShortcut("")).toBe("alt+w");

  expect(shortcutFromKeyEvent({ key: "P", code: "KeyP", modifiers: { control: true, shift: true } })).toBe(
    "ctrl+shift+p",
  );
  expect(shortcutFromKeyEvent({ key: "w", code: "KeyW", modifiers: { platform: true, alt: true } })).toBe(
    "alt+win+w",
  );
  expect(shortcutFromKeyEvent({ key: "w", code: "KeyW", modifiers: {} })).toBeNull();
  expect(shortcutFromKeyEvent({ key: "Control", modifiers: { control: true } })).toBeNull();
  expect(captureShortcutKeycaps("alt+w")).toEqual(["Alt", "W"]);
  expect(formatShortcutLabel("shift+ctrl+9")).toBe("Ctrl+Shift+9");
});

test("theme modes support dark, light, system-follow and a light palette for every preset", () => {
  expect(normalizeThemeMode("LIGHT")).toBe("light");
  expect(normalizeThemeMode(" system ")).toBe("system");
  expect(normalizeThemeMode("neon")).toBe("dark");
  const canvasTints = new Set<string>();
  const surfaceTints = new Set<string>();
  const wellTints = new Set<string>();
  const glassTints = new Set<string>();
  const borderTints = new Set<string>();
  const cardTints = new Set<string>();
  for (const item of THEME_LIST) {
    const light = LIGHT_THEMES[item.id];
    expect(light.bgCanvas).not.toBe(THEMES[item.id].bgCanvas);
    expect(light.accentSolid.length > 0).toBe(true);
    canvasTints.add(light.bgCanvas);
    surfaceTints.add(light.bgSurface);
    wellTints.add(light.bgWell);
    glassTints.add(light.glassToolbar);
    borderTints.add(light.borderHairline);
    cardTints.add(light.bgCard);
  }
  expect(canvasTints.size).toBe(THEME_LIST.length);
  expect(surfaceTints.size).toBe(THEME_LIST.length);
  expect(wellTints.size).toBe(THEME_LIST.length);
  expect(glassTints.size).toBe(THEME_LIST.length);
  expect(borderTints.size).toBe(THEME_LIST.length);
  expect(cardTints.size).toBe(THEME_LIST.length);

  applyAppTheme("amber", { syncNative: false });
  activeThemeMode.set("light");
  expect(resolveThemeMode()).toBe("light");
  expect(getTheme().bgCanvas).toBe(LIGHT_THEMES.amber.bgCanvas);
  expect(applyAppTheme("amber", { syncNative: false }).bgCanvas).toBe(LIGHT_THEMES.amber.bgCanvas);

  activeThemeMode.set("system");
  setSystemLightTheme(true);
  expect(resolveThemeMode()).toBe("light");
  expect(getTheme().bgCanvas).toBe(LIGHT_THEMES.amber.bgCanvas);
  setSystemLightTheme(false);
  expect(resolveThemeMode()).toBe("dark");
  expect(getTheme().bgCanvas).toBe(THEMES.amber.bgCanvas);

  activeThemeMode.set("dark");
  applyAppTheme("violet", { syncNative: false });
});

test("overlay badges keep light foreground on dark surfaces in both dark and light themes", () => {
  const parseRgb = (color: string) => {
    if (color.startsWith("#")) {
      const hex = color.slice(1);
      const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
      return {
        r: parseInt(full.slice(0, 2), 16),
        g: parseInt(full.slice(2, 4), 16),
        b: parseInt(full.slice(4, 6), 16),
        a: 1,
      };
    }
    const match = color.match(/rgba?\(([^)]+)\)/);
    if (!match) throw new Error(`unsupported color: ${color}`);
    const [r, g, b, a] = match[1].split(",").map((part) => Number(part.trim()));
    return { r, g, b, a: a ?? 1 };
  };
  const relativeLuminance = (r: number, g: number, b: number) => {
    const channels = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const compositeOverWhite = (color: string) => {
    const c = parseRgb(color);
    return {
      r: c.r * c.a + 255 * (1 - c.a),
      g: c.g * c.a + 255 * (1 - c.a),
      b: c.b * c.a + 255 * (1 - c.a),
    };
  };
  const contrast = (foreground: string, background: { r: number; g: number; b: number }) => {
    const fg = parseRgb(foreground);
    const fgL = relativeLuminance(fg.r, fg.g, fg.b);
    const bgL = relativeLuminance(background.r, background.g, background.b);
    return (Math.max(fgL, bgL) + 0.05) / (Math.min(fgL, bgL) + 0.05);
  };

  for (const theme of [...THEME_LIST.map((item) => THEMES[item.id]), ...THEME_LIST.map((item) => LIGHT_THEMES[item.id])]) {
    const strongSurface = compositeOverWhite(theme.overlaySurfaceStrong);
    expect(relativeLuminance(strongSurface.r, strongSurface.g, strongSurface.b)).toBeLessThan(0.25);
    expect(contrast(theme.overlayForeground, strongSurface)).toBeGreaterThan(4.5);
    expect(contrast(theme.overlayDangerForeground, strongSurface)).toBeGreaterThan(4.5);
  }
});

test("disabled HUD button colors keep readable contrast across all dark and light themes", () => {
  const parseRgb = (color: string) => {
    if (color.startsWith("#")) {
      const hex = color.slice(1);
      const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
      return {
        r: parseInt(full.slice(0, 2), 16),
        g: parseInt(full.slice(2, 4), 16),
        b: parseInt(full.slice(4, 6), 16),
        a: 1,
      };
    }
    const match = color.match(/rgba?\(([^)]+)\)/);
    if (!match) throw new Error(`unsupported color: ${color}`);
    const [r, g, b, a] = match[1].split(",").map((part) => Number(part.trim()));
    return { r, g, b, a: a ?? 1 };
  };
  const composite = (
    fg: { r: number; g: number; b: number; a: number },
    bg: { r: number; g: number; b: number },
  ) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
  });
  const relativeLuminance = (r: number, g: number, b: number) => {
    const channels = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const contrast = (
    foreground: { r: number; g: number; b: number },
    background: { r: number; g: number; b: number },
  ) => {
    const fgL = relativeLuminance(foreground.r, foreground.g, foreground.b);
    const bgL = relativeLuminance(background.r, background.g, background.b);
    return (Math.max(fgL, bgL) + 0.05) / (Math.min(fgL, bgL) + 0.05);
  };

  const palettes = [
    ...THEME_LIST.map((item) => THEMES[item.id]),
    ...THEME_LIST.map((item) => LIGHT_THEMES[item.id]),
  ];
  for (const theme of palettes) {
    const colors = resolveDisabledControlColors(theme);
    expect(colors.backgroundColor).toBe(theme.bgSubtle);
    expect(colors.foreground).toBe(theme.textSecondary);
    // Never reuse the saturated accent foreground on a light disabled fill.
    expect(colors.foreground).not.toBe(theme.textOnAccent);
    // HUD sits on bgElevated over bgCanvas; disabled fill is bgSubtle over HUD.
    const hudSurface = composite(parseRgb(theme.bgElevated), parseRgb(theme.bgCanvas));
    const disabledSurface = composite(parseRgb(colors.backgroundColor), hudSurface);
    const ratio = contrast(composite(parseRgb(colors.foreground), disabledSurface), disabledSurface);
    expect(ratio).toBeGreaterThan(4.5);
  }
});

test("localized catalog switches between zh-CN and en-US and normalizes locale input", () => {
  expect(normalizeLocale("en")).toBe("en-US");
  expect(normalizeLocale("English")).toBe("en-US");
  expect(normalizeLocale("zh")).toBe("zh-CN");
  expect(normalizeLocale("fr-FR")).toBe("zh-CN");

  expect(translateWithLocale("zh-CN", "settings.capsule")).toBe("显示桌面右侧悬浮胶囊");
  expect(translateWithLocale("en-US", "settings.capsule")).toBe("Show floating capsule on desktop");
  expect(translateWithLocale("en-US", "missing.key")).toBe("missing.key");
  expect(interpolate("当前主题：%{name}", { name: "琥珀" })).toBe("当前主题：琥珀");

  activeLocale.set("en-US");
  expect(t("settings.title")).toBe("Preferences");
  activeLocale.set("zh-CN");
  expect(t("settings.title")).toBe("偏好设置");
});

test("multi-cut validation derives kept segments, rejects overlap/out-of-bounds, and speed scales duration", () => {
  const valid = validateMultiCutRanges(10, [
    { startText: "2", endText: "4" },
    { startText: "6", endText: "7" },
  ]);
  expect(valid.ok).toBe(true);
  expect(valid.keptSegments).toEqual([
    { startSec: 0, endSec: 2 },
    { startSec: 4, endSec: 6 },
    { startSec: 7, endSec: 10 },
  ]);
  expect(Math.abs(valid.totalKeptSec - 7) < 1e-6).toBe(true);

  expect(validateMultiCutRanges(10, []).ok).toBe(false);
  expect(validateMultiCutRanges(10, [{ startText: "2", endText: "5" }, { startText: "4", endText: "6" }]).ok).toBe(false);
  expect(validateMultiCutRanges(10, [{ startText: "-1", endText: "2" }]).ok).toBe(false);
  expect(validateMultiCutRanges(10, [{ startText: "8", endText: "12" }]).ok).toBe(false);
  expect(validateMultiCutRanges(10, [{ startText: "0", endText: "10" }]).ok).toBe(false);
  expect(validateMultiCutRanges(10, [{ startText: "0", endText: "3" }, { startText: "3", endText: "10" }]).ok).toBe(false);

  expect(snapToKeyframe(5.5, [0, 5.2, 9], 0.35, 10)).toBe(5.2);
  expect(snapToKeyframe(5.9, [0, 5.2, 9], 0.35, 10)).toBe(5.9);
  expect(snapToKeyframe(12, [0, 5.2, 9], 0.5, 10)).toBe(10);

  // Same snap policy for drag updates and I/O set-point actions.
  expect(resolveEditorSnapTime(4.0, true, [0, 3.8, 8.2], 12, 0.35)).toBe(3.8);
  expect(resolveEditorSnapTime(8.1, true, [0, 3.8, 8.2], 12, 0.35)).toBe(8.2);
  expect(resolveEditorSnapTime(6.0, true, [0, 3.8, 8.2], 12, 0.35)).toBe(6);
  expect(resolveEditorSnapTime(4.04, false, [0, 3.8, 8.2], 12, 0.35)).toBe(4);
  expect(resolveEditorSnapTime(4.0, true, [], 12, 0.35)).toBe(4);
  expect(resolveEditorSnapTime(-2, true, [0, 3.8], 12, 0.35)).toBe(0);

  expect(normalizeEditorSpeed(0.1)).toBe(0.25);
  expect(normalizeEditorSpeed(9)).toBe(4);
  expect(normalizeEditorSpeed(NaN)).toBe(1);
  expect(durationAtSpeed(10, 2)).toBe(5);
  expect(durationAtSpeed(10, 0.5)).toBe(20);
  expect(buildMultiCutOutputName("C:\\Videos\\clip.mp4", 2)).toBe("clip_multi_2cuts");
});

test("viewer edit save responses require the current image, preview and request", () => {
  const gate = {
    activeRequestId: 3, responseRequestId: 3, requestPath: "C:/Photos/sample.png",
    displayedPath: "c:/photos/sample.png", selectedPath: "C:/Photos/sample.png",
    isViewingImage: true, editId: 5, currentEditId: 5,
  };
  expect(canApplyViewerEditResult(gate)).toBe(true);
  expect(canApplyViewerEditResult({ ...gate, activeRequestId: 0 })).toBe(false);
  expect(canApplyViewerEditResult({ ...gate, responseRequestId: 2 })).toBe(false);
  expect(canApplyViewerEditResult({ ...gate, currentEditId: 6 })).toBe(false);
  expect(canApplyViewerEditResult({ ...gate, currentEditId: null })).toBe(false);
  expect(canApplyViewerEditResult({ ...gate, selectedPath: "C:/Photos/other.png" })).toBe(false);
  expect(canApplyViewerEditResult({ ...gate, displayedPath: "C:/Photos/other.png" })).toBe(false);
  expect(canApplyViewerEditResult({ ...gate, isViewingImage: false })).toBe(false);
});

test("viewer copies the displayed preview after rotation and otherwise keeps the source-file path", () => {
  expect(createViewerImageCopyRequest("C:\\Photos\\sample.png", "c:/photos/sample.png", "data:image/png;base64,AAAA", 0, false)).toEqual({
    kind: "file",
    path: "C:\\Photos\\sample.png",
  });
  expect(createViewerImageCopyRequest("C:\\Photos\\sample.png", "C:\\Photos\\sample.png", "data:image/png;base64,AAAA", 90, false)).toEqual({
    kind: "dataUrl",
    dataUrl: "data:image/png;base64,AAAA",
    rotationDegrees: 90,
  });
  expect(createViewerImageCopyRequest("C:\\Photos\\sample.png", "C:\\Photos\\sample.png", "data:image/png;base64,AAAA", -90, true)).toEqual({
    kind: "dataUrl",
    dataUrl: "data:image/png;base64,AAAA",
    rotationDegrees: 270,
  });
  expect(createViewerImageCopyRequest("C:\\Photos\\sample.png", "C:\\Photos\\sample.png", "data:image/png;base64,AAAA", 360, true)).toEqual({
    kind: "dataUrl",
    dataUrl: "data:image/png;base64,AAAA",
    rotationDegrees: 0,
  });
  expect(createViewerImageCopyRequest("C:\\Photos\\sample.png", "C:\\Photos\\other.png", "data:image/png;base64,AAAA", 90, false)).toBeNull();
  expect(createViewerImageCopyRequest("C:\\Photos\\sample.png", "C:\\Photos\\sample.png", "not-image", 90, false)).toBeNull();
});

test("theme change notifications only fire for effective theme or appearance changes", () => {
  let calls = 0;
  registerThemeChangedHandler(() => {
    calls += 1;
  });
  activeThemeMode.set("dark");
  applyAppTheme("violet", { syncNative: false });
  const baseline = calls;
  applyAppTheme("amber", { syncNative: false });
  expect(calls).toBe(baseline + 1);
  applyAppTheme("amber", { syncNative: false });
  expect(calls).toBe(baseline + 1);
  applyThemeMode("light", { syncNative: false });
  expect(calls).toBe(baseline + 2);
  applyThemeMode("light", { syncNative: false });
  expect(calls).toBe(baseline + 2);
  activeThemeMode.set("dark");
  applyAppTheme("violet", { syncNative: false });
});

test("translation catalogs are complete across locales and dynamic helper follows active locale", () => {
  expect(isCatalogComplete()).toBe(true);
  expect(translateWithLocale("en-US", "window.settings")).toBe("PixWit · Preferences");
  expect(translateWithLocale("zh-CN", "window.settings")).toBe("PixWit · 偏好设置");
  expect(translateWithLocale("en-US", "viewer.titleVideo").includes("Video")).toBe(true);
  expect(translateWithLocale("zh-CN", "editor.export")).toBe("导出 MP4");
  expect(translateWithLocale("en-US", "editor.export")).toBe("Export MP4");
  expect(translateWithLocale("en-US", "picker.folderTitle")).toBe("Choose Folder");

  activeLocale.set("en-US");
  expect(tr("撤销", "Undo")).toBe("Undo");
  expect(tr("空白", "Blank")).not.toBe("空白");
  activeLocale.set("zh-CN");
  expect(tr("撤销", "Undo")).toBe("撤销");
});

test("audio waveform bars stay time-aligned, bounded, and safe for empty or narrow tracks", () => {
  expect(audioWaveformBars([], 20, 10, 300)).toEqual([]);
  expect(audioWaveformBars([0.2, 0.8], 20, 0, 0).length >= 1).toBe(true);
  const peaks = [0, 1, 0.5, 0];
  const bars = audioWaveformBars(peaks, 2, 2, 100);
  expect(bars.length).toBe(4);
  expect(bars[0].peak).toBe(0);
  expect(bars[1].peak).toBe(1);
  expect(bars[2].peak).toBe(0.5);
  expect(Math.abs(bars[0].leftRatio - 0) < 1e-6).toBe(true);
  expect(Math.abs(bars[1].leftRatio - 0.25) < 1e-6).toBe(true);
  expect(Math.abs(bars[0].widthRatio - 0.25) < 1e-6).toBe(true);
  expect(bars.every((bar) => bar.peak >= 0 && bar.peak <= 1)).toBe(true);

  // Clamp invalid peaks, cap by maxBars, and keep a 1-bar result for a 1px track.
  const dirty = audioWaveformBars([-5, 9, NaN, 0.4], 4, 1, 1000, 3);
  expect(dirty.length).toBe(3);
  expect(dirty.every((bar) => bar.peak >= 0 && bar.peak <= 1)).toBe(true);
  const narrow = audioWaveformBars([0, 1, 0.3], 3, 1, 1);
  expect(narrow.length).toBe(1);
  expect(narrow[0].leftRatio).toBe(0);
  expect(narrow[0].widthRatio).toBe(1);
  expect(narrow[0].peak).toBe(1);
});

test("GIF frame timeline clamps delays, preserves at least one frame, and serializes requests", () => {
  expect(clampGifDelay(1)).toBe(10);
  expect(clampGifDelay(999999)).toBe(60000);
  expect(clampGifDelay(NaN)).toBe(100);

  const frames = createGifEditFrames([
    { index: 0, delayMs: 5, width: 10, height: 10, dataUrl: "" },
    { index: 2, delayMs: 120, width: 10, height: 10, dataUrl: "" },
    { index: 5, delayMs: 250, width: 10, height: 10, dataUrl: "" },
  ]);
  expect(frames.map((f) => f.sourceIndex)).toEqual([0, 2, 5]);
  expect(frames.map((f) => f.delayMs)).toEqual([10, 120, 250]);
  expect(gifTimelineDurationMs(frames)).toBe(380);

  const moved = moveGifFrame(frames, 2, -2);
  expect(moved.map((f) => f.sourceIndex)).toEqual([5, 0, 2]);
  expect(moveGifFrame(frames, 0, -3).map((f) => f.sourceIndex)).toEqual([0, 2, 5]);
  expect(moveGifFrame(frames, 9, 1).map((f) => f.sourceIndex)).toEqual([0, 2, 5]);

  const dup = duplicateGifFrame(moved, 0);
  expect(dup.length).toBe(4);
  expect(dup[1].sourceIndex).toBe(5);
  expect(dup[1].delayMs).toBe(250);
  expect(dup[1].key).not.toBe(dup[0].key);
  expect(duplicateGifFrame(frames, 0, 3).length).toBe(3);
  expect(removeGifFrame(frames, 1).map((f) => f.sourceIndex)).toEqual([0, 5]);
  expect(removeGifFrame([frames[0]], 0).length).toBe(1);
  expect(removeGifFrame(frames, 7).length).toBe(3);

  const delayed = updateGifFrameDelay(frames, 1, 70000);
  expect(delayed[1].delayMs).toBe(60000);
  expect(updateGifFrameDelay(frames, 0, 3)[0].delayMs).toBe(10);
  expect(updateGifFrameDelay(frames, 0, NaN)[0].delayMs).toBe(100);
  expect(frames[1].delayMs).toBe(120);

  const payload = buildGifEditRequest("C:\\g\\a.gif", dup, "C:\\out", "result.gif", "weird");
  expect(payload.conflictPolicy).toBe("rename");
  expect(payload.frames.map((f) => f.sourceIndex)).toEqual([5, 5, 0, 2]);
  expect(payload.frames[0].delayMs).toBe(250);
  expect(buildGifEditRequest("a.gif", frames, "", "", "overwrite").conflictPolicy).toBe("overwrite");
});

test("videoOpenTiming records open-to-play breakdown and ignores stale traces", () => {
  let trace = createVideoOpenTrace(3, "C:\\Videos\\demo.mp4", "grid", true, 1000);
  trace = markVideoOpenLoadStart(trace, 2, 1010)!;
  expect(trace.loadStartAtMs).toBeNull();
  trace = markVideoOpenLoaded(trace, 2, 1020, { durationSec: 9.9, width: 640, height: 480 })!;
  expect(trace.loadedAtMs).toBeNull();
  trace = markVideoOpenPlayRequested(trace, 2, 1030)!;
  expect(trace.playRequestedAtMs).toBeNull();
  expect(markVideoOpenFirstProgress(trace, 2, 1040).recorded).toBe(false);
  trace = markVideoOpenError(trace, 2, 1050, "stale error")!;
  expect(trace.error).toBeNull();

  trace = markVideoOpenLoadStart(trace, 3, 1025)!;
  trace = markVideoOpenLoaded(trace, 3, 1180, { durationSec: 4.2, width: 2160, height: 1440 })!;
  const loadedLine = formatVideoOpenTimingLog(trace, "loaded");
  expect(loadedLine).toContain("video_open stage=loaded");
  expect(loadedLine).toContain("source=grid poster=1");
  expect(loadedLine).toContain("to_load_start=25ms");
  expect(loadedLine).toContain("to_loaded=180ms");
  expect(loadedLine).toContain("load_start_to_loaded=155ms");
  expect(loadedLine).toContain("to_first_progress=na");
  expect(loadedLine).toContain("size=2160x1440 dur=4.20s");

  trace = markVideoOpenPlayRequested(trace, 3, 1200)!;
  const first = markVideoOpenFirstProgress(trace, 3, 1265);
  expect(first.recorded).toBe(true);
  const duplicate = markVideoOpenFirstProgress(first.trace, 3, 1365);
  expect(duplicate.recorded).toBe(false);
  const progressLine = formatVideoOpenTimingLog(first.trace!, "first_progress");
  expect(progressLine).toContain("to_play_req=200ms");
  expect(progressLine).toContain("to_first_progress=265ms");

  const failed = markVideoOpenError(
    createVideoOpenTrace(4, "C:\\Videos\\broken.mp4", "direct", false, 2000),
    4,
    2140,
    "decoder missing",
  )!;
  const errLine = formatVideoOpenTimingLog(failed, "error");
  expect(errLine).toContain("stage=error");
  expect(errLine).toContain("source=direct poster=0");
  expect(errLine).toContain("to_loaded=140ms");
  expect(errLine).toContain("error=\"decoder missing\"");
});

test("floating bars clamp oversized widths and flip sub-bar cleanly at top/bottom edges", () => {
  // Full-screen selection on a narrow 800x600 viewport with an oversized 950px toolbar.
  const full = computeFloatingBarLayout({ x: 0, y: 0, w: 800, h: 600 }, 800, 600, 950, 44, 520, 40, true);
  expect(full.mainLeft).toBeGreaterThanOrEqual(8);
  expect(full.mainTop).toBeGreaterThanOrEqual(8);
  expect(full.mainTop + 44).toBeLessThanOrEqual(600 - 8);
  expect(full.subLeft).toBeGreaterThanOrEqual(8);
  expect(full.subLeft + 520).toBeLessThanOrEqual(800 - 8);
  expect(full.subTop).toBeGreaterThanOrEqual(8);
  expect(full.subTop + 40).toBeLessThanOrEqual(600 - 8);

  // Selection near top edge where main bar is placed above/inside near top: sub-bar must flip below main bar instead of colliding or going negative.
  const nearTop = computeFloatingBarLayout({ x: 40, y: 20, w: 300, h: 560 }, 800, 600, 620, 40, 320, 34, true);
  expect(nearTop.mainTop).toBeGreaterThanOrEqual(8);
  expect(nearTop.subTop).toBeGreaterThanOrEqual(8);
  expect(nearTop.subTop + 34).toBeLessThanOrEqual(600 - 8);

  // Selection near bottom-right corner on 1280x800: main bar above selection, sub-bar above main bar, both strictly inside [8, max-8].
  const bottomRight = computeFloatingBarLayout({ x: 960, y: 660, w: 300, h: 130 }, 1280, 800, 660, 40, 380, 34, true);
  expect(bottomRight.mainLeft).toBeGreaterThanOrEqual(8);
  expect(bottomRight.mainLeft + 660).toBeLessThanOrEqual(1280 - 8);
  expect(bottomRight.subLeft).toBeGreaterThanOrEqual(8);
  expect(bottomRight.subLeft + 380).toBeLessThanOrEqual(1280 - 8);
  expect(bottomRight.subTop + 34).toBeLessThanOrEqual(bottomRight.mainTop);
  expect(bottomRight.subTop).toBeGreaterThanOrEqual(8);
});

test("computeScrollBarPosition keeps scroll capture bar inside target display bounds", () => {
  // Primary monitor: selection near bottom-right edge should flip bar above selection and clamp X.
  const primary = { origin: { x: 0, y: 0 }, size: { width: 1280, height: 760 } };
  const p1 = computeScrollBarPosition({ x: 900, y: 500, w: 360, h: 240 }, primary, 604, 58);
  expect(p1.x).toBeGreaterThanOrEqual(12);
  expect(p1.x + 604).toBeLessThanOrEqual(1280 - 12);
  expect(p1.y).toBeGreaterThanOrEqual(12);
  expect(p1.y + 58).toBeLessThanOrEqual(760 - 12);

  // Secondary monitor on the left (negative origin X): bar must stay inside [-1920 + 12, -604 - 12].
  const leftDisplay = { origin: { x: -1920, y: 0 }, size: { width: 1920, height: 1040 } };
  const p2 = computeScrollBarPosition({ x: -1900, y: 10, w: 400, h: 980 }, leftDisplay, 604, 58);
  expect(p2.x).toBeGreaterThanOrEqual(-1920 + 12);
  expect(p2.x + 604).toBeLessThanOrEqual(0 - 12);
  expect(p2.y).toBeGreaterThanOrEqual(12);
  expect(p2.y + 58).toBeLessThanOrEqual(1040 - 12);
});

test("resolveOverlaySafeArea and computeFloatingBarLayout keep menus clear of Windows taskbar and warm-reuse bounds", () => {
  const monBounds = { origin: { x: 0, y: 0 }, size: { width: 1280, height: 800 } };
  const visBottomTaskbar = { origin: { x: 0, y: 0 }, size: { width: 1280, height: 752 } };

  // Even when overlayMeasuredBounds is unmeasured (0x0) or full 1280x800, safeArea caps Y to 752 above the 48pt taskbar.
  const safe = resolveOverlaySafeArea({ width: 0, height: 0 }, monBounds, visBottomTaskbar);
  expect(safe).toEqual({ x: 0, y: 0, w: 1280, h: 752 });

  // With the selection ending at 720, the bar below it spans 728..770:
  // it fits the full screen (bottom limit 792) but overlaps the taskbar starting at 752.
  const nearBottomSel: Rect = { x: 820, y: 540, w: 450, h: 180 };
  const unsafeLayout = computeFloatingBarLayout(
    nearBottomSel,
    1280,
    800,
    DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.width,
    DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.height,
    estimateOverlaySubBarWidth("none", true),
    34,
    true,
  );
  const unsafeBottom = unsafeLayout.mainTop + DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.height;
  expect(unsafeBottom).toBeGreaterThan(752);
  expect(unsafeBottom).toBeLessThanOrEqual(800 - 8);

  const safeLayout = computeFloatingBarLayout(
    nearBottomSel,
    1280,
    800,
    DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.width,
    DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.height,
    estimateOverlaySubBarWidth("none", true),
    34,
    true,
    safe,
  );
  expect(safeLayout.mainLeft).toBeGreaterThanOrEqual(8);
  expect(safeLayout.mainLeft + DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.width).toBeLessThanOrEqual(1280 - 8);
  expect(safeLayout.mainTop + DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.height).toBeLessThanOrEqual(752 - 8);
  expect(safeLayout.subLeft + estimateOverlaySubBarWidth("none", true)).toBeLessThanOrEqual(1280 - 8);
  expect(safeLayout.subTop + 34).toBeLessThanOrEqual(752 - 8);

  // Left-docked taskbar (origin.x = 56): menus must not land in [0, 56).
  const visLeftTaskbar = { origin: { x: 56, y: 0 }, size: { width: 1224, height: 800 } };
  const leftSafe = resolveOverlaySafeArea({ width: 1280, height: 800 }, monBounds, visLeftTaskbar);
  expect(leftSafe).toEqual({ x: 56, y: 0, w: 1224, h: 800 });
  const leftEdgeLayout = computeFloatingBarLayout(
    { x: 0, y: 100, w: 120, h: 120 },
    1280,
    800,
    700,
    42,
    300,
    34,
    true,
    leftSafe,
  );
  expect(leftEdgeLayout.mainLeft).toBeGreaterThanOrEqual(56 + 8);
  expect(leftEdgeLayout.subLeft).toBeGreaterThanOrEqual(56 + 8);
});

test("estimateOverlaySubBarWidth never underestimates more-tools or combined sub-bar, and OCR panel clamps to 440pt height", () => {
  // 5 Chinese text buttons in MORE_TOOL_ITEMS total ~405pt; estimate must stay >= 420pt (previously 296pt caused right overflow).
  expect(estimateOverlaySubBarWidth("none", true)).toBeGreaterThanOrEqual(420);
  expect(estimateOverlaySubBarWidth("watermark", false)).toBeGreaterThanOrEqual(420);
  expect(estimateOverlaySubBarWidth("watermark", true)).toBeGreaterThan(
    estimateOverlaySubBarWidth("watermark", false) + 400,
  );

  const safe: Rect = { x: 0, y: 0, w: 1280, h: 752 };
  const ocrRect = computeOverlayOcrPanelRect({ x: 1050, y: 560, w: 200, h: 160 }, safe);
  expect(ocrRect.left + ocrRect.width).toBeLessThanOrEqual(1280 - 8);
  expect(ocrRect.top + ocrRect.maxHeight).toBeLessThanOrEqual(752 - 8);
});

test("matchFrozenMonitorDisplay resolves mixed-DPI adjacent monitors without +12px left-monitor bleed and passes display id", () => {
  const displays = [
    {
      id: "disp-primary",
      primary: true,
      scaleFactor: 2,
      bounds: { origin: { x: 0, y: 0 }, size: { width: 1280, height: 800 } },
      visibleBounds: { origin: { x: 0, y: 0 }, size: { width: 1280, height: 752 } },
    },
    {
      id: "disp-right",
      primary: false,
      scaleFactor: 1,
      // Logical abutting origin right after 1280pt primary, while Win32 physical origin is x=2560.
      bounds: { origin: { x: 1280, y: 0 }, size: { width: 1280, height: 720 } },
      visibleBounds: { origin: { x: 1280, y: 0 }, size: { width: 1280, height: 680 } },
    },
  ];

  // Physical capture on the secondary right monitor (physX=2560, 1280x720 @ 100%).
  // Regression: old `physX < bx + bw + 12` gave primary (2560 < 2572) the -1e6 inside bonus and picked the wrong display!
  const matched = matchFrozenMonitorDisplay(displays, 2560, 0, 1280, 720);
  expect(matched.id).toBe("disp-right");
  expect(matched.bounds.size).toEqual({ width: 1280, height: 720 });
  expect(matched.visibleBounds.size).toEqual({ width: 1280, height: 680 });

  const optsWithDisplay = createRegionOverlayWindowOptions(1280, 0, 1280, 720, matched.id);
  expect(optsWithDisplay.display).toBe("disp-right");
  expect(createRegionOverlayWindowOptions(0, 0, 1280, 800).display).toBeUndefined();
});

test("resolveOverlayCopyAction avoids redundant back-to-back OpenClipboard when captureRegion already copied", () => {
  expect(resolveOverlayCopyAction(false, false, false)).toBe("abort_with_toast");
  // Fresh unannotated selection already copied during captureRegion => complete immediately without 2nd OpenClipboard race.
  expect(resolveOverlayCopyAction(false, true, true)).toBe("complete_from_region_commit");
  // Auto-copy disabled or transient contention during captureRegion => invoke copyLastCapture with retry.
  expect(resolveOverlayCopyAction(false, true, false)).toBe("invoke_copy_last_capture");
  // Already committed region (e.g., user drew annotations after initial commit) => must invoke copyLastCapture.
  expect(resolveOverlayCopyAction(true, true, true)).toBe("invoke_copy_last_capture");
});
