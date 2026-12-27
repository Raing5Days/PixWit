export interface MediaPathItem {
  path: string;
}

export interface GallerySelectionResolution {
  index: number;
  matched: boolean;
}

export interface ViewerImageSnapshot {
  path?: string;
  ok?: boolean;
  dataUrl?: string;
}

export interface ViewerOcrResultGate {
  activeRequestId: number;
  responseRequestId: number;
  requestPath: string;
  displayedPath?: string | null;
  selectedPath?: string | null;
}

export function normalizeMediaPathKey(path: string | null | undefined): string {
  return (path ?? "").trim().replace(/\//g, "\\").toLowerCase();
}

export function findMediaIndexByPath(
  items: ReadonlyArray<MediaPathItem>,
  path: string | null | undefined,
): number {
  const key = normalizeMediaPathKey(path);
  if (!key) return -1;
  return items.findIndex((item) => normalizeMediaPathKey(item.path) === key);
}

/**
 * Gallery refreshes can prepend/reorder items (new captures or exported
 * files). Selection must follow the media path the viewer is showing rather
 * than keeping a stale numeric index that now points at another file.
 */
export function resolveGallerySelectionAfterUpdate(
  items: ReadonlyArray<MediaPathItem>,
  preferredPath: string | null | undefined,
  fallbackIndex: number,
): GallerySelectionResolution {
  if (items.length === 0) return { index: 0, matched: false };
  const found = findMediaIndexByPath(items, preferredPath);
  if (found >= 0) return { index: found, matched: true };
  const rawFallback = Number.isFinite(fallbackIndex) ? Math.floor(fallbackIndex) : 0;
  return {
    index: Math.max(0, Math.min(items.length - 1, rawFallback)),
    matched: false,
  };
}

/**
 * OCR must only start for the image currently rendered in the viewer and only
 * when it is also the selected gallery item. Returns the authoritative path
 * snapshot, or null when the view and metadata have drifted apart.
 */
export function resolveViewerOcrTargetPath(params: {
  currentItemPath?: string | null;
  currentItemKind?: "image" | "video" | null;
  displayedImage?: ViewerImageSnapshot | null;
}): string | null {
  const itemPath = (params.currentItemPath ?? "").trim();
  if (!itemPath || params.currentItemKind !== "image") return null;
  const shown = params.displayedImage;
  const shownPath = (shown?.path ?? "").trim();
  if (!shown?.ok || !shown.dataUrl || !shownPath) return null;
  return normalizeMediaPathKey(shownPath) === normalizeMediaPathKey(itemPath) ? itemPath : null;
}

/**
 * Drops stale OCR responses when the request id, currently displayed image,
 * or selected gallery item no longer match the session that started the OCR.
 */
export function canApplyViewerOcrResult(gate: ViewerOcrResultGate): boolean {
  if (!(gate.activeRequestId > 0) || gate.responseRequestId !== gate.activeRequestId) {
    return false;
  }
  const requestKey = normalizeMediaPathKey(gate.requestPath);
  if (!requestKey) return false;
  return normalizeMediaPathKey(gate.displayedPath) === requestKey
    && normalizeMediaPathKey(gate.selectedPath) === requestKey;
}

export function canExportViewerOcrSession(params: {
  sessionPath: string;
  displayedPath?: string | null;
  selectedPath?: string | null;
}): boolean {
  const sessionKey = normalizeMediaPathKey(params.sessionPath);
  if (!sessionKey) return false;
  return normalizeMediaPathKey(params.displayedPath) === sessionKey
    && normalizeMediaPathKey(params.selectedPath) === sessionKey;
}

export function canApplyViewerEditResult(gate: ViewerOcrResultGate & {
  isViewingImage: boolean;
  editId: number;
  currentEditId?: number | null;
}): boolean {
  if (!gate.isViewingImage || gate.editId <= 0 || gate.currentEditId !== gate.editId) return false;
  if (gate.activeRequestId <= 0 || gate.activeRequestId !== gate.responseRequestId) return false;
  const key = normalizeMediaPathKey(gate.requestPath);
  return Boolean(key) && normalizeMediaPathKey(gate.displayedPath) === key
    && normalizeMediaPathKey(gate.selectedPath) === key;
}

export interface Point2D {
  x: number;
  y: number;
}

/**
 * Computes the compensated pan offset so wheel zooming stays anchored under the pointer.
 * Resets to (0, 0) when zooming back down to fit (<= 1.0x).
 */
export function computePointerCenteredZoomOffset(params: {
  currentZoom: number;
  nextZoom: number;
  currentOffset: Point2D;
  pointerX: number;
  pointerY: number;
  stageWidth: number;
  stageHeight: number;
}): Point2D {
  const { currentZoom, nextZoom, currentOffset, pointerX, pointerY, stageWidth, stageHeight } = params;
  if (!Number.isFinite(nextZoom) || nextZoom <= 1.001) {
    return { x: 0, y: 0 };
  }
  if (
    !Number.isFinite(currentZoom)
    || currentZoom <= 0
    || !Number.isFinite(stageWidth)
    || !Number.isFinite(stageHeight)
    || stageWidth <= 0
    || stageHeight <= 0
    || !Number.isFinite(pointerX)
    || !Number.isFinite(pointerY)
  ) {
    return { x: currentOffset.x, y: currentOffset.y };
  }
  const ratio = nextZoom / currentZoom;
  const dx = pointerX - stageWidth / 2;
  const dy = pointerY - stageHeight / 2;
  return {
    x: Math.round((dx - ratio * (dx - currentOffset.x)) * 100) / 100,
    y: Math.round((dy - ratio * (dy - currentOffset.y)) * 100) / 100,
  };
}

/**
 * Direction-aware neighbor prefetch order: prioritizes two steps ahead in the
 * current browsing direction, plus one step behind for quick backtracking.
 */
export function computePrefetchOffsets(direction: 1 | -1): [number, number, number] {
  return direction < 0 ? [-1, -2, 1] : [1, 2, -1];
}

export function shouldCaptureViewerNavKeys(params: {
  viewMode: string;
  gifEditorOpen: boolean;
  searchFocused: boolean;
}): boolean {
  return params.viewMode === "viewer" && !params.gifEditorOpen && !params.searchFocused;
}

export function resolveViewerImageNavStep(params: {
  key: string;
  viewMode: string;
  isVideo: boolean;
  gifEditorOpen: boolean;
  searchFocused: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): -1 | 1 | 0 {
  if (
    params.viewMode !== "viewer"
    || params.isVideo
    || params.gifEditorOpen
    || params.searchFocused
    || params.ctrlKey
    || params.altKey
    || params.metaKey
  ) {
    return 0;
  }
  const key = params.key.toLowerCase();
  if (key === "arrowleft" || key === "left" || key === "a") return -1;
  if (key === "arrowright" || key === "right" || key === "d") return 1;
  return 0;
}
