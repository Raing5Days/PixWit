import { Image, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { PixWitCore } from "pixwit-native";

import {
  buildGifEditRequest,
  createGifEditFrames,
  duplicateGifFrame,
  GIF_DELAY_MAX_MS,
  GIF_DELAY_MIN_MS,
  GIF_MAX_EDIT_FRAMES,
  gifTimelineDurationMs,
  moveGifFrame,
  removeGifFrame,
  updateGifFrameDelay,
  type GifFrameItem,
  type GifFramePreview,
} from "./gifEditorLogic";
import { openFolderPicker } from "./FolderPickerWindow";
import { t, tr } from "./i18n";
import { splitFilePath } from "./mediaStudioLogic";
import { clearWindowTaskbarProgress, setWindowTaskbarProgress } from "./taskbarProgress";
import { getTheme } from "./theme";

interface AsyncRequestToken {
  requestId: number;
}

interface GifFramesResult {
  ok: boolean;
  path: string;
  width: number;
  height: number;
  totalDurationMs: number;
  frames: GifFramePreview[];
  truncated: boolean;
  error?: string | null;
  message: string;
}

interface AsyncGifFramesResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: GifFramesResult | null;
}

interface GifEditStatus {
  ok: boolean;
  active: boolean;
  outputPath: string;
  frameCount: number;
  message: string;
}

const gifEditorOpen = signal<boolean>(false);
const gifEditorPath = signal<string>("");
const gifSourceFrames = signal<GifFramePreview[]>([]);
const gifEditFrames = signal<GifFrameItem[]>([]);
const gifFramesLoading = signal<boolean>(false);
const gifFramesError = signal<string | null>(null);
const gifFramesMeta = signal({
  width: 0,
  height: 0,
  totalDurationMs: 0,
  truncated: false,
});
const gifExportStatus = signal<GifEditStatus | null>(null);
const gifOutputDir = signal<string>("");
const gifOutputName = signal<string>("");

let gifFramesPollTimer: number | undefined;
let gifExportPollTimer: number | undefined;
let activeGifFramesReqId = 0;
let gifSessionToken = 0;

export { gifEditorOpen };

function stopGifFramesPoll() {
  if (gifFramesPollTimer !== undefined) {
    clearInterval(gifFramesPollTimer);
    gifFramesPollTimer = undefined;
  }
}

function stopGifExportPoll() {
  if (gifExportPollTimer !== undefined) {
    clearInterval(gifExportPollTimer);
    gifExportPollTimer = undefined;
  }
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

export function closeGifEditor() {
  gifSessionToken += 1;
  stopGifFramesPoll();
  stopGifExportPoll();
  clearWindowTaskbarProgress("gallery-viewer");
  activeGifFramesReqId = 0;
  gifEditorOpen.set(false);
  gifEditorPath.set("");
  gifSourceFrames.set([]);
  gifEditFrames.set([]);
  gifFramesLoading.set(false);
  gifFramesError.set(null);
  gifExportStatus.set(null);
}

export function openGifEditor(path: string) {
  const trimmed = path.trim();
  if (!trimmed) return;
  const token = ++gifSessionToken;
  stopGifFramesPoll();
  stopGifExportPoll();
  activeGifFramesReqId = 0;

  gifEditorOpen.set(true);
  gifEditorPath.set(trimmed);
  gifSourceFrames.set([]);
  gifEditFrames.set([]);
  gifFramesError.set(null);
  gifExportStatus.set(null);
  gifFramesLoading.set(true);
  gifFramesMeta.set({ width: 0, height: 0, totalDurationMs: 0, truncated: false });
  const base = splitFilePath(trimmed);
  gifOutputDir.set(base.dir);
  gifOutputName.set(`${base.stem || "animation"}_edited`);

  const tok = parseJsonSafe<AsyncRequestToken>(
    PixWitCore.requestGifFramesAsync(trimmed),
    { requestId: 0 },
  );
  if (tok.requestId <= 0) {
    gifFramesLoading.set(false);
    gifFramesError.set(tr("无法启动 GIF 帧解析", "Unable to start GIF frame decoding"));
    return;
  }
  activeGifFramesReqId = tok.requestId;
  gifFramesPollTimer = setInterval(() => {
    if (token !== gifSessionToken || !gifFramesLoading()) {
      stopGifFramesPoll();
      return;
    }
    const asyncRes = parseJsonSafe<AsyncGifFramesResult>(
      PixWitCore.pollGifFrames(),
      { ready: false, inFlight: false, requestId: 0, result: null },
    );
    if (
      !(
        asyncRes.ready &&
        !asyncRes.inFlight &&
        asyncRes.requestId === activeGifFramesReqId &&
        asyncRes.result
      )
    ) {
      return;
    }
    stopGifFramesPoll();
    gifFramesLoading.set(false);
    const res = asyncRes.result;
    if (!res.ok) {
      gifSourceFrames.set([]);
      gifEditFrames.set([]);
      gifFramesError.set(res.error || res.message || tr("GIF 帧解析失败", "GIF frame decoding failed"));
      return;
    }
    gifSourceFrames.set(Array.isArray(res.frames) ? res.frames : []);
    gifEditFrames.set(createGifEditFrames(res.frames));
    gifFramesMeta.set({
      width: res.width,
      height: res.height,
      totalDurationMs: res.totalDurationMs,
      truncated: Boolean(res.truncated),
    });
    if (res.error) gifFramesError.set(res.error);
  }, 70);
}

function startGifExport() {
  const path = gifEditorPath();
  const frames = gifEditFrames();
  if (!path || frames.length === 0) return;
  if (gifExportStatus()?.active) return;
  stopGifExportPoll();
  const req = buildGifEditRequest(
    path,
    frames,
    gifOutputDir().trim(),
    gifOutputName().trim(),
    "rename",
  );
  const initial = parseJsonSafe<GifEditStatus>(
    PixWitCore.startGifFrameExport(JSON.stringify(req)),
    {
      ok: false,
      active: false,
      outputPath: "",
      frameCount: 0,
      message: tr("启动 GIF 导出失败", "Unable to start GIF export"),
    },
  );
  gifExportStatus.set(initial);
  if (!initial.active) {
    clearWindowTaskbarProgress("gallery-viewer");
    return;
  }
  setWindowTaskbarProgress("gallery-viewer", null, "indeterminate");
  const token = gifSessionToken;
  gifExportPollTimer = setInterval(() => {
    if (token !== gifSessionToken) {
      stopGifExportPoll();
      clearWindowTaskbarProgress("gallery-viewer");
      return;
    }
    const st = parseJsonSafe<GifEditStatus>(PixWitCore.getGifFrameExportStatus(), initial);
    if (token !== gifSessionToken) {
      stopGifExportPoll();
      clearWindowTaskbarProgress("gallery-viewer");
      return;
    }
    gifExportStatus.set(st);
    if (!st.active) {
      stopGifExportPoll();
      clearWindowTaskbarProgress("gallery-viewer", { requestAttention: st.ok });
    }
  }, 120);
}

export function GifFrameEditorPanel() {
  const path = () => gifEditorPath();
  const frames = () => gifEditFrames();
  const previews = () => gifSourceFrames();
  const status = () => gifExportStatus();
  const busy = () => Boolean(status()?.active);
  const framePreview = (item: GifFrameItem) => {
    const src = previews();
    if (item.sourceIndex < 0 || item.sourceIndex >= src.length) {
      return src.find((p) => p.index === item.sourceIndex) ?? null;
    }
    return src[item.sourceIndex];
  };
  const fmtMs = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(2)}s`;

  return (
    <View style={{ flex: 1 }}>
      {(() => {
        const B = getTheme();
        return (
          <View
            style={{
              flex: 1,
              backgroundColor: B.bgCanvas,
              borderTopWidth: 1,
              borderTopColor: B.borderHairline,
              overflow: "hidden",
            }}
          >
            <View
              style={{
                height: 42,
                backgroundColor: B.bgBar,
                borderBottomWidth: 1,
                borderBottomColor: B.borderHairline,
                paddingLeft: 14,
                paddingRight: 12,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 1 }}>
                <Button
                  onPress={closeGifEditor}
                  accessibilityLabel={tr("关闭 GIF 逐帧编辑", "Close GIF frame editor")}
                  hoverStyle={{ backgroundColor: B.ghostHover }}
                  style={{
                    height: 26,
                    paddingLeft: 9,
                    paddingRight: 9,
                    borderRadius: 6,
                    backgroundColor: B.bgCard,
                    borderWidth: 1,
                    borderColor: B.borderHairline,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: B.textPrimary, fontSize: 11.5 }}>{t("viewer.backViewer")}</Text>
                </Button>
                <Text style={{ color: B.textPrimary, fontSize: 12.5, fontWeight: "600" }}>
                  {t("gif.title")}
                </Text>
                <Text
                  style={{
                    color: B.textMuted,
                    fontSize: 11,
                    numberOfLines: 1,
                    textOverflow: "ellipsis",
                  }}
                >
                  {splitFilePath(path()).fileName}
                </Text>
              </View>
              <Text style={{ color: B.textMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {tr(
                  `${frames().length} 帧 · ${fmtMs(gifTimelineDurationMs(frames()))}${gifFramesMeta().width > 0 ? ` · ${gifFramesMeta().width}×${gifFramesMeta().height}` : ""}`,
                  `${frames().length} frames · ${fmtMs(gifTimelineDurationMs(frames()))}${gifFramesMeta().width > 0 ? ` · ${gifFramesMeta().width}×${gifFramesMeta().height}` : ""}`,
                )}
              </Text>
            </View>

            <Scroll style={{ flex: 1 }} contentStyle={{ padding: 14, gap: 10 }}>
              {gifFramesLoading() ? (
                <View style={{ padding: 18, alignItems: "center", justifyContent: "center" }}>
                  <Text style={{ color: B.textSecondary, fontSize: 12 }}>{t("gif.loading")}</Text>
                </View>
              ) : gifFramesError() && frames().length === 0 ? (
                <View style={{ padding: 18, alignItems: "center", justifyContent: "center", gap: 6 }}>
                  <Text style={{ color: B.dangerText, fontSize: 12 }}>{gifFramesError()}</Text>
                  <Button
                    onPress={() => openGifEditor(path())}
                    hoverStyle={{ backgroundColor: B.ghostHover }}
                    style={{ height: 28, paddingLeft: 12, paddingRight: 12, borderRadius: 6, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center" }}
                  >
                    <Text style={{ color: B.textPrimary, fontSize: 11.5 }}>{t("gif.retry")}</Text>
                  </Button>
                </View>
              ) : frames().length === 0 ? (
                <View style={{ padding: 18, alignItems: "center", justifyContent: "center" }}>
                  <Text style={{ color: B.textSecondary, fontSize: 12 }}>{t("gif.empty")}</Text>
                </View>
              ) : (
                <>
                  {gifFramesMeta().truncated ? (
                    <Text style={{ color: B.textSecondary, fontSize: 11 }}>
                      {tr(
                        `源 GIF 帧数较多，仅展示前 ${frames().length} 帧用于编辑。`,
                        `This GIF has many frames; only the first ${frames().length} frames are shown.`,
                      )}
                    </Text>
                  ) : null}
                  {gifFramesError() ? (
                    <Text style={{ color: B.dangerText, fontSize: 11 }}>{gifFramesError()}</Text>
                  ) : null}

                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Text style={{ color: B.textSecondary, fontSize: 11.5 }}>{t("gif.exportTo")}</Text>
                    <View
                      style={{
                        flex: 1,
                        minWidth: 160,
                        height: 30,
                        paddingLeft: 10,
                        paddingRight: 10,
                        borderRadius: 6,
                        backgroundColor: B.bgWell,
                        borderWidth: 1,
                        borderColor: B.borderHairline,
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: B.textSecondary, fontSize: 11.5, numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
                        {gifOutputDir() || tr("源文件目录", "Source folder")}
                      </Text>
                    </View>
                    <Button
                      onPress={() =>
                        openFolderPicker({
                          title: tr("选择 GIF 导出目录", "Choose GIF export folder"),
                          initialPath: gifOutputDir(),
                          onSelect: (chosen) => gifOutputDir.set(chosen),
                        })
                      }
                      disabled={busy()}
                      hoverStyle={{ backgroundColor: B.ghostHover }}
                      style={{ height: 30, paddingLeft: 10, paddingRight: 10, borderRadius: 6, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center", opacity: busy() ? 0.45 : 1 }}
                    >
                      <Text style={{ color: B.textPrimary, fontSize: 11.5 }}>{t("gif.folder")}</Text>
                    </Button>
                    <Input
                      autoCorrect={false}
                      value={gifOutputName()}
                      placeholder={t("gif.outputName")}
                      onChange={(e: { value: string }) => gifOutputName.set(e.value)}
                      style={{
                        width: 170,
                        height: 30,
                        paddingLeft: 10,
                        paddingRight: 10,
                        borderRadius: 6,
                        backgroundColor: B.bgWell,
                        borderWidth: 1,
                        borderColor: B.borderHairline,
                        color: B.textPrimary,
                        fontSize: 11.5,
                      }}
                    />
                    <Button
                      onPress={startGifExport}
                      disabled={busy() || frames().length === 0 || gifOutputName().trim().length === 0}
                      hoverStyle={{ backgroundColor: B.accentHover }}
                      style={{
                        height: 32,
                        paddingLeft: 16,
                        paddingRight: 16,
                        borderRadius: 7,
                        backgroundColor: B.accentSolid,
                        justifyContent: "center",
                        opacity: busy() || frames().length === 0 || gifOutputName().trim().length === 0 ? 0.45 : 1,
                      }}
                    >
                      <Text style={{ color: B.textOnAccent, fontSize: 12, fontWeight: "600" }}>
                        {busy() ? t("gif.exporting") : t("gif.export")}
                      </Text>
                    </Button>
                  </View>

                  {status() ? (
                    <View
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        backgroundColor: status()!.ok && !status()!.active ? B.bgSurface : B.bgWell,
                        borderWidth: 1,
                        borderColor: status()!.ok || status()!.active ? B.borderHairline : B.dangerText,
                        gap: 4,
                      }}
                    >
                      <Text style={{ color: status()!.ok || status()!.active ? B.textPrimary : B.dangerText, fontSize: 11.5 }}>
                        {status()!.message || (status()!.active ? tr("正在编码...", "Encoding...") : "")}
                      </Text>
                      {status()!.outputPath ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <Text style={{ color: B.textMuted, fontSize: 11, flex: 1, numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
                            {status()!.outputPath}
                          </Text>
                          <Button
                            onPress={() => PixWitCore.openFileInOs(status()!.outputPath)}
                            hoverStyle={{ backgroundColor: B.ghostHover }}
                            style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center" }}
                          >
                            <Text style={{ color: B.textPrimary, fontSize: 11 }}>{t("gif.open")}</Text>
                          </Button>
                          <Button
                            onPress={() => PixWitCore.revealImageFile(status()!.outputPath)}
                            hoverStyle={{ backgroundColor: B.ghostHover }}
                            style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center" }}
                          >
                            <Text style={{ color: B.textSecondary, fontSize: 11 }}>{t("gif.folderShort")}</Text>
                          </Button>
                          <Button
                            onPress={() => PixWitCore.copyText(status()!.outputPath)}
                            hoverStyle={{ backgroundColor: B.ghostHover }}
                            style={{ height: 24, paddingLeft: 8, paddingRight: 8, borderRadius: 5, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center" }}
                          >
                            <Text style={{ color: B.textSecondary, fontSize: 11 }}>{t("gif.copyPath")}</Text>
                          </Button>
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  <Text style={{ color: B.textMuted, fontSize: 11 }}>
                    {tr(
                      `逐帧调整顺序与停留时长（${GIF_DELAY_MIN_MS}–${GIF_DELAY_MAX_MS} ms/帧）；可复制帧与删除帧，最多 ${GIF_MAX_EDIT_FRAMES} 帧。`,
                      `Reorder frames and edit per-frame delay (${GIF_DELAY_MIN_MS}–${GIF_DELAY_MAX_MS} ms); duplicate or delete frames, up to ${GIF_MAX_EDIT_FRAMES} frames.`,
                    )}
                  </Text>

                  <View style={{ gap: 6 }}>
                    {frames().map((item, idx) => {
                      const preview = framePreview(item);
                      return (
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 10,
                            padding: 8,
                            borderRadius: 8,
                            backgroundColor: B.bgSurface,
                            borderWidth: 1,
                            borderColor: B.borderHairline,
                          }}
                        >
                          <Text style={{ color: B.textMuted, fontSize: 11, width: 44, fontVariant: ["tabular-nums"] }}>
                            {`#${idx + 1}`}
                          </Text>
                          {preview?.dataUrl ? (
                            <Image
                              src={preview.dataUrl}
                              style={{ width: 76, height: 48, borderRadius: 5, objectFit: "contain", backgroundColor: "#000000" }}
                            />
                          ) : (
                            <View style={{ width: 76, height: 48, borderRadius: 5, backgroundColor: B.bgWell, alignItems: "center", justifyContent: "center" }}>
                              <Text style={{ color: B.textMuted, fontSize: 10 }}>{tr("无预览", "No preview")}</Text>
                            </View>
                          )}
                          <Text style={{ color: B.textSecondary, fontSize: 11, width: 70, fontVariant: ["tabular-nums"] }}>
                            {tr(`源帧 ${item.sourceIndex}`, `Source ${item.sourceIndex}`)}
                          </Text>
                          <Text style={{ color: B.textMuted, fontSize: 11 }}>{tr("停留", "Delay")}</Text>
                          <Input
                            autoCorrect={false}
                            value={String(item.delayMs)}
                            onChange={(e: { value: string }) => {
                              const n = Number.parseInt(e.value, 10);
                              if (Number.isFinite(n)) {
                                gifEditFrames.set(updateGifFrameDelay(frames(), idx, n));
                              }
                            }}
                            style={{
                              width: 78,
                              height: 28,
                              paddingLeft: 8,
                              paddingRight: 8,
                              borderRadius: 6,
                              backgroundColor: B.bgWell,
                              borderWidth: 1,
                              borderColor: B.borderHairline,
                              color: B.textPrimary,
                              fontSize: 11.5,
                            }}
                          />
                          <Text style={{ color: B.textMuted, fontSize: 11 }}>ms</Text>
                          <View style={{ flex: 1 }} />
                          <Button
                            onPress={() => gifEditFrames.set(moveGifFrame(frames(), idx, -1))}
                            disabled={busy() || idx === 0}
                            hoverStyle={{ backgroundColor: B.ghostHover }}
                            style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center", opacity: busy() || idx === 0 ? 0.4 : 1 }}
                          >
                            <Text style={{ color: B.textSecondary, fontSize: 11 }}>{t("gif.moveUp")}</Text>
                          </Button>
                          <Button
                            onPress={() => gifEditFrames.set(moveGifFrame(frames(), idx, 1))}
                            disabled={busy() || idx === frames().length - 1}
                            hoverStyle={{ backgroundColor: B.ghostHover }}
                            style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center", opacity: busy() || idx === frames().length - 1 ? 0.4 : 1 }}
                          >
                            <Text style={{ color: B.textSecondary, fontSize: 11 }}>{t("gif.moveDown")}</Text>
                          </Button>
                          <Button
                            onPress={() => gifEditFrames.set(duplicateGifFrame(frames(), idx))}
                            disabled={busy() || frames().length >= GIF_MAX_EDIT_FRAMES}
                            hoverStyle={{ backgroundColor: B.ghostHover }}
                            style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center", opacity: busy() || frames().length >= GIF_MAX_EDIT_FRAMES ? 0.4 : 1 }}
                          >
                            <Text style={{ color: B.textSecondary, fontSize: 11 }}>{t("gif.duplicate")}</Text>
                          </Button>
                          <Button
                            onPress={() => gifEditFrames.set(removeGifFrame(frames(), idx))}
                            disabled={busy() || frames().length <= 1}
                            hoverStyle={{ backgroundColor: B.dangerHover }}
                            style={{ height: 26, paddingLeft: 8, paddingRight: 8, borderRadius: 6, backgroundColor: B.bgCard, borderWidth: 1, borderColor: B.borderHairline, justifyContent: "center", opacity: busy() || frames().length <= 1 ? 0.4 : 1 }}
                          >
                            <Text style={{ color: B.dangerText, fontSize: 11 }}>{t("gif.delete")}</Text>
                          </Button>
                        </View>
                      );
                    })}
                  </View>
                  <Text style={{ color: B.textMuted, fontSize: 10.5 }}>
                    {tr(
                      `延迟范围 ${GIF_DELAY_MIN_MS}–${GIF_DELAY_MAX_MS} ms；导出使用临时文件原子写，失败不会留下半成品。`,
                      `Delay range ${GIF_DELAY_MIN_MS}–${GIF_DELAY_MAX_MS} ms; export writes atomically via a temp file, so failures leave no partial output.`,
                    )}
                  </Text>
                </>
              )}
            </Scroll>
          </View>
        );
      })()}
    </View>
  );
}
