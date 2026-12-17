import { Image, List, PanResponder, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { isAvailable } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

import closeIcon from "./assets/icons/close.svg";
import copyIcon from "./assets/icons/copy.svg";
import undoIcon from "./assets/icons/undo.svg";

export interface GalleryItem {
  path: string;
  folder: string;
  filename: string;
  width: number;
  height: number;
  fileSize: number;
  modifiedTs: number;
  ocrText: string;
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

const V = {
  bgCanvas: "#110F1A",
  bgSurface: "#191626",
  bgElevated: "rgba(28, 25, 42, 0.94)",
  bgCard: "rgba(255, 255, 255, 0.04)",
  bgCardHover: "rgba(139, 92, 246, 0.16)",
  borderHairline: "rgba(255, 255, 255, 0.10)",
  borderViolet: "rgba(167, 139, 250, 0.45)",
  accentSolid: "#7C3AED",
  accentHover: "#8B5CF6",
  ghostHover: "rgba(255, 255, 255, 0.09)",
  dangerHover: "rgba(244, 63, 94, 0.24)",
  textPrimary: "#F4F4F5",
  textSecondary: "#A1A1AA",
  violetTint: "#C4B5FD",
} as const;

const currentFolder = signal<string>("");
const activeFolderLabel = signal<string>("截图历史");
const searchQuery = signal<string>("");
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

const panStartOffset = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const panStartPointer = signal<{ x: number; y: number }>({ x: 0, y: 0 });

let initialized = false;
let thumbPollTimer: number | undefined;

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

export function refreshGallery(folder = currentFolder(), query = searchQuery()) {
  const res = parseJson<GalleryListResult>(PixWitCore.listGalleryImages(folder, query, 400, 0), {
    ok: false,
    total: 0,
    folder,
    items: [],
    elapsedMs: 0,
    error: "读取画廊索引失败",
  });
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

function stepViewerImage(delta: number) {
  const items = galleryItems();
  if (items.length === 0) return;
  const next = (selectedIndex() + delta + items.length) % items.length;
  openImageInViewer(next);
}

function handlePickFolder() {
  const chosen = PixWitCore.pickImageFolder().trim();
  if (!chosen) return;
  const parts = chosen.split(/[/\\]/).filter(Boolean);
  currentFolder.set(chosen);
  activeFolderLabel.set(parts[parts.length - 1] ?? chosen);
  viewMode.set("grid");
  refreshGallery(chosen, searchQuery());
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

function handleViewerDelete() {
  const items = galleryItems();
  const idx = selectedIndex();
  const cur = items[idx];
  if (!cur) return;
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
    <View style={{ flex: 1, backgroundColor: V.bgCanvas }}>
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
            onPress={() => refreshGallery(currentFolder(), searchQuery())}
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
                <Text style={{ color: V.textPrimary, fontSize: 15, fontWeight: "600" }}>当前目录暂无图片</Text>
                <Text style={{ color: V.textSecondary, fontSize: 12 }}>
                  使用 Alt+W 截图后将自动录入 SQLite 索引，或点击上方「打开文件夹...」浏览本地图库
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
              <Text style={{ color: V.textPrimary, fontSize: 12 }}>{viewerOcrText()}</Text>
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
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 11 }}>适应</Text>
              </Button>
              <Button
                onPress={() => {
                  const data = viewerImage();
                  if (data && data.width > 0) {
                    viewerZoom.set(1.0);
                    viewerOffset.set({ x: 0, y: 0 });
                  }
                }}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                  {`${Math.round(viewerZoom() * 100)}%`}
                </Text>
              </Button>
              <Button
                onPress={() => viewerRotation.set((viewerRotation() + 90) % 360)}
                hoverStyle={{ backgroundColor: V.ghostHover }}
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 4 }}
              >
                <Image src={undoIcon} style={{ width: 13, height: 13, tintColor: V.textPrimary }} />
                <Text style={{ color: V.textPrimary, fontSize: 11 }}>旋转</Text>
              </Button>

              <View style={{ width: 1, height: 16, backgroundColor: "rgba(255, 255, 255, 0.14)" }} />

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
                style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, justifyContent: "center" }}
              >
                <Text style={{ color: "#FDA4AF", fontSize: 11 }}>删除</Text>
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
}
