import { isAvailable, Window, type ProgressState } from "nsh/desktop";

export function clampTaskbarProgress(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(1, value));
}

export function setWindowTaskbarProgress(
  windowId: string,
  value: number | null,
  state: ProgressState = "normal",
): void {
  if (!isAvailable) return;
  try {
    const win = Window.get(windowId);
    if (!win) return;
    if (state === "indeterminate") {
      win.set({ progress: { state: "indeterminate", value: null } });
      return;
    }
    const clamped = clampTaskbarProgress(value);
    win.set({ progress: { state, value: clamped } });
  } catch {
    // Taskbar progress is best-effort and must never interrupt export flows.
  }
}

export function clearWindowTaskbarProgress(
  windowId: string,
  options?: { requestAttention?: boolean; critical?: boolean },
): void {
  if (!isAvailable) return;
  try {
    const win = Window.get(windowId);
    if (!win) return;
    win.set({ progress: null });
    if (options?.requestAttention) {
      const focused = win.state()?.focused ?? false;
      if (!focused) {
        win.requestAttention({ critical: options.critical ?? false });
      }
    }
  } catch {
    // Ignore taskbar cleanup errors if window already closed.
  }
}
