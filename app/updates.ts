import { signal } from "nsh";
import { checkForUpdate, promptForUpdate, shellInfo } from "nsh/updater";
import { PixWitCore } from "pixwit-native";
import { activeLocale, tr } from "./i18n";

export type UpdateNotice =
  | { kind: "up-to-date"; version: string | null }
  | { kind: "available"; version: string }
  | { kind: "error" }
  | null;

// Keep the operation alive when the settings window closes and reopens.
export const checkingUpdate = signal(false);
export const updateNotice = signal<UpdateNotice>(null);

let cachedVersion: string | null | undefined;

export function appVersion(): string | null {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    cachedVersion = typeof shellInfo === "function" ? (shellInfo()?.version ?? null) : null;
  } catch {
    cachedVersion = null;
  }
  return cachedVersion;
}

/** Reactive status text derived from structured notice so locale switches refresh immediately. */
export function updateStatus(): string {
  const notice = updateNotice();
  if (!notice || notice.kind === "error") return "";
  if (notice.kind === "up-to-date") {
    return notice.version
      ? tr(`当前已是最新版本（v${notice.version}）`, `You're up to date (v${notice.version})`)
      : tr("当前已是最新版本", "You're up to date");
  }
  return tr(
    `发现新版本 v${notice.version}，已打开更新窗口`,
    `Update v${notice.version} available; opened update window`,
  );
}

/** Reactive error text derived from structured notice so error and status are mutually exclusive. */
export function updateError(): string {
  return updateNotice()?.kind === "error"
    ? tr("无法检查更新，请稍后重试", "Unable to check for updates. Please try again later.")
    : "";
}

async function focusExistingUpdateWindow(): Promise<boolean> {
  try {
    const core = PixWitCore as {
      focusUpdateWindow?: () => boolean | Promise<boolean>;
    };
    if (typeof core.focusUpdateWindow !== "function") return false;
    // Native returns a boolean synchronously; headless test stubs wrap calls in a promise.
    return Boolean(await core.focusUpdateWindow());
  } catch {
    return false;
  }
}

export async function checkUpdate(): Promise<void> {
  if (checkingUpdate()) return;
  checkingUpdate.set(true);
  try {
    // NSH resolves its prompt promise before the download window closes.
    // Check before clearing existing notice so refocusing keeps the current banner intact.
    if (await focusExistingUpdateWindow()) return;
    updateNotice.set(null);
    const locale = activeLocale();
    const available = await checkForUpdate({ locale });
    if (!available) {
      updateNotice.set({ kind: "up-to-date", version: appVersion() });
      return;
    }
    updateNotice.set({ kind: "available", version: available.version });
    await promptForUpdate({ quiet: false, locale });
  } catch {
    updateNotice.set({ kind: "error" });
  } finally {
    checkingUpdate.set(false);
  }
}
