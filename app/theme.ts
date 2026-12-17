import { signal, type ImageAsset } from "nsh";
import { PixWitCore } from "pixwit-native";

import iconAmber from "./assets/themes/icon-amber.png";
import iconCobalt from "./assets/themes/icon-cobalt.png";
import iconEmerald from "./assets/themes/icon-emerald.png";
import iconRose from "./assets/themes/icon-rose.png";
import iconSlate from "./assets/themes/icon-slate.png";
import iconViolet from "./assets/themes/icon-violet.png";

export type ThemeId = "violet" | "cobalt" | "emerald" | "amber" | "rose" | "slate";

export interface ThemePalette {
  id: ThemeId;
  name: string;
  swatch: string;
  brandIcon: ImageAsset;

  bgCanvas: string;
  bgSurface: string;
  bgElevated: string;
  bgWell: string;
  bgFooter: string;
  bgDialog: string;
  bgBar: string;
  bgSidebar: string;
  bgList: string;
  glassSurface: string;
  glassToolbar: string;
  glassSubBar: string;
  canvasBacking: string;
  dimMask: string;
  idleDimMask: string;
  bgRow: string;
  bgSubtle: string;
  bgCard: string;
  bgCardHover: string;
  bgHover: string;
  ghostHover: string;
  ghostActive: string;
  dangerHoverBg: string;
  dangerHover: string;
  trackOff: string;

  borderHairline: string;
  borderCard: string;
  borderDivider: string;
  borderViolet: string;
  borderActiveViolet: string;
  selectionBorder: string;
  accentSolid: string;
  accentHover: string;
  accentActive: string;
  accentSoftBg: string;
  accentSoft: string;
  accentSegBg: string;
  violetTint: string;

  textPrimary: string;
  textIcon: string;
  textSecondary: string;
  textSection: string;
  textMuted: string;
  textSubtle: string;
  successDot: string;
  successText: string;
  dangerText: string;
}

const SHARED_GLASS = {
  bgRow: "rgba(255, 255, 255, 0.04)",
  bgSubtle: "rgba(255, 255, 255, 0.055)",
  bgCard: "rgba(255, 255, 255, 0.04)",
  bgHover: "rgba(255, 255, 255, 0.075)",
  ghostHover: "rgba(255, 255, 255, 0.09)",
  ghostActive: "rgba(255, 255, 255, 0.18)",
  dangerHoverBg: "rgba(244, 63, 94, 0.22)",
  dangerHover: "rgba(244, 63, 94, 0.24)",
  trackOff: "rgba(255, 255, 255, 0.12)",
  dimMask: "rgba(0, 0, 0, 0.34)",
  idleDimMask: "rgba(0, 0, 0, 0.12)",
  borderHairline: "rgba(255, 255, 255, 0.10)",
  borderCard: "rgba(255, 255, 255, 0.12)",
  borderDivider: "rgba(255, 255, 255, 0.055)",
  textPrimary: "#F4F4F5",
  textIcon: "#E4E4E7",
  textSecondary: "#9CA3AF",
  textMuted: "#6B7280",
  textSubtle: "#52525B",
  successDot: "#34D399",
  successText: "#34D399",
  dangerText: "#FDA4AF",
} as const;

export const THEMES: Record<ThemeId, ThemePalette> = {
  violet: {
    ...SHARED_GLASS,
    id: "violet",
    name: "紫罗兰",
    swatch: "#8B5CF6",
    brandIcon: iconViolet,
    bgCanvas: "#0E0D14",
    bgSurface: "#16141F",
    bgElevated: "rgba(28, 25, 42, 0.94)",
    bgWell: "#0B0A10",
    bgFooter: "#110F19",
    bgDialog: "#14121D",
    bgBar: "#100E18",
    bgSidebar: "#110F1A",
    bgList: "#15131F",
    glassSurface: "rgba(19, 17, 28, 0.84)",
    glassToolbar: "rgba(22, 20, 32, 0.94)",
    glassSubBar: "rgba(28, 25, 40, 0.95)",
    canvasBacking: "rgba(12, 11, 18, 0.96)",
    bgCardHover: "rgba(139, 92, 246, 0.16)",
    borderViolet: "rgba(139, 92, 246, 0.48)",
    borderActiveViolet: "rgba(167, 139, 250, 0.55)",
    selectionBorder: "#8B5CF6",
    accentSolid: "#7C3AED",
    accentHover: "#8B5CF6",
    accentActive: "#6D28D9",
    accentSoftBg: "rgba(139, 92, 246, 0.24)",
    accentSoft: "rgba(139, 92, 246, 0.16)",
    accentSegBg: "#29233D",
    violetTint: "#C4B5FD",
    textSection: "#8E8B9E",
  },
  cobalt: {
    ...SHARED_GLASS,
    id: "cobalt",
    name: "钴蓝",
    swatch: "#3B82F6",
    brandIcon: iconCobalt,
    bgCanvas: "#0B0F17",
    bgSurface: "#121824",
    bgElevated: "rgba(21, 29, 44, 0.94)",
    bgWell: "#080C13",
    bgFooter: "#0E1420",
    bgDialog: "#101622",
    bgBar: "#0C111B",
    bgSidebar: "#0D131E",
    bgList: "#111724",
    glassSurface: "rgba(15, 21, 34, 0.84)",
    glassToolbar: "rgba(18, 25, 40, 0.94)",
    glassSubBar: "rgba(24, 33, 52, 0.95)",
    canvasBacking: "rgba(10, 14, 22, 0.96)",
    bgCardHover: "rgba(59, 130, 246, 0.16)",
    borderViolet: "rgba(59, 130, 246, 0.48)",
    borderActiveViolet: "rgba(96, 165, 250, 0.55)",
    selectionBorder: "#3B82F6",
    accentSolid: "#2563EB",
    accentHover: "#3B82F6",
    accentActive: "#1D4ED8",
    accentSoftBg: "rgba(59, 130, 246, 0.24)",
    accentSoft: "rgba(59, 130, 246, 0.16)",
    accentSegBg: "#1D2B45",
    violetTint: "#93C5FD",
    textSection: "#8695AE",
  },
  emerald: {
    ...SHARED_GLASS,
    id: "emerald",
    name: "翠绿",
    swatch: "#10B981",
    brandIcon: iconEmerald,
    bgCanvas: "#0A1210",
    bgSurface: "#111C18",
    bgElevated: "rgba(20, 34, 29, 0.94)",
    bgWell: "#080E0C",
    bgFooter: "#0D1613",
    bgDialog: "#101A16",
    bgBar: "#0B1310",
    bgSidebar: "#0C1512",
    bgList: "#101B17",
    glassSurface: "rgba(14, 25, 21, 0.84)",
    glassToolbar: "rgba(17, 30, 25, 0.94)",
    glassSubBar: "rgba(23, 39, 33, 0.95)",
    canvasBacking: "rgba(9, 16, 13, 0.96)",
    bgCardHover: "rgba(16, 185, 129, 0.16)",
    borderViolet: "rgba(16, 185, 129, 0.48)",
    borderActiveViolet: "rgba(52, 211, 153, 0.55)",
    selectionBorder: "#10B981",
    accentSolid: "#059669",
    accentHover: "#10B981",
    accentActive: "#047857",
    accentSoftBg: "rgba(16, 185, 129, 0.24)",
    accentSoft: "rgba(16, 185, 129, 0.16)",
    accentSegBg: "#183329",
    violetTint: "#6EE7B7",
    textSection: "#7E9E93",
  },
  amber: {
    ...SHARED_GLASS,
    id: "amber",
    name: "琥珀",
    swatch: "#F59E0B",
    brandIcon: iconAmber,
    bgCanvas: "#13100A",
    bgSurface: "#1D1810",
    bgElevated: "rgba(35, 28, 18, 0.94)",
    bgWell: "#0F0C08",
    bgFooter: "#16120C",
    bgDialog: "#1A150E",
    bgBar: "#120F0A",
    bgSidebar: "#14110B",
    bgList: "#1B160F",
    glassSurface: "rgba(26, 21, 14, 0.84)",
    glassToolbar: "rgba(31, 25, 17, 0.94)",
    glassSubBar: "rgba(40, 32, 21, 0.95)",
    canvasBacking: "rgba(16, 13, 9, 0.96)",
    bgCardHover: "rgba(245, 158, 11, 0.16)",
    borderViolet: "rgba(245, 158, 11, 0.48)",
    borderActiveViolet: "rgba(251, 191, 36, 0.55)",
    selectionBorder: "#F59E0B",
    accentSolid: "#D97706",
    accentHover: "#F59E0B",
    accentActive: "#B45309",
    accentSoftBg: "rgba(245, 158, 11, 0.24)",
    accentSoft: "rgba(245, 158, 11, 0.16)",
    accentSegBg: "#382A16",
    violetTint: "#FCD34D",
    textSection: "#A1947C",
  },
  rose: {
    ...SHARED_GLASS,
    id: "rose",
    name: "绯红",
    swatch: "#F43F5E",
    brandIcon: iconRose,
    bgCanvas: "#140C10",
    bgSurface: "#1E1319",
    bgElevated: "rgba(36, 22, 30, 0.94)",
    bgWell: "#0F090C",
    bgFooter: "#170E13",
    bgDialog: "#1B1117",
    bgBar: "#130C10",
    bgSidebar: "#150D11",
    bgList: "#1C1218",
    glassSurface: "rgba(28, 17, 23, 0.84)",
    glassToolbar: "rgba(33, 20, 27, 0.94)",
    glassSubBar: "rgba(43, 26, 35, 0.95)",
    canvasBacking: "rgba(17, 10, 14, 0.96)",
    bgCardHover: "rgba(244, 63, 94, 0.16)",
    borderViolet: "rgba(244, 63, 94, 0.48)",
    borderActiveViolet: "rgba(251, 113, 133, 0.55)",
    selectionBorder: "#F43F5E",
    accentSolid: "#E11D48",
    accentHover: "#F43F5E",
    accentActive: "#BE123C",
    accentSoftBg: "rgba(244, 63, 94, 0.24)",
    accentSoft: "rgba(244, 63, 94, 0.16)",
    accentSegBg: "#3B1B26",
    violetTint: "#FDA4AF",
    textSection: "#A68490",
  },
  slate: {
    ...SHARED_GLASS,
    id: "slate",
    name: "极简灰",
    swatch: "#71717A",
    brandIcon: iconSlate,
    bgCanvas: "#101012",
    bgSurface: "#18181B",
    bgElevated: "rgba(32, 32, 36, 0.94)",
    bgWell: "#0B0B0D",
    bgFooter: "#121215",
    bgDialog: "#151518",
    bgBar: "#101012",
    bgSidebar: "#121214",
    bgList: "#17171A",
    glassSurface: "rgba(22, 22, 26, 0.84)",
    glassToolbar: "rgba(26, 26, 30, 0.94)",
    glassSubBar: "rgba(34, 34, 38, 0.95)",
    canvasBacking: "rgba(14, 14, 16, 0.96)",
    bgCardHover: "rgba(161, 161, 170, 0.16)",
    borderViolet: "rgba(161, 161, 170, 0.45)",
    borderActiveViolet: "rgba(212, 212, 216, 0.52)",
    selectionBorder: "#A1A1AA",
    accentSolid: "#52525B",
    accentHover: "#71717A",
    accentActive: "#3F3F46",
    accentSoftBg: "rgba(161, 161, 170, 0.24)",
    accentSoft: "rgba(161, 161, 170, 0.16)",
    accentSegBg: "#2B2B30",
    violetTint: "#D4D4D8",
    textSection: "#8E8E96",
  },
};

export const THEME_LIST: ReadonlyArray<ThemePalette> = [
  THEMES.violet,
  THEMES.cobalt,
  THEMES.emerald,
  THEMES.amber,
  THEMES.rose,
  THEMES.slate,
];

export const activeThemeId = signal<ThemeId>("violet");

let themeChangedHandler: ((theme: ThemePalette) => void) | null = null;

export function normalizeThemeId(raw: unknown): ThemeId {
  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase();
    if (key in THEMES) {
      return key as ThemeId;
    }
  }
  return "violet";
}

export function getTheme(): ThemePalette {
  return THEMES[activeThemeId()];
}

export function registerThemeChangedHandler(handler: (theme: ThemePalette) => void) {
  themeChangedHandler = handler;
}

export function applyAppTheme(id: ThemeId, opts?: { syncNative?: boolean }): ThemePalette {
  const normalized = normalizeThemeId(id);
  activeThemeId.set(normalized);
  const theme = THEMES[normalized];
  if (themeChangedHandler) {
    try {
      themeChangedHandler(theme);
    } catch {
      // Ignore handler errors outside desktop runtime
    }
  }
  if (opts?.syncNative !== false) {
    try {
      PixWitCore.applyThemeIcon(normalized);
    } catch {
      // Ignore native icon update failure in test / non-native runtime
    }
  }
  return theme;
}
