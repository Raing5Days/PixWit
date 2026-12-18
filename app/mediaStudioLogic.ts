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
