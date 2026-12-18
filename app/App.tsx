import { Canvas, Image, mount, PanResponder, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  Application,
  displays,
  GlobalShortcut,
  isAvailable,
  Tray,
  Window,
  type WindowOptions,
  type WindowRef,
} from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

import areaIcon from "./assets/icons/area_screenshot.svg";
import arrowIcon from "./assets/icons/arrow.svg";
import circleIcon from "./assets/icons/circle.svg";
import closeIcon from "./assets/icons/close.svg";
import copyIcon from "./assets/icons/copy.svg";
import lineIcon from "./assets/icons/line.svg";
import mosaicIcon from "./assets/icons/mosaic.svg";
import penIcon from "./assets/icons/pen.svg";
import pinIcon from "./assets/icons/pin.svg";
import rectIcon from "./assets/icons/rect.svg";
import saveIcon from "./assets/icons/save.svg";
import scanIcon from "./assets/icons/scan.svg";
import textIcon from "./assets/icons/text.svg";
import undoIcon from "./assets/icons/undo.svg";
import {
  applySelectionDrag,
  clampRectToBounds,
  computeArrowWings,
  computeFloatingBarLayout,
  extractImagePathFromArgs,
  findWindowRectAtPoint,
  getSelectionHandles,
  hitTestSelection,
  type DetectedWindow,
  type DragMode,
  type Rect,
} from "./selectionGeometry";
import {
  CAPTURE_SHORTCUTS,
  createMainCapsuleWindowOptions,
  createMediaStudioWindowOptions,
  createRecordingBarWindowOptions,
  createRegionOverlayWindowOptions,
  createSettingsWindowOptions,
  createStickyWindowOptions,
  createViewerWindowOptions,
} from "./windowOptions";
import { loadMediaFile, MediaStudioWindow } from "./MediaStudioWindow";
import {
  getConfiguredRecordFps,
  isFloatingCapsuleEnabled,
  loadPreferences,
  SettingsWindow,
} from "./SettingsWindow";
import { activeThemeId, getTheme, registerThemeChangedHandler } from "./theme";
import { openDirectImageFile, refreshGallery, setPinImageHandler, ViewerWindow } from "./ViewerWindow";

type ToolId = "none" | "rect" | "circle" | "arrow" | "line" | "pen" | "step" | "mosaic" | "blur" | "text";
type OverlayStage = "idle" | "dragging" | "selected";

interface ColorSampleResult {
  ok: boolean;
  x: number;
  y: number;
  r: number;
  g: number;
  b: number;
  hex: string;
  hexPlain: string;
  rgb: string;
  loupeUrl: string;
}

interface CaptureResult {
  ok: boolean;
  width: number;
  height: number;
  filePath: string;
  previewUrl: string;
  captureMs: number;
  clipboardMs: number;
  error?: string | null;
}

interface FreezeResult {
  ok: boolean;
  originX: number;
  originY: number;
  width: number;
  height: number;
  previewUrl: string;
  windows?: DetectedWindow[];
  elapsedMs: number;
  error?: string | null;
}

interface CopyResult {
  ok: boolean;
  deduplicated: boolean;
  elapsedMs: number;
  message: string;
}

interface AnnotationResult {
  ok: boolean;
  previewUrl: string;
  undoDepth: number;
  elapsedMs: number;
  message: string;
}

interface SaveResult {
  ok: boolean;
  filePath: string;
  message: string;
}

interface OcrResult {
  ok: boolean;
  text: string;
  elapsedMs: number;
  error?: string | null;
}

interface RecordStatusResult {
  ok: boolean;
  recording: boolean;
  paused: boolean;
  elapsedSec: number;
  filePath: string;
  message: string;
}

// Design tokens & palette now resolve dynamically via getTheme() in ./theme.ts

const BTN_TRANSITION = {
  transitionProperty: "background-color, border-color, opacity, transform",
  transitionDuration: "110ms",
  transitionTimingFunction: "ease-out",
} as const;

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

// Snipaste-style standard tool ordering + Pen / Step / Blur
const TOOL_ITEMS: ReadonlyArray<{ id: ToolId; label: string; icon?: typeof rectIcon; badge?: string }> = [
  { id: "rect", label: "矩形", icon: rectIcon },
  { id: "circle", label: "椭圆", icon: circleIcon },
  { id: "arrow", label: "箭头", icon: arrowIcon },
  { id: "line", label: "直线", icon: lineIcon },
  { id: "pen", label: "画笔", icon: penIcon },
  { id: "step", label: "序号步标", badge: "①" },
  { id: "mosaic", label: "马赛克", icon: mosaicIcon },
  { id: "blur", label: "模糊", badge: "雾" },
  { id: "text", label: "文字", icon: textIcon },
];

const COLOR_SWATCHES: ReadonlyArray<string> = [
  "#EF4444",
  "#F59E0B",
  "#10B981",
  "#3B82F6",
  "#8B5CF6",
  "#18181B",
];

const THICKNESS_DOTS: ReadonlyArray<{ label: string; value: number; dotSize: number }> = [
  { label: "细", value: 3, dotSize: 5 },
  { label: "中", value: 5, dotSize: 9 },
  { label: "粗", value: 9, dotSize: 13 },
];

// Shared reactive state across windows
const statusHint = signal<string>("就绪");
const previewUrl = signal<string>("");
const annotatedUrl = signal<string>("");
const imgWidth = signal<number>(0);
const imgHeight = signal<number>(0);
const undoDepth = signal<number>(0);

const activeTool = signal<ToolId>("none");
const activeColor = signal<string>("#EF4444");
const activeThickness = signal<number>(5);
const annotationText = signal<string>("PixWit 标注");
const textFontSize = signal<number>(26);

const frozenUrl = signal<string>("");
const frozenOriginX = signal<number>(0);
const frozenOriginY = signal<number>(0);
const frozenWidth = signal<number>(1920);
const frozenHeight = signal<number>(1080);

const overlayStage = signal<OverlayStage>("idle");
const detectedWindows = signal<DetectedWindow[]>([]);
const hoverWindowRect = signal<Rect | null>(null);
const selRect = signal<Rect>({ x: 0, y: 0, w: 0, h: 0 });
const overlayBounds = signal<{ width: number; height: number }>({ width: 1920, height: 1080 });
const overlayScreenOrigin = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const regionCommitted = signal<boolean>(false);

const dragMode = signal<DragMode>("none");
const dragOrigin = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const dragStartRect = signal<Rect>({ x: 0, y: 0, w: 0, h: 0 });
const hoverZone = signal<DragMode>("new");

const annotStart = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const annotCurrent = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const freehandPoints = signal<Array<{ x: number; y: number }>>([]);
const stepCounter = signal<number>(1);
const isAnnotDragging = signal<boolean>(false);
const colorSample = signal<ColorSampleResult | null>(null);
const colorPointerPos = signal<{ x: number; y: number }>({ x: 0, y: 0 });

let lastColorSampleTs = 0;

const stickyBaseSize = signal<{ width: number; height: number }>({ width: 380, height: 240 });
const stickyZoom = signal<number>(1.0);
const stickyOpacity = signal<number>(1.0);
const stickyHover = signal<boolean>(false);

const overlayOcrText = signal<string | null>(null);
const overlayOcrMs = signal<number>(0);
const recState = signal<{ recording: boolean; paused: boolean; elapsedSec: number }>({
  recording: false,
  paused: false,
  elapsedSec: 0,
});
const toastMessage = signal<string | null>(null);

let recPollTimer: number | undefined;
let toastTimer: number | undefined;
let suppressCancelRestore = false;

function showToast(msg: string) {
  statusHint.set(msg);
  toastMessage.set(msg);
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => toastMessage.set(null), 2200);
}

function getCapsuleDefaultPosition(): { x: number; y: number } {
  if (!isAvailable) {
    return { x: 20, y: 200 };
  }
  const list = displays();
  const primary = list.find((d) => d.primary) ?? list[0];
  if (!primary) {
    return { x: 20, y: 200 };
  }
  const vb = primary.visibleBounds;
  return {
    x: vb.origin.x + vb.size.width - 68,
    y: vb.origin.y + Math.max(40, Math.round((vb.size.height - 92) * 0.45)),
  };
}

function showCapsule(force = false) {
  if (!isAvailable) return;
  if (!force && !isFloatingCapsuleEnabled()) {
    return;
  }
  const mainWin = Window.get("main");
  if (mainWin) {
    mainWin.show();
    mainWin.focus();
  }
}

function findMonitorLogicalBounds(physX: number, physY: number, physW: number, physH: number) {
  const list = isAvailable ? displays() : [];
  if (list.length === 0) {
    return { origin: { x: physX, y: physY }, size: { width: physW, height: physH } };
  }
  const cx = physX + physW * 0.5;
  const cy = physY + physH * 0.5;
  let best = list.find((d) => d.primary) ?? list[0];
  let bestDist = Number.POSITIVE_INFINITY;

  for (const d of list) {
    const sf = d.scaleFactor || 1;
    const bx = d.bounds.origin.x * sf;
    const by = d.bounds.origin.y * sf;
    const bw = d.bounds.size.width * sf;
    const bh = d.bounds.size.height * sf;
    const inside = physX >= bx - 12 && physX < bx + bw + 12 && physY >= by - 12 && physY < by + bh + 12;
    const dcx = bx + bw * 0.5;
    const dcy = by + bh * 0.5;
    const dist = Math.hypot(cx - dcx, cy - dcy) - (inside ? 1_000_000 : 0);
    if (dist < bestDist) {
      bestDist = dist;
      best = d;
    }
  }
  return best.bounds;
}

function hideCapsule() {
  if (!isAvailable) return;
  Window.get("main")?.hide();
}

function openWindowSafely(
  component: Parameters<typeof Window.open>[0],
  options: WindowOptions,
  errorHint: string,
): WindowRef | null {
  try {
    const win = Window.open(component, options);
    setTimeout(() => {
      try {
        PixWitCore.applyThemeIcon(activeThemeId());
      } catch {
        // Ignore outside native runtime
      }
    }, 120);
    return win;
  } catch (err) {
    statusHint.set(errorHint);
    showCapsule();
    console.error(err);
    return null;
  }
}

function closeOverlaySilently(restoreCapsule: boolean) {
  suppressCancelRestore = true;
  try {
    if (isAvailable) {
      Window.get("region-selector")?.close();
    }
    if (restoreCapsule) {
      PixWitCore.clearCaptureBuffers();
      showCapsule();
    }
  } finally {
    suppressCancelRestore = false;
  }
}

function executeFreezeAndOpenOverlay(preselectFullScreen = false) {
  const res = parseJson<FreezeResult>(PixWitCore.freezeScreen(), {
    ok: false,
    originX: 0,
    originY: 0,
    width: 0,
    height: 0,
    previewUrl: "",
    elapsedMs: 0,
    error: "冻结屏幕失败",
  });
  if (!res.ok) {
    statusHint.set(res.error ?? "冻结失败");
    showCapsule();
    return;
  }

  const wins = Array.isArray(res.windows)
    ? res.windows
    : parseJson<DetectedWindow[]>(PixWitCore.listVisibleWindows(), []);
  detectedWindows.set(wins);
  hoverWindowRect.set(null);

  frozenUrl.set(res.previewUrl);
  frozenOriginX.set(res.originX);
  frozenOriginY.set(res.originY);
  frozenWidth.set(res.width);
  frozenHeight.set(res.height);

  activeTool.set("none");
  regionCommitted.set(false);
  annotatedUrl.set("");
  overlayOcrText.set(null);
  undoDepth.set(0);
  stepCounter.set(1);
  freehandPoints.set([]);
  colorSample.set(null);
  dragMode.set("none");
  isAnnotDragging.set(false);

  const mb = findMonitorLogicalBounds(res.originX, res.originY, res.width, res.height);
  if (preselectFullScreen) {
    selRect.set({ x: 0, y: 0, w: mb.size.width, h: mb.size.height });
    overlayStage.set("selected");
  } else {
    selRect.set({ x: 0, y: 0, w: 0, h: 0 });
    overlayStage.set("idle");
  }

  if (isAvailable) {
    const overlayOpts = createRegionOverlayWindowOptions(
      mb.origin.x,
      mb.origin.y,
      mb.size.width,
      mb.size.height,
    );
    const overlayWin = openWindowSafely(
      RegionSelectorOverlay,
      overlayOpts,
      "选区窗口打开失败",
    );
    if (overlayWin) {
      overlayScreenOrigin.set({ x: mb.origin.x, y: mb.origin.y });
      overlayWin.focus();
      overlayWin.on("close", () => {
        if (!suppressCancelRestore) {
          statusHint.set("已取消");
          showCapsule();
        }
      });
    }
  }
}

function startCaptureFlow(preselectFullScreen = false) {
  if (isAvailable) {
    if (isFloatingCapsuleEnabled()) {
      hideCapsule();
      setTimeout(() => executeFreezeAndOpenOverlay(preselectFullScreen), 24);
    } else {
      executeFreezeAndOpenOverlay(preselectFullScreen);
    }
  } else {
    executeFreezeAndOpenOverlay(preselectFullScreen);
  }
}

function ensureRegionCommitted(): boolean {
  if (regionCommitted()) {
    return true;
  }
  const r = selRect();
  if (r.w < 4 || r.h < 4) {
    return false;
  }
  const ob = overlayBounds();
  const sx = ob.width > 0 ? frozenWidth() / ob.width : 1;
  const sy = ob.height > 0 ? frozenHeight() / ob.height : 1;
  const cropX = frozenOriginX() + Math.round(r.x * sx);
  const cropY = frozenOriginY() + Math.round(r.y * sy);
  const cropW = Math.max(8, Math.round(r.w * sx));
  const cropH = Math.max(8, Math.round(r.h * sy));

  const res = parseJson<CaptureResult>(PixWitCore.captureRegion(cropX, cropY, cropW, cropH), {
    ok: false,
    width: 0,
    height: 0,
    filePath: "",
    previewUrl: "",
    captureMs: 0,
    clipboardMs: 0,
    error: "区域裁剪失败",
  });
  if (!res.ok) {
    statusHint.set(res.error ?? "区域裁剪失败");
    return false;
  }

  imgWidth.set(res.width);
  imgHeight.set(res.height);
  previewUrl.set(res.previewUrl);
  annotatedUrl.set(res.previewUrl);
  regionCommitted.set(true);
  undoDepth.set(0);
  return true;
}

function handleToggleTool(tool: ToolId) {
  if (activeTool() === tool) {
    activeTool.set("none");
    return;
  }
  if (!ensureRegionCommitted()) {
    return;
  }
  activeTool.set(tool);
}

function handleUndo() {
  const res = parseJson<AnnotationResult>(PixWitCore.undoAnnotation(), {
    ok: false,
    previewUrl: "",
    undoDepth: 0,
    elapsedMs: 0,
    message: "撤销失败",
  });
  if (res.ok) {
    previewUrl.set(res.previewUrl);
    annotatedUrl.set(res.previewUrl);
    undoDepth.set(res.undoDepth);
    statusHint.set("已撤销");
  } else {
    statusHint.set(res.message);
  }
}

function handleOverlayCopy() {
  if (!ensureRegionCommitted()) {
    return;
  }
  const res = parseJson<CopyResult>(PixWitCore.copyLastCapture(), {
    ok: false,
    deduplicated: false,
    elapsedMs: 0,
    message: "复制失败",
  });
  if (!res.ok) {
    showToast(res.message);
    return;
  }
  showToast("已复制到剪贴板");
  closeOverlaySilently(true);
}

function handleOverlaySave() {
  if (!ensureRegionCommitted()) {
    return;
  }
  const res = parseJson<SaveResult>(PixWitCore.saveCurrentPng(), {
    ok: false,
    filePath: "",
    message: "保存失败",
  });
  showToast(res.ok ? "已保存 PNG 到图片目录" : res.message);
  if (res.ok) {
    closeOverlaySilently(true);
  }
}

function handleOverlayPin() {
  if (!ensureRegionCommitted()) {
    return;
  }
  const r = selRect();
  const origin = overlayScreenOrigin();
  const stickyX = origin.x + r.x;
  const stickyY = origin.y + r.y;

  stickyBaseSize.set({
    width: Math.max(80, Math.round(r.w)),
    height: Math.max(60, Math.round(r.h)),
  });
  stickyZoom.set(1.0);
  stickyOpacity.set(1.0);
  stickyHover.set(false);

  closeOverlaySilently(false);
  if (isAvailable) {
    openWindowSafely(
      StickyNoteView,
      createStickyWindowOptions(stickyX, stickyY, r.w, r.h),
      "贴图窗口打开失败",
    );
  }
  statusHint.set("已贴图");
}

function handleCancelRegion() {
  statusHint.set("已取消");
  closeOverlaySilently(true);
}

function handleStickyCopy() {
  const res = parseJson<CopyResult>(PixWitCore.copyLastCapture(), {
    ok: false,
    deduplicated: false,
    elapsedMs: 0,
    message: "复制失败",
  });
  showToast(res.ok ? "已复制到剪贴板" : res.message);
}

function handleStickySave() {
  const res = parseJson<SaveResult>(PixWitCore.saveCurrentPng(), {
    ok: false,
    filePath: "",
    message: "保存失败",
  });
  showToast(res.ok ? "已保存 PNG" : res.message);
}

function handleOpenHistory() {
  PixWitCore.openHistoryFolder();
}

function openMediaStudio(path?: string) {
  if (!isAvailable) return;
  const win = openWindowSafely(MediaStudioWindow, createMediaStudioWindowOptions(), "视频剪辑窗打开失败");
  if (win) {
    win.focus();
    if (path) {
      setTimeout(() => loadMediaFile(path), 16);
    }
  }
}

function startRecordingTimer() {
  if (recPollTimer !== undefined) {
    clearInterval(recPollTimer);
  }
  recPollTimer = setInterval(() => {
    const st = parseJson<RecordStatusResult>(PixWitCore.getRecordingStatus(), {
      ok: false,
      recording: false,
      paused: false,
      elapsedSec: 0,
      filePath: "",
      message: "",
    });
    recState.set({ recording: st.recording, paused: st.paused, elapsedSec: st.elapsedSec });
    if (!st.recording && recPollTimer !== undefined) {
      clearInterval(recPollTimer);
      recPollTimer = undefined;
    }
  }, 500);
}

function startScreenRecording(x: number, y: number, w: number, h: number) {
  const res = parseJson<RecordStatusResult>(PixWitCore.startRecording(x, y, w, h, getConfiguredRecordFps()), {
    ok: false,
    recording: false,
    paused: false,
    elapsedSec: 0,
    filePath: "",
    message: "启动录屏失败",
  });
  if (!res.ok) {
    statusHint.set(res.message);
    showCapsule();
    return;
  }
  recState.set({ recording: true, paused: false, elapsedSec: 0 });
  startRecordingTimer();
  if (isAvailable) {
    openWindowSafely(RecordingBarView, createRecordingBarWindowOptions(), "录屏状态条打开失败");
  }
}

function startFullscreenRecording(scope: "cursor" | "virtual" = "cursor") {
  const b = parseJson<{ x: number; y: number; width: number; height: number }>(
    PixWitCore.getRecordingTargetBounds(scope),
    { x: 0, y: 0, width: 1920, height: 1080 },
  );
  hideCapsule();
  setTimeout(() => startScreenRecording(b.x, b.y, b.width, b.height), 80);
}

function handleOverlayRecord() {
  const r = selRect();
  const ob = overlayBounds();
  const sx = ob.width > 0 ? frozenWidth() / ob.width : 1;
  const sy = ob.height > 0 ? frozenHeight() / ob.height : 1;
  const rx = frozenOriginX() + Math.round(r.x * sx);
  const ry = frozenOriginY() + Math.round(r.y * sy);
  const rw = Math.max(32, Math.round(r.w * sx));
  const rh = Math.max(32, Math.round(r.h * sy));
  closeOverlaySilently(false);
  setTimeout(() => startScreenRecording(rx, ry, rw, rh), 80);
}

function handleOverlayOcr() {
  if (!ensureRegionCommitted()) {
    return;
  }
  statusHint.set("正在离线识别文字...");
  setTimeout(() => {
    const res = parseJson<OcrResult>(PixWitCore.ocrCurrentCapture(), {
      ok: false,
      text: "",
      elapsedMs: 0,
      error: "OCR 失败",
    });
    if (res.ok) {
      overlayOcrMs.set(res.elapsedMs);
      overlayOcrText.set(res.text || "(未检测到文字)");
      statusHint.set(`OCR 完成 (${Math.round(res.elapsedMs)}ms)`);
    } else {
      overlayOcrText.set(res.error ?? "OCR 失败");
      statusHint.set(res.error ?? "OCR 失败");
    }
  }, 16);
}

function openGalleryViewer() {
  if (!isAvailable) return;
  const win = openWindowSafely(ViewerWindow, createViewerWindowOptions(), "图片查看器打开失败");
  if (win) {
    win.focus();
    setTimeout(() => refreshGallery(), 16);
  }
}

function resolveLaunchImagePath(args: ReadonlyArray<string>, cwd?: string): string | null {
  const found = extractImagePathFromArgs(args);
  if (!found) return null;
  if (/^[A-Za-z]:[\\/]/.test(found) || found.startsWith("\\\\") || found.startsWith("/")) {
    return found;
  }
  const base = (cwd ?? "").trim().replace(/[\\/]+$/, "");
  return base ? `${base}\\${found}` : found;
}

function openImageFileInViewer(filePath: string) {
  if (!isAvailable || !filePath) return;
  try {
    PixWitCore.logViewerEvent(`openImageFileInViewer: ${filePath}`);
    openDirectImageFile(filePath);
  } catch (err) {
    PixWitCore.logViewerEvent(`openDirectImageFile error: ${String(err)}`);
  }
  const existing = Window.get("gallery-viewer");
  const win = existing ?? openWindowSafely(ViewerWindow, createViewerWindowOptions(), "图片查看器打开失败");
  if (win) {
    win.restore();
    win.show();
    win.focus();
  }
}

function pinImageFileToSticky(filePath: string) {
  if (!isAvailable || !filePath) return;
  const res = parseJson<{ ok: boolean; width: number; height: number; previewUrl: string; error?: string | null }>(
    PixWitCore.loadImageFileAsCapture(filePath),
    { ok: false, width: 0, height: 0, previewUrl: "", error: "读取图片失败" },
  );
  if (!res.ok || !res.previewUrl) {
    statusHint.set(res.error ?? "贴图加载失败");
    return;
  }

  const list = displays();
  const primary = list.find((d) => d.primary) ?? list[0];
  const screenW = primary?.bounds.size.width ?? 1920;
  const screenH = primary?.bounds.size.height ?? 1080;
  const sf = primary?.scaleFactor || 1;
  let w = Math.max(80, Math.round(res.width / sf));
  let h = Math.max(60, Math.round(res.height / sf));
  const maxW = Math.min(720, Math.round(screenW * 0.65));
  const maxH = Math.min(540, Math.round(screenH * 0.65));
  if (w > maxW || h > maxH) {
    const ratio = Math.min(maxW / w, maxH / h);
    w = Math.max(80, Math.round(w * ratio));
    h = Math.max(60, Math.round(h * ratio));
  }
  const x = (primary?.bounds.origin.x ?? 0) + Math.round((screenW - w) * 0.5);
  const y = (primary?.bounds.origin.y ?? 0) + Math.round((screenH - h) * 0.5);

  imgWidth.set(res.width);
  imgHeight.set(res.height);
  previewUrl.set(res.previewUrl);
  stickyBaseSize.set({ width: w, height: h });
  stickyZoom.set(1.0);
  stickyOpacity.set(1.0);
  stickyHover.set(false);
  openWindowSafely(StickyNoteView, createStickyWindowOptions(x, y, w, h), "贴图窗口打开失败");
}

function pinClipboardToSticky() {
  if (!isAvailable) return;
  const res = parseJson<{
    ok: boolean;
    kind: string;
    width: number;
    height: number;
    previewUrl: string;
    error?: string | null;
  }>(PixWitCore.loadClipboardToPin(), {
    ok: false,
    kind: "",
    width: 0,
    height: 0,
    previewUrl: "",
    error: "剪贴板为空或不可读",
  });
  if (!res.ok || !res.previewUrl) {
    statusHint.set(res.error ?? "剪贴板没有可贴图的内容");
    return;
  }

  const list = displays();
  const primary = list.find((d) => d.primary) ?? list[0];
  const screenW = primary?.bounds.size.width ?? 1920;
  const screenH = primary?.bounds.size.height ?? 1080;
  const sf = primary?.scaleFactor || 1;
  let w = Math.max(120, Math.round(res.width / sf));
  let h = Math.max(72, Math.round(res.height / sf));
  const maxW = Math.min(720, Math.round(screenW * 0.65));
  const maxH = Math.min(540, Math.round(screenH * 0.65));
  if (w > maxW || h > maxH) {
    const ratio = Math.min(maxW / w, maxH / h);
    w = Math.max(120, Math.round(w * ratio));
    h = Math.max(72, Math.round(h * ratio));
  }
  const x = (primary?.bounds.origin.x ?? 0) + Math.round((screenW - w) * 0.5);
  const y = (primary?.bounds.origin.y ?? 0) + Math.round((screenH - h) * 0.5);

  imgWidth.set(res.width);
  imgHeight.set(res.height);
  previewUrl.set(res.previewUrl);
  stickyBaseSize.set({ width: w, height: h });
  stickyZoom.set(1.0);
  stickyOpacity.set(1.0);
  stickyHover.set(false);
  openWindowSafely(StickyNoteView, createStickyWindowOptions(x, y, w, h), "剪贴板贴图打开失败");
}

function openSettingsWindow() {
  if (!isAvailable) return;
  loadPreferences();
  const win = openWindowSafely(SettingsWindow, createSettingsWindowOptions(), "设置窗口打开失败");
  win?.focus();
}

function syncTrayMenu() {
  if (!isAvailable) return;
  const theme = getTheme();
  Tray.set({
    icon: theme.brandIcon,
    tooltip: "PixWit · Alt+W 截图",
    menu: [
      { label: "区域截图 (Alt+W)", onSelect: () => startCaptureFlow(false) },
      { label: "全屏截图", onSelect: () => startCaptureFlow(true) },
      { label: "剪贴板直贴为贴图", onSelect: pinClipboardToSticky },
      { label: "录屏：当前显示器", onSelect: () => startFullscreenRecording("cursor") },
      { label: "录屏：全跨屏虚拟桌面", onSelect: () => startFullscreenRecording("virtual") },
      { label: "视频剪辑 / GIF 导出", onSelect: () => openMediaStudio() },
      { label: "历史画廊 / 图片查看器", onSelect: openGalleryViewer },
      { label: "偏好设置", onSelect: openSettingsWindow },
      { label: "显示悬浮胶囊", onSelect: () => showCapsule(true) },
      { label: "打开历史目录", onSelect: handleOpenHistory },
      { type: "separator" },
      { label: "退出 PixWit", onSelect: () => Application.quit() },
    ],
  });
}

let desktopInitialized = false;
let pendingOpenTimer: number | undefined;
function initDesktopIntegrations() {
  if (!isAvailable || desktopInitialized) {
    return;
  }
  desktopInitialized = true;
  Application.setQuitMode("explicit");
  setPinImageHandler(pinImageFileToSticky);
  registerThemeChangedHandler(() => syncTrayMenu());
  loadPreferences();
  if (!isFloatingCapsuleEnabled()) {
    setTimeout(() => hideCapsule(), 0);
  }

  let launchArgs: string[] = [];
  let launchCwd = "";
  try {
    const launchInfo = Application.launch();
    launchArgs = launchInfo?.args ?? [];
    launchCwd = launchInfo?.cwd ?? "";
  } catch (err) {
    PixWitCore.logViewerEvent(`Application.launch() error: ${String(err)}`);
    launchArgs = [];
  }
  const rustArgs = parseJson<string[]>(PixWitCore.getLaunchArgs(), []);
  PixWitCore.logViewerEvent(`initDesktop launchArgs=${JSON.stringify(launchArgs)} rustArgs=${JSON.stringify(rustArgs)}`);
  const initialImg =
    resolveLaunchImagePath(launchArgs, launchCwd) ??
    resolveLaunchImagePath(rustArgs);
  if (initialImg) {
    setTimeout(() => openImageFileInViewer(initialImg), 16);
  }

  try {
    Application.on("secondInstance", (payload) => {
      PixWitCore.logViewerEvent(`secondInstance: ${JSON.stringify(payload)}`);
      const nextImg = resolveLaunchImagePath(payload?.args ?? [], payload?.cwd);
      if (nextImg) {
        openImageFileInViewer(nextImg);
      } else {
        openGalleryViewer();
      }
    });

    Application.on("openFiles", (payload) => {
      PixWitCore.logViewerEvent(`openFiles: ${JSON.stringify(payload)}`);
      const nextImg = resolveLaunchImagePath(payload?.paths ?? []);
      if (nextImg) {
        openImageFileInViewer(nextImg);
      }
    });
  } catch (err) {
    PixWitCore.logViewerEvent(`listener attach error: ${String(err)}`);
  }

  syncTrayMenu();

  GlobalShortcut.unregisterAll();
  void Promise.all(CAPTURE_SHORTCUTS.map((key) => GlobalShortcut.register(key, () => startCaptureFlow(false))));

  if (pendingOpenTimer !== undefined) {
    clearInterval(pendingOpenTimer);
  }
  pendingOpenTimer = setInterval(() => {
    const pending = PixWitCore.takePendingOpenFile().trim();
    if (pending) {
      PixWitCore.logViewerEvent(`ipcPendingOpen: ${pending}`);
      openImageFileInViewer(pending);
    }
  }, 180);

  Application.on("quit", () => {
    if (recState().recording) {
      PixWitCore.stopRecording();
    }
    if (pendingOpenTimer !== undefined) {
      clearInterval(pendingOpenTimer);
      pendingOpenTimer = undefined;
    }
    GlobalShortcut.unregisterAll();
  });
}

// 1. 迷你悬浮胶囊（48×92 烟熏玻璃入口，无 DWM 矩形毛玻璃底角）
function MainCapsuleView() {
  initDesktopIntegrations();
  const T = getTheme();

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: T.glassSurface,
        borderRadius: 14,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: T.borderActiveViolet,
        padding: 5,
        gap: 5,
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      {/* 顶部微缩拖拽条 */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          width: "100%",
          height: 12,
          alignItems: "center",
          justifyContent: "center",
          cursor: "move",
        }}
      >
        <View
          style={{
            width: 18,
            height: 3,
            borderRadius: 999,
            backgroundColor: "rgba(255, 255, 255, 0.24)",
          }}
        />
      </View>

      {/* 截图入口 */}
      <Button
        onPress={() => startCaptureFlow(false)}
        tooltip="区域截图 (Alt+W)"
        accessibilityLabel="区域截图"
        hoverStyle={{ backgroundColor: T.accentHover, borderColor: T.violetTint }}
        activeStyle={{ backgroundColor: T.accentActive, transform: [{ scale: 0.94 }] }}
        style={{
          width: 38,
          height: 38,
          borderRadius: 10,
          borderCurve: "continuous",
          backgroundColor: T.accentSoftBg,
          borderWidth: 1,
          borderColor: T.borderActiveViolet,
          alignItems: "center",
          justifyContent: "center",
          ...BTN_TRANSITION,
        }}
      >
        <Image src={areaIcon} style={{ width: 20, height: 20, tintColor: "#F5F3FF" }} />
      </Button>

      {/* 收起到托盘 */}
      <Button
        onPress={hideCapsule}
        tooltip="隐藏到系统托盘"
        accessibilityLabel="隐藏到系统托盘"
        hoverStyle={{ backgroundColor: T.dangerHoverBg }}
        activeStyle={{ backgroundColor: "rgba(244, 63, 94, 0.34)", transform: [{ scale: 0.94 }] }}
        style={{
          width: 38,
          height: 20,
          borderRadius: 6,
          backgroundColor: "transparent",
          alignItems: "center",
          justifyContent: "center",
          ...BTN_TRANSITION,
        }}
      >
        <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: T.textSecondary }} />
      </Button>
    </View>
  );
}

function cursorForDragMode(mode: DragMode, tool: ToolId) {
  if (tool !== "none") return "crosshair" as const;
  switch (mode) {
    case "nw":
    case "se":
      return "nwse-resize" as const;
    case "ne":
    case "sw":
      return "nesw-resize" as const;
    case "n":
    case "s":
      return "ns-resize" as const;
    case "e":
    case "w":
      return "ew-resize" as const;
    case "move":
      return "move" as const;
    default:
      return "crosshair" as const;
  }
}

// 2. Snipaste 一体化全屏遮罩：自动窗口探测 + 8 手柄精调 + 原地实时标注与紧凑工具条
function RegionSelectorOverlay() {
  const T = getTheme();
  const overlayPan = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      const r = selRect();
      const tool = activeTool();

      if (overlayStage() === "selected" && tool !== "none") {
        if (e.locationX >= r.x && e.locationX <= r.x + r.w && e.locationY >= r.y && e.locationY <= r.y + r.h) {
          dragMode.set("annotate");
          annotStart.set({ x: e.locationX, y: e.locationY });
          annotCurrent.set({ x: e.locationX, y: e.locationY });
          if (tool === "pen") {
            freehandPoints.set([{ x: e.locationX, y: e.locationY }]);
          }
          isAnnotDragging.set(true);
        }
        return;
      }

      const mode: DragMode =
        overlayStage() === "idle" ? "new" : hitTestSelection(e.locationX, e.locationY, r, 10);

      if (regionCommitted()) {
        regionCommitted.set(false);
        annotatedUrl.set("");
        undoDepth.set(0);
      }

      dragMode.set(mode);
      dragOrigin.set({ x: e.locationX, y: e.locationY });
      dragStartRect.set(r);
      hoverWindowRect.set(null);
      overlayStage.set("dragging");

      if (mode === "new") {
        selRect.set({ x: Math.round(e.locationX), y: Math.round(e.locationY), w: 1, h: 1 });
      }
    },
    onPanResponderMove: (e) => {
      const mode = dragMode();
      if (mode === "none") return;

      if (mode === "annotate") {
        const r = selRect();
        const pt = {
          x: clampNum(e.locationX, r.x, r.x + r.w),
          y: clampNum(e.locationY, r.y, r.y + r.h),
        };
        annotCurrent.set(pt);
        if (activeTool() === "pen") {
          freehandPoints.update((pts) => {
            const last = pts[pts.length - 1];
            if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 2) {
              return [...pts, pt];
            }
            return pts;
          });
        }
        return;
      }

      const ob = overlayBounds();
      const next = applySelectionDrag(
        mode,
        dragStartRect(),
        dragOrigin().x,
        dragOrigin().y,
        e.locationX,
        e.locationY,
        ob.width,
        ob.height,
        16,
      );
      selRect.set(next);
    },
    onPanResponderRelease: (e) => {
      const mode = dragMode();
      dragMode.set("none");

      if (mode === "annotate") {
        isAnnotDragging.set(false);
        const tool = activeTool();
        const r = selRect();
        if (tool === "none" || r.w <= 0 || r.h <= 0 || imgWidth() <= 0 || imgHeight() <= 0) {
          return;
        }
        if (!ensureRegionCommitted()) {
          return;
        }

        const p1x = clampNum(Math.round(((annotStart().x - r.x) / r.w) * imgWidth()), 0, imgWidth() - 1);
        const p1y = clampNum(Math.round(((annotStart().y - r.y) / r.h) * imgHeight()), 0, imgHeight() - 1);
        const endX = clampNum(e.locationX, r.x, r.x + r.w);
        const endY = clampNum(e.locationY, r.y, r.y + r.h);
        const p2x = clampNum(Math.round(((endX - r.x) / r.w) * imgWidth()), 0, imgWidth() - 1);
        const p2y = clampNum(Math.round(((endY - r.y) / r.h) * imgHeight()), 0, imgHeight() - 1);

        const dpiScale = r.w > 0 ? imgWidth() / r.w : 1;
        const physThickness = Math.max(1, Math.round(activeThickness() * dpiScale));
        const physFontSize = Math.max(10, Math.round(textFontSize() * dpiScale));

        let rawResult = "";
        if (tool === "pen") {
          const pts = freehandPoints().map((pt) => [
            clampNum(Math.round(((pt.x - r.x) / r.w) * imgWidth()), 0, imgWidth() - 1),
            clampNum(Math.round(((pt.y - r.y) / r.h) * imgHeight()), 0, imgHeight() - 1),
          ]);
          freehandPoints.set([]);
          rawResult = PixWitCore.addFreehandStroke(JSON.stringify(pts), activeColor(), physThickness);
        } else if (tool === "step") {
          const stepNum = stepCounter();
          rawResult = PixWitCore.applyAnnotation("step", p2x, p2y, p2x, p2y, activeColor(), stepNum);
          stepCounter.set(stepNum + 1);
        } else if (tool === "text") {
          rawResult = PixWitCore.applyTextAnnotation(p2x, p2y, annotationText(), activeColor(), physFontSize);
        } else {
          rawResult = PixWitCore.applyAnnotation(tool, p1x, p1y, p2x, p2y, activeColor(), physThickness);
        }

        const res = parseJson<AnnotationResult>(rawResult, {
          ok: false,
          previewUrl: "",
          undoDepth: 0,
          elapsedMs: 0,
          message: "标注失败",
        });
        if (res.ok) {
          previewUrl.set(res.previewUrl);
          annotatedUrl.set(res.previewUrl);
          undoDepth.set(res.undoDepth);
          statusHint.set(res.message);
        } else {
          statusHint.set(res.message);
        }
        return;
      }

      if (mode === "none") return;

      const ob = overlayBounds();
      const dist = Math.hypot(e.locationX - dragOrigin().x, e.locationY - dragOrigin().y);
      if (mode === "new" && dist < 6) {
        const snapped =
          findWindowRectAtPoint(
            detectedWindows(),
            e.locationX,
            e.locationY,
            frozenOriginX(),
            frozenOriginY(),
            ob.width,
            ob.height,
            frozenWidth(),
            frozenHeight(),
          ) ?? { x: 0, y: 0, w: ob.width, h: ob.height };
        selRect.set(snapped);
        overlayStage.set("selected");
        return;
      }

      const finalRect = clampRectToBounds(selRect(), ob.width, ob.height, 16);
      selRect.set(finalRect);
      overlayStage.set("selected");
    },
  });

  const stage = () => overlayStage();
  const activeSelection = () => {
    if (stage() === "idle") {
      return hoverWindowRect();
    }
    const r = selRect();
    return r.w > 0 && r.h > 0 ? r : null;
  };
  const r = () => selRect();
  const ob = () => overlayBounds();
  const showToolbar = () => stage() === "selected" && r().w >= 12 && r().h >= 12;
  const subBarW = () => (activeTool() === "text" ? 420 : 252);
  const barLayout = () =>
    computeFloatingBarLayout(
      r(),
      ob().width,
      ob().height,
      658,
      40,
      subBarW(),
      34,
      activeTool() !== "none",
    );

  const sizePillText = () => {
    const cur = activeSelection();
    if (!cur) return "";
    const sx = ob().width > 0 ? frozenWidth() / ob().width : 1;
    const sy = ob().height > 0 ? frozenHeight() / ob().height : 1;
    return `${Math.round(cur.w * sx)} × ${Math.round(cur.h * sy)}`;
  };

  return (
    <View
      focusable
      onKeyDown={(e) => {
        const mod = e.modifiers.control || e.modifiers.platform;
        if (e.key === "Escape") {
          if (overlayOcrText() !== null) {
            overlayOcrText.set(null);
          } else if (activeTool() !== "none") {
            activeTool.set("none");
          } else if (stage() === "selected") {
            selRect.set({ x: 0, y: 0, w: 0, h: 0 });
            regionCommitted.set(false);
            annotatedUrl.set("");
            undoDepth.set(0);
            overlayStage.set("idle");
          } else {
            handleCancelRegion();
          }
          return;
        }
        if (mod && (e.key === "z" || e.key === "Z") && undoDepth() > 0) {
          handleUndo();
        } else if (stage() === "selected" && ((mod && (e.key === "c" || e.key === "C")) || e.key === "Enter")) {
          handleOverlayCopy();
        } else if (stage() === "idle") {
          const curSample = colorSample();
          if (e.key === "c" || e.key === "C") {
            if (curSample && curSample.ok) {
              const txt = e.modifiers.shift ? curSample.rgb : curSample.hex;
              PixWitCore.copyText(txt);
              showToast(`已复制色值 ${txt}`);
            }
          } else if (
            curSample &&
            (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")
          ) {
            const dx = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
            const dy = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
            const nx = clampNum(curSample.x + dx, 0, Math.max(0, frozenWidth() - 1));
            const ny = clampNum(curSample.y + dy, 0, Math.max(0, frozenHeight() - 1));
            const res = parseJson<ColorSampleResult | null>(PixWitCore.sampleFrozenPixel(nx, ny), null);
            if (res && res.ok) colorSample.set(res);
          }
        }
      }}
      onLayout={(e) => {
        overlayBounds.set({ width: e.bounds.size.width, height: e.bounds.size.height });
        const origin = Window.get("region-selector")?.state()?.bounds.origin;
        if (origin) {
          overlayScreenOrigin.set({ x: origin.x, y: origin.y });
        }
      }}
      style={{ flex: 1, backgroundColor: "transparent" }}
    >
      {frozenUrl() ? (
        <Image
          src={frozenUrl()}
          onError={(e) => statusHint.set(`冻结画面加载失败: ${e.message}`)}
          style={{ position: "absolute", left: 0, top: 0, width: "100%", height: "100%", objectFit: "fill" }}
        />
      ) : null}

      <View
        {...overlayPan.panHandlers}
        onMouseMove={(e) => {
          const st = stage();
          if (st === "idle") {
            const curOb = ob();
            const hit = findWindowRectAtPoint(
              detectedWindows(),
              e.position.x,
              e.position.y,
              frozenOriginX(),
              frozenOriginY(),
              curOb.width,
              curOb.height,
              frozenWidth(),
              frozenHeight(),
            );
            hoverWindowRect.set(hit);
            hoverZone.set("new");
            colorPointerPos.set({ x: e.position.x, y: e.position.y });
            const now = Date.now();
            if (now - lastColorSampleTs >= 28) {
              lastColorSampleTs = now;
              const sx = curOb.width > 0 ? frozenWidth() / curOb.width : 1;
              const sy = curOb.height > 0 ? frozenHeight() / curOb.height : 1;
              const px = clampNum(Math.round(e.position.x * sx), 0, Math.max(0, frozenWidth() - 1));
              const py = clampNum(Math.round(e.position.y * sy), 0, Math.max(0, frozenHeight() - 1));
              const res = parseJson<ColorSampleResult | null>(PixWitCore.sampleFrozenPixel(px, py), null);
              if (res && res.ok) colorSample.set(res);
            }
          } else if (st === "selected") {
            hoverZone.set(hitTestSelection(e.position.x, e.position.y, r(), 10));
          }
        }}
        onAuxClick={(e) => {
          if (e.button !== "right") return;
          if (activeTool() !== "none") {
            activeTool.set("none");
          } else if (stage() === "selected") {
            selRect.set({ x: 0, y: 0, w: 0, h: 0 });
            regionCommitted.set(false);
            annotatedUrl.set("");
            undoDepth.set(0);
            overlayStage.set("idle");
          } else {
            handleCancelRegion();
          }
        }}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          pointerEvents: "box-only",
          cursor: cursorForDragMode(hoverZone(), activeTool()),
        }}
      >
        {/* 空闲态整屏微暗提示，无强塞预设选区框 */}
        {stage() === "idle" && !hoverWindowRect() ? (
          <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: T.idleDimMask }} />
        ) : null}

        {/* 悬停高亮窗口 / 拖拽选区 / 已锁定选区的 4 象限遮罩 + 边框 */}
        {(() => {
          const box = activeSelection();
          if (!box) return null;
          const isIdleHover = stage() === "idle";
          const maskColor = isIdleHover ? T.idleDimMask : T.dimMask;
          const pillLeft = box.y < 28 ? box.x + 8 : box.x;
          const pillTop = box.y >= 28 ? box.y - 26 : box.y + 8;
          return (
            <>
              <View style={{ position: "absolute", left: 0, top: 0, right: 0, height: Math.max(0, box.y), backgroundColor: maskColor }} />
              <View style={{ position: "absolute", left: 0, top: box.y + box.h, right: 0, bottom: 0, backgroundColor: maskColor }} />
              <View style={{ position: "absolute", left: 0, top: box.y, width: Math.max(0, box.x), height: box.h, backgroundColor: maskColor }} />
              <View style={{ position: "absolute", left: box.x + box.w, top: box.y, right: 0, height: box.h, backgroundColor: maskColor }} />

              {/* 已开启标注后的 1:1 就地图像层 */}
              {!isIdleHover && annotatedUrl() ? (
                <Image
                  src={annotatedUrl()}
                  style={{ position: "absolute", left: box.x, top: box.y, width: box.w, height: box.h, objectFit: "fill" }}
                />
              ) : null}

              {/* 选区 / 窗口探测紫罗兰细边框 */}
              <View
                style={{
                  position: "absolute",
                  left: box.x,
                  top: box.y,
                  width: box.w,
                  height: box.h,
                  borderWidth: isIdleHover ? 2 : 1.5,
                  borderColor: isIdleHover ? T.violetTint : T.selectionBorder,
                }}
              />

              {/* 8 个 Snipaste 风格调大小手柄 */}
              {!isIdleHover && activeTool() === "none" && box.w >= 20 && box.h >= 20
                ? getSelectionHandles(box).map((h) => (
                    <View
                      style={{
                        position: "absolute",
                        left: Math.round(h.x - 4),
                        top: Math.round(h.y - 4),
                        width: 8,
                        height: 8,
                        borderRadius: 2,
                        backgroundColor: "#FFFFFF",
                        borderWidth: 1.5,
                        borderColor: T.accentSolid,
                      }}
                    />
                  ))
                : null}

              {/* 左上角分辨率小标签 */}
              {box.w >= 24 && box.h >= 16 ? (
                <View
                  style={{
                    position: "absolute",
                    left: pillLeft,
                    top: pillTop,
                    height: 22,
                    borderRadius: 6,
                    backgroundColor: "rgba(17, 15, 25, 0.90)",
                    borderWidth: 1,
                    borderColor: "rgba(255, 255, 255, 0.14)",
                    paddingLeft: 8,
                    paddingRight: 8,
                    justifyContent: "center",
                    boxShadow: [{ x: 0, y: 2, blur: 8, color: "rgba(0, 0, 0, 0.38)" }],
                  }}
                >
                  <Text
                    style={{
                      color: T.textPrimary,
                      fontSize: 11,
                      fontWeight: "600",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {sizePillText()}
                  </Text>
                </View>
              ) : null}
            </>
          );
        })()}

        {/* 所见即所得实时标注预览层（支持箭头/直线/椭圆/矩形/马赛克/文字） */}
        {isAnnotDragging() && activeTool() !== "none" && r().w > 0 && r().h > 0 ? (
          <View
            style={{
              position: "absolute",
              left: r().x,
              top: r().y,
              width: r().w,
              height: r().h,
              pointerEvents: "none",
            }}
          >
            <Canvas
              style={{ flex: 1 }}
              draw={(cx) => {
                const tool = activeTool();
                if (tool === "none") return;
                const box = selRect();
                const s = annotStart();
                const c = annotCurrent();
                const x1 = s.x - box.x;
                const y1 = s.y - box.y;
                const x2 = c.x - box.x;
                const y2 = c.y - box.y;
                const lineW = Math.max(1.5, activeThickness());
                const color = activeColor();

                cx.strokeStyle = color;
                cx.fillStyle = color;
                cx.lineWidth = lineW;
                cx.lineCap = "round";
                cx.lineJoin = "round";

                if (tool === "rect") {
                  cx.strokeRect(
                    Math.min(x1, x2),
                    Math.min(y1, y2),
                    Math.max(1, Math.abs(x2 - x1)),
                    Math.max(1, Math.abs(y2 - y1)),
                  );
                } else if (tool === "circle") {
                  cx.beginPath();
                  cx.ellipse(
                    (x1 + x2) * 0.5,
                    (y1 + y2) * 0.5,
                    Math.max(1, Math.abs(x2 - x1) * 0.5),
                    Math.max(1, Math.abs(y2 - y1) * 0.5),
                    0,
                    0,
                    Math.PI * 2,
                  );
                  cx.stroke();
                } else if (tool === "line") {
                  cx.beginPath();
                  cx.moveTo(x1, y1);
                  cx.lineTo(x2, y2);
                  cx.stroke();
                } else if (tool === "arrow") {
                  cx.beginPath();
                  cx.moveTo(x1, y1);
                  cx.lineTo(x2, y2);
                  const wings = computeArrowWings(x1, y1, x2, y2, lineW);
                  if (wings) {
                    cx.moveTo(x2, y2);
                    cx.lineTo(wings.wx1, wings.wy1);
                    cx.moveTo(x2, y2);
                    cx.lineTo(wings.wx2, wings.wy2);
                  }
                  cx.stroke();
                } else if (tool === "pen") {
                  const pts = freehandPoints();
                  if (pts.length > 0) {
                    cx.beginPath();
                    cx.moveTo(pts[0].x - box.x, pts[0].y - box.y);
                    for (let i = 1; i < pts.length; i += 1) {
                      cx.lineTo(pts[i].x - box.x, pts[i].y - box.y);
                    }
                    cx.stroke();
                  }
                } else if (tool === "step") {
                  const rBadge = 14;
                  cx.beginPath();
                  cx.arc(x2, y2, rBadge, 0, Math.PI * 2);
                  cx.fillStyle = color;
                  cx.fill();
                  cx.lineWidth = 1.5;
                  cx.strokeStyle = "#FFFFFF";
                  cx.stroke();
                  cx.fillStyle = "#FFFFFF";
                  cx.font = 'bold 13px "Microsoft YaHei UI", sans-serif';
                  cx.textAlign = "center";
                  cx.textBaseline = "middle";
                  cx.fillText(`${stepCounter()}`, x2, y2);
                } else if (tool === "mosaic" || tool === "blur") {
                  const left = Math.min(x1, x2);
                  const top = Math.min(y1, y2);
                  const mw = Math.max(1, Math.abs(x2 - x1));
                  const mh = Math.max(1, Math.abs(y2 - y1));
                  const block = Math.max(6, Math.min(36, Math.round(activeThickness() * 4)));
                  const step = Math.max(block, Math.ceil(Math.max(mw, mh) / 48));
                  for (let row = 0, py = top; py < top + mh; py += step, row += 1) {
                    const ch = Math.min(step, top + mh - py);
                    for (let col = 0, px = left; px < left + mw; px += step, col += 1) {
                      const cw = Math.min(step, left + mw - px);
                      cx.fillStyle = (row + col) % 2 === 0 ? "rgba(255, 255, 255, 0.28)" : "rgba(19, 17, 28, 0.28)";
                      cx.fillRect(px, py, cw, ch);
                    }
                  }
                  cx.setLineDash([4, 3]);
                  cx.strokeStyle = "#A78BFA";
                  cx.lineWidth = 1;
                  cx.strokeRect(left, top, mw, mh);
                } else if (tool === "text") {
                  const fz = Math.max(10, Math.round(textFontSize()));
                  cx.font = `${fz}px "Microsoft YaHei UI", sans-serif`;
                  cx.textBaseline = "top";
                  cx.fillStyle = color;
                  cx.fillText(annotationText() || "PixWit", x2, y2);
                }
              }}
            />
          </View>
        ) : null}

        {/* 顶部轻量操作提示 */}
        {stage() === "idle" ? (
          <View style={{ position: "absolute", top: 16, left: 0, right: 0, alignItems: "center" }}>
            <View
              style={{
                height: 32,
                paddingLeft: 14,
                paddingRight: 14,
                borderRadius: 999,
                backgroundColor: "rgba(17, 15, 25, 0.90)",
                borderWidth: 1,
                borderColor: "rgba(255, 255, 255, 0.14)",
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                boxShadow: [{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.45)" }],
              }}
            >
              <View style={{ width: 5, height: 5, borderRadius: 999, backgroundColor: "#A78BFA" }} />
              <Text style={{ color: "#E4E4E7", fontSize: 11.5, fontWeight: "500" }}>拖拽框选</Text>
              <Text style={{ color: "#52525B", fontSize: 11 }}>·</Text>
              <Text style={{ color: "#E4E4E7", fontSize: 11.5, fontWeight: "500" }}>单击高亮窗口</Text>
              <Text style={{ color: "#52525B", fontSize: 11 }}>·</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <View
                  style={{
                    height: 18,
                    paddingLeft: 5,
                    paddingRight: 5,
                    borderRadius: 4,
                    backgroundColor: "rgba(255, 255, 255, 0.09)",
                    borderWidth: 1,
                    borderColor: "rgba(255, 255, 255, 0.14)",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: "#F4F4F5", fontSize: 10, fontWeight: "600" }}>右键</Text>
                </View>
                <Text style={{ color: "#6B7280", fontSize: 10 }}>/</Text>
                <View
                  style={{
                    height: 18,
                    paddingLeft: 5,
                    paddingRight: 5,
                    borderRadius: 4,
                    backgroundColor: "rgba(255, 255, 255, 0.09)",
                    borderWidth: 1,
                    borderColor: "rgba(255, 255, 255, 0.14)",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: "#F4F4F5", fontSize: 10, fontWeight: "600" }}>ESC</Text>
                </View>
                <Text style={{ color: "#9CA3AF", fontSize: 11.5 }}>退出</Text>
              </View>
            </View>
          </View>
        ) : null}

        {/* 屏幕拾色器 8× 放大镜浮层（idle 悬停显示，方向键微调，C 复制 HEX） */}
        {stage() === "idle" && colorSample() && colorSample()!.ok ? (() => {
          const cs = colorSample()!;
          const ptr = colorPointerPos();
          const curOb = ob();
          const hudW = 148;
          const hudH = 146;
          const left = ptr.x + 22 + hudW <= curOb.width ? ptr.x + 22 : Math.max(8, ptr.x - hudW - 18);
          const top = ptr.y + 22 + hudH <= curOb.height ? ptr.y + 22 : Math.max(56, ptr.y - hudH - 18);
          return (
            <View
              style={{
                position: "absolute",
                left,
                top,
                width: hudW,
                backgroundColor: "rgba(17, 15, 25, 0.94)",
                borderRadius: 10,
                borderWidth: 1,
                borderColor: T.borderActiveViolet,
                padding: 8,
                gap: 6,
                pointerEvents: "none",
                boxShadow: [{ x: 0, y: 8, blur: 22, color: "rgba(0, 0, 0, 0.55)" }],
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Image
                  src={cs.loupeUrl}
                  style={{
                    width: 64,
                    height: 64,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: "rgba(255,255,255,0.20)",
                  }}
                />
                <View style={{ flex: 1, gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <View
                      style={{
                        width: 12,
                        height: 12,
                        borderRadius: 3,
                        backgroundColor: cs.hex,
                        borderWidth: 1,
                        borderColor: "rgba(255,255,255,0.45)",
                      }}
                    />
                    <Text style={{ color: T.textPrimary, fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                      {cs.hex}
                    </Text>
                  </View>
                  <Text style={{ color: T.textSecondary, fontSize: 9.5, fontVariant: ["tabular-nums"] }}>
                    {`${cs.r}, ${cs.g}, ${cs.b}`}
                  </Text>
                  <Text style={{ color: "#9CA3AF", fontSize: 9.5, fontVariant: ["tabular-nums"] }}>
                    {`${cs.x}, ${cs.y}`}
                  </Text>
                </View>
              </View>
              <Text style={{ color: T.violetTint, fontSize: 9.5 }}>
                C 复制HEX · ⇧C RGB · ↑↓←→微调
              </Text>
            </View>
          );
        })() : null}
      </View>

      {/* Snipaste 一体化就地浮动工具栏（兄弟节点，不被遮罩拖拽手势抢夺） */}
      {showToolbar() ? (
        <>
          <View
            style={{
              position: "absolute",
              left: barLayout().mainLeft,
              top: barLayout().mainTop,
              height: 40,
              backgroundColor: "rgba(18, 16, 27, 0.94)",
              borderRadius: 10,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: "rgba(255, 255, 255, 0.13)",
              paddingLeft: 6,
              paddingRight: 6,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              boxShadow: [{ x: 0, y: 10, blur: 28, color: "rgba(0, 0, 0, 0.55)" }],
            }}
          >
            {/* 6 个标注工具 */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              {TOOL_ITEMS.map((item) => {
                const selected = activeTool() === item.id;
                return (
                  <Button
                    onPress={() => handleToggleTool(item.id)}
                    tooltip={item.label}
                    accessibilityLabel={item.label}
                    hoverStyle={{ backgroundColor: selected ? T.accentSoftBg : T.ghostHover }}
                    activeStyle={{ transform: [{ scale: 0.94 }] }}
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 7,
                      backgroundColor: selected ? T.accentSoftBg : "transparent",
                      borderWidth: selected ? 1 : 0,
                      borderColor: selected ? T.borderActiveViolet : "transparent",
                      alignItems: "center",
                      justifyContent: "center",
                      ...BTN_TRANSITION,
                    }}
                  >
                    {item.icon ? (
                      <Image
                        src={item.icon}
                        style={{ width: 15, height: 15, tintColor: selected ? T.violetTint : T.textIcon }}
                      />
                    ) : (
                      <Text style={{ color: selected ? T.violetTint : T.textIcon, fontSize: 11.5, fontWeight: "700" }}>
                        {item.badge}
                      </Text>
                    )}
                  </Button>
                );
              })}
            </View>

            <View style={{ width: 1, height: 18, backgroundColor: "rgba(255, 255, 255, 0.10)", marginLeft: 2, marginRight: 2 }} />

            <Button
              onPress={handleUndo}
              disabled={undoDepth() === 0}
              tooltip={undoDepth() > 0 ? `撤销 (${undoDepth()})` : "撤销"}
              accessibilityLabel="撤销"
              hoverStyle={{ backgroundColor: T.ghostHover }}
              activeStyle={{ transform: [{ scale: 0.94 }] }}
              disabledStyle={{ opacity: 0.32 }}
              style={{
                width: 30,
                height: 30,
                borderRadius: 7,
                backgroundColor: "transparent",
                alignItems: "center",
                justifyContent: "center",
                ...BTN_TRANSITION,
              }}
            >
              <Image src={undoIcon} style={{ width: 15, height: 15, tintColor: T.textIcon }} />
            </Button>

            <View style={{ width: 1, height: 18, backgroundColor: "rgba(255, 255, 255, 0.10)", marginLeft: 2, marginRight: 2 }} />

            {/* OCR / 录屏 统一功效胶囊 */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Button
                onPress={handleOverlayOcr}
                tooltip="离线 OCR 识别文字"
                accessibilityLabel="OCR识字"
                hoverStyle={{ backgroundColor: "rgba(139, 92, 246, 0.23)" }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  height: 28,
                  paddingLeft: 8,
                  paddingRight: 9,
                  borderRadius: 7,
                  backgroundColor: "rgba(139, 92, 246, 0.13)",
                  borderWidth: 1,
                  borderColor: "rgba(139, 92, 246, 0.28)",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  ...BTN_TRANSITION,
                }}
              >
                <Image src={scanIcon} style={{ width: 13, height: 13, tintColor: "#C4B5FD" }} />
                <Text style={{ color: "#E9D5FF", fontSize: 11.5, fontWeight: "600" }}>OCR</Text>
              </Button>

              <Button
                onPress={handleOverlayRecord}
                tooltip="录制当前选区为 MP4"
                accessibilityLabel="录制选区"
                hoverStyle={{ backgroundColor: "rgba(244, 63, 94, 0.21)" }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  height: 28,
                  paddingLeft: 8,
                  paddingRight: 9,
                  borderRadius: 7,
                  backgroundColor: "rgba(244, 63, 94, 0.11)",
                  borderWidth: 1,
                  borderColor: "rgba(244, 63, 94, 0.26)",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  ...BTN_TRANSITION,
                }}
              >
                <View
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 999,
                    backgroundColor: "rgba(244, 63, 94, 0.28)",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <View style={{ width: 6, height: 6, borderRadius: 999, backgroundColor: "#FB7185" }} />
                </View>
                <Text style={{ color: "#FDA4AF", fontSize: 11.5, fontWeight: "600" }}>录屏</Text>
              </Button>
            </View>

            {/* 贴图 / 保存 / 关闭 */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              <Button
                onPress={handleOverlayPin}
                tooltip="贴图到桌面"
                accessibilityLabel="贴图"
                hoverStyle={{ backgroundColor: T.ghostHover }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 7,
                  backgroundColor: "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                  ...BTN_TRANSITION,
                }}
              >
                <Image src={pinIcon} style={{ width: 15, height: 15, tintColor: "#E4E4E7" }} />
              </Button>

              <Button
                onPress={handleOverlaySave}
                tooltip="保存 PNG"
                accessibilityLabel="保存"
                hoverStyle={{ backgroundColor: T.ghostHover }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 7,
                  backgroundColor: "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                  ...BTN_TRANSITION,
                }}
              >
                <Image src={saveIcon} style={{ width: 15, height: 15, tintColor: "#E4E4E7" }} />
              </Button>

              <Button
                onPress={handleCancelRegion}
                tooltip="关闭 (ESC)"
                accessibilityLabel="关闭"
                hoverStyle={{ backgroundColor: "rgba(244, 63, 94, 0.18)" }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 7,
                  backgroundColor: "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                  ...BTN_TRANSITION,
                }}
              >
                <Image src={closeIcon} style={{ width: 12, height: 12, tintColor: "#9CA3AF" }} />
              </Button>
            </View>

            <View style={{ width: 1, height: 18, backgroundColor: "rgba(255, 255, 255, 0.10)", marginLeft: 2, marginRight: 2 }} />

            {/* 隔离主动作：复制 */}
            <Button
              onPress={handleOverlayCopy}
              tooltip="复制到剪贴板并完成"
              accessibilityLabel="复制并完成"
              hoverStyle={{ backgroundColor: T.accentHover }}
              activeStyle={{ backgroundColor: "#6D28D9", transform: [{ scale: 0.95 }] }}
              style={{
                height: 28,
                borderRadius: 7,
                backgroundColor: T.accentSolid,
                borderWidth: 1,
                borderColor: "rgba(196, 181, 253, 0.35)",
                paddingLeft: 10,
                paddingRight: 11,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                ...BTN_TRANSITION,
              }}
            >
              <Image src={copyIcon} style={{ width: 13, height: 13, tintColor: "#FFFFFF" }} />
              <Text style={{ color: "#FFFFFF", fontSize: 11.5, fontWeight: "600" }}>复制</Text>
            </Button>
          </View>

          {/* 离线 OCR 浮层卡片 */}
          {overlayOcrText() !== null ? (
            <View
              style={{
                position: "absolute",
                left: Math.max(16, Math.min(ob().width - 356, r().x)),
                top: Math.max(16, Math.min(ob().height - 220, r().y + 8)),
                width: 340,
                maxHeight: 280,
                backgroundColor: T.glassToolbar,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: T.borderActiveViolet,
                padding: 12,
                gap: 8,
                boxShadow: [{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.55)" }],
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ color: T.violetTint, fontSize: 12, fontWeight: "600" }}>
                  {`离线 OCR · ${Math.round(overlayOcrMs())}ms`}
                </Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <Button
                    onPress={() => {
                      const txt = overlayOcrText() ?? "";
                      PixWitCore.copyText(txt);
                      statusHint.set("已复制 OCR 文本");
                      closeOverlaySilently(true);
                    }}
                    hoverStyle={{ backgroundColor: T.accentHover }}
                    style={{
                      height: 24,
                      paddingLeft: 9,
                      paddingRight: 9,
                      borderRadius: 5,
                      backgroundColor: T.accentSolid,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>复制并完成</Text>
                  </Button>
                  <Button
                    onPress={() => overlayOcrText.set(null)}
                    hoverStyle={{ backgroundColor: T.ghostHover }}
                    style={{ width: 24, height: 24, borderRadius: 5, alignItems: "center", justifyContent: "center" }}
                  >
                    <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: T.textSecondary }} />
                  </Button>
                </View>
              </View>
              <Scroll style={{ maxHeight: 190 }}>
                <Text style={{ color: T.textPrimary, fontSize: 12 }}>
                  {overlayOcrText()}
                </Text>
              </Scroll>
            </View>
          ) : null}

          {/* 渐进式样式二级浮条（选中标注工具后出现） */}
          {activeTool() !== "none" ? (
            <View
              style={{
                position: "absolute",
                left: barLayout().subLeft,
                top: barLayout().subTop,
                height: 34,
                backgroundColor: T.glassSubBar,
                borderRadius: 8,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: T.borderHairline,
                paddingLeft: 8,
                paddingRight: 8,
                flexDirection: "row",
                alignItems: "center",
                gap: 7,
                boxShadow: [{ x: 0, y: 6, blur: 16, color: "rgba(0, 0, 0, 0.42)" }],
              }}
            >
              {activeTool() !== "text" && activeTool() !== "step" ? (
                <>
                  {THICKNESS_DOTS.map((opt) => {
                    const selected = activeThickness() === opt.value;
                    return (
                      <Button
                        onPress={() => activeThickness.set(opt.value)}
                        tooltip={`粗细: ${opt.label}`}
                        hoverStyle={{ backgroundColor: T.ghostHover }}
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: 5,
                          backgroundColor: selected ? T.accentSoftBg : "transparent",
                          borderWidth: selected ? 1 : 0,
                          borderColor: selected ? T.borderActiveViolet : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                          ...BTN_TRANSITION,
                        }}
                      >
                        <View
                          style={{
                            width: opt.dotSize,
                            height: opt.dotSize,
                            borderRadius: 999,
                            backgroundColor: selected ? "#F5F3FF" : T.textSecondary,
                          }}
                        />
                      </Button>
                    );
                  })}

                  <View style={{ width: 1, height: 15, backgroundColor: "rgba(255, 255, 255, 0.12)" }} />
                </>
              ) : null}

              {COLOR_SWATCHES.map((hex) => {
                const selected = activeColor() === hex;
                return (
                  <Button
                    onPress={() => activeColor.set(hex)}
                    hoverStyle={{ transform: [{ scale: 1.12 }] }}
                    style={{
                      width: 15,
                      height: 15,
                      borderRadius: 999,
                      backgroundColor: hex,
                      borderWidth: selected ? 2 : 1,
                      borderColor: selected ? "#FFFFFF" : "rgba(255, 255, 255, 0.28)",
                      ...BTN_TRANSITION,
                    }}
                  />
                );
              })}

              {activeTool() === "text" ? (
                <>
                  <View style={{ width: 1, height: 15, backgroundColor: "rgba(255, 255, 255, 0.12)" }} />
                  <Input
                    value={annotationText()}
                    placeholder="文字后点击选区放置"
                    onChange={(e) => annotationText.set(e.value)}
                    style={{
                      width: 145,
                      height: 24,
                      backgroundColor: "rgba(255, 255, 255, 0.08)",
                      borderRadius: 5,
                      borderWidth: 1,
                      borderColor: T.borderHairline,
                      paddingLeft: 7,
                      paddingRight: 7,
                      fontSize: 11,
                      color: T.textPrimary,
                    }}
                  />
                  {[18, 26, 38].map((sz) => (
                    <Button
                      onPress={() => textFontSize.set(sz)}
                      hoverStyle={{ backgroundColor: T.ghostHover }}
                      style={{
                        height: 22,
                        paddingLeft: 5,
                        paddingRight: 5,
                        borderRadius: 4,
                        backgroundColor: textFontSize() === sz ? T.accentSoftBg : "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: T.textPrimary, fontSize: 10, fontVariant: ["tabular-nums"] }}>
                        {`${sz}`}
                      </Text>
                    </Button>
                  ))}
                </>
              ) : null}
            </View>
          ) : null}
        </>
      ) : null}

      {toastMessage() ? (
        <View style={{ position: "absolute", bottom: 24, left: 0, right: 0, alignItems: "center", pointerEvents: "none" }}>
          <View
            style={{
              height: 30,
              paddingLeft: 14,
              paddingRight: 14,
              borderRadius: 999,
              backgroundColor: "rgba(17, 15, 25, 0.94)",
              borderWidth: 1,
              borderColor: T.borderActiveViolet,
              justifyContent: "center",
              boxShadow: [{ x: 0, y: 6, blur: 18, color: "rgba(0, 0, 0, 0.50)" }],
            }}
          >
            <Text style={{ color: T.textPrimary, fontSize: 11.5, fontWeight: "500" }}>{toastMessage()}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

// 3. 桌面置顶贴图：与原截屏位置 1:1 衔接的无边框浮图 + 滚轮缩放窗口 + 双击关闭
let lastStickyTapTs = 0;
let lastStickyTapPos = { x: 0, y: 0 };
let stickyDragAnchor = { x: 0, y: 0 };

function applyStickyZoom(nextZoom: number) {
  const clamped = Math.round(clampNum(nextZoom, 0.25, 3.0) * 100) / 100;
  stickyZoom.set(clamped);
  const base = stickyBaseSize();
  const targetW = Math.max(80, Math.round(base.width * clamped));
  const targetH = Math.max(60, Math.round(base.height * clamped));
  if (isAvailable) {
    Window.get("sticky-note")?.setBounds({ size: { width: targetW, height: targetH } });
  }
}

function StickyNoteView() {
  const T = getTheme();
  const cycleOpacity = () => {
    const cur = stickyOpacity();
    if (cur > 0.9) stickyOpacity.set(0.85);
    else if (cur > 0.7) stickyOpacity.set(0.65);
    else stickyOpacity.set(1.0);
  };

  const stickyPan = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      const now = Date.now();
      const dist = Math.hypot(e.locationX - lastStickyTapPos.x, e.locationY - lastStickyTapPos.y);
      if (now - lastStickyTapTs <= 320 && dist <= 12) {
        lastStickyTapTs = 0;
        if (isAvailable) {
          Window.get("sticky-note")?.close();
        }
        return;
      }
      lastStickyTapTs = now;
      lastStickyTapPos = { x: e.locationX, y: e.locationY };
      stickyDragAnchor = { x: e.locationX, y: e.locationY };
    },
    onPanResponderMove: (e) => {
      if (!isAvailable) return;
      const win = Window.get("sticky-note");
      const origin = win?.state()?.bounds.origin;
      if (!origin) return;
      const dx = Math.round(e.locationX - stickyDragAnchor.x);
      const dy = Math.round(e.locationY - stickyDragAnchor.y);
      if (dx !== 0 || dy !== 0) {
        win.setBounds({ origin: { x: origin.x + dx, y: origin.y + dy } });
      }
    },
  });

  return (
    <View
      onMouseEnter={() => stickyHover.set(true)}
      onMouseLeave={() => stickyHover.set(false)}
      onWheel={(e) => {
        const step = e.delta.y < 0 ? 0.1 : -0.1;
        applyStickyZoom(stickyZoom() + step);
      }}
      style={{
        flex: 1,
        backgroundColor: T.canvasBacking,
        borderWidth: 1,
        borderColor: "rgba(167, 139, 250, 0.45)",
        borderRadius: 0,
        overflow: "hidden",
      }}
    >
      <View {...stickyPan.panHandlers} style={{ flex: 1, cursor: "move", opacity: stickyOpacity() }}>
        {previewUrl() ? (
          <Image
            src={previewUrl()}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "fill",
            }}
          />
        ) : null}
      </View>

      {stickyHover() ? (
        <View style={{ position: "absolute", top: 6, left: 4, right: 4, alignItems: "center" }}>
          <View
            style={{
              height: 26,
              maxWidth: "100%",
              backgroundColor: "rgba(19, 17, 28, 0.92)",
              borderRadius: 999,
              borderWidth: 1,
              borderColor: T.borderHairline,
              paddingLeft: 7,
              paddingRight: 5,
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              overflow: "hidden",
              boxShadow: [{ x: 0, y: 4, blur: 12, color: "rgba(0, 0, 0, 0.45)" }],
            }}
          >
            <Button
              onPress={() => applyStickyZoom(stickyZoom() - 0.25)}
              tooltip="缩小 (也可使用滚轮)"
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ width: 18, height: 18, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: T.textPrimary, fontSize: 12, fontWeight: "700" }}>-</Text>
            </Button>
            <Text style={{ color: T.textSecondary, fontSize: 10, fontVariant: ["tabular-nums"] }}>
              {`${Math.round(stickyZoom() * 100)}%`}
            </Text>
            <Button
              onPress={() => applyStickyZoom(stickyZoom() + 0.25)}
              tooltip="放大 (也可使用滚轮)"
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ width: 18, height: 18, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: T.textPrimary, fontSize: 12, fontWeight: "700" }}>+</Text>
            </Button>
            <Button
              onPress={cycleOpacity}
              tooltip="切换透明度"
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ paddingLeft: 5, paddingRight: 5, height: 18, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: T.violetTint, fontSize: 10 }}>{`透${Math.round(stickyOpacity() * 100)}%`}</Text>
            </Button>

            <Button
              onPress={() => {
                const res = parseJson<AnnotationResult>(PixWitCore.togglePinChromaKey(), {
                  ok: false,
                  previewUrl: "",
                  undoDepth: 0,
                  elapsedMs: 0,
                  message: "去底失败",
                });
                if (res.ok && res.previewUrl) {
                  previewUrl.set(res.previewUrl);
                }
                showToast(res.message);
              }}
              tooltip="一键透明纯色背景 / 恢复"
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ paddingLeft: 5, paddingRight: 5, height: 18, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: T.textSecondary, fontSize: 10 }}>去底</Text>
            </Button>

            <View style={{ width: 1, height: 11, backgroundColor: "rgba(255, 255, 255, 0.14)" }} />

            <Button
              onPress={handleStickyCopy}
              tooltip="复制"
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ width: 20, height: 20, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Image src={copyIcon} style={{ width: 11, height: 11, tintColor: T.textIcon }} />
            </Button>
            <Button
              onPress={handleStickySave}
              tooltip="保存"
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ width: 20, height: 20, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Image src={saveIcon} style={{ width: 11, height: 11, tintColor: T.textIcon }} />
            </Button>
            <Button
              onPress={() => {
                if (isAvailable) Window.get("sticky-note")?.close();
              }}
              tooltip="关闭贴图"
              hoverStyle={{ backgroundColor: T.dangerHoverBg }}
              style={{ width: 20, height: 20, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: T.textSecondary }} />
            </Button>
          </View>
        </View>
      ) : null}

      {toastMessage() ? (
        <View style={{ position: "absolute", bottom: 8, left: 6, right: 6, alignItems: "center", pointerEvents: "none" }}>
          <View
            style={{
              height: 24,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 999,
              backgroundColor: "rgba(17, 15, 25, 0.92)",
              borderWidth: 1,
              borderColor: T.borderActiveViolet,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: T.textPrimary, fontSize: 10.5 }}>{toastMessage()}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

// 4. 紧凑录屏控制悬浮胶囊（时间 + 暂停 + 停止剪辑）
function RecordingBarView() {
  const T = getTheme();
  const formatClock = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  };

  return (
    <View
      desktop={{ windowDrag: true }}
      style={{
        flex: 1,
        backgroundColor: T.glassToolbar,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: T.borderActiveViolet,
        paddingLeft: 12,
        paddingRight: 10,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 999,
            backgroundColor: recState().paused ? "#F59E0B" : "#F43F5E",
          }}
        />
        <Text style={{ color: T.textPrimary, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {formatClock(recState().elapsedSec)}
        </Text>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Button
          onPress={() => {
            const res = parseJson<RecordStatusResult>(PixWitCore.togglePauseRecording(), {
              ok: false,
              recording: false,
              paused: false,
              elapsedSec: 0,
              filePath: "",
              message: "",
            });
            if (res.ok) {
              recState.set({ recording: res.recording, paused: res.paused, elapsedSec: res.elapsedSec });
            }
          }}
          hoverStyle={{ backgroundColor: T.ghostHover }}
          style={{
            height: 26,
            paddingLeft: 8,
            paddingRight: 8,
            borderRadius: 6,
            backgroundColor: "rgba(255,255,255,0.08)",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: T.textPrimary, fontSize: 11 }}>{recState().paused ? "继续" : "暂停"}</Text>
        </Button>

        <Button
          onPress={() => {
            if (recPollTimer !== undefined) {
              clearInterval(recPollTimer);
              recPollTimer = undefined;
            }
            const res = parseJson<RecordStatusResult>(PixWitCore.stopRecording(), {
              ok: false,
              recording: false,
              paused: false,
              elapsedSec: 0,
              filePath: "",
              message: "停止失败",
            });
            recState.set({ recording: false, paused: false, elapsedSec: 0 });
            if (isAvailable) {
              Window.get("recording-bar")?.close();
            }
            showCapsule();
            if (res.ok && res.filePath) {
              statusHint.set("录屏已保存");
              openMediaStudio(res.filePath);
            } else {
              statusHint.set(res.message);
            }
          }}
          hoverStyle={{ backgroundColor: "#E11D48" }}
          style={{
            height: 26,
            paddingLeft: 10,
            paddingRight: 10,
            borderRadius: 6,
            backgroundColor: "#F43F5E",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>停止</Text>
        </Button>
      </View>
    </View>
  );
}

mount(() => (
  <Window {...createMainCapsuleWindowOptions(getCapsuleDefaultPosition())}>
    {MainCapsuleView}
  </Window>
));
