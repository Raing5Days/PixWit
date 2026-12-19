export type MediaKind = "image" | "video";

export const IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "bmp",
  "gif",
  "ico",
] as const;

export const VIDEO_EXTENSIONS = [
  "mp4",
  "m4v",
  "mkv",
  "mov",
  "avi",
  "webm",
] as const;

const IMAGE_PATH_RE = /\.(png|jpe?g|webp|bmp|gif|ico)$/i;
const VIDEO_PATH_RE = /\.(mp4|m4v|mkv|mov|avi|webm)$/i;
const MEDIA_PATH_RE = /\.(png|jpe?g|webp|bmp|gif|ico|mp4|m4v|mkv|mov|avi|webm)$/i;

const VALUE_TAKING_FLAGS = new Set([
  "--icon",
  "--dev-server",
  "--app-id",
  "--name",
  "-i",
]);

function cleanMediaCandidate(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, "");
}

export function fileExtension(path: string): string {
  const clean = cleanMediaCandidate(path);
  const sepIdx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
  const dotIdx = clean.lastIndexOf(".");
  if (dotIdx <= sepIdx || dotIdx < 0) return "";
  return clean.slice(dotIdx + 1).toLowerCase();
}

export function isImagePath(path: string): boolean {
  return IMAGE_PATH_RE.test(cleanMediaCandidate(path));
}

export function isVideoPath(path: string): boolean {
  return VIDEO_PATH_RE.test(cleanMediaCandidate(path));
}

export function classifyMediaPath(path: string): MediaKind | null {
  const clean = cleanMediaCandidate(path);
  if (IMAGE_PATH_RE.test(clean)) return "image";
  if (VIDEO_PATH_RE.test(clean)) return "video";
  return null;
}

export function isSupportedMediaPath(path: string): boolean {
  return classifyMediaPath(path) !== null;
}

export function extractMediaPathFromArgs(args: ReadonlyArray<string>): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (!raw) continue;
    let candidate = cleanMediaCandidate(raw);
    if (!candidate) continue;
    if (candidate.startsWith("-")) {
      if (VALUE_TAKING_FLAGS.has(candidate.toLowerCase())) {
        i += 1;
      }
      continue;
    }
    if (/^file:\/\//i.test(candidate)) {
      try {
        let stripped = decodeURIComponent(candidate.replace(/^file:\/+/i, ""));
        if (/^[A-Za-z]:\//.test(stripped)) {
          stripped = stripped.replace(/\//g, "\\");
        } else if (!stripped.startsWith("/") && !stripped.startsWith("\\")) {
          stripped = `\\\\${stripped.replace(/\//g, "\\")}`;
        }
        candidate = stripped;
      } catch {
        continue;
      }
    }
    if (MEDIA_PATH_RE.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function extractVideoPathFromArgs(args: ReadonlyArray<string>): string | null {
  const candidate = extractMediaPathFromArgs(args);
  return candidate && isVideoPath(candidate) ? candidate : null;
}
