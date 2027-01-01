export type NotificationTargetAction = "reveal" | "open";

export interface NotificationTarget {
  path: string;
  action: NotificationTargetAction;
}

const MAX_NOTIFICATION_TARGETS = 32;
let notificationSeq = 0;
const notificationTargets = new Map<string, NotificationTarget>();

export function normalizeNotificationTargetPath(rawPath: string | null | undefined): string {
  const trimmed = (rawPath ?? "").trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\n") || trimmed.includes("\r")) {
    return "";
  }
  return trimmed;
}

/**
 * Registers a bounded click target for a system notification and returns a
 * stable notification ID. Oldest entries are evicted past MAX_NOTIFICATION_TARGETS.
 */
export function registerNotificationTarget(
  prefix: string,
  rawPath: string | null | undefined,
  action: NotificationTargetAction = "reveal",
): string {
  const safePrefix = prefix.trim().replace(/[^a-zA-Z0-9_-]/g, "") || "pixwit-notify";
  const path = normalizeNotificationTargetPath(rawPath);
  if (!path) {
    return safePrefix;
  }
  notificationSeq += 1;
  const id = `${safePrefix}-${notificationSeq}`;
  notificationTargets.set(id, { path, action });
  while (notificationTargets.size > MAX_NOTIFICATION_TARGETS) {
    const oldest = notificationTargets.keys().next().value;
    if (oldest === undefined) break;
    notificationTargets.delete(oldest);
  }
  return id;
}

export function resolveNotificationTarget(id: string | null | undefined): NotificationTarget | null {
  if (!id) return null;
  const target = notificationTargets.get(id) ?? null;
  if (!target) return null;
  notificationTargets.delete(id);
  return target;
}

export function clearNotificationTargets(): void {
  notificationTargets.clear();
  notificationSeq = 0;
}
