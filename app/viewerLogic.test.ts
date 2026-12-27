import { expect, test } from "nsh/test";
import {
  computePointerCenteredZoomOffset,
  computePrefetchOffsets,
  resolveViewerImageNavStep,
  shouldCaptureViewerNavKeys,
} from "./viewerLogic";

test("computePointerCenteredZoomOffset keeps pointer anchored and resets at fit zoom", () => {
  // Zooming 1x -> 2x at right-of-center (+200, -100) shifts image by (-200, +100)
  const zoomedIn = computePointerCenteredZoomOffset({
    currentZoom: 1,
    nextZoom: 2,
    currentOffset: { x: 0, y: 0 },
    pointerX: 700,
    pointerY: 200,
    stageWidth: 1000,
    stageHeight: 600,
  });
  expect(zoomedIn).toEqual({ x: -200, y: 100 });

  // Zooming at exact center keeps offset at origin
  const centered = computePointerCenteredZoomOffset({
    currentZoom: 1,
    nextZoom: 1.5,
    currentOffset: { x: 0, y: 0 },
    pointerX: 500,
    pointerY: 300,
    stageWidth: 1000,
    stageHeight: 600,
  });
  expect(centered).toEqual({ x: 0, y: 0 });

  // Zooming back down to fit (<= 1.0x) snaps cleanly to (0, 0)
  const reset = computePointerCenteredZoomOffset({
    currentZoom: 2,
    nextZoom: 1,
    currentOffset: { x: -200, y: 100 },
    pointerX: 700,
    pointerY: 200,
    stageWidth: 1000,
    stageHeight: 600,
  });
  expect(reset).toEqual({ x: 0, y: 0 });
});

test("computePrefetchOffsets prioritizes two steps ahead in browsing direction", () => {
  expect(computePrefetchOffsets(1)).toEqual([1, 2, -1]);
  expect(computePrefetchOffsets(-1)).toEqual([-1, -2, 1]);
});

test("viewer arrow-key navigation and captureKeys guard search input and non-image modes", () => {
  expect(shouldCaptureViewerNavKeys({ viewMode: "viewer", gifEditorOpen: false, searchFocused: false })).toBe(true);
  expect(shouldCaptureViewerNavKeys({ viewMode: "viewer", gifEditorOpen: false, searchFocused: true })).toBe(false);
  expect(shouldCaptureViewerNavKeys({ viewMode: "viewer", gifEditorOpen: true, searchFocused: false })).toBe(false);
  expect(shouldCaptureViewerNavKeys({ viewMode: "grid", gifEditorOpen: false, searchFocused: false })).toBe(false);

  expect(resolveViewerImageNavStep({ key: "ArrowLeft", viewMode: "viewer", isVideo: false, gifEditorOpen: false, searchFocused: false })).toBe(-1);
  expect(resolveViewerImageNavStep({ key: "Left", viewMode: "viewer", isVideo: false, gifEditorOpen: false, searchFocused: false })).toBe(-1);
  expect(resolveViewerImageNavStep({ key: "ArrowRight", viewMode: "viewer", isVideo: false, gifEditorOpen: false, searchFocused: false })).toBe(1);
  expect(resolveViewerImageNavStep({ key: "Right", viewMode: "viewer", isVideo: false, gifEditorOpen: false, searchFocused: false })).toBe(1);
  expect(resolveViewerImageNavStep({ key: "ArrowLeft", viewMode: "viewer", isVideo: false, gifEditorOpen: false, searchFocused: true })).toBe(0);
  expect(resolveViewerImageNavStep({ key: "ArrowRight", viewMode: "viewer", isVideo: true, gifEditorOpen: false, searchFocused: false })).toBe(0);
  expect(resolveViewerImageNavStep({ key: "ArrowRight", viewMode: "viewer", isVideo: false, gifEditorOpen: false, searchFocused: false, ctrlKey: true })).toBe(0);
});
