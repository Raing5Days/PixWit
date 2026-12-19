import { signal } from "nsh";

export const DEFAULT_CAPTURE_SHORTCUT = "alt+w";

/** Canonical capture shortcut persisted in settings (single global capture key). */
export const activeCaptureShortcut = signal<string>(DEFAULT_CAPTURE_SHORTCUT);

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

export function normalizeCaptureShortcut(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_CAPTURE_SHORTCUT;
  const parts = raw
    .trim()
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return DEFAULT_CAPTURE_SHORTCUT;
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
      const normalizedKey = normalizeKeyToken(p);
      if (!normalizedKey || key) return DEFAULT_CAPTURE_SHORTCUT;
      key = normalizedKey;
    }
  }
  if (!key || !(ctrl || alt || shift || win)) return DEFAULT_CAPTURE_SHORTCUT;
  const ordered: string[] = [];
  if (ctrl) ordered.push("ctrl");
  if (alt) ordered.push("alt");
  if (shift) ordered.push("shift");
  if (win) ordered.push("win");
  ordered.push(key);
  return ordered.join("+");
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
