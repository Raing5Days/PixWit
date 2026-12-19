import { Image, List, PanResponder, Scroll, signal, Text, Video, View } from "nsh";
import { Button, Input } from "nsh/base";
import { isAvailable, Window } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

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
import {
  cornersToImagePixels,
  createDefaultPerspectiveCorners,
  findNearestCornerIndex,
  fitImageContainRect,
  movePerspectiveCorner,
  type PerspectivePoint,
} from "./perspectiveLogic";
import { getTheme } from "./theme";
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

interface CopyResult {
  ok: boolean;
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
const viewMode = signal<"grid" | "viewer" | "editor">("grid");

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
const viewerInsightOpen = signal<boolean>(false);
const viewerInsightSummary = signal<string>("");
const viewerInsightMarkdown = signal<string>("");
const perspectiveMode = signal<boolean>(false);
const perspectiveCorners = signal<PerspectivePoint[]>(createDefaultPerspectiveCorners());
const perspectiveStageSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });
let perspectiveDragIndex = -1;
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
const viewerVideoError = signal<string | null>(null);
const viewerVideoBuffering = signal<boolean>(false);
const viewerVideoMuted = signal<boolean>(false);
const viewerVideoVolume = signal<number>(1);
const viewerVideoRate = signal<number>(1);
const viewerVideoResumeSec = signal<number>(0);
const viewerVideoProgressWidth = signal<number>(180);

const panStartOffset = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const panStartPointer = signal<{ x: number; y: number }>({ x: 0, y: 0 });

let initialized = false;
let thumbPollTimer: number | undefined;
let galleryPollTimer: number | undefined;
let activeGalleryRequestId = 0;
let deleteConfirmTimer: number | undefined;
let viewerVideoSeekTimer: number | undefined;
let viewerVideoDragging = false;
let viewerVideoPendingSeek: number | null = null;
let viewerVideoSeekGate: VideoSeekGate | null = null;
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

export function setPinImageHandler(handler: (path: string) => void) {
  pinImageHandler = handler;
}

function normalizePathKey(p: string): string {
  return p.trim().replace(/\//g, "\\").toLowerCase();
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
    thumbUrlMap.update((prev) => ({ ...prev, ...ready }));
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
      return next;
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

function listVideoEntriesForFolder(folder: string): VideoListEntry[] {
  if (!folder) return [];
  const res = parseJson<VideoListResult>(PixWitCore.listVideoEntries(folder), {
    ok: false,
    path: folder,
    parent: "",
    dirs: [],
    videos: [],
    error: null,
  });
  if (!res.ok || !Array.isArray(res.videos)) return [];
  return res.videos.filter((v): v is VideoListEntry => Boolean(v && typeof v.path === "string"));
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
  clearGalleryPollTimer();
  const token = parseJson<GalleryRequestToken>(
    PixWitCore.requestGalleryList(spec.folder, spec.query, spec.favOnly, spec.limit, spec.offset),
    { requestId: 0 },
  );
  if (!(token.requestId > 0)) {
    activeGalleryRequestId = 0;
    galleryLoading.set(false);
    if (spec.updateStatus) galleryStatus.set("后台画廊索引不可用");
    return;
  }
  const requestId = token.requestId;
  activeGalleryRequestId = requestId;
  galleryLoading.set(true);
  if (spec.updateStatus) galleryStatus.set("正在后台索引当前文件夹...");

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
        const videos = listVideoEntriesForFolder(folder);
        items = mergeFolderMediaItems(imageItems, videos, query);
        videoCount = items.filter((it) => itemMediaKind(it) === "video").length;
        total = Math.max(res.total + videoCount, items.length);
      } else {
        // History mode stays on the indexed SQLite order; annotate kinds only.
        items = imageItems;
      }

      galleryItems.set(items);
      galleryTotal.set(total);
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

function openImageInViewer(idx: number) {
  const items = galleryItems();
  if (idx < 0 || idx >= items.length) return;
  const target = items[idx];
  const kind = itemMediaKind(target);
  selectedIndex.set(idx);
  viewMode.set("viewer");
  viewerShowsVideo.set(kind === "video");
  viewerZoom.set(1.0);
  viewerOffset.set({ x: 0, y: 0 });
  viewerRotation.set(0);
  viewerOcrText.set(null);
  viewerOcrMarkdown.set("");
  viewerInsightOpen.set(false);
  perspectiveMode.set(false);
  perspectiveDragIndex = -1;
  showEditMenu.set(false);
  pendingDeletePath.set(null);
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  viewerVideoSeekGate = null;

  if (kind === "video") {
    viewerVideoSrc.set(target.path);
    viewerImage.set(null);
    viewerVideoLoaded.set(false);
    viewerVideoError.set(null);
    viewerVideoBuffering.set(false);
    viewerVideoDuration.set(target.durationSec ?? 0);
    viewerVideoTime.set(0);
    viewerVideoResumeSec.set(0);
    viewerVideoRate.set(1);
    galleryStatus.set(`原生视频播放 · ${fileExtension(target.path).toUpperCase()}`);
    return;
  }

  viewerVideoSrc.set("");
  viewerVideoLoaded.set(false);
  viewerVideoError.set(null);
  viewerVideoBuffering.set(false);
  viewerVideoDuration.set(0);
  viewerVideoTime.set(0);
  viewerVideoResumeSec.set(0);

  const res = parseJson<ViewerLoadResult>(PixWitCore.loadViewerImage(target.path), {
    ok: false,
    path: target.path,
    dataUrl: "",
    width: target.width,
    height: target.height,
    fileSize: target.fileSize,
    cached: false,
    elapsedMs: 0,
    error: "加载失败",
  });
  viewerImage.set(res);
  galleryStatus.set(res.cached ? "内存 LRU 秒开" : `直读耗时 ${res.elapsedMs.toFixed(1)} ms`);
  prefetchImageNeighbors(items, idx, [1, -1, 2]);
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
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  viewerVideoPendingSeek = null;
  viewerVideoSeekGate = null;

  viewMode.set("viewer");
  viewerShowsVideo.set(kind === "video");
  viewerZoom.set(1.0);
  viewerOffset.set({ x: 0, y: 0 });
  viewerRotation.set(0);
  viewerOcrText.set(null);
  viewerOcrMarkdown.set("");
  viewerInsightOpen.set(false);
  perspectiveMode.set(false);
  perspectiveDragIndex = -1;
  showEditMenu.set(false);
  showInfoHud.set(false);
  pendingDeletePath.set(null);

  let loadedWidth = 0;
  let loadedHeight = 0;
  let loadedSize = 0;
  if (kind === "video") {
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
  } else {
    viewerVideoSrc.set("");
    viewerVideoLoaded.set(false);
    viewerVideoError.set(null);
    viewerVideoBuffering.set(false);
    viewerVideoDuration.set(0);
    viewerVideoTime.set(0);
    viewerVideoResumeSec.set(0);
    const loaded = parseJson<ViewerLoadResult>(PixWitCore.loadViewerImage(filePath), {
      ok: false,
      path: filePath,
      dataUrl: "",
      width: 0,
      height: 0,
      fileSize: 0,
      cached: false,
      elapsedMs: 0,
      error: "加载失败",
    });
    viewerImage.set(loaded);
    loadedWidth = loaded.width;
    loadedHeight = loaded.height;
    loadedSize = loaded.fileSize;
    galleryStatus.set(loaded.cached ? "内存 LRU 秒开" : `直读耗时 ${loaded.elapsedMs.toFixed(1)} ms`);
  }

  const sepIdx = Math.max(filePath.lastIndexOf("\\"), filePath.lastIndexOf("/"));
  const fileName = sepIdx >= 0 ? filePath.slice(sepIdx + 1) : filePath;
  let parentDir = sepIdx >= 0 ? filePath.slice(0, sepIdx) : "";
  if (/^[A-Za-z]:$/.test(parentDir)) {
    parentDir = `${parentDir}\\`;
  }

  const folderParts = parentDir.split(/[/\\]/).filter(Boolean);
  currentFolder.set(parentDir);
  activeFolderLabel.set(folderParts[folderParts.length - 1] ?? (parentDir || (kind === "video" ? "视频" : "图片")));
  if (kind === "video") {
    galleryStatus.set(`正在加载视频 · ${fileExtension(filePath).toUpperCase()}`);
  }

  const fallbackItem: GalleryItem = {
    path: filePath,
    folder: parentDir,
    filename: fileName,
    width: loadedWidth,
    height: loadedHeight,
    fileSize: loadedSize,
    modifiedTs: Math.floor(Date.now() / 1000),
    ocrText: "",
    mediaKind: kind,
  };
  galleryItems.set([fallbackItem]);
  galleryTotal.set(1);
  selectedIndex.set(0);

  if (!parentDir) return;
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
      const videoEntries = listVideoEntriesForFolder(parentDir);
      if (imageItems.length === 0 && videoEntries.length === 0) return;

      const targetKey = normalizePathKey(filePath);
      const merged = mergeFolderMediaItems(imageItems, videoEntries, "");
      let idx = merged.findIndex((it) => normalizePathKey(it.path) === targetKey);
      let items = merged;
      if (idx < 0) {
        items = [fallbackItem, ...merged];
        idx = 0;
      }
      const current = galleryItems()[selectedIndex()];
      const currentKey = current ? normalizePathKey(current.path) : "";
      if (currentKey && currentKey !== targetKey) {
        const currentIdx = items.findIndex((it) => normalizePathKey(it.path) === currentKey);
        if (currentIdx >= 0) idx = currentIdx;
      }
      galleryItems.set(items);
      galleryTotal.set(Math.max(imgRes.total, items.length));
      selectedIndex.set(idx);
      prefetchImageNeighbors(items, idx, [1, -1, 2]);
    },
  });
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
  viewerVideoSeekGate = createVideoSeekGate(viewerVideoTime(), Date.now());
  viewerPlaying.set(true);
}

function handleViewerVideoLoad(e: { duration: number; size: { width: number; height: number } }) {
  const dur = Number.isFinite(e.duration) && e.duration > 0 ? e.duration : viewerVideoDuration();
  if (dur > 0) viewerVideoDuration.set(dur);
  viewerVideoLoaded.set(true);
  viewerVideoError.set(null);
  viewerVideoBuffering.set(false);

  const cur = galleryItems()[selectedIndex()];
  const w = e.size?.width || cur?.width || 0;
  const h = e.size?.height || cur?.height || 0;
  if (
    cur &&
    itemMediaKind(cur) === "video" &&
    (cur.width !== w || cur.height !== h || (dur > 0 && cur.durationSec !== dur))
  ) {
    galleryItems.update((list) =>
      list.map((it) =>
        it.path === cur.path
          ? { ...it, width: w, height: h, durationSec: dur > 0 ? dur : it.durationSec }
          : it,
      ),
    );
  }
  const resume = viewerVideoResumeSec() > 0.01 ? viewerVideoResumeSec() : viewerVideoTime();
  viewerVideoResumeSec.set(0);
  const desired = clampPlaybackTime(resume, dur);
  viewerVideoTime.set(desired);
  if (desired > 0.05) {
    viewerVideoSeekGate = createVideoSeekGate(desired, Date.now());
    viewerVideoRef?.seek(desired);
  }
  galleryStatus.set("原生视频播放 · Space 播放/暂停 · ←/→ 跳转 1s · E 编辑");
}

function handleViewerVideoProgress(e: { currentTime: number; duration: number }) {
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
  galleryStatus.set("播放结束 · Space 从头播放");
}

function handleViewerVideoError(e: { message: string; code?: string }) {
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  viewerVideoLoaded.set(false);
  viewerVideoBuffering.set(false);
  const reason = e.message || e.code || "无法播放该视频";
  viewerVideoError.set(e.code ? `${e.message || reason}（${e.code}）` : reason);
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
    viewMode.set("viewer");
    viewerShowsVideo.set(true);
    galleryStatus.set("已返回查看 · Space 播放/暂停 · E 编辑");
    return;
  }
  if (path) {
    openDirectMediaFile(path, timeSec);
  } else {
    viewMode.set("viewer");
    viewerShowsVideo.set(cur ? itemMediaKind(cur) === "video" : false);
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

function handleLeaveViewerToList() {
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  viewerVideoResumeSec.set(0);
  viewerVideoSeekGate = null;
  viewerOcrText.set(null);
  viewerOcrMarkdown.set("");
  viewerInsightOpen.set(false);
  perspectiveMode.set(false);
  perspectiveDragIndex = -1;
  showEditMenu.set(false);
  showInfoHud.set(false);
  pendingDeletePath.set(null);
  if (viewMode() === "editor") {
    cleanupEditorSession(true);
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
  const next = (selectedIndex() + delta + items.length) % items.length;
  openImageInViewer(next);
}

function handlePickFolder() {
  openFolderPicker({
    title: "选择要浏览的媒体文件夹",
    initialPath: currentFolder(),
    onSelect: (chosen) => {
      const parts = chosen.split(/[/\\]/).filter(Boolean);
      currentFolder.set(chosen);
      activeFolderLabel.set(parts[parts.length - 1] ?? chosen);
      handleLeaveViewerToList();
      refreshGallery(chosen, searchQuery());
    },
  });
}

function handleSwitchToHistory() {
  currentFolder.set("");
  activeFolderLabel.set("截图历史");
  handleLeaveViewerToList();
  refreshGallery("", searchQuery());
}

function handleViewerCopy() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  const res = parseJson<CopyResult>(PixWitCore.copyImageFile(cur.path), {
    ok: false,
    message: "复制失败",
  });
  galleryStatus.set(res.message);
}

function handleViewerOcr() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  viewerInsightOpen.set(false);
  perspectiveMode.set(false);
  galleryStatus.set("正在离线识别文字并生成 Markdown...");
  setTimeout(() => {
    const res = parseJson<{
      ok: boolean;
      text: string;
      markdown?: string;
      elapsedMs: number;
      error?: string | null;
    }>(
      PixWitCore.ocrImageFile(cur.path),
      { ok: false, text: "", markdown: "", elapsedMs: 0, error: "OCR 失败" },
    );
    if (res.ok) {
      const text = res.text || "";
      const md = res.markdown && res.markdown.trim().length > 0 ? res.markdown : text;
      viewerOcrElapsed.set(res.elapsedMs);
      viewerOcrText.set(text || md || "(未检测到文字)");
      viewerOcrMarkdown.set(md);
      viewerOcrView.set(md.trim() && md.trim() !== text.trim() ? "markdown" : "text");
      if (text) {
        galleryItems.update((list) =>
          list.map((item) => (item.path === cur.path ? { ...item, ocrText: text } : item)),
        );
      }
      galleryStatus.set(`OCR 完成（${res.elapsedMs.toFixed(0)} ms）· 支持 Markdown 与 .md 导出`);
    } else {
      galleryStatus.set(res.error ?? "OCR 失败");
    }
  }, 16);
}

function currentViewerOcrTextForCopy(): string {
  return viewerOcrView() === "markdown" ? (viewerOcrMarkdown() || viewerOcrText() || "") : (viewerOcrText() || "");
}

function handleCopyViewerOcr() {
  const txt = currentViewerOcrTextForCopy();
  if (PixWitCore.copyText(txt)) {
    galleryStatus.set(viewerOcrView() === "markdown" ? "已复制 Markdown" : "已复制识别文本");
  }
}

function handleExportViewerOcrMarkdown() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  const md = viewerOcrMarkdown() || viewerOcrText() || "";
  const res = parseJson<{ ok: boolean; outputPath: string; message: string }>(
    PixWitCore.exportOcrMarkdown(cur.path, md),
    { ok: false, outputPath: "", message: "导出 Markdown 失败" },
  );
  galleryStatus.set(res.message);
  if (res.ok && res.outputPath && typeof PixWitCore.revealImageFile === "function") {
    PixWitCore.logViewerEvent(`OCR Markdown exported: ${res.outputPath}`);
  }
}

function handleAnalyzeImageLocally() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  viewerOcrText.set(null);
  perspectiveMode.set(false);
  galleryStatus.set("正在本地离线解读图片...");
  setTimeout(() => {
    const res = parseJson<{
      ok: boolean;
      summary: string;
      markdown: string;
      ocrMarkdown?: string;
      error?: string | null;
    }>(PixWitCore.analyzeImageLocally(cur.path), {
      ok: false,
      summary: "",
      markdown: "",
      error: "本地解读失败",
    });
    if (res.ok) {
      viewerInsightSummary.set(res.summary);
      viewerInsightMarkdown.set(res.markdown);
      viewerInsightOpen.set(true);
      galleryStatus.set("本地离线解读完成（未联网、未使用外部大模型）");
    } else {
      galleryStatus.set(res.error ?? "本地解读失败");
    }
  }, 16);
}

function handlePrintViewerImage() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  const res = parseJson<{ ok: boolean; message: string }>(PixWitCore.printImageFile(cur.path), {
    ok: false,
    message: "打印失败",
  });
  galleryStatus.set(res.message);
}

function enterPerspectiveMode() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  stopViewerVideoPlayback();
  viewerZoom.set(1.0);
  viewerOffset.set({ x: 0, y: 0 });
  viewerRotation.set(0);
  viewerOcrText.set(null);
  viewerInsightOpen.set(false);
  showEditMenu.set(false);
  perspectiveCorners.set(createDefaultPerspectiveCorners());
  perspectiveDragIndex = -1;
  perspectiveMode.set(true);
  galleryStatus.set("透视校正：拖动四角到文档边缘 · Enter 应用 · Esc 取消");
}

function cancelPerspectiveMode() {
  perspectiveMode.set(false);
  perspectiveDragIndex = -1;
  galleryStatus.set("已取消透视校正");
}

function resetPerspectiveCorners() {
  perspectiveCorners.set(createDefaultPerspectiveCorners());
  galleryStatus.set("已重置透视四角");
}

function applyPerspectiveMode() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  const img = viewerImage();
  const iw = cur.width > 0 ? cur.width : img?.width ?? 0;
  const ih = cur.height > 0 ? cur.height : img?.height ?? 0;
  if (iw <= 0 || ih <= 0) {
    galleryStatus.set("图像尺寸尚未就绪，无法透视校正");
    return;
  }
  const pixels = cornersToImagePixels(perspectiveCorners(), iw, ih);
  const res = parseJson<{ ok: boolean; outputPath: string; width: number; height: number; message: string }>(
    PixWitCore.perspectiveImageFile(cur.path, JSON.stringify(pixels)),
    { ok: false, outputPath: "", width: 0, height: 0, message: "透视校正失败" },
  );
  galleryStatus.set(res.message);
  if (res.ok) {
    perspectiveMode.set(false);
    perspectiveDragIndex = -1;
    refreshGallery(currentFolder(), searchQuery(), favoritesOnly());
  }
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
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  const res = parseJson<{ ok: boolean; outputPath: string; format: string; fileSize: number; message: string }>(
    PixWitCore.exportImageFormat(cur.path, format),
    { ok: false, outputPath: "", format, fileSize: 0, message: "导出失败" },
  );
  galleryStatus.set(res.message);
  if (res.ok) {
    refreshGallery(currentFolder(), searchQuery(), favoritesOnly());
  }
}

function handleResizeCompress(maxWidth: number) {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  const res = parseJson<{ ok: boolean; message: string }>(
    PixWitCore.resizeAndCompressImage(cur.path, maxWidth, 86),
    { ok: false, message: "压缩调整失败" },
  );
  showEditMenu.set(false);
  galleryStatus.set(res.message);
  if (res.ok) {
    refreshGallery(currentFolder(), searchQuery(), favoritesOnly());
  }
}

function handleQuickCrop(xPct: number, yPct: number, wPct: number, hPct: number) {
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  const res = parseJson<{ ok: boolean; message: string }>(
    PixWitCore.cropImageFile(cur.path, xPct, yPct, wPct, hPct),
    { ok: false, message: "裁剪失败" },
  );
  showEditMenu.set(false);
  galleryStatus.set(res.message);
  if (res.ok) {
    refreshGallery(currentFolder(), searchQuery(), favoritesOnly());
  }
}

function handleViewerDelete() {
  const items = galleryItems();
  const idx = selectedIndex();
  const cur = items[idx];
  if (!cur) return;
  if (itemMediaKind(cur) === "video") {
    galleryStatus.set("视频文件请在系统文件管理器中删除");
    return;
  }

  if (pendingDeletePath() !== cur.path) {
    pendingDeletePath.set(cur.path);
    galleryStatus.set("再次点击「删除」或按 Delete 确认永久删除");
    if (deleteConfirmTimer !== undefined) {
      clearTimeout(deleteConfirmTimer);
    }
    deleteConfirmTimer = setTimeout(() => pendingDeletePath.set(null), 3000);
    return;
  }

  pendingDeletePath.set(null);
  const res = parseJson<DeleteResult>(PixWitCore.deleteImageFile(cur.path), {
    ok: false,
    message: "删除失败",
  });
  galleryStatus.set(res.message);
  if (!res.ok) return;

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
  const cur = galleryItems()[selectedIndex()];
  if (!cur || itemMediaKind(cur) !== "image") return;
  if (pinImageHandler) {
    pinImageHandler(cur.path);
    galleryStatus.set("已贴图到桌面");
  } else {
    galleryStatus.set("当前环境不支持桌面贴图");
  }
}

function toggleViewerFullscreen() {
  if (!isAvailable) return;
  const win = Window.get("gallery-viewer");
  if (!win) return;
  const isFs = win.state()?.mode === "fullScreen";
  win.setMode(isFs ? "normal" : "fullScreen");
}

function bindViewerWindowLifecycle() {
  if (!isAvailable) return;
  const win = Window.get("gallery-viewer");
  if (!win || viewerBoundWindow === win) return;
  viewerCloseUnsubscribe?.();
  viewerBoundWindow = win;
  viewerCloseUnsubscribe = win.on("close", () => {
    stopViewerVideoPlayback();
    viewerVideoRef = null;
    viewerVideoResumeSec.set(0);
    viewerVideoSeekGate = null;
    invalidateGalleryRequests();
    if (thumbPollTimer !== undefined) {
      clearTimeout(thumbPollTimer);
      thumbPollTimer = undefined;
    }
    if (deleteConfirmTimer !== undefined) {
      clearTimeout(deleteConfirmTimer);
      deleteConfirmTimer = undefined;
    }
    if (viewMode() === "editor") {
      cleanupEditorSession(true);
      viewMode.set("grid");
    }
  });
}

function closeViewerWindow() {
  stopViewerVideoPlayback();
  viewerVideoRef = null;
  invalidateGalleryRequests();
  if (viewMode() === "editor") {
    cleanupEditorSession(true);
    viewMode.set("grid");
  }
  if (thumbPollTimer !== undefined) {
    clearTimeout(thumbPollTimer);
    thumbPollTimer = undefined;
  }
  if (deleteConfirmTimer !== undefined) {
    clearTimeout(deleteConfirmTimer);
    deleteConfirmTimer = undefined;
  }
  if (isAvailable) Window.get("gallery-viewer")?.close();
}

export function ViewerWindow() {
  bindViewerWindowLifecycle();
  if (!initialized) {
    initialized = true;
    if (isAvailable) {
      setTimeout(() => refreshGallery(currentFolder(), searchQuery()), 0);
    }
  }

  const viewerPan = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      const now = Date.now();
      const dist = Math.hypot(e.locationX - lastViewerTapPos.x, e.locationY - lastViewerTapPos.y);
      if (now - lastViewerTapTs <= 320 && dist <= 12) {
        lastViewerTapTs = 0;
        if (viewerZoom() > 1.05) {
          viewerZoom.set(1.0);
          viewerOffset.set({ x: 0, y: 0 });
        } else {
          viewerZoom.set(2.0);
        }
        return;
      }
      lastViewerTapTs = now;
      lastViewerTapPos = { x: e.locationX, y: e.locationY };
      panStartOffset.set(viewerOffset());
      panStartPointer.set({ x: e.locationX, y: e.locationY });
    },
    onPanResponderMove: (e) => {
      const startOff = panStartOffset();
      const startPt = panStartPointer();
      viewerOffset.set({
        x: startOff.x + (e.locationX - startPt.x),
        y: startOff.y + (e.locationY - startPt.y),
      });
    },
  });

  const videoProgressPan = PanResponder.create({
    onStartShouldSetPanResponder: () => viewerVideoDuration() > 0 && !viewerVideoError(),
    onMoveShouldSetPanResponder: () => viewerVideoDuration() > 0 && !viewerVideoError(),
    onPanResponderGrant: (e) => {
      viewerVideoDragging = true;
      const target = seekTimeFromRatio(e.locationX, Math.max(1, viewerVideoProgressWidth()), viewerVideoDuration());
      viewerSeekTo(target, false);
    },
    onPanResponderMove: (e) => {
      const target = seekTimeFromRatio(e.locationX, Math.max(1, viewerVideoProgressWidth()), viewerVideoDuration());
      viewerSeekTo(target, false);
    },
    onPanResponderRelease: (e) => {
      const target = seekTimeFromRatio(e.locationX, Math.max(1, viewerVideoProgressWidth()), viewerVideoDuration());
      viewerVideoDragging = false;
      viewerSeekTo(target, true);
    },
    onPanResponderTerminate: () => {
      viewerVideoDragging = false;
    },
  });

  const rows = () => groupItemsIntoRows(galleryItems(), gridCols());
  const currentItem = () => galleryItems()[selectedIndex()] ?? null;
  const currentIsVideo = () => itemMediaKind(currentItem()) === "video";

  const perspectiveBox = () => {
    const item = currentItem();
    const img = viewerImage();
    const iw = item && item.width > 0 ? item.width : img?.width ?? 16;
    const ih = item && item.height > 0 ? item.height : img?.height ?? 9;
    return fitImageContainRect(perspectiveStageSize().width, perspectiveStageSize().height, iw, ih);
  };

  const perspectivePan = PanResponder.create({
    onStartShouldSetPanResponder: () => perspectiveMode(),
    onMoveShouldSetPanResponder: () => perspectiveMode(),
    onPanResponderGrant: (e) => {
      const box = perspectiveBox();
      if (box.width <= 0 || box.height <= 0) return;
      const nx = e.locationX / box.width;
      const ny = e.locationY / box.height;
      perspectiveDragIndex = findNearestCornerIndex(perspectiveCorners(), nx, ny);
      perspectiveCorners.set(movePerspectiveCorner(perspectiveCorners(), perspectiveDragIndex, nx, ny));
    },
    onPanResponderMove: (e) => {
      if (perspectiveDragIndex < 0) return;
      const box = perspectiveBox();
      if (box.width <= 0 || box.height <= 0) return;
      const nx = e.locationX / box.width;
      const ny = e.locationY / box.height;
      perspectiveCorners.set(movePerspectiveCorner(perspectiveCorners(), perspectiveDragIndex, nx, ny));
    },
    onPanResponderRelease: () => {
      perspectiveDragIndex = -1;
    },
    onPanResponderTerminate: () => {
      perspectiveDragIndex = -1;
    },
  });

  return (
    <View style={{ flex: 1 }}>
      {(() => {
        const V = getTheme();
        return (
          <View
            focusable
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
        if (k === "Escape") {
          if (viewerInsightOpen()) {
            viewerInsightOpen.set(false);
          } else if (perspectiveMode()) {
            cancelPerspectiveMode();
          } else if (viewerOcrText() !== null) {
            viewerOcrText.set(null);
          } else if (showEditMenu()) {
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
        if (perspectiveMode()) {
          if (k === "Enter") {
            applyPerspectiveMode();
          }
          return;
        }
        const cur = currentItem();
        if (cur && itemMediaKind(cur) === "video") {
          if (k === " " || k === "Space") {
            toggleViewerPlayback();
          } else if (k === "ArrowLeft") {
            viewerSeekTo(viewerVideoTime() - 1, true);
          } else if (k === "ArrowRight") {
            viewerSeekTo(viewerVideoTime() + 1, true);
          } else if (k === "PageUp") {
            stepViewerImage(-1);
          } else if (k === "PageDown") {
            stepViewerImage(1);
          } else if (k === "m" || k === "M") {
            viewerVideoMuted.set(!viewerVideoMuted());
            galleryStatus.set(viewerVideoMuted() ? "已静音 (M)" : "已恢复声音 (M)");
          } else if (k === "[" || k === "]") {
            const nextVol = stepVolume(viewerVideoVolume(), k === "[" ? -0.1 : 0.1);
            viewerVideoVolume.set(nextVol);
            if (nextVol > 0) viewerVideoMuted.set(false);
            galleryStatus.set(`音量 ${Math.round(nextVol * 100)}%`);
          } else if (k === "s" || k === "S") {
            const nextRate = nextPlaybackRate(viewerVideoRate());
            viewerVideoRate.set(nextRate);
            galleryStatus.set(`播放倍速 ${nextRate}x`);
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
        if (mod && (k === "c" || k === "C")) {
          handleViewerCopy();
        } else if (k === "ArrowLeft" || k === "a" || k === "A") {
          stepViewerImage(-1);
        } else if (k === "ArrowRight" || k === "d" || k === "D") {
          stepViewerImage(1);
        } else if (k === "ArrowUp" || k === "+" || k === "=") {
          viewerZoom.set(Math.min(8.0, Number((viewerZoom() * 1.15).toFixed(3))));
        } else if (k === "ArrowDown" || k === "-") {
          viewerZoom.set(Math.max(0.1, Number((viewerZoom() * 0.87).toFixed(3))));
        } else if (k === "0" || k === "1") {
          viewerZoom.set(1.0);
          viewerOffset.set({ x: 0, y: 0 });
        } else if (k === "r" || k === "R") {
          viewerRotation.set((viewerRotation() + 90) % 360);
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
        backgroundColor: V.bgCanvas,
        borderRadius: 12,
        borderCurve: "continuous",
        borderWidth: isDragOver() ? 2 : 1,
        borderColor: isDragOver() ? V.accentHover : V.borderCard,
        overflow: "hidden",
      }}
    >
      {/* 无边框暗色标题栏 */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 38,
          backgroundColor: V.bgBar,
          borderBottomWidth: 1,
          borderBottomColor: "rgba(255, 255, 255, 0.06)",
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
              ? `${currentItem()!.filename} · PixWit 视频编辑`
              : viewMode() === "viewer" && currentItem()
                ? `${currentItem()!.filename} · ${currentIsVideo() ? "PixWit 视频播放" : "PixWit 看图"}`
                : "PixWit · 媒体查看器与历史画廊"}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Button
            onPress={() => {
              if (isAvailable) Window.get("gallery-viewer")?.minimize();
            }}
            accessibilityLabel="最小化"
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ color: V.textSecondary, fontSize: 12 }}>─</Text>
          </Button>
          <Button
            onPress={toggleViewerFullscreen}
            accessibilityLabel="切换全屏"
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ color: V.textSecondary, fontSize: 11 }}>□</Text>
          </Button>
          <Button
            onPress={closeViewerWindow}
            accessibilityLabel="关闭查看器"
            hoverStyle={{ backgroundColor: V.dangerHover }}
            style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
          >
            <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
          </Button>
        </View>
      </View>

      {/* 顶部工具栏（编辑模式由内嵌编辑器接管） */}
      {viewMode() !== "editor" ? (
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
            accessibilityLabel="截图历史"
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
            <Text style={{ color: V.textPrimary, fontSize: 12, fontWeight: "600" }}>截图历史</Text>
          </Button>

          <Button
            onPress={handlePickFolder}
            accessibilityLabel="打开文件夹"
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
              {currentFolder() !== "" ? `文件夹: ${activeFolderLabel()}` : "打开文件夹..."}
            </Text>
          </Button>

          <Button
            onPress={handleOpenVideoPickerFromViewer}
            accessibilityLabel="打开视频"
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
            <Text style={{ color: V.textPrimary, fontSize: 12 }}>打开视频...</Text>
          </Button>

          <Button
            onPress={() => {
              const next = !favoritesOnly();
              favoritesOnly.set(next);
              refreshGallery(currentFolder(), searchQuery(), next);
            }}
            accessibilityLabel="仅看收藏"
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
            <Text style={{ color: favoritesOnly() ? "#FFFFFF" : V.violetTint, fontSize: 12 }}>
              {favoritesOnly() ? "★ 已收藏" : "☆ 收藏"}
            </Text>
          </Button>

          <Button
            onPress={() => refreshGallery(currentFolder(), searchQuery(), favoritesOnly())}
            accessibilityLabel="刷新索引"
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
            <Text style={{ color: V.textSecondary, fontSize: 12 }}>刷新</Text>
          </Button>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Input
            value={searchQuery()}
            placeholder="搜索图片 / 视频 / OCR..."
            onChange={(e) => {
              searchQuery.set(e.value);
              refreshGallery(currentFolder(), e.value);
            }}
            style={{
              width: 210,
              height: 30,
              backgroundColor: "rgba(255, 255, 255, 0.06)",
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
              {`共 ${galleryTotal()} 项`}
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
            accessibilityLabel="切换查看模式"
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{
              height: 30,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 7,
              backgroundColor: viewMode() === "viewer" ? "rgba(139, 92, 246, 0.24)" : V.bgCard,
              borderWidth: 1,
              borderColor: viewMode() === "viewer" ? V.borderViolet : V.borderHairline,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.textPrimary, fontSize: 12 }}>
              {viewMode() === "viewer" ? "返回网格" : "打开查看"}
            </Text>
          </Button>
        </View>
      </View>
      ) : null}

      {/* 主内容区：虚拟化缩略图网格 / 内嵌编辑器 / 高速媒体查看器 */}
      {viewMode() === "grid" ? (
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
                    ? "正在后台索引当前文件夹..."
                    : searchQuery().trim()
                      ? `未找到匹配「${searchQuery().trim()}」的图片或视频`
                      : "当前目录暂无图片或视频"}
                </Text>
                <Text style={{ color: V.textSecondary, fontSize: 12 }}>
                  {galleryLoading()
                    ? "目录扫描不会阻塞界面，完成后将自动显示结果"
                    : searchQuery().trim()
                      ? "请尝试更换文件名/OCR 关键词，或清空搜索框"
                      : "使用 Alt+W 截图后将自动录入 SQLite 索引，或直接拖入图片 / 视频 / 文件夹"}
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
                        accessibilityLabel={`查看 ${cell.item.filename}`}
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
                                    backgroundColor: "rgba(0, 0, 0, 0.64)",
                                  }}
                                >
                                  <Text style={{ color: V.violetTint, fontSize: 9, marginLeft: 1 }}>▶</Text>
                                  <Text style={{ color: V.textPrimary, fontSize: 10, fontWeight: "600" }}>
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
                                      backgroundColor: "rgba(0, 0, 0, 0.64)",
                                    }}
                                  >
                                    <Text
                                      style={{
                                        color: V.textPrimary,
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
                                  {thumbFailed() ? `${extLabel} · 暂无封面` : "正在生成封面..."}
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
                              {thumbFailed() ? "缩略图不可用" : "生成缩略图..."}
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
      ) : viewMode() === "editor" ? (
        <MediaEditorPanel />
      ) : (
        <View style={{ flex: 1, backgroundColor: "#0B0A12", overflow: "hidden" }}>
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
                <View style={{ width: 420, maxWidth: "88%", alignItems: "center", gap: 10, padding: 18 }}>
                  <Text style={{ color: "#FDA4AF", fontSize: 15, fontWeight: "600" }}>视频播放失败</Text>
                  <Text style={{ color: V.textSecondary, fontSize: 12, textAlign: "center" }}>
                    {viewerVideoError()}
                  </Text>
                  <Text style={{ color: V.textMuted, fontSize: 11, textAlign: "center" }}>
                    该格式可能需要系统解码器；可尝试用系统播放器打开，或进入内置编辑器用 FFmpeg 异步解析与导出。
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
                      <Text style={{ color: V.textPrimary, fontSize: 12 }}>重试</Text>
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
                      <Text style={{ color: V.textPrimary, fontSize: 12 }}>用系统播放器打开</Text>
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
                      <Text style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "600" }}>进入编辑</Text>
                    </Button>
                  </View>
                </View>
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
                  }}
                  onLoad={handleViewerVideoLoad}
                  onProgress={handleViewerVideoProgress}
                  onError={handleViewerVideoError}
                  onEnd={handleViewerVideoEnd}
                  onBuffer={handleViewerVideoBuffer}
                />
              )}
              {!viewerVideoError() && !viewerVideoLoaded() ? (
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
                    backgroundColor: "rgba(0, 0, 0, 0.62)",
                  }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 12 }}>正在加载视频...</Text>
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
                    backgroundColor: "rgba(0, 0, 0, 0.66)",
                  }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 11 }}>缓冲中...</Text>
                </View>
              ) : null}
            </View>
          ) : (
          <View
            {...viewerPan.panHandlers}
            onWheel={(e) => {
              if (perspectiveMode()) return;
              const factor = e.delta.y < 0 ? 1.12 : 0.89;
              const next = Math.max(0.1, Math.min(8.0, Number((viewerZoom() * factor).toFixed(3))));
              viewerZoom.set(next);
            }}
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              cursor: perspectiveMode() ? "crosshair" : "grab",
            }}
          >
            {perspectiveMode() ? (
              <View
                onLayout={(e) => {
                  const w = e.bounds.size.width;
                  const h = e.bounds.size.height;
                  if (w > 10 && h > 10) perspectiveStageSize.set({ width: w, height: h });
                }}
                style={{ flex: 1, width: "100%", height: "100%", position: "relative", overflow: "hidden" }}
              >
                {(() => {
                  const img = viewerImage();
                  if (!img?.ok || !img.dataUrl) {
                    return (
                      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
                        <Text style={{ color: V.textSecondary, fontSize: 13 }}>{img?.error ?? "正在加载图像..."}</Text>
                      </View>
                    );
                  }
                  const box = perspectiveBox();
                  return (
                    <>
                      <Image
                        src={img.dataUrl}
                        style={{
                          position: "absolute",
                          left: box.left,
                          top: box.top,
                          width: box.width,
                          height: box.height,
                          objectFit: "contain",
                        }}
                      />
                      <View
                        {...perspectivePan.panHandlers}
                        style={{
                          position: "absolute",
                          left: box.left,
                          top: box.top,
                          width: box.width,
                          height: box.height,
                          borderWidth: 1,
                          borderColor: V.violetTint,
                          cursor: "crosshair",
                        }}
                      >
                        {perspectiveCorners().map((pt, idx) => (
                          <View
                            style={{
                              position: "absolute",
                              left: Math.round(pt.x * box.width) - 11,
                              top: Math.round(pt.y * box.height) - 11,
                              width: 22,
                              height: 22,
                              borderRadius: 11,
                              backgroundColor: perspectiveDragIndex === idx ? V.accentSolid : V.bgElevated,
                              borderWidth: 2,
                              borderColor: "#FFFFFF",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: perspectiveDragIndex === idx ? "#FFFFFF" : V.violetTint, fontSize: 8, fontWeight: "700" }}>
                              {["TL", "TR", "BR", "BL"][idx]}
                            </Text>
                          </View>
                        ))}
                      </View>
                      <View
                        style={{ position: "absolute", top: 14, left: 0, right: 0, alignItems: "center", pointerEvents: "none" }}
                      >
                        <View style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, borderRadius: 8, backgroundColor: "rgba(0,0,0,0.72)" }}>
                          <Text style={{ color: "#FFFFFF", fontSize: 11.5 }}>
                            透视校正：拖动四角到目标边缘（TL→TR→BR→BL）· Enter 应用 · Esc 取消
                          </Text>
                        </View>
                      </View>
                      <View style={{ position: "absolute", bottom: 74, left: 0, right: 0, alignItems: "center" }}>
                        <View style={{ height: 36, paddingLeft: 10, paddingRight: 10, borderRadius: 9, backgroundColor: V.bgElevated, borderWidth: 1, borderColor: V.borderViolet, flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Button
                            onPress={resetPerspectiveCorners}
                            hoverStyle={{ backgroundColor: V.ghostHover }}
                            style={{ height: 26, paddingLeft: 9, paddingRight: 9, borderRadius: 6, backgroundColor: V.bgCard, justifyContent: "center" }}
                          >
                            <Text style={{ color: V.textPrimary, fontSize: 11 }}>重置四角</Text>
                          </Button>
                          <Button
                            onPress={cancelPerspectiveMode}
                            hoverStyle={{ backgroundColor: V.ghostHover }}
                            style={{ height: 26, paddingLeft: 9, paddingRight: 9, borderRadius: 6, backgroundColor: V.bgCard, justifyContent: "center" }}
                          >
                            <Text style={{ color: V.textSecondary, fontSize: 11 }}>取消 (Esc)</Text>
                          </Button>
                          <Button
                            onPress={applyPerspectiveMode}
                            hoverStyle={{ backgroundColor: V.accentHover }}
                            style={{ height: 26, paddingLeft: 12, paddingRight: 12, borderRadius: 6, backgroundColor: V.accentSolid, justifyContent: "center" }}
                          >
                            <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>应用校正 (Enter)</Text>
                          </Button>
                        </View>
                      </View>
                    </>
                  );
                })()}
              </View>
            ) : viewerImage()?.ok && viewerImage()?.dataUrl ? (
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
                }}
              >
                <Image
                  src={viewerImage()?.dataUrl ?? ""}
                  style={{ width: "92%", height: "86%", objectFit: "contain" }}
                />
              </View>
            ) : (
              <Text style={{ color: V.textSecondary, fontSize: 13 }}>
                {viewerImage()?.error ?? "正在加载图像..."}
              </Text>
            )}
          </View>
          )}

          {/* 图像 EXIF / 元信息 HUD 浮层（快捷键 I） */}
          {showInfoHud() && currentItem() ? (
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
                  {currentIsVideo() ? "视频信息 (I)" : "图片信息 (I)"}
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
                  ? `尺寸：${currentItem()!.width > 0 ? `${currentItem()!.width} × ${currentItem()!.height}` : "解析中"} · 时长 ${formatPlaybackTime(viewerVideoDuration())}`
                  : `尺寸：${currentItem()!.width} × ${currentItem()!.height} (${((currentItem()!.width * currentItem()!.height) / 1_000_000).toFixed(2)} MP)`}
              </Text>
              <Text style={{ color: V.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {currentIsVideo()
                  ? `体积：${formatSizeKb(currentItem()!.fileSize)} · 当前 ${formatPlaybackTime(viewerVideoTime())} · 倍速 ${viewerVideoRate()}x · 音量 ${viewerVideoMuted() ? "静音" : `${Math.round(viewerVideoVolume() * 100)}%`}`
                  : `体积：${formatSizeKb(currentItem()!.fileSize)} · 缩放 ${Math.round(viewerZoom() * 100)}% · 旋转 ${viewerRotation()}°`}
              </Text>
              <Text
                style={{
                  color: "#71717A",
                  fontSize: 10.5,
                  numberOfLines: 1,
                  textOverflow: "ellipsis-middle",
                }}
              >
                {currentItem()!.path}
              </Text>
              <Text style={{ color: "#71717A", fontSize: 10.5 }}>
                {currentIsVideo()
                  ? "快捷键：Space 播放/暂停 · ←/→ 跳转 1s · PageUp/PageDown 切项 · M 静音 · E 编辑 · F 全屏"
                  : "快捷键：←/→ 切图 · 双击/滚轮缩放 · P 贴图 · R 旋转 · F 全屏"}
              </Text>
            </View>
          ) : null}

          {/* OCR 识字结果浮层 */}
          {!currentIsVideo() && viewerOcrText() !== null ? (
            <View
              style={{
                position: "absolute",
                top: 18,
                right: 18,
                width: 360,
                maxHeight: 390,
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
                <Text style={{ color: V.violetTint, fontSize: 12, fontWeight: "600" }}>
                  {`离线 OCR 结果 · ${viewerOcrElapsed().toFixed(0)}ms`}
                </Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <Button
                    onPress={handleCopyViewerOcr}
                    hoverStyle={{ backgroundColor: V.accentHover }}
                    style={{
                      height: 22,
                      paddingLeft: 8,
                      paddingRight: 8,
                      borderRadius: 5,
                      backgroundColor: V.accentSolid,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>
                      {viewerOcrView() === "markdown" ? "复制 Markdown" : "复制文字"}
                    </Text>
                  </Button>
                  <Button
                    onPress={() => {
                      viewerOcrText.set(null);
                    }}
                    hoverStyle={{ backgroundColor: V.ghostHover }}
                    style={{ width: 22, height: 22, borderRadius: 5, alignItems: "center", justifyContent: "center" }}
                  >
                    <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
                  </Button>
                </View>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {(["markdown", "text"] as const).map((mode) => {
                  const active = viewerOcrView() === mode;
                  return (
                    <Button
                      onPress={() => viewerOcrView.set(mode)}
                      hoverStyle={{ backgroundColor: active ? V.accentHover : V.ghostHover }}
                      style={{
                        height: 24,
                        paddingLeft: 9,
                        paddingRight: 9,
                        borderRadius: 5,
                        backgroundColor: active ? V.accentSoft : V.bgCard,
                        borderWidth: 1,
                        borderColor: active ? V.borderViolet : V.borderHairline,
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: active ? V.violetTint : V.textSecondary, fontSize: 10.5, fontWeight: active ? "600" : "500" }}>
                        {mode === "markdown" ? "Markdown" : "纯文本"}
                      </Text>
                    </Button>
                  );
                })}
                <View style={{ flex: 1 }} />
                <Button
                  onPress={handleExportViewerOcrMarkdown}
                  hoverStyle={{ backgroundColor: V.accentHover }}
                  style={{
                    height: 24,
                    paddingLeft: 9,
                    paddingRight: 9,
                    borderRadius: 5,
                    backgroundColor: V.accentSolid,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: "#FFFFFF", fontSize: 10.5, fontWeight: "600" }}>导出 .md</Text>
                </Button>
              </View>
              <Scroll style={{ maxHeight: 280 }}>
                <Text style={{ color: V.textPrimary, fontSize: 12 }}>
                  {viewerOcrView() === "markdown" ? (viewerOcrMarkdown() || viewerOcrText() || "") : (viewerOcrText() || "")}
                </Text>
              </Scroll>
            </View>
          ) : null}

          {/* 本地离线图像解读浮层 */}
          {!currentIsVideo() && viewerInsightOpen() ? (
            <View
              style={{
                position: "absolute",
                top: 18,
                right: 18,
                width: 360,
                maxHeight: 390,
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
                <Text style={{ color: V.violetTint, fontSize: 12, fontWeight: "600" }}>本地离线图像解读</Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <Button
                    onPress={() => {
                      if (PixWitCore.copyText(viewerInsightMarkdown())) {
                        galleryStatus.set("已复制本地解读 Markdown");
                      }
                    }}
                    hoverStyle={{ backgroundColor: V.accentHover }}
                    style={{ height: 22, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.accentSolid, justifyContent: "center" }}
                  >
                    <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>复制解读</Text>
                  </Button>
                  <Button
                    onPress={() => viewerInsightOpen.set(false)}
                    hoverStyle={{ backgroundColor: V.ghostHover }}
                    style={{ width: 22, height: 22, borderRadius: 5, alignItems: "center", justifyContent: "center" }}
                  >
                    <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
                  </Button>
                </View>
              </View>
              {viewerInsightSummary() ? (
                <Text style={{ color: V.textSecondary, fontSize: 11 }}>{viewerInsightSummary()}</Text>
              ) : null}
              <Scroll style={{ maxHeight: 280 }}>
                <Text style={{ color: V.textPrimary, fontSize: 12 }}>{viewerInsightMarkdown()}</Text>
              </Scroll>
            </View>
          ) : null}

          {/* 图片后期工具（透视校正 / 系统打印 / 本地解读） */}
          {!currentIsVideo() && showEditMenu() && currentItem() ? (
            <View style={{ position: "absolute", bottom: 106, left: 0, right: 0, alignItems: "center" }}>
              <View
                style={{
                  height: 36,
                  backgroundColor: V.bgElevated,
                  borderRadius: 9,
                  borderWidth: 1,
                  borderColor: V.borderViolet,
                  paddingLeft: 10,
                  paddingRight: 10,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  boxShadow: [{ x: 0, y: 8, blur: 22, color: "rgba(0, 0, 0, 0.55)" }],
                }}
              >
                <Text style={{ color: V.textMuted, fontSize: 10.5 }}>后期:</Text>
                <Button
                  onPress={enterPerspectiveMode}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>透视校正</Text>
                </Button>
                <Button
                  onPress={() => {
                    showEditMenu.set(false);
                    handlePrintViewerImage();
                  }}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>打印</Text>
                </Button>
                <Button
                  onPress={() => {
                    showEditMenu.set(false);
                    handleAnalyzeImageLocally();
                  }}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>本地解读</Text>
                </Button>
              </View>
            </View>
          ) : null}

          {/* 底部快编栏（调尺寸压缩 + 快速裁剪） */}
          {!currentIsVideo() && showEditMenu() && currentItem() ? (
            <View style={{ position: "absolute", bottom: 64, left: 0, right: 0, alignItems: "center" }}>
              <View
                style={{
                  height: 36,
                  backgroundColor: V.bgElevated,
                  borderRadius: 9,
                  borderWidth: 1,
                  borderColor: V.borderViolet,
                  paddingLeft: 10,
                  paddingRight: 10,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  boxShadow: [{ x: 0, y: 8, blur: 22, color: "rgba(0, 0, 0, 0.55)" }],
                }}
              >
                <Text style={{ color: V.textMuted, fontSize: 10.5 }}>调尺寸压缩:</Text>
                {[1920, 1280, 800].map((mw) => (
                  <Button
                    onPress={() => handleResizeCompress(mw)}
                    hoverStyle={{ backgroundColor: V.ghostHover }}
                    style={{ height: 24, paddingLeft: 7, paddingRight: 7, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                  >
                    <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>{`${mw}px`}</Text>
                  </Button>
                ))}
                <View style={{ width: 1, height: 14, backgroundColor: "rgba(255, 255, 255, 0.14)" }} />
                <Text style={{ color: V.textMuted, fontSize: 10.5 }}>快速裁剪:</Text>
                <Button
                  onPress={() => handleQuickCrop(0.0, 0.21875, 1.0, 0.5625)}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 7, paddingRight: 7, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>16:9</Text>
                </Button>
                <Button
                  onPress={() => handleQuickCrop(0.15, 0.15, 0.7, 0.7)}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 7, paddingRight: 7, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>居中 70%</Text>
                </Button>
                <Button
                  onPress={() => handleQuickCrop(0.05, 0.05, 0.9, 0.9)}
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 24, paddingLeft: 7, paddingRight: 7, borderRadius: 5, backgroundColor: V.bgCard, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 10.5 }}>去黑边</Text>
                </Button>
              </View>
            </View>
          ) : null}

          {/* 底部悬浮 HUD 控制条（视频播放 / 图片查看） */}
          <View style={{ position: "absolute", bottom: 16, left: 0, right: 0, alignItems: "center" }}>
            {currentIsVideo() ? (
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
                  tooltip="上一项 (PageUp)"
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 11 }}>上一项</Text>
                </Button>
                <Button
                  onPress={toggleViewerPlayback}
                  tooltip="播放 / 暂停 (Space)"
                  disabled={!viewerVideoLoaded() || !!viewerVideoError()}
                  hoverStyle={{ backgroundColor: V.accentHover }}
                  style={{
                    height: 28,
                    minWidth: 52,
                    paddingLeft: 9,
                    paddingRight: 9,
                    borderRadius: 6,
                    backgroundColor: !viewerVideoLoaded() || viewerVideoError() ? V.bgCard : V.accentSolid,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>
                    {viewerPlaying() ? "暂停" : "播放"}
                  </Text>
                </Button>
                <Button
                  onPress={() => stepViewerImage(1)}
                  tooltip="下一项 (PageDown)"
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 11 }}>下一项</Text>
                </Button>

                <View style={{ width: 1, height: 16, backgroundColor: "rgba(255, 255, 255, 0.14)" }} />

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
                {(() => {
                  const fraction = playheadFraction(viewerVideoTime(), viewerVideoDuration());
                  const trackWidth = Math.max(1, viewerVideoProgressWidth());
                  const fillWidth = Math.round(fraction * trackWidth);
                  return (
                    <View
                      onLayout={(e) => {
                        const w = e.bounds.size.width;
                        if (w > 40) viewerVideoProgressWidth.set(w);
                      }}
                      {...videoProgressPan.panHandlers}
                      style={{
                        width: 150,
                        height: 22,
                        justifyContent: "center",
                        cursor: "pointer",
                        // NSH reports locationX relative to the hit target; keep visuals out of hit testing.
                        pointerEvents: "box-only",
                      }}
                    >
                      <View
                        style={{
                          height: 4,
                          borderRadius: 2,
                          backgroundColor: "rgba(255, 255, 255, 0.16)",
                          overflow: "hidden",
                        }}
                      >
                        <View style={{ width: fillWidth, height: 4, backgroundColor: V.violetTint }} />
                      </View>
                      <View
                        style={{
                          position: "absolute",
                          left: fillWidth - 5,
                          width: 10,
                          height: 10,
                          borderRadius: 5,
                          backgroundColor: "#FFFFFF",
                        }}
                      />
                    </View>
                  );
                })()}

                <Button
                  onPress={() => viewerVideoRate.set(nextPlaybackRate(viewerVideoRate()))}
                  tooltip="切换播放倍速 (S)"
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
                >
                  <Text style={{ color: V.violetTint, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                    {`${viewerVideoRate()}x`}
                  </Text>
                </Button>
                <Button
                  onPress={() => viewerVideoMuted.set(!viewerVideoMuted())}
                  tooltip="静音切换 (M)"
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
                  <Text style={{ color: viewerVideoMuted() ? "#FDA4AF" : V.textPrimary, fontSize: 11 }}>
                    {viewerVideoMuted() ? "静音" : "有声"}
                  </Text>
                </Button>

                <View style={{ width: 1, height: 16, backgroundColor: "rgba(255, 255, 255, 0.14)" }} />

                <Button
                  onPress={handleEnterViewerEditor}
                  tooltip="进入视频剪辑与导出 (E)"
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
                  <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>编辑</Text>
                </Button>
                <Button
                  onPress={handleViewerReveal}
                  tooltip="在文件管理器中定位"
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
                >
                  <Text style={{ color: V.textPrimary, fontSize: 11 }}>定位</Text>
                </Button>
                <Button
                  onPress={() => showInfoHud.set(!showInfoHud())}
                  tooltip="切换信息面板 (I)"
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{
                    height: 28,
                    paddingLeft: 7,
                    paddingRight: 7,
                    borderRadius: 6,
                    backgroundColor: showInfoHud() ? "rgba(139, 92, 246, 0.22)" : "transparent",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: showInfoHud() ? V.violetTint : V.textPrimary, fontSize: 11 }}>信息</Text>
                </Button>
                <Button
                  onPress={handleLeaveViewerToList}
                  tooltip="返回媒体网格 (Esc)"
                  hoverStyle={{ backgroundColor: V.ghostHover }}
                  style={{ width: 28, height: 28, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
                >
                  <Image src={closeIcon} style={{ width: 12, height: 12, tintColor: V.textSecondary }} />
                </Button>
              </View>
            ) : (
            <View
              style={{
                height: 40,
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
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 12 }}>上一张</Text>
              </Button>
              <Button
                onPress={() => stepViewerImage(1)}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 12 }}>下一张</Text>
              </Button>

              <View style={{ width: 1, height: 16, backgroundColor: "rgba(255, 255, 255, 0.14)" }} />

              <Button
                onPress={() => {
                  viewerZoom.set(1.0);
                  viewerOffset.set({ x: 0, y: 0 });
                }}
                tooltip="重置适应窗口 (0)"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 11 }}>适应</Text>
              </Button>
              <Button
                onPress={() => {
                  viewerZoom.set(viewerZoom() >= 1.9 ? 1.0 : 2.0);
                  if (viewerZoom() === 1.0) viewerOffset.set({ x: 0, y: 0 });
                }}
                tooltip="点击切换 100% / 200% 细节放大"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                  {`${Math.round(viewerZoom() * 100)}%`}
                </Text>
              </Button>
              <Button
                onPress={() => viewerRotation.set((viewerRotation() + 90) % 360)}
                tooltip="顺时针旋转 90° (R)"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 4 }}
              >
                <Text style={{ color: V.violetTint, fontSize: 13, fontWeight: "700" }}>↻</Text>
                <Text style={{ color: V.textPrimary, fontSize: 11 }}>旋转</Text>
              </Button>

              <View style={{ width: 1, height: 16, backgroundColor: "rgba(255, 255, 255, 0.14)" }} />

              <Button
                onPress={handleViewerPin}
                tooltip="贴图到桌面 (P)"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, flexDirection: "row", alignItems: "center", gap: 4 }}
              >
                <Image src={pinIcon} style={{ width: 12, height: 12, tintColor: V.textPrimary }} />
                <Text style={{ color: V.textPrimary, fontSize: 11 }}>贴图</Text>
              </Button>
              <Button
                onPress={() => showInfoHud.set(!showInfoHud())}
                tooltip="切换信息面板 (I)"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{
                  height: 26,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 6,
                  backgroundColor: showInfoHud() ? "rgba(139, 92, 246, 0.22)" : "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: showInfoHud() ? V.violetTint : V.textPrimary, fontSize: 11 }}>信息</Text>
              </Button>
              <Button
                onPress={handleToggleFavorite}
                tooltip="收藏 / 取消收藏"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: currentItem()?.favorite ? "#FBBF24" : V.textSecondary, fontSize: 12 }}>
                  {currentItem()?.favorite ? "★" : "☆"}
                </Text>
              </Button>
              <Button
                onPress={() => handleExportFormat("jpg")}
                tooltip="同目录导出 JPG"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 6, paddingRight: 6, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>JPG</Text>
              </Button>
              <Button
                onPress={() => handleExportFormat("webp")}
                tooltip="同目录导出 WebP"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 6, paddingRight: 6, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>WebP</Text>
              </Button>
              <Button
                onPress={() => handleExportFormat("ico")}
                tooltip="同目录导出 ICO 图标"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 6, paddingRight: 6, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>ICO</Text>
              </Button>
              <Button
                onPress={() => handleExportFormat("pdf")}
                tooltip="同目录导出单页 PDF"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 6, paddingRight: 6, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>PDF</Text>
              </Button>
              <Button
                onPress={() => showEditMenu.set(!showEditMenu())}
                tooltip="压缩调尺寸与快速裁剪"
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{
                  height: 26,
                  paddingLeft: 7,
                  paddingRight: 7,
                  borderRadius: 6,
                  backgroundColor: showEditMenu() ? V.accentSoft : "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: showEditMenu() ? V.violetTint : V.textPrimary, fontSize: 10.5 }}>快编</Text>
              </Button>
              <Button
                onPress={handleViewerOcr}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.violetTint, fontSize: 11, fontWeight: "600" }}>OCR</Text>
              </Button>
              <Button
                onPress={handleViewerCopy}
                hoverStyle={{ backgroundColor: V.accentHover }}
                style={{
                  height: 26,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 6,
                  backgroundColor: V.accentSolid,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <Image src={copyIcon} style={{ width: 12, height: 12, tintColor: "#FFFFFF" }} />
                <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>复制</Text>
              </Button>
              <Button
                onPress={handleViewerReveal}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 11 }}>定位</Text>
              </Button>
              <Button
                onPress={handleViewerDelete}
                hoverStyle={{ backgroundColor: V.dangerHover }}
                style={{
                  height: 26,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 6,
                  backgroundColor:
                    currentItem() && pendingDeletePath() === currentItem()!.path ? "rgba(244, 63, 94, 0.30)" : "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: "#FDA4AF", fontSize: 11, fontWeight: "600" }}>
                  {currentItem() && pendingDeletePath() === currentItem()!.path ? "确认删除?" : "删除"}
                </Text>
              </Button>

              <View style={{ width: 1, height: 16, backgroundColor: "rgba(255, 255, 255, 0.14)" }} />

              <Button
                onPress={() => viewMode.set("grid")}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
              >
                <Image src={closeIcon} style={{ width: 12, height: 12, tintColor: V.textSecondary }} />
              </Button>
            </View>
            )}
          </View>
        </View>
      )}

      {/* 底部状态条 */}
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
            ? `视频编辑模式 · ${currentItem()?.filename ?? ""} · Esc 或「返回查看」退出`
            : currentItem()
              ? currentIsVideo()
                ? `${currentItem()!.filename} · ${currentItem()!.width > 0 ? `${currentItem()!.width}×${currentItem()!.height} · ` : ""}${viewerVideoDuration() > 0 ? `${formatPlaybackTime(viewerVideoDuration())} · ` : ""}${formatSizeKb(currentItem()!.fileSize)} · 第 ${selectedIndex() + 1}/${galleryItems().length} 项`
                : `${currentItem()!.filename} · ${currentItem()!.width}×${currentItem()!.height} · ${formatSizeKb(currentItem()!.fileSize)} · 第 ${selectedIndex() + 1}/${galleryItems().length} 项`
              : "点击缩略图进入高速查看 · 视频原生播放 · 图片 60fps 预取"}
        </Text>
        <Text style={{ color: V.violetTint, fontSize: 11 }}>{galleryStatus()}</Text>
      </View>
    </View>
        );
      })()}
    </View>
  );
}
