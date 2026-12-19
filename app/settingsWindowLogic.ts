export type SettingsEscapeAction = "cancel-recording" | "close-window";

/**
 * Esc is layered inside the preferences window: an active capture-shortcut
 * recording consumes the first Esc, and only the normal state closes the window.
 */
export function resolveSettingsEscapeAction(recording: boolean): SettingsEscapeAction {
  return recording ? "cancel-recording" : "close-window";
}
