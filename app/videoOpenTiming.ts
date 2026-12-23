export type VideoOpenSource = "grid" | "direct" | "step" | "editor-return" | "retry";

export const VIDEO_LOADING_PILL_DELAY_MS = 180;
export const VIDEO_DEFERRED_GALLERY_FALLBACK_MS = 600;

export interface VideoOpenTrace {
  traceId: number;
  path: string;
  source: VideoOpenSource;
  hasPoster: boolean;
  openedAtMs: number;
  loadStartAtMs: number | null;
  loadedAtMs: number | null;
  playRequestedAtMs: number | null;
  firstProgressAtMs: number | null;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  error: string | null;
}

export function createVideoOpenTrace(
  traceId: number,
  path: string,
  source: VideoOpenSource,
  hasPoster: boolean,
  nowMs: number,
): VideoOpenTrace {
  return {
    traceId,
    path,
    source,
    hasPoster,
    openedAtMs: nowMs,
    loadStartAtMs: null,
    loadedAtMs: null,
    playRequestedAtMs: null,
    firstProgressAtMs: null,
    durationSec: null,
    width: null,
    height: null,
    error: null,
  };
}

export function markVideoOpenLoadStart(
  trace: VideoOpenTrace | null,
  traceId: number,
  nowMs: number,
): VideoOpenTrace | null {
  if (!trace || trace.traceId !== traceId) return trace;
  if (trace.loadStartAtMs !== null) return trace;
  return { ...trace, loadStartAtMs: nowMs };
}

export function markVideoOpenLoaded(
  trace: VideoOpenTrace | null,
  traceId: number,
  nowMs: number,
  meta: { durationSec?: number; width?: number; height?: number },
): VideoOpenTrace | null {
  if (!trace || trace.traceId !== traceId) return trace;
  if (trace.loadedAtMs !== null) return trace;
  return {
    ...trace,
    loadedAtMs: nowMs,
    durationSec: Number.isFinite(meta.durationSec) && (meta.durationSec ?? 0) > 0 ? meta.durationSec! : trace.durationSec,
    width: Number.isFinite(meta.width) && (meta.width ?? 0) > 0 ? meta.width! : trace.width,
    height: Number.isFinite(meta.height) && (meta.height ?? 0) > 0 ? meta.height! : trace.height,
  };
}

export function markVideoOpenPlayRequested(
  trace: VideoOpenTrace | null,
  traceId: number,
  nowMs: number,
): VideoOpenTrace | null {
  if (!trace || trace.traceId !== traceId) return trace;
  if (trace.playRequestedAtMs !== null) return trace;
  return { ...trace, playRequestedAtMs: nowMs };
}

export function markVideoOpenFirstProgress(
  trace: VideoOpenTrace | null,
  traceId: number,
  nowMs: number,
): { trace: VideoOpenTrace | null; recorded: boolean } {
  if (!trace || trace.traceId !== traceId) return { trace, recorded: false };
  if (trace.firstProgressAtMs !== null) return { trace, recorded: false };
  return {
    trace: { ...trace, firstProgressAtMs: nowMs },
    recorded: true,
  };
}

export function markVideoOpenError(
  trace: VideoOpenTrace | null,
  traceId: number,
  nowMs: number,
  error: string,
): VideoOpenTrace | null {
  if (!trace || trace.traceId !== traceId) return trace;
  return {
    ...trace,
    loadedAtMs: trace.loadedAtMs ?? nowMs,
    error,
  };
}

function elapsedOrNa(startMs: number, endMs: number | null): string {
  if (endMs === null || !Number.isFinite(endMs) || !Number.isFinite(startMs)) return "na";
  return `${Math.max(0, Math.round(endMs - startMs))}ms`;
}

export function formatVideoOpenTimingLog(
  trace: VideoOpenTrace,
  stage: "loaded" | "first_progress" | "error",
): string {
  const parts = [
    `video_open stage=${stage}`,
    `trace=${trace.traceId}`,
    `source=${trace.source}`,
    `poster=${trace.hasPoster ? 1 : 0}`,
    `to_load_start=${elapsedOrNa(trace.openedAtMs, trace.loadStartAtMs)}`,
    `to_loaded=${elapsedOrNa(trace.openedAtMs, trace.loadedAtMs)}`,
    `load_start_to_loaded=${trace.loadStartAtMs !== null ? elapsedOrNa(trace.loadStartAtMs, trace.loadedAtMs) : "na"}`,
    `to_play_req=${elapsedOrNa(trace.openedAtMs, trace.playRequestedAtMs)}`,
    `to_first_progress=${elapsedOrNa(trace.openedAtMs, trace.firstProgressAtMs)}`,
  ];
  if (trace.width && trace.height) {
    parts.push(`size=${trace.width}x${trace.height}`);
  }
  if (trace.durationSec && trace.durationSec > 0) {
    parts.push(`dur=${trace.durationSec.toFixed(2)}s`);
  }
  if (trace.error) {
    parts.push(`error=${JSON.stringify(trace.error)}`);
  }
  parts.push(`path=${JSON.stringify(trace.path)}`);
  return parts.join(" ");
}
