import { expect, test } from "nsh/test";

import {
  createDelayedCaptureState,
  delayedCaptureActionLabel,
  IDLE_DELAYED_CAPTURE_STATE,
  tickDelayedCaptureState,
} from "./delayedCaptureLogic";
import {
  clearNotificationTargets,
  normalizeNotificationTargetPath,
  registerNotificationTarget,
  resolveNotificationTarget,
} from "./notificationLogic";
import { clampTaskbarProgress } from "./taskbarProgress";
import {
  createDelayedCaptureCountdownWindowOptions,
  createMainCapsuleWindowOptions,
  createRecordingAnnotationWindowOptions,
  createRecordingBarWindowOptions,
  createScrollCaptureBarWindowOptions,
  createScrollFrameOverlayWindowOptions,
  createSettingsWindowOptions,
  createStickyWindowOptions,
  createViewerWindowOptions,
} from "./windowOptions";

test("windowOptions excludes PixWit helper UI from screen capture while keeping sticky and annotation capturable", () => {
  expect(createMainCapsuleWindowOptions({ x: 100, y: 100 }).capture).toBe(false);
  expect(createRecordingBarWindowOptions().capture).toBe(false);
  expect(createScrollCaptureBarWindowOptions().capture).toBe(false);
  expect(createScrollFrameOverlayWindowOptions(0, 0, 400, 300).capture).toBe(false);

  const countdown = createDelayedCaptureCountdownWindowOptions();
  expect(countdown.id).toBe("delay-countdown");
  expect(countdown.capture).toBe(false);
  expect(countdown.closeOnEscape).toBe(false);
  expect(countdown.level).toBe("screenSaver");

  // Sticky notes and live recording annotation strokes must remain capturable.
  const sticky = createStickyWindowOptions(100, 100, 320, 160);
  expect(sticky.capture).toBeUndefined();
  expect(sticky.aspectRatio).toBe(2);

  const recAnnot = createRecordingAnnotationWindowOptions(0, 0, 640, 360);
  expect(recAnnot.capture).toBeUndefined();
});

test("viewer and settings windows enable restoreBounds", () => {
  expect(createViewerWindowOptions().restoreBounds).toBe(true);
  expect(createSettingsWindowOptions().restoreBounds).toBe(true);
});

test("notificationLogic validates paths, resolves one-shot targets, and enforces bounded capacity", () => {
  clearNotificationTargets();
  expect(normalizeNotificationTargetPath("  ")).toBe("");
  expect(normalizeNotificationTargetPath("C:\\bad\npath.png")).toBe("");
  expect(normalizeNotificationTargetPath("  C:\\shots\\a.png  ")).toBe("C:\\shots\\a.png");

  const id = registerNotificationTarget("pixwit-rec", "C:\\videos\\rec_01.mp4", "reveal");
  expect(resolveNotificationTarget(id)).toEqual({ path: "C:\\videos\\rec_01.mp4", action: "reveal" });
  expect(resolveNotificationTarget(id)).toBeNull();

  const ids: string[] = [];
  for (let i = 0; i < 40; i += 1) {
    ids.push(registerNotificationTarget("pixwit-batch", `C:\\shots\\img_${i}.png`, "open"));
  }
  expect(resolveNotificationTarget(ids[0])).toBeNull();
  expect(resolveNotificationTarget(ids[39])).toEqual({ path: "C:\\shots\\img_39.png", action: "open" });
  clearNotificationTargets();
});

test("delayedCaptureLogic ticks 3s/5s countdown cleanly and fires target action on zero", () => {
  expect(tickDelayedCaptureState(IDLE_DELAYED_CAPTURE_STATE)).toEqual({
    next: IDLE_DELAYED_CAPTURE_STATE,
    fireAction: null,
  });

  let state = createDelayedCaptureState(3, "region");
  expect(state.remainingSec).toBe(3);

  let step = tickDelayedCaptureState(state);
  expect(step.fireAction).toBeNull();
  expect(step.next.remainingSec).toBe(2);

  step = tickDelayedCaptureState(step.next);
  expect(step.fireAction).toBeNull();
  expect(step.next.remainingSec).toBe(1);

  step = tickDelayedCaptureState(step.next);
  expect(step.fireAction).toBe("region");
  expect(step.next.active).toBe(false);

  expect(delayedCaptureActionLabel("record_cursor", true)).toContain("录屏");
  expect(delayedCaptureActionLabel("fullscreen", false)).toContain("Fullscreen");
});

test("clampTaskbarProgress clamps finite values into [0, 1] and rejects non-finite inputs", () => {
  expect(clampTaskbarProgress(-0.5)).toBe(0);
  expect(clampTaskbarProgress(0.42)).toBe(0.42);
  expect(clampTaskbarProgress(1.8)).toBe(1);
  expect(clampTaskbarProgress(Number.NaN)).toBeNull();
  expect(clampTaskbarProgress(Number.POSITIVE_INFINITY)).toBeNull();
  expect(clampTaskbarProgress(null)).toBeNull();
});
