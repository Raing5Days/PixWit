export const VIDEO_PROGRESS_TRACK_POINTER_EVENTS = "box-only" as const;
export const VIDEO_PROGRESS_VISUAL_POINTER_EVENTS = "none" as const;

export function createVideoProgressInteractionPolicy() {
  return {
    trackPointerEvents: VIDEO_PROGRESS_TRACK_POINTER_EVENTS,
    visualPointerEvents: VIDEO_PROGRESS_VISUAL_POINTER_EVENTS,
    captureResponder: true,
    stableTrackHost: true,
    mouseFallbackOnAncestor: true,
  } as const;
}
