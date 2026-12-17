import { Image, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { isAvailable, Window } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

import areaIcon from "./assets/icons/area_screenshot.svg";
import closeIcon from "./assets/icons/close.svg";

interface VideoProbeResult {
  ok: boolean;
  path: string;
  durationSec: number;
  width: number;
  height: number;
  fileSize: number;
  error?: string | null;
}

interface MediaOpResult {
  ok: boolean;
  outputPath: string;
  elapsedMs: number;
  message: string;
}

const M = {
  bgCanvas: "#110F1A",
  bgSurface: "#191626",
  bgCard: "rgba(255, 255, 255, 0.04)",
  borderHairline: "rgba(255, 255, 255, 0.11)",
  borderViolet: "rgba(167, 139, 250, 0.50)",
  accentSolid: "#7C3AED",
  accentHover: "#8B5CF6",
  ghostHover: "rgba(255, 255, 255, 0.09)",
  textPrimary: "#F4F4F5",
  textSecondary: "#A1A1AA",
  violetTint: "#C4B5FD",
  successText: "#34D399",
} as const;

const videoPath = signal<string>("");
const probeInfo = signal<VideoProbeResult | null>(null);
const startSecText = signal<string>("0");
const endSecText = signal<string>("0");
const cutMiddle = signal<boolean>(false);
const cutStartText = signal<string>("1.0");
const cutEndText = signal<string>("2.0");
const gifFps = signal<number>(15);
const gifWidth = signal<number>(640);
const studioStatus = signal<string>("选择或拖入录屏 MP4 / 本地视频开始剪辑 / 导出 GIF");
const studioError = signal<boolean>(false);
const lastOutputPath = signal<string>("");
const isBusy = signal<boolean>(false);
const isVideoDragOver = signal<boolean>(false);

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function extractVideoPath(uris: ReadonlyArray<string>): string | null {
  for (const raw of uris) {
    let candidate = raw.trim().replace(/^["']|["']$/g, "");
    if (/^file:\/\//i.test(candidate)) {
      try {
        candidate = decodeURIComponent(candidate.replace(/^file:\/+/i, "")).replace(/\//g, "\\");
      } catch {
        continue;
      }
    }
    if (/\.(mp4|mkv|mov|avi|webm)$/i.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function loadMediaFile(path: string) {
  const trimmed = path.trim();
  if (!trimmed) return;
  videoPath.set(trimmed);
  lastOutputPath.set("");
  studioError.set(false);

  const probe = parseJson<VideoProbeResult>(PixWitCore.probeVideo(trimmed), {
    ok: false,
    path: trimmed,
    durationSec: 0,
    width: 0,
    height: 0,
    fileSize: 0,
    error: "视频解析失败",
  });
  probeInfo.set(probe);

  if (probe.ok) {
    startSecText.set("0");
    endSecText.set(probe.durationSec.toFixed(1));
    const midStart = Math.max(0.2, Number((probe.durationSec * 0.3).toFixed(1)));
    const midEnd = Math.max(midStart + 0.5, Number((probe.durationSec * 0.6).toFixed(1)));
    cutStartText.set(`${midStart}`);
    cutEndText.set(`${midEnd}`);
    studioError.set(false);
    studioStatus.set(`已载入：${probe.width}×${probe.height} · ${probe.durationSec.toFixed(2)}s`);
  } else {
    studioError.set(true);
    studioStatus.set(probe.error ?? "解析视频失败");
  }
}

function handlePickVideo() {
  const chosen = PixWitCore.pickVideoFile().trim();
  if (!chosen) return;
  loadMediaFile(chosen);
}

function handleTrimExport() {
  const path = videoPath();
  if (!path || isBusy()) return;
  isBusy.set(true);
  studioError.set(false);
  studioStatus.set("正在裁剪导出 MP4...");

  setTimeout(() => {
    const startSec = Number.parseFloat(startSecText()) || 0;
    const endSec = Number.parseFloat(endSecText()) || 0;
    const cStart = Number.parseFloat(cutStartText()) || 0;
    const cEnd = Number.parseFloat(cutEndText()) || 0;

    const res = parseJson<MediaOpResult>(
      PixWitCore.trimVideo(path, startSec, endSec, cutMiddle(), cStart, cEnd),
      { ok: false, outputPath: "", elapsedMs: 0, message: "裁剪失败" },
    );
    isBusy.set(false);
    if (res.ok) {
      studioError.set(false);
      lastOutputPath.set(res.outputPath);
      studioStatus.set(`${res.message}（${Math.round(res.elapsedMs)}ms）`);
    } else {
      studioError.set(true);
      lastOutputPath.set("");
      studioStatus.set(res.message);
    }
  }, 16);
}

function handleGifExport() {
  const path = videoPath();
  if (!path || isBusy()) return;
  isBusy.set(true);
  studioError.set(false);
  studioStatus.set("正在生成调色板并导出高清 GIF...");

  setTimeout(() => {
    const startSec = Number.parseFloat(startSecText()) || 0;
    const endSec = Number.parseFloat(endSecText()) || 0;
    const res = parseJson<MediaOpResult>(
      PixWitCore.exportVideoToGif(path, startSec, endSec, gifFps(), gifWidth()),
      { ok: false, outputPath: "", elapsedMs: 0, message: "GIF 导出失败" },
    );
    isBusy.set(false);
    if (res.ok) {
      studioError.set(false);
      lastOutputPath.set(res.outputPath);
      studioStatus.set(`${res.message}（${Math.round(res.elapsedMs)}ms）`);
    } else {
      studioError.set(true);
      lastOutputPath.set("");
      studioStatus.set(res.message);
    }
  }, 16);
}

export function MediaStudioWindow() {
  const p = () => probeInfo();

  return (
    <View
      onFileDragEnter={() => isVideoDragOver.set(true)}
      onFileDragLeave={() => isVideoDragOver.set(false)}
      onFileDrop={(e) => {
        isVideoDragOver.set(false);
        const v = extractVideoPath(e.uris);
        if (v) loadMediaFile(v);
      }}
      style={{
        flex: 1,
        backgroundColor: "#0E0D14",
        borderRadius: 12,
        borderCurve: "continuous",
        borderWidth: isVideoDragOver() ? 2 : 1,
        borderColor: isVideoDragOver() ? M.accentHover : M.borderHairline,
        overflow: "hidden",
      }}
    >
      {/* 无边框暗色标题栏 */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 40,
          backgroundColor: "#14121D",
          borderBottomWidth: 1,
          borderBottomColor: "rgba(255, 255, 255, 0.06)",
          paddingLeft: 16,
          paddingRight: 12,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Image src={areaIcon} style={{ width: 15, height: 15, tintColor: M.violetTint }} />
          <Text style={{ color: M.textPrimary, fontSize: 13, fontWeight: "600" }}>视频剪辑与高清 GIF</Text>
        </View>
        <Button
          onPress={() => {
            if (isAvailable) Window.get("media-studio")?.close();
          }}
          accessibilityLabel="关闭视频剪辑"
          hoverStyle={{ backgroundColor: M.ghostHover }}
          style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
        >
          <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: M.textSecondary }} />
        </Button>
      </View>

      <View style={{ flex: 1, padding: 18, gap: 14 }}>
      {/* 顶部文件选择 */}
      <View
        style={{
          backgroundColor: M.bgSurface,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: M.borderHairline,
          padding: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View style={{ flex: 1, flexShrink: 1, gap: 3 }}>
          <Text
            style={{
              color: M.textPrimary,
              fontSize: 13,
              fontWeight: "600",
              numberOfLines: 1,
              textOverflow: "ellipsis-middle",
            }}
          >
            {videoPath() ? videoPath() : "未选择视频文件（支持直接拖入）"}
          </Text>
          <Text style={{ color: M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
            {p()?.ok
              ? `分辨率 ${p()!.width}×${p()!.height} · 时长 ${p()!.durationSec.toFixed(2)}s · ${(p()!.fileSize / 1024).toFixed(0)} KB`
              : "支持 MP4 / MKV / MOV / AVI · 使用调色板双阶段高质量导出 GIF"}
          </Text>
        </View>

        <Button
          onPress={handlePickVideo}
          accessibilityLabel="选择视频"
          hoverStyle={{ backgroundColor: M.accentHover }}
          style={{
            height: 32,
            paddingLeft: 14,
            paddingRight: 14,
            borderRadius: 7,
            backgroundColor: M.accentSolid,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "600" }}>选择视频...</Text>
        </Button>
      </View>

      {/* 裁剪区间参数卡片 */}
      <View
        style={{
          backgroundColor: M.bgCard,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: M.borderHairline,
          padding: 14,
          gap: 12,
        }}
      >
        <Text style={{ color: M.violetTint, fontSize: 12, fontWeight: "600" }}>时间裁剪与删段模式</Text>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Button
            onPress={() => cutMiddle.set(false)}
            hoverStyle={{ backgroundColor: !cutMiddle() ? M.accentHover : M.ghostHover }}
            style={{
              height: 28,
              paddingLeft: 12,
              paddingRight: 12,
              borderRadius: 6,
              backgroundColor: !cutMiddle() ? M.accentSolid : M.bgCard,
              borderWidth: 1,
              borderColor: !cutMiddle() ? M.borderViolet : M.borderHairline,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: M.textPrimary, fontSize: 12 }}>保留头尾区间</Text>
          </Button>
          <Button
            onPress={() => cutMiddle.set(true)}
            hoverStyle={{ backgroundColor: cutMiddle() ? M.accentHover : M.ghostHover }}
            style={{
              height: 28,
              paddingLeft: 12,
              paddingRight: 12,
              borderRadius: 6,
              backgroundColor: cutMiddle() ? M.accentSolid : M.bgCard,
              borderWidth: 1,
              borderColor: cutMiddle() ? M.borderViolet : M.borderHairline,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: M.textPrimary, fontSize: 12 }}>删去中间片段拼接</Text>
          </Button>
        </View>

        {!cutMiddle() ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Text style={{ color: M.textSecondary, fontSize: 12 }}>起点(秒):</Text>
            <Input
              value={startSecText()}
              onChange={(e) => startSecText.set(e.value)}
              style={{
                width: 90,
                height: 30,
                backgroundColor: "rgba(255,255,255,0.06)",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: M.borderHairline,
                paddingLeft: 8,
                paddingRight: 8,
                color: M.textPrimary,
                fontSize: 12,
              }}
            />
            <Text style={{ color: M.textSecondary, fontSize: 12 }}>终点(秒):</Text>
            <Input
              value={endSecText()}
              onChange={(e) => endSecText.set(e.value)}
              style={{
                width: 90,
                height: 30,
                backgroundColor: "rgba(255,255,255,0.06)",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: M.borderHairline,
                paddingLeft: 8,
                paddingRight: 8,
                color: M.textPrimary,
                fontSize: 12,
              }}
            />
          </View>
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Text style={{ color: M.textSecondary, fontSize: 12 }}>删段起点(秒):</Text>
            <Input
              value={cutStartText()}
              onChange={(e) => cutStartText.set(e.value)}
              style={{
                width: 90,
                height: 30,
                backgroundColor: "rgba(255,255,255,0.06)",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: M.borderHairline,
                paddingLeft: 8,
                paddingRight: 8,
                color: M.textPrimary,
                fontSize: 12,
              }}
            />
            <Text style={{ color: M.textSecondary, fontSize: 12 }}>删段终点(秒):</Text>
            <Input
              value={cutEndText()}
              onChange={(e) => cutEndText.set(e.value)}
              style={{
                width: 90,
                height: 30,
                backgroundColor: "rgba(255,255,255,0.06)",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: M.borderHairline,
                paddingLeft: 8,
                paddingRight: 8,
                color: M.textPrimary,
                fontSize: 12,
              }}
            />
          </View>
        )}
      </View>

      {/* GIF 导出规格卡片 */}
      <View
        style={{
          backgroundColor: M.bgCard,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: M.borderHairline,
          padding: 14,
          gap: 10,
        }}
      >
        <Text style={{ color: M.violetTint, fontSize: 12, fontWeight: "600" }}>
          高清 GIF 参数（palettegen + paletteuse）
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ color: M.textSecondary, fontSize: 12 }}>帧率:</Text>
          {[10, 15, 20].map((f) => (
            <Button
              onPress={() => gifFps.set(f)}
              hoverStyle={{ backgroundColor: gifFps() === f ? M.accentHover : M.ghostHover }}
              style={{
                height: 26,
                paddingLeft: 10,
                paddingRight: 10,
                borderRadius: 6,
                backgroundColor: gifFps() === f ? M.accentSolid : M.bgCard,
                borderWidth: 1,
                borderColor: gifFps() === f ? M.borderViolet : M.borderHairline,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: M.textPrimary, fontSize: 11 }}>{`${f} fps`}</Text>
            </Button>
          ))}
          <View style={{ width: 12 }} />
          <Text style={{ color: M.textSecondary, fontSize: 12 }}>最大宽度:</Text>
          {[480, 640, 960].map((w) => (
            <Button
              onPress={() => gifWidth.set(w)}
              hoverStyle={{ backgroundColor: gifWidth() === w ? M.accentHover : M.ghostHover }}
              style={{
                height: 26,
                paddingLeft: 10,
                paddingRight: 10,
                borderRadius: 6,
                backgroundColor: gifWidth() === w ? M.accentSolid : M.bgCard,
                borderWidth: 1,
                borderColor: gifWidth() === w ? M.borderViolet : M.borderHairline,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: M.textPrimary, fontSize: 11 }}>{`${w}px`}</Text>
            </Button>
          ))}
        </View>
      </View>

      {/* 导出操作栏 */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <Button
          onPress={handleTrimExport}
          disabled={!videoPath() || isBusy()}
          hoverStyle={{ backgroundColor: M.accentHover }}
          disabledStyle={{ opacity: 0.4 }}
          style={{
            height: 36,
            paddingLeft: 16,
            paddingRight: 16,
            borderRadius: 8,
            backgroundColor: M.accentSolid,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "600" }}>导出剪辑 MP4</Text>
        </Button>

        <Button
          onPress={handleGifExport}
          disabled={!videoPath() || isBusy()}
          hoverStyle={{ backgroundColor: M.ghostHover }}
          disabledStyle={{ opacity: 0.4 }}
          style={{
            height: 36,
            paddingLeft: 16,
            paddingRight: 16,
            borderRadius: 8,
            backgroundColor: M.bgSurface,
            borderWidth: 1,
            borderColor: M.borderViolet,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: M.violetTint, fontSize: 12, fontWeight: "600" }}>导出高清 GIF</Text>
        </Button>

        {lastOutputPath() ? (
          <Button
            onPress={() => PixWitCore.revealImageFile(lastOutputPath())}
            hoverStyle={{ backgroundColor: M.ghostHover }}
            style={{
              height: 36,
              paddingLeft: 14,
              paddingRight: 14,
              borderRadius: 8,
              backgroundColor: M.bgCard,
              borderWidth: 1,
              borderColor: M.borderHairline,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: M.successText, fontSize: 12 }}>在文件夹中显示结果</Text>
          </Button>
        ) : null}
      </View>

      <Text
        style={{
          color: studioError() ? "#FDA4AF" : lastOutputPath() ? M.successText : M.textSecondary,
          fontSize: 12,
        }}
      >
        {studioStatus()}
      </Text>
      </View>
    </View>
  );
}
