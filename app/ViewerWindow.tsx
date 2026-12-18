import { Image, List, PanResponder, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { isAvailable, Window } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

import closeIcon from "./assets/icons/close.svg";
import copyIcon from "./assets/icons/copy.svg";
import pinIcon from "./assets/icons/pin.svg";
import { openFolderPicker } from "./FolderPickerWindow";
import { extractImagePathFromArgs } from "./selectionGeometry";
import { getTheme } from "./theme";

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
}

interface GalleryListResult {
  ok: boolean;
  total: number;
  folder: string;
  items: GalleryItem[];
  elapsedMs: number;
  error?: string | null;
}

interface ThumbBatchResult {
  ready: Record<string, string>;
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
const viewMode = signal<"grid" | "viewer">("grid");

const thumbUrlMap = signal<Record<string, string>>({});
const gridCols = signal<number>(4);
const selectedIndex = signal<number>(0);
const viewerImage = signal<ViewerLoadResult | null>(null);
const viewerZoom = signal<number>(1.0);
const viewerOffset = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const viewerRotation = signal<number>(0);
const viewerOcrText = signal<string | null>(null);
const viewerOcrElapsed = signal<number>(0);
const showInfoHud = signal<boolean>(false);
const showEditMenu = signal<boolean>(false);
const isDragOver = signal<boolean>(false);
const pendingDeletePath = signal<string | null>(null);

const panStartOffset = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const panStartPointer = signal<{ x: number; y: number }>({ x: 0, y: 0 });

let initialized = false;
let thumbPollTimer: number | undefined;
let deleteConfirmTimer: number | undefined;
let lastViewerTapTs = 0;
let lastViewerTapPos = { x: 0, y: 0 };
let pinImageHandler: ((path: string) => void) | null = null;

export function setPinImageHandler(handler: (path: string) => void) {
  pinImageHandler = handler;
}

function normalizePathKey(p: string): string {
  return p.trim().replace(/\//g, "\\").toLowerCase();
}

export function computeGridColumns(viewportWidth: number): number {
  if (viewportWidth <= 0) return 4;
  return Math.max(2, Math.min(6, Math.floor((viewportWidth - 28 + 12) / 240)));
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

function scheduleThumbPolling() {
  if (thumbPollTimer !== undefined) {
    return;
  }
  const tick = () => {
    thumbPollTimer = undefined;
    const polled = parseJson<ThumbBatchResult>(PixWitCore.pollReadyThumbnails(), {
      ready: {},
      queued: 0,
      pending: 0,
    });
    if (Object.keys(polled.ready).length > 0) {
      thumbUrlMap.update((prev) => ({ ...prev, ...polled.ready }));
    }
    if (polled.pending > 0) {
      thumbPollTimer = setTimeout(tick, 32);
    }
  };
  thumbPollTimer = setTimeout(tick, 32);
}

function requestThumbnailsAsync(paths: string[]) {
  const map = thumbUrlMap();
  const missing = paths.filter((p) => p && !map[p]);
  if (missing.length === 0) return;

  const res = parseJson<ThumbBatchResult>(PixWitCore.requestThumbnails(JSON.stringify(missing), 260), {
    ready: {},
    queued: 0,
    pending: 0,
  });
  if (Object.keys(res.ready).length > 0) {
    thumbUrlMap.update((prev) => ({ ...prev, ...res.ready }));
  }
  if (res.pending > 0) {
    scheduleThumbPolling();
  }
}

export function refreshGallery(
  folder = currentFolder(),
  query = searchQuery(),
  favOnly = favoritesOnly(),
) {
  const res = parseJson<GalleryListResult>(
    PixWitCore.queryGalleryFavorites(folder, query, favOnly, 400, 0),
    {
      ok: false,
      total: 0,
      folder,
      items: [],
      elapsedMs: 0,
      error: "读取画廊索引失败",
    },
  );
  if (!res.ok) {
    galleryStatus.set(res.error ?? "读取画廊失败");
    return;
  }
  galleryItems.set(res.items);
  galleryTotal.set(res.total);
  galleryStatus.set(`SQLite 索引耗时 ${res.elapsedMs.toFixed(1)} ms`);

  if (res.items.length > 0) {
    requestThumbnailsAsync(res.items.slice(0, gridCols() * 5).map((i) => i.path));
  }
}

function openImageInViewer(idx: number) {
  const items = galleryItems();
  if (idx < 0 || idx >= items.length) return;
  const target = items[idx];
  selectedIndex.set(idx);
  viewMode.set("viewer");
  viewerZoom.set(1.0);
  viewerOffset.set({ x: 0, y: 0 });
  viewerRotation.set(0);
  viewerOcrText.set(null);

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

  const neighbors: string[] = [];
  for (const offset of [1, -1, 2]) {
    const ni = idx + offset;
    if (ni >= 0 && ni < items.length) {
      neighbors.push(items[ni].path);
    }
  }
  if (neighbors.length > 0) {
    PixWitCore.prefetchViewerImages(JSON.stringify(neighbors));
  }
}

export function openDirectImageFile(rawPath: string) {
  const filePath = rawPath.trim();
  if (!filePath) return;

  initialized = true;
  viewMode.set("viewer");
  viewerZoom.set(1.0);
  viewerOffset.set({ x: 0, y: 0 });
  viewerRotation.set(0);
  viewerOcrText.set(null);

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

  const sepIdx = Math.max(filePath.lastIndexOf("\\"), filePath.lastIndexOf("/"));
  const fileName = sepIdx >= 0 ? filePath.slice(sepIdx + 1) : filePath;
  let parentDir = sepIdx >= 0 ? filePath.slice(0, sepIdx) : "";
  if (/^[A-Za-z]:$/.test(parentDir)) {
    parentDir = `${parentDir}\\`;
  }

  const folderParts = parentDir.split(/[/\\]/).filter(Boolean);
  currentFolder.set(parentDir);
  activeFolderLabel.set(folderParts[folderParts.length - 1] ?? (parentDir || "图片"));
  galleryStatus.set(loaded.cached ? "内存 LRU 秒开" : `直读耗时 ${loaded.elapsedMs.toFixed(1)} ms`);

  const fallbackItem: GalleryItem = {
    path: filePath,
    folder: parentDir,
    filename: fileName,
    width: loaded.width,
    height: loaded.height,
    fileSize: loaded.fileSize,
    modifiedTs: Math.floor(Date.now() / 1000),
    ocrText: "",
  };
  galleryItems.set([fallbackItem]);
  galleryTotal.set(1);
  selectedIndex.set(0);

  if (!parentDir) return;
  setTimeout(() => {
    const res = parseJson<GalleryListResult>(PixWitCore.listGalleryImages(parentDir, "", 1000, 0), {
      ok: false,
      total: 0,
      folder: parentDir,
      items: [],
      elapsedMs: 0,
    });
    if (!res.ok || res.items.length === 0) return;

    const targetKey = normalizePathKey(filePath);
    let idx = res.items.findIndex((it) => normalizePathKey(it.path) === targetKey);
    let items = res.items;
    if (idx < 0) {
      items = [fallbackItem, ...res.items];
      idx = 0;
    }
    galleryItems.set(items);
    galleryTotal.set(Math.max(res.total, items.length));
    selectedIndex.set(idx);

    const neighbors: string[] = [];
    for (const offset of [1, -1, 2]) {
      const ni = idx + offset;
      if (ni >= 0 && ni < items.length) {
        neighbors.push(items[ni].path);
      }
    }
    if (neighbors.length > 0) {
      PixWitCore.prefetchViewerImages(JSON.stringify(neighbors));
    }
  }, 0);
}

function stepViewerImage(delta: number) {
  const items = galleryItems();
  if (items.length === 0) return;
  const next = (selectedIndex() + delta + items.length) % items.length;
  openImageInViewer(next);
}

function handlePickFolder() {
  openFolderPicker({
    title: "选择要浏览的图片文件夹",
    initialPath: currentFolder(),
    onSelect: (chosen) => {
      const parts = chosen.split(/[/\\]/).filter(Boolean);
      currentFolder.set(chosen);
      activeFolderLabel.set(parts[parts.length - 1] ?? chosen);
      viewMode.set("grid");
      refreshGallery(chosen, searchQuery());
    },
  });
}

function handleSwitchToHistory() {
  currentFolder.set("");
  activeFolderLabel.set("截图历史");
  viewMode.set("grid");
  refreshGallery("", searchQuery());
}

function handleViewerCopy() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur) return;
  const res = parseJson<CopyResult>(PixWitCore.copyImageFile(cur.path), {
    ok: false,
    message: "复制失败",
  });
  galleryStatus.set(res.message);
}

function handleViewerOcr() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur) return;
  galleryStatus.set("正在离线识别文字...");
  setTimeout(() => {
    const res = parseJson<{ ok: boolean; text: string; elapsedMs: number; error?: string | null }>(
      PixWitCore.ocrImageFile(cur.path),
      { ok: false, text: "", elapsedMs: 0, error: "OCR 失败" },
    );
    if (res.ok) {
      viewerOcrElapsed.set(res.elapsedMs);
      viewerOcrText.set(res.text || "(未检测到文字)");
      if (res.text) {
        galleryItems.update((list) =>
          list.map((item) => (item.path === cur.path ? { ...item, ocrText: res.text } : item)),
        );
      }
      galleryStatus.set(`OCR 完成（${res.elapsedMs.toFixed(0)} ms）`);
    } else {
      galleryStatus.set(res.error ?? "OCR 失败");
    }
  }, 16);
}

function handleViewerReveal() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur) return;
  PixWitCore.revealImageFile(cur.path);
}

function handleToggleFavorite() {
  const cur = galleryItems()[selectedIndex()];
  if (!cur) return;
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
  if (!cur) return;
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
  if (!cur) return;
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
  if (!cur) return;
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
  if (!cur) return;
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

function formatSizeKb(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function ViewerWindow() {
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

  const rows = () => groupItemsIntoRows(galleryItems(), gridCols());
  const currentItem = () => galleryItems()[selectedIndex()] ?? null;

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
        const dropped = extractImagePathFromArgs(e.uris);
        if (dropped) {
          openDirectImageFile(dropped);
        }
      }}
      onKeyDown={(e) => {
        const mod = e.modifiers.control || e.modifiers.platform;
        if (e.key === "Escape") {
          if (viewerOcrText() !== null) {
            viewerOcrText.set(null);
          } else if (showEditMenu()) {
            showEditMenu.set(false);
          } else if (showInfoHud()) {
            showInfoHud.set(false);
          } else if (pendingDeletePath()) {
            pendingDeletePath.set(null);
          } else if (viewMode() === "viewer") {
            viewMode.set("grid");
          } else if (isAvailable) {
            Window.get("gallery-viewer")?.close();
          }
          return;
        }
        if (viewMode() !== "viewer") return;
        const k = e.key;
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
            {viewMode() === "viewer" && currentItem()
              ? `${currentItem()!.filename} · PixWit 看图`
              : "PixWit · 超高速图片查看器与历史画廊"}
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
            onPress={() => {
              if (isAvailable) Window.get("gallery-viewer")?.close();
            }}
            accessibilityLabel="关闭看图器"
            hoverStyle={{ backgroundColor: V.dangerHover }}
            style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
          >
            <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
          </Button>
        </View>
      </View>

      {/* 顶部工具栏 */}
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
            placeholder="搜索文件名 / OCR..."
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
              {`共 ${galleryTotal()} 张`}
            </Text>
          </View>

          <Button
            onPress={() => {
              if (viewMode() === "grid" && galleryItems().length > 0) {
                openImageInViewer(Math.min(selectedIndex(), galleryItems().length - 1));
              } else {
                viewMode.set("grid");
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
              {viewMode() === "viewer" ? "返回网格" : "大图看图"}
            </Text>
          </Button>
        </View>
      </View>

      {/* 主内容区：虚拟化缩略图网格 或 超高速大图查看器 */}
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
            style={{ flex: 1, padding: 14 }}
            empty={
              <View style={{ flex: 1, minHeight: 420, alignItems: "center", justifyContent: "center", gap: 8 }}>
                <Text style={{ color: V.textPrimary, fontSize: 15, fontWeight: "600" }}>
                  {searchQuery().trim() ? `未找到匹配「${searchQuery().trim()}」的图片` : "当前目录暂无图片"}
                </Text>
                <Text style={{ color: V.textSecondary, fontSize: 12 }}>
                  {searchQuery().trim()
                    ? "请尝试更换文件名/OCR 关键词，或清空搜索框"
                    : "使用 Alt+W 截图后将自动录入 SQLite 索引，或直接拖入图片 / 点击「打开文件夹...」"}
                </Text>
              </View>
            }
          >
            {(rowAccessor) => (
              <View style={{ flexDirection: "row", gap: 12, marginBottom: 12 }}>
                {() =>
                  rowAccessor().cells.map((cell) => {
                    const thumb = () => thumbUrlMap()[cell.item.path] ?? "";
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
                            backgroundColor: "rgba(0, 0, 0, 0.36)",
                            alignItems: "center",
                            justifyContent: "center",
                            overflow: "hidden",
                          }}
                        >
                          {thumb() ? (
                            <Image
                              src={thumb()}
                              style={{ width: "100%", height: "100%", objectFit: "contain" }}
                            />
                          ) : (
                            <Text style={{ color: V.textSecondary, fontSize: 11 }}>生成缩略图...</Text>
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
                            {`${cell.item.width}×${cell.item.height} · ${formatSizeKb(cell.item.fileSize)}`}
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
      ) : (
        <View style={{ flex: 1, backgroundColor: "#0B0A12", overflow: "hidden" }}>
          <View
            {...viewerPan.panHandlers}
            onWheel={(e) => {
              const factor = e.delta.y < 0 ? 1.12 : 0.89;
              const next = Math.max(0.1, Math.min(8.0, Number((viewerZoom() * factor).toFixed(3))));
              viewerZoom.set(next);
            }}
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              cursor: "grab",
            }}
          >
            {viewerImage()?.ok && viewerImage()?.dataUrl ? (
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
                <Text style={{ color: V.violetTint, fontSize: 12, fontWeight: "600" }}>图片信息 (I)</Text>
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
                {`尺寸：${currentItem()!.width} × ${currentItem()!.height} (${((currentItem()!.width * currentItem()!.height) / 1_000_000).toFixed(2)} MP)`}
              </Text>
              <Text style={{ color: V.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {`体积：${formatSizeKb(currentItem()!.fileSize)} · 缩放 ${Math.round(viewerZoom() * 100)}% · 旋转 ${viewerRotation()}°`}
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
                快捷键：←/→ 切图 · 双击/滚轮缩放 · P 贴图 · R 旋转 · F 全屏
              </Text>
            </View>
          ) : null}

          {/* OCR 识字结果浮层 */}
          {viewerOcrText() !== null ? (
            <View
              style={{
                position: "absolute",
                top: 18,
                right: 18,
                width: 340,
                maxHeight: 380,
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
                    onPress={() => {
                      const txt = viewerOcrText() ?? "";
                      if (PixWitCore.copyText(txt)) {
                        galleryStatus.set("已复制识别文本");
                      }
                    }}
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
                    <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>复制文字</Text>
                  </Button>
                  <Button
                    onPress={() => viewerOcrText.set(null)}
                    hoverStyle={{ backgroundColor: V.ghostHover }}
                    style={{ width: 22, height: 22, borderRadius: 5, alignItems: "center", justifyContent: "center" }}
                  >
                    <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
                  </Button>
                </View>
              </View>
              <Scroll style={{ maxHeight: 280 }}>
                <Text style={{ color: V.textPrimary, fontSize: 12 }}>
                  {viewerOcrText()}
                </Text>
              </Scroll>
            </View>
          ) : null}

          {/* 底部快编栏（调尺寸压缩 + 快速裁剪） */}
          {showEditMenu() && currentItem() ? (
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

          {/* 底部悬浮 HUD 看图控制条 */}
          <View style={{ position: "absolute", bottom: 16, left: 0, right: 0, alignItems: "center" }}>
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
          {currentItem()
            ? `${currentItem()!.filename} · ${currentItem()!.width}×${currentItem()!.height} · ${formatSizeKb(currentItem()!.fileSize)} · 第 ${selectedIndex() + 1}/${galleryItems().length} 张`
            : "点击缩略图进入 60fps 预取大图看图 · 滚轮缩放 · 拖拽平移"}
        </Text>
        <Text style={{ color: V.violetTint, fontSize: 11 }}>{galleryStatus()}</Text>
      </View>
    </View>
        );
      })()}
    </View>
  );
}
