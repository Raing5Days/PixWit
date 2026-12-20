export type ClipMode = "keep" | "cut_middle";
export type ExportFormat = "mp4" | "gif";
export type ConflictPolicy = "rename" | "overwrite";

export interface ClipRangeValidation {
  ok: boolean;
  expectedDurationSec: number;
  startSec: number;
  endSec: number;
  cutStart: number;
  cutEnd: number;
  startError: string | null;
  endError: string | null;
}

export interface ExportEstimate {
  durationSec: number;
  frames: number;
  minSizeKb: number;
  maxSizeKb: number;
  warning: string | null;
}

export function formatMediaTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00.0";
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.min(9, Math.floor((rem - whole) * 10 + 1e-6));
  return `${String(mins).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${tenths}`;
}

export function splitFilePath(fullPath: string): { dir: string; fileName: string; stem: string } {
  const normalized = fullPath.trim().replace(/\//g, "\\");
  if (!normalized) return { dir: "", fileName: "", stem: "" };
  const lastSlash = normalized.lastIndexOf("\\");
  const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  return { dir, fileName, stem };
}

function parseStrictSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

export function validateClipRange(params: {
  mode: ClipMode;
  durationSec: number;
  startText: string;
  endText: string;
  cutStartText: string;
  cutEndText: string;
}): ClipRangeValidation {
  const dur = params.durationSec;
  const startParsed = parseStrictSeconds(params.startText);
  const endParsed = parseStrictSeconds(params.endText);
  const cutStartParsed = parseStrictSeconds(params.cutStartText);
  const cutEndParsed = parseStrictSeconds(params.cutEndText);

  const fallbackResult = {
    ok: false,
    expectedDurationSec: 0,
    startSec: startParsed ?? 0,
    endSec: endParsed ?? dur,
    cutStart: cutStartParsed ?? 0,
    cutEnd: cutEndParsed ?? 0,
  };

  if (!Number.isFinite(dur) || dur <= 0.05) {
    return {
      ...fallbackResult,
      startError: "未加载有效视频或时长过短",
      endError: null,
    };
  }

  if (params.mode === "keep") {
    let startError: string | null = null;
    let endError: string | null = null;
    if (startParsed === null) startError = "请输入有效起点秒数";
    else if (startParsed < 0) startError = "起点不能小于 0 秒";
    else if (startParsed >= dur - 0.05) startError = "起点过接近结尾";

    if (endParsed === null) endError = "请输入有效终点秒数";
    else if (endParsed > dur + 0.05) endError = `终点不能大于 ${dur.toFixed(2)}s`;
    else if (startParsed !== null && Math.min(endParsed, dur) <= startParsed + 0.05) {
      endError = "终点必须晚于起点至少 0.05s";
    }

    if (startError || endError || startParsed === null || endParsed === null) {
      return {
        ...fallbackResult,
        startError,
        endError,
      };
    }

    const clampedEnd = Math.min(endParsed, dur);
    return {
      ok: true,
      expectedDurationSec: Math.max(0.05, clampedEnd - startParsed),
      startSec: startParsed,
      endSec: clampedEnd,
      cutStart: cutStartParsed ?? 0,
      cutEnd: cutEndParsed ?? 0,
      startError: null,
      endError: null,
    };
  }

  // cut_middle mode
  let startError: string | null = null;
  let endError: string | null = null;
  if (cutStartParsed === null) startError = "请输入删除起点";
  else if (cutStartParsed <= 0.05) startError = "删除起点须 > 0.05s（保留前段）";
  else if (cutStartParsed >= dur - 0.15) startError = "删除起点超出可删范围";

  if (cutEndParsed === null) endError = "请输入删除终点";
  else if (cutEndParsed >= dur - 0.05) endError = `删除终点须 < ${(dur - 0.05).toFixed(2)}s（保留后段）`;
  else if (cutStartParsed !== null && cutEndParsed <= cutStartParsed + 0.1) {
    endError = "删除区间至少保留 0.10s";
  }

  if (startError || endError || cutStartParsed === null || cutEndParsed === null) {
    return {
      ...fallbackResult,
      startError,
      endError,
    };
  }

  return {
    ok: true,
    expectedDurationSec: Math.max(0.1, dur - (cutEndParsed - cutStartParsed)),
    startSec: startParsed ?? 0,
    endSec: endParsed ?? dur,
    cutStart: cutStartParsed,
    cutEnd: cutEndParsed,
    startError: null,
    endError: null,
  };
}

export function estimateExportMetrics(params: {
  format: ExportFormat;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  maxWidth: number;
  mp4Crf: number;
}): ExportEstimate {
  const dur = Math.max(0, params.durationSec);
  if (dur <= 0) {
    return { durationSec: 0, frames: 0, minSizeKb: 0, maxSizeKb: 0, warning: null };
  }

  if (params.format === "gif") {
    const fps = Math.max(5, Math.min(30, params.fps));
    const frames = Math.max(1, Math.round(dur * fps));
    const outW = params.width > 0 ? Math.min(params.width, params.maxWidth) : params.maxWidth;
    const outH = params.width > 0 && params.height > 0 ? Math.round((outW * params.height) / params.width) : Math.round((outW * 9) / 16);
    const mpix = (outW * outH) / 1_000_000;
    const minSizeKb = Math.max(40, Math.round(frames * mpix * 28));
    const maxSizeKb = Math.max(minSizeKb + 40, Math.round(frames * mpix * 85));
    let warning: string | null = null;
    if (frames > 360 || maxSizeKb > 15_000) {
      warning = "GIF 帧数较多或分辨率较高，体积可能超过 10 MB，建议适当降低帧率或宽度";
    }
    return { durationSec: dur, frames, minSizeKb, maxSizeKb, warning };
  }

  const fps = 30;
  const frames = Math.max(1, Math.round(dur * fps));
  const bitrateFactor = params.mp4Crf <= 19 ? 1.5 : params.mp4Crf <= 22 ? 1.0 : 0.6;
  const resFactor = params.width > 0 && params.height > 0 ? (params.width * params.height) / (1280 * 720) : 1.0;
  const baseKbps = 900 * bitrateFactor * Math.max(0.35, Math.min(2.5, resFactor));
  const midKb = (baseKbps * dur) / 8;
  const minSizeKb = Math.max(32, Math.round(midKb * 0.65));
  const maxSizeKb = Math.max(minSizeKb + 32, Math.round(midKb * 1.45));
  return { durationSec: dur, frames, minSizeKb, maxSizeKb, warning: null };
}

export function buildDefaultOutputName(
  inputPath: string,
  mode: ClipMode,
  startSec: number,
  endSec: number,
  cutStart: number,
  cutEnd: number,
): string {
  const { stem } = splitFilePath(inputPath);
  const safeStem = stem || "video";
  if (mode === "cut_middle") {
    return `${safeStem}_cut_${cutStart.toFixed(1)}-${cutEnd.toFixed(1)}`;
  }
  return `${safeStem}_${startSec.toFixed(1)}-${endSec.toFixed(1)}`;
}

export interface CutRangeInput {
  startText: string;
  endText: string;
}

export interface TimeSegment {
  startSec: number;
  endSec: number;
}

export interface MultiCutValidation {
  ok: boolean;
  cuts: TimeSegment[];
  keptSegments: TimeSegment[];
  totalKeptSec: number;
  error: string | null;
}

/**
 * Validates multi-cut ranges (must be ordered, non-overlapping, within the
 * video bounds) and derives the kept segments as the complement on [0, dur].
 */
export function validateMultiCutRanges(durationSec: number, cuts: readonly CutRangeInput[]): MultiCutValidation {
  const fail = (error: string): MultiCutValidation => ({
    ok: false,
    cuts: [],
    keptSegments: [],
    totalKeptSec: 0,
    error,
  });
  if (!Number.isFinite(durationSec) || durationSec <= 0.05) {
    return fail("未加载有效视频或时长过短");
  }
  if (!cuts || cuts.length === 0) {
    return fail("请至少添加一个删减区间");
  }
  const parsed: TimeSegment[] = [];
  let prevEnd = -1;
  for (let i = 0; i < cuts.length; i += 1) {
    const s = parseStrictSeconds(cuts[i].startText);
    const e = parseStrictSeconds(cuts[i].endText);
    if (s === null || e === null) {
      return fail(`第 ${i + 1} 段请输入有效起止秒数`);
    }
    if (s < 0) return fail(`第 ${i + 1} 段起点不能小于 0 秒`);
    if (e > durationSec + 0.05) return fail(`第 ${i + 1} 段终点不能超过 ${durationSec.toFixed(2)}s`);
    const clampedEnd = Math.min(durationSec, e);
    if (clampedEnd <= s + 0.05) return fail(`第 ${i + 1} 段时长至少 0.05 秒`);
    if (i > 0 && s < prevEnd - 1e-4) {
      return fail(`第 ${i + 1} 段与上一段重叠或未按时间顺序排列`);
    }
    parsed.push({ startSec: s, endSec: clampedEnd });
    prevEnd = clampedEnd;
  }

  const kept: TimeSegment[] = [];
  let cursor = 0;
  for (const cut of parsed) {
    if (cut.startSec > cursor + 0.05) {
      kept.push({ startSec: cursor, endSec: cut.startSec });
    }
    cursor = Math.max(cursor, cut.endSec);
  }
  if (durationSec > cursor + 0.05) {
    kept.push({ startSec: cursor, endSec: durationSec });
  }
  const totalKeptSec = kept.reduce((sum, seg) => sum + (seg.endSec - seg.startSec), 0);
  if (kept.length === 0 || totalKeptSec <= 0.05) {
    return fail("删减后至少需保留一段大于 0.05 秒的画面");
  }
  return { ok: true, cuts: parsed, keptSegments: kept, totalKeptSec, error: null };
}

/** Snaps a seek target to a nearby keyframe when within the tolerance. */
export function snapToKeyframe(
  sec: number,
  keyframesSec: readonly number[],
  toleranceSec = 0.35,
  durationSec = 0,
): number {
  const base = durationSec > 0 ? Math.max(0, Math.min(durationSec, sec)) : Math.max(0, sec);
  if (!Number.isFinite(base) || !keyframesSec || keyframesSec.length === 0 || toleranceSec <= 0) {
    return base;
  }
  let best = base;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const k of keyframesSec) {
    if (!Number.isFinite(k) || k < 0) continue;
    if (durationSec > 0 && k > durationSec + 1e-3) continue;
    const d = Math.abs(k - base);
    if (d < bestDist) {
      bestDist = d;
      best = k;
    }
  }
  return bestDist <= toleranceSec ? Number(best.toFixed(2)) : base;
}

export function resolveEditorSnapTime(
  rawSec: number,
  snapEnabled: boolean,
  keyframesSec: readonly number[],
  durationSec = 0,
  toleranceSec = 0.35,
): number {
  const safeRaw = Number.isFinite(rawSec) ? rawSec : 0;
  const clamped = durationSec > 0
    ? Math.max(0, Math.min(durationSec, safeRaw))
    : Math.max(0, safeRaw);
  if (!snapEnabled) return Number(clamped.toFixed(1));
  return Number(snapToKeyframe(clamped, keyframesSec, toleranceSec, durationSec).toFixed(1));
}

export const EDITOR_SPEED_OPTIONS = [0.25, 0.5, 1, 1.25, 1.5, 2, 3, 4] as const;

export interface WaveformBar {
  /** Fraction of the track width where this bar begins (0..1). */
  leftRatio: number;
  /** Fraction of the track width covered by this bar (0..1). */
  widthRatio: number;
  peak: number;
}

/** Maps native timeline peaks onto time-aligned waveform bars. The native
 * extractor emits `peaksPerSec` buckets across the full video duration, so each
 * bar is anchored to its true timestamp rather than merely flex-distributed. */
export function audioWaveformBars(
  peaks: readonly number[],
  peaksPerSec: number,
  durationSec: number,
  trackWidthPx: number,
  maxBars = 400,
): WaveformBar[] {
  if (!peaks || peaks.length === 0) return [];
  const pps = Number.isFinite(peaksPerSec) && peaksPerSec > 0 ? peaksPerSec : 20;
  const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : peaks.length / pps;
  if (!Number.isFinite(dur) || dur <= 0) return [];
  const width = Math.max(1, trackWidthPx);
  const byPixels = Math.max(1, Math.floor(width / 2));
  const count = Math.max(1, Math.min(maxBars, byPixels, peaks.length));
  const bars: WaveformBar[] = [];
  for (let i = 0; i < count; i += 1) {
    const t0 = (i / count) * dur;
    const t1 = ((i + 1) / count) * dur;
    const from = Math.max(0, Math.min(peaks.length - 1, Math.floor(t0 * pps)));
    const to = Math.max(from + 1, Math.min(peaks.length, Math.ceil(t1 * pps)));
    let peak = 0;
    for (let j = from; j < to; j += 1) {
      const v = Number(peaks[j]);
      if (Number.isFinite(v) && v > peak) peak = v;
    }
    bars.push({
      leftRatio: i / count,
      widthRatio: 1 / count,
      peak: Math.max(0, Math.min(1, peak)),
    });
  }
  return bars;
}

export function normalizeEditorSpeed(raw: number): number {
  if (!Number.isFinite(raw)) return 1;
  return Math.max(0.25, Math.min(4, raw));
}

export function durationAtSpeed(durationSec: number, speed: number): number {
  const d = Math.max(0, durationSec);
  const s = normalizeEditorSpeed(speed);
  return d / s;
}

export function buildMultiCutOutputName(inputPath: string, cutCount: number): string {
  const { stem } = splitFilePath(inputPath);
  const safeStem = stem || "video";
  return `${safeStem}_multi_${Math.max(1, cutCount)}cuts`;
}
