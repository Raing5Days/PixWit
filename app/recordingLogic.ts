export interface DisplayLike {
  bounds: {
    origin: { x: number; y: number };
    size: { width: number; height: number };
  };
  scaleFactor?: number;
  primary?: boolean;
}

export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Maps a physical-pixel capture rect (WGC/GDI coordinates) to NSH logical
 * window coordinates using the display that contains the rect's center.
 */
export function physicalRectToLogicalRect(
  rect: PhysicalRect,
  list: ReadonlyArray<DisplayLike>,
): PhysicalRect {
  const fallback: PhysicalRect = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  };
  if (!list || list.length === 0) {
    return fallback;
  }
  const cx = rect.x + rect.width * 0.5;
  const cy = rect.y + rect.height * 0.5;
  const contains = (d: DisplayLike) => {
    const sf = d.scaleFactor || 1;
    const bx = d.bounds.origin.x * sf;
    const by = d.bounds.origin.y * sf;
    const bw = d.bounds.size.width * sf;
    const bh = d.bounds.size.height * sf;
    return cx >= bx && cx < bx + bw && cy >= by && cy < by + bh;
  };
  const matched = list.find(contains) ?? list.find((d) => d.primary) ?? list[0];
  if (!matched) {
    return fallback;
  }
  const sf = matched.scaleFactor || 1;
  const bx = matched.bounds.origin.x * sf;
  const by = matched.bounds.origin.y * sf;
  return {
    x: Math.round(matched.bounds.origin.x + (rect.x - bx) / sf),
    y: Math.round(matched.bounds.origin.y + (rect.y - by) / sf),
    width: Math.max(1, Math.round(rect.width / sf)),
    height: Math.max(1, Math.round(rect.height / sf)),
  };
}

export function formatRecordingEncoder(encoder: string): string {
  const raw = encoder.trim().toLowerCase();
  switch (raw) {
    case "h264_amf":
      return "AMF";
    case "h264_qsv":
      return "QSV";
    case "h264_nvenc":
      return "NVENC";
    case "libx264":
      return "x264";
    case "":
      return "H264";
    default:
      return raw.toUpperCase();
  }
}

export function formatRecordingAudio(audio: string): string {
  switch (audio.trim().toLowerCase()) {
    case "system+mic":
      return "系统+麦";
    case "system":
      return "系统声";
    case "mic":
      return "麦克风";
    case "off":
      return "无声";
    default:
      return "";
  }
}

/** Compact tech readout for the recording bar: `WGC · AMF · 系统+麦`. */
export function formatRecordingMeta(captureMode: string, encoder: string, audio: string): string {
  const mode = captureMode.trim().toUpperCase();
  const audioText = formatRecordingAudio(audio);
  return [mode, formatRecordingEncoder(encoder), audioText].filter((part) => part.length > 0).join(" · ");
}
