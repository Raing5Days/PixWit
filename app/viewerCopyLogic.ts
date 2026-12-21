import { normalizeMediaPathKey } from "./viewerLogic";

export type ViewerImageCopyRequest =
  | { kind: "file"; path: string }
  | { kind: "dataUrl"; dataUrl: string; rotationDegrees: number };

export function createViewerImageCopyRequest(
  sourcePath: string,
  displayedPath: string,
  dataUrl: string,
  rotationDegrees: number,
  hasUnsavedPreview: boolean,
): ViewerImageCopyRequest | null {
  const path = sourcePath.trim();
  if (!path || normalizeMediaPathKey(path) !== normalizeMediaPathKey(displayedPath)) return null;
  if (!Number.isFinite(rotationDegrees) || rotationDegrees % 90 !== 0) return null;

  const normalizedRotation = ((rotationDegrees % 360) + 360) % 360;
  if (hasUnsavedPreview || normalizedRotation !== 0) {
    const imageDataUrl = dataUrl.trim();
    if (!imageDataUrl.startsWith("data:image/") || !imageDataUrl.includes(";base64,")) return null;
    return { kind: "dataUrl", dataUrl: imageDataUrl, rotationDegrees: normalizedRotation };
  }

  return { kind: "file", path };
}
