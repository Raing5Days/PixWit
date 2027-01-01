import { Image, PanResponder, Scroll, signal, Text, Video, View } from "nsh";
import { Button, Input } from "nsh/base";
import { PixWitCore } from "pixwit-native";

import { openFolderPicker } from "./FolderPickerWindow";
import {
  audioWaveformBars,
  buildDefaultOutputName,
  buildMultiCutOutputName,
  durationAtSpeed,
  EDITOR_SPEED_OPTIONS,
  estimateExportMetrics,
  formatMediaTime,
  normalizeEditorSpeed,
  resolveEditorSnapTime,
  splitFilePath,
  validateClipRange,
  validateMultiCutRanges,
  type ClipMode,
  type ConflictPolicy,
  type CutRangeInput,
  type ExportFormat,
} from "./mediaStudioLogic";
import { activeLocale, normalizeLocale, t, tr } from "./i18n";
import { pixTooltip } from "./PixTooltip";
import {
  captureTrackOriginPageX,
  captureTrackOriginPageY,
  trackXFromPointer,
  trackYFromPointer,
} from "./pointerTrackLogic";
import { clearWindowTaskbarProgress, setWindowTaskbarProgress } from "./taskbarProgress";
import { getTheme } from "./theme";
import { openVideoPicker } from "./VideoPickerWindow";

interface VideoProbeResult {
  ok: boolean;
  path: string;
  durationSec: number;
  width: number;
  height: number;
  fileSize: number;
  hasAudio?: boolean;
  error?: string | null;
}

interface FilmstripFrame {
  timeSec: number;
  dataUrl: string;
}

interface AsyncRequestToken {
  requestId: number;
}

interface AsyncFramePreviewResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  ok: boolean;
  timeSec: number;
  dataUrl: string;
  error?: string | null;
}

interface AsyncFilmstripResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  ok: boolean;
  frames: FilmstripFrame[];
  error?: string | null;
}

interface AsyncVideoProbeResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: VideoProbeResult | null;
}

interface VideoTimelineResult {
  ok: boolean;
  path: string;
  durationSec: number;
  keyframesSec: number[];
  audioPeaks: number[];
  peaksPerSec: number;
  message: string;
}

interface AsyncVideoTimelineResult {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  result?: VideoTimelineResult | null;
}

interface GifFramePreview {
  index: number;
  delayMs: number;
  width: number;
  height: number;
  dataUrl: string;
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

interface ExportJobStatus {
  ok: boolean;
  active: boolean;
  jobId: number;
  stage: "idle" | "preparing" | "encoding" | "writing" | "completed" | "failed" | "cancelled";
  progress: number;
  etaSec: number;
  elapsedMs: number;
  outputPath: string;
  outputSize: number;
  outputDurationSec: number;
  format: string;
  message: string;
}

interface RangeSnapshot {
  mode: ClipMode;
  startText: string;
  endText: string;
  cutStartText: string;
  cutEndText: string;
  speed: number;
  speedText: string;
  multiCutEnabled: boolean;
  extraCuts: CutRangeInput[];
  snapKeyframes: boolean;
}

const videoPath = signal<string>("");
const probeInfo = signal<VideoProbeResult | null>(null);
const probeLoading = signal<boolean>(false);

const clipMode = signal<ClipMode>("keep");
const startSecText = signal<string>("0.0");
const endSecText = signal<string>("0.0");
const cutStartText = signal<string>("1.0");
const cutEndText = signal<string>("2.0");

const exportFormat = signal<ExportFormat>("mp4");
const mp4Crf = signal<number>(21);
const keepAudio = signal<boolean>(true);
const gifFps = signal<number>(15);
const gifWidth = signal<number>(640);

const editorSpeed = signal<number>(1);
const editorSpeedText = signal<string>("1");
const snapKeyframes = signal<boolean>(true);
const timelineKeyframes = signal<number[]>([]);
const timelineAudioPeaks = signal<number[]>([]);
const timelinePeaksPerSec = signal<number>(20);
const timelineExtracting = signal<boolean>(false);
const multiCutEnabled = signal<boolean>(false);
const extraCuts = signal<CutRangeInput[]>([{ startText: "1.0", endText: "2.0" }]);

const outputDir = signal<string>("");
const outputName = signal<string>("");
const outputNameEdited = signal<boolean>(false);
const conflictPolicy = signal<ConflictPolicy>("rename");

const previewFrameUrl = signal<string>("");
const previewError = signal<string | null>(null);
const filmstripFrames = signal<FilmstripFrame[]>([]);
const playheadSec = signal<number>(0);
const isPlaying = signal<boolean>(false);
const timelineWidth = signal<number>(680);
const timelineHeight = signal<number>(360);
const timelineOrientation = signal<"horizontal" | "vertical">("horizontal");
const timelineOrientationPinned = signal<boolean>(false);
const showShortcutsBar = signal<boolean>(false);
const videoLoaded = signal<boolean>(false);
const videoBuffering = signal<boolean>(false);
const nativeVideoFailed = signal<boolean>(false);

const studioStatus = signal<string>(tr("正在解析视频...", "Probing video..."));
const studioError = signal<boolean>(false);
const exportJob = signal<ExportJobStatus | null>(null);

const undoHistory = signal<RangeSnapshot[]>([]);
const redoHistory = signal<RangeSnapshot[]>([]);

let frameSeekTimer: number | undefined;
let nativeSeekTimer: number | undefined;
let probePollTimer: number | undefined;
let previewPollTimer: number | undefined;
let filmstripPollTimer: number | undefined;
let timelinePollTimer: number | undefined;
let exportPollTimer: number | undefined;
let activeDragTarget = "playhead";
let activeProbeReqId = 0;
let activePreviewReqId = 0;
let activeFilmstripReqId = 0;
let activeTimelineToken = 0;
let activeTimelineReqId = 0;
let editorLifecycleGeneration = 0;
let timelineTrackOriginPageX: number | null = null;
let timelineTrackOriginPageY: number | null = null;
let previewBusy = false;
let lastLoopSeekTs = 0;
let pendingNativeSeekSec: number | null = null;
let editorVideoRef: { seek(seconds: number): void } | null = null;
let editorExitHandler: ((path: string, timeSec: number) => void) | null = null;

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function currentSnapshot(): RangeSnapshot {
  return {
    mode: clipMode(),
    startText: startSecText(),
    endText: endSecText(),
    cutStartText: cutStartText(),
    cutEndText: cutEndText(),
    speed: editorSpeed(),
    speedText: editorSpeedText(),
    multiCutEnabled: multiCutEnabled(),
    extraCuts: extraCuts().map((c) => ({ startText: c.startText, endText: c.endText })),
    snapKeyframes: snapKeyframes(),
  };
}

function pushUndoSnapshot() {
  const snap = currentSnapshot();
  undoHistory.update((h) => [...h.slice(-19), snap]);
  redoHistory.set([]);
}

function applySnapshot(snap: RangeSnapshot) {
  clipMode.set(snap.mode);
  startSecText.set(snap.startText);
  endSecText.set(snap.endText);
  cutStartText.set(snap.cutStartText);
  cutEndText.set(snap.cutEndText);
  const speed = normalizeEditorSpeed(snap.speed);
  editorSpeed.set(speed);
  editorSpeedText.set(snap.speedText ?? String(speed));
  multiCutEnabled.set(Boolean(snap.multiCutEnabled));
  extraCuts.set(
    Array.isArray(snap.extraCuts) && snap.extraCuts.length > 0
      ? snap.extraCuts.map((c) => ({ startText: c.startText, endText: c.endText }))
      : [{ startText: "1.0", endText: "2.0" }],
  );
  snapKeyframes.set(snap.snapKeyframes !== false);
  syncAutoOutputName();
}

function handleUndoRange() {
  const h = undoHistory();
  if (h.length === 0) return;
  const prev = h[h.length - 1];
  redoHistory.update((r) => [...r, currentSnapshot()]);
  undoHistory.set(h.slice(0, -1));
  applySnapshot(prev);
}

function handleRedoRange() {
  const r = redoHistory();
  if (r.length === 0) return;
  const next = r[r.length - 1];
  undoHistory.update((h) => [...h, currentSnapshot()]);
  redoHistory.set(r.slice(0, -1));
  applySnapshot(next);
}

function syncAutoOutputName() {
  if (outputNameEdited() || !videoPath()) return;
  const dur = probeInfo()?.durationSec ?? 0;
  if (multiCutEnabled()) {
    const mc = validateMultiCutRanges(dur, extraCuts());
    outputName.set(buildMultiCutOutputName(videoPath(), mc.ok ? mc.keptSegments.length : extraCuts().length));
    return;
  }
  const s = Number.parseFloat(startSecText()) || 0;
  const e = Number.parseFloat(endSecText()) || dur;
  const cs = Number.parseFloat(cutStartText()) || 0;
  const ce = Number.parseFloat(cutEndText()) || 0;
  outputName.set(buildDefaultOutputName(videoPath(), clipMode(), s, e, cs, ce));
}

function updateExtraCut(
  index: number,
  field: "startText" | "endText",
  value: string,
  recordUndo = true,
) {
  if (recordUndo) pushUndoSnapshot();
  extraCuts.update((list) =>
    list.map((cut, i) => (i === index ? { ...cut, [field]: value } : cut)),
  );
  syncAutoOutputName();
}

function addExtraCut() {
  pushUndoSnapshot();
  const dur = probeInfo()?.durationSec ?? 0;
  const list = extraCuts();
  const lastEnd = Number.parseFloat(list[list.length - 1]?.endText ?? "0") || 0;
  const start = Math.min(Math.max(0.1, lastEnd + 0.2), Math.max(0.1, dur - 0.3));
  const end = Math.min(Math.max(start + 0.5, start + 0.1), Math.max(start + 0.1, dur - 0.1));
  extraCuts.update((items) => [
    ...items,
    { startText: start.toFixed(1), endText: end.toFixed(1) },
  ]);
  syncAutoOutputName();
}

function removeExtraCut(index: number) {
  pushUndoSnapshot();
  extraCuts.update((list) => list.filter((_, i) => i !== index));
  syncAutoOutputName();
}

function stopTimelinePollTimer() {
  if (timelinePollTimer !== undefined) {
    clearInterval(timelinePollTimer);
    timelinePollTimer = undefined;
  }
}

function requestVideoTimeline(path: string, durationSec: number) {
  const generation = ++activeTimelineToken;
  stopTimelinePollTimer();
  timelineExtracting.set(true);
  timelineKeyframes.set([]);
  timelineAudioPeaks.set([]);
  timelinePeaksPerSec.set(20);
  activeTimelineReqId = 0;
  const tok = parseJson<AsyncRequestToken>(
    PixWitCore.requestVideoTimelineAsync(path, durationSec),
    { requestId: 0 },
  );
  if (tok.requestId <= 0) {
    timelineExtracting.set(false);
    studioStatus.set(tr("无法启动后台时间线提取", "Unable to start background timeline extraction"));
    return;
  }
  activeTimelineReqId = tok.requestId;
  timelinePollTimer = setInterval(() => {
    if (generation !== activeTimelineToken || videoPath() !== path || !timelineExtracting()) {
      stopTimelinePollTimer();
      return;
    }
    const asyncRes = parseJson<AsyncVideoTimelineResult>(PixWitCore.pollVideoTimeline(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      result: null,
    });
    if (!(asyncRes.ready && !asyncRes.inFlight && asyncRes.requestId === activeTimelineReqId && asyncRes.result)) {
      return;
    }
    stopTimelinePollTimer();
    timelineExtracting.set(false);
    const res = asyncRes.result;
    if (res.ok) {
      timelineKeyframes.set(Array.isArray(res.keyframesSec) ? res.keyframesSec : []);
      timelineAudioPeaks.set(Array.isArray(res.audioPeaks) ? res.audioPeaks : []);
      timelinePeaksPerSec.set(res.peaksPerSec > 0 ? res.peaksPerSec : 20);
    } else {
      timelineKeyframes.set([]);
      timelineAudioPeaks.set([]);
      timelinePeaksPerSec.set(20);
      studioStatus.set(res.message || tr("时间线提取失败", "Timeline extraction failed"));
    }
  }, 60);
}

function stopProbePollTimer() {
  if (probePollTimer !== undefined) {
    clearInterval(probePollTimer);
    probePollTimer = undefined;
  }
}

function stopPreviewPollTimer() {
  if (previewPollTimer !== undefined) {
    clearInterval(previewPollTimer);
    previewPollTimer = undefined;
  }
}

function stopFilmstripPollTimer() {
  if (filmstripPollTimer !== undefined) {
    clearInterval(filmstripPollTimer);
    filmstripPollTimer = undefined;
  }
}

function stopExportPolling() {
  if (exportPollTimer !== undefined) {
    clearInterval(exportPollTimer);
    exportPollTimer = undefined;
  }
}

function stopMediaBackgroundPollers() {
  if (frameSeekTimer !== undefined) {
    clearTimeout(frameSeekTimer);
    frameSeekTimer = undefined;
  }
  if (nativeSeekTimer !== undefined) {
    clearTimeout(nativeSeekTimer);
    nativeSeekTimer = undefined;
  }
  stopProbePollTimer();
  stopPreviewPollTimer();
  stopFilmstripPollTimer();
  stopTimelinePollTimer();
  previewBusy = false;
}

function stopPlayback() {
  isPlaying.set(false);
}

function requestPreviewFrameNow(tSec: number) {
  const path = videoPath();
  if (!path) return;
  const tok = parseJson<AsyncRequestToken>(PixWitCore.requestVideoPreviewAsync(path, tSec, 720), {
    requestId: 0,
  });
  if (tok.requestId <= 0) {
    previewError.set(tr("无法请求预览抽帧", "Unable to request preview frame"));
    return;
  }
  activePreviewReqId = tok.requestId;
  previewBusy = true;

  if (previewPollTimer === undefined) {
    previewPollTimer = setInterval(() => {
      const res = parseJson<AsyncFramePreviewResult>(PixWitCore.pollVideoPreview(), {
        ready: false,
        inFlight: false,
        requestId: 0,
        ok: false,
        timeSec: tSec,
        dataUrl: "",
        error: null,
      });
      if (res.requestId >= activePreviewReqId) {
        if (res.ok && res.dataUrl) {
          previewFrameUrl.set(res.dataUrl);
          previewError.set(null);
        } else if (res.ready && !res.ok) {
          previewError.set(res.error ?? tr("无法预览该时间点", "Unable to preview this timestamp"));
        }
        if (res.ready && !res.inFlight) {
          stopPreviewPollTimer();
          previewBusy = false;
        }
      } else if (!res.inFlight && res.ready) {
        stopPreviewPollTimer();
        previewBusy = false;
      }
    }, 60);
  }
}

function requestFilmstripAsync(path: string, durationSec: number) {
  const tok = parseJson<AsyncRequestToken>(PixWitCore.requestVideoFilmstripAsync(path, durationSec, 8), {
    requestId: 0,
  });
  if (tok.requestId <= 0) return;
  activeFilmstripReqId = tok.requestId;
  stopFilmstripPollTimer();
  filmstripPollTimer = setInterval(() => {
    const strip = parseJson<AsyncFilmstripResult>(PixWitCore.pollVideoFilmstrip(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      ok: false,
      frames: [],
      error: null,
    });
    if (strip.requestId >= activeFilmstripReqId && strip.ready && !strip.inFlight) {
      if (strip.ok) {
        filmstripFrames.set(strip.frames);
      }
      stopFilmstripPollTimer();
    } else if (!strip.inFlight && strip.requestId === 0) {
      stopFilmstripPollTimer();
    }
  }, 100);
}

function performEditorSeek(sec: number) {
  if (nativeVideoFailed()) {
    requestPreviewFrameNow(sec);
    return;
  }
  editorVideoRef?.seek(sec);
}

function flushEditorSeek(sec: number) {
  if (nativeSeekTimer !== undefined) {
    clearTimeout(nativeSeekTimer);
    nativeSeekTimer = undefined;
  }
  performEditorSeek(sec);
}

function seekPlayhead(nextSec: number, immediate = false) {
  const dur = probeInfo()?.durationSec ?? 0;
  if (dur <= 0) return;
  const clamped = Math.max(0, Math.min(dur, Number(nextSec.toFixed(2))));
  playheadSec.set(clamped);

  if (nativeSeekTimer !== undefined) {
    clearTimeout(nativeSeekTimer);
    nativeSeekTimer = undefined;
  }
  if (immediate) {
    flushEditorSeek(clamped);
  } else {
    nativeSeekTimer = setTimeout(() => {
      nativeSeekTimer = undefined;
      performEditorSeek(clamped);
    }, 55);
  }
}

function nativePlaybackReady(): boolean {
  return Boolean(videoPath() && probeInfo()?.ok && !nativeVideoFailed());
}

function togglePlayback() {
  const dur = probeInfo()?.durationSec ?? 0;
  if (dur <= 0.05 || !nativePlaybackReady()) return;
  if (isPlaying()) {
    stopPlayback();
    return;
  }
  let next = playheadSec();
  if (multiCutEnabled()) {
    const mc = validateMultiCutRanges(dur, extraCuts());
    if (mc.ok) {
      const inside = mc.cuts.find((c) => next >= c.startSec - 0.02 && next < c.endSec - 0.02);
      if (inside) next = inside.endSec;
      if (next >= dur - 0.05) next = mc.keptSegments[0]?.startSec ?? 0;
    }
  } else if (next >= dur - 0.05) {
    next = 0;
  }
  const val = validateClipRange({
    mode: clipMode(),
    durationSec: dur,
    startText: startSecText(),
    endText: endSecText(),
    cutStartText: cutStartText(),
    cutEndText: cutEndText(),
  });
  if (!multiCutEnabled() && val.ok) {
    if (clipMode() === "keep") {
      if (next < val.startSec || next >= val.endSec) next = val.startSec;
    } else if (next >= val.cutStart && next < val.cutEnd) {
      next = val.cutEnd;
    }
  }
  seekPlayhead(next, true);
  isPlaying.set(true);
}

function handleNativeLoad(e: { duration: number; size: { width: number; height: number } }) {
  videoLoaded.set(true);
  videoBuffering.set(false);
  nativeVideoFailed.set(false);
  const duration = Number.isFinite(e.duration) && e.duration > 0 ? e.duration : probeInfo()?.durationSec ?? 0;
  if (duration > 0) {
    const current = probeInfo();
    if (!current || Math.abs(current.durationSec - duration) > 0.05) {
      probeInfo.set(
        current
          ? {
              ...current,
              durationSec: duration,
              width: e.size?.width || current.width,
              height: e.size?.height || current.height,
            }
          : current,
      );
    }
  }
  const desired = pendingNativeSeekSec ?? playheadSec();
  pendingNativeSeekSec = null;
  const clamped = duration > 0 ? Math.max(0, Math.min(duration, desired)) : Math.max(0, desired);
  playheadSec.set(clamped);
  editorVideoRef?.seek(clamped);
}

function handleNativeProgress(e: { currentTime: number; duration: number }) {
  const dur = Number.isFinite(e.duration) && e.duration > 0 ? e.duration : probeInfo()?.durationSec ?? 0;
  if (dur <= 0) return;
  const nowT = Math.max(0, Math.min(dur, Number.isFinite(e.currentTime) ? e.currentTime : 0));
  if (isPlaying()) {
    const val = validateClipRange({
      mode: clipMode(),
      durationSec: dur,
      startText: startSecText(),
      endText: endSecText(),
      cutStartText: cutStartText(),
      cutEndText: cutEndText(),
    });
    const now = Date.now();
    if (!multiCutEnabled() && val.ok && now - lastLoopSeekTs >= 280) {
      if (clipMode() === "keep") {
        if (nowT < val.startSec - 0.05) {
          lastLoopSeekTs = now;
          seekPlayhead(val.startSec, true);
          return;
        }
        if (nowT >= val.endSec - 0.02) {
          lastLoopSeekTs = now;
          seekPlayhead(val.startSec, true);
          return;
        }
      } else if (nowT >= val.cutStart && nowT < val.cutEnd - 0.01) {
        lastLoopSeekTs = now;
        seekPlayhead(val.cutEnd, true);
        return;
      }
    }
    if (multiCutEnabled()) {
      const mc = validateMultiCutRanges(dur, extraCuts());
      if (mc.ok && now - lastLoopSeekTs >= 280) {
        const insideCut = mc.cuts.find((c) => nowT >= c.startSec - 0.02 && nowT < c.endSec - 0.02);
        if (insideCut) {
          lastLoopSeekTs = now;
          seekPlayhead(insideCut.endSec, true);
          return;
        }
        if (nowT >= dur - 0.02) {
          lastLoopSeekTs = now;
          seekPlayhead(mc.keptSegments[0]?.startSec ?? 0, true);
          return;
        }
      }
    }
  }
  playheadSec.set(Number(nowT.toFixed(2)));
}

function handleNativeEnd() {
  stopPlayback();
  const dur = probeInfo()?.durationSec ?? 0;
  if (dur > 0) {
    playheadSec.set(dur);
  }
}

function handleNativeError(e: { message: string; code?: string }) {
  stopPlayback();
  videoLoaded.set(false);
  videoBuffering.set(false);
  nativeVideoFailed.set(true);
  previewFrameUrl.set("");
  studioError.set(false);
  studioStatus.set(tr(
    `原生播放器不可用（${e.code || e.message || tr("解码失败", "decode failed")}），已切换为静态帧预览`,
    `Native player unavailable (${e.code || e.message || "decode failed"}); using still-frame preview`,
  ));
  requestPreviewFrameNow(playheadSec());
}

function snapPlayheadForKeyframe(): number {
  const total = probeInfo()?.durationSec ?? 0;
  return resolveEditorSnapTime(
    playheadSec(),
    snapKeyframes(),
    timelineKeyframes(),
    total,
    0.35,
  );
}

function setInPointFromPlayhead() {
  const t = snapPlayheadForKeyframe().toFixed(1);
  pushUndoSnapshot();
  if (clipMode() === "keep") startSecText.set(t);
  else cutStartText.set(t);
  syncAutoOutputName();
}

function setOutPointFromPlayhead() {
  const t = snapPlayheadForKeyframe().toFixed(1);
  pushUndoSnapshot();
  if (clipMode() === "keep") endSecText.set(t);
  else cutEndText.set(t);
  syncAutoOutputName();
}

function stopAllEditorWorkers() {
  stopExportPolling();
  stopMediaBackgroundPollers();
  stopPlayback();
  timelineTrackOriginPageX = null;
  timelineTrackOriginPageY = null;
  editorVideoRef = null;
  pendingNativeSeekSec = null;
  videoLoaded.set(false);
  videoBuffering.set(false);
}

/**
 * Loads a video into the embedded editor. Probing runs on the native probe worker
 * and is polled asynchronously; ordinary playback stays on the native <Video>.
 */
export function prepareEditorSession(
  path: string,
  startTimeSec = 0,
  onExit: ((path: string, timeSec: number) => void) | null = editorExitHandler,
) {
  const trimmed = path.trim();
  if (!trimmed) return;

  const sessionGeneration = ++editorLifecycleGeneration;
  stopAllEditorWorkers();
  if (exportJob()?.active) {
    const cancelled = parseJson<ExportJobStatus>(PixWitCore.cancelMediaExport(), {
      ok: false,
      active: false,
      jobId: 0,
      stage: "cancelled",
      progress: 0,
      etaSec: 0,
      elapsedMs: 0,
      outputPath: "",
      outputSize: 0,
      outputDurationSec: 0,
      format: exportFormat(),
      message: tr("正在取消导出...", "Cancelling export..."),
    });
    exportJob.set(cancelled);
  }
  editorExitHandler = onExit;

  const split = splitFilePath(trimmed);
  videoPath.set(trimmed);
  outputDir.set(split.dir);
  exportJob.set(null);
  studioError.set(false);
  studioStatus.set(tr("正在解析视频...", "Probing video..."));
  probeInfo.set(null);
  probeLoading.set(true);
  nativeVideoFailed.set(false);
  previewFrameUrl.set("");
  previewError.set(null);
  filmstripFrames.set([]);
  timelineKeyframes.set([]);
  timelineAudioPeaks.set([]);
  timelineExtracting.set(false);
  multiCutEnabled.set(false);
  editorSpeed.set(1);
  editorSpeedText.set("1");
  extraCuts.set([{ startText: "1.0", endText: "2.0" }]);
  undoHistory.set([]);
  redoHistory.set([]);
  outputNameEdited.set(false);
  activePreviewReqId = 0;
  activeFilmstripReqId = 0;
  lastLoopSeekTs = 0;
  const initialTime = Number.isFinite(startTimeSec) ? Math.max(0, startTimeSec) : 0;
  pendingNativeSeekSec = initialTime;
  playheadSec.set(initialTime);

  const tok = parseJson<AsyncRequestToken>(PixWitCore.requestVideoProbeAsync(trimmed), { requestId: 0 });
  if (tok.requestId <= 0) {
    probeLoading.set(false);
    studioError.set(true);
    studioStatus.set(tr("无法启动异步视频探测", "Unable to start async video probing"));
    return;
  }
  activeProbeReqId = tok.requestId;
  stopProbePollTimer();
  probePollTimer = setInterval(() => {
    if (sessionGeneration !== editorLifecycleGeneration) {
      stopProbePollTimer();
      return;
    }
    const res = parseJson<AsyncVideoProbeResult>(PixWitCore.pollVideoProbe(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      result: null,
    });
    if (res.requestId < activeProbeReqId) {
      return;
    }
    if (!res.ready || res.inFlight) {
      return;
    }
    stopProbePollTimer();
    probeLoading.set(false);

    const probe = res.result ?? {
      ok: false,
      path: trimmed,
      durationSec: 0,
      width: 0,
      height: 0,
      fileSize: 0,
      hasAudio: false,
      error: tr("视频解析失败", "Video probing failed"),
    };
    probeInfo.set(probe);
    if (probe.ok) {
      if (!timelineOrientationPinned() && probe.width > 0 && probe.height > 0) {
        timelineOrientation.set(probe.height > probe.width ? "vertical" : "horizontal");
      }
      startSecText.set("0.0");
      endSecText.set(probe.durationSec.toFixed(1));
      const midStart = Math.max(0.2, Number((probe.durationSec * 0.3).toFixed(1)));
      const midEnd = Math.min(
        Math.max(midStart + 0.2, Number((probe.durationSec * 0.6).toFixed(1))),
        Math.max(0.3, Number((probe.durationSec - 0.15).toFixed(1))),
      );
      cutStartText.set(`${midStart.toFixed(1)}`);
      cutEndText.set(`${midEnd.toFixed(1)}`);
      extraCuts.set([
        { startText: midStart.toFixed(1), endText: Math.max(midStart + 0.1, midEnd).toFixed(1) },
      ]);
      const resumed = Math.max(0, Math.min(probe.durationSec, initialTime));
      pendingNativeSeekSec = resumed;
      playheadSec.set(resumed);
      syncAutoOutputName();
      studioError.set(false);
      studioStatus.set(tr("已就绪：可拖动时间轴或播放预览，确认区间后导出", "Ready: drag the timeline or preview, then export"));

      setTimeout(() => {
        if (sessionGeneration !== editorLifecycleGeneration || videoPath() !== trimmed) return;
        requestFilmstripAsync(trimmed, probe.durationSec);
        requestVideoTimeline(trimmed, probe.durationSec);
      }, 10);
    } else {
      studioError.set(true);
      studioStatus.set(probe.error ?? tr("解析视频失败", "Video probing failed"));
    }
  }, 50);
}

function handlePickVideo() {
  openVideoPicker({
    initialPath: splitFilePath(videoPath()).dir,
    onSelect: (chosen) => prepareEditorSession(chosen, 0, editorExitHandler),
  });
}

function handleStartExport() {
  const path = videoPath();
  const dur = probeInfo()?.durationSec ?? 0;
  if (!path || exportJob()?.active) return;

  const val = validateClipRange({
    mode: clipMode(),
    durationSec: dur,
    startText: startSecText(),
    endText: endSecText(),
    cutStartText: cutStartText(),
    cutEndText: cutEndText(),
  });
  const useMulti = multiCutEnabled();
  const multiVal = validateMultiCutRanges(dur, extraCuts());
  if (useMulti && !multiVal.ok) {
    studioError.set(true);
    studioStatus.set(multiVal.error ?? tr("请修正多段删减区间后再导出", "Fix the multi-cut ranges before exporting"));
    return;
  }
  if (!useMulti && !val.ok) {
    studioError.set(true);
    studioStatus.set(val.startError ?? val.endError ?? tr("请修正时间范围后再导出", "Fix the time range before exporting"));
    return;
  }

  stopPlayback();
  const parsedSpeed = Number.parseFloat(editorSpeedText());
  if (!Number.isFinite(parsedSpeed) || parsedSpeed < 0.25 || parsedSpeed > 4) {
    studioError.set(true);
    studioStatus.set(tr("倍速需在 0.25–4 之间，请修正后再导出", "Speed must be between 0.25 and 4; fix it before exporting"));
    return;
  }
  studioError.set(false);
  const speed = normalizeEditorSpeed(parsedSpeed);
  const req = {
    inputPath: path,
    format: exportFormat(),
    mode: useMulti ? ("keep" as const) : clipMode(),
    startSec: useMulti ? 0 : val.startSec,
    endSec: useMulti ? dur : val.endSec,
    cutStart: useMulti ? 0 : val.cutStart,
    cutEnd: useMulti ? 0 : val.cutEnd,
    segments: useMulti
      ? multiVal.keptSegments.map((seg) => ({ startSec: seg.startSec, endSec: seg.endSec }))
      : [],
    speed,
    fps: gifFps(),
    maxWidth: gifWidth(),
    mp4Crf: mp4Crf(),
    keepAudio: keepAudio() && Boolean(probeInfo()?.hasAudio),
    outputDir: outputDir(),
    outputName: outputName(),
    conflictPolicy: conflictPolicy(),
  };

  const initial = parseJson<ExportJobStatus>(PixWitCore.startMediaExport(JSON.stringify(req)), {
    ok: false,
    active: false,
    jobId: 0,
    stage: "failed",
    progress: 0,
    etaSec: 0,
    elapsedMs: 0,
    outputPath: "",
    outputSize: 0,
    outputDurationSec: 0,
    format: exportFormat(),
    message: tr("启动导出失败", "Unable to start export"),
  });
  exportJob.set(initial);
  studioStatus.set(initial.message);
  studioError.set(!initial.ok && !initial.active);

  if (initial.active) {
    stopExportPolling();
    setWindowTaskbarProgress("gallery-viewer", initial.progress, "normal");
    exportPollTimer = setInterval(() => {
      const st = parseJson<ExportJobStatus>(PixWitCore.getMediaExportStatus(), initial);
      exportJob.set(st);
      studioStatus.set(st.message);
      if (st.active) {
        setWindowTaskbarProgress("gallery-viewer", st.progress, "normal");
      } else {
        stopExportPolling();
        studioError.set(!st.ok);
        clearWindowTaskbarProgress("gallery-viewer", { requestAttention: st.ok });
      }
    }, 120);
  } else {
    clearWindowTaskbarProgress("gallery-viewer");
  }
}

function handleCancelExport() {
  const st = parseJson<ExportJobStatus>(PixWitCore.cancelMediaExport(), {
    ok: false,
    active: false,
    jobId: 0,
    stage: "cancelled",
    progress: 0,
    etaSec: 0,
    elapsedMs: 0,
    outputPath: "",
    outputSize: 0,
    outputDurationSec: 0,
    format: exportFormat(),
    message: tr("正在取消导出...", "Cancelling export..."),
  });
  exportJob.set(st);
  studioStatus.set(st.message);
  clearWindowTaskbarProgress("gallery-viewer");
}

function formatFileSize(bytes: number): string {
  if (bytes <= 0) return "--";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Clears every editor timer/poller and detaches the mounted player.
 * Leaving the editor cancels any active export so playback mode never keeps
 * background work running.
 */
export function cleanupEditorSession(cancelExportIfBusy = true) {
  editorLifecycleGeneration += 1;
  if (cancelExportIfBusy && exportJob()?.active) {
    try {
      PixWitCore.cancelMediaExport();
    } catch {
      // Best effort: the native side owns job teardown.
    }
  }
  clearWindowTaskbarProgress("gallery-viewer");
  stopAllEditorWorkers();
  editorExitHandler = null;
  videoPath.set("");
  probeInfo.set(null);
  previewFrameUrl.set("");
  previewError.set(null);
  filmstripFrames.set([]);
  timelineKeyframes.set([]);
  timelineAudioPeaks.set([]);
  timelinePeaksPerSec.set(20);
  undoHistory.set([]);
  redoHistory.set([]);
  extraCuts.set([]);
  exportJob.set(null);
  outputName.set("");
  activeProbeReqId = 0;
  activePreviewReqId = 0;
  activeFilmstripReqId = 0;
  activeTimelineToken += 1;
  activeTimelineReqId = 0;
  activeDragTarget = "playhead";
  pendingNativeSeekSec = null;
  lastLoopSeekTs = 0;
  stopTimelinePollTimer();
  timelineExtracting.set(false);
  timelineOrientationPinned.set(false);
  showShortcutsBar.set(false);
  previewBusy = false;
  probeLoading.set(false);
  isPlaying.set(false);
}

function exitMediaEditor() {
  const path = videoPath();
  const time = playheadSec();
  const handler = editorExitHandler;
  cleanupEditorSession(true);
  handler?.(path, time);
}

/** Handles editor shortcuts from the viewer root while edit mode is active. */
export function handleEditorKeyDown(e: {
  key: string;
  modifiers: { control?: boolean; platform?: boolean; alt?: boolean; shift?: boolean };
}): boolean {
  const mod = Boolean(e.modifiers?.control || e.modifiers?.platform);
  const k = e.key;
  if (k === "Escape") {
    if (showShortcutsBar()) {
      showShortcutsBar.set(false);
      return true;
    }
    exitMediaEditor();
    return true;
  }
  if (k === " " || k === "Space") {
    togglePlayback();
    return true;
  }
  if (k === "ArrowLeft") {
    seekPlayhead(playheadSec() - 1, true);
    return true;
  }
  if (k === "ArrowRight") {
    seekPlayhead(playheadSec() + 1, true);
    return true;
  }
  if (k === "i" || k === "I") {
    setInPointFromPlayhead();
    return true;
  }
  if (k === "o" || k === "O") {
    setOutPointFromPlayhead();
    return true;
  }
  if (k === "s" || k === "S") {
    const options = EDITOR_SPEED_OPTIONS;
    const curIdx = options.findIndex((sp) => Math.abs(sp - editorSpeed()) < 1e-6);
    const next = options[(curIdx + 1) % options.length];
    pushUndoSnapshot();
    editorSpeed.set(next);
    editorSpeedText.set(String(next));
    studioStatus.set(tr(`播放与导出倍速已设为 ${next}x`, `Playback and export speed set to ${next}x`));
    return true;
  }
  if (k === "m" || k === "M") {
    pushUndoSnapshot();
    multiCutEnabled.set(!multiCutEnabled());
    syncAutoOutputName();
    studioStatus.set(multiCutEnabled() ? tr("已启用多段删减", "Multi-cut enabled") : tr("已切换回单段剪辑", "Switched to single-range editing"));
    return true;
  }
  if (k === "Enter" && !exportJob()?.active && probeInfo()?.ok) {
    handleStartExport();
    return true;
  }
  if (mod && (k === "z" || k === "Z")) {
    handleUndoRange();
    return true;
  }
  if (mod && (k === "y" || k === "Y")) {
    handleRedoRange();
    return true;
  }
  return false;
}

export function MediaEditorPanel() {
  const p = () => probeInfo();
  const dur = () => (p()?.ok ? p()!.durationSec : 0);
  const split = () => splitFilePath(videoPath());

  const rangeVal = () =>
    validateClipRange({
      mode: clipMode(),
      durationSec: dur(),
      startText: startSecText(),
      endText: endSecText(),
      cutStartText: cutStartText(),
      cutEndText: cutEndText(),
    });

  const multiVal = () => validateMultiCutRanges(dur(), extraCuts());
  const activeDurationSec = () => {
    if (multiCutEnabled()) {
      const mv = multiVal();
      return mv.ok ? mv.totalKeptSec : 0;
    }
    return rangeVal().ok ? rangeVal().expectedDurationSec : 0;
  };
  const est = () =>
    estimateExportMetrics({
      format: exportFormat(),
      durationSec: durationAtSpeed(activeDurationSec(), editorSpeed()),
      width: p()?.width ?? 0,
      height: p()?.height ?? 0,
      fps: gifFps(),
      maxWidth: gifWidth(),
      mp4Crf: mp4Crf(),
    });
  const exportReady = () =>
    Boolean(p()?.ok) && speedTextValid() && (multiCutEnabled() ? multiVal().ok : rangeVal().ok);

  const job = () => exportJob();
  const isBusy = () => Boolean(job()?.active);
  const finishedOk = () => Boolean(job() && !job()!.active && job()!.ok && job()!.stage === "completed");

  const applySpeedPreset = (sp: number) => {
    const norm = normalizeEditorSpeed(sp);
    if (Math.abs(norm - editorSpeed()) > 1e-6) pushUndoSnapshot();
    editorSpeed.set(norm);
    editorSpeedText.set(String(norm));
    studioStatus.set(tr(`播放与导出倍速已设为 ${norm}x`, `Playback and export speed set to ${norm}x`));
  };

  const applySpeedText = (raw: string) => {
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed) || parsed < 0.25 || parsed > 4) {
      editorSpeedText.set(raw);
      return;
    }
    const norm = normalizeEditorSpeed(parsed);
    if (Math.abs(norm - editorSpeed()) > 1e-6) {
      pushUndoSnapshot();
      editorSpeed.set(norm);
      studioStatus.set(tr(`播放与导出倍速已设为 ${norm}x`, `Playback and export speed set to ${norm}x`));
    }
    editorSpeedText.set(raw);
  };

  const speedTextValid = () => {
    const parsed = Number.parseFloat(editorSpeedText());
    return Number.isFinite(parsed) && parsed >= 0.25 && parsed <= 4;
  };

  const activeStartSec = () => {
    const v = rangeVal();
    if (multiCutEnabled()) return 0;
    return clipMode() === "keep" ? v.startSec : v.cutStart;
  };
  const activeEndSec = () => {
    const v = rangeVal();
    if (multiCutEnabled()) return dur();
    return clipMode() === "keep" ? v.endSec : v.cutEnd;
  };

  const isVerticalTimeline = () => timelineOrientation() === "vertical";

  const trackLength = () => Math.max(120, isVerticalTimeline() ? timelineHeight() : timelineWidth());

  const secFromPos = (pos: number) => {
    const total = dur();
    if (total <= 0) return 0;
    const len = trackLength();
    return Math.max(0, Math.min(total, (pos / len) * total));
  };

  const snapSec = (rawSec: number, total: number) =>
    resolveEditorSnapTime(rawSec, snapKeyframes(), timelineKeyframes(), total, 0.35);

  const updateBoundaryFromPos = (pos: number) => {
    const total = dur();
    if (total <= 0.1) return;
    const rawSec = Number(secFromPos(pos).toFixed(1));
    const sec = snapSec(rawSec, total);
    if (activeDragTarget.startsWith("cut:")) {
      const [, idxText, field] = activeDragTarget.split(":");
      const idx = Number.parseInt(idxText, 10);
      const list = extraCuts();
      const cur = list[idx];
      if (cur) {
        const prevEnd = idx > 0 ? Number.parseFloat(list[idx - 1].endText) || 0 : 0;
        const nextStart =
          idx + 1 < list.length ? Number.parseFloat(list[idx + 1].startText) || total : total;
        const selfStart = Number.parseFloat(cur.startText) || 0;
        const selfEnd = Number.parseFloat(cur.endText) || total;
        if (field === "start") {
          const upper = Math.max(0, Math.min(selfEnd - 0.05, nextStart - 0.05));
          const nextVal = Math.max(prevEnd + 0.05, Math.min(upper, sec));
          updateExtraCut(idx, "startText", nextVal.toFixed(1), false);
          seekPlayhead(nextVal, false);
        } else {
          const lower = Math.max(selfStart + 0.05, prevEnd + 0.05);
          const upper = Math.max(lower, nextStart - 0.05);
          const nextVal = Math.max(lower, Math.min(upper, sec));
          updateExtraCut(idx, "endText", nextVal.toFixed(1), false);
          seekPlayhead(nextVal, false);
        }
      }
      return;
    }
    if (activeDragTarget === "playhead" || multiCutEnabled()) {
      seekPlayhead(sec, false);
      return;
    }
    if (clipMode() === "keep") {
      const curEnd = Number.parseFloat(endSecText()) || total;
      const curStart = Number.parseFloat(startSecText()) || 0;
      if (activeDragTarget === "in") {
        startSecText.set(Math.min(sec, Math.max(0, curEnd - 0.1)).toFixed(1));
      } else {
        endSecText.set(Math.max(sec, Math.min(total, curStart + 0.1)).toFixed(1));
      }
      seekPlayhead(sec, false);
    } else {
      const curCs = Number.parseFloat(cutStartText()) || 0.2;
      const curCe = Number.parseFloat(cutEndText()) || total - 0.2;
      if (activeDragTarget === "in") {
        cutStartText.set(Math.max(0.1, Math.min(sec, curCe - 0.2)).toFixed(1));
      } else {
        cutEndText.set(Math.min(total - 0.1, Math.max(sec, curCs + 0.2)).toFixed(1));
      }
      seekPlayhead(sec, false);
    }
    syncAutoOutputName();
  };

  const timelinePan = PanResponder.create({
    onStartShouldSetPanResponder: () => dur() > 0,
    onMoveShouldSetPanResponder: () => dur() > 0,
    onPanResponderGrant: (e) => {
      const total = dur();
      if (total <= 0) return;
      timelineTrackOriginPageX = captureTrackOriginPageX(e);
      timelineTrackOriginPageY = captureTrackOriginPageY(e);
      const pointerPos = isVerticalTimeline()
        ? trackYFromPointer(e, timelineTrackOriginPageY)
        : trackXFromPointer(e, timelineTrackOriginPageX);
      const len = trackLength();
      const inPos = (activeStartSec() / total) * len;
      const outPos = (activeEndSec() / total) * len;
      if (multiCutEnabled()) {
        let picked: { idx: number; field: "start" | "end"; dist: number } | null = null;
        for (let idx = 0; idx < extraCuts().length; idx += 1) {
          const cut = extraCuts()[idx];
          const cs = Number.parseFloat(cut.startText);
          const ce = Number.parseFloat(cut.endText);
          if (Number.isFinite(cs)) {
            const d = Math.abs(pointerPos - (Math.max(0, Math.min(total, cs)) / total) * len);
            if (d <= 12 && (!picked || d < picked.dist)) picked = { idx, field: "start", dist: d };
          }
          if (Number.isFinite(ce)) {
            const d = Math.abs(pointerPos - (Math.max(0, Math.min(total, ce)) / total) * len);
            if (d <= 12 && (!picked || d < picked.dist)) picked = { idx, field: "end", dist: d };
          }
        }
        if (picked) {
          pushUndoSnapshot();
          activeDragTarget = `cut:${picked.idx}:${picked.field}`;
        } else {
          activeDragTarget = "playhead";
        }
        updateBoundaryFromPos(pointerPos);
        return;
      }
      if (Math.abs(pointerPos - inPos) <= 12) {
        pushUndoSnapshot();
        activeDragTarget = "in";
      } else if (Math.abs(pointerPos - outPos) <= 12) {
        pushUndoSnapshot();
        activeDragTarget = "out";
      } else {
        activeDragTarget = "playhead";
      }
      updateBoundaryFromPos(pointerPos);
    },
    onPanResponderMove: (e) => {
      const pointerPos = isVerticalTimeline()
        ? trackYFromPointer(e, timelineTrackOriginPageY)
        : trackXFromPointer(e, timelineTrackOriginPageX);
      updateBoundaryFromPos(pointerPos);
    },
    onPanResponderRelease: () => {
      timelineTrackOriginPageX = null;
      timelineTrackOriginPageY = null;
      flushEditorSeek(playheadSec());
      activeDragTarget = "playhead";
    },
    onPanResponderTerminate: () => {
      timelineTrackOriginPageX = null;
      timelineTrackOriginPageY = null;
      activeDragTarget = "playhead";
    },
  });

  const posFromSec = (sec: number) => {
    const total = dur();
    const len = trackLength();
    if (total <= 0) return 0;
    return Math.round(Math.max(0, Math.min(len, (sec / total) * len)));
  };

  const renderTimelineTrack = (M: ReturnType<typeof getTheme>, vertical: boolean) => {
    const totalLen = trackLength();
    const waveSize = 24;
    return (
      <View
        onLayout={(e) => {
          if (vertical) {
            if (e.bounds.size.height > 120) timelineHeight.set(e.bounds.size.height);
          } else if (e.bounds.size.width > 120) {
            timelineWidth.set(e.bounds.size.width);
          }
        }}
        {...timelinePan.panHandlers}
        style={{
          flex: vertical ? 1 : undefined,
          height: vertical ? undefined : 68,
          borderRadius: 8,
          backgroundColor: M.bgWell,
          borderWidth: 1,
          borderColor: M.borderHairline,
          overflow: "hidden",
          position: "relative",
          cursor: dur() > 0 ? "pointer" : "default",
          // Keep the track as the stable gesture target; visuals below are hit-transparent.
          pointerEvents: "box-only",
        }}
      >
        {/* 缩略图胶片条（按原比例显示，避免竖屏画面被裁成扁条） */}
        <View
          style={
            vertical
              ? {
                  position: "absolute",
                  left: 0,
                  right: waveSize,
                  top: 0,
                  bottom: 0,
                  flexDirection: "column",
                  backgroundColor: "rgba(10, 10, 14, 0.32)",
                  pointerEvents: "none",
                }
              : {
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: 0,
                  bottom: waveSize,
                  flexDirection: "row",
                  backgroundColor: "rgba(10, 10, 14, 0.32)",
                  pointerEvents: "none",
                }
          }
        >
          {filmstripFrames().map((frame) => (
            <Image
              src={frame.dataUrl}
              style={
                vertical
                  ? { flex: 1, width: "100%", objectFit: "contain", pointerEvents: "none" }
                  : { flex: 1, height: "100%", objectFit: "contain", pointerEvents: "none" }
              }
            />
          ))}
        </View>

        {/* 音频波形条 */}
        <View
          style={
            vertical
              ? {
                  position: "absolute",
                  right: 0,
                  top: 0,
                  bottom: 0,
                  width: waveSize,
                  backgroundColor: "rgba(10, 10, 14, 0.72)",
                  overflow: "hidden",
                  pointerEvents: "none",
                }
              : {
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: waveSize,
                  backgroundColor: "rgba(10, 10, 14, 0.72)",
                  overflow: "hidden",
                  pointerEvents: "none",
                }
          }
        >
          {audioWaveformBars(
            timelineAudioPeaks(),
            timelinePeaksPerSec(),
            dur(),
            totalLen,
          ).map((bar) => (
            <View
              style={
                vertical
                  ? {
                      position: "absolute",
                      top: Math.round(bar.leftRatio * totalLen),
                      right: 2,
                      height: Math.max(1, Math.round(bar.widthRatio * totalLen) - 1),
                      width: Math.max(2, Math.round(bar.peak * (waveSize - 4))),
                      borderRadius: 1,
                      backgroundColor: M.violetTint,
                    }
                  : {
                      position: "absolute",
                      left: Math.round(bar.leftRatio * totalLen),
                      bottom: 2,
                      width: Math.max(1, Math.round(bar.widthRatio * totalLen) - 1),
                      height: Math.max(1, Math.round(bar.peak * (waveSize - 4))),
                      borderRadius: 1,
                      backgroundColor: M.violetTint,
                    }
              }
            />
          ))}
        </View>

        {/* 关键帧刻度 */}
        {dur() > 0
          ? timelineKeyframes().slice(0, 800).map((kf) => (
              <View
                style={
                  vertical
                    ? {
                        position: "absolute",
                        top: posFromSec(kf),
                        left: 0,
                        right: waveSize,
                        height: 1,
                        backgroundColor: "rgba(196, 181, 253, 0.5)",
                        pointerEvents: "none",
                      }
                    : {
                        position: "absolute",
                        left: posFromSec(kf),
                        top: 0,
                        bottom: waveSize,
                        width: 1,
                        backgroundColor: "rgba(196, 181, 253, 0.5)",
                        pointerEvents: "none",
                      }
                }
              />
            ))
          : null}

        {/* 保留 / 删段可视化遮罩 */}
        {dur() > 0
          ? (() => {
              if (multiCutEnabled()) {
                const mv = multiVal();
                return (
                  <>
                    {mv.ok
                      ? mv.keptSegments.map((seg) => {
                          const startP = posFromSec(seg.startSec);
                          const spanP = Math.max(2, posFromSec(seg.endSec) - startP);
                          return (
                            <View
                              style={
                                vertical
                                  ? {
                                      position: "absolute",
                                      top: startP,
                                      height: spanP,
                                      left: 0,
                                      right: 0,
                                      borderLeftWidth: 2,
                                      borderRightWidth: 2,
                                      borderColor: M.accentHover,
                                      backgroundColor: "rgba(255,255,255,0.04)",
                                      pointerEvents: "none",
                                    }
                                  : {
                                      position: "absolute",
                                      left: startP,
                                      width: spanP,
                                      top: 0,
                                      bottom: 0,
                                      borderTopWidth: 2,
                                      borderBottomWidth: 2,
                                      borderColor: M.accentHover,
                                      backgroundColor: "rgba(255,255,255,0.04)",
                                      pointerEvents: "none",
                                    }
                              }
                            />
                          );
                        })
                      : null}
                    {mv.ok
                      ? mv.cuts.map((cut) => {
                          const startP = posFromSec(cut.startSec);
                          const spanP = Math.max(3, posFromSec(cut.endSec) - startP);
                          return (
                            <View
                              style={
                                vertical
                                  ? {
                                      position: "absolute",
                                      top: startP,
                                      height: spanP,
                                      left: 0,
                                      right: 0,
                                      backgroundColor: "rgba(244, 63, 94, 0.42)",
                                      borderTopWidth: 2,
                                      borderBottomWidth: 2,
                                      borderColor: "#FB7185",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      pointerEvents: "none",
                                    }
                                  : {
                                      position: "absolute",
                                      left: startP,
                                      width: spanP,
                                      top: 0,
                                      bottom: 0,
                                      backgroundColor: "rgba(244, 63, 94, 0.42)",
                                      borderLeftWidth: 2,
                                      borderRightWidth: 2,
                                      borderColor: "#FB7185",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      pointerEvents: "none",
                                    }
                              }
                            >
                              <Text style={{ color: M.textOnAccent, fontSize: 10, fontWeight: "600" }}>{tr("删", "Del")}</Text>
                            </View>
                          );
                        })
                      : null}
                    {mv.ok
                      ? mv.cuts.map((cut) => {
                          const startP = posFromSec(cut.startSec);
                          const endP = posFromSec(cut.endSec);
                          return (
                            <>
                              <View
                                style={
                                  vertical
                                    ? {
                                        position: "absolute",
                                        top: Math.max(0, startP - 4),
                                        height: 8,
                                        left: 0,
                                        right: waveSize,
                                        borderRadius: 3,
                                        backgroundColor: M.accentSolid,
                                        borderWidth: 1,
                                        borderColor: M.textOnAccent,
                                        pointerEvents: "none",
                                      }
                                    : {
                                        position: "absolute",
                                        left: Math.max(0, startP - 4),
                                        width: 8,
                                        top: 0,
                                        bottom: waveSize,
                                        borderRadius: 3,
                                        backgroundColor: M.accentSolid,
                                        borderWidth: 1,
                                        borderColor: M.textOnAccent,
                                        pointerEvents: "none",
                                      }
                                }
                              />
                              <View
                                style={
                                  vertical
                                    ? {
                                        position: "absolute",
                                        top: Math.max(0, endP - 4),
                                        height: 8,
                                        left: 0,
                                        right: waveSize,
                                        borderRadius: 3,
                                        backgroundColor: M.accentSolid,
                                        borderWidth: 1,
                                        borderColor: M.textOnAccent,
                                        pointerEvents: "none",
                                      }
                                    : {
                                        position: "absolute",
                                        left: Math.max(0, endP - 4),
                                        width: 8,
                                        top: 0,
                                        bottom: waveSize,
                                        borderRadius: 3,
                                        backgroundColor: M.accentSolid,
                                        borderWidth: 1,
                                        borderColor: M.textOnAccent,
                                        pointerEvents: "none",
                                      }
                                }
                              />
                            </>
                          );
                        })
                      : null}
                  </>
                );
              }
              const startP = posFromSec(activeStartSec());
              const endP = posFromSec(activeEndSec());
              const spanP = Math.max(4, endP - startP);
              const tailOverlay = Math.max(0, totalLen - endP);
              if (clipMode() === "keep") {
                return (
                  <>
                    <View
                      style={
                        vertical
                          ? { position: "absolute", top: 0, left: 0, right: 0, height: startP, backgroundColor: "rgba(0,0,0,0.62)", pointerEvents: "none" }
                          : { position: "absolute", left: 0, top: 0, bottom: 0, width: startP, backgroundColor: "rgba(0,0,0,0.62)", pointerEvents: "none" }
                      }
                    />
                    <View
                      style={
                        vertical
                          ? { position: "absolute", top: endP, left: 0, right: 0, height: tailOverlay, backgroundColor: "rgba(0,0,0,0.62)", pointerEvents: "none" }
                          : { position: "absolute", left: endP, top: 0, bottom: 0, width: tailOverlay, backgroundColor: "rgba(0,0,0,0.62)", pointerEvents: "none" }
                      }
                    />
                    <View
                      style={
                        vertical
                          ? {
                              position: "absolute",
                              top: startP,
                              height: spanP,
                              left: 0,
                              right: 0,
                              borderLeftWidth: 2,
                              borderRightWidth: 2,
                              borderTopWidth: 4,
                              borderBottomWidth: 4,
                              borderColor: M.accentHover,
                              backgroundColor: "rgba(255,255,255,0.05)",
                              pointerEvents: "none",
                            }
                          : {
                              position: "absolute",
                              left: startP,
                              width: spanP,
                              top: 0,
                              bottom: 0,
                              borderTopWidth: 2,
                              borderBottomWidth: 2,
                              borderLeftWidth: 4,
                              borderRightWidth: 4,
                              borderColor: M.accentHover,
                              backgroundColor: "rgba(255,255,255,0.05)",
                              pointerEvents: "none",
                            }
                      }
                    />
                  </>
                );
              }
              return (
                <>
                  <View
                    style={
                      vertical
                        ? { position: "absolute", top: 0, left: 0, right: 0, height: startP, borderLeftWidth: 2, borderRightWidth: 2, borderColor: M.accentHover, pointerEvents: "none" }
                        : { position: "absolute", left: 0, top: 0, bottom: 0, width: startP, borderTopWidth: 2, borderBottomWidth: 2, borderColor: M.accentHover, pointerEvents: "none" }
                    }
                  />
                  <View
                    style={
                      vertical
                        ? { position: "absolute", top: endP, left: 0, right: 0, height: tailOverlay, borderLeftWidth: 2, borderRightWidth: 2, borderColor: M.accentHover, pointerEvents: "none" }
                        : { position: "absolute", left: endP, top: 0, bottom: 0, width: tailOverlay, borderTopWidth: 2, borderBottomWidth: 2, borderColor: M.accentHover, pointerEvents: "none" }
                    }
                  />
                  <View
                    style={
                      vertical
                        ? {
                            position: "absolute",
                            top: startP,
                            height: spanP,
                            left: 0,
                            right: 0,
                            backgroundColor: "rgba(244, 63, 94, 0.42)",
                            borderTopWidth: 3,
                            borderBottomWidth: 3,
                            borderColor: "#FB7185",
                            alignItems: "center",
                            justifyContent: "center",
                            pointerEvents: "none",
                          }
                        : {
                            position: "absolute",
                            left: startP,
                            width: spanP,
                            top: 0,
                            bottom: 0,
                            backgroundColor: "rgba(244, 63, 94, 0.42)",
                            borderLeftWidth: 3,
                            borderRightWidth: 3,
                            borderColor: "#FB7185",
                            alignItems: "center",
                            justifyContent: "center",
                            pointerEvents: "none",
                          }
                    }
                  >
                    <Text style={{ color: M.textOnAccent, fontSize: 10.5, fontWeight: "600" }}>{tr("删", "Cut")}</Text>
                  </View>
                </>
              );
            })()
          : null}

        {/* 播放头 */}
        {dur() > 0 ? (
          <View
            style={
              vertical
                ? {
                    position: "absolute",
                    top: Math.max(0, Math.min(totalLen - 2, posFromSec(playheadSec()))),
                    left: 0,
                    right: 0,
                    height: 2,
                    backgroundColor: M.textPrimary,
                    pointerEvents: "none",
                  }
                : {
                    position: "absolute",
                    left: Math.max(0, Math.min(totalLen - 2, posFromSec(playheadSec()))),
                    top: 0,
                    bottom: 0,
                    width: 2,
                    backgroundColor: M.textPrimary,
                    pointerEvents: "none",
                  }
            }
          />
        ) : null}
      </View>
    );
  };

  const compactSpeedPresets = [0.5, 1, 1.5, 2, 3];

  return (
    <View style={{ flex: 1 }}>
      {(() => {
        const M = getTheme();
        const vertical = isVerticalTimeline();
        return (
          <View
            style={{
              flex: 1,
              backgroundColor: M.bgCanvas,
              overflow: "hidden",
            }}
          >
            {/* 1. 精简顶栏（合并文件规格与视图开关，不再重复文件名与常驻快捷键说明） */}
            <View
              style={{
                height: 40,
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
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
                <Button
                  onPress={exitMediaEditor}
                  accessibilityLabel={t("viewer.backViewer")}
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
                  <Text style={{ color: M.textPrimary, fontSize: 11.5 }}>{t("editor.back")}</Text>
                </Button>

                {p()?.ok ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <View style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 5, backgroundColor: M.bgCard }}>
                      <Text style={{ color: M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>{`${p()!.width}×${p()!.height}`}</Text>
                    </View>
                    <View style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 5, backgroundColor: M.bgCard }}>
                      <Text style={{ color: M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>{`${p()!.durationSec.toFixed(2)}s`}</Text>
                    </View>
                    <View style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2, borderRadius: 5, backgroundColor: M.bgCard }}>
                      <Text style={{ color: M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>{formatFileSize(p()!.fileSize)}</Text>
                    </View>
                  </View>
                ) : (
                  <Text style={{ color: M.textMuted, fontSize: 11.5 }}>
                    {videoPath() ? split().fileName : tr("未选择视频", "No video")}
                  </Text>
                )}
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {/* 时间轴方向切换（横轨 / 纵轨） */}
                <View
                  style={{
                    flexDirection: "row",
                    padding: 2,
                    gap: 2,
                    borderRadius: 7,
                    backgroundColor: M.bgWell,
                    borderWidth: 1,
                    borderColor: M.borderHairline,
                  }}
                >
                  {(
                    [
                      { id: "horizontal", label: tr("横轨", "Horiz"), tip: tr("横向时间轴（适合横屏视频）", "Horizontal timeline") },
                      { id: "vertical", label: tr("纵轨", "Vert"), tip: tr("纵向帧条（适合竖屏视频）", "Vertical filmstrip") },
                    ] as const
                  ).map((ori) => {
                    const active = timelineOrientation() === ori.id;
                    return (
                      <Button
                        onPress={() => {
                          timelineOrientationPinned.set(true);
                          timelineOrientation.set(ori.id);
                        }}
                        tooltip={pixTooltip(ori.tip)}
                        hoverStyle={{ backgroundColor: active ? M.accentSegBg : M.ghostHover }}
                        style={{
                          height: 22,
                          paddingLeft: 8,
                          paddingRight: 8,
                          borderRadius: 5,
                          backgroundColor: active ? M.accentSegBg : "transparent",
                          borderWidth: active ? 1 : 0,
                          borderColor: active ? M.borderViolet : "transparent",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: active ? M.textPrimary : M.textSecondary, fontSize: 11, fontWeight: active ? "600" : "500" }}>
                          {ori.label}
                        </Text>
                      </Button>
                    );
                  })}
                </View>

                {videoPath() ? (
                  <Button
                    onPress={() => {
                      PixWitCore.copyText(videoPath());
                      studioStatus.set(tr("已复制源视频路径", "Source video path copied"));
                    }}
                    tooltip={pixTooltip(split().dir ? `${t("editor.copyPath")} · ${split().dir}` : t("editor.copyPath"))}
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
                    }}
                  >
                    <Text style={{ color: M.textSecondary, fontSize: 11 }}>{t("editor.copyPath")}</Text>
                  </Button>
                ) : null}

                <Button
                  onPress={handlePickVideo}
                  accessibilityLabel={t("editor.pickVideo")}
                  hoverStyle={{ backgroundColor: videoPath() ? M.ghostHover : M.accentHover }}
                  style={{
                    height: 26,
                    paddingLeft: 10,
                    paddingRight: 10,
                    borderRadius: 6,
                    backgroundColor: videoPath() ? M.bgCard : M.accentSolid,
                    borderWidth: 1,
                    borderColor: videoPath() ? M.borderHairline : M.accentSolid,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: videoPath() ? M.textPrimary : M.textOnAccent, fontSize: 11.5, fontWeight: "600" }}>
                    {videoPath() ? tr("更换", "Change") : t("editor.pickVideo")}
                  </Text>
                </Button>

                <Button
                  onPress={() => showShortcutsBar.set(!showShortcutsBar())}
                  tooltip={pixTooltip(tr("快捷键说明", "Keyboard shortcuts"))}
                  hoverStyle={{ backgroundColor: showShortcutsBar() ? M.accentSegBg : M.ghostHover }}
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 6,
                    backgroundColor: showShortcutsBar() ? M.accentSoft : M.bgCard,
                    borderWidth: 1,
                    borderColor: showShortcutsBar() ? M.borderViolet : M.borderHairline,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: showShortcutsBar() ? M.violetTint : M.textSecondary, fontSize: 11.5, fontWeight: "600" }}>?</Text>
                </Button>
              </View>
            </View>

            {/* 按需展开的快捷键条 */}
            {showShortcutsBar() ? (
              <View
                style={{
                  backgroundColor: M.bgSurface,
                  borderBottomWidth: 1,
                  borderBottomColor: M.borderHairline,
                  paddingLeft: 12,
                  paddingRight: 12,
                  paddingTop: 5,
                  paddingBottom: 5,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text style={{ color: M.textSecondary, fontSize: 11 }}>
                  {tr(
                    "Space 播放/暂停 · ←/→ ±1s · I/O 设起终点 · S 倍速 · M 多段 · Ctrl+Z/Y 撤销重做 · Enter 导出 · Esc 返回",
                    "Space play/pause · ←/→ ±1s · I/O in/out · S speed · M multi-cut · Ctrl+Z/Y undo/redo · Enter export · Esc back",
                  )}
                </Text>
                <Button
                  onPress={() => showShortcutsBar.set(false)}
                  hoverStyle={{ backgroundColor: M.ghostHover }}
                  style={{ width: 20, height: 20, borderRadius: 4, alignItems: "center", justifyContent: "center" }}
                >
                  <Text style={{ color: M.textMuted, fontSize: 11 }}>×</Text>
                </Button>
              </View>
            ) : null}

            {/* 2. 主工作区：左侧预览+时间轴，右侧紧凑参数与导出面板 */}
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                padding: 12,
                gap: 12,
                minHeight: 0,
              }}
            >
              {/* 左侧主舞台 */}
              <View style={{ flex: 1, gap: 10, minWidth: 0, minHeight: 0 }}>
                <View style={{ flex: 1, flexDirection: "row", gap: 10, minHeight: 0 }}>
                  {/* 视频预览卡片（保持 Video 节点位置稳定，切换横/纵轨不重载播放器） */}
                  <View
                    style={{
                      flex: 1,
                      backgroundColor: M.bgWell,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: M.borderHairline,
                      overflow: "hidden",
                      minWidth: 0,
                      minHeight: 0,
                    }}
                  >
                    <View
                      style={{
                        flex: 1,
                        alignItems: "center",
                        justifyContent: "center",
                        padding: 8,
                        position: "relative",
                        minHeight: 160,
                      }}
                    >
                      {probeLoading() ? (
                        <Text style={{ color: M.textMuted, fontSize: 12 }}>{t("editor.parsing")}</Text>
                      ) : videoPath() && p()?.ok && !nativeVideoFailed() ? (
                        <Video
                          ref={(node) => {
                            editorVideoRef = node;
                          }}
                          src={videoPath()}
                          paused={!isPlaying()}
                          rate={normalizeEditorSpeed(editorSpeed())}
                          progressUpdateInterval={100}
                          style={{ width: "100%", height: "100%", objectFit: "contain" }}
                          onLoadStart={() => videoLoaded.set(false)}
                          onLoad={handleNativeLoad}
                          onProgress={handleNativeProgress}
                          onError={handleNativeError}
                          onEnd={handleNativeEnd}
                          onBuffer={(e) => videoBuffering.set(Boolean(e?.isBuffering))}
                        />
                      ) : previewFrameUrl() ? (
                        <Image src={previewFrameUrl()} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
                      ) : (
                        <View style={{ alignItems: "center", justifyContent: "center", gap: 8 }}>
                          <Text style={{ color: previewError() ? M.dangerText : M.textMuted, fontSize: 12 }}>
                            {previewError() ??
                              (nativeVideoFailed()
                                ? t("editor.previewOnly")
                                : videoPath() && p()?.ok
                                  ? tr("正在准备画面...", "Preparing preview...")
                                  : tr("拖入或选择视频", "Drop or choose a video"))}
                          </Text>
                          {nativeVideoFailed() && videoPath() ? (
                            <Button
                              onPress={() => PixWitCore.openFileInOs(videoPath())}
                              hoverStyle={{ backgroundColor: M.ghostHover }}
                              style={{
                                height: 26,
                                paddingLeft: 10,
                                paddingRight: 10,
                                borderRadius: 6,
                                backgroundColor: M.bgCard,
                                borderWidth: 1,
                                borderColor: M.borderHairline,
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: M.textPrimary, fontSize: 11.5 }}>{t("viewer.systemPlayer")}</Text>
                            </Button>
                          ) : null}
                        </View>
                      )}
                      {isPlaying() && videoBuffering() && !nativeVideoFailed() ? (
                        <View
                          style={{
                            position: "absolute",
                            left: 10,
                            bottom: 10,
                            paddingLeft: 8,
                            paddingRight: 8,
                            paddingTop: 3,
                            paddingBottom: 3,
                            borderRadius: 6,
                            backgroundColor: M.overlaySurface,
                          }}
                        >
                          <Text style={{ color: M.overlayForeground, fontSize: 11 }}>{t("viewer.buffering")}</Text>
                        </View>
                      ) : null}
                    </View>

                    {/* 紧凑播放与打点控制条 */}
                    <View
                      style={{
                        height: 36,
                        backgroundColor: M.bgSurface,
                        borderTopWidth: 1,
                        borderTopColor: M.borderHairline,
                        paddingLeft: 10,
                        paddingRight: 10,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Button
                          onPress={togglePlayback}
                          disabled={!nativePlaybackReady()}
                          tooltip={pixTooltip(isPlaying() ? tr("暂停 (Space)", "Pause (Space)") : tr("播放 (Space)", "Play (Space)"))}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{
                            height: 24,
                            paddingLeft: 9,
                            paddingRight: 9,
                            borderRadius: 6,
                            backgroundColor: isPlaying() ? M.accentSoft : M.bgCard,
                            borderWidth: 1,
                            borderColor: isPlaying() ? M.borderViolet : M.borderHairline,
                            justifyContent: "center",
                            opacity: nativePlaybackReady() ? 1 : 0.45,
                          }}
                        >
                          <Text style={{ color: M.textPrimary, fontSize: 11.5, fontWeight: "600" }}>
                            {nativeVideoFailed()
                              ? "—"
                              : !nativePlaybackReady()
                                ? "..."
                                : isPlaying()
                                  ? "❚❚"
                                  : "▶"}
                          </Text>
                        </Button>
                        <Button
                          onPress={() => seekPlayhead(playheadSec() - 0.5, true)}
                          disabled={!p()?.ok}
                          tooltip={pixTooltip(tr("后退 0.5 秒", "Back 0.5s"))}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ height: 24, paddingLeft: 6, paddingRight: 6, borderRadius: 5, backgroundColor: M.bgCard, justifyContent: "center" }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>-0.5s</Text>
                        </Button>
                        <Button
                          onPress={() => seekPlayhead(playheadSec() + 0.5, true)}
                          disabled={!p()?.ok}
                          tooltip={pixTooltip(tr("前进 0.5 秒", "Forward 0.5s"))}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ height: 24, paddingLeft: 6, paddingRight: 6, borderRadius: 5, backgroundColor: M.bgCard, justifyContent: "center" }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>+0.5s</Text>
                        </Button>
                        <View style={{ width: 1, height: 14, backgroundColor: M.borderHairline, marginLeft: 2, marginRight: 2 }} />
                        <Button
                          onPress={setInPointFromPlayhead}
                          disabled={!p()?.ok}
                          tooltip={pixTooltip(clipMode() === "keep" ? tr("设为起点 (I)", "Set start (I)") : tr("设为删段起点 (I)", "Set cut start (I)"))}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ height: 24, paddingLeft: 7, paddingRight: 7, borderRadius: 5, backgroundColor: M.bgCard, justifyContent: "center" }}
                        >
                          <Text style={{ color: M.violetTint, fontSize: 11, fontWeight: "600" }}>{tr("起点", "In")}</Text>
                        </Button>
                        <Button
                          onPress={setOutPointFromPlayhead}
                          disabled={!p()?.ok}
                          tooltip={pixTooltip(clipMode() === "keep" ? tr("设为终点 (O)", "Set end (O)") : tr("设为删段终点 (O)", "Set cut end (O)"))}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ height: 24, paddingLeft: 7, paddingRight: 7, borderRadius: 5, backgroundColor: M.bgCard, justifyContent: "center" }}
                        >
                          <Text style={{ color: M.violetTint, fontSize: 11, fontWeight: "600" }}>{tr("终点", "Out")}</Text>
                        </Button>
                        <Button
                          onPress={handleUndoRange}
                          disabled={undoHistory().length === 0}
                          tooltip={pixTooltip(tr("撤销 (Ctrl+Z)", "Undo (Ctrl+Z)"))}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ width: 24, height: 24, borderRadius: 5, alignItems: "center", justifyContent: "center", opacity: undoHistory().length > 0 ? 1 : 0.35 }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 12 }}>↶</Text>
                        </Button>
                        <Button
                          onPress={handleRedoRange}
                          disabled={redoHistory().length === 0}
                          tooltip={pixTooltip(tr("重做 (Ctrl+Y)", "Redo (Ctrl+Y)"))}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ width: 24, height: 24, borderRadius: 5, alignItems: "center", justifyContent: "center", opacity: redoHistory().length > 0 ? 1 : 0.35 }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 12 }}>↷</Text>
                        </Button>
                      </View>

                      <Text style={{ color: M.textPrimary, fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                        {`${formatMediaTime(playheadSec())} / ${formatMediaTime(dur())}${activeDurationSec() > 0 ? ` → ${durationAtSpeed(activeDurationSec(), editorSpeed()).toFixed(1)}s` : ""}`}
                      </Text>
                    </View>
                  </View>

                  {/* 纵向时间轴轨道（纵轨模式下紧贴视频右侧） */}
                  {vertical ? (
                    <View
                      style={{
                        width: 116,
                        backgroundColor: M.bgSurface,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: M.borderHairline,
                        padding: 6,
                        gap: 4,
                      }}
                    >
                      {renderTimelineTrack(M, true)}
                      {timelineExtracting() ? (
                        <Text style={{ color: M.textMuted, fontSize: 10, textAlign: "center" }}>{tr("提取中...", "Loading...")}</Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>

                {/* 横向时间轴轨道（横轨模式下紧贴预览区下方） */}
                {!vertical ? (
                  <View
                    style={{
                      backgroundColor: M.bgSurface,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: M.borderHairline,
                      padding: 8,
                      gap: 4,
                    }}
                  >
                    {renderTimelineTrack(M, false)}
                    {timelineExtracting() ? (
                      <Text style={{ color: M.textMuted, fontSize: 10.5 }}>{tr("正在提取波形与关键帧...", "Extracting waveform & keyframes...")}</Text>
                    ) : null}
                  </View>
                ) : null}
              </View>

              {/* 右侧紧凑参数与导出栏 */}
              <View style={{ width: 304, flexShrink: 0, minHeight: 0 }}>
                <Scroll style={{ flex: 1 }} contentStyle={{ gap: 10 }}>
                  {/* A. 剪辑模式 + 区间 + 倍速 */}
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
                    {/* 模式切换 + 多段 / 吸附 */}
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <View
                        style={{
                          flexDirection: "row",
                          padding: 2,
                          gap: 2,
                          borderRadius: 7,
                          backgroundColor: M.bgWell,
                          borderWidth: 1,
                          borderColor: M.borderHairline,
                        }}
                      >
                        {[
                          { id: "keep" as const, label: tr("保留", "Keep") },
                          { id: "cut_middle" as const, label: tr("删中间", "Cut mid") },
                        ].map((opt) => {
                          const active = !multiCutEnabled() && clipMode() === opt.id;
                          return (
                            <Button
                              onPress={() => {
                                if (multiCutEnabled() || clipMode() !== opt.id) {
                                  pushUndoSnapshot();
                                  multiCutEnabled.set(false);
                                  clipMode.set(opt.id);
                                  syncAutoOutputName();
                                }
                              }}
                              hoverStyle={{ backgroundColor: active ? M.accentSegBg : M.ghostHover }}
                              style={{
                                height: 24,
                                paddingLeft: 9,
                                paddingRight: 9,
                                borderRadius: 5,
                                backgroundColor: active ? M.accentSegBg : "transparent",
                                borderWidth: active ? 1 : 0,
                                borderColor: active ? M.borderViolet : "transparent",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: active ? M.textPrimary : M.textSecondary, fontSize: 11.5, fontWeight: active ? "600" : "500" }}>
                                {opt.label}
                              </Text>
                            </Button>
                          );
                        })}
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Button
                          onPress={() => {
                            pushUndoSnapshot();
                            multiCutEnabled.set(!multiCutEnabled());
                            syncAutoOutputName();
                          }}
                          tooltip={pixTooltip(tr("多段删减 (M)", "Multi-cut (M)"))}
                          hoverStyle={{ backgroundColor: multiCutEnabled() ? M.accentHover : M.ghostHover }}
                          style={{
                            height: 24,
                            paddingLeft: 8,
                            paddingRight: 8,
                            borderRadius: 6,
                            backgroundColor: multiCutEnabled() ? M.accentSolid : M.bgWell,
                            borderWidth: 1,
                            borderColor: multiCutEnabled() ? M.accentSolid : M.borderHairline,
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: multiCutEnabled() ? M.textOnAccent : M.textSecondary, fontSize: 11, fontWeight: multiCutEnabled() ? "600" : "500" }}>
                            {tr("多段", "Multi")}
                          </Text>
                        </Button>
                        <Button
                          onPress={() => {
                            pushUndoSnapshot();
                            snapKeyframes.set(!snapKeyframes());
                          }}
                          tooltip={pixTooltip(tr("吸附关键帧", "Snap to keyframes"))}
                          hoverStyle={{ backgroundColor: snapKeyframes() ? M.accentHover : M.ghostHover }}
                          style={{
                            height: 24,
                            paddingLeft: 8,
                            paddingRight: 8,
                            borderRadius: 6,
                            backgroundColor: snapKeyframes() ? M.accentSoft : M.bgWell,
                            borderWidth: 1,
                            borderColor: snapKeyframes() ? M.borderViolet : M.borderHairline,
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: snapKeyframes() ? M.violetTint : M.textSecondary, fontSize: 11 }}>
                            {tr("吸附", "Snap")}
                          </Text>
                        </Button>
                      </View>
                    </View>

                    {/* 紧凑时间范围输入 */}
                    {multiCutEnabled() ? (
                      <View style={{ gap: 6 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                          <Text style={{ color: M.textSecondary, fontSize: 11 }}>
                            {multiVal().ok
                              ? tr(`保留 ${multiVal().keptSegments.length} 段 · ${multiVal().totalKeptSec.toFixed(1)}s`, `Keep ${multiVal().keptSegments.length} · ${multiVal().totalKeptSec.toFixed(1)}s`)
                              : tr("删减段 (秒)", "Cuts (s)")}
                          </Text>
                          <Button
                            onPress={addExtraCut}
                            disabled={!p()?.ok}
                            hoverStyle={{ backgroundColor: M.accentHover }}
                            style={{
                              height: 22,
                              paddingLeft: 8,
                              paddingRight: 8,
                              borderRadius: 5,
                              backgroundColor: M.accentSolid,
                              justifyContent: "center",
                              opacity: p()?.ok ? 1 : 0.45,
                            }}
                          >
                            <Text style={{ color: M.textOnAccent, fontSize: 10.5, fontWeight: "600" }}>{tr("+ 添加", "+ Add")}</Text>
                          </Button>
                        </View>
                        {extraCuts().map((cut, idx) => (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Input
                              autoCorrect={false}
                              value={cut.startText}
                              onChange={(e: { value: string }) => updateExtraCut(idx, "startText", e.value)}
                              style={{
                                flex: 1,
                                height: 26,
                                paddingLeft: 8,
                                paddingRight: 8,
                                borderRadius: 6,
                                backgroundColor: M.bgWell,
                                borderWidth: 1,
                                borderColor: M.borderHairline,
                                color: M.textPrimary,
                                fontSize: 11.5,
                              }}
                            />
                            <Text style={{ color: M.textMuted, fontSize: 11 }}>→</Text>
                            <Input
                              autoCorrect={false}
                              value={cut.endText}
                              onChange={(e: { value: string }) => updateExtraCut(idx, "endText", e.value)}
                              style={{
                                flex: 1,
                                height: 26,
                                paddingLeft: 8,
                                paddingRight: 8,
                                borderRadius: 6,
                                backgroundColor: M.bgWell,
                                borderWidth: 1,
                                borderColor: M.borderHairline,
                                color: M.textPrimary,
                                fontSize: 11.5,
                              }}
                            />
                            <Text style={{ color: M.textMuted, fontSize: 11 }}>s</Text>
                            <Button
                              onPress={() => removeExtraCut(idx)}
                              disabled={extraCuts().length <= 1}
                              hoverStyle={{ backgroundColor: M.ghostHover }}
                              style={{
                                width: 24,
                                height: 24,
                                borderRadius: 5,
                                backgroundColor: M.bgCard,
                                borderWidth: 1,
                                borderColor: M.borderHairline,
                                alignItems: "center",
                                justifyContent: "center",
                                opacity: extraCuts().length > 1 ? 1 : 0.35,
                              }}
                            >
                              <Text style={{ color: M.textSecondary, fontSize: 12 }}>×</Text>
                            </Button>
                          </View>
                        ))}
                        {!multiVal().ok ? (
                          <Text style={{ color: M.dangerText, fontSize: 10.5 }}>{multiVal().error}</Text>
                        ) : null}
                      </View>
                    ) : (
                      <View style={{ gap: 4 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Text style={{ color: M.textSecondary, fontSize: 11, width: 30 }}>
                            {clipMode() === "keep" ? tr("选区", "Trim") : tr("删段", "Cut")}
                          </Text>
                          <Input
                            autoCorrect={false}
                            value={clipMode() === "keep" ? startSecText() : cutStartText()}
                            onChange={(e: { value: string }) => {
                              pushUndoSnapshot();
                              if (clipMode() === "keep") startSecText.set(e.value);
                              else cutStartText.set(e.value);
                              syncAutoOutputName();
                            }}
                            style={{
                              flex: 1,
                              height: 28,
                              paddingLeft: 8,
                              paddingRight: 8,
                              borderRadius: 6,
                              backgroundColor: M.bgWell,
                              borderWidth: 1,
                              borderColor: rangeVal().startError ? "#FB7185" : M.borderHairline,
                              color: M.textPrimary,
                              fontSize: 12,
                            }}
                          />
                          <Text style={{ color: M.textMuted, fontSize: 11.5 }}>→</Text>
                          <Input
                            autoCorrect={false}
                            value={clipMode() === "keep" ? endSecText() : cutEndText()}
                            onChange={(e: { value: string }) => {
                              pushUndoSnapshot();
                              if (clipMode() === "keep") endSecText.set(e.value);
                              else cutEndText.set(e.value);
                              syncAutoOutputName();
                            }}
                            style={{
                              flex: 1,
                              height: 28,
                              paddingLeft: 8,
                              paddingRight: 8,
                              borderRadius: 6,
                              backgroundColor: M.bgWell,
                              borderWidth: 1,
                              borderColor: rangeVal().endError ? "#FB7185" : M.borderHairline,
                              color: M.textPrimary,
                              fontSize: 12,
                            }}
                          />
                          <Text style={{ color: M.textMuted, fontSize: 11 }}>s</Text>
                        </View>
                        {rangeVal().startError || rangeVal().endError ? (
                          <Text style={{ color: M.dangerText, fontSize: 10.5 }}>
                            {rangeVal().startError ?? rangeVal().endError}
                          </Text>
                        ) : null}
                      </View>
                    )}

                    {/* 紧凑倍速控制 */}
                    <View style={{ gap: 4 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Text style={{ color: M.textSecondary, fontSize: 11, width: 30 }}>{t("editor.speed")}</Text>
                        {compactSpeedPresets.map((sp) => {
                          const active = Math.abs(editorSpeed() - sp) < 1e-6;
                          return (
                            <Button
                              onPress={() => applySpeedPreset(sp)}
                              hoverStyle={{ backgroundColor: active ? M.accentSegBg : M.ghostHover }}
                              style={{
                                height: 24,
                                paddingLeft: 6,
                                paddingRight: 6,
                                borderRadius: 5,
                                backgroundColor: active ? M.accentSegBg : M.bgWell,
                                borderWidth: 1,
                                borderColor: active ? M.borderViolet : M.borderHairline,
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: active ? M.textPrimary : M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>{`${sp}x`}</Text>
                            </Button>
                          );
                        })}
                        <Input
                          autoCorrect={false}
                          value={editorSpeedText()}
                          onChange={(e: { value: string }) => applySpeedText(e.value)}
                          style={{
                            flex: 1,
                            height: 24,
                            paddingLeft: 6,
                            paddingRight: 6,
                            borderRadius: 5,
                            backgroundColor: M.bgWell,
                            borderWidth: 1,
                            borderColor: speedTextValid() ? M.borderHairline : M.dangerText,
                            color: M.textPrimary,
                            fontSize: 11,
                          }}
                        />
                        <Text style={{ color: M.textMuted, fontSize: 11 }}>x</Text>
                      </View>
                      {!speedTextValid() ? (
                        <Text style={{ color: M.dangerText, fontSize: 10.5 }}>{tr("倍速需 0.25–4", "Speed must be 0.25–4")}</Text>
                      ) : null}
                    </View>
                  </View>

                  {/* B. 导出格式与参数 */}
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
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <View
                        style={{
                          flexDirection: "row",
                          padding: 2,
                          gap: 2,
                          borderRadius: 7,
                          backgroundColor: M.bgWell,
                          borderWidth: 1,
                          borderColor: M.borderHairline,
                        }}
                      >
                        {[
                          { id: "mp4" as const, label: "MP4" },
                          { id: "gif" as const, label: "GIF" },
                        ].map((fmt) => {
                          const active = exportFormat() === fmt.id;
                          return (
                            <Button
                              onPress={() => exportFormat.set(fmt.id)}
                              hoverStyle={{ backgroundColor: active ? M.accentSegBg : M.ghostHover }}
                              style={{
                                height: 24,
                                paddingLeft: 12,
                                paddingRight: 12,
                                borderRadius: 5,
                                backgroundColor: active ? M.accentSegBg : "transparent",
                                borderWidth: active ? 1 : 0,
                                borderColor: active ? M.borderViolet : "transparent",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: active ? M.textPrimary : M.textSecondary, fontSize: 11.5, fontWeight: active ? "600" : "500" }}>
                                {fmt.label}
                              </Text>
                            </Button>
                          );
                        })}
                      </View>

                      {exportFormat() === "mp4" ? (
                        <Button
                          onPress={() => keepAudio.set(!keepAudio())}
                          disabled={!p()?.hasAudio}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{
                            height: 24,
                            paddingLeft: 8,
                            paddingRight: 8,
                            borderRadius: 6,
                            backgroundColor: keepAudio() && p()?.hasAudio ? M.accentSegBg : M.bgWell,
                            borderWidth: 1,
                            borderColor: keepAudio() && p()?.hasAudio ? M.borderViolet : M.borderHairline,
                            justifyContent: "center",
                            opacity: p()?.hasAudio ? 1 : 0.45,
                          }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 11 }}>
                            {p()?.hasAudio ? (keepAudio() ? t("editor.keepAudio") : t("editor.muteExport")) : t("editor.noAudio")}
                          </Text>
                        </Button>
                      ) : null}
                    </View>

                    {exportFormat() === "mp4" ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        {[
                          { label: tr("高清", "High"), crf: 18 },
                          { label: tr("标准", "Standard"), crf: 21 },
                          { label: tr("小体积", "Compact"), crf: 26 },
                        ].map((q) => {
                          const active = mp4Crf() === q.crf;
                          return (
                            <Button
                              onPress={() => mp4Crf.set(q.crf)}
                              hoverStyle={{ backgroundColor: active ? M.accentSegBg : M.ghostHover }}
                              style={{
                                flex: 1,
                                height: 26,
                                borderRadius: 6,
                                backgroundColor: active ? M.accentSegBg : M.bgWell,
                                borderWidth: 1,
                                borderColor: active ? M.borderViolet : M.borderHairline,
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: active ? M.textPrimary : M.textSecondary, fontSize: 11.5 }}>{q.label}</Text>
                            </Button>
                          );
                        })}
                      </View>
                    ) : (
                      <View style={{ gap: 6 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          {[10, 15, 20].map((fps) => (
                            <Button
                              onPress={() => gifFps.set(fps)}
                              hoverStyle={{ backgroundColor: gifFps() === fps ? M.accentSegBg : M.ghostHover }}
                              style={{
                                flex: 1,
                                height: 26,
                                borderRadius: 6,
                                backgroundColor: gifFps() === fps ? M.accentSegBg : M.bgWell,
                                borderWidth: 1,
                                borderColor: gifFps() === fps ? M.borderViolet : M.borderHairline,
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: gifFps() === fps ? M.textPrimary : M.textSecondary, fontSize: 11 }}>{`${fps} fps`}</Text>
                            </Button>
                          ))}
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          {[480, 640, 960].map((w) => (
                            <Button
                              onPress={() => gifWidth.set(w)}
                              hoverStyle={{ backgroundColor: gifWidth() === w ? M.accentSegBg : M.ghostHover }}
                              style={{
                                flex: 1,
                                height: 26,
                                borderRadius: 6,
                                backgroundColor: gifWidth() === w ? M.accentSegBg : M.bgWell,
                                borderWidth: 1,
                                borderColor: gifWidth() === w ? M.borderViolet : M.borderHairline,
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ color: gifWidth() === w ? M.textPrimary : M.textSecondary, fontSize: 11 }}>{`${w}px`}</Text>
                            </Button>
                          ))}
                        </View>
                      </View>
                    )}

                    {/* 保存路径与文件名 */}
                    <View style={{ gap: 6, paddingTop: 6, borderTopWidth: 1, borderTopColor: M.borderHairline }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <View
                          style={{
                            flex: 1,
                            flexShrink: 1,
                            height: 28,
                            paddingLeft: 8,
                            paddingRight: 8,
                            borderRadius: 6,
                            backgroundColor: M.bgWell,
                            borderWidth: 1,
                            borderColor: M.borderHairline,
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 11, numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
                            {outputDir() || tr("同源目录", "Same folder")}
                          </Text>
                        </View>
                        <Button
                          onPress={() => {
                            openFolderPicker({
                              title: tr("选择视频 / GIF 导出目录", "Choose video / GIF export folder"),
                              initialPath: outputDir(),
                              onSelect: (chosen) => outputDir.set(chosen),
                            });
                          }}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{
                            height: 28,
                            paddingLeft: 9,
                            paddingRight: 9,
                            borderRadius: 6,
                            backgroundColor: M.bgCard,
                            borderWidth: 1,
                            borderColor: M.borderHairline,
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: M.textPrimary, fontSize: 11 }}>{t("editor.folder")}</Text>
                        </Button>
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Input
                          autoCorrect={false}
                          value={outputName()}
                          placeholder={t("editor.outputName")}
                          onChange={(e: { value: string }) => {
                            outputNameEdited.set(true);
                            outputName.set(e.value);
                          }}
                          style={{
                            flex: 1,
                            height: 28,
                            paddingLeft: 8,
                            paddingRight: 8,
                            borderRadius: 6,
                            backgroundColor: M.bgWell,
                            borderWidth: 1,
                            borderColor: M.borderHairline,
                            color: M.textPrimary,
                            fontSize: 11.5,
                          }}
                        />
                        <Text style={{ color: M.violetTint, fontSize: 11.5, fontWeight: "600" }}>{`.${exportFormat()}`}</Text>
                        <Button
                          onPress={() => conflictPolicy.set(conflictPolicy() === "rename" ? "overwrite" : "rename")}
                          tooltip={pixTooltip(tr("同名文件处理方式", "File conflict policy"))}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{
                            height: 28,
                            paddingLeft: 7,
                            paddingRight: 7,
                            borderRadius: 6,
                            backgroundColor: M.bgCard,
                            borderWidth: 1,
                            borderColor: M.borderHairline,
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 10.5 }}>
                            {conflictPolicy() === "rename" ? tr("重命名", "Rename") : tr("覆盖", "Overwrite")}
                          </Text>
                        </Button>
                      </View>
                    </View>
                  </View>

                  {/* C. 预估信息与主导出操作 */}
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
                    {isBusy() && job() ? (
                      <View style={{ gap: 5 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                          <Text style={{ color: M.textPrimary, fontSize: 11.5, fontWeight: "500" }}>{job()!.message}</Text>
                          <Text style={{ color: M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                            {job()!.etaSec > 0
                              ? `${job()!.etaSec.toFixed(1)}s`
                              : `${Math.round(job()!.elapsedMs / 1000)}s`}
                          </Text>
                        </View>
                        <View style={{ height: 6, borderRadius: 999, backgroundColor: M.bgWell, overflow: "hidden" }}>
                          <View
                            style={{
                              height: "100%",
                              width: `${Math.round(Math.max(4, Math.min(100, job()!.progress * 100)))}%`,
                              backgroundColor: M.accentSolid,
                            }}
                          />
                        </View>
                      </View>
                    ) : (
                      <View style={{ gap: 3 }}>
                        <Text style={{ color: studioError() ? M.dangerText : M.textSecondary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                          {exportReady()
                            ? tr(
                                `${est().durationSec.toFixed(1)}s · ~${est().frames} 帧 · 约 ${formatFileSize(est().minSizeKb * 1024)}–${formatFileSize(est().maxSizeKb * 1024)}`,
                                `${est().durationSec.toFixed(1)}s · ~${est().frames} frames · ~${formatFileSize(est().minSizeKb * 1024)}–${formatFileSize(est().maxSizeKb * 1024)}`,
                              )
                            : studioStatus()}
                        </Text>
                        {est().warning ? (
                          <Text style={{ color: M.warningText, fontSize: 10.5 }}>{`⚠ ${est().warning}`}</Text>
                        ) : null}
                      </View>
                    )}

                    {isBusy() ? (
                      <Button
                        onPress={handleCancelExport}
                        hoverStyle={{ backgroundColor: M.dangerHover }}
                        style={{
                          height: 36,
                          borderRadius: 8,
                          backgroundColor: "rgba(244, 63, 94, 0.18)",
                          borderWidth: 1,
                          borderColor: "rgba(244, 63, 94, 0.45)",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: M.dangerText, fontSize: 12.5, fontWeight: "600" }}>{t("editor.cancelExport")}</Text>
                      </Button>
                    ) : (
                      <Button
                        onPress={handleStartExport}
                        disabled={!exportReady()}
                        tooltip={pixTooltip(tr("导出 (Enter)", "Export (Enter)"))}
                        hoverStyle={{ backgroundColor: M.accentHover }}
                        activeStyle={{ backgroundColor: M.accentActive }}
                        style={{
                          height: 36,
                          borderRadius: 8,
                          backgroundColor: M.accentSolid,
                          alignItems: "center",
                          justifyContent: "center",
                          opacity: exportReady() ? 1 : 0.45,
                        }}
                      >
                        <Text style={{ color: M.textOnAccent, fontSize: 12.5, fontWeight: "600" }}>
                          {exportFormat() === "gif" ? t("editor.exportGif") : t("editor.export")}
                        </Text>
                      </Button>
                    )}
                  </View>

                  {/* D. 导出结果卡片 */}
                  {finishedOk() && job() ? (
                    <View
                      style={{
                        backgroundColor: M.bgSurface,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: M.borderViolet,
                        padding: 10,
                        gap: 8,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <View
                          style={{
                            paddingLeft: 6,
                            paddingRight: 6,
                            paddingTop: 2,
                            paddingBottom: 2,
                            borderRadius: 5,
                            backgroundColor: M.accentSoft,
                          }}
                        >
                          <Text style={{ color: M.successText, fontSize: 10.5, fontWeight: "700" }}>
                            {job()!.format.toUpperCase()}
                          </Text>
                        </View>
                        <Text style={{ color: M.textPrimary, fontSize: 11.5, fontWeight: "600", flex: 1, numberOfLines: 1, textOverflow: "ellipsis" }}>
                          {`${splitFilePath(job()!.outputPath).fileName} · ${formatFileSize(job()!.outputSize)}`}
                        </Text>
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                        <Button
                          onPress={() => PixWitCore.openFileInOs(job()!.outputPath)}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ height: 26, paddingLeft: 9, paddingRight: 9, borderRadius: 6, backgroundColor: M.bgCard, borderWidth: 1, borderColor: M.borderHairline, justifyContent: "center" }}
                        >
                          <Text style={{ color: M.textPrimary, fontSize: 11 }}>{t("editor.openFile")}</Text>
                        </Button>
                        <Button
                          onPress={() => PixWitCore.revealImageFile(job()!.outputPath)}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ height: 26, paddingLeft: 9, paddingRight: 9, borderRadius: 6, backgroundColor: M.bgCard, borderWidth: 1, borderColor: M.borderHairline, justifyContent: "center" }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 11 }}>{t("editor.openFolder")}</Text>
                        </Button>
                        <Button
                          onPress={() => {
                            PixWitCore.copyText(job()!.outputPath);
                            studioStatus.set(tr("已复制成品路径", "Output path copied"));
                          }}
                          hoverStyle={{ backgroundColor: M.ghostHover }}
                          style={{ height: 26, paddingLeft: 9, paddingRight: 9, borderRadius: 6, backgroundColor: M.bgCard, borderWidth: 1, borderColor: M.borderHairline, justifyContent: "center" }}
                        >
                          <Text style={{ color: M.textSecondary, fontSize: 11 }}>{t("editor.copyPath")}</Text>
                        </Button>
                        {job()!.format === "mp4" ? (
                          <Button
                            onPress={() => prepareEditorSession(job()!.outputPath, 0, editorExitHandler)}
                            hoverStyle={{ backgroundColor: M.ghostHover }}
                            style={{ height: 26, paddingLeft: 9, paddingRight: 9, borderRadius: 6, backgroundColor: M.accentSoft, borderWidth: 1, borderColor: M.borderViolet, justifyContent: "center" }}
                          >
                            <Text style={{ color: M.violetTint, fontSize: 11 }}>{t("editor.continueEdit")}</Text>
                          </Button>
                        ) : null}
                      </View>
                    </View>
                  ) : null}
                </Scroll>
              </View>
            </View>
          </View>
        );
      })()}
    </View>
  );
}
