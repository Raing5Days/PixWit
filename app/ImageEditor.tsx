import { Canvas, Image, PanResponder, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { PixWitCore } from "pixwit-native";

import { tr } from "./i18n";
import {
  buildCompositeSpecJson,
  clampToneValue,
  cloneImageEditorSnapshot,
  computeFittedImageRect,
  DEFAULT_IMAGE_TONE,
  hasImageEdits,
  IMAGE_EDITOR_COLORS,
  IMAGE_TONE_PRESETS,
  isFreehandImageTool,
  isMosaicImageTool,
  pointerToNormalizedImagePoint,
  strokeAlphaForTool,
  strokeWidthRatioForTool,
  type ImageEditorSnapshot,
  type ImageEditorTool,
  type ImageStrokeOp,
  type ImageToneState,
} from "./imageEditorLogic";
import { pixTooltip } from "./PixTooltip";
import {
  captureTrackOriginPageX,
  captureTrackOriginPageY,
  trackXFromPointer,
  trackYFromPointer,
} from "./pointerTrackLogic";
import { getTheme } from "./theme";

interface AsyncToken {
  requestId: number;
}

interface ImageEditPreviewResult {
  ok: boolean;
  editId: number;
  sourcePath: string;
  dataUrl: string;
  width: number;
  height: number;
  format: string;
  fileSize: number;
  overwriteSupported: boolean;
  message: string;
}

interface AsyncImageEditPreviewPoll {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: ImageEditPreviewResult | null;
}

interface ImageEditCommitResult {
  ok: boolean;
  outputPath: string;
  format: string;
  fileSize: number;
  message: string;
}

interface AsyncImageEditCommitPoll {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: ImageEditCommitResult | null;
}

const sourcePath = signal<string>("");
const sourceDataUrl = signal<string>("");
const sourceWidth = signal<number>(0);
const sourceHeight = signal<number>(0);

const activeTool = signal<ImageEditorTool>("pen");
const activeColor = signal<string>("#EF4444");
const strokeSizeLevel = signal<number>(2); // 1..4
const mosaicBlockSize = signal<number>(14); // 8 / 14 / 22

const toneState = signal<ImageToneState>({ ...DEFAULT_IMAGE_TONE });
const rotateQuarters = signal<number>(0);
const flipH = signal<boolean>(false);
const flipV = signal<boolean>(false);
const maxWidth = signal<number>(0);
const committedStrokes = signal<ImageStrokeOp[]>([]);
const draftStroke = signal<ImageStrokeOp | null>(null);

const undoStack = signal<ImageEditorSnapshot[]>([]);
const redoStack = signal<ImageEditorSnapshot[]>([]);

const stageWidth = signal<number>(640);
const stageHeight = signal<number>(480);
const compareOriginal = signal<boolean>(false);
const canvasRevision = signal<number>(0);

const previewResult = signal<ImageEditPreviewResult | null>(null);
const previewBakedStrokeCount = signal<number>(0);
const previewBusy = signal<boolean>(false);
const previewIndicatorVisible = signal<boolean>(false);
const saveBusy = signal<boolean>(false);
const statusText = signal<string>("");
const statusIsError = signal<boolean>(false);

let previewDebounceTimer: number | undefined;
let previewIndicatorTimer: number | undefined;
let previewPollTimer: number | undefined;
let commitPollTimer: number | undefined;
let activePreviewReqId = 0;
let activeCommitReqId = 0;
let previewBakedSpecJson = "";
let pendingSaveMode: "overwrite" | "new" | "copy" | null = null;
let imgOriginPageX: number | null = null;
let imgOriginPageY: number | null = null;
let editorGeneration = 0;

function bumpCanvas() {
  canvasRevision.update((n) => n + 1);
}

let onEditorExit: ((savedPath?: string, mode?: "overwrite" | "new") => void) | null = null;

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function currentSnapshot(): ImageEditorSnapshot {
  return {
    tone: { ...toneState() },
    rotateQuarters: rotateQuarters(),
    flipH: flipH(),
    flipV: flipV(),
    maxWidth: maxWidth(),
    strokes: committedStrokes(),
  };
}

function pushUndo() {
  const snap = cloneImageEditorSnapshot(currentSnapshot());
  undoStack.update((list) => [...list.slice(-24), snap]);
  redoStack.set([]);
}

function applySnapshot(snap: ImageEditorSnapshot) {
  pendingSaveMode = null;
  toneState.set({ ...snap.tone });
  rotateQuarters.set(snap.rotateQuarters);
  flipH.set(snap.flipH);
  flipV.set(snap.flipV);
  maxWidth.set(snap.maxWidth);
  committedStrokes.set(snap.strokes.map((s) => ({ ...s, points: s.points.map((p) => [p[0], p[1]] as [number, number]) })));
  draftStroke.set(null);
  bumpCanvas();
  scheduleCompositePreview(40);
}

function stopImageEditorTimers() {
  if (previewDebounceTimer !== undefined) {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = undefined;
  }
  if (previewIndicatorTimer !== undefined) {
    clearTimeout(previewIndicatorTimer);
    previewIndicatorTimer = undefined;
  }
  if (previewPollTimer !== undefined) {
    clearInterval(previewPollTimer);
    previewPollTimer = undefined;
  }
  if (commitPollTimer !== undefined) {
    clearInterval(commitPollTimer);
    commitPollTimer = undefined;
  }
}

function clearPreviewIndicator() {
  if (previewIndicatorTimer !== undefined) {
    clearTimeout(previewIndicatorTimer);
    previewIndicatorTimer = undefined;
  }
  previewIndicatorVisible.set(false);
}

function computeRequiredBakeCount(snap: ImageEditorSnapshot): number {
  for (let i = snap.strokes.length - 1; i >= 0; i -= 1) {
    if (isMosaicImageTool(snap.strokes[i].tool)) {
      return i + 1;
    }
  }
  return 0;
}

function hasPixelLevelEdits(snap: ImageEditorSnapshot): boolean {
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
    computeRequiredBakeCount(snap) > 0
  );
}

function triggerCompositePreviewNow(bakeAll = false) {
  const path = sourcePath();
  if (!path) return;
  const snap = currentSnapshot();
  const needsPixelRender = bakeAll ? hasImageEdits(snap) : hasPixelLevelEdits(snap);
  if (!needsPixelRender) {
    PixWitCore.cancelImageEditPreview(0);
    clearPreviewIndicator();
    previewResult.set(null);
    previewBakedStrokeCount.set(0);
    previewBakedSpecJson = "";
    previewBusy.set(false);
    saveBusy.set(false);
    activePreviewReqId = 0;
    pendingSaveMode = null;
    bumpCanvas();
    return;
  }

  const generation = editorGeneration;
  const reqBakeCount = bakeAll ? snap.strokes.length : computeRequiredBakeCount(snap);
  const renderSnap: ImageEditorSnapshot = {
    ...snap,
    strokes: snap.strokes.slice(0, reqBakeCount),
  };
  const reqSpecJson = buildCompositeSpecJson(renderSnap);
  const tok = parseJson<AsyncToken>(
    PixWitCore.requestImageCompositePreviewAsync(path, reqSpecJson),
    { requestId: 0 },
  );
  if (tok.requestId <= 0) {
    clearPreviewIndicator();
    previewBusy.set(false);
    saveBusy.set(false);
    statusIsError.set(true);
    statusText.set(tr("无法生成预览", "Failed to start preview"));
    pendingSaveMode = null;
    return;
  }
  const reqId = tok.requestId;
  activePreviewReqId = reqId;
  previewBusy.set(true);
  statusIsError.set(false);
  clearPreviewIndicator();
  previewIndicatorTimer = setTimeout(() => {
    previewIndicatorTimer = undefined;
    if (generation === editorGeneration && reqId === activePreviewReqId && previewBusy()) {
      previewIndicatorVisible.set(true);
    }
  }, 250);

  if (previewPollTimer !== undefined) {
    clearInterval(previewPollTimer);
    previewPollTimer = undefined;
  }
  previewPollTimer = setInterval(() => {
    if (generation !== editorGeneration || reqId !== activePreviewReqId) {
      if (previewPollTimer !== undefined) {
        clearInterval(previewPollTimer);
        previewPollTimer = undefined;
      }
      return;
    }
    const polled = parseJson<AsyncImageEditPreviewPoll>(PixWitCore.pollImageEditPreview(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      result: null,
    });
    if (polled.requestId !== reqId || !polled.ready || polled.inFlight) {
      return;
    }
    if (previewPollTimer !== undefined) {
      clearInterval(previewPollTimer);
      previewPollTimer = undefined;
    }
    clearPreviewIndicator();
    previewBusy.set(false);
    const res = polled.result;
    if (res?.ok && res.dataUrl) {
      previewResult.set(res);
      previewBakedStrokeCount.set(reqBakeCount);
      previewBakedSpecJson = reqSpecJson;
      bumpCanvas();
      statusIsError.set(false);
      statusText.set("");
      if (pendingSaveMode) {
        const mode = pendingSaveMode;
        pendingSaveMode = null;
        if (mode === "copy") {
          saveBusy.set(false);
          PixWitCore.requestImageCopyAsync(path, res.dataUrl, 0);
          statusIsError.set(false);
          statusText.set(tr("已复制到剪贴板", "Copied to clipboard"));
        } else {
          commitPreviewWithMode(res.editId, mode);
        }
      }
    } else {
      pendingSaveMode = null;
      saveBusy.set(false);
      statusIsError.set(true);
      statusText.set(res?.message || tr("渲染预览失败", "Preview failed"));
    }
  }, 50);
}

function scheduleCompositePreview(delayMs = 90) {
  if (previewDebounceTimer !== undefined) {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = undefined;
  }
  if (!hasPixelLevelEdits(currentSnapshot())) {
    triggerCompositePreviewNow(false);
    return;
  }
  previewDebounceTimer = setTimeout(() => {
    previewDebounceTimer = undefined;
    triggerCompositePreviewNow(false);
  }, delayMs);
}

function commitPreviewWithMode(editId: number, mode: "overwrite" | "new") {
  const generation = editorGeneration;
  const tok = parseJson<AsyncToken>(PixWitCore.requestImageEditCommitAsync(editId, mode), {
    requestId: 0,
  });
  if (tok.requestId <= 0) {
    saveBusy.set(false);
    statusIsError.set(true);
    statusText.set(tr("保存启动失败", "Failed to start save"));
    return;
  }
  activeCommitReqId = tok.requestId;
  saveBusy.set(true);
  statusIsError.set(false);
  statusText.set(tr("正在保存...", "Saving..."));

  if (commitPollTimer !== undefined) {
    clearInterval(commitPollTimer);
    commitPollTimer = undefined;
  }
  commitPollTimer = setInterval(() => {
    if (generation !== editorGeneration) {
      if (commitPollTimer !== undefined) {
        clearInterval(commitPollTimer);
        commitPollTimer = undefined;
      }
      return;
    }
    const polled = parseJson<AsyncImageEditCommitPoll>(PixWitCore.pollImageEditCommit(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      result: null,
    });
    if (polled.requestId < activeCommitReqId || !polled.ready || polled.inFlight) {
      return;
    }
    if (commitPollTimer !== undefined) {
      clearInterval(commitPollTimer);
      commitPollTimer = undefined;
    }
    saveBusy.set(false);
    const res = polled.result;
    if (res?.ok && res.outputPath) {
      const exitCb = onEditorExit;
      cleanupImageEditorSession();
      exitCb?.(res.outputPath, mode);
    } else {
      statusIsError.set(true);
      statusText.set(res?.message || tr("保存失败", "Save failed"));
    }
  }, 55);
}

function handleSaveImage(mode: "overwrite" | "new") {
  if (saveBusy()) return;
  const snap = currentSnapshot();
  if (!hasImageEdits(snap)) {
    statusIsError.set(false);
    statusText.set(tr("尚未做出修改", "No edits yet"));
    return;
  }
  if (previewDebounceTimer !== undefined) {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = undefined;
  }
  const latest = previewResult();
  const currentFullSpec = buildCompositeSpecJson(snap);
  if (previewBusy() || !latest?.ok || previewBakedSpecJson !== currentFullSpec) {
    pendingSaveMode = mode;
    saveBusy.set(true);
    statusIsError.set(false);
    statusText.set(tr("正在保存...", "Saving..."));
    triggerCompositePreviewNow(true);
    return;
  }
  commitPreviewWithMode(latest.editId, mode);
}

function handleCopyEditedImage() {
  if (saveBusy()) return;
  const path = sourcePath();
  if (!path) return;
  const snap = currentSnapshot();
  if (!hasImageEdits(snap)) {
    PixWitCore.requestImageCopyAsync(path, sourceDataUrl(), 0);
    statusIsError.set(false);
    statusText.set(tr("已复制到剪贴板", "Copied to clipboard"));
    return;
  }
  if (previewDebounceTimer !== undefined) {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = undefined;
  }
  const latest = previewResult();
  const currentFullSpec = buildCompositeSpecJson(snap);
  if (previewBusy() || !latest?.ok || previewBakedSpecJson !== currentFullSpec) {
    pendingSaveMode = "copy";
    saveBusy.set(true);
    statusIsError.set(false);
    statusText.set(tr("正在复制...", "Copying..."));
    triggerCompositePreviewNow(true);
    return;
  }
  PixWitCore.requestImageCopyAsync(path, latest.dataUrl, 0);
  statusIsError.set(false);
  statusText.set(tr("已复制到剪贴板", "Copied to clipboard"));
}

function handleUndo() {
  if (saveBusy()) return;
  const list = undoStack();
  if (list.length === 0) return;
  const prev = list[list.length - 1];
  redoStack.update((r) => [...r, cloneImageEditorSnapshot(currentSnapshot())]);
  undoStack.set(list.slice(0, -1));
  applySnapshot(prev);
}

function handleRedo() {
  if (saveBusy()) return;
  const list = redoStack();
  if (list.length === 0) return;
  const next = list[list.length - 1];
  undoStack.update((u) => [...u, cloneImageEditorSnapshot(currentSnapshot())]);
  redoStack.set(list.slice(0, -1));
  applySnapshot(next);
}

function handleResetAll() {
  if (saveBusy()) return;
  if (!hasImageEdits(currentSnapshot())) return;
  pendingSaveMode = null;
  pushUndo();
  toneState.set({ ...DEFAULT_IMAGE_TONE });
  rotateQuarters.set(0);
  flipH.set(false);
  flipV.set(false);
  maxWidth.set(0);
  committedStrokes.set([]);
  draftStroke.set(null);
  compareOriginal.set(false);
  bumpCanvas();
  triggerCompositePreviewNow();
}

export function prepareImageEditorSession(
  path: string,
  dataUrl: string,
  width: number,
  height: number,
  onExit: (savedPath?: string, mode?: "overwrite" | "new") => void,
) {
  editorGeneration += 1;
  stopImageEditorTimers();
  PixWitCore.cancelImageEditPreview(0);

  sourcePath.set(path);
  sourceDataUrl.set(dataUrl);
  sourceWidth.set(Math.max(1, width));
  sourceHeight.set(Math.max(1, height));
  onEditorExit = onExit;

  activeTool.set("pen");
  toneState.set({ ...DEFAULT_IMAGE_TONE });
  rotateQuarters.set(0);
  flipH.set(false);
  flipV.set(false);
  maxWidth.set(0);
  committedStrokes.set([]);
  draftStroke.set(null);
  undoStack.set([]);
  redoStack.set([]);
  compareOriginal.set(false);
  previewResult.set(null);
  previewBakedStrokeCount.set(0);
  previewBusy.set(false);
  previewIndicatorVisible.set(false);
  saveBusy.set(false);
  statusText.set("");
  statusIsError.set(false);
  activePreviewReqId = 0;
  activeCommitReqId = 0;
  previewBakedSpecJson = "";
  pendingSaveMode = null;
  imgOriginPageX = null;
  imgOriginPageY = null;
  bumpCanvas();
}

export function cleanupImageEditorSession() {
  editorGeneration += 1;
  stopImageEditorTimers();
  PixWitCore.cancelImageEditPreview(0);
  onEditorExit = null;
  draftStroke.set(null);
  previewResult.set(null);
  previewBakedStrokeCount.set(0);
  previewBakedSpecJson = "";
  previewBusy.set(false);
  previewIndicatorVisible.set(false);
  saveBusy.set(false);
  pendingSaveMode = null;
  imgOriginPageX = null;
  imgOriginPageY = null;
  bumpCanvas();
}

function exitImageEditor() {
  if (saveBusy()) {
    statusIsError.set(false);
    statusText.set(tr("正在保存，请稍候...", "Saving, please wait..."));
    return;
  }
  const cb = onEditorExit;
  cleanupImageEditorSession();
  cb?.();
}

export function handleImageEditorKeyDown(e: {
  key: string;
  modifiers: { control?: boolean; platform?: boolean; alt?: boolean; shift?: boolean };
}): boolean {
  const mod = Boolean(e.modifiers?.control || e.modifiers?.platform);
  const k = e.key;
  if (k === "Escape") {
    exitImageEditor();
    return true;
  }
  if (mod && (k === "z" || k === "Z")) {
    handleUndo();
    return true;
  }
  if (mod && (k === "y" || k === "Y")) {
    handleRedo();
    return true;
  }
  if (mod && (k === "c" || k === "C")) {
    handleCopyEditedImage();
    return true;
  }
  return false;
}

function drawStrokeOnCanvas(
  cx: any,
  stroke: ImageStrokeOp,
  rectW: number,
  rectH: number,
) {
  if (stroke.points.length === 0) return;
  const minDim = Math.max(1, Math.min(rectW, rectH));
  const lineW = Math.max(1.5, stroke.widthRatio * minDim);
  const toPx = (pt: [number, number]): [number, number] => [pt[0] * rectW, pt[1] * rectH];

  cx.save();
  cx.lineCap = "round";
  cx.lineJoin = "round";
  cx.lineWidth = lineW;

  if (stroke.tool === "mosaic" && stroke.points.length >= 2) {
    const [x0, y0] = toPx(stroke.points[0]);
    const [x1, y1] = toPx(stroke.points[stroke.points.length - 1]);
    const lx = Math.min(x0, x1);
    const ty = Math.min(y0, y1);
    const rw = Math.max(2, Math.abs(x1 - x0));
    const rh = Math.max(2, Math.abs(y1 - y0));
    const step = Math.max(Math.max(6, Math.round(stroke.blockSize * 0.65)), Math.ceil(Math.max(rw, rh) / 48));
    for (let row = 0, y = ty; y < ty + rh; y += step, row += 1) {
      const ch = Math.min(step, ty + rh - y);
      for (let col = 0, x = lx; x < lx + rw; x += step, col += 1) {
        const cw = Math.min(step, lx + rw - x);
        cx.fillStyle = (row + col) % 2 === 0 ? "rgba(255, 255, 255, 0.28)" : "rgba(19, 17, 28, 0.28)";
        cx.fillRect(x, y, cw, ch);
      }
    }
    cx.strokeStyle = "#A78BFA";
    cx.lineWidth = 1;
    cx.strokeRect(lx, ty, rw, rh);
    cx.restore();
    return;
  }

  if (stroke.tool === "mosaic_brush") {
    cx.strokeStyle = "rgba(167, 139, 250, 0.45)";
    cx.lineWidth = Math.max(10, lineW * 1.4);
    cx.beginPath();
    const [sx, sy] = toPx(stroke.points[0]);
    cx.moveTo(sx, sy);
    for (let i = 1; i < stroke.points.length; i += 1) {
      const [px, py] = toPx(stroke.points[i]);
      cx.lineTo(px, py);
    }
    if (stroke.points.length === 1) cx.lineTo(sx + 0.5, sy + 0.5);
    cx.stroke();
    cx.restore();
    return;
  }

  cx.globalAlpha = stroke.alpha;
  cx.strokeStyle = stroke.color;
  cx.fillStyle = stroke.color;

  if (stroke.tool === "pen" || stroke.tool === "highlighter" || stroke.tool === "marker") {
    cx.beginPath();
    const [sx, sy] = toPx(stroke.points[0]);
    cx.moveTo(sx, sy);
    for (let i = 1; i < stroke.points.length; i += 1) {
      const [px, py] = toPx(stroke.points[i]);
      cx.lineTo(px, py);
    }
    if (stroke.points.length === 1) cx.lineTo(sx + 0.5, sy + 0.5);
    cx.stroke();
  } else if (stroke.points.length >= 2) {
    const [x0, y0] = toPx(stroke.points[0]);
    const [x1, y1] = toPx(stroke.points[stroke.points.length - 1]);
    if (stroke.tool === "rect") {
      cx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.max(1, Math.abs(x1 - x0)), Math.max(1, Math.abs(y1 - y0)));
    } else if (stroke.tool === "circle") {
      cx.beginPath();
      cx.ellipse((x0 + x1) * 0.5, (y0 + y1) * 0.5, Math.max(1, Math.abs(x1 - x0) * 0.5), Math.max(1, Math.abs(y1 - y0) * 0.5), 0, 0, Math.PI * 2);
      cx.stroke();
    } else if (stroke.tool === "arrow") {
      cx.beginPath();
      cx.moveTo(x0, y0);
      cx.lineTo(x1, y1);
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.hypot(dx, dy);
      if (len > 2) {
        const angle = Math.atan2(dy, dx);
        const headLen = Math.min(len * 0.45, Math.max(minDim * 0.028, lineW * 3.6));
        const wing = 0.48;
        cx.moveTo(x1, y1);
        cx.lineTo(x1 - headLen * Math.cos(angle - wing), y1 - headLen * Math.sin(angle - wing));
        cx.moveTo(x1, y1);
        cx.lineTo(x1 - headLen * Math.cos(angle + wing), y1 - headLen * Math.sin(angle + wing));
      }
      cx.stroke();
    }
  }
  cx.restore();
}

export function ImageEditorPanel() {
  const displayRect = () =>
    computeFittedImageRect(
      stageWidth(),
      stageHeight(),
      sourceWidth(),
      sourceHeight(),
      rotateQuarters(),
      14,
    );

  const isDirty = () => hasImageEdits(currentSnapshot());
  const activeImageSrc = () =>
    compareOriginal() || !previewResult()?.dataUrl ? sourceDataUrl() : previewResult()!.dataUrl;
  const overwriteOk = () => (previewResult() ? previewResult()!.overwriteSupported : true);
  const isTonePresetActive = (preset: ImageToneState) => {
    const cur = toneState();
    return (
      cur.brightness === preset.brightness &&
      cur.contrast === preset.contrast &&
      cur.saturation === preset.saturation &&
      cur.warmth === preset.warmth
    );
  };

  const canvasPan = PanResponder.create({
    onStartShouldSetPanResponder: () => !compareOriginal() && !saveBusy(),
    onStartShouldSetPanResponderCapture: () => !compareOriginal() && !saveBusy(),
    onMoveShouldSetPanResponder: () => !compareOriginal() && !saveBusy(),
    onMoveShouldSetPanResponderCapture: () => !compareOriginal() && !saveBusy(),
    onPanResponderGrant: (e) => {
      pendingSaveMode = null;
      imgOriginPageX = captureTrackOriginPageX(e);
      imgOriginPageY = captureTrackOriginPageY(e);
      const rect = displayRect();
      const lx = trackXFromPointer(e, imgOriginPageX);
      const ly = trackYFromPointer(e, imgOriginPageY);
      const pt = pointerToNormalizedImagePoint(lx, ly, {
        x: 0,
        y: 0,
        width: rect.width,
        height: rect.height,
      });
      if (!pt) return;
      const tool = activeTool();
      draftStroke.set({
        tool,
        color: activeColor(),
        widthRatio: strokeWidthRatioForTool(tool, strokeSizeLevel()),
        alpha: strokeAlphaForTool(tool),
        blockSize: mosaicBlockSize(),
        points: [pt],
      });
      bumpCanvas();
    },
    onPanResponderMove: (e) => {
      const cur = draftStroke();
      if (!cur) return;
      const rect = displayRect();
      const lx = trackXFromPointer(e, imgOriginPageX);
      const ly = trackYFromPointer(e, imgOriginPageY);
      const pt = pointerToNormalizedImagePoint(lx, ly, {
        x: 0,
        y: 0,
        width: rect.width,
        height: rect.height,
      });
      if (!pt) return;
      if (isFreehandImageTool(cur.tool)) {
        const last = cur.points[cur.points.length - 1];
        if (last && Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 0.003) return;
        draftStroke.set({ ...cur, points: [...cur.points, pt] });
      } else {
        draftStroke.set({ ...cur, points: [cur.points[0], pt] });
      }
      bumpCanvas();
    },
    onPanResponderRelease: () => {
      imgOriginPageX = null;
      imgOriginPageY = null;
      const finished = draftStroke();
      draftStroke.set(null);
      bumpCanvas();
      if (!finished || finished.points.length === 0) return;
      if (!isFreehandImageTool(finished.tool) && finished.points.length < 2) return;
      pushUndo();
      committedStrokes.update((list) => [...list, finished]);
      bumpCanvas();
      if (isMosaicImageTool(finished.tool)) {
        scheduleCompositePreview(40);
      }
    },
    onPanResponderTerminate: () => {
      imgOriginPageX = null;
      imgOriginPageY = null;
      draftStroke.set(null);
      bumpCanvas();
    },
  });

  const updateToneField = (field: keyof ImageToneState, nextVal: number) => {
    if (saveBusy()) return;
    const clamped = clampToneValue(nextVal);
    if (toneState()[field] === clamped) return;
    pendingSaveMode = null;
    pushUndo();
    toneState.update((cur) => ({ ...cur, [field]: clamped }));
    scheduleCompositePreview(90);
  };

  const applyTonePreset = (preset: ImageToneState) => {
    if (saveBusy()) return;
    pendingSaveMode = null;
    pushUndo();
    toneState.set({ ...preset });
    scheduleCompositePreview(50);
  };

  const tools: Array<{ id: ImageEditorTool; label: string; tip: string }> = [
    { id: "pen", label: tr("画笔", "Pen"), tip: tr("自由画笔", "Freehand pen") },
    { id: "highlighter", label: tr("荧光笔", "Highlight"), tip: tr("半透明荧光笔", "Semi-transparent highlighter") },
    { id: "marker", label: tr("粗笔", "Marker"), tip: tr("加粗马克笔", "Bold marker") },
    { id: "arrow", label: tr("箭头", "Arrow"), tip: tr("标注箭头", "Arrow") },
    { id: "rect", label: tr("矩形", "Rect"), tip: tr("矩形框", "Rectangle") },
    { id: "circle", label: tr("椭圆", "Circle"), tip: tr("椭圆框", "Ellipse") },
    { id: "mosaic_brush", label: tr("马赛克笔", "Mosaic pen"), tip: tr("涂抹式马赛克", "Freehand mosaic brush") },
    { id: "mosaic", label: tr("马赛克框", "Mosaic box"), tip: tr("框选区域马赛克", "Box mosaic") },
  ];

  const toneRows: Array<{ key: keyof ImageToneState; label: string }> = [
    { key: "brightness", label: tr("亮度", "Bright") },
    { key: "contrast", label: tr("对比", "Contrast") },
    { key: "saturation", label: tr("饱和", "Saturate") },
    { key: "warmth", label: tr("色温", "Warmth") },
  ];

  const mosaicSizeOptions = [
    { v: 8, label: tr("细", "S") },
    { v: 14, label: tr("中", "M") },
    { v: 22, label: tr("粗", "L") },
    { v: 32, label: tr("特粗", "XL") },
  ];

  const strokeSizeOptions = [
    { v: 1, label: tr("细", "S") },
    { v: 2, label: tr("中", "M") },
    { v: 3, label: tr("粗", "L") },
    { v: 4, label: tr("特粗", "XL") },
  ];

  const resizeOptions = [
    { w: 0, label: tr("原尺寸", "Orig") },
    { w: 1920, label: "1920" },
    { w: 1280, label: "1280" },
    { w: 800, label: "800" },
  ];

  return (
    <View style={{ flex: 1 }}>
      {(() => {
        const M = getTheme();
        return (
          <View style={{ flex: 1, backgroundColor: M.bgCanvas, overflow: "hidden" }}>
            {/* 1. 顶部工具栏 */}
            <View
              style={{
                height: 42,
                backgroundColor: M.bgBar,
                borderBottomWidth: 1,
                borderBottomColor: M.borderHairline,
                paddingLeft: 12,
                paddingRight: 12,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Button
                  onPress={exitImageEditor}
                  tooltip={pixTooltip(tr("返回查看 (Esc)", "Back to viewer (Esc)"))}
                  hoverStyle={{ backgroundColor: M.ghostHover }}
                  style={{
                    height: 26,
                    paddingLeft: 8,
                    paddingRight: 9,
                    borderRadius: 6,
                    backgroundColor: M.bgCard,
                    borderWidth: 1,
                    borderColor: M.borderHairline,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: M.textPrimary, fontSize: 11.5 }}>{tr("← 返回", "← Back")}</Text>
                </Button>

                <View style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 5, backgroundColor: M.bgCard }}>
                  <Text style={{ color: M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                    {previewResult()?.ok
                      ? `${previewResult()!.width}×${previewResult()!.height}`
                      : `${sourceWidth()}×${sourceHeight()}`}
                  </Text>
                </View>
              </View>

              {/* 绘图与马赛克工具切换 */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  padding: 2,
                  gap: 2,
                  borderRadius: 8,
                  backgroundColor: M.bgWell,
                  borderWidth: 1,
                  borderColor: M.borderHairline,
                }}
              >
                {tools.map((item) => (
                  <Button
                    onPress={() => activeTool.set(item.id)}
                    tooltip={pixTooltip(item.tip)}
                    hoverStyle={{ backgroundColor: activeTool() === item.id ? M.accentSegBg : M.ghostHover }}
                    style={{
                      height: 24,
                      paddingLeft: 8,
                      paddingRight: 8,
                      borderRadius: 6,
                      backgroundColor: activeTool() === item.id ? M.accentSegBg : "transparent",
                      borderWidth: activeTool() === item.id ? 1 : 0,
                      borderColor: activeTool() === item.id ? M.borderViolet : "transparent",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: activeTool() === item.id ? M.textPrimary : M.textSecondary,
                        fontSize: 11,
                        fontWeight: activeTool() === item.id ? "600" : "500",
                      }}
                    >
                      {item.label}
                    </Text>
                  </Button>
                ))}
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Button
                  onPress={handleUndo}
                  disabled={undoStack().length === 0}
                  tooltip={pixTooltip(tr("撤销 (Ctrl+Z)", "Undo (Ctrl+Z)"))}
                  hoverStyle={{ backgroundColor: M.ghostHover }}
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 6,
                    backgroundColor: M.bgCard,
                    borderWidth: 1,
                    borderColor: M.borderHairline,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: undoStack().length > 0 ? 1 : 0.35,
                  }}
                >
                  <Text style={{ color: M.textPrimary, fontSize: 12 }}>↶</Text>
                </Button>
                <Button
                  onPress={handleRedo}
                  disabled={redoStack().length === 0}
                  tooltip={pixTooltip(tr("重做 (Ctrl+Y)", "Redo (Ctrl+Y)"))}
                  hoverStyle={{ backgroundColor: M.ghostHover }}
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 6,
                    backgroundColor: M.bgCard,
                    borderWidth: 1,
                    borderColor: M.borderHairline,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: redoStack().length > 0 ? 1 : 0.35,
                  }}
                >
                  <Text style={{ color: M.textPrimary, fontSize: 12 }}>↷</Text>
                </Button>
                <Button
                  onPress={() => {
                    compareOriginal.set(!compareOriginal());
                    bumpCanvas();
                  }}
                  disabled={!isDirty()}
                  tooltip={pixTooltip(tr("切换对比原图", "Compare original"))}
                  hoverStyle={{ backgroundColor: M.ghostHover }}
                  style={{
                    height: 26,
                    paddingLeft: 8,
                    paddingRight: 8,
                    borderRadius: 6,
                    backgroundColor: compareOriginal() ? M.accentSoft : M.bgCard,
                    borderWidth: 1,
                    borderColor: compareOriginal() ? M.borderViolet : M.borderHairline,
                    justifyContent: "center",
                    opacity: isDirty() ? 1 : 0.4,
                  }}
                >
                  <Text style={{ color: compareOriginal() ? M.violetTint : M.textSecondary, fontSize: 11 }}>{tr("对比", "Compare")}</Text>
                </Button>
                <Button
                  onPress={handleResetAll}
                  disabled={!isDirty()}
                  tooltip={pixTooltip(tr("重置所有修改", "Reset all edits"))}
                  hoverStyle={{ backgroundColor: M.ghostHover }}
                  style={{
                    height: 26,
                    paddingLeft: 8,
                    paddingRight: 8,
                    borderRadius: 6,
                    backgroundColor: M.bgCard,
                    borderWidth: 1,
                    borderColor: M.borderHairline,
                    justifyContent: "center",
                    opacity: isDirty() ? 1 : 0.4,
                  }}
                >
                  <Text style={{ color: M.textSecondary, fontSize: 11 }}>{tr("重置", "Reset")}</Text>
                </Button>
              </View>
            </View>

            {/* 2. 主编辑工作区：左画布，右属性与色调栏 */}
            <View style={{ flex: 1, flexDirection: "row", padding: 12, gap: 12, minHeight: 0 }}>
              {/* 左侧交互画布舞台 */}
              <View
                onLayout={(e) => {
                  const w = Math.round(e.bounds.size.width);
                  const h = Math.round(e.bounds.size.height);
                  let changed = false;
                  if (w > 40 && Math.abs(stageWidth() - w) >= 1) {
                    stageWidth.set(w);
                    changed = true;
                  }
                  if (h > 40 && Math.abs(stageHeight() - h) >= 1) {
                    stageHeight.set(h);
                    changed = true;
                  }
                  if (changed) bumpCanvas();
                }}
                style={{
                  flex: 1,
                  backgroundColor: M.bgWell,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: M.borderHairline,
                  overflow: "hidden",
                  position: "relative",
                }}
              >
                {Boolean(activeImageSrc()) ? (
                  <View
                    {...canvasPan.panHandlers}
                    style={{
                      position: "absolute",
                      left: displayRect().x,
                      top: displayRect().y,
                      width: displayRect().width,
                      height: displayRect().height,
                      cursor: compareOriginal() ? "default" : "crosshair",
                      pointerEvents: "box-only",
                    }}
                  >
                    <Image
                      src={activeImageSrc()}
                      fadeDuration={0}
                      style={{ width: "100%", height: "100%", objectFit: "fill", pointerEvents: "none" }}
                    />
                    <Canvas
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: displayRect().width,
                        height: displayRect().height,
                        pointerEvents: "none",
                      }}
                      draw={(cx) => {
                        void canvasRevision();
                        const rect = displayRect();
                        const w = Math.max(1, rect.width);
                        const h = Math.max(1, rect.height);
                        cx.clearRect(0, 0, w + 4, h + 4);
                        if (compareOriginal()) return;
                        const baked = previewBakedStrokeCount();
                        const unbaked = committedStrokes().slice(baked);
                        for (const s of unbaked) {
                          drawStrokeOnCanvas(cx, s, w, h);
                        }
                        const live = draftStroke();
                        if (live) {
                          drawStrokeOnCanvas(cx, live, w, h);
                        }
                      }}
                    />
                  </View>
                ) : null}

                {previewIndicatorVisible() ? (
                  <View
                    style={{
                      position: "absolute",
                      right: 10,
                      top: 10,
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 3,
                      paddingBottom: 3,
                      borderRadius: 6,
                      backgroundColor: M.overlaySurface,
                      pointerEvents: "none",
                    }}
                  >
                    <Text style={{ color: M.overlayForeground, fontSize: 10.5 }}>{tr("渲染中...", "Rendering...")}</Text>
                  </View>
                ) : null}

                {compareOriginal() ? (
                  <View
                    style={{
                      position: "absolute",
                      left: 10,
                      top: 10,
                      paddingLeft: 8,
                      paddingRight: 8,
                      paddingTop: 3,
                      paddingBottom: 3,
                      borderRadius: 6,
                      backgroundColor: M.overlaySurface,
                      pointerEvents: "none",
                    }}
                  >
                    <Text style={{ color: M.overlayForeground, fontSize: 10.5 }}>{tr("原图", "Original")}</Text>
                  </View>
                ) : null}
              </View>

              {/* 右侧属性与色调栏 */}
              <View style={{ width: 286, flexShrink: 0, minHeight: 0 }}>
                <Scroll style={{ flex: 1 }} contentStyle={{ gap: 10 }}>
                  {/* A. 画笔 / 马赛克属性 */}
                  <View
                    style={{
                      backgroundColor: M.bgSurface,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: M.borderHairline,
                      padding: 12,
                      gap: 10,
                    }}
                  >
                    {!isMosaicImageTool(activeTool()) ? (
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                        {IMAGE_EDITOR_COLORS.map((hex) => (
                          <Button
                            onPress={() => activeColor.set(hex)}
                            style={{
                              width: 22,
                              height: 22,
                              borderRadius: 11,
                              backgroundColor: hex,
                              borderWidth: activeColor() === hex ? 2.5 : 1,
                              borderColor: activeColor() === hex ? M.accentSolid : M.borderHairline,
                            }}
                          />
                        ))}
                      </View>
                    ) : null}

                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <Text style={{ color: M.textSecondary, fontSize: 11 }}>
                        {isMosaicImageTool(activeTool()) ? tr("马赛克粒度", "Block") : tr("粗细", "Size")}
                      </Text>
                      <View style={{ flexDirection: "row", gap: 4 }}>
                        {isMosaicImageTool(activeTool())
                          ? mosaicSizeOptions.map((opt) => (
                              <Button
                                onPress={() => mosaicBlockSize.set(opt.v)}
                                hoverStyle={{ backgroundColor: mosaicBlockSize() === opt.v ? M.accentSegBg : M.ghostHover }}
                                style={{
                                  height: 24,
                                  paddingLeft: 8,
                                  paddingRight: 8,
                                  borderRadius: 6,
                                  backgroundColor: mosaicBlockSize() === opt.v ? M.accentSegBg : M.bgWell,
                                  borderWidth: 1,
                                  borderColor: mosaicBlockSize() === opt.v ? M.borderViolet : M.borderHairline,
                                  justifyContent: "center",
                                }}
                              >
                                <Text style={{ color: mosaicBlockSize() === opt.v ? M.textPrimary : M.textSecondary, fontSize: 11 }}>
                                  {opt.label}
                                </Text>
                              </Button>
                            ))
                          : strokeSizeOptions.map((opt) => (
                              <Button
                                onPress={() => strokeSizeLevel.set(opt.v)}
                                hoverStyle={{ backgroundColor: strokeSizeLevel() === opt.v ? M.accentSegBg : M.ghostHover }}
                                style={{
                                  height: 24,
                                  paddingLeft: 8,
                                  paddingRight: 8,
                                  borderRadius: 6,
                                  backgroundColor: strokeSizeLevel() === opt.v ? M.accentSegBg : M.bgWell,
                                  borderWidth: 1,
                                  borderColor: strokeSizeLevel() === opt.v ? M.borderViolet : M.borderHairline,
                                  justifyContent: "center",
                                }}
                              >
                                <Text style={{ color: strokeSizeLevel() === opt.v ? M.textPrimary : M.textSecondary, fontSize: 11 }}>
                                  {opt.label}
                                </Text>
                              </Button>
                            ))}
                      </View>
                    </View>
                  </View>

                  {/* B. 色调调整与预设 */}
                  <View
                    style={{
                      backgroundColor: M.bgSurface,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: M.borderHairline,
                      padding: 12,
                      gap: 10,
                    }}
                  >
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                      {IMAGE_TONE_PRESETS.map((preset) => (
                        <Button
                          onPress={() => applyTonePreset(preset.tone)}
                          hoverStyle={{ backgroundColor: isTonePresetActive(preset.tone) ? M.accentSegBg : M.ghostHover }}
                          style={{
                            height: 24,
                            paddingLeft: 8,
                            paddingRight: 8,
                            borderRadius: 6,
                            backgroundColor: isTonePresetActive(preset.tone) ? M.accentSegBg : M.bgWell,
                            borderWidth: 1,
                            borderColor: isTonePresetActive(preset.tone) ? M.borderViolet : M.borderHairline,
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: isTonePresetActive(preset.tone) ? M.textPrimary : M.textSecondary, fontSize: 11 }}>
                            {tr(preset.labelZh, preset.labelEn)}
                          </Text>
                        </Button>
                      ))}
                    </View>

                    <View style={{ gap: 7 }}>
                      {toneRows.map((row) => (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Text style={{ color: M.textSecondary, fontSize: 11, width: 32 }}>{row.label}</Text>
                          <Button
                            onPress={() => updateToneField(row.key, toneState()[row.key] - 10)}
                            hoverStyle={{ backgroundColor: M.ghostHover }}
                            style={{
                              width: 22,
                              height: 22,
                              borderRadius: 5,
                              backgroundColor: M.bgWell,
                              borderWidth: 1,
                              borderColor: M.borderHairline,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: M.textSecondary, fontSize: 12 }}>−</Text>
                          </Button>
                          <View
                            style={{
                              flex: 1,
                              height: 6,
                              borderRadius: 3,
                              backgroundColor: M.bgWell,
                              overflow: "hidden",
                              position: "relative",
                            }}
                          >
                            <View
                              style={{
                                position: "absolute",
                                left:
                                  toneState()[row.key] >= 0
                                    ? "50%"
                                    : `${Math.round(((toneState()[row.key] + 100) / 200) * 100)}%`,
                                width: `${Math.abs(toneState()[row.key]) * 0.5}%`,
                                top: 0,
                                bottom: 0,
                                backgroundColor: M.accentSolid,
                              }}
                            />
                            <View style={{ position: "absolute", left: "50%", top: 0, bottom: 0, width: 1, backgroundColor: M.borderDivider }} />
                          </View>
                          <Button
                            onPress={() => updateToneField(row.key, toneState()[row.key] + 10)}
                            hoverStyle={{ backgroundColor: M.ghostHover }}
                            style={{
                              width: 22,
                              height: 22,
                              borderRadius: 5,
                              backgroundColor: M.bgWell,
                              borderWidth: 1,
                              borderColor: M.borderHairline,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: M.textSecondary, fontSize: 12 }}>+</Text>
                          </Button>
                          <Text
                            style={{
                              color: toneState()[row.key] !== 0 ? M.violetTint : M.textMuted,
                              fontSize: 10.5,
                              width: 30,
                              textAlign: "right",
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {toneState()[row.key] > 0 ? `+${toneState()[row.key]}` : `${toneState()[row.key]}`}
                          </Text>
                        </View>
                      ))}
                    </View>

                    {/* 旋转与翻转 */}
                    <View style={{ flexDirection: "row", gap: 6, paddingTop: 6, borderTopWidth: 1, borderTopColor: M.borderHairline }}>
                      <Button
                        onPress={() => {
                          if (saveBusy()) return;
                          pendingSaveMode = null;
                          pushUndo();
                          rotateQuarters.set((rotateQuarters() + 1) % 4);
                          bumpCanvas();
                          scheduleCompositePreview(40);
                        }}
                        hoverStyle={{ backgroundColor: M.ghostHover }}
                        style={{
                          flex: 1,
                          height: 26,
                          borderRadius: 6,
                          backgroundColor: M.bgWell,
                          borderWidth: 1,
                          borderColor: M.borderHairline,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: M.textPrimary, fontSize: 11 }}>{tr("↻ 90°", "↻ 90°")}</Text>
                      </Button>
                      <Button
                        onPress={() => {
                          if (saveBusy()) return;
                          pendingSaveMode = null;
                          pushUndo();
                          flipH.set(!flipH());
                          scheduleCompositePreview(40);
                        }}
                        hoverStyle={{ backgroundColor: M.ghostHover }}
                        style={{
                          flex: 1,
                          height: 26,
                          borderRadius: 6,
                          backgroundColor: flipH() ? M.accentSoft : M.bgWell,
                          borderWidth: 1,
                          borderColor: flipH() ? M.borderViolet : M.borderHairline,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: flipH() ? M.violetTint : M.textPrimary, fontSize: 11 }}>{tr("⇄ 翻转", "⇄ Flip")}</Text>
                      </Button>
                      <Button
                        onPress={() => {
                          if (saveBusy()) return;
                          pendingSaveMode = null;
                          pushUndo();
                          flipV.set(!flipV());
                          scheduleCompositePreview(40);
                        }}
                        hoverStyle={{ backgroundColor: M.ghostHover }}
                        style={{
                          flex: 1,
                          height: 26,
                          borderRadius: 6,
                          backgroundColor: flipV() ? M.accentSoft : M.bgWell,
                          borderWidth: 1,
                          borderColor: flipV() ? M.borderViolet : M.borderHairline,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: flipV() ? M.violetTint : M.textPrimary, fontSize: 11 }}>{tr("⇅ 翻转", "⇅ Flip")}</Text>
                      </Button>
                    </View>
                  </View>

                  {/* C. 输出尺寸与保存 */}
                  <View
                    style={{
                      backgroundColor: M.bgSurface,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: M.borderHairline,
                      padding: 12,
                      gap: 10,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      {resizeOptions.map((opt) => (
                        <Button
                          onPress={() => {
                            if (saveBusy()) return;
                            pendingSaveMode = null;
                            pushUndo();
                            maxWidth.set(opt.w);
                            scheduleCompositePreview(40);
                          }}
                          hoverStyle={{ backgroundColor: maxWidth() === opt.w ? M.accentSegBg : M.ghostHover }}
                          style={{
                            flex: 1,
                            height: 24,
                            borderRadius: 5,
                            backgroundColor: maxWidth() === opt.w ? M.accentSegBg : M.bgWell,
                            borderWidth: 1,
                            borderColor: maxWidth() === opt.w ? M.borderViolet : M.borderHairline,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: maxWidth() === opt.w ? M.textPrimary : M.textSecondary, fontSize: 10.5 }}>
                            {opt.label}
                          </Text>
                        </Button>
                      ))}
                    </View>

                    {statusText() ? (
                      <Text style={{ color: statusIsError() ? M.dangerText : M.textSecondary, fontSize: 11 }}>{statusText()}</Text>
                    ) : null}

                    <Button
                      onPress={() => handleSaveImage("new")}
                      disabled={!isDirty() || saveBusy()}
                      tooltip={pixTooltip(tr("另存为新图片", "Save as new image"))}
                      hoverStyle={{ backgroundColor: M.accentHover }}
                      style={{
                        height: 34,
                        borderRadius: 8,
                        backgroundColor: M.accentSolid,
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: isDirty() && !saveBusy() ? 1 : 0.45,
                      }}
                    >
                      <Text style={{ color: M.textOnAccent, fontSize: 12, fontWeight: "600" }}>
                        {saveBusy() ? tr("保存中...", "Saving...") : tr("另存为新图", "Save as new")}
                      </Text>
                    </Button>

                    <View style={{ flexDirection: "row", gap: 6 }}>
                      <Button
                        onPress={() => handleSaveImage("overwrite")}
                        disabled={!isDirty() || saveBusy() || !overwriteOk()}
                        hoverStyle={{ backgroundColor: M.ghostHover }}
                        style={{
                          flex: 1,
                          height: 30,
                          borderRadius: 7,
                          backgroundColor: M.bgCard,
                          borderWidth: 1,
                          borderColor: M.borderHairline,
                          alignItems: "center",
                          justifyContent: "center",
                          opacity: isDirty() && !saveBusy() && overwriteOk() ? 1 : 0.4,
                        }}
                      >
                        <Text style={{ color: M.textPrimary, fontSize: 11.5 }}>{tr("覆盖原图", "Overwrite")}</Text>
                      </Button>
                      <Button
                        onPress={handleCopyEditedImage}
                        disabled={saveBusy()}
                        tooltip={pixTooltip(tr("复制当前画面 (Ctrl+C)", "Copy image (Ctrl+C)"))}
                        hoverStyle={{ backgroundColor: M.ghostHover }}
                        style={{
                          flex: 1,
                          height: 30,
                          borderRadius: 7,
                          backgroundColor: M.bgCard,
                          borderWidth: 1,
                          borderColor: M.borderHairline,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: M.textPrimary, fontSize: 11.5 }}>{tr("复制", "Copy")}</Text>
                      </Button>
                    </View>
                  </View>
                </Scroll>
              </View>
            </View>
          </View>
        );
      })()}
    </View>
  );
}
