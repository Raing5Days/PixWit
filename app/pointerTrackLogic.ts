export interface HorizontalTrackPointerSample {
  pageX?: number;
  locationX?: number;
}

/**
 * Captures the track's left edge in page coordinates at pointer-down.
 * NSH reports locationX relative to the hit target; while dragging, the hit
 * target can change to a child visual and shrink locationX to child-local
 * pixels. A fixed page-space origin keeps every later move mapped continuously
 * across the whole track.
 */
export function captureTrackOriginPageX(sample: HorizontalTrackPointerSample): number | null {
  const pageX = sample.pageX;
  const locationX = sample.locationX;
  if (
    typeof pageX === "number"
    && Number.isFinite(pageX)
    && typeof locationX === "number"
    && Number.isFinite(locationX)
  ) {
    return pageX - locationX;
  }
  return null;
}

/**
 * Maps a pointer sample to track-local x. Uses pageX with the immutable
 * pointer-down origin when available, falling back to locationX only for
 * environments that do not expose pageX.
 */
export function trackXFromPointer(
  sample: HorizontalTrackPointerSample,
  originPageX: number | null,
): number {
  const pageX = sample.pageX;
  if (originPageX !== null && typeof pageX === "number" && Number.isFinite(pageX)) {
    return pageX - originPageX;
  }
  const locationX = sample.locationX;
  return typeof locationX === "number" && Number.isFinite(locationX) ? locationX : 0;
}
