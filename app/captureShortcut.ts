import { signal } from "nsh";

export const DEFAULT_CAPTURE_SHORTCUT = "alt+w";

/** Canonical capture shortcut persisted in settings (single global capture key). */
export const activeCaptureShortcut = signal<string>(DEFAULT_CAPTURE_SHORTCUT);

/** True while the Settings window is recording a replacement chord. The main
 * process unregisters the active capture key during this window so pressing the
 * old chord only cancels/records and never opens the screenshot overlay. */
export const captureShortcutRecordingActive = signal<boolean>(false);

export interface CaptureShortcutStatus {
  kind: "ok" | "error" | "fallback" | "info";
  message: string;
}

export const captureShortcutStatus = signal<CaptureShortcutStatus | null>(null);

export function setCaptureShortcutRecordingActive(active: boolean) {
  captureShortcutRecordingActive.set(active);
}

export function setCaptureShortcutStatus(status: CaptureShortcutStatus | null) {
  captureShortcutStatus.set(status);
}

/** Bounded exponential retry helper for host registration failures. */
export function shortcutRetryDelayMs(failureCount: number): number {
  const n = Math.max(0, Math.min(5, Math.floor(failureCount)));
  return Math.min(30000, 2000 * 2 ** n);
}

const MODIFIER_KEYS = new Set(["control", "shift", "alt", "meta", "win", "super", "capslock"]);
const NAMED_KEYS: Record<string, string> = {
  space: "space",
  equal: "plus",
  numpadadd: "plus",
  minus: "minus",
  numpadsubtract: "minus",
  comma: "comma",
  period: "period",
  slash: "slash",
  backslash: "backslash",
  semicolon: "semicolon",
  quote: "quote",
  backquote: "backquote",
  bracketleft: "bracketleft",
  bracketright: "bracketright",
};

function normalizeKeyToken(raw: string): string | null {
  const k = raw.trim().toLowerCase();
  if (!k || MODIFIER_KEYS.has(k)) return null;
  if (k.length === 1 && /[a-z0-9]/.test(k)) return k;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(k)) return k;
  if (k in NAMED_KEYS) return NAMED_KEYS[k];
  return null;
}

export interface ShortcutValidation {
  ok: boolean;
  shortcut: string;
  error: string | null;
}

/** Mirrors Rust `validate_capture_shortcut`: canonicalizes the chord and
 * reports actionable errors for unsupported/reserved combinations. */
export function validateCaptureShortcut(raw: unknown): ShortcutValidation {
  const fallback = { ok: false, shortcut: DEFAULT_CAPTURE_SHORTCUT, error: "快捷键格式无效" };
  if (typeof raw !== "string") return fallback;
  const parts = raw
    .trim()
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, shortcut: DEFAULT_CAPTURE_SHORTCUT, error: "快捷键不能为空，需要至少一个修饰键加一个主键" };
  }
  let ctrl = false;
  let alt = false;
  let shift = false;
  let win = false;
  let key: string | null = null;
  for (const p of parts) {
    if (p === "ctrl" || p === "control") ctrl = true;
    else if (p === "alt" || p === "option" || p === "opt") alt = true;
    else if (p === "shift") shift = true;
    else if (p === "win" || p === "super" || p === "meta" || p === "cmd" || p === "command") win = true;
    else {
      if (p === "escape" || p === "esc" || p === "tab" || p === "delete" || p === "del") {
        return {
          ok: false,
          shortcut: DEFAULT_CAPTURE_SHORTCUT,
          error: `主键 ${p} 是系统保留键或不受支持，请换用字母/数字/F1-F24/标点`,
        };
      }
      const normalizedKey = normalizeKeyToken(p);
      if (!normalizedKey) {
        return {
          ok: false,
          shortcut: DEFAULT_CAPTURE_SHORTCUT,
          error: `不支持的主键: ${p}（支持字母、数字、F1-F24 与常用标点）`,
        };
      }
      if (key) {
        return { ok: false, shortcut: DEFAULT_CAPTURE_SHORTCUT, error: "只能包含一个主键（修饰键 + 单个主键）" };
      }
      key = normalizedKey;
    }
  }
  if (!key) return { ok: false, shortcut: DEFAULT_CAPTURE_SHORTCUT, error: "缺少主键，仅按修饰键不能作为截图快捷键" };
  if (!(ctrl || alt || shift || win)) {
    return { ok: false, shortcut: DEFAULT_CAPTURE_SHORTCUT, error: "至少需要一个修饰键（Ctrl/Alt/Shift/Win），避免占用单个普通按键" };
  }
  const reservedReason = (() => {
    if (alt && key === "f4") return "Alt+F4 是系统关闭窗口组合，不能用于截图";
    if (alt && !ctrl && key === "space") return "Alt+Space 是系统窗口菜单组合，不能用于截图";
    if (alt && !ctrl && key === "tab") return "Alt+Tab 是系统窗口切换组合，不能用于截图";
    if (ctrl && shift && key === "escape") return "Ctrl+Shift+Esc 是系统任务管理器组合，不能用于截图";
    if (win) {
      const osReserved =
        /^[adeilprstvx]$/.test(key) || /^(tab|space|period|comma|minus|plus|bracketleft|bracketright|backquote|semicolon|quote)$/.test(key);
      if (osReserved && !(alt && /^[0-9]$/.test(key))) {
        return "Win 组合多被 Windows 全局保留（开始菜单/桌面/截图等），请换用 Ctrl/Alt 组合";
      }
    }
    return null;
  })();
  if (reservedReason) return { ok: false, shortcut: DEFAULT_CAPTURE_SHORTCUT, error: reservedReason };
  const ordered: string[] = [];
  if (ctrl) ordered.push("ctrl");
  if (alt) ordered.push("alt");
  if (shift) ordered.push("shift");
  if (win) ordered.push("win");
  ordered.push(key);
  return { ok: true, shortcut: ordered.join("+"), error: null };
}

export function normalizeCaptureShortcut(raw: unknown): string {
  const result = validateCaptureShortcut(raw);
  return result.ok ? result.shortcut : DEFAULT_CAPTURE_SHORTCUT;
}

export interface KeyEventLike {
  key?: string;
  code?: string;
  modifiers?: {
    control?: boolean;
    alt?: boolean;
    shift?: boolean;
    platform?: boolean;
    meta?: boolean;
    win?: boolean;
  };
}

function keyTokenFromEvent(e: KeyEventLike): string | null {
  const code = (e.code ?? "").trim();
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code.toLowerCase();
  const lowerCode = code.toLowerCase();
  if (lowerCode in NAMED_KEYS) return NAMED_KEYS[lowerCode];
  const key = (e.key ?? "").trim().toLowerCase();
  if (key.length === 1 && /[a-z0-9]/.test(key)) return key;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) return key;
  return normalizeKeyToken(key);
}

/** Converts a keyboard event to a canonical accelerator; returns null for
 * modifier-only presses or unsupported keys. */
export function shortcutFromKeyEvent(e: KeyEventLike): string | null {
  const key = keyTokenFromEvent(e);
  if (!key) return null;
  const m = e.modifiers ?? {};
  const ordered: string[] = [];
  if (m.control) ordered.push("ctrl");
  if (m.alt) ordered.push("alt");
  if (m.shift) ordered.push("shift");
  if (m.platform || m.meta || m.win) ordered.push("win");
  if (ordered.length === 0) return null;
  ordered.push(key);
  return ordered.join("+");
}

/** Splits a canonical accelerator into human-readable keycap labels. */
export function captureShortcutKeycaps(shortcut: string): string[] {
  return normalizeCaptureShortcut(shortcut)
    .split("+")
    .map((part) => {
      if (part === "ctrl") return "Ctrl";
      if (part === "alt") return "Alt";
      if (part === "shift") return "Shift";
      if (part === "win") return "Win";
      if (part.length === 1) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    });
}

export function captureShortcutLabel(shortcut: string): string {
  return captureShortcutKeycaps(shortcut).join("+");
}

export function formatShortcutLabel(raw: unknown): string {
  return captureShortcutLabel(normalizeCaptureShortcut(raw));
}

export function setActiveCaptureShortcut(raw: unknown): string {
  const normalized = normalizeCaptureShortcut(raw);
  activeCaptureShortcut.set(normalized);
  return normalized;
}
