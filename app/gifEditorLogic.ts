export interface GifFrameItem {
  /** Stable UI key (not sent to Rust). */
  key: number;
  /** Index into the decoded source frame list. */
  sourceIndex: number;
  delayMs: number;
}

export interface GifFramePreview {
  index: number;
  delayMs: number;
  width: number;
  height: number;
  dataUrl: string;
}

export interface GifEditRequestPayload {
  inputPath: string;
  outputDir: string;
  outputName: string;
  conflictPolicy: string;
  frames: { sourceIndex: number; delayMs: number }[];
}

export const GIF_DELAY_MIN_MS = 10;
export const GIF_DELAY_MAX_MS = 60000;
export const GIF_MAX_EDIT_FRAMES = 600;

export function clampGifDelay(raw: number): number {
  if (!Number.isFinite(raw)) return 100;
  return Math.max(GIF_DELAY_MIN_MS, Math.min(GIF_DELAY_MAX_MS, Math.round(raw)));
}

/** Builds the editable frame timeline from decoded previews. */
export function createGifEditFrames(previews: readonly GifFramePreview[]): GifFrameItem[] {
  if (!previews || previews.length === 0) return [];
  return previews.map((frame, i) => ({
    key: i + 1,
    sourceIndex: frame.index,
    delayMs: clampGifDelay(frame.delayMs),
  }));
}

function nextKey(items: readonly GifFrameItem[]): number {
  let maxKey = 0;
  for (const item of items) {
    if (item.key > maxKey) maxKey = item.key;
  }
  return maxKey + 1;
}

/** Moves one frame by `delta` slots, clamping at the ends. */
export function moveGifFrame(
  items: readonly GifFrameItem[],
  index: number,
  delta: number,
): GifFrameItem[] {
  if (index < 0 || index >= items.length || delta === 0) return items.slice();
  const target = Math.max(0, Math.min(items.length - 1, index + delta));
  if (target === index) return items.slice();
  const next = items.slice();
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

/** Inserts a duplicate right after the source frame so repeated frames can be
 * reordered and given independent delays. */
export function duplicateGifFrame(
  items: readonly GifFrameItem[],
  index: number,
  maxFrames = GIF_MAX_EDIT_FRAMES,
): GifFrameItem[] {
  if (index < 0 || index >= items.length || items.length >= maxFrames) return items.slice();
  const src = items[index];
  const next = items.slice();
  next.splice(index + 1, 0, {
    key: nextKey(items),
    sourceIndex: src.sourceIndex,
    delayMs: src.delayMs,
  });
  return next;
}

/** Removes a frame; the timeline always keeps at least one frame. */
export function removeGifFrame(
  items: readonly GifFrameItem[],
  index: number,
): GifFrameItem[] {
  if (items.length <= 1 || index < 0 || index >= items.length) return items.slice();
  return items.filter((_, i) => i !== index);
}

export function updateGifFrameDelay(
  items: readonly GifFrameItem[],
  index: number,
  delayMs: number,
): GifFrameItem[] {
  if (index < 0 || index >= items.length) return items.slice();
  const clamped = clampGifDelay(delayMs);
  return items.map((item, i) => (i === index ? { ...item, delayMs: clamped } : item));
}

export function gifTimelineDurationMs(items: readonly GifFrameItem[]): number {
  let total = 0;
  for (const item of items) total += clampGifDelay(item.delayMs);
  return total;
}

/** Serializes the editor timeline into the Rust `GifEditRequest` payload. */
export function buildGifEditRequest(
  inputPath: string,
  items: readonly GifFrameItem[],
  outputDir = "",
  outputName = "",
  conflictPolicy = "rename",
): GifEditRequestPayload {
  return {
    inputPath,
    outputDir,
    outputName,
    conflictPolicy: conflictPolicy === "overwrite" ? "overwrite" : "rename",
    frames: items.map((item) => ({
      sourceIndex: item.sourceIndex,
      delayMs: clampGifDelay(item.delayMs),
    })),
  };
}
