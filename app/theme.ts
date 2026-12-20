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
  warningText: string;
  warningBg: string;
  warningBorder: string;
  /** Foreground/thumbs drawn on saturated accent fills. */
  textOnAccent: string;
  /** Paired overlay tokens for badges/HUDs drawn over media or screenshots:
   * the surface stays dark and the foreground stays light in both modes. */
  overlaySurface: string;
  overlaySurfaceStrong: string;
  overlayForeground: string;
  overlayDangerForeground: string;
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
  warningText: "#FCD34D",
  warningBg: "rgba(245, 158, 11, 0.10)",
  warningBorder: "rgba(245, 158, 11, 0.28)",
  textOnAccent: "#FFFFFF",
  overlaySurface: "rgba(0, 0, 0, 0.64)",
  overlaySurfaceStrong: "rgba(0, 0, 0, 0.74)",
  overlayForeground: "#F4F4F5",
  overlayDangerForeground: "#FDA4AF",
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

export type ThemeMode = "light" | "dark" | "system";

const SHARED_LIGHT = {
  bgRow: "rgba(15, 23, 42, 0.035)",
  bgSubtle: "rgba(15, 23, 42, 0.055)",
  bgCard: "rgba(255, 255, 255, 0.82)",
  bgHover: "rgba(15, 23, 42, 0.065)",
  ghostHover: "rgba(15, 23, 42, 0.075)",
  ghostActive: "rgba(15, 23, 42, 0.13)",
  dangerHoverBg: "rgba(244, 63, 94, 0.12)",
  dangerHover: "rgba(244, 63, 94, 0.16)",
  trackOff: "rgba(15, 23, 42, 0.16)",
  dimMask: "rgba(15, 23, 42, 0.28)",
  idleDimMask: "rgba(15, 23, 42, 0.10)",
  borderHairline: "rgba(15, 23, 42, 0.12)",
  borderCard: "rgba(15, 23, 42, 0.16)",
  borderDivider: "rgba(15, 23, 42, 0.08)",
  bgCanvas: "#F6F5FA",
  bgSurface: "#FFFFFF",
  bgElevated: "rgba(255, 255, 255, 0.96)",
  bgWell: "#EEEBF3",
  bgFooter: "#F1EFF6",
  bgDialog: "#FFFFFF",
  bgBar: "#F8F7FB",
  bgSidebar: "#F3F1F8",
  bgList: "#FFFFFF",
  glassSurface: "rgba(255, 255, 255, 0.90)",
  glassToolbar: "rgba(252, 251, 255, 0.95)",
  glassSubBar: "rgba(246, 244, 251, 0.96)",
  canvasBacking: "rgba(236, 233, 242, 0.96)",
  textPrimary: "#18181B",
  textIcon: "#27272A",
  textSecondary: "#52525B",
  textSection: "#71717A",
  textMuted: "#A1A1AA",
  textSubtle: "#C4C4CC",
  successDot: "#059669",
  successText: "#047857",
  dangerText: "#BE123C",
  warningText: "#B45309",
  warningBg: "rgba(245, 158, 11, 0.14)",
  warningBorder: "rgba(180, 83, 9, 0.35)",
  textOnAccent: "#FFFFFF",
  overlaySurface: "rgba(15, 23, 42, 0.76)",
  overlaySurfaceStrong: "rgba(15, 23, 42, 0.84)",
  overlayForeground: "#FFFFFF",
  overlayDangerForeground: "#FFB4C0",
} as const;

type LightSurfaceTokens = Pick<
  ThemePalette,
  | "bgCanvas"
  | "bgSurface"
  | "bgElevated"
  | "bgWell"
  | "bgFooter"
  | "bgDialog"
  | "bgBar"
  | "bgSidebar"
  | "bgList"
  | "glassSurface"
  | "glassToolbar"
  | "glassSubBar"
  | "canvasBacking"
  | "bgCard"
  | "borderHairline"
  | "borderCard"
  | "borderDivider"
>;

/** Per-preset light surfaces keep the same subtle hue tint as dark themes
 * instead of collapsing every preset into one neutral white palette. */
const LIGHT_SURFACES: Record<ThemeId, LightSurfaceTokens> = {
  violet: {
    bgCanvas: "#F6F5FA",
    bgSurface: "#FDFCFF",
    bgElevated: "rgba(253, 252, 255, 0.96)",
    bgWell: "#EEEBF3",
    bgFooter: "#F1EFF6",
    bgDialog: "#FDFCFF",
    bgBar: "#F8F6FC",
    bgSidebar: "#F3F0F9",
    bgList: "#FAF8FE",
    glassSurface: "rgba(253, 252, 255, 0.90)",
    glassToolbar: "rgba(252, 250, 255, 0.95)",
    glassSubBar: "rgba(246, 244, 252, 0.96)",
    canvasBacking: "rgba(236, 233, 242, 0.96)",
    bgCard: "rgba(255, 253, 255, 0.86)",
    borderHairline: "rgba(76, 57, 140, 0.14)",
    borderCard: "rgba(76, 57, 140, 0.18)",
    borderDivider: "rgba(76, 57, 140, 0.09)",
  },
  cobalt: {
    bgCanvas: "#F3F7FD",
    bgSurface: "#FBFDFF",
    bgElevated: "rgba(251, 253, 255, 0.96)",
    bgWell: "#E9EFF8",
    bgFooter: "#ECF1F9",
    bgDialog: "#FBFDFF",
    bgBar: "#F5F9FE",
    bgSidebar: "#EEF3FB",
    bgList: "#F8FBFF",
    glassSurface: "rgba(251, 253, 255, 0.90)",
    glassToolbar: "rgba(248, 252, 255, 0.95)",
    glassSubBar: "rgba(238, 244, 253, 0.96)",
    canvasBacking: "rgba(228, 237, 248, 0.96)",
    bgCard: "rgba(249, 252, 255, 0.86)",
    borderHairline: "rgba(17, 55, 105, 0.14)",
    borderCard: "rgba(17, 55, 105, 0.18)",
    borderDivider: "rgba(17, 55, 105, 0.09)",
  },
  emerald: {
    bgCanvas: "#F2F8F5",
    bgSurface: "#FAFEFC",
    bgElevated: "rgba(250, 254, 252, 0.96)",
    bgWell: "#E6F1EC",
    bgFooter: "#EAF3EF",
    bgDialog: "#FAFEFC",
    bgBar: "#F4FAF7",
    bgSidebar: "#ECF5F1",
    bgList: "#F7FCFA",
    glassSurface: "rgba(250, 254, 252, 0.90)",
    glassToolbar: "rgba(246, 252, 249, 0.95)",
    glassSubBar: "rgba(235, 246, 241, 0.96)",
    canvasBacking: "rgba(224, 240, 234, 0.96)",
    bgCard: "rgba(248, 254, 251, 0.86)",
    borderHairline: "rgba(8, 68, 50, 0.14)",
    borderCard: "rgba(8, 68, 50, 0.18)",
    borderDivider: "rgba(8, 68, 50, 0.09)",
  },
  amber: {
    bgCanvas: "#FAF6EE",
    bgSurface: "#FFFDF9",
    bgElevated: "rgba(255, 253, 249, 0.96)",
    bgWell: "#F3ECDF",
    bgFooter: "#F5F0E6",
    bgDialog: "#FFFDF9",
    bgBar: "#FBF8F2",
    bgSidebar: "#F5F1E8",
    bgList: "#FCF9F3",
    glassSurface: "rgba(255, 253, 249, 0.90)",
    glassToolbar: "rgba(255, 252, 245, 0.95)",
    glassSubBar: "rgba(249, 242, 230, 0.96)",
    canvasBacking: "rgba(241, 233, 218, 0.96)",
    bgCard: "rgba(255, 252, 246, 0.86)",
    borderHairline: "rgba(105, 65, 5, 0.14)",
    borderCard: "rgba(105, 65, 5, 0.18)",
    borderDivider: "rgba(105, 65, 5, 0.09)",
  },
  rose: {
    bgCanvas: "#FAF3F5",
    bgSurface: "#FFFBFC",
    bgElevated: "rgba(255, 251, 252, 0.96)",
    bgWell: "#F5E8EC",
    bgFooter: "#F6EBEF",
    bgDialog: "#FFFBFC",
    bgBar: "#FCF6F8",
    bgSidebar: "#F7EDF0",
    bgList: "#FDF7F9",
    glassSurface: "rgba(255, 251, 252, 0.90)",
    glassToolbar: "rgba(255, 249, 251, 0.95)",
    glassSubBar: "rgba(251, 238, 243, 0.96)",
    canvasBacking: "rgba(244, 228, 234, 0.96)",
    bgCard: "rgba(255, 250, 252, 0.86)",
    borderHairline: "rgba(110, 20, 48, 0.14)",
    borderCard: "rgba(110, 20, 48, 0.18)",
    borderDivider: "rgba(110, 20, 48, 0.09)",
  },
  slate: {
    bgCanvas: "#F4F4F5",
    bgSurface: "#FCFCFD",
    bgElevated: "rgba(252, 252, 253, 0.96)",
    bgWell: "#ECECEE",
    bgFooter: "#F0F0F1",
    bgDialog: "#FCFCFD",
    bgBar: "#F7F7F8",
    bgSidebar: "#F1F1F3",
    bgList: "#FAFAFB",
    glassSurface: "rgba(252, 252, 253, 0.90)",
    glassToolbar: "rgba(250, 250, 252, 0.95)",
    glassSubBar: "rgba(243, 243, 246, 0.96)",
    canvasBacking: "rgba(233, 233, 236, 0.96)",
    bgCard: "rgba(251, 251, 252, 0.86)",
    borderHairline: "rgba(24, 24, 27, 0.14)",
    borderCard: "rgba(24, 24, 27, 0.18)",
    borderDivider: "rgba(24, 24, 27, 0.09)",
  },
};

const LIGHT_ACCENTS: Record<
  ThemeId,
  {
    bgCardHover: string;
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
    textSection: string;
  }
> = {
  violet: {
    bgCardHover: "rgba(139, 92, 246, 0.12)",
    borderViolet: "rgba(124, 58, 237, 0.42)",
    borderActiveViolet: "rgba(109, 40, 217, 0.58)",
    selectionBorder: "#7C3AED",
    accentSolid: "#7C3AED",
    accentHover: "#8B5CF6",
    accentActive: "#6D28D9",
    accentSoftBg: "rgba(139, 92, 246, 0.16)",
    accentSoft: "rgba(139, 92, 246, 0.10)",
    accentSegBg: "#EDE9FE",
    violetTint: "#6D28D9",
    textSection: "#6D6A7D",
  },
  cobalt: {
    bgCardHover: "rgba(59, 130, 246, 0.12)",
    borderViolet: "rgba(37, 99, 235, 0.42)",
    borderActiveViolet: "rgba(29, 78, 216, 0.58)",
    selectionBorder: "#2563EB",
    accentSolid: "#2563EB",
    accentHover: "#3B82F6",
    accentActive: "#1D4ED8",
    accentSoftBg: "rgba(59, 130, 246, 0.16)",
    accentSoft: "rgba(59, 130, 246, 0.10)",
    accentSegBg: "#DBEAFE",
    violetTint: "#1D4ED8",
    textSection: "#5E6C84",
  },
  emerald: {
    bgCardHover: "rgba(16, 185, 129, 0.12)",
    borderViolet: "rgba(5, 150, 105, 0.42)",
    borderActiveViolet: "rgba(4, 120, 87, 0.58)",
    selectionBorder: "#059669",
    accentSolid: "#059669",
    accentHover: "#10B981",
    accentActive: "#047857",
    accentSoftBg: "rgba(16, 185, 129, 0.16)",
    accentSoft: "rgba(16, 185, 129, 0.10)",
    accentSegBg: "#D1FAE5",
    violetTint: "#047857",
    textSection: "#5F7A70",
  },
  amber: {
    bgCardHover: "rgba(245, 158, 11, 0.14)",
    borderViolet: "rgba(217, 119, 6, 0.42)",
    borderActiveViolet: "rgba(180, 83, 9, 0.58)",
    selectionBorder: "#D97706",
    accentSolid: "#D97706",
    accentHover: "#F59E0B",
    accentActive: "#B45309",
    accentSoftBg: "rgba(245, 158, 11, 0.18)",
    accentSoft: "rgba(245, 158, 11, 0.11)",
    accentSegBg: "#FEF3C7",
    violetTint: "#B45309",
    textSection: "#7C6A4C",
  },
  rose: {
    bgCardHover: "rgba(244, 63, 94, 0.12)",
    borderViolet: "rgba(225, 29, 72, 0.42)",
    borderActiveViolet: "rgba(190, 18, 60, 0.58)",
    selectionBorder: "#E11D48",
    accentSolid: "#E11D48",
    accentHover: "#F43F5E",
    accentActive: "#BE123C",
    accentSoftBg: "rgba(244, 63, 94, 0.16)",
    accentSoft: "rgba(244, 63, 94, 0.10)",
    accentSegBg: "#FFE4E6",
    violetTint: "#BE123C",
    textSection: "#7D5C66",
  },
  slate: {
    bgCardHover: "rgba(113, 113, 122, 0.12)",
    borderViolet: "rgba(82, 82, 91, 0.40)",
    borderActiveViolet: "rgba(63, 63, 70, 0.56)",
    selectionBorder: "#52525B",
    accentSolid: "#52525B",
    accentHover: "#71717A",
    accentActive: "#3F3F46",
    accentSoftBg: "rgba(113, 113, 122, 0.16)",
    accentSoft: "rgba(113, 113, 122, 0.10)",
    accentSegBg: "#E4E4E7",
    violetTint: "#3F3F46",
    textSection: "#6E6E76",
  },
};

export const LIGHT_THEMES: Record<ThemeId, ThemePalette> = {
  violet: { ...THEMES.violet, ...SHARED_LIGHT, ...LIGHT_SURFACES.violet, ...LIGHT_ACCENTS.violet },
  cobalt: { ...THEMES.cobalt, ...SHARED_LIGHT, ...LIGHT_SURFACES.cobalt, ...LIGHT_ACCENTS.cobalt },
  emerald: { ...THEMES.emerald, ...SHARED_LIGHT, ...LIGHT_SURFACES.emerald, ...LIGHT_ACCENTS.emerald },
  amber: { ...THEMES.amber, ...SHARED_LIGHT, ...LIGHT_SURFACES.amber, ...LIGHT_ACCENTS.amber },
  rose: { ...THEMES.rose, ...SHARED_LIGHT, ...LIGHT_SURFACES.rose, ...LIGHT_ACCENTS.rose },
  slate: { ...THEMES.slate, ...SHARED_LIGHT, ...LIGHT_SURFACES.slate, ...LIGHT_ACCENTS.slate },
};

export const activeThemeId = signal<ThemeId>("violet");
export const activeThemeMode = signal<ThemeMode>("dark");
const systemLightTheme = signal<boolean>(false);

let themeChangedHandler: ((theme: ThemePalette) => void) | null = null;
let lastAppliedThemeSignature = "";

export function normalizeThemeId(raw: unknown): ThemeId {
  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase();
    if (key in THEMES) {
      return key as ThemeId;
    }
  }
  return "violet";
}

export function normalizeThemeMode(raw: unknown): ThemeMode {
  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase();
    if (key === "light" || key === "dark" || key === "system") return key;
  }
  return "dark";
}

export function resolveThemeMode(mode: ThemeMode = activeThemeMode()): "light" | "dark" {
  if (mode === "system") return systemLightTheme() ? "light" : "dark";
  return mode === "light" ? "light" : "dark";
}

export function setSystemLightTheme(light: boolean) {
  const next = !!light;
  if (systemLightTheme() !== next) systemLightTheme.set(next);
}

export function getTheme(): ThemePalette {
  const id = activeThemeId();
  return resolveThemeMode() === "light" ? LIGHT_THEMES[id] : THEMES[id];
}

export interface DisabledControlColors {
  backgroundColor: string;
  foreground: string;
}

/**
 * Paired readable colors for disabled HUD/button states. The foreground must
 * change with the background; keeping textOnAccent fixed over a light disabled
 * background produces invisible white-on-white labels in light mode.
 */
export function resolveDisabledControlColors(theme: ThemePalette): DisabledControlColors {
  return {
    backgroundColor: theme.bgSubtle,
    foreground: theme.textSecondary,
  };
}

export function registerThemeChangedHandler(handler: (theme: ThemePalette) => void) {
  themeChangedHandler = handler;
}

export function applyAppTheme(id: ThemeId, opts?: { syncNative?: boolean }): ThemePalette {
  const normalized = normalizeThemeId(id);
  activeThemeId.set(normalized);
  const theme = getTheme();
  const signature = `${normalized}:${resolveThemeMode()}`;
  const effectiveChanged = signature !== lastAppliedThemeSignature;
  lastAppliedThemeSignature = signature;
  if (themeChangedHandler && effectiveChanged) {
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

export function applyThemeMode(
  mode: ThemeMode,
  opts?: { syncNative?: boolean },
): ThemePalette {
  const normalized = normalizeThemeMode(mode);
  activeThemeMode.set(normalized);
  if (normalized === "system") {
    try {
      const light = PixWitCore.getSystemLightTheme();
      systemLightTheme.set(!!light);
    } catch {
      // Keep existing fallback outside the desktop runtime.
    }
  }
  return applyAppTheme(activeThemeId(), opts);
}

/** Re-checks Windows' AppsUseLightTheme setting when following system mode. */
export function refreshSystemThemeFromNative(): boolean {
  let light = false;
  try {
    light = !!PixWitCore.getSystemLightTheme();
  } catch {
    light = false;
  }
  const previous = systemLightTheme();
  setSystemLightTheme(light);
  if (activeThemeMode() === "system" && previous !== !!light) {
    applyAppTheme(activeThemeId(), { syncNative: false });
  }
  return light;
}
