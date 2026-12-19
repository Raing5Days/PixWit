export const VIDEO_PLAYBACK_RATES = [1, 1.5, 2] as const;
export const VIDEO_SEEK_SETTLE_MS = 600;
export const VIDEO_SEEK_MATCH_TOLERANCE_SEC = 0.5;

export interface VideoSeekGate {
  targetSec: number;
  untilMs: number;
}

export interface VideoProgressGateInput {
  dragging: boolean;
  pendingSeek: number | null;
  gate: VideoSeekGate | null;
  currentSec: number;
  nowMs: number;
}

export function createVideoSeekGate(targetSec: number, nowMs: number): VideoSeekGate {
  return {
    targetSec: Number.isFinite(targetSec) ? targetSec : 0,
    untilMs: nowMs + VIDEO_SEEK_SETTLE_MS,
  };
}

export function shouldApplyVideoProgress(input: VideoProgressGateInput): boolean {
  if (input.dragging || input.pendingSeek !== null) return false;
  if (!Number.isFinite(input.currentSec)) return false;
  if (!input.gate || input.nowMs >= input.gate.untilMs) return true;
  return Math.abs(input.currentSec - input.gate.targetSec) <= VIDEO_SEEK_MATCH_TOLERANCE_SEC;
}

export function clampPlaybackTime(sec: number, durationSec: number): number {
  if (!Number.isFinite(sec)) return 0;
  const max = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  return Math.max(0, Math.min(max, sec));
}

export function formatPlaybackTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function seekTimeFromRatio(x: number, width: number, durationSec: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, x / width));
  return clampPlaybackTime(ratio * Math.max(0, durationSec), durationSec);
}

export function stepPlaybackTime(
  currentSec: number,
  deltaSec: number,
  durationSec: number,
): number {
  return clampPlaybackTime(
    (Number.isFinite(currentSec) ? currentSec : 0) + (Number.isFinite(deltaSec) ? deltaSec : 0),
    durationSec,
  );
}

export function nextPlaybackRate(current: number): number {
  const idx = VIDEO_PLAYBACK_RATES.findIndex((rate) => Math.abs(rate - current) < 0.001);
  if (idx < 0) return VIDEO_PLAYBACK_RATES[0];
  return VIDEO_PLAYBACK_RATES[(idx + 1) % VIDEO_PLAYBACK_RATES.length];
}

export function stepVolume(current: number, delta: number): number {
  const base = Number.isFinite(current) ? current : 1;
  const next = Number(((base + delta) * 100).toFixed(0)) / 100;
  return Math.max(0, Math.min(1, next));
}

export function isPlaybackAtEnd(currentSec: number, durationSec: number): boolean {
  return durationSec > 0 && currentSec >= Math.max(0, durationSec - 0.05);
}

export function playheadFraction(currentSec: number, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  return Math.max(0, Math.min(1, (Number.isFinite(currentSec) ? currentSec : 0) / durationSec));
}
