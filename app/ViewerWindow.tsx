import { Image, List, PanResponder, Scroll, signal, Text, Video, View, type ViewRef } from "nsh";
import { Button, Command, Input, type CommandItem } from "nsh/base";
import { pixTooltip } from "./PixTooltip";
import { isAvailable, Menu, Window, type MenuItem } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";
import { clearWindowTaskbarProgress, setWindowTaskbarProgress } from "./taskbarProgress";

import closeIcon from "./assets/icons/close.svg";
import copyIcon from "./assets/icons/copy.svg";
import pinIcon from "./assets/icons/pin.svg";
import { openFolderPicker } from "./FolderPickerWindow";
import {
  classifyMediaPath,
  extractMediaPathFromArgs,
  fileExtension,
  type MediaKind,
} from "./mediaKinds";
import { cleanupEditorSession, handleEditorKeyDown, MediaEditorPanel, prepareEditorSession } from "./MediaEditor";
import { cleanupImageEditorSession, handleImageEditorKeyDown, ImageEditorPanel, prepareImageEditorSession } from "./ImageEditor";
import { closeGifEditor, GifFrameEditorPanel, gifEditorOpen, openGifEditor } from "./GifFrameEditor";
import { t, tr } from "./i18n";
import { captureTrackOriginPageX, trackXFromPointer } from "./pointerTrackLogic";
import { createVideoProgressInteractionPolicy } from "./videoProgressLogic";
import { boundedRecord } from "./lifecycle";
import { getTheme, resolveDisabledControlColors } from "./theme";
import { createViewerImageCopyRequest } from "./viewerCopyLogic";
import {
  canApplyViewerOcrResult,
  canApplyViewerEditResult,
  canExportViewerOcrSession,
  computePointerCenteredZoomOffset,
  computePrefetchOffsets,
  findMediaIndexByPath,
  normalizeMediaPathKey as normalizePathKey,
  resolveGallerySelectionAfterUpdate,
  resolveViewerImageNavStep,
  resolveViewerOcrTargetPath,
  shouldCaptureViewerNavKeys,
} from "./viewerLogic";
import {
  computeContainedImageRect,
  pickDefaultOcrView,
  resolveOcrCopyPayload,
  type OcrAsyncPoll,
  type OcrBox,
  type OcrFigure,
  type OcrLayoutBlock,
} from "./ocrLogic";
import { OcrResultPanel } from "./OcrResultPanel";
import { OcrTextOverlay } from "./OcrTextOverlay";
import { openVideoPicker } from "./VideoPickerWindow";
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
  type VideoSeekGate,
  VIDEO_PLAYBACK_RATES,
} from "./videoPlayerLogic";
import {
  createVideoOpenTrace,
  formatVideoOpenTimingLog,
  markVideoOpenError,
  markVideoOpenFirstProgress,
  markVideoOpenLoaded,
  markVideoOpenLoadStart,
  markVideoOpenPlayRequested,
  VIDEO_DEFERRED_GALLERY_FALLBACK_MS,
  VIDEO_LOADING_PILL_DELAY_MS,
  type VideoOpenSource,
  type VideoOpenTrace,
} from "./videoOpenTiming";

export interface GalleryItem {
  path: string;
  folder: string;
  filename: string;
  width: number;
  height: number;
  fileSize: number;
  modifiedTs: number;
  ocrText: string;
  favorite?: boolean;
  mediaKind?: MediaKind;
  durationSec?: number;
}

interface VideoListEntry {
  name?: string;
  path: string;
  fileSize?: number;
  modifiedTs?: number;
}

interface VideoListResult {
  ok: boolean;
  path: string;
  parent: string;
  dirs?: unknown[];
  videos?: VideoListEntry[];
  error?: string | null;
}

interface GalleryListResult {
  ok: boolean;
  total: number;
  folder: string;
  items: GalleryItem[];
  videos?: VideoListEntry[];
  elapsedMs: number;
  error?: string | null;
}

interface GalleryRequestToken {
  requestId: number;
}

interface AsyncGalleryListResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  syncMs: number;
  result?: GalleryListResult | null;
}

export function isLatestGalleryResponse(
  activeRequestId: number,
  responseRequestId: number,
  ready: boolean,
  inFlight: boolean,
): boolean {
  return activeRequestId > 0
    && responseRequestId === activeRequestId
    && ready
    && !inFlight;
}

interface ThumbBatchResult {
  ready: Record<string, string>;
  failed: string[];
  queued: number;
  pending: number;
}

interface ViewerLoadResult {
  ok: boolean;
  path: string;
  dataUrl: string;
  width: number;
  height: number;
  fileSize: number;
  cached: boolean;
  elapsedMs: number;
  error?: string | null;
}

interface AsyncViewerLoadResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: ViewerLoadResult | null;
}

interface AsyncExportImageResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: { ok: boolean; outputPath: string; format: string; fileSize: number; message: string } | null;
}

interface CopyResult {
  ok: boolean;
  message: string;
}

interface InsightResult {
  ok: boolean;
  path?: string;
  width?: number;
  height?: number;
  format?: string;
  avgColor?: string;
  palette?: string[];
  brightness?: number;
  contrast?: number;
  edgeDensity?: number;
  orientation?: string;
  category?: string;
  layout?: OcrLayoutBlock[];
  figures?: OcrFigure[];
  layoutSummary?: string;
  summary?: string;
  markdown?: string;
  error?: string | null;
}

interface InsightAsyncResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: InsightResult | null;
}

interface ImageEditAsyncResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: ImageEditPreview | null;
}

interface ImageEditPreview {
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

interface ImageEditCommitAsyncResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: { ok: boolean; outputPath: string; message: string } | null;
}

interface ImageCopyAsyncResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: CopyResult | null;
}

interface PrintAsyncResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: { ok: boolean; message: string } | null;
}

interface ExportOcrDocResult {
  ok: boolean;
  outputPath: string;
  assets: string[];
  message: string;
}

interface DeleteResult {
  ok: boolean;
  message: string;
}

interface GalleryRow {
  key: string;
  cells: Array<{ item: GalleryItem; index: number }>;
}

const currentFolder = signal<string>("");
const activeFolderLabel = signal<string>("截图历史");
const searchQuery = signal<string>("");
const favoritesOnly = signal<boolean>(false);
const galleryItems = signal<GalleryItem[]>([]);
const galleryTotal = signal<number>(0);
const galleryStatus = signal<string>("就绪");
const galleryLoading = signal<boolean>(false);
const viewMode = signal<"grid" | "viewer" | "editor" | "image_editor">("grid");
const showExportMenu = signal<boolean>(false);
const showMoreMenu = signal<boolean>(false);

const thumbUrlMap = signal<Record<string, string>>({});
const thumbFailureMap = signal<Record<string, boolean>>({});
const gridCols = signal<number>(4);
const selectedIndex = signal<number>(0);
const viewerImage = signal<ViewerLoadResult | null>(null);
const viewerZoom = signal<number>(1.0);
const viewerOffset = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const viewerRotation = signal<number>(0);
const viewerOcrText = signal<string | null>(null);
const viewerOcrMarkdown = signal<string>("");
const viewerOcrView = signal<"markdown" | "text">("markdown");
const viewerOcrElapsed = signal<number>(0);
const viewerOcrCached = signal<boolean>(false);
const viewerOcrBlocks = signal<OcrBox[]>([]);
const viewerOcrImageSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });
const viewerOcrLayout = signal<OcrLayoutBlock[]>([]);
const viewerOcrFigures = signal<OcrFigure[]>([]);
const viewerOcrHasContent = signal<boolean>(false);
const viewerOcrBusy = signal<boolean>(false);
const viewerOcrStage = signal<string>("");
const viewerOcrProgress = signal<{ done: number; total: number }>({ done: 0, total: 0 });
const viewerOcrOverlayVisible = signal<boolean>(false);
const viewerOcrSelectedBoxes = signal<number[]>([]);
const viewerOcrError = signal<string | null>(null);
const viewerStageSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });
const viewerInsightOpen = signal<boolean>(false);
const viewerInsightSummary = signal<string>("");
const viewerInsightMarkdown = signal<string>("");
const viewerInsightMeta = signal<InsightResult | null>(null);
const viewerInsightBusy = signal<boolean>(false);
const viewerInsightError = signal<string | null>(null);
const viewerEditPreview = signal<ImageEditPreview | null>(null);
const viewerEditBusy = signal<boolean>(false);
const viewerEditSaving = signal<boolean>(false);
let viewerSaveRequestId = 0;
let viewerSavePollTimer: number | undefined;
const viewerEditError = signal<string | null>(null);
const printBusy = signal<boolean>(false);
const printError = signal<string | null>(null);
let viewerOcrRequestId = 0;
let viewerOcrPollTimer: number | undefined;
let viewerInsightRequestId = 0;
let viewerInsightPollTimer: number | undefined;
let viewerEditRequestId = 0;
let viewerEditPollTimer: number | undefined;
let viewerCopyRequestId = 0;
let viewerCopyPollTimer: number | undefined;
let printRequestId = 0;
let printPollTimer: number | undefined;
const showInfoHud = signal<boolean>(false);
const showEditMenu = signal<boolean>(false);
const isDragOver = signal<boolean>(false);
const pendingDeletePath = signal<string | null>(null);

const viewerPlaying = signal<boolean>(false);
const viewerVideoSrc = signal<string>("");
const viewerShowsVideo = signal<boolean>(false);
const viewerVideoTime = signal<number>(0);
const viewerVideoDuration = signal<number>(0);
const viewerVideoLoaded = signal<boolean>(false);
const viewerVideoLoadingPill = signal<boolean>(false);
const viewerVideoPosterUrl = signal<string>("");
const viewerVideoError = signal<string | null>(null);
const viewerVideoBuffering = signal<boolean>(false);
const viewerVideoMuted = signal<boolean>(false);
const viewerVideoVolume = signal<number>(1);
const viewerVideoRate = signal<number>(1);
const viewerVideoResumeSec = signal<number>(0);
const viewerVideoProgressWidth = signal<number>(150);

const panStartOffset = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const panStartPointer = signal<{ x: number; y: number }>({ x: 0, y: 0 });

let initialized = false;
let viewerWindowClosed = false;
let thumbPollTimer: number | undefined;
let galleryPollTimer: number | undefined;
let activeGalleryRequestId = 0;
let deleteConfirmTimer: number | undefined;
let viewerVideoSeekTimer: number | undefined;
let viewerVideoLoadingPillTimer: number | undefined;
let deferredSiblingGalleryTimer: number | undefined;
let pendingSiblingGalleryLoader: (() => void) | null = null;
let viewerVideoTraceId = 0;
let viewerVideoOpenTrace: VideoOpenTrace | null = null;
let viewerVideoDragging = false;
let viewerVideoTrackOriginPageX: number | null = null;
let viewerVideoDragTargetSec: number | null = null;
let viewerVideoPendingSeek: number | null = null;
let viewerVideoSeekGate: VideoSeekGate | null = null;
let viewerOcrTargetPath = "";
let viewerVideoRef: { seek(seconds: number): void } | null = null;
let viewerCloseUnsubscribe: (() => void) | null = null;
let viewerBoundWindow: object | null = null;
let lastViewerTapTs = 0;
let lastViewerTapPos = { x: 0, y: 0 };
let pinImageHandler: ((path: string) => void) | null = null;

function itemMediaKind(item: GalleryItem | null | undefined): MediaKind {
  if (!item) return "image";
  return item.mediaKind ?? classifyMediaPath(item.path) ?? "image";
}

function formatSizeKb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "--";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function clearViewerPollTimer(timer: number | undefined): undefined {
  if (timer !== undefined) clearTimeout(timer);
  return undefined;
}

function clearViewerOcrState() {
  viewerOcrRequestId += 1;
  viewerOcrPollTimer = clearViewerPollTimer(viewerOcrPollTimer);
  viewerOcrTargetPath = "";
  viewerOcrBusy.set(false);
  viewerOcrStage.set("");
  viewerOcrProgress.set({ done: 0, total: 0 });
  viewerOcrCached.set(false);
  viewerOcrBlocks.set([]);
  viewerOcrImageSize.set({ width: 0, height: 0 });
  viewerOcrOverlayVisible.set(false);
  viewerOcrSelectedBoxes.set([]);
  viewerOcrError.set(null);
  viewerOcrText.set(null);
  viewerOcrMarkdown.set("");
  viewerOcrLayout.set([]);
  viewerOcrFigures.set([]);
  viewerOcrHasContent.set(false);
  viewerOcrElapsed.set(0);
}

function clearViewerInsightState() {
  viewerInsightRequestId += 1;
  viewerInsightPollTimer = clearViewerPollTimer(viewerInsightPollTimer);
  viewerInsightBusy.set(false);
  viewerInsightError.set(null);
  viewerInsightOpen.set(false);
  viewerInsightSummary.set("");
  viewerInsightMarkdown.set("");
  viewerInsightMeta.set(null);
}

function cancelViewerEditWork() {
  // Explicitly confirmed saves finish in the background, including after item changes.
  const previousPreview = viewerEditPreview();
  if (previousPreview) PixWitCore.cancelImageEditPreview(previousPreview.editId);
  else PixWitCore.cancelImageEditPreview(0);
  viewerEditRequestId += 1;
  viewerEditPollTimer = clearViewerPollTimer(viewerEditPollTimer);
  viewerEditBusy.set(false);
  viewerEditError.set(null);
  viewerEditPreview.set(null);
}

function cancelViewerCopyWork() {
  if (viewerCopyRequestId > 0) PixWitCore.cancelImageCopy(viewerCopyRequestId);
  viewerCopyRequestId = 0;
  viewerCopyPollTimer = clearViewerPollTimer(viewerCopyPollTimer);
}

function cancelPrintWork() {
  printRequestId += 1;
  printPollTimer = clearViewerPollTimer(printPollTimer);
  printBusy.set(false);
  printError.set(null);
}

let viewerRootRef: ViewRef | null = null;
let viewerFocusTimer: ReturnType<typeof setTimeout> | undefined;
const searchInputFocused = signal(false);
let lastStepDirection: 1 | -1 = 1;
let viewerStageWidth = 0;
let viewerStageHeight = 0;

const viewerImageLoading = signal(false);
let viewerImageRequestId = 0;
let viewerImagePollTimer: ReturnType<typeof setTimeout> | undefined;

const viewerExportBusy = signal(false);
let viewerExportRequestId = 0;
let viewerExportPollTimer: ReturnType<typeof setTimeout> | undefined;

function clearViewerFocusTimer() {
  viewerFocusTimer = clearViewerPollTimer(viewerFocusTimer);
}

function focusViewerRoot(attempts = 4) {
  clearViewerFocusTimer();
  if (viewerWindowClosed || searchInputFocused()) return;
  viewerRootRef?.focus();
  if (attempts <= 1) return;
  let remaining = attempts - 1;
  const tick = () => {
    viewerFocusTimer = undefined;
    if (viewerWindowClosed || searchInputFocused() || viewMode() !== "viewer") return;
    viewerRootRef?.focus();
    remaining -= 1;
    if (remaining > 0) {
      viewerFocusTimer = setTimeout(tick, 40);
    }
  };
  viewerFocusTimer = setTimeout(tick, 40);
}

function cancelViewerImageLoadWork() {
  viewerImageRequestId += 1;
  viewerImagePollTimer = clearViewerPollTimer(viewerImagePollTimer);
  viewerImageLoading.set(false);
  PixWitCore.cancelViewerImageLoad();
}

const commandPaletteOpen = signal<boolean>(false);

function cancelViewerExportWork() {
  viewerExportRequestId += 1;
  viewerExportPollTimer = clearViewerPollTimer(viewerExportPollTimer);
  viewerExportBusy.set(false);
  clearWindowTaskbarProgress("gallery-viewer");
}

function resetViewerToolsState() {
  clearViewerOcrState();
  clearViewerInsightState();
  cancelViewerEditWork();
  cancelViewerCopyWork();
  cancelPrintWork();
  cancelViewerExportWork();
  if (gifEditorOpen()) closeGifEditor();
}

export function setPinImageHandler(handler: (path: string) => void) {
  pinImageHandler = handler;
}

export const GALLERY_GRID_PADDING = 16;
export const GALLERY_GRID_GAP = 14;

export function createGalleryGridContentStyle() {
  return { padding: GALLERY_GRID_PADDING, gap: GALLERY_GRID_GAP };
}

export function createGalleryGridRowStyle() {
  return { flexDirection: "row" as const, gap: GALLERY_GRID_GAP };
}

export function isThumbRequestablePath(path: string): boolean {
  return classifyMediaPath(path) !== null;
}

export interface ViewerPanPoint {
  x: number;
  y: number;
}

/**
 * Viewer drag must track pointer movement in surface coordinates. NSH's
 * locationX/Y is relative to the hit target, and the dragged image itself is
 * transformed, so using locationX/Y feeds the image offset back into the next
 * pointer delta and causes violent oscillation.
 */
export function viewerPanSurfacePoint(e: { pageX: number; pageY: number; locationX?: number; locationY?: number }): ViewerPanPoint {
  return { x: e.pageX, y: e.pageY };
}

export function computeViewerPanOffset(
  startOffset: ViewerPanPoint,
  startPoint: ViewerPanPoint,
  currentPoint: ViewerPanPoint,
): ViewerPanPoint {
  return {
    x: startOffset.x + (currentPoint.x - startPoint.x),
    y: startOffset.y + (currentPoint.y - startPoint.y),
  };
}

export function computeGridColumns(viewportWidth: number): number {
  if (viewportWidth <= 0) return 4;
  return Math.max(
    2,
    Math.min(6, Math.floor((viewportWidth - GALLERY_GRID_PADDING * 2 + GALLERY_GRID_GAP) / 240)),
  );
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function groupItemsIntoRows(items: ReadonlyArray<GalleryItem>, cols = 4): GalleryRow[] {
  const rows: GalleryRow[] = [];
  for (let i = 0; i < items.length; i += cols) {
    const cells: Array<{ item: GalleryItem; index: number }> = [];
    for (let j = 0; j < cols && i + j < items.length; j += 1) {
      cells.push({ item: items[i + j], index: i + j });
    }
    rows.push({
      key: cells.map((c) => c.item.path).join("|"),
      cells,
    });
  }
  return rows;
}

function emptyThumbBatch(): ThumbBatchResult {
  return { ready: {}, failed: [], queued: 0, pending: 0 };
}

function applyThumbBatch(batch: ThumbBatchResult) {
  const ready = batch.ready ?? {};
  const readyKeys = Object.keys(ready);
  if (readyKeys.length > 0) {
    thumbUrlMap.update((prev) => boundedRecord({ ...prev, ...ready }, 256));
    thumbFailureMap.update((prev) => {
      const next = { ...prev };
      for (const key of readyKeys) delete next[key];
      return next;
    });
  }
  const failed = Array.isArray(batch.failed) ? batch.failed.filter((path) => path && !(path in ready)) : [];
  if (failed.length > 0) {
    thumbFailureMap.update((prev) => {
      const next = { ...prev };
      for (const path of failed) next[path] = true;
      return boundedRecord(next, 256);
    });
  }
}

function scheduleThumbPolling() {
  if (thumbPollTimer !== undefined) {
    return;
  }
  const tick = () => {
    thumbPollTimer = undefined;
    const polled = parseJson<ThumbBatchResult>(PixWitCore.pollReadyThumbnails(), emptyThumbBatch());
    applyThumbBatch(polled);
    if ((polled.pending ?? 0) > 0) {
      thumbPollTimer = setTimeout(tick, 32);
    }
  };
  thumbPollTimer = setTimeout(tick, 32);
}

function requestThumbnailsAsync(paths: string[]) {
  const map = thumbUrlMap();
  const failedMap = thumbFailureMap();
  const missing = Array.from(
    new Set(paths.filter((p) => p && isThumbRequestablePath(p) && !map[p] && !failedMap[p])),
  );
  if (missing.length === 0) return;

  const res = parseJson<ThumbBatchResult>(
    PixWitCore.requestThumbnails(JSON.stringify(missing), 260),
    emptyThumbBatch(),
  );
  applyThumbBatch(res);
  if ((res.pending ?? 0) > 0) {
    scheduleThumbPolling();
  }
}

function loadViewerImageAsync(
  targetPath: string,
  fallbackMeta: { width: number; height: number; fileSize: number },
  onLoaded?: (res: ViewerLoadResult) => void,
) {
  cancelViewerImageLoadWork();
  const reqToken = viewerImageRequestId;
  const initial = parseJson<AsyncViewerLoadResult>(PixWitCore.requestViewerImageAsync(targetPath), {
    ready: false,
    inFlight: false,
    requestId: 0,
    result: null,
  });
  if (initial.ready && initial.result) {
    viewerImageLoading.set(false);
    viewerImage.set(initial.result);
    galleryStatus.set(initial.result.cached ? "内存 LRU 秒开" : `直读耗时 ${initial.result.elapsedMs.toFixed(1)} ms`);
    onLoaded?.(initial.result);
    return;
  }
  if (!(initial.requestId > 0)) {
    const failed: ViewerLoadResult = {
      ok: false,
      path: targetPath,
      dataUrl: "",
      width: fallbackMeta.width,
      height: fallbackMeta.height,
      fileSize: fallbackMeta.fileSize,
      cached: false,
      elapsedMs: 0,
      error: "加载失败",
    };
    viewerImageLoading.set(false);
    viewerImage.set(failed);
    galleryStatus.set("加载图片失败");
    return;
  }
  const nativeRequestId = initial.requestId;
  viewerImageLoading.set(true);
  const thumbFallback = thumbUrlMap()[targetPath] ?? "";
  if (thumbFallback) {
    viewerImage.set({
      ok: true,
      path: targetPath,
      dataUrl: thumbFallback,
      width: fallbackMeta.width,
      height: fallbackMeta.height,
      fileSize: fallbackMeta.fileSize,
      cached: false,
      elapsedMs: 0,
      error: null,
    });
  } else {
    viewerImage.set(null);
  }
  galleryStatus.set(tr("正在后台读取原图...", "Loading full image in background..."));
  const poll = () => {
    viewerImagePollTimer = undefined;
    if (viewerWindowClosed || viewerImageRequestId !== reqToken) return;
    const polled = parseJson<AsyncViewerLoadResult>(PixWitCore.pollViewerImage(), {
      ready: false,
      inFlight: true,
      requestId: 0,
      result: null,
    });
    if (viewerWindowClosed || viewerImageRequestId !== reqToken) return;
    if (polled.ready && !polled.inFlight && polled.requestId === nativeRequestId && polled.result) {
      viewerImageLoading.set(false);
      viewerImage.set(polled.result);
      galleryStatus.set(
        polled.result.ok
          ? polled.result.cached
            ? "内存 LRU 秒开"
            : `后台直读 ${polled.result.elapsedMs.toFixed(1)} ms`
          : polled.result.error ?? "加载失败",
      );
      onLoaded?.(polled.result);
      return;
    }
    if (!polled.inFlight && polled.requestId >= nativeRequestId && !polled.result) {
      viewerImageLoading.set(false);
      return;
    }
    viewerImagePollTimer = setTimeout(poll, 16);
  };
  viewerImagePollTimer = setTimeout(poll, 16);
}

/**
 * Merges folder images from SQLite with filesystem video entries. Images keep
 * their SQLite order/OCR query semantics; videos are filtered by filename and
 * sorted with images by modification time. Both media kinds lazily request
 * cached thumbnails, with video covers generated on demand by the native worker.
 */
export function mergeFolderMediaItems(
  imageItems: ReadonlyArray<GalleryItem>,
  videoEntries: ReadonlyArray<VideoListEntry>,
  query = "",
): GalleryItem[] {
  const q = query.trim().toLowerCase();
  const seen = new Set<string>();
  const merged: GalleryItem[] = [];

  for (const item of imageItems) {
    const key = normalizePathKey(item.path);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      ...item,
      mediaKind: item.mediaKind ?? classifyMediaPath(item.path) ?? "image",
    });
  }

  for (const entry of videoEntries) {
    const rawPath = (entry.path ?? "").trim();
    if (!rawPath || classifyMediaPath(rawPath) !== "video") continue;
    const key = normalizePathKey(rawPath);
    if (seen.has(key)) continue;
    const sep = Math.max(rawPath.lastIndexOf("\\"), rawPath.lastIndexOf("/"));
    const filename = (entry.name ?? "").trim() || rawPath.slice(sep + 1);
    if (q && !filename.toLowerCase().includes(q)) continue;
    seen.add(key);
    merged.push({
      path: rawPath,
      folder: sep >= 0 ? rawPath.slice(0, sep) : "",
      filename,
      width: 0,
      height: 0,
      fileSize: entry.fileSize ?? 0,
      modifiedTs: entry.modifiedTs ?? 0,
      ocrText: "",
      mediaKind: "video",
    });
  }

  merged.sort((a, b) => (b.modifiedTs ?? 0) - (a.modifiedTs ?? 0));
  return merged;
}

function prefetchImageNeighbors(items: ReadonlyArray<GalleryItem>, idx: number, offsets: ReadonlyArray<number>) {
  const neighbors: string[] = [];
  for (const offset of offsets) {
    const ni = idx + offset;
    if (ni >= 0 && ni < items.length && itemMediaKind(items[ni]) === "image") {
      neighbors.push(items[ni].path);
    }
  }
  if (neighbors.length > 0) {
    PixWitCore.prefetchViewerImages(JSON.stringify(neighbors));
  }
}

function resetThumbnailSession() {
  thumbUrlMap.set({});
  thumbFailureMap.set({});
  thumbPollTimer = clearViewerPollTimer(thumbPollTimer);
  PixWitCore.resetThumbnailSession();
}

function clearGalleryPollTimer() {
  if (galleryPollTimer !== undefined) {
    clearTimeout(galleryPollTimer);
    galleryPollTimer = undefined;
  }
}

function invalidateGalleryRequests() {
  clearGalleryPollTimer();
  activeGalleryRequestId = 0;
  galleryLoading.set(false);
}

interface GalleryAsyncRequestSpec {
  folder: string;
  query: string;
  favOnly: boolean;
  limit: number;
  offset: number;
  updateStatus: boolean;
  onReady: (res: GalleryListResult) => void;
}

function requestGalleryAsync(spec: GalleryAsyncRequestSpec) {
  if (viewerWindowClosed) return;
  clearGalleryPollTimer();
  const token = parseJson<GalleryRequestToken>(
    PixWitCore.requestGalleryList(spec.folder, spec.query, spec.favOnly, spec.limit, spec.offset),
    { requestId: 0 },
  );
  if (!(token.requestId > 0)) {
    activeGalleryRequestId = 0;
    galleryLoading.set(false);
    if (spec.updateStatus) galleryStatus.set(tr("后台画廊索引不可用", "Background gallery index unavailable"));
    return;
  }
  const requestId = token.requestId;
  activeGalleryRequestId = requestId;
  galleryLoading.set(true);
  if (spec.updateStatus) galleryStatus.set(tr("正在后台索引当前文件夹...", "Indexing current folder in background..."));

  const fallbackResult: GalleryListResult = {
    ok: false,
    total: 0,
    folder: spec.folder,
    items: [],
    elapsedMs: 0,
    error: "读取画廊索引失败",
  };
  const poll = () => {
    galleryPollTimer = undefined;
    if (activeGalleryRequestId !== requestId) return;
    const polled = parseJson<AsyncGalleryListResult>(PixWitCore.pollGalleryList(), {
      ready: false,
      inFlight: true,
      requestId: 0,
      syncMs: 0,
      result: null,
    });
    if (activeGalleryRequestId !== requestId) return;
    if (isLatestGalleryResponse(activeGalleryRequestId, polled.requestId, polled.ready, polled.inFlight)) {
      galleryLoading.set(false);
      spec.onReady(polled.result ?? fallbackResult);
      return;
    }
    galleryPollTimer = setTimeout(poll, 24);
  };
  galleryPollTimer = setTimeout(poll, 24);
}

function currentDisplayedGalleryPath(): string {
  if (viewMode() === "viewer") {
    if (viewerShowsVideo()) {
      const videoPath = viewerVideoSrc().trim();
      if (videoPath) return videoPath;
    }
    const imagePath = (viewerImage()?.path ?? "").trim();
    if (imagePath) return imagePath;
  }
  return (galleryItems()[selectedIndex()]?.path ?? "").trim();
}

/**
 * Replaces the gallery snapshot while keeping selection/display anchored to
 * the same media path when items are inserted or reordered by an async refresh.
 */
function applyGalleryItemsPreservingViewer(
  items: GalleryItem[],
  total: number,
  fallbackIndex = selectedIndex(),
): number {
  const mode = viewMode();
  const preferredPath = currentDisplayedGalleryPath();
  const resolution = resolveGallerySelectionAfterUpdate(items, preferredPath, fallbackIndex);
  if (mode === "viewer" && (!resolution.matched || items.length === 0)) cancelViewerCopyWork();
  galleryItems.set(items);
  galleryTotal.set(total);
  selectedIndex.set(resolution.index);
  if (mode === "viewer") {
    if (items.length === 0) {
      viewerImage.set(null);
      viewerVideoSrc.set("");
      viewerShowsVideo.set(false);
      handleLeaveViewerToList();
    } else if (!resolution.matched) {
      // The displayed file disappeared (filter/delete/favorites): reload the
      // nearest selected item so footer metadata and rendered media stay in sync.
      openImageInViewer(resolution.index);
    }
  }
  return resolution.index;
}

export function refreshGallery(
  folder = currentFolder(),
  query = searchQuery(),
  favOnly = favoritesOnly(),
) {
  requestGalleryAsync({
    folder,
    query,
    favOnly,
    limit: 400,
    offset: 0,
    updateStatus: true,
    onReady: (res) => {
      if (!res.ok) {
        galleryStatus.set(res.error ?? "读取画廊失败");
        return;
      }
      const imageItems = res.items.map((it) => ({ ...it, mediaKind: "image" as const }));
      let items: GalleryItem[] = imageItems;
      let videoCount = 0;
      let total = res.total;

      if (folder && !favOnly) {
        const videos = Array.isArray(res.videos) ? res.videos : [];
        items = mergeFolderMediaItems(imageItems, videos, query);
        videoCount = items.filter((it) => itemMediaKind(it) === "video").length;
        total = Math.max(res.total + videoCount, items.length);
      } else {
        // History mode stays on the indexed SQLite order; annotate kinds only.
        items = imageItems;
      }

      applyGalleryItemsPreservingViewer(items, total, selectedIndex());
      galleryStatus.set(
        videoCount > 0
          ? `SQLite 索引耗时 ${res.elapsedMs.toFixed(1)} ms · 视频 ${videoCount} 项`
          : `SQLite 索引耗时 ${res.elapsedMs.toFixed(1)} ms`,
      );

      thumbFailureMap.set({});
      const initialPaths = items.slice(0, gridCols() * 5).map((it) => it.path);
      if (initialPaths.length > 0) {
        requestThumbnailsAsync(initialPaths);
      }
    },
  });
}

function clearViewerVideoLoadingPillTimer() {
  viewerVideoLoadingPillTimer = clearViewerPollTimer(viewerVideoLoadingPillTimer);
  viewerVideoLoadingPill.set(false);
}

function clearDeferredSiblingGallery() {
  deferredSiblingGalleryTimer = clearViewerPollTimer(deferredSiblingGalleryTimer);
  pendingSiblingGalleryLoader = null;
}

function flushDeferredSiblingGallery() {
  const loader = pendingSiblingGalleryLoader;
  clearDeferredSiblingGallery();
  if (!loader) return;
  deferredSiblingGalleryTimer = setTimeout(() => {
    deferredSiblingGalleryTimer = undefined;
    if (!viewerWindowClosed) loader();
  }, 0);
}

function beginViewerVideoOpen(path: string, source: VideoOpenSource) {
  viewerVideoTraceId += 1;
  const traceId = viewerVideoTraceId;
  const poster = thumbUrlMap()[path] ?? "";
  viewerVideoPosterUrl.set(poster);
  viewerVideoOpenTrace = createVideoOpenTrace(traceId, path, source, Boolean(poster), Date.now());
  clearViewerVideoLoadingPillTimer();
  viewerVideoLoadingPillTimer = setTimeout(() => {
    viewerVideoLoadingPillTimer = undefined;
    if (viewerVideoTraceId === traceId && !viewerVideoLoaded() && !viewerVideoError()) {
      viewerVideoLoadingPill.set(true);
    }
  }, VIDEO_LOADING_PILL_DELAY_MS);
}

function resetViewerVideoOpenState() {
  viewerVideoTraceId += 1;
  viewerVideoOpenTrace = null;
  viewerVideoPosterUrl.set("");
  clearViewerVideoLoadingPillTimer();
  clearDeferredSiblingGallery();
}

function openImageInViewer(idx: number, source: VideoOpenSource = "grid") {
  const items = galleryItems();
  if (idx < 0 || idx >= items.length) return;
  const target = items[idx];
  const kind = itemMediaKind(target);
  cancelViewerCopyWork();
  clearDeferredSiblingGallery();
  selectedIndex.set(idx);
  viewMode.set("viewer");
  viewerShowsVideo.set(kind === "video");
  viewerZoom.set(1.0);
  viewerOffset.set({ x: 0, y: 0 });
  viewerRotation.set(0);
  resetViewerToolsState();
  showEditMenu.set(false);
  pendingDeletePath.set(null);
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  viewerVideoSeekGate = null;

  if (kind === "video") {
    cancelViewerImageLoadWork();
    viewerVideoSrc.set(target.path);
    viewerImage.set(null);
    viewerVideoLoaded.set(false);
    viewerVideoError.set(null);
    viewerVideoBuffering.set(false);
    viewerVideoDuration.set(target.durationSec ?? 0);
    viewerVideoTime.set(0);
    viewerVideoResumeSec.set(0);
    viewerVideoRate.set(1);
    beginViewerVideoOpen(target.path, source);
    galleryStatus.set(`原生视频播放 · ${fileExtension(target.path).toUpperCase()}`);
    focusViewerRoot();
    return;
  }

  resetViewerVideoOpenState();
  viewerVideoSrc.set("");
  viewerVideoLoaded.set(false);
  viewerVideoError.set(null);
  viewerVideoBuffering.set(false);
  viewerVideoDuration.set(0);
  viewerVideoTime.set(0);
  viewerVideoResumeSec.set(0);

  loadViewerImageAsync(target.path, {
    width: target.width,
    height: target.height,
    fileSize: target.fileSize,
  });
  prefetchImageNeighbors(items, idx, computePrefetchOffsets(lastStepDirection));
  focusViewerRoot();
}

export function openDirectMediaFile(rawPath: string, startSec = 0) {
  const filePath = rawPath.trim();
  if (!filePath) return;
  const kind = classifyMediaPath(filePath);
  if (!kind) return;

  if (viewMode() === "editor") {
    cleanupEditorSession(true);
  }
  initialized = true;
  viewerWindowClosed = false;
  cancelViewerCopyWork();
  clearDeferredSiblingGallery();
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  viewerVideoPendingSeek = null;
  viewerVideoSeekGate = null;

  viewMode.set("viewer");
  viewerShowsVideo.set(kind === "video");
  viewerZoom.set(1.0);
  viewerOffset.set({ x: 0, y: 0 });
  viewerRotation.set(0);
  resetViewerToolsState();
  showEditMenu.set(false);
  showInfoHud.set(false);
  pendingDeletePath.set(null);

  const sepIdx = Math.max(filePath.lastIndexOf("\\"), filePath.lastIndexOf("/"));
  const fileName = sepIdx >= 0 ? filePath.slice(sepIdx + 1) : filePath;
  let parentDir = sepIdx >= 0 ? filePath.slice(0, sepIdx) : "";
  if (/^[A-Za-z]:$/.test(parentDir)) {
    parentDir = `${parentDir}\\`;
  }

  const folderParts = parentDir.split(/[/\\]/).filter(Boolean);
  if (normalizePathKey(parentDir) !== normalizePathKey(currentFolder())) resetThumbnailSession();
  currentFolder.set(parentDir);
  activeFolderLabel.set(folderParts[folderParts.length - 1] ?? (parentDir || (kind === "video" ? "视频" : "图片")));

  const fallbackItem: GalleryItem = {
    path: filePath,
    folder: parentDir,
    filename: fileName,
    width: 0,
    height: 0,
    fileSize: 0,
    modifiedTs: Math.floor(Date.now() / 1000),
    ocrText: "",
    mediaKind: kind,
  };
  galleryItems.set([fallbackItem]);
  galleryTotal.set(1);
  selectedIndex.set(0);

  if (kind === "video") {
    cancelViewerImageLoadWork();
    viewerVideoSrc.set(filePath);
    viewerImage.set(null);
    viewerVideoLoaded.set(false);
    viewerVideoError.set(null);
    viewerVideoBuffering.set(false);
    viewerVideoDuration.set(0);
    const initial = Number.isFinite(startSec) && startSec > 0 ? startSec : 0;
    viewerVideoTime.set(initial);
    viewerVideoResumeSec.set(initial);
    viewerVideoRate.set(1);
    beginViewerVideoOpen(filePath, "direct");
    galleryStatus.set(`正在加载视频 · ${fileExtension(filePath).toUpperCase()}`);
  } else {
    resetViewerVideoOpenState();
    viewerVideoSrc.set("");
    viewerVideoLoaded.set(false);
    viewerVideoError.set(null);
    viewerVideoBuffering.set(false);
    viewerVideoDuration.set(0);
    viewerVideoTime.set(0);
    viewerVideoResumeSec.set(0);
    loadViewerImageAsync(filePath, { width: 0, height: 0, fileSize: 0 }, (loaded) => {
      if (!loaded.ok) return;
      const key = normalizePathKey(filePath);
      galleryItems.update((list) =>
        list.map((it) =>
          normalizePathKey(it.path) === key && (it.width === 0 || it.height === 0 || it.fileSize === 0)
            ? { ...it, width: loaded.width, height: loaded.height, fileSize: loaded.fileSize }
            : it,
        ),
      );
    });
  }
  focusViewerRoot();

  if (!parentDir) return;
  const loadSiblingGallery = () => {
    requestGalleryAsync({
      folder: parentDir,
      query: "",
      favOnly: false,
      limit: 1000,
      offset: 0,
      updateStatus: false,
      onReady: (imgRes) => {
        if (!imgRes.ok) return;
        const imageItems = imgRes.items;
        const videoEntries = Array.isArray(imgRes.videos) ? imgRes.videos : [];
        if (imageItems.length === 0 && videoEntries.length === 0) return;

        const targetKey = normalizePathKey(filePath);
        const merged = mergeFolderMediaItems(imageItems, videoEntries, "");
        let idx = merged.findIndex((it) => normalizePathKey(it.path) === targetKey);
        let items = merged;
        if (idx < 0) {
          items = [fallbackItem, ...merged];
          idx = 0;
        }
        const resolvedIdx = applyGalleryItemsPreservingViewer(
          items,
          Math.max(imgRes.total, items.length),
          idx,
        );
        prefetchImageNeighbors(items, resolvedIdx, computePrefetchOffsets(lastStepDirection));
      },
    });
  };

  if (kind === "video") {
    // Defer sibling folder scanning until the video finishes its initial load
    // (or a short fallback deadline) so startup decoding does not contend with
    // directory listing and gallery state publication.
    pendingSiblingGalleryLoader = loadSiblingGallery;
    deferredSiblingGalleryTimer = setTimeout(() => {
      flushDeferredSiblingGallery();
    }, VIDEO_DEFERRED_GALLERY_FALLBACK_MS);
    return;
  }
  loadSiblingGallery();
}

export function openDirectImageFile(rawPath: string) {
  openDirectMediaFile(rawPath, 0);
}

function clearViewerVideoSeekTimer() {
  if (viewerVideoSeekTimer !== undefined) {
    clearTimeout(viewerVideoSeekTimer);
    viewerVideoSeekTimer = undefined;
  }
}

function stopViewerVideoPlayback() {
  viewerPlaying.set(false);
  clearViewerVideoSeekTimer();
  viewerVideoDragging = false;
  viewerVideoTrackOriginPageX = null;
  viewerVideoDragTargetSec = null;
  viewerVideoPendingSeek = null;
  viewerVideoSeekGate = null;
}

function viewerSeekTo(nextSec: number, immediate = false) {
  const dur = viewerVideoDuration();
  if (dur <= 0) return;
  const clamped = clampPlaybackTime(nextSec, dur);
  viewerVideoTime.set(clamped);
  clearViewerVideoSeekTimer();
  if (!viewerVideoRef) {
    viewerVideoPendingSeek = null;
    viewerVideoResumeSec.set(clamped);
    return;
  }
  if (immediate) {
    viewerVideoPendingSeek = null;
    viewerVideoSeekGate = createVideoSeekGate(clamped, Date.now());
    viewerVideoRef.seek(clamped);
  } else {
    viewerVideoPendingSeek = clamped;
    viewerVideoSeekTimer = setTimeout(() => {
      viewerVideoSeekTimer = undefined;
      const pending = viewerVideoPendingSeek;
      viewerVideoPendingSeek = null;
      if (pending !== null && viewerVideoRef) {
        viewerVideoSeekGate = createVideoSeekGate(pending, Date.now());
        viewerVideoRef.seek(pending);
      }
    }, 55);
  }
}

function updateViewerVideoDragFromPageX(pageX: number) {
  if (!viewerVideoDragging || viewerVideoTrackOriginPageX === null) return;
  const target = seekTimeFromRatio(
    pageX - viewerVideoTrackOriginPageX,
    Math.max(1, viewerVideoProgressWidth()),
    viewerVideoDuration(),
  );
  viewerVideoDragTargetSec = target;
  viewerSeekTo(target, false);
}

function finishViewerVideoDrag(commit = true, pageX?: number) {
  if (!viewerVideoDragging) return;
  if (typeof pageX === "number" && Number.isFinite(pageX)) updateViewerVideoDragFromPageX(pageX);
  const target = viewerVideoDragTargetSec;
  if (commit && target !== null) viewerSeekTo(target, true);
  viewerVideoDragging = false;
  viewerVideoTrackOriginPageX = null;
  viewerVideoDragTargetSec = null;
}

function toggleViewerPlayback() {
  if (viewerVideoError() || !viewerVideoLoaded()) return;
  if (viewerPlaying()) {
    viewerPlaying.set(false);
    return;
  }
  const dur = viewerVideoDuration();
  if (isPlaybackAtEnd(viewerVideoTime(), dur)) {
    viewerSeekTo(0, true);
  }
  viewerVideoOpenTrace = markVideoOpenPlayRequested(viewerVideoOpenTrace, viewerVideoTraceId, Date.now());
  viewerVideoSeekGate = createVideoSeekGate(viewerVideoTime(), Date.now());
  viewerPlaying.set(true);
}

function handleViewerVideoLoad(e: { duration: number; size: { width: number; height: number } }) {
  const dur = Number.isFinite(e.duration) && e.duration > 0 ? e.duration : viewerVideoDuration();
  if (dur > 0) viewerVideoDuration.set(dur);
  clearViewerVideoLoadingPillTimer();
  viewerVideoLoaded.set(true);
  viewerVideoError.set(null);
  viewerVideoBuffering.set(false);

  const loadedPath = viewerVideoSrc();
  const traceId = viewerVideoTraceId;
  const w = e.size?.width || 0;
  const h = e.size?.height || 0;
  viewerVideoOpenTrace = markVideoOpenLoaded(viewerVideoOpenTrace, traceId, Date.now(), {
    durationSec: dur,
    width: w,
    height: h,
  });
  if (viewerVideoOpenTrace && viewerVideoOpenTrace.traceId === traceId) {
    PixWitCore.logViewerEvent(formatVideoOpenTimingLog(viewerVideoOpenTrace, "loaded"));
  }

  const resume = viewerVideoResumeSec() > 0.01 ? viewerVideoResumeSec() : viewerVideoTime();
  viewerVideoResumeSec.set(0);
  const desired = clampPlaybackTime(resume, dur);
  viewerVideoTime.set(desired);
  if (desired > 0.05) {
    viewerVideoSeekGate = createVideoSeekGate(desired, Date.now());
    viewerVideoRef?.seek(desired);
  }
  galleryStatus.set(tr("原生视频播放 · Space 播放/暂停 · ←/→ 跳转 1s · E 编辑", "Native video playback · Space play/pause · ←/→ seek 1s · E edit"));

  // Defer non-critical gallery metadata writeback and sibling folder indexing
  // off the first-frame render tick.
  if (loadedPath) {
    setTimeout(() => {
      if (viewerVideoSrc() !== loadedPath) return;
      const cur = galleryItems()[selectedIndex()];
      const nextW = w || cur?.width || 0;
      const nextH = h || cur?.height || 0;
      if (
        cur &&
        cur.path === loadedPath &&
        itemMediaKind(cur) === "video" &&
        (cur.width !== nextW || cur.height !== nextH || (dur > 0 && cur.durationSec !== dur))
      ) {
        galleryItems.update((list) =>
          list.map((it) =>
            it.path === cur.path
              ? { ...it, width: nextW, height: nextH, durationSec: dur > 0 ? dur : it.durationSec }
              : it,
          ),
        );
      }
    }, 0);
  }
  flushDeferredSiblingGallery();
}

function handleViewerVideoProgress(e: { currentTime: number; duration: number }) {
  if (viewerPlaying() && viewerVideoOpenTrace && viewerVideoOpenTrace.traceId === viewerVideoTraceId) {
    const next = markVideoOpenFirstProgress(viewerVideoOpenTrace, viewerVideoTraceId, Date.now());
    viewerVideoOpenTrace = next.trace;
    if (next.recorded && next.trace) {
      PixWitCore.logViewerEvent(formatVideoOpenTimingLog(next.trace, "first_progress"));
    }
  }
  if (viewerVideoDragging) return;
  const dur = Number.isFinite(e.duration) && e.duration > 0 ? e.duration : viewerVideoDuration();
  if (dur > 0 && Math.abs(dur - viewerVideoDuration()) > 0.05) {
    viewerVideoDuration.set(dur);
  }
  if (
    !shouldApplyVideoProgress({
      dragging: viewerVideoDragging,
      pendingSeek: viewerVideoPendingSeek,
      gate: viewerVideoSeekGate,
      currentSec: e.currentTime,
      nowMs: Date.now(),
    })
  ) {
    return;
  }
  viewerVideoSeekGate = null;
  viewerVideoTime.set(clampPlaybackTime(e.currentTime, dur));
}

function handleViewerVideoEnd() {
  viewerPlaying.set(false);
  const dur = viewerVideoDuration();
  if (dur > 0) viewerVideoTime.set(dur);
  galleryStatus.set(tr("播放结束 · Space 从头播放", "Playback ended · Space replays from start"));
}

function handleViewerVideoError(e: { message: string; code?: string }) {
  stopViewerVideoPlayback();
  clearViewerVideoLoadingPillTimer();
  viewerVideoRef = null;
  viewerVideoLoaded.set(false);
  viewerVideoBuffering.set(false);
  const reason = e.message || e.code || "无法播放该视频";
  viewerVideoError.set(e.code ? `${e.message || reason}（${e.code}）` : reason);
  viewerVideoOpenTrace = markVideoOpenError(viewerVideoOpenTrace, viewerVideoTraceId, Date.now(), reason);
  if (viewerVideoOpenTrace && viewerVideoOpenTrace.traceId === viewerVideoTraceId) {
    PixWitCore.logViewerEvent(formatVideoOpenTimingLog(viewerVideoOpenTrace, "error"));
  }
  flushDeferredSiblingGallery();
  galleryStatus.set(`视频播放失败：${reason}`);
}

function handleViewerVideoBuffer(e: { isBuffering: boolean }) {
  viewerVideoBuffering.set(Boolean(e?.isBuffering));
}

function exitEditorToViewer(path: string, timeSec: number) {
  const cur = galleryItems()[selectedIndex()] ?? null;
  if (cur && normalizePathKey(cur.path) === normalizePathKey(path)) {
    stopViewerVideoPlayback();
    viewerVideoSrc.set(cur.path);
    viewerVideoRef = null;
    viewerVideoError.set(null);
    viewerVideoBuffering.set(false);
    viewerVideoLoaded.set(false);
    const resume = clampPlaybackTime(timeSec, viewerVideoDuration());
    viewerVideoTime.set(resume);
    viewerVideoResumeSec.set(resume);
    viewerVideoSeekGate = null;
    beginViewerVideoOpen(cur.path, "editor-return");
    viewMode.set("viewer");
    viewerShowsVideo.set(true);
    galleryStatus.set(tr("已返回查看 · Space 播放/暂停 · E 编辑", "Back to viewer · Space play/pause · E edit"));
    focusViewerRoot();
    return;
  }
  if (path) {
    openDirectMediaFile(path, timeSec);
  } else {
    viewMode.set("viewer");
    viewerShowsVideo.set(cur ? itemMediaKind(cur) === "video" : false);
    focusViewerRoot();
  }
}

function handleEnterViewerEditor() {
  const cur = galleryItems()[selectedIndex()] ?? null;
  if (!cur || itemMediaKind(cur) !== "video") return;
  const startTimeSec = viewerVideoTime();
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  prepareEditorSession(cur.path, startTimeSec, exitEditorToViewer);
  viewMode.set("editor");
}

function exitImageEditorToViewer(savedPath?: string, mode?: "overwrite" | "new") {
  viewMode.set("viewer");
  if (savedPath) {
    galleryStatus.set(
      mode === "overwrite"
        ? tr("已覆盖保存图片", "Image overwritten")
        : tr("已另存为新图片", "Saved as new image"),
    );
    if (mode === "overwrite") {
      // 覆盖保存后原文件 mtime/体积变化：丢弃旧缩略图与 OCR 结果，
      // 再按同一路径重新读取新像素（原生缓存键含 mtime+size，不会命中旧图）。
      const targetKey = normalizePathKey(savedPath);
      thumbUrlMap.update((map) => {
        const next = { ...map };
        for (const key of Object.keys(next)) {
          if (normalizePathKey(key) === targetKey) delete next[key];
        }
        return next;
      });
      cancelViewerCopyWork();
      clearViewerOcrState();
      clearViewerInsightState();
      const cur = galleryItems()[selectedIndex()] ?? null;
      loadViewerImageAsync(savedPath, {
        width: cur?.width ?? 0,
        height: cur?.height ?? 0,
        fileSize: cur?.fileSize ?? 0,
      });
      refreshGallery(currentFolder(), searchQuery(), favoritesOnly());
    } else {
      openDirectMediaFile(savedPath, 0);
    }
  }
  focusViewerRoot();
}

function handleEnterImageEditor() {
  const cur = galleryItems()[selectedIndex()] ?? null;
  const img = viewerImage();
  if (!cur || itemMediaKind(cur) !== "image" || !img?.ok) return;
  showEditMenu.set(false);
  showExportMenu.set(false);
  showMoreMenu.set(false);
  showInfoHud.set(false);
  prepareImageEditorSession(
    cur.path,
    img.dataUrl,
    img.width || cur.width || 800,
    img.height || cur.height || 600,
    exitImageEditorToViewer,
  );
  viewMode.set("image_editor");
}

function handleLeaveViewerToList() {
  clearViewerFocusTimer();
  cancelViewerImageLoadWork();
  cancelViewerCopyWork();
  resetViewerVideoOpenState();
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  viewerVideoResumeSec.set(0);
  viewerVideoSeekGate = null;
  resetViewerToolsState();
  showEditMenu.set(false);
  showExportMenu.set(false);
  showMoreMenu.set(false);
  showInfoHud.set(false);
  pendingDeletePath.set(null);
  if (viewMode() === "editor") {
    cleanupEditorSession(true);
  } else if (viewMode() === "image_editor") {
    cleanupImageEditorSession();
  }
  viewMode.set("grid");
}

function handleOpenVideoPickerFromViewer() {
  openVideoPicker({
    initialPath: currentFolder(),
    onSelect: (chosen) => openDirectMediaFile(chosen, 0),
  });
}

function stepViewerImage(delta: number) {
  const items = galleryItems();
  if (items.length === 0) return;
  lastStepDirection = delta < 0 ? -1 : 1;
  const next = (selectedIndex() + delta + items.length) % items.length;
  openImageInViewer(next, "step");
}

function handlePickFolder() {
  openFolderPicker({
    title: "选择要浏览的媒体文件夹",
    initialPath: currentFolder(),
    onSelect: (chosen) => {
      const parts = chosen.split(/[/\\]/).filter(Boolean);
      currentFolder.set(chosen);
      resetThumbnailSession();
      activeFolderLabel.set(parts[parts.length - 1] ?? chosen);
      handleLeaveViewerToList();
      refreshGallery(chosen, searchQuery());
    },
  });
}

function handleSwitchToHistory() {
  resetThumbnailSession();
  currentFolder.set("");
  activeFolderLabel.set("截图历史");
  handleLeaveViewerToList();
  refreshGallery("", searchQuery());
}

function currentDisplayedViewerImage(): ViewerLoadResult | null {
  const shown = viewerImage();
  const preview = viewerEditPreview();
  if (!shown?.ok || !preview || normalizePathKey(preview.sourcePath) !== normalizePathKey(shown.path)) return shown;
  return {
    ...shown,
    dataUrl: preview.dataUrl,
    width: preview.width,
    height: preview.height,
    fileSize: preview.fileSize,
    cached: false,
  };
}

function rotateViewerImage() {
  cancelViewerCopyWork();
  viewerRotation.set((viewerRotation() + 90) % 360);
}

function handleViewerCopy() {
  const cur = galleryItems()[selectedIndex()];
  const shown = currentDisplayedViewerImage();
  const preview = viewerEditPreview();
  const hasCurrentPreview = Boolean(preview && shown && normalizePathKey(preview.sourcePath) === normalizePathKey(shown.path));
  if (viewMode() !== "viewer" || viewerShowsVideo() || !cur || itemMediaKind(cur) !== "image" || !shown?.ok) return;
  const request = createViewerImageCopyRequest(
    cur.path,
    shown.path,
    shown.dataUrl,
    viewerRotation(),
    hasCurrentPreview,
  );
  if (!request) {
    galleryStatus.set(tr("当前图片尚未就绪，无法复制", "Current image is not ready to copy"));
    return;
  }
  const displayedPath = shown.path;
  const selectedPath = cur.path;
  cancelViewerCopyWork();
  const requestId = parseRequestToken(PixWitCore.requestImageCopyAsync(
    request.kind === "file" ? request.path : selectedPath,
    request.kind === "dataUrl" ? request.dataUrl : "",
    request.kind === "dataUrl" ? request.rotationDegrees : 0,
  ));
  if (requestId <= 0) {
    galleryStatus.set("无法启动图片复制任务");
    return;
  }
  viewerCopyRequestId = requestId;
  galleryStatus.set(tr("正在复制当前显示图片…", "Copying the displayed image..."));
  viewerCopyPollTimer = undefined;
  const poll = () => {
    if (viewerCopyRequestId !== requestId) return;
    const currentItem = galleryItems()[selectedIndex()];
    if (viewMode() !== "viewer" || normalizePathKey(viewerImage()?.path ?? "") !== normalizePathKey(displayedPath)
      || normalizePathKey(currentItem?.path ?? "") !== normalizePathKey(selectedPath)) {
      PixWitCore.cancelImageCopy(requestId);
      viewerCopyPollTimer = clearViewerPollTimer(viewerCopyPollTimer);
      viewerCopyRequestId = 0;
      return;
    }
    const result = parseJson<ImageCopyAsyncResult>(PixWitCore.pollImageCopy(), {
      ready: false,
      inFlight: true,
      requestId: 0,
      result: null,
    });
    if (!(result.ready && !result.inFlight && result.requestId === requestId && result.result)) {
      viewerCopyPollTimer = setTimeout(poll, 40);
      return;
    }
    viewerCopyPollTimer = clearViewerPollTimer(viewerCopyPollTimer);
    viewerCopyRequestId = 0;
    galleryStatus.set(result.result.message);
  };
  poll();
}

function parseRequestToken(raw: string): number {
  const token = parseJson<{ requestId?: number }>(raw, {});
  return typeof token.requestId === "number" && token.requestId > 0 ? token.requestId : 0;
}

function requireSavedViewerImage(): boolean {
  if (!viewerEditPreview() && !viewerEditBusy() && !viewerEditSaving()) return true;
  const message = viewerEditSaving()
    ? tr("正在保存图片，请稍候", "Saving image. Please wait.")
    : tr("请先选择覆盖原图、新建图片或取消预览，再执行此操作", "Overwrite, create a new image, or cancel the preview before this action.");
  viewerEditError.set(message);
  galleryStatus.set(message);
  return false;
}

function handleViewerOcr(forceRefresh = false) {
  if (!requireSavedViewerImage()) return;
  clearViewerInsightState();
  clearViewerOcrState();

  const shown = viewerImage();
  if (!shown?.ok || !shown.dataUrl || !shown.path.trim()) {
    const msg = tr("当前图片尚未加载完成，无法识别", "Current image is not ready for OCR");
    viewerOcrError.set(msg);
    galleryStatus.set(msg);
    return;
  }

  const items = galleryItems();
  let cur = items[selectedIndex()];
  if (!cur || normalizePathKey(cur.path) !== normalizePathKey(shown.path)) {
    const shownIdx = findMediaIndexByPath(items, shown.path);
    if (shownIdx >= 0) {
      selectedIndex.set(shownIdx);
      cur = items[shownIdx];
    }
  }
  const requestPath = resolveViewerOcrTargetPath({
    currentItemPath: cur?.path ?? null,
    currentItemKind: cur ? itemMediaKind(cur) : null,
    displayedImage: shown,
  });
  if (!requestPath) {
    const msg = tr("当前显示的图片与选中项不一致，请重新选择后再识别", "Displayed image does not match the selected item; reselect and retry");
    viewerOcrError.set(msg);
    galleryStatus.set(msg);
    return;
  }

  viewerOcrBusy.set(true);
  viewerOcrStage.set("detecting");
  viewerOcrProgress.set({ done: 0, total: 0 });
  viewerOcrError.set(null);
  galleryStatus.set(tr("正在离线识别文字并生成 Markdown（后台线程）...", "Running offline OCR and building Markdown in background..."));
  const tokenId = parseRequestToken(PixWitCore.requestOcrImageAsyncForce(requestPath, true, forceRefresh));
  if (tokenId <= 0) {
    viewerOcrBusy.set(false);
    const msg = "无法启动离线 OCR 任务";
    viewerOcrError.set(msg);
    galleryStatus.set(msg);
    return;
  }
  viewerOcrRequestId = tokenId;
  viewerOcrTargetPath = requestPath;
  const poll = () => {
    if (viewerOcrRequestId !== tokenId) return;
    const asyncRes = parseJson<OcrAsyncPoll>(PixWitCore.pollOcrImage(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      stage: "",
      progressDone: 0,
      progressTotal: 0,
      result: null,
    });
    if (asyncRes.inFlight && asyncRes.requestId === tokenId) {
      if (asyncRes.stage) viewerOcrStage.set(asyncRes.stage);
      viewerOcrProgress.set({
        done: asyncRes.progressDone ?? 0,
        total: asyncRes.progressTotal ?? 0,
      });
    }
    if (!(asyncRes.ready && !asyncRes.inFlight && asyncRes.requestId === tokenId && asyncRes.result)) {
      viewerOcrPollTimer = setTimeout(poll, 50);
      return;
    }
    const selected = galleryItems()[selectedIndex()];
    if (!canApplyViewerOcrResult({
      activeRequestId: viewerOcrRequestId,
      responseRequestId: asyncRes.requestId,
      requestPath,
      displayedPath: viewerImage()?.path ?? "",
      selectedPath: selected?.path ?? "",
    })) {
      if (viewerOcrRequestId === tokenId) {
        viewerOcrRequestId += 1;
        viewerOcrPollTimer = clearViewerPollTimer(viewerOcrPollTimer);
        viewerOcrTargetPath = "";
        viewerOcrBusy.set(false);
      }
      return;
    }
    viewerOcrBusy.set(false);
    viewerOcrStage.set("done");
    const res = asyncRes.result;
    if (!res.ok) {
      const msg = res.error ?? "OCR 失败";
      viewerOcrError.set(msg);
      viewerOcrText.set("");
      viewerOcrMarkdown.set("");
      viewerOcrBlocks.set([]);
      viewerOcrHasContent.set(false);
      galleryStatus.set(msg);
      return;
    }
    const text = (res.text ?? "").trim();
    const md = (res.markdown ?? "").trim() ? (res.markdown as string) : text;
    const blocks = Array.isArray(res.blocks) ? res.blocks : [];
    const imgW = res.imageWidth && res.imageWidth > 0 ? res.imageWidth : (shown.width || 0);
    const imgH = res.imageHeight && res.imageHeight > 0 ? res.imageHeight : (shown.height || 0);
    viewerOcrElapsed.set(res.elapsedMs ?? 0);
    viewerOcrCached.set(Boolean(res.cached));
    viewerOcrBlocks.set(blocks);
    viewerOcrImageSize.set({ width: imgW, height: imgH });
    viewerOcrSelectedBoxes.set([]);
    viewerOcrOverlayVisible.set(blocks.length > 0);
    viewerOcrLayout.set(Array.isArray(res.layout) ? res.layout : []);
    viewerOcrFigures.set(Array.isArray(res.figures) ? res.figures : []);
    viewerOcrHasContent.set(Boolean(text || md.trim()));
    viewerOcrText.set(text || (md.trim() ? md : ""));
    viewerOcrMarkdown.set(md);
    viewerOcrView.set(pickDefaultOcrView(text, md));
    if (text) {
      const targetKey = normalizePathKey(requestPath);
      galleryItems.update((list) =>
        list.map((item) => (normalizePathKey(item.path) === targetKey ? { ...item, ocrText: text } : item)),
      );
    }
    const layoutCount = viewerOcrLayout().length;
    const figureCount = viewerOcrFigures().length;
    if (viewerOcrHasContent()) {
      const timing = res.cached
        ? tr("缓存命中", "cache hit")
        : `${viewerOcrElapsed().toFixed(0)} ms`;
      galleryStatus.set(
        tr(
          `OCR 完成（${timing}）· ${layoutCount} 个版式块 · ${figureCount} 个图区块`,
          `OCR complete (${timing}) · ${layoutCount} layout blocks · ${figureCount} figure regions`,
        ),
      );
    } else {
      galleryStatus.set(tr("OCR 完成，但未检测到可导出的文字或图区块", "OCR finished, but found no text or figure regions to export"));
    }
  };
  poll();
}

function toggleViewerOcrBoxSelection(idx: number) {
  viewerOcrSelectedBoxes.update((prev) =>
    prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx],
  );
}

function handleCopyViewerOcr() {
  const payload = resolveOcrCopyPayload({
    view: viewerOcrView(),
    text: viewerOcrText() ?? "",
    markdown: viewerOcrMarkdown(),
    blocks: viewerOcrBlocks(),
    selectedIndices: viewerOcrSelectedBoxes(),
  });
  if (!payload.content.trim()) {
    galleryStatus.set(tr("当前没有可复制的 OCR 内容", "No OCR content to copy"));
    return;
  }
  if (PixWitCore.copyText(payload.content)) {
    galleryStatus.set(
      payload.isSelection
        ? tr(`已复制选中的 ${viewerOcrSelectedBoxes().length} 行文字`, `Copied ${viewerOcrSelectedBoxes().length} selected lines`)
        : viewerOcrView() === "markdown"
          ? tr("已复制 Markdown", "Markdown copied")
          : tr("已复制识别文本", "Recognized text copied"),
    );
  }
}

function handleExportViewerOcrMarkdown() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  if (!canExportViewerOcrSession({
    sessionPath: viewerOcrTargetPath,
    displayedPath: viewerImage()?.path ?? "",
    selectedPath: cur.path,
  })) {
    galleryStatus.set(tr("OCR 结果与当前显示图片不一致，请重新识别", "OCR result does not match the displayed image; run OCR again"));
    return;
  }
  if (!viewerOcrHasContent()) {
    galleryStatus.set(tr("当前没有可导出的 OCR 内容", "No OCR content to export"));
    return;
  }
  const md = (viewerOcrMarkdown() || viewerOcrText() || "").trim();
  if (!md) {
    galleryStatus.set(tr("当前没有可导出的 OCR 内容", "No OCR content to export"));
    return;
  }
  const res = parseJson<ExportOcrDocResult>(
    PixWitCore.exportOcrDocument(viewerOcrTargetPath, md, JSON.stringify(viewerOcrFigures())),
    { ok: false, outputPath: "", assets: [], message: "导出 Markdown 失败" },
  );
  if (res.ok) {
    const msg = res.assets.length > 0
      ? `${res.message}（含 ${res.assets.length} 个图区块资源）`
      : res.message;
    galleryStatus.set(res.outputPath ? `${msg} · ${res.outputPath}` : msg);
    if (res.outputPath) PixWitCore.logViewerEvent(`OCR document exported: ${res.outputPath}`);
  } else {
    galleryStatus.set(res.message);
  }
}

function handleAnalyzeImageLocally() {
  if (!requireSavedViewerImage()) return;
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  clearViewerOcrState();
  clearViewerInsightState();
  viewerInsightBusy.set(true);
  viewerInsightError.set(null);
  galleryStatus.set(tr("正在本地离线解读图片（后台线程，不联网）...", "Analyzing image locally offline in background..."));
  const tokenId = parseRequestToken(PixWitCore.requestImageInsightAsync(cur.path));
  if (tokenId <= 0) {
    viewerInsightBusy.set(false);
    const msg = "无法启动本地图像解读任务";
    viewerInsightError.set(msg);
    galleryStatus.set(msg);
    return;
  }
  viewerInsightRequestId = tokenId;
  const poll = () => {
    if (viewerInsightRequestId !== tokenId) return;
    const asyncRes = parseJson<InsightAsyncResult>(PixWitCore.pollImageInsight(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      result: null,
    });
    if (!(asyncRes.ready && !asyncRes.inFlight && asyncRes.requestId === tokenId && asyncRes.result)) {
      viewerInsightPollTimer = setTimeout(poll, 50);
      return;
    }
    viewerInsightBusy.set(false);
    const res = asyncRes.result;
    if (!res.ok) {
      const msg = res.error ?? "本地解读失败";
      viewerInsightError.set(msg);
      galleryStatus.set(msg);
      return;
    }
    viewerInsightMeta.set(res);
    viewerInsightSummary.set(res.summary ?? "");
    viewerInsightMarkdown.set(res.markdown ?? "");
    viewerInsightOpen.set(true);
    galleryStatus.set(tr("本地离线解读完成（未联网、未使用外部大模型、不写入历史）", "Local offline analysis complete (no network, no external AI, not saved to history)"));
  };
  poll();
}

function handlePrintViewerImage() {
  if (!requireSavedViewerImage()) return;
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  if (printBusy()) {
    galleryStatus.set(tr("正在准备打印，请稍候...", "Preparing to print..."));
    return;
  }
  cancelPrintWork();
  printBusy.set(true);
  printError.set(null);
  galleryStatus.set(tr("正在后台准备打印...", "Preparing print job in background..."));
  const tokenId = parseRequestToken(PixWitCore.requestPrintAsync(cur.path));
  if (tokenId <= 0) {
    printBusy.set(false);
    const msg = "无法启动打印任务";
    printError.set(msg);
    galleryStatus.set(msg);
    return;
  }
  printRequestId = tokenId;
  const poll = () => {
    if (printRequestId !== tokenId) return;
    const asyncRes = parseJson<PrintAsyncResult>(PixWitCore.pollPrint(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      result: null,
    });
    if (!(asyncRes.ready && !asyncRes.inFlight && asyncRes.requestId === tokenId && asyncRes.result)) {
      printPollTimer = setTimeout(poll, 50);
      return;
    }
    printBusy.set(false);
    const res = asyncRes.result;
    if (!res.ok) {
      printError.set(res.message);
    }
    galleryStatus.set(res.message);
  };
  poll();
}

function handleViewerReveal() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur) return;
  PixWitCore.revealImageFile(cur.path);
}

function handleToggleFavorite() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  const res = parseJson<{ ok: boolean; favorite: boolean; message: string }>(
    PixWitCore.toggleGalleryFavorite(cur.path),
    { ok: false, favorite: Boolean(cur.favorite), message: "收藏操作失败" },
  );
  if (res.ok) {
    galleryItems.update((list) =>
      list.map((it) => (it.path === cur.path ? { ...it, favorite: res.favorite } : it)),
    );
    galleryStatus.set(res.message);
    if (favoritesOnly() && !res.favorite) {
      refreshGallery(currentFolder(), searchQuery(), true);
    }
  } else {
    galleryStatus.set(res.message);
  }
}

function handleExportFormat(format: "jpg" | "webp" | "ico" | "pdf") {
  if (!requireSavedViewerImage() || viewerExportBusy()) return;
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  cancelViewerExportWork();
  const token = parseJson<GalleryRequestToken>(
    PixWitCore.requestExportImageFormatAsync(cur.path, format),
    { requestId: 0 },
  );
  if (!(token.requestId > 0)) {
    galleryStatus.set(tr("导出请求启动失败", "Failed to start export"));
    return;
  }
  const reqId = token.requestId;
  viewerExportRequestId = reqId;
  viewerExportBusy.set(true);
  setWindowTaskbarProgress("gallery-viewer", null, "indeterminate");
  galleryStatus.set(tr(`正在后台导出 ${format.toUpperCase()}...`, `Exporting ${format.toUpperCase()} in background...`));
  const poll = () => {
    viewerExportPollTimer = undefined;
    if (viewerWindowClosed || viewerExportRequestId !== reqId) return;
    const polled = parseJson<AsyncExportImageResult>(PixWitCore.pollExportImageFormat(), {
      ready: false,
      inFlight: true,
      requestId: 0,
      result: null,
    });
    if (viewerWindowClosed || viewerExportRequestId !== reqId) return;
    if (polled.ready && !polled.inFlight && polled.requestId === reqId && polled.result) {
      viewerExportBusy.set(false);
      clearWindowTaskbarProgress("gallery-viewer", { requestAttention: polled.result.ok });
      galleryStatus.set(polled.result.message);
      if (polled.result.ok) {
        refreshGallery(currentFolder(), searchQuery(), favoritesOnly());
      }
      return;
    }
    if (!polled.inFlight && polled.requestId >= reqId && !polled.result) {
      viewerExportBusy.set(false);
      clearWindowTaskbarProgress("gallery-viewer");
      galleryStatus.set(tr("导出失败", "Export failed"));
      return;
    }
    viewerExportPollTimer = setTimeout(poll, 40);
  };
  viewerExportPollTimer = setTimeout(poll, 40);
}

function requestImageEditPreview(
  request: () => string,
  operationLabel: string,
) {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image" || viewerEditSaving() || !viewerImage()?.ok
    || normalizePathKey(viewerImage()?.path) !== normalizePathKey(cur.path) || viewMode() !== "viewer") return;
  cancelViewerCopyWork();
  clearViewerOcrState();
  clearViewerInsightState();
  cancelViewerEditWork();
  showEditMenu.set(false);
  viewerEditBusy.set(true);
  viewerEditError.set(null);
  galleryStatus.set(`${operationLabel}预览生成中（后台线程，尚未保存）...`);
  const tokenId = parseRequestToken(request());
  if (tokenId <= 0) {
    viewerEditBusy.set(false);
    const msg = `${operationLabel}预览请求失败`;
    viewerEditError.set(msg);
    galleryStatus.set(msg);
    return;
  }
  viewerEditRequestId = tokenId;
  const requestPath = cur.path;
  const poll = () => {
    if (viewerEditRequestId !== tokenId) return;
    const asyncRes = parseJson<ImageEditAsyncResult>(PixWitCore.pollImageEditPreview(), {
      ready: false,
      inFlight: true,
      requestId: 0,
      result: null,
    });
    if (!(asyncRes.ready && !asyncRes.inFlight && asyncRes.requestId === tokenId && asyncRes.result)) {
      viewerEditPollTimer = setTimeout(poll, 50);
      return;
    }
    const selected = galleryItems()[selectedIndex()];
    if (viewMode() !== "viewer" || !selected || normalizePathKey(selected.path) !== normalizePathKey(requestPath)
      || normalizePathKey(viewerImage()?.path) !== normalizePathKey(requestPath)) {
      PixWitCore.cancelImageEditPreview(tokenId);
      if (viewerEditRequestId === tokenId) {
        viewerEditRequestId += 1;
        viewerEditPollTimer = clearViewerPollTimer(viewerEditPollTimer);
        viewerEditBusy.set(false);
      }
      return;
    }
    viewerEditBusy.set(false);
    const res = asyncRes.result;
    if (!res.ok || normalizePathKey(res.sourcePath) !== normalizePathKey(requestPath)) {
      const msg = res.message || `${operationLabel}预览失败`;
      viewerEditError.set(msg);
      galleryStatus.set(msg);
      return;
    }
    cancelViewerCopyWork();
    viewerEditError.set(null);
    viewerEditPreview.set(res);
    galleryStatus.set(res.message);
  };
  poll();
}

function handleResizeCompress(maxWidth: number) {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  requestImageEditPreview(
    () => PixWitCore.requestResizePreviewAsync(cur.path, maxWidth, 86),
    `调整尺寸为 ${maxWidth}px`,
  );
}

function handleQuickCrop(xPct: number, yPct: number, wPct: number, hPct: number) {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  requestImageEditPreview(
    () => PixWitCore.requestCropPreviewAsync(cur.path, xPct, yPct, wPct, hPct),
    "快速裁剪",
  );
}

function cancelViewerEditPreview() {
  if (viewerEditSaving()) return;
  cancelViewerCopyWork();
  cancelViewerEditWork();
  galleryStatus.set("已取消预览，原图未修改");
}

function commitViewerEdit(mode: "overwrite" | "new") {
  const preview = viewerEditPreview();
  const cur = galleryItems()[selectedIndex()];
  if (!preview || !cur || viewerEditBusy() || viewerEditSaving() || viewMode() !== "viewer"
    || normalizePathKey(preview.sourcePath) !== normalizePathKey(cur.path)
    || normalizePathKey(viewerImage()?.path) !== normalizePathKey(cur.path)
    || (mode === "overwrite" && !preview.overwriteSupported)) return;
  const tokenId = parseRequestToken(PixWitCore.requestImageEditCommitAsync(preview.editId, mode));
  if (tokenId <= 0) {
    viewerEditError.set(tr("无法启动保存，请稍后重试", "Unable to start saving. Please retry shortly."));
    return;
  }
  cancelViewerCopyWork();
  viewerEditSaving.set(true);
  viewerEditError.set(null);
  viewerSaveRequestId = tokenId;
  const requestPath = cur.path;
  const poll = () => {
    if (viewerSaveRequestId !== tokenId) return;
    const asyncRes = parseJson<ImageEditCommitAsyncResult>(PixWitCore.pollImageEditCommit(), {
      ready: false, inFlight: true, requestId: 0, result: null,
    });
    if (!(asyncRes.ready && !asyncRes.inFlight && asyncRes.requestId === tokenId && asyncRes.result)) {
      viewerSavePollTimer = setTimeout(poll, 50);
      return;
    }
    viewerSavePollTimer = clearViewerPollTimer(viewerSavePollTimer);
    const selected = galleryItems()[selectedIndex()];
    const canApply = canApplyViewerEditResult({
      activeRequestId: viewerSaveRequestId, responseRequestId: asyncRes.requestId, requestPath,
      displayedPath: viewerImage()?.path, selectedPath: selected?.path,
      isViewingImage: viewMode() === "viewer" && !viewerShowsVideo(),
      editId: preview.editId, currentEditId: viewerEditPreview()?.editId,
    });
    viewerSaveRequestId = 0;
    viewerEditSaving.set(false);
    const res = asyncRes.result;
    if (!viewerWindowClosed) galleryStatus.set(res.outputPath ? `${res.message} · ${res.outputPath}` : res.message);
    if (res.ok) {
      thumbUrlMap.update((map) => { const next = { ...map }; delete next[requestPath]; return next; });
      PixWitCore.logViewerEvent(`Image edit saved: ${res.outputPath}`);
    }
    if (!canApply) {
      // Returning to the same file during a confirmed overwrite must show the saved pixels.
      if (res.ok && mode === "overwrite" && viewMode() === "viewer" && !viewerShowsVideo()
        && normalizePathKey(viewerImage()?.path) === normalizePathKey(requestPath)
        && normalizePathKey(selected?.path) === normalizePathKey(requestPath)
        && !viewerEditPreview() && !viewerEditBusy()) {
        cancelViewerCopyWork();
        clearViewerOcrState();
        clearViewerInsightState();
        const shown = viewerImage();
        if (shown) viewerImage.set({ ...shown, dataUrl: preview.dataUrl, width: preview.width, height: preview.height, fileSize: preview.fileSize, cached: false });
      }
      if (res.ok && !viewerWindowClosed) refreshGallery(currentFolder(), searchQuery(), favoritesOnly());
      return;
    }
    cancelViewerCopyWork();
    if (!res.ok) {
      viewerEditError.set(res.message);
      galleryStatus.set(res.message);
      return;
    }
    const shown = viewerImage();
    viewerEditPreview.set(null);
    viewerEditError.set(null);
    galleryStatus.set(res.message);
    if (!res.outputPath) return;
    if (normalizePathKey(res.outputPath) === normalizePathKey(requestPath)) {
      if (shown) viewerImage.set({ ...shown, dataUrl: preview.dataUrl, width: preview.width, height: preview.height, fileSize: preview.fileSize, cached: false });
      galleryItems.update((items) => items.map((item) => (
        normalizePathKey(item.path) === normalizePathKey(requestPath)
          ? { ...item, width: preview.width, height: preview.height, fileSize: preview.fileSize, ocrText: "" }
          : item
      )));
      if (!viewerWindowClosed) refreshGallery(currentFolder(), searchQuery(), favoritesOnly());
    } else if (!viewerWindowClosed) {
      openDirectMediaFile(res.outputPath, 0);
    }
  };
  poll();
}

function handleViewerDelete() {
  if (!requireSavedViewerImage()) return;
  const items = galleryItems();
  const idx = selectedIndex();
  const cur = items[idx];
  if (!cur) return;
  if (itemMediaKind(cur) === "video") {
    galleryStatus.set(tr("视频文件请在系统文件管理器中删除", "Delete video files in your system file manager"));
    return;
  }

  if (pendingDeletePath() !== cur.path) {
    pendingDeletePath.set(cur.path);
    galleryStatus.set(tr("再次点击「删除」或按 Delete 确认永久删除", "Click Delete again or press Delete to permanently remove"));
    if (deleteConfirmTimer !== undefined) {
      clearTimeout(deleteConfirmTimer);
    }
    deleteConfirmTimer = setTimeout(() => pendingDeletePath.set(null), 3000);
    return;
  }

  pendingDeletePath.set(null);
  cancelViewerCopyWork();
  const res = parseJson<DeleteResult>(PixWitCore.deleteImageFile(cur.path), {
    ok: false,
    message: "删除失败",
  });
  galleryStatus.set(res.message);
  if (!res.ok) return;

  resetViewerToolsState();
  const remaining = items.filter((item) => item.path !== cur.path);
  galleryItems.set(remaining);
  galleryTotal.set(remaining.length);
  if (remaining.length === 0) {
    viewerImage.set(null);
    viewMode.set("grid");
  } else {
    openImageInViewer(Math.min(idx, remaining.length - 1));
  }
}

function handleViewerPin() {
  if (!requireSavedViewerImage()) return;
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  if (pinImageHandler) {
    pinImageHandler(cur.path);
    galleryStatus.set(tr("已贴图到桌面", "Pinned to desktop"));
  } else {
    galleryStatus.set(tr("当前环境不支持桌面贴图", "Desktop pinning is unavailable in this environment"));
  }
}

function toggleViewerFullscreen() {
  if (!isAvailable) return;
  const win = Window.get("gallery-viewer");
  if (!win) return;
  const isFs = win.state()?.mode === "fullScreen";
  win.setMode(isFs ? "normal" : "fullScreen");
}

function cleanupViewerWindowState() {
  if (viewerWindowClosed) return;
  clearViewerFocusTimer();
  viewerRootRef = null;
  searchInputFocused.set(false);
  cancelViewerImageLoadWork();
  resetViewerVideoOpenState();
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  viewerVideoResumeSec.set(0);
  viewerVideoSeekGate = null;
  viewerVideoSrc.set("");
  viewerShowsVideo.set(false);
  viewerImage.set(null);
  viewerVideoPosterUrl.set("");
  viewerVideoLoaded.set(false);
  viewerVideoError.set(null);
  viewerVideoBuffering.set(false);
  viewerVideoDuration.set(0);
  viewerVideoTime.set(0);
  resetViewerToolsState();
  invalidateGalleryRequests();
  thumbUrlMap.set({});
  thumbFailureMap.set({});
  galleryItems.set([]);
  galleryTotal.set(0);
  viewerWindowClosed = true;
  commandPaletteOpen.set(false);
  pendingDeletePath.set(null);
  selectedIndex.set(0);
  viewerBoundWindow = null;
  viewerCloseUnsubscribe?.();
  viewerCloseUnsubscribe = null;
  initialized = false;
  if (thumbPollTimer !== undefined) {
    clearTimeout(thumbPollTimer);
    thumbPollTimer = undefined;
  }
  if (deleteConfirmTimer !== undefined) {
    clearTimeout(deleteConfirmTimer);
    deleteConfirmTimer = undefined;
  }
  if (viewMode() === "editor") cleanupEditorSession(false);
  if (viewMode() === "image_editor") cleanupImageEditorSession();
  viewMode.set("grid");
  PixWitCore.releaseViewerResources();
}

function bindViewerWindowLifecycle() {
  if (!isAvailable) return;
  const win = Window.get("gallery-viewer");
  if (!win || viewerBoundWindow === win) return;
  viewerCloseUnsubscribe?.();
  viewerBoundWindow = win;
  viewerCloseUnsubscribe = win.on("close", cleanupViewerWindowState);
}

function closeViewerWindow() {
  cleanupViewerWindowState();
  if (isAvailable) Window.get("gallery-viewer")?.close();
}

export function ViewerWindow() {
  bindViewerWindowLifecycle();
  if (!initialized) {
    viewerWindowClosed = false;
    initialized = true;
    if (isAvailable) {
      setTimeout(() => refreshGallery(currentFolder(), searchQuery()), 0);
    }
  }

  const viewerPan = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      focusViewerRoot(1);
      const now = Date.now();
      const point = viewerPanSurfacePoint(e);
      const dist = Math.hypot(point.x - lastViewerTapPos.x, point.y - lastViewerTapPos.y);
      if (now - lastViewerTapTs <= 320 && dist <= 12) {
        lastViewerTapTs = 0;
        if (viewerZoom() > 1.05) {
          viewerZoom.set(1.0);
          viewerOffset.set({ x: 0, y: 0 });
        } else {
          viewerZoom.set(2.0);
        }
      } else {
        lastViewerTapTs = now;
        lastViewerTapPos = point;
      }
      panStartOffset.set(viewerOffset());
      panStartPointer.set(point);
    },
    onPanResponderMove: (e) => {
      const startOff = panStartOffset();
      const startPt = panStartPointer();
      viewerOffset.set(computeViewerPanOffset(startOff, startPt, viewerPanSurfacePoint(e)));
    },
  });

  const canScrubViewerVideo = () => viewerVideoDuration() > 0 && !viewerVideoError();
  const videoProgressPolicy = createVideoProgressInteractionPolicy();
  const shouldCaptureVideoProgress = () => videoProgressPolicy.captureResponder && canScrubViewerVideo();
  const beginViewerVideoDrag = (e: { pageX: number; locationX?: number }) => {
    viewerVideoDragging = true;
    viewerVideoTrackOriginPageX = captureTrackOriginPageX(e);
    const trackX = trackXFromPointer(e, viewerVideoTrackOriginPageX);
    const target = seekTimeFromRatio(trackX, Math.max(1, viewerVideoProgressWidth()), viewerVideoDuration());
    viewerVideoDragTargetSec = target;
    viewerSeekTo(target, false);
  };
  const videoProgressPan = PanResponder.create({
    // Capture at the track surface so a drag cannot be re-targeted to the knob/fill visual.
    onStartShouldSetPanResponderCapture: shouldCaptureVideoProgress,
    onMoveShouldSetPanResponderCapture: shouldCaptureVideoProgress,
    onStartShouldSetPanResponder: canScrubViewerVideo,
    onMoveShouldSetPanResponder: canScrubViewerVideo,
    onPanResponderGrant: beginViewerVideoDrag,
    onPanResponderMove: (e) => updateViewerVideoDragFromPageX(e.pageX),
    onPanResponderRelease: (e) => {
      updateViewerVideoDragFromPageX(e.pageX);
      finishViewerVideoDrag(true);
    },
    onPanResponderTerminate: () => finishViewerVideoDrag(true),
    onPanResponderTerminationRequest: () => !viewerVideoDragging,
  });

  const rows = () => groupItemsIntoRows(galleryItems(), gridCols());
  const currentItem = () => galleryItems()[selectedIndex()] ?? null;
  const currentIsVideo = () => itemMediaKind(currentItem()) === "video";

  return (
    <View
      ref={(node) => {
        viewerRootRef = node;
        if (node && viewMode() === "viewer" && !searchInputFocused()) {
          node.focus();
        }
      }}
      focusable
      captureKeys={
        shouldCaptureViewerNavKeys({
          viewMode: viewMode(),
          gifEditorOpen: gifEditorOpen(),
          searchFocused: searchInputFocused(),
        })
          ? ["arrowleft", "arrowright", "arrowup", "arrowdown", "escape"]
          : "none"
      }
      onFileDragEnter={() => isDragOver.set(true)}
      onFileDragLeave={() => isDragOver.set(false)}
      onFileDrop={(e) => {
        isDragOver.set(false);
        const dropped = extractMediaPathFromArgs(e.uris);
        if (dropped) {
          openDirectMediaFile(dropped, 0);
        }
      }}
      onKeyDown={(e) => {
        const mod = e.modifiers.control || e.modifiers.platform;
        const k = e.key;
        if (viewMode() === "editor") {
          if (handleEditorKeyDown(e)) return;
          if (k === "f" || k === "F" || k === "F11") {
            toggleViewerFullscreen();
          }
          return;
        }
        if (viewMode() === "image_editor") {
          if (handleImageEditorKeyDown(e)) return;
          if (k === "f" || k === "F" || k === "F11") {
            toggleViewerFullscreen();
          }
          return;
        }
        if (gifEditorOpen()) {
          if (k === "Escape") closeGifEditor();
          return;
        }
        if (mod && (k === "k" || k === "K") && (viewMode() === "grid" || viewMode() === "viewer")) {
          commandPaletteOpen.set(!commandPaletteOpen());
          if (!commandPaletteOpen()) focusViewerRoot(2);
          return;
        }
        if (commandPaletteOpen()) {
          if (k === "Escape") {
            commandPaletteOpen.set(false);
            focusViewerRoot(2);
          }
          return;
        }
        if (searchInputFocused() && k !== "Escape") {
          return;
        }
        if (k === "Escape") {
          if (searchInputFocused()) {
            searchInputFocused.set(false);
            focusViewerRoot(2);
          } else if (viewerInsightOpen()) {
            viewerInsightOpen.set(false);
          } else if (viewerEditPreview() || viewerEditBusy()) {
            cancelViewerEditPreview();
          } else if (viewerOcrText() !== null || viewerOcrBusy()) {
            clearViewerOcrState();
          } else if (showExportMenu() || showMoreMenu() || showEditMenu()) {
            showExportMenu.set(false);
            showMoreMenu.set(false);
            showEditMenu.set(false);
          } else if (showInfoHud()) {
            showInfoHud.set(false);
          } else if (pendingDeletePath()) {
            pendingDeletePath.set(null);
          } else if (viewMode() === "viewer") {
            handleLeaveViewerToList();
          } else if (isAvailable) {
            closeViewerWindow();
          }
          return;
        }
        if (viewMode() !== "viewer") return;
        const cur = currentItem();
        const isVideo = Boolean(cur && itemMediaKind(cur) === "video");
        if (isVideo) {
          if (k === " " || k === "Space") {
            toggleViewerPlayback();
          } else if (k === "ArrowLeft" || k === "Left") {
            viewerSeekTo(viewerVideoTime() - 1, true);
          } else if (k === "ArrowRight" || k === "Right") {
            viewerSeekTo(viewerVideoTime() + 1, true);
          } else if (k === "PageUp") {
            stepViewerImage(-1);
          } else if (k === "PageDown") {
            stepViewerImage(1);
          } else if (k === "m" || k === "M") {
            viewerVideoMuted.set(!viewerVideoMuted());
            galleryStatus.set(viewerVideoMuted() ? tr("已静音 (M)", "Muted (M)") : tr("已恢复声音 (M)", "Sound restored (M)"));
          } else if (k === "[" || k === "]") {
            const nextVol = stepVolume(viewerVideoVolume(), k === "[" ? -0.1 : 0.1);
            viewerVideoVolume.set(nextVol);
            if (nextVol > 0) viewerVideoMuted.set(false);
            galleryStatus.set(tr(`音量 ${Math.round(nextVol * 100)}%`, `Volume ${Math.round(nextVol * 100)}%`));
          } else if (k === "s" || k === "S") {
            const nextRate = nextPlaybackRate(viewerVideoRate());
            viewerVideoRate.set(nextRate);
            galleryStatus.set(tr(`播放倍速 ${nextRate}x`, `Playback speed ${nextRate}x`));
          } else if (k === "e" || k === "E") {
            handleEnterViewerEditor();
          } else if (k === "i" || k === "I") {
            showInfoHud.set(!showInfoHud());
          } else if (k === "f" || k === "F" || k === "F11") {
            toggleViewerFullscreen();
          } else if (k === "Delete") {
            handleViewerDelete();
          }
          return;
        }
        const navStep = resolveViewerImageNavStep({
          key: k,
          viewMode: viewMode(),
          isVideo,
          gifEditorOpen: gifEditorOpen(),
          searchFocused: searchInputFocused(),
          ctrlKey: e.modifiers.control,
          altKey: e.modifiers.alt,
          metaKey: e.modifiers.platform,
        });
        if (navStep !== 0) {
          stepViewerImage(navStep);
        } else if (mod && (k === "c" || k === "C")) {
          handleViewerCopy();
        } else if (k === "ArrowUp" || k === "Up" || k === "+" || k === "=") {
          viewerZoom.set(Math.min(8.0, Number((viewerZoom() * 1.15).toFixed(3))));
        } else if (k === "ArrowDown" || k === "Down" || k === "-") {
          const nextZoom = Math.max(0.1, Number((viewerZoom() * 0.87).toFixed(3)));
          viewerZoom.set(nextZoom);
          if (nextZoom <= 1.001) viewerOffset.set({ x: 0, y: 0 });
        } else if (k === "0" || k === "1") {
          viewerZoom.set(1.0);
          viewerOffset.set({ x: 0, y: 0 });
        } else if (k === "e" || k === "E") {
          handleEnterImageEditor();
        } else if (k === "r" || k === "R") {
          rotateViewerImage();
        } else if (k === "i" || k === "I") {
          showInfoHud.set(!showInfoHud());
        } else if (k === "p" || k === "P") {
          handleViewerPin();
        } else if (k === "f" || k === "F" || k === "F11") {
          toggleViewerFullscreen();
        } else if (k === "Delete") {
          handleViewerDelete();
        }
      }}
      style={{
        flex: 1,
        backgroundColor: getTheme().bgCanvas,
        borderRadius: 12,
        borderCurve: "continuous",
        borderWidth: isDragOver() ? 2 : 1,
        borderColor: isDragOver() ? getTheme().accentHover : getTheme().borderCard,
        overflow: "hidden",
      }}
    >
      {/* 无边框暗色标题栏 */}
      {(() => {
        const V = getTheme();
        return (
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 38,
          backgroundColor: V.bgBar,
          borderBottomWidth: 1,
          borderBottomColor: V.borderHairline,
          paddingLeft: 14,
          paddingRight: 10,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Image src={V.brandIcon} style={{ width: 16, height: 16 }} />
          <Text style={{ color: V.textPrimary, fontSize: 12.5, fontWeight: "600" }}>
            {viewMode() === "editor" && currentItem()
              ? `${currentItem()!.filename} · ${t("viewer.titleEditor")}`
              : viewMode() === "image_editor" && currentItem()
                ? `${currentItem()!.filename} · ${tr("PixWit 图片编辑", "PixWit Image Editor")}`
                : viewMode() === "viewer" && currentItem()
                  ? `${currentItem()!.filename} · ${currentIsVideo() ? t("viewer.titleVideo") : t("viewer.titleImage")}`
                  : t("viewer.titleGallery")}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Button
            onPress={() => {
              if (isAvailable) Window.get("gallery-viewer")?.minimize();
            }}
            accessibilityLabel={t("viewer.minimize")}
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ color: V.textSecondary, fontSize: 12 }}>─</Text>
          </Button>
          <Button
            onPress={toggleViewerFullscreen}
            accessibilityLabel={t("viewer.fullscreen")}
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ color: V.textSecondary, fontSize: 11 }}>□</Text>
          </Button>
          <Button
            onPress={closeViewerWindow}
            accessibilityLabel={t("viewer.close")}
            hoverStyle={{ backgroundColor: V.dangerHover }}
            style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
          >
            <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
          </Button>
        </View>
      </View>
        );
      })()}

      {/* 顶部工具栏（编辑模式由内嵌编辑器接管） */}
      {(() => {
        if (viewMode() === "editor" || viewMode() === "image_editor") return null;
        const V = getTheme();
        return (
      <View
        style={{
          height: 48,
          backgroundColor: V.bgSurface,
          borderBottomWidth: 1,
          borderBottomColor: V.borderHairline,
          paddingLeft: 14,
          paddingRight: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Button
            onPress={handleSwitchToHistory}
            accessibilityLabel={t("viewer.history")}
            hoverStyle={{ backgroundColor: currentFolder() === "" ? V.accentHover : V.ghostHover }}
            style={{
              height: 30,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 7,
              backgroundColor: currentFolder() === "" ? V.accentSolid : V.bgCard,
              borderWidth: 1,
              borderColor: currentFolder() === "" ? V.borderViolet : V.borderHairline,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.textPrimary, fontSize: 12, fontWeight: "600" }}>{t("viewer.history")}</Text>
          </Button>

          <Button
            onPress={handlePickFolder}
            accessibilityLabel={tr("打开文件夹", "Open folder")}
            hoverStyle={{ backgroundColor: currentFolder() !== "" ? V.accentHover : V.ghostHover }}
            style={{
              height: 30,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 7,
              backgroundColor: currentFolder() !== "" ? V.accentSolid : V.bgCard,
              borderWidth: 1,
              borderColor: currentFolder() !== "" ? V.borderViolet : V.borderHairline,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.textPrimary, fontSize: 12 }}>
              {currentFolder() !== "" ? `${t("viewer.folderTab")}: ${activeFolderLabel()}` : tr("打开文件夹...", "Open folder...")}
            </Text>
          </Button>

          <Button
            onPress={handleOpenVideoPickerFromViewer}
            accessibilityLabel={tr("打开视频", "Open video")}
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{
              height: 30,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 7,
              backgroundColor: V.bgCard,
              borderWidth: 1,
              borderColor: V.borderHairline,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.textPrimary, fontSize: 12 }}>{t("viewer.openVideo")}</Text>
          </Button>

          <Button
            onPress={() => {
              const next = !favoritesOnly();
              favoritesOnly.set(next);
              refreshGallery(currentFolder(), searchQuery(), next);
            }}
            accessibilityLabel={tr("仅看收藏", "Favorites only")}
            hoverStyle={{ backgroundColor: favoritesOnly() ? V.accentHover : V.ghostHover }}
            style={{
              height: 30,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 7,
              backgroundColor: favoritesOnly() ? V.accentSolid : V.bgCard,
              borderWidth: 1,
              borderColor: favoritesOnly() ? V.borderViolet : V.borderHairline,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: favoritesOnly() ? V.textOnAccent : V.violetTint, fontSize: 12 }}>
              {favoritesOnly() ? `★ ${t("viewer.favorites")}` : `☆ ${t("viewer.favorites")}`}
            </Text>
          </Button>

          <Button
            onPress={() => refreshGallery(currentFolder(), searchQuery(), favoritesOnly())}
            accessibilityLabel={tr("刷新索引", "Refresh index")}
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{
              height: 30,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 7,
              backgroundColor: V.bgCard,
              borderWidth: 1,
              borderColor: V.borderHairline,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.textSecondary, fontSize: 12 }}>{t("viewer.refresh")}</Text>
          </Button>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {viewMode() === "viewer" && currentItem() && fileExtension(currentItem()!.path) === "gif" ? (
            <Button
              onPress={() => openGifEditor(currentItem()!.path)}
              accessibilityLabel={tr("GIF 逐帧编辑", "Edit GIF frames")}
              hoverStyle={{ backgroundColor: V.accentHover }}
              style={{
                height: 30,
                paddingLeft: 10,
                paddingRight: 10,
                borderRadius: 7,
                backgroundColor: V.accentSoft,
                borderWidth: 1,
                borderColor: V.borderViolet,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: V.violetTint, fontSize: 11.5, fontWeight: "600" }}>{t("viewer.gifFrames")}</Text>
            </Button>
          ) : null}
          <Input
            autoCorrect={false}
            value={searchQuery()}
            placeholder={t("viewer.searchPlaceholder")}
            onFocus={() => searchInputFocused.set(true)}
            onBlur={() => {
              searchInputFocused.set(false);
              if (viewMode() === "viewer") focusViewerRoot(2);
            }}
            onChange={(e) => {
              searchQuery.set(e.value);
              refreshGallery(currentFolder(), e.value);
            }}
            style={{
              width: 210,
              height: 30,
              backgroundColor: V.bgWell,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: V.borderHairline,
              paddingLeft: 10,
              paddingRight: 10,
              fontSize: 12,
              color: V.textPrimary,
            }}
          />

          <View
            style={{
              height: 28,
              paddingLeft: 9,
              paddingRight: 9,
              borderRadius: 7,
              backgroundColor: V.bgCard,
              borderWidth: 1,
              borderColor: V.borderHairline,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.violetTint, fontSize: 11, fontVariant: ["tabular-nums"] }}>
              {tr(`共 ${galleryTotal()} 项`, `${galleryTotal()} items`)}
            </Text>
          </View>

          <Button
            onPress={() => {
              if (viewMode() === "grid" && galleryItems().length > 0) {
                openImageInViewer(Math.min(selectedIndex(), galleryItems().length - 1));
              } else {
                handleLeaveViewerToList();
              }
            }}
            accessibilityLabel={tr("切换查看模式", "Toggle view mode")}
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{
              height: 30,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 7,
              backgroundColor: viewMode() === "viewer" ? V.accentSoft : V.bgCard,
              borderWidth: 1,
              borderColor: viewMode() === "viewer" ? V.borderViolet : V.borderHairline,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.textPrimary, fontSize: 12 }}>
              {viewMode() === "viewer" ? t("viewer.backToGrid") : t("viewer.openViewer")}
            </Text>
          </Button>
        </View>
      </View>
        );
      })()}

      {/* 主内容区：虚拟化缩略图网格 / 内嵌编辑器 / 高速媒体查看器 */}
      {viewMode() === "grid" ? (
        (() => {
          const V = getTheme();
          return (
        <View
          style={{ flex: 1 }}
          onLayout={(e) => {
            const nextCols = computeGridColumns(e.bounds.size.width);
            if (nextCols !== gridCols()) {
              gridCols.set(nextCols);
            }
          }}
        >
          <List
            each={rows()}
            keyExtractor={(row) => row.key}
            onViewableItemsChange={(info) => {
              const paths: string[] = [];
              for (const token of info.viewableItems) {
                for (const c of token.item.cells) {
                  paths.push(c.item.path);
                }
              }
              requestThumbnailsAsync(paths);
            }}
            onPrefetch={(e) => {
              const r = rows();
              const paths: string[] = [];
              for (let ri = Math.max(0, e.first); ri <= Math.min(r.length - 1, e.last); ri += 1) {
                for (const c of r[ri].cells) {
                  paths.push(c.item.path);
                }
              }
              requestThumbnailsAsync(paths);
            }}
            style={{ flex: 1 }}
            contentStyle={createGalleryGridContentStyle()}
            empty={
              <View style={{ flex: 1, minHeight: 420, alignItems: "center", justifyContent: "center", gap: 8 }}>
                <Text style={{ color: V.textPrimary, fontSize: 15, fontWeight: "600" }}>
                  {galleryLoading()
                    ? t("viewer.emptyIndexing")
                    : searchQuery().trim()
                      ? t("viewer.emptyNotFound").replace("%{q}", searchQuery().trim())
                      : t("viewer.emptyFolder")}
                </Text>
                <Text style={{ color: V.textSecondary, fontSize: 12 }}>
                  {galleryLoading()
                    ? tr("目录扫描不会阻塞界面，完成后将自动显示结果", "Folder scanning runs in the background and results appear automatically")
                    : searchQuery().trim()
                      ? tr("请尝试更换文件名/OCR 关键词，或清空搜索框", "Try another filename/OCR keyword, or clear the search box")
                      : tr("使用 Alt+W 截图后将自动录入 SQLite 索引，或直接拖入图片 / 视频 / 文件夹", "Captures with Alt+W are indexed automatically, or drop images / videos / folders here")}
                </Text>
              </View>
            }
          >
            {(rowAccessor) => (
              <View style={createGalleryGridRowStyle()}>
                {() =>
                  rowAccessor().cells.map((cell) => {
                    const thumb = () => thumbUrlMap()[cell.item.path] ?? "";
                    const thumbFailed = () => Boolean(thumbFailureMap()[cell.item.path]);
                    const kind = itemMediaKind(cell.item);
                    const extLabel = fileExtension(cell.item.path).toUpperCase() || (kind === "video" ? "VIDEO" : "IMAGE");
                    return (
                      <Button
                        onPress={() => openImageInViewer(cell.index)}
                        onContextMenu={(e) => {
                          if (!isAvailable) return;
                          const itemKind = itemMediaKind(cell.item);
                          const items: Array<MenuItem | false> = [
                            { label: tr("打开查看", "Open in viewer"), onSelect: () => openImageInViewer(cell.index) },
                            itemKind === "image" && {
                              label: tr("钉在桌面（贴图）", "Pin as sticky note"),
                              onSelect: () => pinImageHandler?.(cell.item.path),
                            },
                            itemKind === "image" && {
                              label: cell.item.favorite ? tr("取消收藏", "Remove favorite") : tr("收藏", "Favorite"),
                              onSelect: () => {
                                selectedIndex.set(cell.index);
                                handleToggleFavorite();
                              },
                            },
                            { label: tr("在资源管理器中定位", "Reveal in Explorer"), onSelect: () => PixWitCore.revealImageFile(cell.item.path) },
                            { type: "separator" },
                            {
                              label: tr("删除文件", "Delete file"),
                              onSelect: () => {
                                selectedIndex.set(cell.index);
                                handleViewerDelete();
                              },
                            },
                          ];
                          void Menu.popup(items, e.pagePosition);
                        }}
                        accessibilityLabel={tr(`查看 ${cell.item.filename}`, `View ${cell.item.filename}`)}
                        hoverStyle={{ backgroundColor: V.bgCardHover, borderColor: V.borderViolet }}
                        activeStyle={{ transform: [{ scale: 0.98 }] }}
                        style={{
                          flex: 1,
                          height: 204,
                          borderRadius: 10,
                          borderCurve: "continuous",
                          backgroundColor: V.bgCard,
                          borderWidth: 1,
                          borderColor: V.borderHairline,
                          padding: 8,
                          gap: 6,
                        }}
                      >
                        <View
                          style={{
                            flex: 1,
                            borderRadius: 6,
                            backgroundColor: kind === "video" ? V.bgWell : "rgba(0, 0, 0, 0.36)",
                            alignItems: "center",
                            justifyContent: "center",
                            overflow: "hidden",
                          }}
                        >
                          {kind === "video" ? (
                            thumb() ? (
                              <View style={{ width: "100%", height: "100%" }}>
                                <Image
                                  src={thumb()}
                                  style={{ width: "100%", height: "100%", objectFit: "cover" }}
                                />
                                <View
                                  style={{
                                    position: "absolute",
                                    left: 6,
                                    bottom: 6,
                                    flexDirection: "row",
                                    alignItems: "center",
                                    gap: 4,
                                    paddingLeft: 6,
                                    paddingRight: 7,
                                    paddingTop: 3,
                                    paddingBottom: 3,
                                    borderRadius: 10,
                                    backgroundColor: V.overlaySurface,
                                  }}
                                >
                                  <Text style={{ color: V.overlayForeground, fontSize: 9, marginLeft: 1 }}>▶</Text>
                                  <Text style={{ color: V.overlayForeground, fontSize: 10, fontWeight: "600" }}>
                                    {extLabel}
                                  </Text>
                                </View>
                                {(cell.item.durationSec ?? 0) > 0 ? (
                                  <View
                                    style={{
                                      position: "absolute",
                                      right: 6,
                                      bottom: 6,
                                      paddingLeft: 5,
                                      paddingRight: 5,
                                      paddingTop: 3,
                                      paddingBottom: 3,
                                      borderRadius: 6,
                                      backgroundColor: V.overlaySurface,
                                    }}
                                  >
                                    <Text
                                      style={{
                                        color: V.overlayForeground,
                                        fontSize: 10,
                                        fontVariant: ["tabular-nums"],
                                      }}
                                    >
                                      {formatPlaybackTime(cell.item.durationSec ?? 0)}
                                    </Text>
                                  </View>
                                ) : null}
                              </View>
                            ) : (
                              <View
                                style={{
                                  alignItems: "center",
                                  justifyContent: "center",
                                  gap: 5,
                                  paddingLeft: 8,
                                  paddingRight: 8,
                                }}
                              >
                                <View
                                  style={{
                                    width: 34,
                                    height: 34,
                                    borderRadius: 17,
                                    backgroundColor: V.accentSoftBg,
                                    borderWidth: 1,
                                    borderColor: thumbFailed() ? V.borderHairline : V.borderViolet,
                                    alignItems: "center",
                                    justifyContent: "center",
                                  }}
                                >
                                  <Text
                                    style={{
                                      color: thumbFailed() ? V.textSecondary : V.violetTint,
                                      fontSize: 14,
                                      marginLeft: 2,
                                    }}
                                  >
                                    ▶
                                  </Text>
                                </View>
                                <Text
                                  style={{
                                    color: V.textSecondary,
                                    fontSize: 10.5,
                                    numberOfLines: 1,
                                    textOverflow: "ellipsis",
                                  }}
                                >
                                  {thumbFailed() ? `${extLabel} · ${tr("暂无封面", "No cover")}` : tr("正在生成封面...", "Generating cover...")}
                                </Text>
                              </View>
                            )
                          ) : thumb() ? (
                            <Image
                              src={thumb()}
                              style={{ width: "100%", height: "100%", objectFit: "contain" }}
                            />
                          ) : (
                            <Text style={{ color: V.textSecondary, fontSize: 11 }}>
                              {thumbFailed() ? tr("缩略图不可用", "Thumbnail unavailable") : tr("生成缩略图...", "Generating thumbnail...")}
                            </Text>
                          )}
                        </View>
                        <View style={{ gap: 2 }}>
                          <Text
                            style={{
                              color: V.textPrimary,
                              fontSize: 12,
                              fontWeight: "600",
                              numberOfLines: 1,
                              textOverflow: "ellipsis",
                            }}
                          >
                            {cell.item.filename}
                          </Text>
                          <Text style={{ color: V.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                            {kind === "video"
                              ? `${extLabel}${(cell.item.durationSec ?? 0) > 0 ? ` · ${formatPlaybackTime(cell.item.durationSec ?? 0)}` : ""} · ${formatSizeKb(cell.item.fileSize)}`
                              : `${cell.item.width}×${cell.item.height} · ${formatSizeKb(cell.item.fileSize)}`}
                          </Text>
                        </View>
                      </Button>
                    );
                  })
                }
                {() =>
                  Array.from({ length: Math.max(0, gridCols() - rowAccessor().cells.length) }).map(() => (
                    <View style={{ flex: 1 }} />
                  ))
                }
              </View>
            )}
          </List>
        </View>
          );
        })()
      ) : viewMode() === "editor" ? (
        <MediaEditorPanel />
      ) : viewMode() === "image_editor" ? (
        <ImageEditorPanel />
      ) : gifEditorOpen() ? (
        <GifFrameEditorPanel />
      ) : (
        <View
          onMouseMove={(e) => {
            if (!viewerVideoDragging) return;
            if (e.pressedButton !== "left") {
              finishViewerVideoDrag(true);
              return;
            }
            updateViewerVideoDragFromPageX(e.pagePosition.x);
          }}
          onMouseUp={(e) => finishViewerVideoDrag(true, e.pagePosition.x)}
          onMouseLeave={() => finishViewerVideoDrag(true)}
          style={{ flex: 1, backgroundColor: "#0B0A12", overflow: "hidden" }}
        >
          {viewerShowsVideo() ? (
            <View
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                position: "relative",
                backgroundColor: "#000000",
              }}
            >
              {viewerVideoError() ? (
                (() => {
                  const V = getTheme();
                  return (
                <View style={{ width: 420, maxWidth: "88%", alignItems: "center", gap: 10, padding: 18 }}>
                  <Text style={{ color: V.dangerText, fontSize: 15, fontWeight: "600" }}>{t("viewer.videoFailed")}</Text>
                  <Text style={{ color: V.textSecondary, fontSize: 12, textAlign: "center" }}>
                    {viewerVideoError()}
                  </Text>
                  <Text style={{ color: V.textMuted, fontSize: 11, textAlign: "center" }}>
                    {tr("该格式可能需要系统解码器；可尝试用系统播放器打开，或进入内置编辑器用 FFmpeg 异步解析与导出。", "This format may need a system decoder; open it in the system player, or use the built-in editor for async FFmpeg probing and export.")}
                  </Text>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 }}>
                    <Button
                      onPress={() => {
                        const resume = viewerVideoTime();
                        viewerVideoRef = null;
                        viewerVideoError.set(null);
                        viewerVideoLoaded.set(false);
                        viewerVideoBuffering.set(false);
                        viewerVideoResumeSec.set(resume);
                        viewerVideoSeekGate = null;
                        beginViewerVideoOpen(viewerVideoSrc(), "retry");
                      }}
                      hoverStyle={{ backgroundColor: V.ghostHover }}
                      style={{
                        height: 32,
                        paddingLeft: 12,
                        paddingRight: 12,
                        borderRadius: 7,
                        backgroundColor: V.bgCard,
                        borderWidth: 1,
                        borderColor: V.borderHairline,
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: V.textPrimary, fontSize: 12 }}>{t("viewer.retry")}</Text>
                    </Button>
                    <Button
                      onPress={() => {
                        const cur = currentItem();
                        if (cur) PixWitCore.openFileInOs(cur.path);
                      }}
                      hoverStyle={{ backgroundColor: V.ghostHover }}
                      style={{
                        height: 32,
                        paddingLeft: 12,
                        paddingRight: 12,
                        borderRadius: 7,
                        backgroundColor: V.bgCard,
                        borderWidth: 1,
                        borderColor: V.borderHairline,
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: V.textPrimary, fontSize: 12 }}>{t("viewer.systemPlayer")}</Text>
                    </Button>
                    <Button
                      onPress={handleEnterViewerEditor}
                      hoverStyle={{ backgroundColor: V.accentHover }}
                      style={{
                        height: 32,
                        paddingLeft: 12,
                        paddingRight: 12,
                        borderRadius: 7,
                        backgroundColor: V.accentSolid,
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: V.textOnAccent, fontSize: 12, fontWeight: "600" }}>{t("viewer.enterEdit")}</Text>
                    </Button>
                  </View>
                </View>
                  );
                })()
              ) : (
                <Video
                  ref={(node) => {
                    viewerVideoRef = node;
                  }}
                  src={viewerVideoSrc()}
                  paused={!viewerPlaying()}
                  muted={viewerVideoMuted()}
                  volume={viewerVideoVolume()}
                  rate={viewerVideoRate()}
                  progressUpdateInterval={100}
                  style={{ width: "100%", height: "100%", objectFit: "contain" }}
                  onLoadStart={() => {
                    viewerVideoLoaded.set(false);
                    viewerVideoError.set(null);
                    viewerVideoBuffering.set(false);
                    viewerVideoOpenTrace = markVideoOpenLoadStart(
                      viewerVideoOpenTrace,
                      viewerVideoTraceId,
                      Date.now(),
                    );
                  }}
                  onLoad={handleViewerVideoLoad}
                  onProgress={handleViewerVideoProgress}
                  onError={handleViewerVideoError}
                  onEnd={handleViewerVideoEnd}
                  onBuffer={handleViewerVideoBuffer}
                />
              )}
              {!viewerVideoError() && !viewerVideoLoaded() && viewerVideoPosterUrl() ? (
                <Image
                  src={viewerVideoPosterUrl()}
                  fadeDuration={0}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    width: "100%",
                    height: "100%",
                    objectFit: "contain",
                    pointerEvents: "none",
                  }}
                />
              ) : null}
              {!viewerVideoError() && !viewerVideoLoaded() && viewerVideoLoadingPill() ? (
                <View
                  style={{
                    position: "absolute",
                    alignItems: "center",
                    justifyContent: "center",
                    paddingLeft: 12,
                    paddingRight: 12,
                    paddingTop: 6,
                    paddingBottom: 6,
                    borderRadius: 8,
                    backgroundColor: getTheme().overlaySurface,
                    pointerEvents: "none",
                  }}
                >
                  <Text style={{ color: getTheme().overlayForeground, fontSize: 12 }}>{t("viewer.videoLoading")}</Text>
                </View>
              ) : null}
              {!viewerVideoError() && viewerVideoLoaded() && viewerVideoBuffering() ? (
                <View
                  style={{
                    position: "absolute",
                    left: 14,
                    bottom: 14,
                    paddingLeft: 9,
                    paddingRight: 9,
                    paddingTop: 4,
                    paddingBottom: 4,
                    borderRadius: 6,
                    backgroundColor: getTheme().overlaySurfaceStrong,
                  }}
                >
                  <Text style={{ color: getTheme().overlayForeground, fontSize: 11 }}>{t("viewer.buffering")}</Text>
                </View>
              ) : null}
            </View>
          ) : (
          <View
            onLayout={(e) => {
              const w = e.bounds.size.width;
              const h = e.bounds.size.height;
              viewerStageWidth = w;
              viewerStageHeight = h;
              const prev = viewerStageSize();
              if (prev.width !== w || prev.height !== h) {
                viewerStageSize.set({ width: w, height: h });
              }
            }}
            {...viewerPan.panHandlers}
            onContextMenu={(e) => {
              if (!isAvailable) return;
              const cur = currentItem();
              if (!cur) return;
              const isImg = itemMediaKind(cur) === "image";
              const items: Array<MenuItem | false> = [
                isImg && { label: tr("复制图片 (Ctrl+C)", "Copy image (Ctrl+C)"), onSelect: handleViewerCopy },
                isImg && { label: tr("钉在桌面贴图 (P)", "Pin as sticky (P)"), onSelect: handleViewerPin },
                isImg && { label: tr("打开图片编辑 (E)", "Edit image (E)"), onSelect: handleEnterImageEditor },
                isImg && { label: tr("旋转 90° (R)", "Rotate 90° (R)"), onSelect: rotateViewerImage },
                isImg && { label: tr("本地 OCR 识别", "Local OCR"), onSelect: () => handleViewerOcr(false) },
                isImg && {
                  label: cur.favorite ? tr("取消收藏", "Remove favorite") : tr("收藏", "Favorite"),
                  onSelect: handleToggleFavorite,
                },
                isImg && {
                  label: tr("导出格式", "Export format"),
                  submenu: [
                    { label: "JPG", onSelect: () => handleExportFormat("jpg") },
                    { label: "WebP", onSelect: () => handleExportFormat("webp") },
                    { label: "ICO", onSelect: () => handleExportFormat("ico") },
                    { label: "PDF", onSelect: () => handleExportFormat("pdf") },
                  ],
                },
                { type: "separator" },
                { label: tr("命令面板 (Ctrl+K)", "Command palette (Ctrl+K)"), onSelect: () => commandPaletteOpen.set(true) },
                { label: tr("文件信息 (I)", "File info (I)"), onSelect: () => showInfoHud.set(!showInfoHud()) },
                { label: tr("在资源管理器中定位", "Reveal in Explorer"), onSelect: handleViewerReveal },
                { type: "separator" },
                { label: tr("删除文件 (Del)", "Delete file (Del)"), onSelect: handleViewerDelete },
              ];
              void Menu.popup(items, e.pagePosition);
            }}
            onWheel={(e) => {
              const curZoom = viewerZoom();
              const factor = e.delta.y < 0 ? 1.12 : 0.89;
              const nextZoom = Math.max(0.1, Math.min(8.0, Number((curZoom * factor).toFixed(3))));
              const nextOffset = computePointerCenteredZoomOffset({
                currentZoom: curZoom,
                nextZoom,
                currentOffset: viewerOffset(),
                pointerX: e.position.x,
                pointerY: e.position.y,
                stageWidth: viewerStageWidth,
                stageHeight: viewerStageHeight,
              });
              viewerZoom.set(nextZoom);
              viewerOffset.set(nextOffset);
            }}
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              cursor: "grab",
            }}
          >
            {(() => {
              const V = getTheme();
              const displayed = currentDisplayedViewerImage();
              const loading = viewerImageLoading();
              if (displayed?.ok && displayed.dataUrl) {
                const ocrBlocks = viewerOcrBlocks();
                const showLiveText = !currentIsVideo() && viewerOcrOverlayVisible() && ocrBlocks.length > 0;
                const stage = viewerStageSize();
                const ocrImgSize = viewerOcrImageSize();
                const boxImgW = ocrImgSize.width > 0 ? ocrImgSize.width : (displayed.width || 0);
                const boxImgH = ocrImgSize.height > 0 ? ocrImgSize.height : (displayed.height || 0);
                const containedRect = showLiveText
                  ? computeContainedImageRect(stage.width * 0.92, stage.height * 0.86, boxImgW, boxImgH)
                  : { left: 0, top: 0, width: 0, height: 0 };
                return (
                  <>
                    <View
                      style={{
                        width: "100%",
                        height: "100%",
                        alignItems: "center",
                        justifyContent: "center",
                        transform: [
                          { translateX: viewerOffset().x },
                          { translateY: viewerOffset().y },
                          { scale: viewerZoom() },
                          { rotate: `${viewerRotation()}deg` },
                        ],
                        // Keep the transformed image out of hit testing when Live Text overlay is hidden;
                        // when visible, use box-none so text boxes are clickable while empty space still pans.
                        pointerEvents: showLiveText ? "box-none" : "none",
                      }}
                    >
                      <View
                        style={{
                          width: "92%",
                          height: "86%",
                          position: "relative",
                          pointerEvents: showLiveText ? "box-none" : "none",
                        }}
                      >
                        <Image
                          src={displayed.dataUrl}
                          style={{ width: "100%", height: "100%", objectFit: "contain", pointerEvents: "none" }}
                        />
                        <OcrTextOverlay
                          visible={showLiveText}
                          blocks={ocrBlocks}
                          imageWidth={boxImgW}
                          imageHeight={boxImgH}
                          displayRect={containedRect}
                          selectedIndices={viewerOcrSelectedBoxes()}
                          onToggleIndex={toggleViewerOcrBoxSelection}
                        />
                      </View>
                    </View>
                    {loading ? (
                      <View
                        style={{
                          position: "absolute",
                          left: 14,
                          bottom: 68,
                          paddingLeft: 9,
                          paddingRight: 9,
                          paddingTop: 4,
                          paddingBottom: 4,
                          borderRadius: 6,
                          backgroundColor: V.overlaySurface,
                          pointerEvents: "none",
                        }}
                      >
                        <Text style={{ color: V.overlayForeground, fontSize: 11 }}>
                          {tr("加载高清原图中…", "Loading full resolution...")}
                        </Text>
                      </View>
                    ) : null}
                  </>
                );
              }
              return (
                <Text style={{ color: V.textSecondary, fontSize: 13 }}>
                  {viewerImage()?.error ?? tr("正在后台加载图像...", "Loading image in background...")}
                </Text>
              );
            })()}
          </View>
          )}

          {/* 图像 EXIF / 元信息 HUD 浮层（快捷键 I） */}
          {(() => {
            if (!showInfoHud() || !currentItem()) return null;
            const V = getTheme();
            return (
            <View
              style={{
                position: "absolute",
                top: 18,
                left: 18,
                width: 296,
                backgroundColor: V.bgElevated,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: V.borderHairline,
                padding: 12,
                gap: 7,
                boxShadow: [{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.55)" }],
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ color: V.violetTint, fontSize: 12, fontWeight: "600" }}>
                  {currentIsVideo() ? tr("视频信息 (I)", "Video info (I)") : tr("图片信息 (I)", "Image info (I)")}
                </Text>
                <Button
                  onPress={() => showInfoHud.set(false)}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ width: 22, height: 22, borderRadius: 5, alignItems: "center", justifyContent: "center" }}
                >
                  <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
                </Button>
              </View>
              <Text
                style={{
                  color: V.textPrimary,
                  fontSize: 12,
                  fontWeight: "600",
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                }}
              >
                {currentItem()!.filename}
              </Text>
              <Text style={{ color: V.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {currentIsVideo()
                  ? tr(
                      `尺寸：${currentItem()!.width > 0 ? `${currentItem()!.width} × ${currentItem()!.height}` : "解析中"} · 时长 ${formatPlaybackTime(viewerVideoDuration())}`,
                      `Size: ${currentItem()!.width > 0 ? `${currentItem()!.width} × ${currentItem()!.height}` : "probing"} · Duration ${formatPlaybackTime(viewerVideoDuration())}`,
                    )
                  : tr(
                      `尺寸：${currentItem()!.width} × ${currentItem()!.height} (${((currentItem()!.width * currentItem()!.height) / 1_000_000).toFixed(2)} MP)`,
                      `Size: ${currentItem()!.width} × ${currentItem()!.height} (${((currentItem()!.width * currentItem()!.height) / 1_000_000).toFixed(2)} MP)`,
                    )}
              </Text>
              <Text style={{ color: V.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {currentIsVideo()
                  ? tr(
                      `体积：${formatSizeKb(currentItem()!.fileSize)} · 当前 ${formatPlaybackTime(viewerVideoTime())} · 倍速 ${viewerVideoRate()}x · 音量 ${viewerVideoMuted() ? "静音" : `${Math.round(viewerVideoVolume() * 100)}%`}`,
                      `Size: ${formatSizeKb(currentItem()!.fileSize)} · At ${formatPlaybackTime(viewerVideoTime())} · ${viewerVideoRate()}x · Volume ${viewerVideoMuted() ? "muted" : `${Math.round(viewerVideoVolume() * 100)}%`}`,
                    )
                  : tr(
                      `体积：${formatSizeKb(currentItem()!.fileSize)} · 缩放 ${Math.round(viewerZoom() * 100)}% · 旋转 ${viewerRotation()}°`,
                      `Size: ${formatSizeKb(currentItem()!.fileSize)} · Zoom ${Math.round(viewerZoom() * 100)}% · Rotate ${viewerRotation()}°`,
                    )}
              </Text>
              <Text
                style={{
                  color: V.textMuted,
                  fontSize: 10.5,
                  numberOfLines: 1,
                  textOverflow: "ellipsis-middle",
                }}
              >
                {currentItem()!.path}
              </Text>
              <Text style={{ color: V.textMuted, fontSize: 10.5 }}>
                {currentIsVideo()
                  ? tr("快捷键：Space 播放/暂停 · ←/→ 跳转 1s · PageUp/PageDown 切项 · M 静音 · E 编辑 · F 全屏", "Keys: Space play/pause · ←/→ seek 1s · PageUp/PageDown items · M mute · E edit · F fullscreen")
                  : tr("快捷键：←/→ 切图 · 双击/滚轮缩放 · P 贴图 · R 旋转 · F 全屏", "Keys: ←/→ images · double-click/wheel zoom · P pin · R rotate · F fullscreen")}
              </Text>
            </View>
            );
          })()}

          {/* OCR / 本地解读 / 快捷编辑浮层 */}
          {(() => {
            const V = getTheme();
            return (
              <>
          {!currentIsVideo() && (viewerOcrBusy() || viewerOcrText() !== null) ? (
            <OcrResultPanel
              busy={viewerOcrBusy()}
              stage={viewerOcrStage()}
              progressDone={viewerOcrProgress().done}
              progressTotal={viewerOcrProgress().total}
              elapsedMs={viewerOcrElapsed()}
              cached={viewerOcrCached()}
              error={viewerOcrError()}
              text={viewerOcrText() ?? ""}
              markdown={viewerOcrMarkdown()}
              view={viewerOcrView()}
              onViewChange={(mode) => viewerOcrView.set(mode)}
              blocks={viewerOcrBlocks()}
              layout={viewerOcrLayout()}
              figures={viewerOcrFigures()}
              overlayVisible={viewerOcrOverlayVisible()}
              onToggleOverlay={() => viewerOcrOverlayVisible.update((v) => !v)}
              selectedIndices={viewerOcrSelectedBoxes()}
              onClearSelection={() => viewerOcrSelectedBoxes.set([])}
              onSelectAll={() => viewerOcrSelectedBoxes.set(viewerOcrBlocks().map((_, i) => i))}
              onCopy={handleCopyViewerOcr}
              onExportMarkdown={handleExportViewerOcrMarkdown}
              onRerun={() => handleViewerOcr(true)}
              onClose={() => clearViewerOcrState()}
              style={{
                position: "absolute",
                top: 18,
                right: 18,
              }}
              scrollMaxHeight={240}
            />
          ) : null}

          {/* 本地离线图像解读浮层 */}
          {!currentIsVideo() && viewerInsightOpen() ? (
            <View
              style={{
                position: "absolute",
                top: 18,
                right: 18,
                width: 380,
                maxHeight: 430,
                backgroundColor: V.bgElevated,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: V.borderViolet,
                padding: 12,
                gap: 8,
                boxShadow: [{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.55)" }],
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ color: V.violetTint, fontSize: 12, fontWeight: "600" }}>{t("viewer.localInsight")}</Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <Button
                    onPress={() => {
                      if (PixWitCore.copyText(viewerInsightMarkdown())) {
                        galleryStatus.set(tr("已复制本地解读 Markdown", "Local insight Markdown copied"));
                      }
                    }}
                    disabled={!viewerInsightMarkdown().trim()}
                    hoverStyle={{ backgroundColor: V.accentHover }}
                    style={{ height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.accentSolid, justifyContent: "center" }}
                  >
                    <Text style={{ color: V.textOnAccent, fontSize: 11, fontWeight: "600" }}>{tr("复制解读", "Copy insight")}</Text>
                  </Button>
                  <Button
                    onPress={() => viewerInsightOpen.set(false)}
                    hoverStyle={{ backgroundColor: V.ghostHover }}
                    style={{ width: 22, height: 22, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: V.bgCard }}
                  >
                    <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
                  </Button>
                </View>
              </View>
              <Text style={{ color: V.textMuted, fontSize: 10 }}>
                {tr("离线本地统计与启发式解读 · 不联网 · 未使用外部大模型 · 不写入历史", "Offline local statistics & heuristic insight · no network · no external LLM · not written to history")}
              </Text>
              {(() => {
                const meta = viewerInsightMeta();
                if (!meta) return null;
                const palette = Array.isArray(meta.palette) ? meta.palette.filter(Boolean).slice(0, 5) : [];
                return (
                  <View style={{ gap: 5 }}>
                    {palette.length > 0 ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Text style={{ color: V.textSection, fontSize: 10, marginRight: 2 }}>{tr("主色板", "Palette")}</Text>
                        {palette.map((hex, idx) => (
                          <View
                            style={{ width: 14, height: 14, borderRadius: 4, backgroundColor: hex, borderWidth: 1, borderColor: V.borderHairline }}
                          />
                        ))}
                      </View>
                    ) : null}
                    <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>
                      {[
                        meta.width && meta.height ? `${meta.width}×${meta.height}` : "",
                        meta.format ?? "",
                        meta.brightness != null ? tr(`亮度 ${meta.brightness}/255`, `Brightness ${meta.brightness}/255`) : "",
                        meta.contrast != null ? tr(`对比度 ${meta.contrast}/255`, `Contrast ${meta.contrast}/255`) : "",
                        meta.edgeDensity != null ? tr(`边缘密度 ${Math.round(meta.edgeDensity * 100)}%`, `Edge density ${Math.round(meta.edgeDensity * 100)}%`) : "",
                      ].filter(Boolean).join(" · ")}
                    </Text>
                    <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>
                      {[
                        meta.orientation === "horizontal" ? tr("横向结构", "Horizontal layout") : meta.orientation === "vertical" ? tr("纵向结构", "Vertical layout") : meta.orientation ?? "",
                        meta.category ?? "",
                        meta.layoutSummary ?? "",
                      ].filter(Boolean).join(" · ")}
                    </Text>
                    {meta.layout && meta.layout.length > 0 ? (
                      <View style={{ gap: 2, paddingTop: 4, borderTopWidth: 1, borderTopColor: V.borderHairline }}>
                        <Text style={{ color: V.textSection, fontSize: 10, fontWeight: "600" }}>
                          {tr(`版式结构 · ${meta.layout.length} 块 · 图区块 ${meta.figures?.length ?? 0}`, `Layout · ${meta.layout.length} blocks · ${meta.figures?.length ?? 0} figures`)}
                        </Text>
                        {meta.layout.slice(0, 8).map((b, i) => (
                          <Text style={{ color: V.textMuted, fontSize: 10, numberOfLines: 1, textOverflow: "ellipsis" }}>
                            {`[${b.kind}] ${b.text}`}
                          </Text>
                        ))}
                      </View>
                    ) : null}
                  </View>
                );
              })()}
              {viewerInsightSummary() ? (
                <Text style={{ color: V.textSecondary, fontSize: 11 }}>{viewerInsightSummary()}</Text>
              ) : null}
              <Scroll style={{ maxHeight: 250 }}>
                <Text style={{ color: V.textPrimary, fontSize: 12 }}>{viewerInsightMarkdown()}</Text>
              </Scroll>
            </View>
          ) : null}

          {/* 导出格式收纳菜单 */}
          {!currentIsVideo() && showExportMenu() && currentItem() ? (
            <View style={{ position: "absolute", bottom: 64, left: 0, right: 0, alignItems: "center" }}>
              <View style={{ height: 36, backgroundColor: V.bgElevated, borderRadius: 9, borderWidth: 1, borderColor: V.borderViolet, paddingLeft: 10, paddingRight: 10, flexDirection: "row", alignItems: "center", gap: 6, boxShadow: [{ x: 0, y: 8, blur: 22, color: "rgba(0, 0, 0, 0.55)" }] }}>
                <Text style={{ color: V.textMuted, fontSize: 10.5 }}>{tr("另存格式:", "Export:")}</Text>
                {(["jpg", "webp", "ico", "pdf"] as const).map((fmt) => (
                  <Button
                    onPress={() => {
                      showExportMenu.set(false);
                      handleExportFormat(fmt);
                    }}
                    disabled={viewerExportBusy()}
                    hoverStyle={{ backgroundColor: V.ghostHover }}
                    style={{ height: 24, paddingLeft: 9, paddingRight: 9, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center", opacity: viewerExportBusy() ? 0.45 : 1 }}
                  >
                    <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>{fmt.toUpperCase()}</Text>
                  </Button>
                ))}
              </View>
            </View>
          ) : null}

          {/* 更多操作收纳菜单（贴图 / 信息 / 收藏 / 定位 / 打印 / 本地解读） */}
          {!currentIsVideo() && showMoreMenu() && currentItem() ? (
            <View style={{ position: "absolute", bottom: 64, left: 0, right: 0, alignItems: "center" }}>
              <View style={{ height: 36, backgroundColor: V.bgElevated, borderRadius: 9, borderWidth: 1, borderColor: V.borderViolet, paddingLeft: 10, paddingRight: 10, flexDirection: "row", alignItems: "center", gap: 6, boxShadow: [{ x: 0, y: 8, blur: 22, color: "rgba(0, 0, 0, 0.55)" }] }}>
                <Button
                  onPress={() => {
                    showMoreMenu.set(false);
                    handleViewerPin();
                  }}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <Image src={pinIcon} style={{ width: 11, height: 11, tintColor: V.textPrimary }} />
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>{t("viewer.pin")}</Text>
                </Button>
                <Button
                  onPress={() => {
                    showMoreMenu.set(false);
                    showInfoHud.set(!showInfoHud());
                  }}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: showInfoHud() ? V.accentSoft : V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: showInfoHud() ? V.violetTint : V.textPrimary, fontSize: 10.5 }}>{t("viewer.info")}</Text>
                </Button>
                <Button
                  onPress={() => {
                    handleToggleFavorite();
                  }}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: currentItem()?.favorite ? "#FBBF24" : V.textPrimary, fontSize: 10.5 }}>
                    {currentItem()?.favorite ? tr("★ 已收藏", "★ Starred") : tr("☆ 收藏", "☆ Star")}
                  </Text>
                </Button>
                <Button
                  onPress={() => {
                    showMoreMenu.set(false);
                    handleViewerReveal();
                  }}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>{t("viewer.reveal")}</Text>
                </Button>
                <Button
                  onPress={() => {
                    showMoreMenu.set(false);
                    handlePrintViewerImage();
                  }}
                  disabled={printBusy()}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center", opacity: printBusy() ? 0.5 : 1 }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>{printBusy() ? tr("打印中…", "Printing...") : t("viewer.print")}</Text>
                </Button>
                <Button
                  onPress={() => {
                    showMoreMenu.set(false);
                    handleAnalyzeImageLocally();
                  }}
                  disabled={viewerInsightBusy()}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center", opacity: viewerInsightBusy() ? 0.5 : 1 }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>{viewerInsightBusy() ? tr("解读中…", "Analyzing...") : t("viewer.localInsight")}</Text>
                </Button>
              </View>
            </View>
          ) : null}

          {!currentIsVideo() && (viewerEditPreview() || viewerEditBusy() || viewerEditSaving() || viewerEditError()) ? (
            <View style={{ position: "absolute", bottom: 64, left: 0, right: 0, alignItems: "center" }}>
              <View style={{ maxWidth: "94%", minHeight: 36, backgroundColor: V.bgElevated, borderRadius: 9, borderWidth: 1, borderColor: viewerEditError() ? V.dangerText : V.borderViolet, paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7, boxShadow: [{ x: 0, y: 8, blur: 22, color: "rgba(0, 0, 0, 0.55)" }] }}>
                <Text style={{ color: viewerEditError() ? V.dangerText : V.textMuted, fontSize: 10.5 }}>
                  {viewerEditError() ?? (viewerEditSaving() ? tr("正在保存…", "Saving...") : viewerEditBusy() ? tr("预览生成中…", "Generating preview...") : tr("预览（未保存）", "Preview (unsaved)"))}
                </Text>
                <Button disabled={viewerEditSaving()} onPress={cancelViewerEditPreview} hoverStyle={{ backgroundColor: V.ghostHover }} style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}>
                  <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>{tr("取消预览", "Cancel preview")}</Text>
                </Button>
                {viewerEditPreview() ? (
                  <>
                    <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>{`${viewerEditPreview()!.width}×${viewerEditPreview()!.height}`}</Text>
                    {viewerEditPreview()!.overwriteSupported ? (
                      <Button disabled={viewerEditSaving()} onPress={() => commitViewerEdit("overwrite")} hoverStyle={{ backgroundColor: V.accentHover }} style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.accentSolid, justifyContent: "center" }}>
                        <Text style={{ color: V.textOnAccent, fontSize: 10.5, fontWeight: "600" }}>{tr("覆盖原图", "Overwrite original")}</Text>
                      </Button>
                    ) : <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>{tr("此格式仅支持新建", "This format can only be saved as a new image")}</Text>}
                    <Button disabled={viewerEditSaving()} onPress={() => commitViewerEdit("new")} hoverStyle={{ backgroundColor: V.ghostHover }} style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}>
                      <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>{tr("新建图片", "Create new image")}</Text>
                    </Button>
                  </>
                ) : null}
              </View>
            </View>
          ) : null}
              </>
            );
          })()}

          {/* 底部悬浮 HUD 控制条（视频播放 / 图片查看） */}
          <View style={{ position: "absolute", bottom: 16, left: 0, right: 0, alignItems: "center" }}>
            {viewerShowsVideo() ? (
              (() => {
                const V = getTheme();
                return (
              <View
                style={{
                  height: 44,
                  backgroundColor: V.bgElevated,
                  borderRadius: 10,
                  borderCurve: "continuous",
                  borderWidth: 1,
                  borderColor: V.borderHairline,
                  paddingLeft: 10,
                  paddingRight: 10,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  boxShadow: [{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.55)" }],
                }}
              >
                <Button
                  onPress={() => stepViewerImage(-1)}
                  tooltip={pixTooltip("上一项 (PageUp)")}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 11 }}>{tr("上一项", "Previous")}</Text>
                </Button>
                {(() => {
                  const playDisabled = !viewerVideoLoaded() || Boolean(viewerVideoError());
                  const disabledColors = resolveDisabledControlColors(V);
                  return (
                    <Button
                      onPress={toggleViewerPlayback}
                      tooltip={pixTooltip("播放 / 暂停 (Space)")}
                      disabled={playDisabled}
                      disabledStyle={{ opacity: 1 }}
                      hoverStyle={{ backgroundColor: playDisabled ? disabledColors.backgroundColor : V.accentHover }}
                      style={{
                        height: 28,
                        minWidth: 52,
                        paddingLeft: 9,
                        paddingRight: 9,
                        borderRadius: 6,
                        backgroundColor: playDisabled ? disabledColors.backgroundColor : V.accentSolid,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                    >
                      <Text style={{ color: playDisabled ? disabledColors.foreground : V.textOnAccent, fontSize: 11, fontWeight: "600" }}>
                        {viewerPlaying() ? t("viewer.pause") : t("viewer.play")}
                      </Text>
                    </Button>
                  );
                })()}
                <Button
                  onPress={() => stepViewerImage(1)}
                  tooltip={pixTooltip("下一项 (PageDown)")}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 11 }}>{tr("下一项", "Next")}</Text>
                </Button>

                <View style={{ width: 1, height: 16, backgroundColor: V.borderDivider }} />

                <Text
                  style={{
                    color: V.textPrimary,
                    fontSize: 11,
                    fontVariant: ["tabular-nums"],
                    minWidth: 82,
                    textAlign: "center",
                  }}
                >
                  {`${formatPlaybackTime(viewerVideoTime())} / ${formatPlaybackTime(viewerVideoDuration())}`}
                </Text>
                <View
                  onLayout={(e) => {
                    const w = e.bounds.size.width;
                    if (w > 40) viewerVideoProgressWidth.set(w);
                  }}
                  {...videoProgressPan.panHandlers}
                  onMouseMove={(e) => {
                    if (!viewerVideoDragging || e.pressedButton !== "left") return;
                    updateViewerVideoDragFromPageX(e.pagePosition.x);
                  }}
                  onMouseUp={(e) => finishViewerVideoDrag(true, e.pagePosition.x)}
                  style={{
                    width: 150,
                    height: 22,
                    justifyContent: "center",
                    cursor: "pointer",
                    // NSH reports locationX relative to the hit target; keep visuals out of hit testing.
                    pointerEvents: videoProgressPolicy.trackPointerEvents,
                  }}
                >
                  {(() => {
                    const fraction = playheadFraction(viewerVideoTime(), viewerVideoDuration());
                    const trackWidth = Math.max(1, viewerVideoProgressWidth());
                    const fillWidth = Math.round(fraction * trackWidth);
                    return (
                      <>
                        <View
                          style={{
                            height: 4,
                            borderRadius: 2,
                            backgroundColor: V.borderHairline,
                            overflow: "hidden",
                            pointerEvents: videoProgressPolicy.visualPointerEvents,
                          }}
                        >
                          <View style={{ width: fillWidth, height: 4, backgroundColor: V.violetTint, pointerEvents: videoProgressPolicy.visualPointerEvents }} />
                        </View>
                        <View
                          style={{
                            position: "absolute",
                            left: fillWidth - 5,
                            width: 10,
                            height: 10,
                            borderRadius: 5,
                            backgroundColor: V.textOnAccent,
                            pointerEvents: videoProgressPolicy.visualPointerEvents,
                          }}
                        />
                      </>
                    );
                  })()}
                </View>

                <Button
                  onPress={() => viewerVideoRate.set(nextPlaybackRate(viewerVideoRate()))}
                  tooltip={pixTooltip("切换播放倍速 (S)")}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
                >
                  <Text style={{ color: V.violetTint, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                    {`${viewerVideoRate()}x`}
                  </Text>
                </Button>
                <Button
                  onPress={() => viewerVideoMuted.set(!viewerVideoMuted())}
                  tooltip={pixTooltip("静音切换 (M)")}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{
                    height: 28,
                    paddingLeft: 7,
                    paddingRight: 7,
                    borderRadius: 6,
                    backgroundColor: viewerVideoMuted() ? "rgba(244, 63, 94, 0.22)" : "transparent",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: viewerVideoMuted() ? V.dangerText : V.textPrimary, fontSize: 11 }}>
                    {viewerVideoMuted() ? t("viewer.mute") : tr("有声", "Sound")}
                  </Text>
                </Button>

                <View style={{ width: 1, height: 16, backgroundColor: V.borderDivider }} />

                <Button
                  onPress={handleEnterViewerEditor}
                  tooltip={pixTooltip("进入视频剪辑与导出 (E)")}
                  hoverStyle={{ backgroundColor: V.accentHover }}
                  style={{
                    height: 28,
                    paddingLeft: 9,
                    paddingRight: 9,
                    borderRadius: 6,
                    backgroundColor: V.accentSolid,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <Text style={{ color: V.textOnAccent, fontSize: 11, fontWeight: "600" }}>{tr("编辑", "Edit")}</Text>
                </Button>
                <Button
                  onPress={handleViewerReveal}
                  tooltip={pixTooltip("在文件管理器中定位")}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 11 }}>{t("viewer.reveal")}</Text>
                </Button>
                <Button
                  onPress={() => showInfoHud.set(!showInfoHud())}
                  tooltip={pixTooltip("切换信息面板 (I)")}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{
                    height: 28,
                    paddingLeft: 7,
                    paddingRight: 7,
                    borderRadius: 6,
                    backgroundColor: showInfoHud() ? V.accentSoft : "transparent",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: showInfoHud() ? V.violetTint : V.textPrimary, fontSize: 11 }}>{t("viewer.info")}</Text>
                </Button>
                <Button
                  onPress={handleLeaveViewerToList}
                  tooltip={pixTooltip("返回媒体网格 (Esc)")}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ width: 28, height: 28, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
                >
                  <Image src={closeIcon} style={{ width: 12, height: 12, tintColor: V.textSecondary }} />
                </Button>
              </View>
                );
              })()
            ) : (
            (() => {
              const V = getTheme();
              return (
            <View
              style={{
                height: 40,
                backgroundColor: V.bgElevated,
                borderRadius: 10,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: V.borderHairline,
                paddingLeft: 8,
                paddingRight: 8,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                boxShadow: [{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.55)" }],
              }}
            >
              <Button
                onPress={() => stepViewerImage(-1)}
                tooltip={pixTooltip(tr("上一张 (←)", "Previous (←)"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 14, fontWeight: "600" }}>‹</Text>
              </Button>
              <Button
                onPress={() => stepViewerImage(1)}
                tooltip={pixTooltip(tr("下一张 (→)", "Next (→)"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 14, fontWeight: "600" }}>›</Text>
              </Button>

              <View style={{ width: 1, height: 16, backgroundColor: V.borderDivider }} />

              <Button
                onPress={() => {
                  const next = Math.abs(viewerZoom() - 1.0) > 0.05 ? 1.0 : 2.0;
                  viewerZoom.set(next);
                  if (next === 1.0) viewerOffset.set({ x: 0, y: 0 });
                }}
                tooltip={pixTooltip(tr("切换适应 / 200%（按 0 重置）", "Toggle fit / 200% (0 to reset)"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                  {`${Math.round(viewerZoom() * 100)}%`}
                </Text>
              </Button>
              <Button
                onPress={rotateViewerImage}
                tooltip={pixTooltip(tr("顺时针旋转 90° (R)", "Rotate 90° (R)"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
              >
                <Text style={{ color: V.violetTint, fontSize: 13, fontWeight: "700" }}>↻</Text>
              </Button>

              <View style={{ width: 1, height: 16, backgroundColor: V.borderDivider }} />

              <Button
                onPress={handleEnterImageEditor}
                tooltip={pixTooltip(tr("编辑图片（画笔 / 马赛克 / 调色）", "Edit image (pen / mosaic / tone)"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{
                  height: 26,
                  paddingLeft: 9,
                  paddingRight: 9,
                  borderRadius: 6,
                  backgroundColor: V.accentSoft,
                  borderWidth: 1,
                  borderColor: V.borderViolet,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: V.violetTint, fontSize: 11, fontWeight: "600" }}>{tr("编辑", "Edit")}</Text>
              </Button>
              <Button
                onPress={handleViewerOcr}
                disabled={viewerOcrBusy()}
                tooltip={pixTooltip(tr("离线 OCR 识别", "Offline OCR"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center", opacity: viewerOcrBusy() ? 0.5 : 1 }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 11, fontWeight: "600" }}>{viewerOcrBusy() ? tr("OCR…", "OCR...") : "OCR"}</Text>
              </Button>
              <Button
                onPress={handleViewerCopy}
                tooltip={pixTooltip(tr("复制图片 (Ctrl+C)", "Copy image (Ctrl+C)"))}
                hoverStyle={{ backgroundColor: V.accentHover }}
                style={{
                  height: 26,
                  paddingLeft: 8,
                  paddingRight: 9,
                  borderRadius: 6,
                  backgroundColor: V.accentSolid,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <Image src={copyIcon} style={{ width: 12, height: 12, tintColor: V.textOnAccent }} />
                <Text style={{ color: V.textOnAccent, fontSize: 11, fontWeight: "600" }}>{t("viewer.copy")}</Text>
              </Button>

              <View style={{ width: 1, height: 16, backgroundColor: V.borderDivider }} />

              <Button
                onPress={() => {
                  const next = !showExportMenu();
                  showMoreMenu.set(false);
                  showExportMenu.set(next);
                }}
                tooltip={pixTooltip(tr("导出为 JPG / WebP / ICO / PDF", "Export as JPG / WebP / ICO / PDF"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{
                  height: 26,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 6,
                  backgroundColor: showExportMenu() ? V.accentSoft : "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: showExportMenu() ? V.violetTint : V.textPrimary, fontSize: 11 }}>{tr("导出 ▾", "Export ▾")}</Text>
              </Button>
              <Button
                onPress={() => {
                  const next = !showMoreMenu();
                  showExportMenu.set(false);
                  showMoreMenu.set(next);
                }}
                tooltip={pixTooltip(tr("贴图 / 信息 / 收藏 / 定位 / 打印 / 解读", "Pin / Info / Star / Reveal / Print / Insight"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{
                  height: 26,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 6,
                  backgroundColor: showMoreMenu() ? V.accentSoft : "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: showMoreMenu() ? V.violetTint : V.textPrimary, fontSize: 11 }}>{tr("更多 ▾", "More ▾")}</Text>
              </Button>
              <Button
                onPress={handleViewerDelete}
                tooltip={pixTooltip(tr("删除图片 (Del)", "Delete (Del)"))}
                hoverStyle={{ backgroundColor: V.dangerHover }}
                style={{
                  height: 26,
                  paddingLeft: 7,
                  paddingRight: 7,
                  borderRadius: 6,
                  backgroundColor:
                    currentItem() && pendingDeletePath() === currentItem()!.path ? "rgba(244, 63, 94, 0.30)" : "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: V.dangerText, fontSize: 11, fontWeight: "600" }}>
                  {currentItem() && pendingDeletePath() === currentItem()!.path ? t("viewer.confirmDelete") : t("viewer.delete")}
                </Text>
              </Button>
              <Button
                onPress={handleLeaveViewerToList}
                tooltip={pixTooltip(tr("返回网格 (Esc)", "Back to grid (Esc)"))}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
              >
                <Image src={closeIcon} style={{ width: 12, height: 12, tintColor: V.textSecondary }} />
              </Button>
            </View>
              );
            })()
            )}
          </View>
        </View>
      )}

      {/* 底部状态条（编辑模式隐藏，避免与编辑器顶栏重复文件名与过期提示） */}
      {viewMode() === "editor" || viewMode() === "image_editor" ? null : (() => {
        const V = getTheme();
        return (
      <View
        style={{
          height: 28,
          backgroundColor: V.bgSurface,
          borderTopWidth: 1,
          borderTopColor: V.borderHairline,
          paddingLeft: 14,
          paddingRight: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text
          style={{
            color: V.textSecondary,
            fontSize: 11,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {viewMode() === "editor"
            ? tr(`视频编辑模式 · ${currentItem()?.filename ?? ""} · Esc 或「返回查看」退出`, `Video editor · ${currentItem()?.filename ?? ""} · Esc or Back to exit`)
            : currentItem()
              ? currentIsVideo()
                ? tr(
                    `${currentItem()!.filename} · ${currentItem()!.width > 0 ? `${currentItem()!.width}×${currentItem()!.height} · ` : ""}${viewerVideoDuration() > 0 ? `${formatPlaybackTime(viewerVideoDuration())} · ` : ""}${formatSizeKb(currentItem()!.fileSize)} · 第 ${selectedIndex() + 1}/${galleryItems().length} 项`,
                    `${currentItem()!.filename} · ${currentItem()!.width > 0 ? `${currentItem()!.width}×${currentItem()!.height} · ` : ""}${viewerVideoDuration() > 0 ? `${formatPlaybackTime(viewerVideoDuration())} · ` : ""}${formatSizeKb(currentItem()!.fileSize)} · ${selectedIndex() + 1}/${galleryItems().length}`,
                  )
                : tr(
                    `${currentItem()!.filename} · ${currentItem()!.width}×${currentItem()!.height} · ${formatSizeKb(currentItem()!.fileSize)} · 第 ${selectedIndex() + 1}/${galleryItems().length} 项`,
                    `${currentItem()!.filename} · ${currentItem()!.width}×${currentItem()!.height} · ${formatSizeKb(currentItem()!.fileSize)} · ${selectedIndex() + 1}/${galleryItems().length}`,
                  )
              : tr("点击缩略图进入高速查看 · 视频原生播放 · 图片 60fps 预取", "Click a thumbnail to view · native video playback · 60fps image prefetch")}
        </Text>
        <Text style={{ color: V.violetTint, fontSize: 11 }}>{galleryStatus()}</Text>
      </View>
        );
      })()}
      {commandPaletteOpen() ? (() => {
        const V = getTheme();
        const cur = currentItem();
        const inViewer = viewMode() === "viewer" && Boolean(cur);
        const isImg = Boolean(cur && itemMediaKind(cur) === "image");
        const isVid = Boolean(cur && itemMediaKind(cur) === "video");
        const items: CommandItem[] = [
          { id: "refresh", label: tr("刷新当前目录", "Refresh folder"), keywords: ["reload", "refresh", "gallery"], group: tr("导航", "Navigation") },
          { id: "toggle-fav-filter", label: favoritesOnly() ? tr("显示全部文件", "Show all files") : tr("仅看收藏", "Favorites only"), keywords: ["favorite", "star", "filter"], group: tr("导航", "Navigation") },
          inViewer
            ? { id: "back-grid", label: tr("返回画廊网格", "Back to gallery grid"), keywords: ["grid", "list"], group: tr("导航", "Navigation") }
            : { id: "open-selected", label: tr("打开选中项", "Open selected item"), keywords: ["view", "open"], group: tr("导航", "Navigation"), disabled: galleryItems().length === 0 },
          { id: "fullscreen", label: tr("切换全屏", "Toggle fullscreen"), shortcut: "f11", keywords: ["fullscreen"], group: tr("导航", "Navigation") },
          ...(inViewer && isImg ? [
            { id: "copy", label: tr("复制图片到剪贴板", "Copy image to clipboard"), shortcut: "mod+c", keywords: ["copy", "clipboard"], group: tr("当前图片", "Image") },
            { id: "pin", label: tr("钉在桌面为贴图", "Pin as sticky note"), shortcut: "p", keywords: ["pin", "sticky"], group: tr("当前图片", "Image") },
            { id: "edit-img", label: tr("打开图片编辑器", "Open image editor"), shortcut: "e", keywords: ["edit", "annotate", "crop"], group: tr("当前图片", "Image") },
            { id: "rotate", label: tr("顺时针旋转 90°", "Rotate 90° clockwise"), shortcut: "r", keywords: ["rotate"], group: tr("当前图片", "Image") },
            { id: "ocr", label: tr("本地 OCR 文字识别", "Run local OCR"), keywords: ["ocr", "text", "recognize"], group: tr("当前图片", "Image") },
            { id: "fav", label: cur?.favorite ? tr("取消收藏当前图片", "Unfavorite image") : tr("收藏当前图片", "Favorite image"), keywords: ["favorite", "star"], group: tr("当前图片", "Image") },
            { id: "export-jpg", label: tr("导出为 JPG", "Export as JPG"), keywords: ["export", "jpg", "jpeg"], group: tr("导出", "Export") },
            { id: "export-webp", label: tr("导出为 WebP", "Export as WebP"), keywords: ["export", "webp"], group: tr("导出", "Export") },
            { id: "export-ico", label: tr("导出为 ICO 图标", "Export as ICO"), keywords: ["export", "ico", "icon"], group: tr("导出", "Export") },
            { id: "export-pdf", label: tr("导出为 PDF", "Export as PDF"), keywords: ["export", "pdf"], group: tr("导出", "Export") },
          ] : []),
          ...(inViewer && isVid ? [
            { id: "play-pause", label: tr("播放 / 暂停视频", "Play / pause video"), shortcut: "space", keywords: ["play", "pause", "video"], group: tr("当前视频", "Video") },
            { id: "edit-vid", label: tr("打开视频剪辑 / 导 GIF", "Open video / GIF editor"), shortcut: "e", keywords: ["edit", "trim", "gif", "mp4"], group: tr("当前视频", "Video") },
          ] : []),
          ...(cur ? [
            { id: "info", label: tr("切换文件信息浮层", "Toggle file info HUD"), shortcut: "i", keywords: ["info", "exif", "meta"], group: tr("文件", "File") },
            { id: "reveal", label: tr("在资源管理器中定位文件", "Reveal in Explorer"), keywords: ["explorer", "folder", "reveal", "path"], group: tr("文件", "File") },
            { id: "delete", label: tr("删除当前文件", "Delete current file"), shortcut: "delete", keywords: ["delete", "remove", "trash"], group: tr("文件", "File") },
          ] : []),
        ];
        const runCommand = (id: string) => {
          commandPaletteOpen.set(false);
          focusViewerRoot(2);
          switch (id) {
            case "refresh": refreshGallery(currentFolder(), searchQuery(), favoritesOnly()); break;
            case "toggle-fav-filter": {
              const next = !favoritesOnly();
              favoritesOnly.set(next);
              refreshGallery(currentFolder(), searchQuery(), next);
              break;
            }
            case "back-grid": handleLeaveViewerToList(); break;
            case "open-selected":
              if (galleryItems().length > 0) openImageInViewer(Math.min(selectedIndex(), galleryItems().length - 1));
              break;
            case "fullscreen": toggleViewerFullscreen(); break;
            case "copy": handleViewerCopy(); break;
            case "pin": handleViewerPin(); break;
            case "edit-img": handleEnterImageEditor(); break;
            case "rotate": rotateViewerImage(); break;
            case "ocr": handleViewerOcr(false); break;
            case "fav": handleToggleFavorite(); break;
            case "export-jpg": handleExportFormat("jpg"); break;
            case "export-webp": handleExportFormat("webp"); break;
            case "export-ico": handleExportFormat("ico"); break;
            case "export-pdf": handleExportFormat("pdf"); break;
            case "play-pause": toggleViewerPlayback(); break;
            case "edit-vid": handleEnterViewerEditor(); break;
            case "info": showInfoHud.set(!showInfoHud()); break;
            case "reveal": handleViewerReveal(); break;
            case "delete": handleViewerDelete(); break;
          }
        };
        return (
          <View
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              alignItems: "center",
              justifyContent: "flex-start",
              paddingTop: 72,
            }}
          >
            <Button
              onPress={() => {
                commandPaletteOpen.set(false);
                focusViewerRoot(2);
              }}
              accessibilityLabel={tr("关闭命令面板", "Close command palette")}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: "rgba(6, 8, 15, 0.56)",
              }}
            />
            <View
              style={{
                width: 480,
                maxWidth: 520,
                borderRadius: 12,
                borderCurve: "continuous",
                backgroundColor: V.bgBar,
                borderWidth: 1,
                borderColor: V.borderViolet,
                overflow: "hidden",
              }}
            >
              <Command
                items={items}
                autoFocus
                placeholder={tr("输入命令名称或快捷键搜索... (Esc 关闭)", "Type a command to search... (Esc to close)")}
                onSelect={({ id }) => runCommand(id)}
                onCancel={() => {
                  commandPaletteOpen.set(false);
                  focusViewerRoot(2);
                }}
                searchBarStyle={{
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderBottomWidth: 1,
                  borderBottomColor: V.borderHairline,
                  backgroundColor: V.bgCard,
                }}
                searchStyle={{
                  color: V.textPrimary,
                  fontSize: 13,
                  placeholderColor: V.textMuted,
                }}
                listStyle={{
                  maxHeight: 340,
                  paddingVertical: 6,
                  paddingHorizontal: 6,
                }}
                groupStyle={{
                  color: V.textMuted,
                  fontSize: 11,
                  paddingHorizontal: 10,
                  paddingTop: 6,
                  paddingBottom: 2,
                }}
                itemStyle={{
                  color: V.textPrimary,
                  fontSize: 12,
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  borderRadius: 7,
                }}
                separatorStyle={{
                  height: 1,
                  backgroundColor: V.borderHairline,
                  marginVertical: 4,
                }}
                empty={
                  <View style={{ paddingVertical: 20, alignItems: "center" }}>
                    <Text style={{ color: V.textMuted, fontSize: 12 }}>{tr("没有匹配的命令", "No matching commands")}</Text>
                  </View>
                }
              />
            </View>
          </View>
        );
      })() : null}
    </View>
  );
}
