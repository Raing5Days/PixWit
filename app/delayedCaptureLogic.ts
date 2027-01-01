export type DelayedCaptureAction = "region" | "fullscreen" | "record_cursor";
export type DelayedCaptureSeconds = 3 | 5;

export interface DelayedCaptureState {
  active: boolean;
  remainingSec: number;
  totalSec: DelayedCaptureSeconds;
  action: DelayedCaptureAction;
}

export const IDLE_DELAYED_CAPTURE_STATE: DelayedCaptureState = {
  active: false,
  remainingSec: 0,
  totalSec: 3,
  action: "region",
};

export function createDelayedCaptureState(
  totalSec: DelayedCaptureSeconds,
  action: DelayedCaptureAction,
): DelayedCaptureState {
  return {
    active: true,
    remainingSec: totalSec,
    totalSec,
    action,
  };
}

export function tickDelayedCaptureState(
  state: DelayedCaptureState,
): { next: DelayedCaptureState; fireAction: DelayedCaptureAction | null } {
  if (!state.active) {
    return { next: IDLE_DELAYED_CAPTURE_STATE, fireAction: null };
  }
  const nextRemaining = state.remainingSec - 1;
  if (nextRemaining <= 0) {
    return {
      next: IDLE_DELAYED_CAPTURE_STATE,
      fireAction: state.action,
    };
  }
  return {
    next: {
      ...state,
      remainingSec: nextRemaining,
    },
    fireAction: null,
  };
}

export function delayedCaptureActionLabel(action: DelayedCaptureAction, zh: boolean): string {
  if (action === "fullscreen") {
    return zh ? "全屏截图" : "Fullscreen capture";
  }
  if (action === "record_cursor") {
    return zh ? "录屏（当前屏）" : "Record (current display)";
  }
  return zh ? "区域截图" : "Region capture";
}
