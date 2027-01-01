import { clearTimer, createWindowOwner } from "./lifecycle";
import { Canvas, Image, mount, Notifications, PanResponder, Scroll, signal, Storage, Text, View, type ViewRef } from "nsh";
import { Button, Input } from "nsh/base";
import { pixTooltip } from "./PixTooltip";
import {
  Application,
  displays,
  GlobalShortcut,
  isAvailable,
  Menu,
  Tray,
  Window,
  type MenuItem,
  type WindowOptions,
  type WindowRef,
} from "nsh/desktop";
import {
  createDelayedCaptureState,
  delayedCaptureActionLabel,
  IDLE_DELAYED_CAPTURE_STATE,
  tickDelayedCaptureState,
  type DelayedCaptureAction,
  type DelayedCaptureSeconds,
} from "./delayedCaptureLogic";
import {
  clearNotificationTargets,
  registerNotificationTarget,
  resolveNotificationTarget,
  type NotificationTargetAction,
} from "./notificationLogic";
import { PixWitCore } from "pixwit-native";

import areaIcon from "./assets/icons/area_screenshot.svg";
import arrowIcon from "./assets/icons/arrow.svg";
import circleIcon from "./assets/icons/circle.svg";
import closeIcon from "./assets/icons/close.svg";
import copyIcon from "./assets/icons/copy.svg";
import lineIcon from "./assets/icons/line.svg";
import mosaicIcon from "./assets/icons/mosaic.svg";
import penIcon from "./assets/icons/pen.svg";
import pinIcon from "./assets/icons/pin.svg";
import rectIcon from "./assets/icons/rect.svg";
import saveIcon from "./assets/icons/save.svg";
import scanIcon from "./assets/icons/scan.svg";
import {
  pickDefaultOcrView,
  resolveOcrCopyPayload,
  type OcrAsyncPoll,
  type OcrBox,
  type OcrFigure,
  type OcrLayoutBlock,
  type OcrViewMode,
} from "./ocrLogic";
import { OcrResultPanel } from "./OcrResultPanel";
import { OcrTextOverlay } from "./OcrTextOverlay";
import textIcon from "./assets/icons/text.svg";
import undoIcon from "./assets/icons/undo.svg";
import {
  applySelectionDrag,
  clampRectToBounds,
  computeArrowWings,
  computeCroppedStickySize,
  computeFloatingBarLayout,
  computeOverlayOcrPanelRect,
  computeScrollBarPosition,
  computeStickyDragOrigin,
  DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE,
  estimateOverlaySubBarWidth,
  extractImagePathFromArgs,
  findDetectedWindowAtPoint,
  findWindowRectAtPoint,
  formatControlLabel,
  getSelectionHandles,
  hitTestSelection,
  mapStickyCropToPixels,
  matchFrozenMonitorDisplay,
  pickControlHoverRect,
  resolveOverlayCopyAction,
  resolveOverlaySafeArea,
  resolveOverlayViewport,
  sameControlHover,
  shouldRefreshControlProbe,
  shouldSkipControlProbe,
  type DetectedWindow,
  type DragMode,
  type Rect,
  type UiControlHover,
  type UiControlProbe,
} from "./selectionGeometry";
import {
  activeCaptureShortcut,
  captureShortcutLabel,
  captureShortcutRecordingActive,
  DEFAULT_CAPTURE_SHORTCUT,
  normalizeCaptureShortcut,
  setCaptureShortcutStatus,
  shortcutRetryDelayMs,
} from "./captureShortcut";
import { activeLocale, normalizeLocale, t, tr } from "./i18n";
import {
  createDelayedCaptureCountdownWindowOptions,
  createMainCapsuleWindowOptions,
  createRecordingAnnotationWindowOptions,
  createRecordingBarWindowOptions,
  createRecordingFrameWindowOptions,
  createRegionOverlayWindowOptions,
  createScrollCaptureBarWindowOptions,
  createScrollFrameOverlayWindowOptions,
  createSettingsWindowOptions,
  createStickyWindowOptions,
  createViewerWindowOptions,
} from "./windowOptions";
import {
  consumeRecordingCleanupStatus,
  formatRecordingFinalizeUiLog,
  formatRecordingMeta,
  type RecordingCleanupStatus,
  type RecordingFinalizeTimings,
  physicalRectToLogicalRect,
} from "./recordingLogic";
import { cleanupEditorSession } from "./MediaEditor";
import {
  focusSettingsRoot,
  getConfiguredRecordAudio,
  getConfiguredRecordFps,
  isFloatingCapsuleEnabled,
  loadPreferences,
  persistCaptureShortcutValue,
  SettingsWindow,
} from "./SettingsWindow";
import {
  activeThemeId,
  activeThemeMode,
  getTheme,
  refreshSystemThemeFromNative,
  registerThemeChangedHandler,
} from "./theme";
import { openDirectImageFile, refreshGallery, setPinImageHandler, ViewerWindow } from "./ViewerWindow";

type ToolId =
  | "none"
  | "rect"
  | "circle"
  | "arrow"
  | "line"
  | "pen"
  | "polyline"
  | "step"
  | "mosaic"
  | "blur"
  | "inpaint"
  | "watermark"
  | "text";
type OverlayStage = "idle" | "dragging" | "selected";

interface ScrollCaptureStatus {
  ok: boolean;
  active: boolean;
  autoRunning: boolean;
  direction: "vertical" | "horizontal";
  width: number;
  height: number;
  framesCount: number;
  reachedEnd: boolean;
  previewUrl: string;
  message: string;
}

interface ColorSampleResult {
  ok: boolean;
  x: number;
  y: number;
  r: number;
  g: number;
  b: number;
  hex: string;
  hexPlain: string;
  rgb: string;
  loupeUrl: string;
}

interface CaptureResult {
  ok: boolean;
  width: number;
  height: number;
  filePath: string;
  previewUrl: string;
  captureMs: number;
  clipboardMs: number;
  clipboardCopied?: boolean;
  error?: string | null;
}

interface FreezeResult {
  ok: boolean;
  originX: number;
  originY: number;
  width: number;
  height: number;
  previewUrl: string;
  windows?: DetectedWindow[];
  elapsedMs: number;
  error?: string | null;
}

interface CopyResult {
  ok: boolean;
  deduplicated: boolean;
  elapsedMs: number;
  message: string;
}

interface AnnotationResult {
  ok: boolean;
  previewUrl: string;
  undoDepth: number;
  elapsedMs: number;
  message: string;
}

interface SaveResult {
  ok: boolean;
  filePath: string;
  message: string;
}

interface OcrResult {
  ok: boolean;
  text: string;
  elapsedMs: number;
  error?: string | null;
}

interface RecordStatusResult {
  ok: boolean;
  recording: boolean;
  paused: boolean;
  elapsedSec: number;
  filePath: string;
  captureMode?: string;
  encoder?: string;
  audio?: string;
  message: string;
}

interface RecordFinalizeStatus {
  active: boolean;
  done: boolean;
  stage?: string;
  error?: string | null;
  result: RecordStatusResult | null;
  timings?: RecordingFinalizeTimings | null;
}

interface UiProbeResult {
  ok: boolean;
  controls: UiControlProbe[];
  source: string;
  elapsedMs: number;
  message: string;
}

interface UiProbeRequestToken {
  requestId: number;
}

interface AsyncUiProbeResult {
  requestId: number;
  inFlight: boolean;
  result: UiProbeResult | null;
}

interface PinCropResult {
  ok: boolean;
  previewUrl: string;
  width: number;
  height: number;
  undoDepth: number;
  elapsedMs: number;
  message: string;
}

// Design tokens & palette now resolve dynamically via getTheme() in ./theme.ts

const BTN_TRANSITION = {
  transitionProperty: "background-color, border-color, opacity, transform",
  transitionDuration: "110ms",
  transitionTimingFunction: "ease-out",
} as const;

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

// Core high-frequency screenshot annotation tools kept directly on the main bar
const CORE_TOOL_ITEMS: ReadonlyArray<{ id: ToolId; label: string; icon: typeof rectIcon }> = [
  { id: "rect", label: "矩形", icon: rectIcon },
  { id: "circle", label: "椭圆", icon: circleIcon },
  { id: "arrow", label: "箭头", icon: arrowIcon },
  { id: "line", label: "直线", icon: lineIcon },
  { id: "pen", label: "画笔", icon: penIcon },
  { id: "mosaic", label: "马赛克", icon: mosaicIcon },
  { id: "text", label: "文字", icon: textIcon },
];

// Secondary annotation tools folded under the compact "更多" button to keep the main bar slim
const MORE_TOOL_ITEMS: ReadonlyArray<{ id: ToolId; label: string; badge: string }> = [
  { id: "step", label: "序号步标", badge: "①序号" },
  { id: "blur", label: "模糊", badge: "模糊" },
  { id: "polyline", label: "折线（右键/回车完成）", badge: "折线" },
  { id: "inpaint", label: "智能涂抹", badge: "涂抹" },
  { id: "watermark", label: "自定义水印", badge: "水印" },
];

function isMoreTool(tool: ToolId): boolean {
  return MORE_TOOL_ITEMS.some((item) => item.id === tool);
}

const COLOR_SWATCHES: ReadonlyArray<string> = [
  "#EF4444",
  "#F59E0B",
  "#10B981",
  "#3B82F6",
  "#8B5CF6",
  "#18181B",
];

const THICKNESS_DOTS: ReadonlyArray<{ label: string; value: number; dotSize: number }> = [
  { label: "细", value: 3, dotSize: 5 },
  { label: "中", value: 5, dotSize: 9 },
  { label: "粗", value: 9, dotSize: 13 },
];

// Shared reactive state across windows
const statusHint = signal<string>("就绪");
const pinPreviewUrl = signal<string>("");
const pinWidth = signal<number>(0);
const pinHeight = signal<number>(0);
const annotatedUrl = signal<string>("");
const imgWidth = signal<number>(0);
const imgHeight = signal<number>(0);
const undoDepth = signal<number>(0);

const activeTool = signal<ToolId>("none");
const moreToolsOpen = signal<boolean>(false);
const activeColor = signal<string>("#EF4444");
const activeThickness = signal<number>(5);
const ANNOT_STYLE_STORAGE_KEY = "pixwit.annotStyle.v1";

function persistAnnotationStyle(color: string, thickness: number) {
  try {
    void Storage.setItem(ANNOT_STYLE_STORAGE_KEY, JSON.stringify({ color, thickness })).catch(() => {});
  } catch {
    // Storage persistence is best-effort.
  }
}

function setAnnotationColor(hex: string) {
  activeColor.set(hex);
  persistAnnotationStyle(hex, activeThickness());
}

function setAnnotationThickness(value: number) {
  activeThickness.set(value);
  persistAnnotationStyle(activeColor(), value);
}

function restoreAnnotationStyle() {
  try {
    void Storage.getItem(ANNOT_STYLE_STORAGE_KEY)
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw) as { color?: unknown; thickness?: unknown };
        if (typeof parsed.color === "string" && /^#[0-9a-fA-F]{6}$/.test(parsed.color)) {
          activeColor.set(parsed.color);
        }
        if (typeof parsed.thickness === "number" && Number.isFinite(parsed.thickness) && parsed.thickness >= 1 && parsed.thickness <= 24) {
          activeThickness.set(parsed.thickness);
        }
      })
      .catch(() => {});
  } catch {
    // Ignore storage read failures in headless mode.
  }
}

const delayedCaptureState = signal(IDLE_DELAYED_CAPTURE_STATE);
let delayedCaptureTimer: number | undefined;
let delayedCaptureFireTimer: number | undefined;
let notificationPressUnsubscribe: (() => void) | null = null;

function cancelDelayedCapture() {
  if (delayedCaptureTimer !== undefined) {
    clearInterval(delayedCaptureTimer);
    delayedCaptureTimer = undefined;
  }
  if (delayedCaptureFireTimer !== undefined) {
    clearTimeout(delayedCaptureFireTimer);
    delayedCaptureFireTimer = undefined;
  }
  delayedCaptureState.set(IDLE_DELAYED_CAPTURE_STATE);
  if (isAvailable) {
    Window.get("delay-countdown")?.close();
  }
}

function DelayedCaptureCountdownView() {
  return (
    <View
      focusable
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          cancelDelayedCapture();
        }
      }}
      style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 8 }}
    >
      {(() => {
        const T = getTheme();
        const st = delayedCaptureState();
        const zh = activeLocale() === "zh-CN";
        return (
          <View
            style={{
              width: 210,
              paddingHorizontal: 18,
              paddingVertical: 14,
              borderRadius: 16,
              borderCurve: "continuous",
              backgroundColor: T.glassSurface,
              borderWidth: 1,
              borderColor: T.borderViolet,
              alignItems: "center",
              gap: 6,
            }}
          >
            <Text style={{ color: T.textSecondary, fontSize: 12 }}>
              {delayedCaptureActionLabel(st.action, zh)}
            </Text>
            <Text style={{ color: T.violetTint, fontSize: 38, fontWeight: "700" }}>
              {st.remainingSec}
            </Text>
            <Button
              onPress={cancelDelayedCapture}
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 4,
                borderRadius: 999,
                backgroundColor: T.bgSubtle,
                borderWidth: 1,
                borderColor: T.borderHairline,
              }}
            >
              <Text style={{ color: T.textPrimary, fontSize: 11 }}>
                {tr("取消 (Esc)", "Cancel (Esc)")}
              </Text>
            </Button>
          </View>
        );
      })()}
    </View>
  );
}

function startDelayedCapture(delaySec: DelayedCaptureSeconds, action: DelayedCaptureAction) {
  if (!isAvailable) return;
  cancelDelayedCapture();
  delayedCaptureState.set(createDelayedCaptureState(delaySec, action));
  const win = openWindowSafely(
    DelayedCaptureCountdownView,
    createDelayedCaptureCountdownWindowOptions(),
    "延时倒计时窗口打开失败",
  );
  if (!win) {
    delayedCaptureState.set(IDLE_DELAYED_CAPTURE_STATE);
    return;
  }
  delayedCaptureTimer = setInterval(() => {
    const { next, fireAction } = tickDelayedCaptureState(delayedCaptureState());
    delayedCaptureState.set(next);
    if (fireAction) {
      if (delayedCaptureTimer !== undefined) {
        clearInterval(delayedCaptureTimer);
        delayedCaptureTimer = undefined;
      }
      Window.get("delay-countdown")?.close();
      delayedCaptureFireTimer = setTimeout(() => {
        delayedCaptureFireTimer = undefined;
        if (fireAction === "fullscreen") {
          startCaptureFlow(true);
        } else if (fireAction === "record_cursor") {
          startFullscreenRecording("cursor");
        } else {
          startCaptureFlow(false);
        }
      }, 80);
    }
  }, 1000);
}
const annotationText = signal<string>("PixWit 标注");
const textFontSize = signal<number>(26);

const frozenUrl = signal<string>("");
const frozenOriginX = signal<number>(0);
const frozenOriginY = signal<number>(0);
const frozenWidth = signal<number>(1920);
const frozenHeight = signal<number>(1080);

const overlayStage = signal<OverlayStage>("idle");
const detectedWindows = signal<DetectedWindow[]>([]);
const hoverWindowRect = signal<Rect | null>(null);
const hoverControlHover = signal<UiControlHover | null>(null);
const selRect = signal<Rect>({ x: 0, y: 0, w: 0, h: 0 });
/** 选区遮罩根视图经 `onLayout` 实测的逻辑尺寸（未实测时为 0×0，热复用期间保留不重置）。 */
const overlayMeasuredBounds = signal<{ width: number; height: number }>({ width: 0, height: 0 });
/** 冻结画面来源显示器的逻辑 bounds（points）。 */
const overlayMonitorBounds = signal<{ x: number; y: number; width: number; height: number }>({
  x: 0,
  y: 0,
  width: 0,
  height: 0,
});
/** 冻结画面来源显示器扣除任务栏/停靠栏后的逻辑 visibleBounds（points），用于浮动菜单安全区收敛。 */
const overlayMonitorVisibleBounds = signal<{ x: number; y: number; width: number; height: number }>({
  x: 0,
  y: 0,
  width: 0,
  height: 0,
});
const overlayScreenOrigin = signal<{ x: number; y: number }>({ x: 0, y: 0 });
/** 主工具条经 `onLayout` 实测的尺寸（跨热复用会话保留，语言切换时按新实测覆盖）。 */
const toolbarMeasuredSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });
/** 二级样式条的实测尺寸（`onLayout`），供浮动布局收敛使用。 */
const subBarSize = signal<{ width: number; height: number }>({ width: 0, height: 34 });
const regionCommitted = signal<boolean>(false);
let lastRegionAutoCopied = false;
let overlayCopyInFlight = false;

const dragMode = signal<DragMode>("none");
const dragOrigin = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const dragStartRect = signal<Rect>({ x: 0, y: 0, w: 0, h: 0 });
const hoverZone = signal<DragMode>("new");

const annotStart = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const annotCurrent = signal<{ x: number; y: number }>({ x: 0, y: 0 });
const freehandPoints = signal<Array<{ x: number; y: number }>>([]);
const polylinePoints = signal<Array<{ x: number; y: number }>>([]);
const watermarkText = signal<string>("PixWit 内部资料");
const stepCounter = signal<number>(1);
const isAnnotDragging = signal<boolean>(false);
const colorSample = signal<ColorSampleResult | null>(null);
const colorPointerPos = signal<{ x: number; y: number }>({ x: 0, y: 0 });

let lastColorSampleTs = 0;

const stickyBaseSize = signal<{ width: number; height: number }>({ width: 380, height: 240 });
const stickyZoom = signal<number>(1.0);
const stickyOpacity = signal<number>(1.0);
const stickyHover = signal<boolean>(false);
const stickyCropMode = signal<boolean>(false);
const stickyCropRect = signal<Rect | null>(null);
const stickyLayoutSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });

const overlayOcrText = signal<string | null>(null);
const overlayOcrMarkdown = signal<string>("");
const overlayOcrView = signal<OcrViewMode>("markdown");
const overlayOcrMs = signal<number>(0);
const overlayOcrBusy = signal<boolean>(false);
const overlayOcrStage = signal<string>("");
const overlayOcrProgress = signal<{ done: number; total: number }>({ done: 0, total: 0 });
const overlayOcrBlocks = signal<OcrBox[]>([]);
const overlayOcrImageSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });
const overlayOcrLayout = signal<OcrLayoutBlock[]>([]);
const overlayOcrFigures = signal<OcrFigure[]>([]);
const overlayOcrOverlayVisible = signal<boolean>(false);
const overlayOcrSelectedBoxes = signal<number[]>([]);
const overlayOcrError = signal<string | null>(null);
const recState = signal<{ recording: boolean; paused: boolean }>({
  recording: false,
  paused: false,
});
const recElapsedSec = signal<number>(0);
const recMeta = signal<{ captureMode: string; encoder: string; audio: string }>({
  captureMode: "",
  encoder: "",
  audio: "",
});
const recFrameBlinkOn = signal<boolean>(true);
const recAnnotActive = signal<boolean>(false);
const recAnnotStrokes = signal<Array<Array<{ x: number; y: number }>>>([]);
const recCurrentStroke = signal<Array<{ x: number; y: number }>>([]);
const recAnnotRevision = signal<number>(0);
const lastRecordedVideoPath = signal<string>("");
const recFinalizeActive = signal<boolean>(false);
const recFinalizeStage = signal<string>("");
const recFinalizeMessage = signal<string>("");
const scrollState = signal<ScrollCaptureStatus>({
  ok: false,
  active: false,
  autoRunning: false,
  direction: "vertical",
  width: 0,
  height: 0,
  framesCount: 0,
  reachedEnd: false,
  previewUrl: "",
  message: "就绪",
});
const toastMessage = signal<string | null>(null);

let recPollTimer: number | undefined;
let recFinalizeTimer: number | undefined;
let recCleanupPending = false;
let recFinalizeHideTimer: number | undefined;
let recFinalizeRequestAt: number | undefined;
let recFinalizeResponseAt: number | undefined;
let recWindowLogicalRect: { x: number; y: number; width: number; height: number } | null = null;
let recFrameBlinkTimer: number | undefined;
let scrollStatusPollTimer: number | undefined;
let toastTimer: number | undefined;
const overlayWindow = createWindowOwner<WindowRef>();
let overlayRootRef: ViewRef | null = null;
let overlayVisible = false;
let warmedOverlayDisplayId = "";
let warmedOverlayBounds: { x: number; y: number; width: number; height: number } | null = null;
let overlayIdleDestroyTimer: number | undefined;
const OVERLAY_IDLE_DESTROY_MS = 60_000;

function focusOverlayRoot() {
  overlayRootRef?.focus();
  setTimeout(() => {
    if (isOverlayActive() && activeTool() !== "text" && activeTool() !== "watermark") {
      overlayRootRef?.focus();
    }
  }, 16);
}
function isOverlayActive(): boolean {
  return overlayVisible && overlayWindow.current() !== null;
}
let capsuleVisible = true;
let lastCapsuleSetting = true;
const stickyWindow = createWindowOwner<WindowRef>();
const recordingBar = createWindowOwner<WindowRef>();
const annotationWindow = createWindowOwner<WindowRef>();
const scrollBar = createWindowOwner<WindowRef>();
let overlayOcrTimer: number | undefined;
let overlayOcrRequestId = 0;
let pendingDragRect: Rect | null = null;
let dragCoalesceTimer: number | undefined;
let lastDragCommitTs = 0;
function cancelPendingDragRect() {
  dragCoalesceTimer = clearTimer(dragCoalesceTimer, clearTimeout);
  pendingDragRect = null;
}
let finalizeBarDismissed = false;

let lastControlProbeKey = "";
let lastControlProbePos = { x: 0, y: 0 };
let lastControlProbeTs = 0;
let uiProbePollTimer: number | undefined;
let uiProbeWaitId = 0;
let uiProbeWaitKey = "";
let uiProbeWaitUntil = 0;
let pendingControlSnap: UiControlHover | null = null;
let stickyCropOrigin: { x: number; y: number } | null = null;
let stickyRootRef: ViewRef | null = null;

// Esc is only registered globally while realtime annotation mode is active;
// it is not a capture hotkey (CAPTURE_SHORTCUTS stays alt+w only).
const ANNOTATION_EXIT_SHORTCUT = "escape";
let annotEscWant = false;
let annotEscBusy = false;
let annotEscRegistered = false;
let annotEscWarned = false;
let recAnnotViewRef: ViewRef | null = null;

// Single configurable capture hotkey (default Alt+W). Only this one capture
// accelerator is ever registered; the annotation Esc key is separate and only
// alive during realtime annotation.
let registeredCaptureKey: string | null = null;
let captureRegisterBusy = false;
let captureRegisterToken = 0;
let captureAttemptedKey: string | null = null;
let captureRetryAt = 0;
let captureRegisterFailures = 0;
let capturePausedForRecording = false;

function captureKeyHandler() {
  startCaptureFlow(false);
}

function registerCaptureShortcut(raw: string) {
  if (!isAvailable) return;
  const wanted = normalizeCaptureShortcut(raw);
  if (captureShortcutRecordingActive()) return;
  if (captureRegisterBusy || registeredCaptureKey === wanted) return;
  if (captureAttemptedKey === wanted && Date.now() < captureRetryAt) return;
  const token = ++captureRegisterToken;
  if (registeredCaptureKey) {
    GlobalShortcut.unregister(registeredCaptureKey);
    registeredCaptureKey = null;
  }
  captureAttemptedKey = wanted;
  captureRegisterBusy = true;
  void GlobalShortcut.register(wanted, captureKeyHandler)
    .then((ok) => {
      if (token !== captureRegisterToken) {
        if (ok) GlobalShortcut.unregister(wanted);
        return;
      }
      captureRegisterBusy = false;
      if (ok) {
        registeredCaptureKey = wanted;
        captureAttemptedKey = null;
        captureRetryAt = 0;
        captureRegisterFailures = 0;
        const label = captureShortcutLabel(wanted);
        statusHint.set(`截图快捷键 ${label} 已就绪`);
        setCaptureShortcutStatus({ kind: "ok", message: `当前生效：${label}` });
        return;
      }
      PixWitCore.logViewerEvent(`capture shortcut rejected by host: ${wanted}`);
      if (wanted === DEFAULT_CAPTURE_SHORTCUT) {
        captureRegisterFailures += 1;
        captureRetryAt = Date.now() + shortcutRetryDelayMs(captureRegisterFailures);
        const label = captureShortcutLabel(wanted);
        const msg = `截图快捷键 ${label} 注册失败（可能被其他程序占用），${Math.round(
          shortcutRetryDelayMs(captureRegisterFailures) / 1000,
        )} 秒后重试`;
        statusHint.set(msg);
        setCaptureShortcutStatus({ kind: "error", message: msg });
        notifyRecordingDone("PixWit 快捷键注册失败", msg, "pixwit-shortcut-status");
        return;
      }
      const fallback = DEFAULT_CAPTURE_SHORTCUT;
      activeCaptureShortcut.set(fallback);
      persistCaptureShortcutValue(fallback);
      const fallbackLabel = captureShortcutLabel(fallback);
      const msg = `快捷键 ${captureShortcutLabel(wanted)} 不可用，已回退为 ${fallbackLabel}`;
      statusHint.set(msg);
      setCaptureShortcutStatus({ kind: "fallback", message: msg });
      notifyRecordingDone("PixWit 快捷键已回退", msg, "pixwit-shortcut-status");
      const fallbackToken = ++captureRegisterToken;
      captureRegisterBusy = true;
      void GlobalShortcut.register(fallback, captureKeyHandler)
        .then((okFallback) => {
          if (fallbackToken !== captureRegisterToken) {
            if (okFallback) GlobalShortcut.unregister(fallback);
            return;
          }
          captureRegisterBusy = false;
          if (okFallback) {
            registeredCaptureKey = fallback;
            captureAttemptedKey = null;
            captureRetryAt = 0;
            captureRegisterFailures = 0;
          } else {
            captureRegisterFailures += 1;
            captureRetryAt = Date.now() + shortcutRetryDelayMs(captureRegisterFailures);
            const err = `回退快捷键 ${fallbackLabel} 也被占用，稍后自动重试`;
            statusHint.set(err);
            setCaptureShortcutStatus({ kind: "error", message: err });
            PixWitCore.logViewerEvent("fallback capture shortcut alt+w rejected by host");
          }
        })
        .catch((err) => {
          captureRegisterBusy = false;
          captureRegisterFailures += 1;
          captureRetryAt = Date.now() + shortcutRetryDelayMs(captureRegisterFailures);
          PixWitCore.logViewerEvent(`fallback capture shortcut error: ${String(err)}`);
          setCaptureShortcutStatus({ kind: "error", message: `快捷键注册异常：${String(err)}` });
        });
    })
    .catch((err) => {
      captureRegisterBusy = false;
      captureRegisterFailures += 1;
      captureRetryAt = Date.now() + shortcutRetryDelayMs(captureRegisterFailures);
      PixWitCore.logViewerEvent(`capture shortcut register error: ${String(err)}`);
      setCaptureShortcutStatus({ kind: "error", message: `快捷键注册异常：${String(err)}` });
    });
}

function unregisterCaptureShortcut() {
  captureRegisterToken++;
  captureRegisterBusy = false;
  if (registeredCaptureKey && isAvailable) {
    GlobalShortcut.unregister(registeredCaptureKey);
  }
  registeredCaptureKey = null;
}

function syncAnnotationEscShortcut(want: boolean) {
  annotEscWant = want && isAvailable;
  if (!annotEscWant) {
    if (annotEscRegistered) {
      GlobalShortcut.unregister(ANNOTATION_EXIT_SHORTCUT);
      annotEscRegistered = false;
    }
    return;
  }
  if (annotEscRegistered || annotEscBusy) {
    return;
  }
  annotEscBusy = true;
  void GlobalShortcut.register(ANNOTATION_EXIT_SHORTCUT, () => exitRecordingAnnotation())
    .then((ok) => {
      annotEscBusy = false;
      if (ok) {
        if (annotEscWant) {
          annotEscRegistered = true;
        } else {
          GlobalShortcut.unregister(ANNOTATION_EXIT_SHORTCUT);
        }
      } else if (annotEscWant && !annotEscWarned) {
        annotEscWarned = true;
        PixWitCore.logViewerEvent("annot escape global shortcut rejected; falling back to overlay focus");
        const annotWin = Window.get("recording-annot");
        if (annotWin) {
          annotWin.set({ focusable: true });
          annotWin.focus();
          setTimeout(() => {
            if (recAnnotActive()) {
              recAnnotViewRef?.focus();
            }
          }, 30);
        }
      }
    })
    .catch((err) => {
      annotEscBusy = false;
      PixWitCore.logViewerEvent(`annot escape global shortcut error: ${String(err)}`);
    });
}

function startRecordingFrameBlink() {
  if (recFrameBlinkTimer !== undefined) {
    clearInterval(recFrameBlinkTimer);
  }
  recFrameBlinkOn.set(true);
  recFrameBlinkTimer = setInterval(() => {
    recFrameBlinkOn.set(!recFrameBlinkOn());
  }, 520);
}

function stopRecordingFrameBlink() {
  if (recFrameBlinkTimer !== undefined) {
    clearInterval(recFrameBlinkTimer);
    recFrameBlinkTimer = undefined;
  }
  recFrameBlinkOn.set(true);
}

function showToast(msg: string) {
  statusHint.set(msg);
  toastMessage.set(msg);
  if (toastTimer !== undefined) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => toastMessage.set(null), 2200);
}

function stopControlProbeWait() {
  if (uiProbePollTimer !== undefined) {
    clearTimeout(uiProbePollTimer);
    uiProbePollTimer = undefined;
  }
  uiProbeWaitId = 0;
  uiProbeWaitKey = "";
}

function pollControlProbe() {
  uiProbePollTimer = undefined;
  if (uiProbeWaitId <= 0) return;
  const res = parseJson<AsyncUiProbeResult | null>(PixWitCore.pollUiProbe(), null);
  if (res && res.result && res.requestId === uiProbeWaitId) {
    const expectedKey = uiProbeWaitKey;
    stopControlProbeWait();
    if (overlayStage() !== "idle" || !expectedKey || expectedKey !== lastControlProbeKey) {
      return;
    }
    const winRect = hoverWindowRect();
    if (!winRect) return;
    const curOb = overlayViewport();
    const probe = res.result;
    const picked = probe.ok
      ? pickControlHoverRect(
          probe.controls ?? [],
          winRect,
          frozenOriginX(),
          frozenOriginY(),
          curOb.width,
          curOb.height,
          frozenWidth(),
          frozenHeight(),
        )
      : null;
    if (!sameControlHover(picked, hoverControlHover())) {
      hoverControlHover.set(picked);
    }
    return;
  }
  if (Date.now() >= uiProbeWaitUntil) {
    stopControlProbeWait();
    return;
  }
  uiProbePollTimer = setTimeout(pollControlProbe, 16);
}

function getCapsuleDefaultPosition(): { x: number; y: number } {
  if (!isAvailable) {
    return { x: 20, y: 200 };
  }
  const list = displays();
  const primary = list.find((d) => d.primary) ?? list[0];
  if (!primary) {
    return { x: 20, y: 200 };
  }
  const vb = primary.visibleBounds;
  return {
    x: vb.origin.x + vb.size.width - 68,
    y: vb.origin.y + Math.max(40, Math.round((vb.size.height - 92) * 0.45)),
  };
}

function showCapsule(force = false) {
  if (!isAvailable) return;
  if (!force && !isFloatingCapsuleEnabled()) {
    return;
  }
  const mainWin = Window.get("main");
  if (mainWin) {
    mainWin.show();
    mainWin.focus();
    capsuleVisible = true;
    lastCapsuleSetting = isFloatingCapsuleEnabled();
  }
}

function findFrozenOverlayMonitor(physX: number, physY: number, physW: number, physH: number) {
  const list = isAvailable ? displays() : [];
  return matchFrozenMonitorDisplay(list, physX, physY, physW, physH);
}

/** 选区遮罩 1:1 冻结画布与像素裁剪换算视口（实测根视图尺寸 ∩ 显示器完整逻辑 bounds）。 */
function overlayViewport(): { width: number; height: number } {
  return resolveOverlayViewport(overlayMeasuredBounds(), {
    width: overlayMonitorBounds().width,
    height: overlayMonitorBounds().height,
  });
}

/** 选区遮罩内所有浮动菜单（主工具条、二级样式条、OCR 面板、拾色放大镜）的安全可用区（扣除任务栏/停靠栏）。 */
function overlaySafeArea(): Rect {
  const mon = overlayMonitorBounds();
  const vis = overlayMonitorVisibleBounds();
  return resolveOverlaySafeArea(
    overlayMeasuredBounds(),
    { origin: { x: mon.x, y: mon.y }, size: { width: mon.width, height: mon.height } },
    { origin: { x: vis.x, y: vis.y }, size: { width: vis.width, height: vis.height } },
  );
}

function effectiveMainBarSize(): { width: number; height: number } {
  const measured = toolbarMeasuredSize();
  return {
    width: measured.width > 0 ? measured.width : DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.width,
    height: measured.height > 0 ? measured.height : DEFAULT_OVERLAY_MAIN_BAR_ESTIMATE.height,
  };
}

function resetSubBarMeasure() {
  const cur = subBarSize();
  if (cur.width !== 0) {
    subBarSize.set({ width: 0, height: cur.height });
  }
}

/** 定位用的二级条宽度：优先实测，未实测时退回保守上界估算（宁宽勿窄）。 */
function effectiveSubBarWidth() {
  const measured = subBarSize().width;
  return measured > 0 ? measured : estimateOverlaySubBarWidth(activeTool(), moreToolsOpen());
}

/** 定位用的二级条高度：优先实测，未实测时退回 34。 */
function effectiveSubBarHeight() {
  const measured = subBarSize().height;
  return measured > 0 ? measured : 34;
}

/**
 * 实机核对用：把工具条/二级条的**实际渲染落点**写进 viewer_launch.log（无头/无原生模块时静默跳过）。
 * 必须用 effectiveSubBar* 而不是 subBarSize()，否则二级条未实测时会打出 0 宽度、
 * 落点也就不受视口约束，日志无法证明二级条被收敛。
 */
function logOverlayBarLayout(barSize: { width: number; height: number }) {
  try {
    const view = overlayViewport();
    const safe = overlaySafeArea();
    const mon = overlayMonitorBounds();
    const sel = selRect();
    const subW = effectiveSubBarWidth();
    const subH = effectiveSubBarHeight();
    const layout = computeFloatingBarLayout(
      sel,
      view.width,
      view.height,
      barSize.width,
      barSize.height,
      subW,
      subH,
      activeTool() !== "none" || moreToolsOpen(),
      safe,
    );
    PixWitCore.logViewerEvent(
      `overlay_bar_layout mon=${Math.round(mon.x)},${Math.round(mon.y)},${Math.round(mon.width)}x${Math.round(mon.height)} view=${Math.round(view.width)}x${Math.round(view.height)} safe=${Math.round(safe.x)},${Math.round(safe.y)},${Math.round(safe.w)}x${Math.round(safe.h)} sel=${Math.round(sel.x)},${Math.round(sel.y)},${Math.round(sel.w)}x${Math.round(sel.h)} bar=${layout.mainLeft},${layout.mainTop},${Math.round(barSize.width)}x${Math.round(barSize.height)} sub=${layout.subLeft},${layout.subTop},${Math.round(subW)}x${Math.round(subH)} subMeasured=${subBarSize().width > 0 ? 1 : 0}`,
    );
  } catch {
    // 日志失败不得影响遮罩交互
  }
}

function hideCapsule() {
  if (!isAvailable) return;
  capsuleVisible = false;
  Window.get("main")?.hide();
}

function openWindowSafely(
  component: Parameters<typeof Window.open>[0],
  options: WindowOptions,
  errorHint: string,
): WindowRef | null {
  try {
    const win = Window.open(component, options);
    if (options.kind === "normal" || options.kind === "dialog") {
      setTimeout(() => {
        try {
          PixWitCore.applyThemeIcon(activeThemeId());
        } catch {
          // Ignore outside native runtime
        }
      }, 120);
    }
    return win;
  } catch (err) {
    statusHint.set(errorHint);
    showCapsule();
    console.error(err);
    return null;
  }
}

function clearOverlayOcrState() {
  overlayOcrRequestId += 1;
  overlayOcrTimer = clearTimer(overlayOcrTimer, clearTimeout);
  if (
    !overlayOcrBusy() &&
    overlayOcrText() === null &&
    overlayOcrBlocks().length === 0 &&
    overlayOcrError() === null
  ) {
    return;
  }
  overlayOcrBusy.set(false);
  overlayOcrStage.set("");
  overlayOcrProgress.set({ done: 0, total: 0 });
  overlayOcrText.set(null);
  overlayOcrMarkdown.set("");
  overlayOcrMs.set(0);
  overlayOcrBlocks.set([]);
  overlayOcrImageSize.set({ width: 0, height: 0 });
  overlayOcrLayout.set([]);
  overlayOcrFigures.set([]);
  overlayOcrOverlayVisible.set(false);
  overlayOcrSelectedBoxes.set([]);
  overlayOcrError.set(null);
}

function clearOverlayFrontendState() {
  cancelPendingDragRect();
  stopControlProbeWait();
  clearOverlayOcrState();
  frozenUrl.set("");
  detectedWindows.set([]);
  hoverWindowRect.set(null);
  hoverControlHover.set(null);
  pendingControlSnap = null;
  annotatedUrl.set("");
  colorSample.set(null);
  imgWidth.set(0);
  imgHeight.set(0);
  frozenWidth.set(0);
  frozenHeight.set(0);
  selRect.set({ x: 0, y: 0, w: 0, h: 0 });
  overlayStage.set("idle");
  dragMode.set("none");
  isAnnotDragging.set(false);
  regionCommitted.set(false);
  lastRegionAutoCopied = false;
  activeTool.set("none");
  moreToolsOpen.set(false);
  undoDepth.set(0);
  freehandPoints.set([]);
  polylinePoints.set([]);
  resetSubBarMeasure();
}

function openStickyNoteWindow(x: number, y: number, width: number, height: number, errorHint: string) {
  if (!PixWitCore.adoptPin()) {
    pinPreviewUrl.set("");
    statusHint.set(errorHint);
    showCapsule();
    return null;
  }
  const win = openWindowSafely(StickyNoteView, createStickyWindowOptions(x, y, width, height), errorHint);
  if (!win) {
    pinPreviewUrl.set("");
    PixWitCore.releasePin();
    return null;
  }
  stickyWindow.bind(win, () => {
    stickyRootRef = null;
    stickyDragStart = null;
    lastStickyTapTs = 0;
    stickyCropMode.set(false);
    stickyCropRect.set(null);
    stickyCropOrigin = null;
    pinPreviewUrl.set("");
    pinWidth.set(0);
    pinHeight.set(0);
    stickyLayoutSize.set({ width: 0, height: 0 });
    PixWitCore.releasePin();
    if (!isOverlayActive() && !scrollBar.current() && !recState().recording) showCapsule();
  });
  return win;
}

function closeOverlaySilently(restoreCapsule: boolean, keepLastCapture = false, destroyWindow = false) {
  overlayIdleDestroyTimer = clearTimer(overlayIdleDestroyTimer, clearTimeout);
  overlayVisible = false;
  clearOverlayFrontendState();
  if (keepLastCapture) PixWitCore.releaseOverlayBuffers();
  else PixWitCore.clearCaptureBuffers();
  const existingWin = overlayWindow.current();
  if (destroyWindow || !isAvailable || !existingWin) {
    overlayRootRef = null;
    warmedOverlayDisplayId = "";
    warmedOverlayBounds = null;
    overlayMeasuredBounds.set({ width: 0, height: 0 });
    overlayWindow.close();
  } else {
    // Warm-hide for fast re-trigger; auto-destroy after 60s idle to avoid retaining native surfaces.
    existingWin.hide();
    overlayIdleDestroyTimer = setTimeout(() => {
      overlayIdleDestroyTimer = undefined;
      if (!overlayVisible) {
        overlayRootRef = null;
        warmedOverlayDisplayId = "";
        warmedOverlayBounds = null;
        overlayMeasuredBounds.set({ width: 0, height: 0 });
        overlayWindow.close();
      }
    }, OVERLAY_IDLE_DESTROY_MS);
  }
  if (restoreCapsule) showCapsule();
}

let altWStartTs = 0;
let altWFreezeEndTs = 0;
let altWOpenEndTs = 0;
let altWLayoutLogged = false;

function executeFreezeAndOpenOverlay(preselectFullScreen = false) {
  if (isOverlayActive() || scrollBar.current()) return;
  overlayIdleDestroyTimer = clearTimer(overlayIdleDestroyTimer, clearTimeout);
  altWStartTs = Date.now();
  altWLayoutLogged = false;
  const res = parseJson<FreezeResult>(PixWitCore.freezeScreen(), {
    ok: false,
    originX: 0,
    originY: 0,
    width: 0,
    height: 0,
    previewUrl: "",
    elapsedMs: 0,
    error: "冻结屏幕失败",
  });
  altWFreezeEndTs = Date.now();
  if (!res.ok) {
    statusHint.set(res.error ?? "冻结失败");
    showCapsule();
    return;
  }

  const wins = Array.isArray(res.windows)
    ? res.windows
    : parseJson<DetectedWindow[]>(PixWitCore.listVisibleWindows(), []);
  detectedWindows.set(wins);
  hoverWindowRect.set(null);
  hoverControlHover.set(null);
  pendingControlSnap = null;
  stopControlProbeWait();
  lastControlProbeKey = "";
  lastControlProbePos = { x: 0, y: 0 };
  lastControlProbeTs = 0;

  frozenUrl.set(res.previewUrl);
  frozenOriginX.set(res.originX);
  frozenOriginY.set(res.originY);
  frozenWidth.set(res.width);
  frozenHeight.set(res.height);

  activeTool.set("none");
  moreToolsOpen.set(false);
  resetSubBarMeasure();
  regionCommitted.set(false);
  lastRegionAutoCopied = false;
  annotatedUrl.set("");
  clearOverlayOcrState();
  undoDepth.set(0);
  stepCounter.set(1);
  freehandPoints.set([]);
  polylinePoints.set([]);
  colorSample.set(null);
  dragMode.set("none");
  isAnnotDragging.set(false);

  const matchedMon = findFrozenOverlayMonitor(res.originX, res.originY, res.width, res.height);
  const mb = matchedMon.bounds;
  const vb = matchedMon.visibleBounds;

  overlayMonitorBounds.set({
    x: mb.origin.x,
    y: mb.origin.y,
    width: mb.size.width,
    height: mb.size.height,
  });
  overlayMonitorVisibleBounds.set({
    x: vb.origin.x,
    y: vb.origin.y,
    width: vb.size.width,
    height: vb.size.height,
  });

  if (!isAvailable) {
    overlayMeasuredBounds.set({ width: mb.size.width, height: mb.size.height });
  }

  if (isAvailable) {
    const targetBounds = {
      x: Math.round(mb.origin.x),
      y: Math.round(mb.origin.y),
      width: Math.max(320, Math.round(mb.size.width)),
      height: Math.max(200, Math.round(mb.size.height)),
    };
    const warmedWin = overlayWindow.current();
    const canReuseWarmed =
      warmedWin !== null &&
      warmedOverlayBounds !== null &&
      warmedOverlayDisplayId === matchedMon.id &&
      warmedOverlayBounds.x === targetBounds.x &&
      warmedOverlayBounds.y === targetBounds.y &&
      warmedOverlayBounds.width === targetBounds.width &&
      warmedOverlayBounds.height === targetBounds.height;
    if (canReuseWarmed && warmedWin) {
      // 保留热复用窗口已实测的 overlayMeasuredBounds，禁止用整屏 mb.size 覆盖（否则 show() 不重跑 onLayout 会丢失真实客户区尺寸）。
      if (overlayMeasuredBounds().width <= 0 || overlayMeasuredBounds().height <= 0) {
        const liveSize = warmedWin.state()?.bounds.size;
        if (liveSize && liveSize.width > 0 && liveSize.height > 0) {
          overlayMeasuredBounds.set({ width: liveSize.width, height: liveSize.height });
        }
      }
      const curVp = overlayViewport();
      if (preselectFullScreen) {
        selRect.set({ x: 0, y: 0, w: curVp.width, h: curVp.height });
        overlayStage.set("selected");
      } else {
        selRect.set({ x: 0, y: 0, w: 0, h: 0 });
        overlayStage.set("idle");
      }
      overlayVisible = true;
      const liveOrigin = warmedWin.state()?.bounds.origin;
      overlayScreenOrigin.set(liveOrigin ?? { x: mb.origin.x, y: mb.origin.y });
      warmedWin.show();
      warmedWin.focus();
      focusOverlayRoot();
      altWOpenEndTs = Date.now();
      altWLayoutLogged = true;
      PixWitCore.logViewerEvent(
        `alt_w_e2e: reused=1 freeze_ffi=${altWFreezeEndTs - altWStartTs}ms show_win=${Math.max(0, altWOpenEndTs - altWFreezeEndTs)}ms total=${altWOpenEndTs - altWStartTs}ms`,
      );
    } else {
      if (warmedWin) {
        overlayRootRef = null;
        warmedOverlayDisplayId = "";
        warmedOverlayBounds = null;
        overlayWindow.close();
      }
      // 新开窗口前清零旧实测值，首帧由 resolveOverlayViewport 回退到显示器逻辑尺寸，onLayout 回传后收敛为交集。
      overlayMeasuredBounds.set({ width: 0, height: 0 });
      if (preselectFullScreen) {
        selRect.set({ x: 0, y: 0, w: mb.size.width, h: mb.size.height });
        overlayStage.set("selected");
      } else {
        selRect.set({ x: 0, y: 0, w: 0, h: 0 });
        overlayStage.set("idle");
      }
      const overlayOpts = createRegionOverlayWindowOptions(
        mb.origin.x,
        mb.origin.y,
        mb.size.width,
        mb.size.height,
        matchedMon.id,
      );
      const overlayWin = openWindowSafely(
        RegionSelectorOverlay,
        overlayOpts,
        "选区窗口打开失败",
      );
      if (overlayWin) {
        altWOpenEndTs = Date.now();
        overlayVisible = true;
        warmedOverlayDisplayId = matchedMon.id;
        warmedOverlayBounds = targetBounds;
        overlayScreenOrigin.set({ x: mb.origin.x, y: mb.origin.y });
        overlayWindow.bind(overlayWin, () => {
          overlayVisible = false;
          overlayRootRef = null;
          warmedOverlayDisplayId = "";
          warmedOverlayBounds = null;
          overlayIdleDestroyTimer = clearTimer(overlayIdleDestroyTimer, clearTimeout);
          statusHint.set("已取消");
          closeOverlaySilently(true, false, true);
        });
        overlayWin.focus();
        focusOverlayRoot();
      } else {
        closeOverlaySilently(true, false, true);
      }
    }
  } else if (preselectFullScreen) {
    selRect.set({ x: 0, y: 0, w: mb.size.width, h: mb.size.height });
    overlayStage.set("selected");
  } else {
    selRect.set({ x: 0, y: 0, w: 0, h: 0 });
    overlayStage.set("idle");
  }
}

function startCaptureFlow(preselectFullScreen = false) {
  if (isAvailable) {
    const capsuleEnabled = isFloatingCapsuleEnabled();
    if (capsuleEnabled && !lastCapsuleSetting) {
      capsuleVisible = true;
    }
    lastCapsuleSetting = capsuleEnabled;
    if (capsuleEnabled && capsuleVisible) {
      hideCapsule();
      setTimeout(() => executeFreezeAndOpenOverlay(preselectFullScreen), 24);
    } else {
      executeFreezeAndOpenOverlay(preselectFullScreen);
    }
  } else {
    executeFreezeAndOpenOverlay(preselectFullScreen);
  }
}

function ensureRegionCommitted(): boolean {
  if (regionCommitted()) {
    return true;
  }
  const r = selRect();
  if (r.w < 4 || r.h < 4) {
    return false;
  }
  const view = overlayViewport();
  const sx = view.width > 0 ? frozenWidth() / view.width : 1;
  const sy = view.height > 0 ? frozenHeight() / view.height : 1;
  const cropX = frozenOriginX() + Math.round(r.x * sx);
  const cropY = frozenOriginY() + Math.round(r.y * sy);
  const cropW = Math.max(8, Math.round(r.w * sx));
  const cropH = Math.max(8, Math.round(r.h * sy));

  const res = parseJson<CaptureResult>(PixWitCore.captureRegion(cropX, cropY, cropW, cropH), {
    ok: false,
    width: 0,
    height: 0,
    filePath: "",
    previewUrl: "",
    captureMs: 0,
    clipboardMs: 0,
    clipboardCopied: false,
    error: "区域裁剪失败",
  });
  if (!res.ok) {
    statusHint.set(res.error ?? "区域裁剪失败");
    return false;
  }

  imgWidth.set(res.width);
  imgHeight.set(res.height);
  annotatedUrl.set(res.previewUrl);
  regionCommitted.set(true);
  lastRegionAutoCopied = Boolean(res.clipboardCopied);
  undoDepth.set(0);
  return true;
}

function handleToggleTool(tool: ToolId) {
  if (activeTool() === "polyline" && tool !== "polyline" && polylinePoints().length >= 2) {
    commitPolyline();
  }
  polylinePoints.set([]);
  // 换工具后二级条内容不同：先丢弃上一个工具的实测宽度，用该工具的宽度估算过渡到新一次 onLayout。
  resetSubBarMeasure();
  if (activeTool() === tool) {
    activeTool.set("none");
    focusOverlayRoot();
    return;
  }
  if (!ensureRegionCommitted()) {
    showToast(statusHint() || "区域裁剪失败");
    return;
  }
  // 选中任意工具（包括“更多标注”子项）后自动收起更多列表以控制二级条宽度；⋯ 按钮仍通过 isMoreTool 保持高亮。
  moreToolsOpen.set(false);
  activeTool.set(tool);
}

function handleToggleMoreTools() {
  resetSubBarMeasure();
  moreToolsOpen.update((open) => !open);
}

function commitPolyline() {
  const pts = polylinePoints();
  if (pts.length < 2) {
    polylinePoints.set([]);
    return;
  }
  if (!ensureRegionCommitted()) return;
  const r = selRect();
  if (r.w <= 0 || r.h <= 0 || imgWidth() <= 0 || imgHeight() <= 0) return;
  const physPts = pts.map((pt) => [
    clampNum(Math.round(((pt.x - r.x) / r.w) * imgWidth()), 0, imgWidth() - 1),
    clampNum(Math.round(((pt.y - r.y) / r.h) * imgHeight()), 0, imgHeight() - 1),
  ]);
  const dpiScale = r.w > 0 ? imgWidth() / r.w : 1;
  const physThickness = Math.max(1, Math.round(activeThickness() * dpiScale));
  polylinePoints.set([]);
  const res = parseJson<AnnotationResult>(
    PixWitCore.addPolylineAnnotation(JSON.stringify(physPts), activeColor(), physThickness),
    { ok: false, previewUrl: "", undoDepth: 0, elapsedMs: 0, message: "折线标注失败" },
  );
  if (res.ok) {
    lastRegionAutoCopied = false;
    annotatedUrl.set(res.previewUrl);
    undoDepth.set(res.undoDepth);
    statusHint.set(res.message);
  } else {
    statusHint.set(res.message);
  }
}

function applyWatermarkNow() {
  if (!ensureRegionCommitted()) return;
  const res = parseJson<AnnotationResult>(
    PixWitCore.addWatermarkAnnotation(watermarkText(), activeColor(), 26, 220),
    { ok: false, previewUrl: "", undoDepth: 0, elapsedMs: 0, message: "水印失败" },
  );
  if (res.ok) {
    lastRegionAutoCopied = false;
    annotatedUrl.set(res.previewUrl);
    undoDepth.set(res.undoDepth);
    statusHint.set(res.message);
  } else {
    statusHint.set(res.message);
  }
}

function handleUndo() {
  const res = parseJson<AnnotationResult>(PixWitCore.undoAnnotation(), {
    ok: false,
    previewUrl: "",
    undoDepth: 0,
    elapsedMs: 0,
    message: "撤销失败",
  });
  if (res.ok) {
    lastRegionAutoCopied = false;
    annotatedUrl.set(res.previewUrl);
    undoDepth.set(res.undoDepth);
    statusHint.set("已撤销");
  } else {
    statusHint.set(res.message);
  }
}

function handleOverlayCopy() {
  if (overlayCopyInFlight) return;
  overlayCopyInFlight = true;
  try {
    const wasCommitted = regionCommitted();
    const commitOk = ensureRegionCommitted();
    const copyAction = resolveOverlayCopyAction(wasCommitted, commitOk, lastRegionAutoCopied);
    if (copyAction === "abort_with_toast") {
      showToast(statusHint() || "区域裁剪失败");
      return;
    }
    // 未标注新选区在 captureRegion 阶段已成功写入剪贴板时直接完成，避免微秒级二次 OpenClipboard 与系统 ClipboardSvc 撞锁。
    if (copyAction === "complete_from_region_commit") {
      showToast("已复制到剪贴板");
      closeOverlaySilently(true);
      return;
    }
    const res = parseJson<CopyResult>(PixWitCore.copyLastCapture(), {
      ok: false,
      deduplicated: false,
      elapsedMs: 0,
      message: "复制失败",
    });
    if (!res.ok) {
      showToast(res.message || "复制失败");
      return;
    }
    showToast("已复制到剪贴板");
    closeOverlaySilently(true);
  } finally {
    overlayCopyInFlight = false;
  }
}

function handleOverlaySave() {
  if (!ensureRegionCommitted()) {
    return;
  }
  const res = parseJson<SaveResult>(PixWitCore.saveCurrentPng(), {
    ok: false,
    filePath: "",
    message: "保存失败",
  });
  showToast(res.ok ? "已保存 PNG 到图片目录" : res.message);
  if (res.ok) {
    closeOverlaySilently(true);
  }
}

function handleOverlayPin() {
  if (!ensureRegionCommitted()) {
    return;
  }
  const r = selRect();
  const origin = overlayScreenOrigin();
  const stickyX = origin.x + r.x;
  const stickyY = origin.y + r.y;

  stickyBaseSize.set({
    width: Math.max(80, Math.round(r.w)),
    height: Math.max(60, Math.round(r.h)),
  });
  stickyZoom.set(1.0);
  stickyOpacity.set(1.0);
  stickyHover.set(false);
  stickyCropMode.set(false);
  stickyCropRect.set(null);
  stickyCropOrigin = null;

  const pinUrl = annotatedUrl() || PixWitCore.getCurrentCapturePreview();
  pinPreviewUrl.set(pinUrl);
  pinWidth.set(imgWidth());
  pinHeight.set(imgHeight());
  closeOverlaySilently(false, true);
  if (isAvailable) {
    if (!openStickyNoteWindow(stickyX, stickyY, r.w, r.h, "贴图窗口打开失败")) return;
  }
  statusHint.set("已贴图");
}

function handleCancelRegion() {
  statusHint.set("已取消");
  closeOverlaySilently(true);
}

function handleStickyCopy() {
  const res = parseJson<CopyResult>(PixWitCore.copyPin(), {
    ok: false,
    deduplicated: false,
    elapsedMs: 0,
    message: "复制失败",
  });
  showToast(res.ok ? "已复制到剪贴板" : res.message);
}

function handleStickySave() {
  const res = parseJson<SaveResult>(PixWitCore.savePinPng(), {
    ok: false,
    filePath: "",
    message: "保存失败",
  });
  showToast(res.ok ? "已保存 PNG" : res.message);
}

function handleOpenHistory() {
  PixWitCore.openHistoryFolder();
}

function applyRecStatusMeta(st: RecordStatusResult) {
  if (st.captureMode || st.encoder || st.audio) {
    const next = {
      captureMode: st.captureMode ?? "",
      encoder: st.encoder ?? "",
      audio: st.audio ?? "",
    };
    const prev = recMeta();
    if (
      prev.captureMode !== next.captureMode ||
      prev.encoder !== next.encoder ||
      prev.audio !== next.audio
    ) {
      recMeta.set(next);
    }
  }
}

function applyRecPollState(recording: boolean, paused: boolean, elapsedSec: number) {
  const prev = recState();
  if (prev.recording !== recording || prev.paused !== paused) {
    recState.set({ recording, paused });
  }
  if (recElapsedSec() !== elapsedSec) {
    recElapsedSec.set(elapsedSec);
  }
}

function stopRecordFinalizePoll() {
  if (recFinalizeTimer !== undefined) {
    clearTimeout(recFinalizeTimer);
    recFinalizeTimer = undefined;
  }
  if (recFinalizeHideTimer !== undefined) {
    clearTimeout(recFinalizeHideTimer);
    recFinalizeHideTimer = undefined;
  }
  recFinalizeActive.set(false);
  recFinalizeStage.set("");
  recFinalizeMessage.set("");
  recFinalizeRequestAt = undefined;
  recFinalizeResponseAt = undefined;
}

function ensureFinalizeBarVisible() {
  if (!isAvailable || finalizeBarDismissed || recordingBar.current()) return;
  const bar = openWindowSafely(RecordingBarView, createRecordingBarWindowOptions(), "录屏状态条打开失败");
  const onDismiss = () => {
    finalizeBarDismissed = true;
    if (recState().recording) stopActiveRecording();
    // Closing the bar does not cancel the finalization poll.
    else if (recFinalizeTimer === undefined) stopRecordFinalizePoll();
  };
  if (bar) recordingBar.bind(bar, onDismiss);
  else onDismiss();
}

function closeFinalizeBarLater(delayMs: number) {
  if (recFinalizeHideTimer !== undefined) {
    clearTimeout(recFinalizeHideTimer);
  }
  recFinalizeHideTimer = setTimeout(() => {
    recFinalizeHideTimer = undefined;
    if (!recState().recording && !recFinalizeTimer) {
      recordingBar.close();
      recFinalizeActive.set(false);
      recFinalizeMessage.set("");
      recFinalizeRequestAt = undefined;
      recFinalizeResponseAt = undefined;
    }
  }, delayMs);
}

function startRecordFinalizePoll(fallbackPath: string, requestAt: number, responseAt: number) {
  stopRecordFinalizePoll();
  recFinalizeRequestAt = requestAt;
  recFinalizeResponseAt = responseAt;
  recFinalizeActive.set(true);
  recFinalizeStage.set("正在处理录屏…");
  recFinalizeMessage.set("");
  ensureFinalizeBarVisible();
  const tick = () => {
    const poll = parseJson<RecordFinalizeStatus>(PixWitCore.pollRecordingFinalize(), {
      active: false,
      done: false,
      stage: "failed",
      error: null,
      result: null,
    });
    if (poll.active) {
      const stageLabel =
        poll.stage === "muxing"
          ? "正在封装音频…"
          : poll.stage === "validating"
            ? "正在校验 MP4 完整性…"
            : poll.stage === "saving"
              ? "正在保存到目标目录…"
              : poll.stage === "finalizing"
                ? "正在收尾录屏…"
                : poll.stage === "recording"
                  ? "正在录制…"
                  : "正在处理录屏…";
      recFinalizeStage.set(stageLabel);
      statusHint.set(stageLabel);
      recFinalizeTimer = setTimeout(tick, 80);
      return;
    }
    recFinalizeTimer = undefined;
    if (poll.done && poll.result) {
      recCleanupPending = true;
      const uiDoneAt = performance.now();
      const path = poll.result.filePath || fallbackPath;
      const outcome = poll.result.ok && Boolean(path) ? "success" : "failure";
      PixWitCore.logViewerEvent(
        formatRecordingFinalizeUiLog({
          outcome,
          requestAt: recFinalizeRequestAt,
          responseAt: recFinalizeResponseAt,
          uiDoneAt,
          timings: poll.timings,
          nativeError: poll.error,
          nativeResult: poll.result.message,
        }),
      );
      recFinalizeRequestAt = undefined;
      recFinalizeResponseAt = undefined;
      if (poll.result.ok && path) {
        const msg = poll.result.message || "录屏已保存";
        lastRecordedVideoPath.set(path);
        statusHint.set(msg);
        recFinalizeStage.set("录屏已保存");
        recFinalizeMessage.set(msg);
        ensureFinalizeBarVisible();
        notifyRecordingDone("PixWit 录屏已保存", msg, "pixwit-recording-saved", { path, action: "reveal" });
        closeFinalizeBarLater(900);
        setTimeout(() => {
          PixWitCore.revealImageFile(path);
          syncTrayMenu();
        }, 0);
      } else {
        const msg = poll.result.message || "录屏保存失败，已清理临时文件";
        statusHint.set(msg);
        recMeta.set({ captureMode: "", encoder: "", audio: "" });
        recState.set({ recording: false, paused: false });
        recElapsedSec.set(0);
        recFinalizeStage.set("录屏保存失败");
        recFinalizeMessage.set(msg);
        ensureFinalizeBarVisible();
        notifyRecordingDone("PixWit 录屏保存失败", msg);
        closeFinalizeBarLater(2600);
      }
      return;
    }
    const errMsg = poll.error || "录屏保存状态未知";
    statusHint.set(errMsg);
    recFinalizeStage.set("录屏保存状态未知");
    recFinalizeMessage.set(errMsg);
    notifyRecordingDone("PixWit 录屏状态未知", errMsg);
    recFinalizeRequestAt = undefined;
    recFinalizeResponseAt = undefined;
    closeFinalizeBarLater(2200);
  };
  recFinalizeTimer = setTimeout(tick, 20);
}

function startRecordingTimer() {
  if (recPollTimer !== undefined) {
    clearInterval(recPollTimer);
  }
  recPollTimer = setInterval(() => {
    const st = parseJson<RecordStatusResult>(PixWitCore.getRecordingStatus(), {
      ok: false,
      recording: false,
      paused: false,
      elapsedSec: 0,
      filePath: "",
      message: "",
    });
    applyRecPollState(st.recording, st.paused, st.elapsedSec);
    applyRecStatusMeta(st);
    if (!st.recording && recPollTimer !== undefined) {
      clearInterval(recPollTimer);
      recPollTimer = undefined;
    }
  }, 500);
}

function pollRecordingCleanupWarnings() {
  const status = parseJson<RecordingCleanupStatus>(PixWitCore.pollRecordingCleanup(), {
    pending: true,
    warnings: [],
  });
  recCleanupPending = consumeRecordingCleanupStatus(status, (warning) => {
    statusHint.set(warning.message);
    PixWitCore.logViewerEvent(`record_cleanup_warning path=${JSON.stringify(warning.filePath)} message=${JSON.stringify(warning.message)}`);
    notifyRecordingDone(
      tr("PixWit 视频已保存，暂存清理失败", "PixWit video saved, temporary cleanup failed"),
      warning.message,
      "pixwit-recording-cleanup",
      warning.filePath ? { path: warning.filePath, action: "reveal" } : undefined,
    );
  });
}

function notifyRecordingDone(
  title: string,
  body: string,
  id = "pixwit-recording-finalize",
  target?: { path: string; action?: NotificationTargetAction },
) {
  if (!isAvailable) return;
  const resolvedId = target?.path
    ? registerNotificationTarget(id, target.path, target.action ?? "reveal")
    : id;
  try {
    void Notifications.show({
      id: resolvedId,
      title,
      body,
      silent: false,
    }).catch((err) => {
      PixWitCore.logViewerEvent(`recording notification error: ${String(err)}`);
    });
  } catch (err) {
    PixWitCore.logViewerEvent(`recording notification error: ${String(err)}`);
  }
}

function closeRecordingWindows(keepBar = false) {
  recWindowLogicalRect = null;
  syncAnnotationEscShortcut(false);
  stopRecordingFrameBlink();
  recAnnotActive.set(false);
  recAnnotStrokes.set([]);
  recCurrentStroke.set([]);
  recAnnotRevision.update((n) => n + 1);
  recAnnotViewRef = null;
  if (isAvailable) {
    annotationWindow.close();
    Window.get("recording-frame")?.close();
    if (!keepBar) recordingBar.close();
  }
}

function stopActiveRecording() {
  if (!isAvailable || !recState().recording) return;
  if (recPollTimer !== undefined) {
    clearInterval(recPollTimer);
    recPollTimer = undefined;
  }
  const requestAt = performance.now();
  const res = parseJson<RecordStatusResult>(PixWitCore.stopRecording(), {
    ok: false,
    recording: false,
    paused: false,
    elapsedSec: 0,
    filePath: "",
    message: tr("停止失败", "Stop failed"),
  });
  applyRecPollState(false, false, 0);
  recMeta.set({ captureMode: "", encoder: "", audio: "" });
  closeRecordingWindows(true);
  showCapsule();
  if (res.ok) {
    statusHint.set(res.message || tr("正在保存录屏…", "Saving recording..."));
    startRecordFinalizePoll(res.filePath || "", requestAt, performance.now());
  } else {
    statusHint.set(res.message);
    PixWitCore.logViewerEvent(
      formatRecordingFinalizeUiLog({
        outcome: "failure",
        requestAt,
        responseAt: performance.now(),
        uiDoneAt: performance.now(),
        nativeResult: res.message,
      }),
    );
    closeRecordingWindows(false);
    notifyRecordingDone(tr("PixWit 录屏停止失败", "PixWit recording stop failed"), res.message || tr("停止录屏失败", "Failed to stop recording"));
  }
}

function setRecordingAnnotationActive(next: boolean) {
  recAnnotActive.set(next);
  if (!next) {
    recCurrentStroke.set([]);
  }
  recAnnotRevision.update((n) => n + 1);
  syncAnnotationEscShortcut(next);
  if (!isAvailable) return;
  if (next) {
    let annotWin = Window.get("recording-annot");
    if (!annotWin && recWindowLogicalRect) {
      annotWin = openWindowSafely(
        RecordingAnnotationOverlay,
        createRecordingAnnotationWindowOptions(
          recWindowLogicalRect.x,
          recWindowLogicalRect.y,
          recWindowLogicalRect.width,
          recWindowLogicalRect.height,
        ),
        "录制实时标注层打开失败",
      );
      if (annotWin) annotationWindow.bind(annotWin, () => {
        recAnnotViewRef = null;
        exitRecordingAnnotation();
      });
      else {
        exitRecordingAnnotation();
        return;
      }
    }
    annotWin?.set({ pointerEvents: "auto" });
  } else {
    Window.get("recording-annot")?.set({ pointerEvents: "none", focusable: false });
  }
  // Keep the control bar focused/topmost so its toggle and stop buttons remain clickable.
  Window.get("recording-bar")?.focus();
}

function exitRecordingAnnotation() {
  if (!recAnnotActive()) return;
  setRecordingAnnotationActive(false);
}

function startScreenRecording(x: number, y: number, w: number, h: number) {
  // Drain a completed older cleanup warning before the next recording resets
  // finalize state. The independent native warning queue also survives resets.
  if (recFinalizeTimer !== undefined) { showCapsule(); return; }
  if (recCleanupPending) pollRecordingCleanupWarnings();
  const audioCfg = getConfiguredRecordAudio();
  const res = parseJson<RecordStatusResult>(
    PixWitCore.startRecording(x, y, w, h, getConfiguredRecordFps(), audioCfg.system, audioCfg.mic),
    {
      ok: false,
      recording: false,
      paused: false,
      elapsedSec: 0,
      filePath: "",
      message: "启动录屏失败",
    },
  );
  if (!res.ok) {
    statusHint.set(res.message);
    showCapsule();
    return;
  }
  stopRecordFinalizePoll();
  syncAnnotationEscShortcut(false);
  applyRecPollState(true, false, 0);
  recMeta.set({
    captureMode: res.captureMode ?? "",
    encoder: res.encoder ?? "",
    audio: res.audio ?? "",
  });
  recAnnotActive.set(false);
  recAnnotStrokes.set([]);
  recCurrentStroke.set([]);
  recAnnotRevision.update((n) => n + 1);
  startRecordingTimer();
  if (isAvailable) {
    const logical = physicalRectToLogicalRect({ x, y, width: w, height: h }, displays());
    recWindowLogicalRect = logical;
    startRecordingFrameBlink();
    openWindowSafely(
      RecordingFrameOverlay,
      createRecordingFrameWindowOptions(logical.x, logical.y, logical.width, logical.height),
      "录制红框打开失败",
    );
    finalizeBarDismissed = false;
    ensureFinalizeBarVisible();
  }
}

function startFullscreenRecording(scope: "cursor" | "virtual" = "cursor") {
  const b = parseJson<{ x: number; y: number; width: number; height: number }>(
    PixWitCore.getRecordingTargetBounds(scope),
    { x: 0, y: 0, width: 1920, height: 1080 },
  );
  hideCapsule();
  setTimeout(() => startScreenRecording(b.x, b.y, b.width, b.height), 80);
}

function handleOverlayRecord() {
  const r = selRect();
  const view = overlayViewport();
  const sx = view.width > 0 ? frozenWidth() / view.width : 1;
  const sy = view.height > 0 ? frozenHeight() / view.height : 1;
  const rx = frozenOriginX() + Math.round(r.x * sx);
  const ry = frozenOriginY() + Math.round(r.y * sy);
  const rw = Math.max(32, Math.round(r.w * sx));
  const rh = Math.max(32, Math.round(r.h * sy));
  closeOverlaySilently(false);
  setTimeout(() => startScreenRecording(rx, ry, rw, rh), 80);
}

function stopScrollStatusPoller() {
  if (scrollStatusPollTimer !== undefined) {
    clearInterval(scrollStatusPollTimer);
    scrollStatusPollTimer = undefined;
  }
}

function closeScrollCaptureWindows(cancel: boolean) {
  stopScrollStatusPoller();
  if (cancel) PixWitCore.cancelScrollCapture();
  scrollState.set({ ...scrollState(), active: false, autoRunning: false, previewUrl: "" });
  scrollBar.close();
  if (isAvailable) Window.get("scroll-frame")?.close();
  if (cancel) showCapsule();
}

function startScrollStatusPoller() {
  stopScrollStatusPoller();
  scrollStatusPollTimer = setInterval(() => {
    const prev = scrollState();
    const res = parseJson<ScrollCaptureStatus>(PixWitCore.getScrollCaptureStatus(), {
      ...prev,
      ok: false,
      active: false,
      autoRunning: false,
    });
    const changed =
      prev.ok !== res.ok ||
      prev.active !== res.active ||
      prev.autoRunning !== res.autoRunning ||
      prev.direction !== res.direction ||
      prev.width !== res.width ||
      prev.height !== res.height ||
      prev.framesCount !== res.framesCount ||
      prev.reachedEnd !== res.reachedEnd ||
      prev.message !== res.message;
    if (changed) {
      scrollState.set(res);
    }
    if (!res.active) {
      stopScrollStatusPoller();
    }
  }, 150);
}

function stepScrollFrame(autoWheel: boolean) {
  const curDir = scrollState().direction;
  const res = parseJson<ScrollCaptureStatus>(PixWitCore.stepScrollCapture(autoWheel, curDir), {
    ok: false,
    active: false,
    autoRunning: false,
    direction: curDir,
    width: scrollState().width,
    height: scrollState().height,
    framesCount: scrollState().framesCount,
    reachedEnd: false,
    previewUrl: "",
    message: "采集滚动帧失败",
  });
  scrollState.set(res);
  if (!res.active) {
    stopScrollStatusPoller();
  }
}

function toggleAutoScroll() {
  const next = !scrollState().autoRunning;
  const res = parseJson<ScrollCaptureStatus>(PixWitCore.setScrollAutoMode(next), {
    ...scrollState(),
    autoRunning: false,
  });
  scrollState.set(res);
}

function startScrollCaptureFlow(
  x: number,
  y: number,
  w: number,
  h: number,
  logicalBox: { x: number; y: number; w: number; h: number },
) {
  stopScrollStatusPoller();
  const res = parseJson<ScrollCaptureStatus>(PixWitCore.startScrollCapture(x, y, w, h, "vertical"), {
    ok: false,
    active: false,
    autoRunning: false,
    direction: "vertical",
    width: 0,
    height: 0,
    framesCount: 0,
    reachedEnd: false,
    previewUrl: "",
    message: "长截图启动失败",
  });
  if (!res.ok) {
    statusHint.set(res.message);
    showCapsule();
    return;
  }
  scrollState.set(res);
  startScrollStatusPoller();
  if (isAvailable) {
    openWindowSafely(
      ScrollFrameOverlay,
      createScrollFrameOverlayWindowOptions(logicalBox.x, logicalBox.y, logicalBox.w, logicalBox.h),
      "长截图范围框打开失败",
    );
    const list = displays();
    const cx = logicalBox.x + logicalBox.w * 0.5;
    const cy = logicalBox.y + logicalBox.h * 0.5;
    const targetDisplay =
      list.find(
        (d) =>
          cx >= d.bounds.origin.x &&
          cx <= d.bounds.origin.x + d.bounds.size.width &&
          cy >= d.bounds.origin.y &&
          cy <= d.bounds.origin.y + d.bounds.size.height,
      ) ??
      list.find((d) => d.primary) ??
      list[0];
    const vb = targetDisplay?.visibleBounds ?? { origin: { x: 0, y: 0 }, size: { width: 1280, height: 720 } };
    const barPos = computeScrollBarPosition(logicalBox, vb, 604, 58);
    const bar = openWindowSafely(ScrollCaptureBarView, createScrollCaptureBarWindowOptions(barPos), "长截图控制条打开失败");
    if (bar) scrollBar.bind(bar, () => closeScrollCaptureWindows(true));
    else closeScrollCaptureWindows(true);
  }
}

function handleOverlayScroll() {
  const r = selRect();
  const view = overlayViewport();
  const origin = overlayScreenOrigin();
  const sx = view.width > 0 ? frozenWidth() / view.width : 1;
  const sy = view.height > 0 ? frozenHeight() / view.height : 1;
  const rx = frozenOriginX() + Math.round(r.x * sx);
  const ry = frozenOriginY() + Math.round(r.y * sy);
  const rw = Math.max(48, Math.round(r.w * sx));
  const rh = Math.max(48, Math.round(r.h * sy));
  const logicalBox = { x: origin.x + r.x, y: origin.y + r.y, w: r.w, h: r.h };
  closeOverlaySilently(false);
  setTimeout(() => startScrollCaptureFlow(rx, ry, rw, rh, logicalBox), 80);
}

function handleOverlayOcr() {
  if (!ensureRegionCommitted()) {
    return;
  }
  clearOverlayOcrState();
  overlayOcrBusy.set(true);
  overlayOcrStage.set("detecting");
  overlayOcrProgress.set({ done: 0, total: 0 });
  statusHint.set(tr("正在后台离线识别文字…", "Running offline OCR in background..."));
  const token = parseJson<{ requestId: number }>(PixWitCore.requestOcrCurrentCaptureAsync(), {
    requestId: 0,
  });
  const tokenId = token.requestId;
  if (!(tokenId > 0)) {
    overlayOcrBusy.set(false);
    overlayOcrError.set("无法启动离线 OCR 任务");
    overlayOcrText.set("");
    statusHint.set("无法启动离线 OCR 任务");
    return;
  }
  overlayOcrRequestId = tokenId;
  const poll = () => {
    overlayOcrTimer = undefined;
    if (overlayOcrRequestId !== tokenId || !isOverlayActive()) return;
    const asyncRes = parseJson<OcrAsyncPoll>(PixWitCore.pollOcrImage(), {
      ready: false,
      inFlight: false,
      requestId: 0,
      stage: "",
      progressDone: 0,
      progressTotal: 0,
      result: null,
    });
    if (asyncRes.inFlight && asyncRes.requestId === tokenId) {
      if (asyncRes.stage) overlayOcrStage.set(asyncRes.stage);
      overlayOcrProgress.set({
        done: asyncRes.progressDone ?? 0,
        total: asyncRes.progressTotal ?? 0,
      });
    }
    if (!(asyncRes.ready && !asyncRes.inFlight && asyncRes.requestId === tokenId && asyncRes.result)) {
      overlayOcrTimer = setTimeout(poll, 50);
      return;
    }
    overlayOcrBusy.set(false);
    overlayOcrStage.set("done");
    const res = asyncRes.result;
    if (!res.ok) {
      const msg = res.error ?? "OCR 失败";
      overlayOcrError.set(msg);
      overlayOcrText.set("");
      overlayOcrMarkdown.set("");
      overlayOcrBlocks.set([]);
      statusHint.set(msg);
      return;
    }
    const text = (res.text ?? "").trim();
    const md = (res.markdown ?? "").trim() ? (res.markdown as string) : text;
    const blocks = Array.isArray(res.blocks) ? res.blocks : [];
    overlayOcrMs.set(res.elapsedMs ?? 0);
    overlayOcrText.set(text || (md.trim() ? md : ""));
    overlayOcrMarkdown.set(md);
    overlayOcrView.set(pickDefaultOcrView(text, md));
    overlayOcrBlocks.set(blocks);
    overlayOcrImageSize.set({
      width: res.imageWidth && res.imageWidth > 0 ? res.imageWidth : imgWidth(),
      height: res.imageHeight && res.imageHeight > 0 ? res.imageHeight : imgHeight(),
    });
    overlayOcrLayout.set(Array.isArray(res.layout) ? res.layout : []);
    overlayOcrFigures.set(Array.isArray(res.figures) ? res.figures : []);
    overlayOcrSelectedBoxes.set([]);
    overlayOcrOverlayVisible.set(blocks.length > 0);
    statusHint.set(
      text || md.trim()
        ? tr(
            `OCR 完成 (${Math.round(res.elapsedMs)}ms) · ${blocks.length} 行`,
            `OCR complete (${Math.round(res.elapsedMs)}ms) · ${blocks.length} lines`,
          )
        : tr("OCR 完成（未检测到文字）", "OCR complete (no text detected)"),
    );
  };
  poll();
}

function toggleOverlayOcrBoxSelection(idx: number) {
  overlayOcrSelectedBoxes.update((prev) =>
    prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx],
  );
}

function handleCopyOverlayOcr(closeAfter: boolean) {
  const payload = resolveOcrCopyPayload({
    view: overlayOcrView(),
    text: overlayOcrText() ?? "",
    markdown: overlayOcrMarkdown(),
    blocks: overlayOcrBlocks(),
    selectedIndices: overlayOcrSelectedBoxes(),
  });
  if (!payload.content.trim()) {
    statusHint.set(tr("当前没有可复制的 OCR 内容", "No OCR content to copy"));
    return;
  }
  PixWitCore.copyText(payload.content);
  statusHint.set(
    payload.isSelection
      ? tr(`已复制选中的 ${overlayOcrSelectedBoxes().length} 行文字`, `Copied ${overlayOcrSelectedBoxes().length} selected lines`)
      : overlayOcrView() === "markdown"
        ? tr("已复制 OCR Markdown", "OCR Markdown copied")
        : tr("已复制 OCR 文本", "OCR text copied"),
  );
  if (closeAfter) {
    closeOverlaySilently(true);
  }
}

function openGalleryViewer() {
  if (!isAvailable) return;
  const win = openWindowSafely(ViewerWindow, createViewerWindowOptions(), "媒体查看器打开失败");
  if (win) {
    win.focus();
    setTimeout(() => refreshGallery(), 16);
  }
}

function resolveLaunchImagePath(args: ReadonlyArray<string>, cwd?: string): string | null {
  const found = extractImagePathFromArgs(args);
  if (!found) return null;
  if (/^[A-Za-z]:[\\/]/.test(found) || found.startsWith("\\\\") || found.startsWith("/")) {
    return found;
  }
  const base = (cwd ?? "").trim().replace(/[\\/]+$/, "");
  return base ? `${base}\\${found}` : found;
}

function openImageFileInViewer(filePath: string) {
  if (!isAvailable || !filePath) return;
  try {
    PixWitCore.logViewerEvent(`openImageFileInViewer: ${filePath}`);
    openDirectImageFile(filePath);
  } catch (err) {
    PixWitCore.logViewerEvent(`openDirectImageFile error: ${String(err)}`);
  }
  const existing = Window.get("gallery-viewer");
  const win = existing ?? openWindowSafely(ViewerWindow, createViewerWindowOptions(), "媒体查看器打开失败");
  if (win) {
    win.restore();
    win.show();
    win.focus();
  }
}

function pinImageFileToSticky(filePath: string) {
  if (isOverlayActive() || scrollBar.current()) return;
  if (!isAvailable || !filePath) return;
  const res = parseJson<{ ok: boolean; width: number; height: number; previewUrl: string; error?: string | null }>(
    PixWitCore.loadImageFileAsCapture(filePath),
    { ok: false, width: 0, height: 0, previewUrl: "", error: "读取图片失败" },
  );
  if (!res.ok || !res.previewUrl) {
    statusHint.set(res.error ?? "贴图加载失败");
    return;
  }

  const list = displays();
  const primary = list.find((d) => d.primary) ?? list[0];
  const screenW = primary?.bounds.size.width ?? 1920;
  const screenH = primary?.bounds.size.height ?? 1080;
  const sf = primary?.scaleFactor || 1;
  let w = Math.max(80, Math.round(res.width / sf));
  let h = Math.max(60, Math.round(res.height / sf));
  const maxW = Math.min(720, Math.round(screenW * 0.65));
  const maxH = Math.min(540, Math.round(screenH * 0.65));
  if (w > maxW || h > maxH) {
    const ratio = Math.min(maxW / w, maxH / h);
    w = Math.max(80, Math.round(w * ratio));
    h = Math.max(60, Math.round(h * ratio));
  }
  const x = (primary?.bounds.origin.x ?? 0) + Math.round((screenW - w) * 0.5);
  const y = (primary?.bounds.origin.y ?? 0) + Math.round((screenH - h) * 0.5);

  pinWidth.set(res.width);
  pinHeight.set(res.height);
  pinPreviewUrl.set(res.previewUrl);
  stickyBaseSize.set({ width: w, height: h });
  stickyZoom.set(1.0);
  stickyOpacity.set(1.0);
  stickyHover.set(false);
  stickyCropMode.set(false);
  stickyCropRect.set(null);
  stickyCropOrigin = null;
  openStickyNoteWindow(x, y, w, h, "贴图窗口打开失败");
}

function pinClipboardToSticky() {
  if (isOverlayActive() || scrollBar.current()) return;
  if (!isAvailable) return;
  const res = parseJson<{
    ok: boolean;
    kind: string;
    width: number;
    height: number;
    previewUrl: string;
    error?: string | null;
  }>(PixWitCore.loadClipboardToPin(), {
    ok: false,
    kind: "",
    width: 0,
    height: 0,
    previewUrl: "",
    error: "剪贴板为空或不可读",
  });
  if (!res.ok || !res.previewUrl) {
    statusHint.set(res.error ?? "剪贴板没有可贴图的内容");
    return;
  }

  const list = displays();
  const primary = list.find((d) => d.primary) ?? list[0];
  const screenW = primary?.bounds.size.width ?? 1920;
  const screenH = primary?.bounds.size.height ?? 1080;
  const sf = primary?.scaleFactor || 1;
  let w = Math.max(120, Math.round(res.width / sf));
  let h = Math.max(72, Math.round(res.height / sf));
  const maxW = Math.min(720, Math.round(screenW * 0.65));
  const maxH = Math.min(540, Math.round(screenH * 0.65));
  if (w > maxW || h > maxH) {
    const ratio = Math.min(maxW / w, maxH / h);
    w = Math.max(120, Math.round(w * ratio));
    h = Math.max(72, Math.round(h * ratio));
  }
  const x = (primary?.bounds.origin.x ?? 0) + Math.round((screenW - w) * 0.5);
  const y = (primary?.bounds.origin.y ?? 0) + Math.round((screenH - h) * 0.5);

  pinWidth.set(res.width);
  pinHeight.set(res.height);
  pinPreviewUrl.set(res.previewUrl);
  stickyBaseSize.set({ width: w, height: h });
  stickyZoom.set(1.0);
  stickyOpacity.set(1.0);
  stickyHover.set(false);
  stickyCropMode.set(false);
  stickyCropRect.set(null);
  stickyCropOrigin = null;
  openStickyNoteWindow(x, y, w, h, "剪贴板贴图打开失败");
}

function openSettingsWindow() {
  if (!isAvailable) return;
  loadPreferences();
  const win = openWindowSafely(SettingsWindow, createSettingsWindowOptions(), "设置窗口打开失败");
  if (win) {
    win.focus();
    focusSettingsRoot();
  }
}

function syncWindowTitles() {
  if (!isAvailable) return;
  const titles: Array<[string, string]> = [
    ["main", t("window.main")],
    ["settings-window", t("window.settings")],
    ["edit-window", t("window.edit")],
    ["folder-picker", t("window.folderPicker")],
    ["video-picker", t("window.videoPicker")],
    ["recording-bar", t("window.recordingBar")],
    ["sticky-note", t("window.sticker")],
  ];
  for (const [id, title] of titles) {
    try {
      Window.get(id)?.set({ title });
    } catch (err) {
      PixWitCore.logViewerEvent(`syncWindowTitles(${id}) error: ${String(err)}`);
    }
  }
}

function syncTrayMenu() {
  if (!isAvailable) return;
  syncWindowTitles();
  const theme = getTheme();
  const latestRec = lastRecordedVideoPath();
  const shortcutLabel = captureShortcutLabel(activeCaptureShortcut());
  Tray.set({
    icon: theme.brandIcon,
    tooltip: tr(`PixWit · ${shortcutLabel} 截图`, `PixWit · ${shortcutLabel} capture`),
    menu: [
      { label: tr(`区域截图 (${shortcutLabel})`, `Region capture (${shortcutLabel})`), onSelect: () => startCaptureFlow(false) },
      { label: tr("全屏截图", "Fullscreen capture"), onSelect: () => startCaptureFlow(true) },
      {
        label: tr("延时截图 / 录屏", "Delayed capture / record"),
        submenu: [
          { label: tr("3 秒后区域截图", "Region capture in 3s"), onSelect: () => startDelayedCapture(3, "region") },
          { label: tr("5 秒后区域截图", "Region capture in 5s"), onSelect: () => startDelayedCapture(5, "region") },
          { type: "separator" },
          { label: tr("3 秒后全屏截图", "Fullscreen capture in 3s"), onSelect: () => startDelayedCapture(3, "fullscreen") },
          { label: tr("5 秒后全屏截图", "Fullscreen capture in 5s"), onSelect: () => startDelayedCapture(5, "fullscreen") },
          { type: "separator" },
          { label: tr("3 秒后录屏（当前屏）", "Record current display in 3s"), onSelect: () => startDelayedCapture(3, "record_cursor") },
          { label: tr("5 秒后录屏（当前屏）", "Record current display in 5s"), onSelect: () => startDelayedCapture(5, "record_cursor") },
        ],
      },
      { label: tr("剪贴板直贴为贴图", "Pin clipboard as sticky"), onSelect: pinClipboardToSticky },
      { label: tr("录屏：当前显示器", "Record: current display"), onSelect: () => startFullscreenRecording("cursor") },
      { label: tr("录屏：全跨屏虚拟桌面", "Record: all displays (virtual desktop)"), onSelect: () => startFullscreenRecording("virtual") },
      ...(latestRec ? [{ label: tr("定位最近录屏", "Reveal latest recording"), onSelect: () => PixWitCore.revealImageFile(latestRec) }] : []),
      { label: tr("历史画廊 / 媒体查看器", "History gallery / media viewer"), onSelect: openGalleryViewer },
      { label: tr("偏好设置", "Preferences"), onSelect: openSettingsWindow },
      { label: tr("显示悬浮胶囊", "Show floating capsule"), onSelect: () => showCapsule(true) },
      { label: tr("打开历史目录", "Open history folder"), onSelect: handleOpenHistory },
      { type: "separator" },
      { label: tr("退出 PixWit", "Quit PixWit"), onSelect: () => Application.quit() },
    ],
  });
}

let desktopInitialized = false;
let pendingOpenTimer: number | undefined;
let lastSystemThemePollTs = 0;
let lastTraySyncKey = "";
function initDesktopIntegrations() {
  if (!isAvailable || desktopInitialized) {
    return;
  }
  desktopInitialized = true;
  Application.setQuitMode("explicit");
  setPinImageHandler(pinImageFileToSticky);
  registerThemeChangedHandler(() => syncTrayMenu());
  loadPreferences();
  restoreAnnotationStyle();
  try {
    notificationPressUnsubscribe?.();
    notificationPressUnsubscribe = Notifications.on("press", ({ id }) => {
      const target = resolveNotificationTarget(id);
      if (!target) return;
      if (target.action === "open") {
        openImageFileInViewer(target.path);
      } else {
        PixWitCore.revealImageFile(target.path);
      }
    });
  } catch (err) {
    PixWitCore.logViewerEvent(`Notifications.on(press) error: ${String(err)}`);
  }
  try {
    const cleaned = PixWitCore.cleanupStaleRecordingTemps();
    if (cleaned > 0) {
      PixWitCore.logViewerEvent(`cleaned stale recording temp entries: ${cleaned}`);
    }
  } catch (err) {
    PixWitCore.logViewerEvent(`cleanupStaleRecordingTemps error: ${String(err)}`);
  }
  setTimeout(() => {
    try {
      PixWitCore.prewarmMediaFoundation();
    } catch (err) {
      PixWitCore.logViewerEvent(`prewarmMediaFoundation error: ${String(err)}`);
    }
  }, 300);
  if (!isFloatingCapsuleEnabled()) {
    setTimeout(() => hideCapsule(), 0);
  }

  let launchArgs: string[] = [];
  let launchCwd = "";
  try {
    const launchInfo = Application.launch();
    launchArgs = launchInfo?.args ?? [];
    launchCwd = launchInfo?.cwd ?? "";
  } catch (err) {
    PixWitCore.logViewerEvent(`Application.launch() error: ${String(err)}`);
    launchArgs = [];
  }
  const rustArgs = parseJson<string[]>(PixWitCore.getLaunchArgs(), []);
  PixWitCore.logViewerEvent(`initDesktop launchArgs=${JSON.stringify(launchArgs)} rustArgs=${JSON.stringify(rustArgs)}`);
  const initialImg =
    resolveLaunchImagePath(launchArgs, launchCwd) ??
    resolveLaunchImagePath(rustArgs);
  if (initialImg) {
    setTimeout(() => openImageFileInViewer(initialImg), 16);
  }

  try {
    Application.on("secondInstance", (payload) => {
      PixWitCore.logViewerEvent(`secondInstance: ${JSON.stringify(payload)}`);
      const nextImg = resolveLaunchImagePath(payload?.args ?? [], payload?.cwd);
      if (nextImg) {
        openImageFileInViewer(nextImg);
      } else {
        openGalleryViewer();
      }
    });

    Application.on("openFiles", (payload) => {
      PixWitCore.logViewerEvent(`openFiles: ${JSON.stringify(payload)}`);
      const nextImg = resolveLaunchImagePath(payload?.paths ?? []);
      if (nextImg) {
        openImageFileInViewer(nextImg);
      }
    });
  } catch (err) {
    PixWitCore.logViewerEvent(`listener attach error: ${String(err)}`);
  }

  syncTrayMenu();

  registerCaptureShortcut(activeCaptureShortcut());

  if (pendingOpenTimer !== undefined) {
    clearInterval(pendingOpenTimer);
  }
  pendingOpenTimer = setInterval(() => {
    const now = Date.now();
    if (activeThemeMode() === "system" && now - lastSystemThemePollTs >= 1500) {
      lastSystemThemePollTs = now;
      refreshSystemThemeFromNative();
    }
    if (captureShortcutRecordingActive()) {
      if (!capturePausedForRecording) {
        capturePausedForRecording = true;
        captureAttemptedKey = null;
        captureRetryAt = 0;
        unregisterCaptureShortcut();
      }
    } else {
      if (capturePausedForRecording) {
        capturePausedForRecording = false;
        captureAttemptedKey = null;
        captureRetryAt = 0;
        setCaptureShortcutStatus(null);
      }
      const currentShortcut = normalizeCaptureShortcut(activeCaptureShortcut());
      if (registeredCaptureKey !== currentShortcut) {
        registerCaptureShortcut(currentShortcut);
      }
    }
    const traySyncKey = `${getTheme().id}|${activeThemeMode()}|${activeLocale()}|${activeCaptureShortcut()}|${lastRecordedVideoPath()}`;
    if (traySyncKey !== lastTraySyncKey) {
      lastTraySyncKey = traySyncKey;
      syncTrayMenu();
    }
    if (recCleanupPending) pollRecordingCleanupWarnings();
    const pending = PixWitCore.takePendingOpenFile().trim();
    if (pending) {
      PixWitCore.logViewerEvent(`ipcPendingOpen: ${pending}`);
      openImageFileInViewer(pending);
    }
  }, 180);

  Application.on("quit", () => {
    cancelDelayedCapture();
    notificationPressUnsubscribe?.();
    notificationPressUnsubscribe = null;
    clearNotificationTargets();
    cleanupEditorSession(true);
    stopRecordFinalizePoll();
    if (recPollTimer !== undefined) {
      clearInterval(recPollTimer);
      recPollTimer = undefined;
    }
    PixWitCore.stopRecordingBlocking();
    // Quit may beat the first done poll, so drain after the native barrier
    // even when the frontend has not observed a published result yet.
    pollRecordingCleanupWarnings();
    stopScrollStatusPoller();
    PixWitCore.cancelScrollCapture();
    if (pendingOpenTimer !== undefined) {
      clearInterval(pendingOpenTimer);
      pendingOpenTimer = undefined;
    }
    unregisterCaptureShortcut();
    GlobalShortcut.unregisterAll();
  });
}

// 1. 迷你悬浮胶囊（48×92 烟熏玻璃入口，无 DWM 矩形毛玻璃底角）
function MainCapsuleView() {
  initDesktopIntegrations();

  return (
    <View style={{ flex: 1 }}>
      {(() => {
        const T = getTheme();
        return (
          <View
      style={{
        flex: 1,
        backgroundColor: T.glassSurface,
        borderRadius: 14,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: T.borderActiveViolet,
        padding: 5,
        gap: 5,
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      {/* 顶部微缩拖拽条 */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          width: "100%",
          height: 12,
          alignItems: "center",
          justifyContent: "center",
          cursor: "move",
        }}
      >
        <View
          style={{
            width: 18,
            height: 3,
            borderRadius: 999,
            backgroundColor: T.borderDivider,
          }}
        />
      </View>

      {/* 截图入口 */}
      <Button
        onPress={() => startCaptureFlow(false)}
        tooltip={pixTooltip(tr(`区域截图 (${captureShortcutLabel(activeCaptureShortcut())})`, `Region capture (${captureShortcutLabel(activeCaptureShortcut())})`))}
        accessibilityLabel={tr("区域截图", "Region capture")}
        hoverStyle={{ backgroundColor: T.accentHover, borderColor: T.violetTint }}
        activeStyle={{ backgroundColor: T.accentActive, transform: [{ scale: 0.94 }] }}
        style={{
          width: 38,
          height: 38,
          borderRadius: 10,
          borderCurve: "continuous",
          backgroundColor: T.accentSoftBg,
          borderWidth: 1,
          borderColor: T.borderActiveViolet,
          alignItems: "center",
          justifyContent: "center",
          ...BTN_TRANSITION,
        }}
      >
        <Image src={areaIcon} style={{ width: 20, height: 20, tintColor: T.violetTint }} />
      </Button>

      {/* 收起到托盘 */}
      <Button
        onPress={hideCapsule}
        tooltip={pixTooltip(tr("隐藏到系统托盘", "Hide to system tray"))}
        accessibilityLabel={tr("隐藏到系统托盘", "Hide to system tray")}
        hoverStyle={{ backgroundColor: T.dangerHoverBg }}
        activeStyle={{ backgroundColor: "rgba(244, 63, 94, 0.34)", transform: [{ scale: 0.94 }] }}
        style={{
          width: 38,
          height: 20,
          borderRadius: 6,
          backgroundColor: "transparent",
          alignItems: "center",
          justifyContent: "center",
          ...BTN_TRANSITION,
        }}
      >
        <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: T.textSecondary }} />
      </Button>
    </View>
        );
      })()}
    </View>
  );
}

function cursorForDragMode(mode: DragMode, tool: ToolId) {
  if (tool !== "none") return "crosshair" as const;
  switch (mode) {
    case "nw":
    case "se":
      return "nwse-resize" as const;
    case "ne":
    case "sw":
      return "nesw-resize" as const;
    case "n":
    case "s":
      return "ns-resize" as const;
    case "e":
    case "w":
      return "ew-resize" as const;
    case "move":
      return "move" as const;
    default:
      return "crosshair" as const;
  }
}

// 2. Snipaste 一体化全屏遮罩：自动窗口探测 + 8 手柄精调 + 原地实时标注与紧凑工具条
function RegionSelectorOverlay() {
  const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
  const commitDragRect = (next: Rect) => {
    lastDragCommitTs = Date.now();
    if (!sameRect(selRect(), next)) {
      selRect.set(next);
    }
  };
  const scheduleDragRect = (next: Rect) => {
    const baseline = pendingDragRect ?? selRect();
    if (sameRect(baseline, next)) return;
    const now = Date.now();
    if (dragCoalesceTimer === undefined && now - lastDragCommitTs >= 8) {
      commitDragRect(next);
      return;
    }
    pendingDragRect = next;
    if (dragCoalesceTimer === undefined) {
      const delay = Math.max(1, 8 - (now - lastDragCommitTs));
      dragCoalesceTimer = setTimeout(() => {
        dragCoalesceTimer = undefined;
        const queued = pendingDragRect;
        pendingDragRect = null;
        if (queued) commitDragRect(queued);
      }, delay);
    }
  };

  const overlayPan = PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      cancelPendingDragRect();
      const r = selRect();
      const tool = activeTool();

      if (overlayStage() === "selected" && tool !== "none") {
        if (tool === "watermark") {
          return;
        }
        if (e.locationX >= r.x && e.locationX <= r.x + r.w && e.locationY >= r.y && e.locationY <= r.y + r.h) {
          if (tool === "polyline") {
            polylinePoints.update((pts) => [...pts, { x: e.locationX, y: e.locationY }]);
            annotCurrent.set({ x: e.locationX, y: e.locationY });
            return;
          }
          dragMode.set("annotate");
          annotStart.set({ x: e.locationX, y: e.locationY });
          annotCurrent.set({ x: e.locationX, y: e.locationY });
          if (tool === "pen") {
            freehandPoints.set([{ x: e.locationX, y: e.locationY }]);
          }
          isAnnotDragging.set(true);
        }
        return;
      }

      const mode: DragMode =
        overlayStage() === "idle" ? "new" : hitTestSelection(e.locationX, e.locationY, r, 10);

      if (regionCommitted()) {
        regionCommitted.set(false);
        lastRegionAutoCopied = false;
        annotatedUrl.set("");
        undoDepth.set(0);
        clearOverlayOcrState();
      }

      dragMode.set(mode);
      dragOrigin.set({ x: e.locationX, y: e.locationY });
      dragStartRect.set(r);
      pendingControlSnap = hoverControlHover();
      stopControlProbeWait();
      hoverWindowRect.set(null);
      hoverControlHover.set(null);
      overlayStage.set("dragging");

      if (mode === "new") {
        commitDragRect({ x: Math.round(e.locationX), y: Math.round(e.locationY), w: 1, h: 1 });
      }
    },
    onPanResponderMove: (e) => {
      const mode = dragMode();
      if (mode === "none") return;

      if (mode === "annotate") {
        const r = selRect();
        const pt = {
          x: clampNum(e.locationX, r.x, r.x + r.w),
          y: clampNum(e.locationY, r.y, r.y + r.h),
        };
        annotCurrent.set(pt);
        if (activeTool() === "pen") {
          freehandPoints.update((pts) => {
            const last = pts[pts.length - 1];
            if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 2) {
              return [...pts, pt];
            }
            return pts;
          });
        }
        return;
      }

      const view = vp();
      const next = applySelectionDrag(
        mode,
        dragStartRect(),
        dragOrigin().x,
        dragOrigin().y,
        e.locationX,
        e.locationY,
        view.width,
        view.height,
        16,
      );
      scheduleDragRect(next);
    },
    onPanResponderRelease: (e) => {
      const mode = dragMode();
      dragMode.set("none");

      if (mode === "annotate") {
        isAnnotDragging.set(false);
        const tool = activeTool();
        const r = selRect();
        if (tool === "none" || r.w <= 0 || r.h <= 0 || imgWidth() <= 0 || imgHeight() <= 0) {
          return;
        }
        if (!ensureRegionCommitted()) {
          return;
        }

        const p1x = clampNum(Math.round(((annotStart().x - r.x) / r.w) * imgWidth()), 0, imgWidth() - 1);
        const p1y = clampNum(Math.round(((annotStart().y - r.y) / r.h) * imgHeight()), 0, imgHeight() - 1);
        const endX = clampNum(e.locationX, r.x, r.x + r.w);
        const endY = clampNum(e.locationY, r.y, r.y + r.h);
        const p2x = clampNum(Math.round(((endX - r.x) / r.w) * imgWidth()), 0, imgWidth() - 1);
        const p2y = clampNum(Math.round(((endY - r.y) / r.h) * imgHeight()), 0, imgHeight() - 1);

        const dpiScale = r.w > 0 ? imgWidth() / r.w : 1;
        const physThickness = Math.max(1, Math.round(activeThickness() * dpiScale));
        const physFontSize = Math.max(10, Math.round(textFontSize() * dpiScale));

        let rawResult = "";
        if (tool === "pen") {
          const pts = freehandPoints().map((pt) => [
            clampNum(Math.round(((pt.x - r.x) / r.w) * imgWidth()), 0, imgWidth() - 1),
            clampNum(Math.round(((pt.y - r.y) / r.h) * imgHeight()), 0, imgHeight() - 1),
          ]);
          freehandPoints.set([]);
          rawResult = PixWitCore.addFreehandStroke(JSON.stringify(pts), activeColor(), physThickness);
        } else if (tool === "step") {
          const stepNum = stepCounter();
          rawResult = PixWitCore.applyAnnotation("step", p2x, p2y, p2x, p2y, activeColor(), stepNum);
          stepCounter.set(stepNum + 1);
        } else if (tool === "inpaint") {
          const ix = Math.min(p1x, p2x);
          const iy = Math.min(p1y, p2y);
          const iw = Math.max(4, Math.abs(p2x - p1x));
          const ih = Math.max(4, Math.abs(p2y - p1y));
          rawResult = PixWitCore.addInpaintSmudge(ix, iy, iw, ih);
        } else if (tool === "text") {
          rawResult = PixWitCore.applyTextAnnotation(p2x, p2y, annotationText(), activeColor(), physFontSize);
        } else {
          rawResult = PixWitCore.applyAnnotation(tool, p1x, p1y, p2x, p2y, activeColor(), physThickness);
        }

        const res = parseJson<AnnotationResult>(rawResult, {
          ok: false,
          previewUrl: "",
          undoDepth: 0,
          elapsedMs: 0,
          message: "标注失败",
        });
        if (res.ok) {
          lastRegionAutoCopied = false;
          annotatedUrl.set(res.previewUrl);
          undoDepth.set(res.undoDepth);
          statusHint.set(res.message);
        } else {
          statusHint.set(res.message);
        }
        return;
      }

      if (mode === "none") return;

      const latestRect = pendingDragRect ?? selRect();
      cancelPendingDragRect();

      const view = vp();
      const dist = Math.hypot(e.locationX - dragOrigin().x, e.locationY - dragOrigin().y);
      if (mode === "new" && dist < 6) {
        const ctrlSnap = pendingControlSnap;
        pendingControlSnap = null;
        let snapped: Rect | null = null;
        if (ctrlSnap) {
          const cr = ctrlSnap.rect;
          const nearControl =
            e.locationX >= cr.x - 8 &&
            e.locationX <= cr.x + cr.w + 8 &&
            e.locationY >= cr.y - 8 &&
            e.locationY <= cr.y + cr.h + 8;
          if (nearControl) {
            snapped = cr;
          }
        }
        if (!snapped) {
          snapped = findWindowRectAtPoint(
            detectedWindows(),
            e.locationX,
            e.locationY,
            frozenOriginX(),
            frozenOriginY(),
            view.width,
            view.height,
            frozenWidth(),
            frozenHeight(),
          );
        }
        selRect.set(snapped ?? { x: 0, y: 0, w: view.width, h: view.height });
        hoverControlHover.set(null);
        overlayStage.set("selected");
        focusOverlayRoot();
        return;
      }
      pendingControlSnap = null;

      const finalRect = clampRectToBounds(latestRect, view.width, view.height, 16);
      selRect.set(finalRect);
      overlayStage.set("selected");
      focusOverlayRoot();
    },
  });

  const stage = () => overlayStage();
  const activeSelection = () => {
    if (stage() === "idle") {
      return hoverWindowRect();
    }
    const r = selRect();
    return r.w > 0 && r.h > 0 ? r : null;
  };
  const hasSelection = () => {
    if (stage() === "idle") return hoverWindowRect() !== null;
    const r = selRect();
    return r.w > 0 && r.h > 0;
  };
  const r = () => selRect();
  /** 1:1 冻结画布与像素裁剪视口（整屏）。 */
  const vp = () => overlayViewport();
  /** 浮动菜单可用安全区（实测根视图 ∩ 显示器 visibleBounds 工作区，避开任务栏与窗口边缘）。 */
  const safeVp = () => overlaySafeArea();
  const showToolbar = () => stage() === "selected" && r().w >= 12 && r().h >= 12;
  const showSubBar = () => activeTool() !== "none" || moreToolsOpen();
  const mainBarSize = () => effectiveMainBarSize();
  const subBarW = () => effectiveSubBarWidth();
  const subBarH = () => effectiveSubBarHeight();
  const barLayout = () => {
    const view = vp();
    const safe = safeVp();
    const mb = mainBarSize();
    return computeFloatingBarLayout(
      r(),
      view.width,
      view.height,
      mb.width,
      mb.height,
      subBarW(),
      subBarH(),
      showSubBar(),
      safe,
    );
  };

  const sizePillText = () => {
    const cur = activeSelection();
    if (!cur) return "";
    const view = vp();
    const sx = view.width > 0 ? frozenWidth() / view.width : 1;
    const sy = view.height > 0 ? frozenHeight() / view.height : 1;
    return `${Math.round(cur.w * sx)} × ${Math.round(cur.h * sy)}`;
  };

  return (
    <View
      ref={(node) => {
        overlayRootRef = node;
      }}
      focusable
      onKeyDown={(e) => {
        const mod = e.modifiers.control || e.modifiers.platform;
        if (e.key === "Escape") {
          if (overlayOcrBusy() || overlayOcrText() !== null) {
            clearOverlayOcrState();
            focusOverlayRoot();
          } else if (activeTool() !== "none") {
            polylinePoints.set([]);
            activeTool.set("none");
            moreToolsOpen.set(false);
            resetSubBarMeasure();
            focusOverlayRoot();
          } else if (moreToolsOpen()) {
            moreToolsOpen.set(false);
            resetSubBarMeasure();
            focusOverlayRoot();
          } else if (stage() === "selected") {
            selRect.set({ x: 0, y: 0, w: 0, h: 0 });
            regionCommitted.set(false);
            lastRegionAutoCopied = false;
            annotatedUrl.set("");
            undoDepth.set(0);
            polylinePoints.set([]);
            moreToolsOpen.set(false);
            resetSubBarMeasure();
            overlayStage.set("idle");
            focusOverlayRoot();
          } else {
            handleCancelRegion();
          }
          return;
        }
        if (activeTool() === "polyline" && polylinePoints().length >= 2 && e.key === "Enter") {
          commitPolyline();
          return;
        }
        if (mod && (e.key === "z" || e.key === "Z") && undoDepth() > 0) {
          handleUndo();
        } else if (stage() === "selected" && ((mod && (e.key === "c" || e.key === "C")) || e.key === "Enter")) {
          handleOverlayCopy();
        } else if (stage() === "idle") {
          const curSample = colorSample();
          if (e.key === "c" || e.key === "C") {
            if (curSample && curSample.ok) {
              const txt = e.modifiers.shift ? curSample.rgb : curSample.hex;
              PixWitCore.copyText(txt);
              showToast(`已复制色值 ${txt}`);
            }
          } else if (
            curSample &&
            (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")
          ) {
            const dx = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
            const dy = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
            const nx = clampNum(curSample.x + dx, 0, Math.max(0, frozenWidth() - 1));
            const ny = clampNum(curSample.y + dy, 0, Math.max(0, frozenHeight() - 1));
            const res = parseJson<ColorSampleResult | null>(PixWitCore.sampleFrozenPixel(nx, ny), null);
            if (res && res.ok) colorSample.set(res);
          }
        }
      }}
      onLayout={(e) => {
        if (!altWLayoutLogged && altWStartTs > 0) {
          altWLayoutLogged = true;
          const now = Date.now();
          PixWitCore.logViewerEvent(
            `alt_w_e2e: freeze_ffi=${altWFreezeEndTs - altWStartTs}ms open_win=${Math.max(0, altWOpenEndTs - altWFreezeEndTs)}ms first_layout=${Math.max(0, now - altWOpenEndTs)}ms total=${now - altWStartTs}ms`,
          );
        }
        const nextW = e.bounds.size.width;
        const nextH = e.bounds.size.height;
        if (nextW > 0 && nextH > 0) {
          const prevBounds = overlayMeasuredBounds();
          if (prevBounds.width !== nextW || prevBounds.height !== nextH) {
            overlayMeasuredBounds.set({ width: nextW, height: nextH });
          }
        }
        const origin = Window.get("region-selector")?.state()?.bounds.origin;
        if (origin) {
          const prevOrigin = overlayScreenOrigin();
          if (prevOrigin.x !== origin.x || prevOrigin.y !== origin.y) {
            overlayScreenOrigin.set({ x: origin.x, y: origin.y });
          }
        }
      }}
      style={{ flex: 1, backgroundColor: "transparent" }}
    >
      {frozenUrl() ? (
        <Image
          src={frozenUrl()}
          fadeDuration={0}
          onError={(e) => statusHint.set(`冻结画面加载失败: ${e.message}`)}
          style={{ position: "absolute", left: 0, top: 0, width: "100%", height: "100%", objectFit: "fill" }}
        />
      ) : null}

      <View
        {...overlayPan.panHandlers}
        onMouseMove={(e) => {
          const st = stage();
          if (st === "idle") {
            const curOb = vp();
            const hit = findWindowRectAtPoint(
              detectedWindows(),
              e.position.x,
              e.position.y,
              frozenOriginX(),
              frozenOriginY(),
              curOb.width,
              curOb.height,
              frozenWidth(),
              frozenHeight(),
            );
            const prevHit = hoverWindowRect();
            const sameHit =
              (prevHit === null && hit === null) ||
              (prevHit !== null &&
                hit !== null &&
                prevHit.x === hit.x &&
                prevHit.y === hit.y &&
                prevHit.w === hit.w &&
                prevHit.h === hit.h);
            if (!sameHit) {
              hoverWindowRect.set(hit);
            }
            if (hoverZone() !== "new") {
              hoverZone.set("new");
            }
            const winInfo = hit
              ? findDetectedWindowAtPoint(
                  detectedWindows(),
                  e.position.x,
                  e.position.y,
                  frozenOriginX(),
                  frozenOriginY(),
                  curOb.width,
                  curOb.height,
                  frozenWidth(),
                  frozenHeight(),
                )
              : null;
            const hwndVal =
              winInfo && typeof winInfo.hwnd === "number" && Number.isFinite(winInfo.hwnd) && winInfo.hwnd > 0
                ? Math.trunc(winInfo.hwnd)
                : 0;
            const probeKey = hwndVal > 0 ? String(hwndVal) : "";
            if (!hit || !probeKey) {
              if (hoverControlHover() !== null) hoverControlHover.set(null);
              pendingControlSnap = null;
              lastControlProbeKey = "";
              stopControlProbeWait();
            } else {
              const currentHover = hoverControlHover();
              if (
                !shouldSkipControlProbe(lastControlProbeKey, currentHover, probeKey, e.position.x, e.position.y)
              ) {
                if (lastControlProbeKey && lastControlProbeKey !== probeKey && currentHover !== null) {
                  hoverControlHover.set(null);
                }
                const nowProbe = Date.now();
                if (
                  shouldRefreshControlProbe(
                    lastControlProbeKey,
                    lastControlProbePos.x,
                    lastControlProbePos.y,
                    lastControlProbeTs,
                    probeKey,
                    e.position.x,
                    e.position.y,
                    nowProbe,
                    currentHover === null,
                  )
                ) {
                  lastControlProbeKey = probeKey;
                  lastControlProbePos = { x: e.position.x, y: e.position.y };
                  lastControlProbeTs = nowProbe;
                  const pSx = curOb.width > 0 ? frozenWidth() / curOb.width : 1;
                  const pSy = curOb.height > 0 ? frozenHeight() / curOb.height : 1;
                  const screenX = Math.round(frozenOriginX() + e.position.x * pSx);
                  const screenY = Math.round(frozenOriginY() + e.position.y * pSy);
                  const token = parseJson<UiProbeRequestToken | null>(
                    PixWitCore.requestUiProbe(hwndVal, screenX, screenY),
                    null,
                  );
                  if (token && token.requestId > 0) {
                    uiProbeWaitId = token.requestId;
                    uiProbeWaitKey = probeKey;
                    uiProbeWaitUntil = Date.now() + 2000;
                    if (uiProbePollTimer !== undefined) clearTimeout(uiProbePollTimer);
                    uiProbePollTimer = setTimeout(pollControlProbe, 16);
                  }
                }
              }
            }
            colorPointerPos.set({ x: e.position.x, y: e.position.y });
            const now = Date.now();
            if (now - lastColorSampleTs >= 28) {
              lastColorSampleTs = now;
              const sx = curOb.width > 0 ? frozenWidth() / curOb.width : 1;
              const sy = curOb.height > 0 ? frozenHeight() / curOb.height : 1;
              const px = clampNum(Math.round(e.position.x * sx), 0, Math.max(0, frozenWidth() - 1));
              const py = clampNum(Math.round(e.position.y * sy), 0, Math.max(0, frozenHeight() - 1));
              const res = parseJson<ColorSampleResult | null>(PixWitCore.sampleFrozenPixel(px, py), null);
              if (res && res.ok) colorSample.set(res);
            }
          } else if (st === "selected") {
            const nextZone = hitTestSelection(e.position.x, e.position.y, r(), 10);
            if (hoverZone() !== nextZone) {
              hoverZone.set(nextZone);
            }
          }
        }}
        onMouseLeave={() => {
          if (stage() === "idle") {
            hoverControlHover.set(null);
            pendingControlSnap = null;
            lastControlProbeKey = "";
            stopControlProbeWait();
          }
        }}
        onAuxClick={(e) => {
          if (e.button !== "right") return;
          if (activeTool() === "polyline" && polylinePoints().length >= 2) {
            commitPolyline();
            return;
          }
          if (overlayOcrBusy() || overlayOcrText() !== null) {
            clearOverlayOcrState();
            focusOverlayRoot();
          } else if (activeTool() !== "none") {
            polylinePoints.set([]);
            activeTool.set("none");
            moreToolsOpen.set(false);
            resetSubBarMeasure();
            focusOverlayRoot();
          } else if (moreToolsOpen()) {
            moreToolsOpen.set(false);
            resetSubBarMeasure();
            focusOverlayRoot();
          } else if (stage() === "selected") {
            selRect.set({ x: 0, y: 0, w: 0, h: 0 });
            regionCommitted.set(false);
            lastRegionAutoCopied = false;
            annotatedUrl.set("");
            undoDepth.set(0);
            polylinePoints.set([]);
            moreToolsOpen.set(false);
            resetSubBarMeasure();
            clearOverlayOcrState();
            overlayStage.set("idle");
            focusOverlayRoot();
          } else {
            handleCancelRegion();
          }
        }}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          pointerEvents: "box-only",
          cursor: cursorForDragMode(hoverZone(), activeTool()),
        }}
      >
        {/* 空闲态整屏微暗提示，无强塞预设选区框 */}
        {stage() === "idle" && !hoverWindowRect() ? (
          <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: getTheme().idleDimMask }} />
        ) : null}

        {/* 悬停高亮窗口 / 拖拽选区 / 已锁定选区的 4 象限遮罩 + 边框（持久化节点原地更新样式，拖拽零重建） */}
        {hasSelection() ? (
          <>
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                right: 0,
                height: Math.max(0, activeSelection()?.y ?? 0),
                backgroundColor: stage() === "idle" ? getTheme().idleDimMask : getTheme().dimMask,
              }}
            />
            <View
              style={{
                position: "absolute",
                left: 0,
                top: (activeSelection()?.y ?? 0) + (activeSelection()?.h ?? 0),
                right: 0,
                bottom: 0,
                backgroundColor: stage() === "idle" ? getTheme().idleDimMask : getTheme().dimMask,
              }}
            />
            <View
              style={{
                position: "absolute",
                left: 0,
                top: activeSelection()?.y ?? 0,
                width: Math.max(0, activeSelection()?.x ?? 0),
                height: activeSelection()?.h ?? 0,
                backgroundColor: stage() === "idle" ? getTheme().idleDimMask : getTheme().dimMask,
              }}
            />
            <View
              style={{
                position: "absolute",
                left: (activeSelection()?.x ?? 0) + (activeSelection()?.w ?? 0),
                top: activeSelection()?.y ?? 0,
                right: 0,
                height: activeSelection()?.h ?? 0,
                backgroundColor: stage() === "idle" ? getTheme().idleDimMask : getTheme().dimMask,
              }}
            />

            {/* 已开启标注后的 1:1 就地图像层 */}
            {stage() !== "idle" && annotatedUrl() ? (
              <Image
                src={annotatedUrl()}
                style={{
                  position: "absolute",
                  left: activeSelection()?.x ?? 0,
                  top: activeSelection()?.y ?? 0,
                  width: activeSelection()?.w ?? 0,
                  height: activeSelection()?.h ?? 0,
                  objectFit: "fill",
                }}
              />
            ) : null}

            {/* 选区 / 窗口探测紫罗兰细边框 */}
            <View
              style={{
                position: "absolute",
                left: activeSelection()?.x ?? 0,
                top: activeSelection()?.y ?? 0,
                width: activeSelection()?.w ?? 0,
                height: activeSelection()?.h ?? 0,
                borderWidth: stage() === "idle" ? 2 : 1.5,
                borderColor: stage() === "idle" ? getTheme().violetTint : getTheme().selectionBorder,
              }}
            />

            {/* 悬停窗口内的 UIA/MSAA 子控件精细吸附高亮（仅 idle 态渲染） */}
            {stage() === "idle" && hoverControlHover() ? (() => {
              const T = getTheme();
              const ctrlHover = hoverControlHover()!;
              const ctrlBox = ctrlHover.rect;
              const ctrlLabel = formatControlLabel(ctrlHover.controlType, ctrlHover.name, 26);
              const curOverlay = vp();
              const ctrlPillLeft = Math.max(0, Math.min(ctrlBox.x, Math.max(0, curOverlay.width - 236)));
              let ctrlPillTop = ctrlBox.y >= 28 ? ctrlBox.y - 24 : ctrlBox.y + ctrlBox.h + 4;
              if (ctrlPillTop + 20 > curOverlay.height) {
                ctrlPillTop = Math.max(0, curOverlay.height - 20);
              }
              return (
                <>
                  <View
                    style={{
                      position: "absolute",
                      left: ctrlBox.x,
                      top: ctrlBox.y,
                      width: ctrlBox.w,
                      height: ctrlBox.h,
                      borderWidth: 2,
                      borderRadius: 3,
                      borderColor: T.violetTint,
                      boxShadow: [{ x: 0, y: 0, blur: 7, color: T.borderActiveViolet }],
                      pointerEvents: "none",
                    }}
                  />
                  <View
                    style={{
                      position: "absolute",
                      left: ctrlPillLeft,
                      top: ctrlPillTop,
                      height: 20,
                      maxWidth: 236,
                      borderRadius: 5,
                      backgroundColor: T.glassToolbar,
                      borderWidth: 1,
                      borderColor: T.borderActiveViolet,
                      paddingLeft: 6,
                      paddingRight: 6,
                      justifyContent: "center",
                      overflow: "hidden",
                      boxShadow: [{ x: 0, y: 2, blur: 6, color: "rgba(0, 0, 0, 0.4)" }],
                    }}
                  >
                    <Text
                      style={{
                        color: T.violetTint,
                        fontSize: 10.5,
                        fontWeight: "600",
                        numberOfLines: 1,
                        textOverflow: "ellipsis",
                      }}
                    >
                      {ctrlLabel}
                    </Text>
                  </View>
                </>
              );
            })() : null}

            {/* 8 个 Snipaste 风格调大小手柄（仅锁定选区后渲染，拖拽画框期零开销） */}
            {stage() === "selected" && activeTool() === "none" && r().w >= 20 && r().h >= 20
              ? getSelectionHandles(r()).map((h) => (
                  <View
                    style={{
                      position: "absolute",
                      left: Math.round(h.x - 4),
                      top: Math.round(h.y - 4),
                      width: 8,
                      height: 8,
                      borderRadius: 2,
                      backgroundColor: "#FFFFFF",
                      borderWidth: 1.5,
                      borderColor: getTheme().accentSolid,
                    }}
                  />
                ))
              : null}

            {/* 左上角分辨率小标签（持久化节点原地更新位置与文字，严格钳制在视口内） */}
            <View
              style={{
                position: "absolute",
                left: clampNum(
                  (activeSelection()?.y ?? 0) < 28 ? (activeSelection()?.x ?? 0) + 8 : (activeSelection()?.x ?? 0),
                  4,
                  Math.max(4, vp().width - 120),
                ),
                top: clampNum(
                  (activeSelection()?.y ?? 0) >= 28 ? (activeSelection()?.y ?? 0) - 26 : (activeSelection()?.y ?? 0) + 8,
                  4,
                  Math.max(4, vp().height - 26),
                ),
                height: 22,
                borderRadius: 6,
                backgroundColor: getTheme().glassToolbar,
                borderWidth: 1,
                borderColor: getTheme().borderHairline,
                paddingLeft: 8,
                paddingRight: 8,
                justifyContent: "center",
                opacity: (activeSelection()?.w ?? 0) >= 24 && (activeSelection()?.h ?? 0) >= 16 ? 1 : 0,
              }}
            >
              <Text
                style={{
                  color: getTheme().textPrimary,
                  fontSize: 11,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {sizePillText()}
              </Text>
            </View>
          </>
        ) : null}

        {/* 所见即所得实时标注预览层（支持箭头/直线/椭圆/矩形/画笔/折线/涂抹/马赛克/文字） */}
        {(isAnnotDragging() || (activeTool() === "polyline" && polylinePoints().length > 0)) &&
        activeTool() !== "none" &&
        r().w > 0 &&
        r().h > 0 ? (
          <View
            style={{
              position: "absolute",
              left: r().x,
              top: r().y,
              width: r().w,
              height: r().h,
              pointerEvents: "none",
            }}
          >
            <Canvas
              style={{ flex: 1 }}
              draw={(cx) => {
                const tool = activeTool();
                if (tool === "none") return;
                const box = selRect();
                const s = annotStart();
                const c = annotCurrent();
                const x1 = s.x - box.x;
                const y1 = s.y - box.y;
                const x2 = c.x - box.x;
                const y2 = c.y - box.y;
                const lineW = Math.max(1.5, activeThickness());
                const color = activeColor();

                cx.strokeStyle = color;
                cx.fillStyle = color;
                cx.lineWidth = lineW;
                cx.lineCap = "round";
                cx.lineJoin = "round";

                if (tool === "rect") {
                  cx.strokeRect(
                    Math.min(x1, x2),
                    Math.min(y1, y2),
                    Math.max(1, Math.abs(x2 - x1)),
                    Math.max(1, Math.abs(y2 - y1)),
                  );
                } else if (tool === "circle") {
                  cx.beginPath();
                  cx.ellipse(
                    (x1 + x2) * 0.5,
                    (y1 + y2) * 0.5,
                    Math.max(1, Math.abs(x2 - x1) * 0.5),
                    Math.max(1, Math.abs(y2 - y1) * 0.5),
                    0,
                    0,
                    Math.PI * 2,
                  );
                  cx.stroke();
                } else if (tool === "line") {
                  cx.beginPath();
                  cx.moveTo(x1, y1);
                  cx.lineTo(x2, y2);
                  cx.stroke();
                } else if (tool === "arrow") {
                  cx.beginPath();
                  cx.moveTo(x1, y1);
                  cx.lineTo(x2, y2);
                  const wings = computeArrowWings(x1, y1, x2, y2, lineW);
                  if (wings) {
                    cx.moveTo(x2, y2);
                    cx.lineTo(wings.wx1, wings.wy1);
                    cx.moveTo(x2, y2);
                    cx.lineTo(wings.wx2, wings.wy2);
                  }
                  cx.stroke();
                } else if (tool === "pen") {
                  const pts = freehandPoints();
                  if (pts.length > 0) {
                    cx.beginPath();
                    cx.moveTo(pts[0].x - box.x, pts[0].y - box.y);
                    for (let i = 1; i < pts.length; i += 1) {
                      cx.lineTo(pts[i].x - box.x, pts[i].y - box.y);
                    }
                    cx.stroke();
                  }
                } else if (tool === "polyline") {
                  const pts = polylinePoints();
                  if (pts.length > 0) {
                    cx.beginPath();
                    cx.moveTo(pts[0].x - box.x, pts[0].y - box.y);
                    for (let i = 1; i < pts.length; i += 1) {
                      cx.lineTo(pts[i].x - box.x, pts[i].y - box.y);
                    }
                    cx.stroke();
                    for (const pt of pts) {
                      cx.beginPath();
                      cx.arc(pt.x - box.x, pt.y - box.y, 4, 0, Math.PI * 2);
                      cx.fill();
                    }
                  }
                } else if (tool === "inpaint") {
                  const left = Math.min(x1, x2);
                  const top = Math.min(y1, y2);
                  const mw = Math.max(1, Math.abs(x2 - x1));
                  const mh = Math.max(1, Math.abs(y2 - y1));
                  cx.fillStyle = "rgba(52, 211, 153, 0.22)";
                  cx.fillRect(left, top, mw, mh);
                  cx.setLineDash([4, 3]);
                  cx.strokeStyle = "#34D399";
                  cx.lineWidth = 1.5;
                  cx.strokeRect(left, top, mw, mh);
                } else if (tool === "step") {
                  const rBadge = 14;
                  cx.beginPath();
                  cx.arc(x2, y2, rBadge, 0, Math.PI * 2);
                  cx.fillStyle = color;
                  cx.fill();
                  cx.lineWidth = 1.5;
                  cx.strokeStyle = "#FFFFFF";
                  cx.stroke();
                  cx.fillStyle = "#FFFFFF";
                  cx.font = 'bold 13px "Microsoft YaHei UI", sans-serif';
                  cx.textAlign = "center";
                  cx.textBaseline = "middle";
                  cx.fillText(`${stepCounter()}`, x2, y2);
                } else if (tool === "mosaic" || tool === "blur") {
                  const left = Math.min(x1, x2);
                  const top = Math.min(y1, y2);
                  const mw = Math.max(1, Math.abs(x2 - x1));
                  const mh = Math.max(1, Math.abs(y2 - y1));
                  const block = Math.max(6, Math.min(36, Math.round(activeThickness() * 4)));
                  const step = Math.max(block, Math.ceil(Math.max(mw, mh) / 48));
                  for (let row = 0, py = top; py < top + mh; py += step, row += 1) {
                    const ch = Math.min(step, top + mh - py);
                    for (let col = 0, px = left; px < left + mw; px += step, col += 1) {
                      const cw = Math.min(step, left + mw - px);
                      cx.fillStyle = (row + col) % 2 === 0 ? "rgba(255, 255, 255, 0.28)" : "rgba(19, 17, 28, 0.28)";
                      cx.fillRect(px, py, cw, ch);
                    }
                  }
                  cx.setLineDash([4, 3]);
                  cx.strokeStyle = "#A78BFA";
                  cx.lineWidth = 1;
                  cx.strokeRect(left, top, mw, mh);
                } else if (tool === "text") {
                  const fz = Math.max(10, Math.round(textFontSize()));
                  cx.font = `${fz}px "Microsoft YaHei UI", sans-serif`;
                  cx.textBaseline = "top";
                  cx.fillStyle = color;
                  cx.fillText(annotationText() || "PixWit", x2, y2);
                }
              }}
            />
          </View>
        ) : null}

        {/* 顶部轻量操作提示 */}
        {stage() === "idle" ? (() => {
          const T = getTheme();
          return (
          <View style={{ position: "absolute", top: 16, left: 0, right: 0, alignItems: "center" }}>
            <View
              style={{
                height: 32,
                paddingLeft: 14,
                paddingRight: 14,
                borderRadius: 999,
                backgroundColor: T.glassToolbar,
                borderWidth: 1,
                borderColor: T.borderHairline,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                boxShadow: [{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.45)" }],
              }}
            >
              <View style={{ width: 5, height: 5, borderRadius: 999, backgroundColor: T.accentSolid }} />
              <Text style={{ color: T.textPrimary, fontSize: 11.5, fontWeight: "500" }}>拖拽框选</Text>
              <Text style={{ color: T.textSecondary, fontSize: 11 }}>·</Text>
              <Text style={{ color: T.textPrimary, fontSize: 11.5, fontWeight: "500" }}>单击高亮窗口</Text>
              <Text style={{ color: T.textSecondary, fontSize: 11 }}>·</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <View
                  style={{
                    height: 18,
                    paddingLeft: 5,
                    paddingRight: 5,
                    borderRadius: 4,
                    backgroundColor: T.bgWell,
                    borderWidth: 1,
                    borderColor: T.borderHairline,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: T.textPrimary, fontSize: 10, fontWeight: "600" }}>右键</Text>
                </View>
                <Text style={{ color: T.textSecondary, fontSize: 10 }}>/</Text>
                <View
                  style={{
                    height: 18,
                    paddingLeft: 5,
                    paddingRight: 5,
                    borderRadius: 4,
                    backgroundColor: T.bgWell,
                    borderWidth: 1,
                    borderColor: T.borderHairline,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: T.textPrimary, fontSize: 10, fontWeight: "600" }}>ESC</Text>
                </View>
                <Text style={{ color: T.textSecondary, fontSize: 11.5 }}>退出</Text>
              </View>
            </View>
          </View>
          );
        })() : null}

        {/* 屏幕拾色器 8× 放大镜浮层（idle 悬停显示，方向键微调，C 复制 HEX） */}
        {stage() === "idle" && colorSample() && colorSample()!.ok ? (() => {
          const T = getTheme();
          const cs = colorSample()!;
          const ptr = colorPointerPos();
          const safe = safeVp();
          const hudW = 148;
          const hudH = 146;
          const left = ptr.x + 22 + hudW <= safe.x + safe.w ? ptr.x + 22 : Math.max(safe.x + 8, ptr.x - hudW - 18);
          const top = ptr.y + 22 + hudH <= safe.y + safe.h ? ptr.y + 22 : Math.max(safe.y + 56, ptr.y - hudH - 18);
          return (
            <View
              style={{
                position: "absolute",
                left,
                top,
                width: hudW,
                backgroundColor: T.glassToolbar,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: T.borderActiveViolet,
                padding: 8,
                gap: 6,
                pointerEvents: "none",
                boxShadow: [{ x: 0, y: 8, blur: 22, color: "rgba(0, 0, 0, 0.55)" }],
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Image
                  src={cs.loupeUrl}
                  style={{
                    width: 64,
                    height: 64,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: T.borderCard,
                  }}
                />
                <View style={{ flex: 1, gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <View
                      style={{
                        width: 12,
                        height: 12,
                        borderRadius: 3,
                        backgroundColor: cs.hex,
                        borderWidth: 1,
                        borderColor: T.borderCard,
                      }}
                    />
                    <Text style={{ color: T.textPrimary, fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                      {cs.hex}
                    </Text>
                  </View>
                  <Text style={{ color: T.textSecondary, fontSize: 9.5, fontVariant: ["tabular-nums"] }}>
                    {`${cs.r}, ${cs.g}, ${cs.b}`}
                  </Text>
                  <Text style={{ color: T.textSecondary, fontSize: 9.5, fontVariant: ["tabular-nums"] }}>
                    {`${cs.x}, ${cs.y}`}
                  </Text>
                </View>
              </View>
              <Text style={{ color: T.violetTint, fontSize: 9.5 }}>
                C 复制HEX · ⇧C RGB · ↑↓←→微调
              </Text>
            </View>
          );
        })() : null}
      </View>

      {/* Snipaste 一体化就地浮动工具栏（兄弟节点，不包外层 IIFE，避免 barLayout/selRect 变化撕毁重建并破坏 onLayout 实测） */}
      {showToolbar() ? (
        <>
          <View
            onLayout={(e) => {
              const next = e.bounds.size;
              if (next.width <= 0 || next.height <= 0) return;
              const prev = toolbarMeasuredSize();
              if (next.width !== prev.width || next.height !== prev.height) {
                toolbarMeasuredSize.set({ width: next.width, height: next.height });
                logOverlayBarLayout({ width: next.width, height: next.height });
              }
            }}
            style={{
              position: "absolute",
              left: barLayout().mainLeft,
              top: barLayout().mainTop,
              minHeight: 40,
              maxWidth: Math.max(0, safeVp().w - 16),
              backgroundColor: getTheme().glassToolbar,
              borderRadius: 10,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: getTheme().borderHairline,
              paddingLeft: 6,
              paddingRight: 6,
              paddingTop: 5,
              paddingBottom: 5,
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 4,
              boxShadow: [{ x: 0, y: 10, blur: 28, color: "rgba(0, 0, 0, 0.55)" }],
            }}
          >
            {/* 核心标注工具（7 个常用图标）+ 折叠入口（更多标注） */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              {CORE_TOOL_ITEMS.map((item) => {
                const isSelected = () => activeTool() === item.id;
                return (
                  <Button
                    onPress={() => handleToggleTool(item.id)}
                    tooltip={pixTooltip(item.label)}
                    accessibilityLabel={item.label}
                    hoverStyle={{ backgroundColor: isSelected() ? getTheme().accentSoftBg : getTheme().ghostHover }}
                    activeStyle={{ transform: [{ scale: 0.94 }] }}
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 7,
                      backgroundColor: isSelected() ? getTheme().accentSoftBg : "transparent",
                      borderWidth: isSelected() ? 1 : 0,
                      borderColor: isSelected() ? getTheme().borderActiveViolet : "transparent",
                      alignItems: "center",
                      justifyContent: "center",
                      ...BTN_TRANSITION,
                    }}
                  >
                    <Image
                      src={item.icon}
                      style={{ width: 15, height: 15, tintColor: isSelected() ? getTheme().violetTint : getTheme().textIcon }}
                    />
                  </Button>
                );
              })}
              <Button
                onPress={handleToggleMoreTools}
                tooltip={pixTooltip("更多标注（序号 / 模糊 / 折线 / 消除 / 水印）")}
                accessibilityLabel="更多标注"
                hoverStyle={{ backgroundColor: moreToolsOpen() || isMoreTool(activeTool()) ? getTheme().accentSoftBg : getTheme().ghostHover }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 7,
                  backgroundColor: moreToolsOpen() || isMoreTool(activeTool()) ? getTheme().accentSoftBg : "transparent",
                  borderWidth: moreToolsOpen() || isMoreTool(activeTool()) ? 1 : 0,
                  borderColor: moreToolsOpen() || isMoreTool(activeTool()) ? getTheme().borderActiveViolet : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                  ...BTN_TRANSITION,
                }}
              >
                <Text
                  style={{
                    color: moreToolsOpen() || isMoreTool(activeTool()) ? getTheme().violetTint : getTheme().textIcon,
                    fontSize: 14,
                    fontWeight: "700",
                  }}
                >
                  ⋯
                </Text>
              </Button>
            </View>

            <View style={{ width: 1, height: 18, backgroundColor: getTheme().borderDivider, marginLeft: 2, marginRight: 2 }} />

            <Button
              onPress={handleUndo}
              disabled={undoDepth() === 0}
              tooltip={pixTooltip(undoDepth() > 0 ? `撤销 (${undoDepth()})` : "撤销")}
              accessibilityLabel="撤销"
              hoverStyle={{ backgroundColor: getTheme().ghostHover }}
              activeStyle={{ transform: [{ scale: 0.94 }] }}
              disabledStyle={{ opacity: 0.32 }}
              style={{
                width: 30,
                height: 30,
                borderRadius: 7,
                backgroundColor: "transparent",
                alignItems: "center",
                justifyContent: "center",
                ...BTN_TRANSITION,
              }}
            >
              <Image src={undoIcon} style={{ width: 15, height: 15, tintColor: getTheme().textIcon }} />
            </Button>

            <View style={{ width: 1, height: 18, backgroundColor: getTheme().borderDivider, marginLeft: 2, marginRight: 2 }} />

            {/* 扩展采集：OCR / 录屏 / 长截图 */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Button
                onPress={handleOverlayOcr}
                tooltip={pixTooltip("离线 OCR 识别文字")}
                accessibilityLabel="OCR识字"
                hoverStyle={{ backgroundColor: getTheme().accentSoftBg }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  height: 28,
                  paddingLeft: 8,
                  paddingRight: 9,
                  borderRadius: 7,
                  backgroundColor: getTheme().accentSoft,
                  borderWidth: 1,
                  borderColor: getTheme().borderViolet,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  ...BTN_TRANSITION,
                }}
              >
                <Image src={scanIcon} style={{ width: 13, height: 13, tintColor: getTheme().violetTint }} />
                <Text style={{ color: getTheme().violetTint, fontSize: 11.5, fontWeight: "600" }}>OCR</Text>
              </Button>

              <Button
                onPress={handleOverlayRecord}
                tooltip={pixTooltip("录制当前选区为 MP4")}
                accessibilityLabel="录制选区"
                hoverStyle={{ backgroundColor: getTheme().dangerHover }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  height: 28,
                  paddingLeft: 8,
                  paddingRight: 9,
                  borderRadius: 7,
                  backgroundColor: getTheme().dangerHoverBg,
                  borderWidth: 1,
                  borderColor: getTheme().dangerHover,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  ...BTN_TRANSITION,
                }}
              >
                <View
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: 999,
                    backgroundColor: getTheme().dangerHover,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <View style={{ width: 6, height: 6, borderRadius: 999, backgroundColor: getTheme().dangerText }} />
                </View>
                <Text style={{ color: getTheme().dangerText, fontSize: 11.5, fontWeight: "600" }}>录屏</Text>
              </Button>

              <Button
                onPress={handleOverlayScroll}
                tooltip={pixTooltip("沿选区滚动采集长截图（纵/横）")}
                accessibilityLabel="滚动长截图"
                hoverStyle={{ backgroundColor: "rgba(52, 211, 153, 0.22)" }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  height: 28,
                  paddingLeft: 8,
                  paddingRight: 9,
                  borderRadius: 7,
                  backgroundColor: "rgba(52, 211, 153, 0.12)",
                  borderWidth: 1,
                  borderColor: "rgba(52, 211, 153, 0.30)",
                  alignItems: "center",
                  justifyContent: "center",
                  ...BTN_TRANSITION,
                }}
              >
                <Text style={{ color: getTheme().successText, fontSize: 11.5, fontWeight: "600" }}>长截图</Text>
              </Button>
            </View>

            {/* 贴图 / 保存 / 关闭 */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              <Button
                onPress={handleOverlayPin}
                tooltip={pixTooltip("贴图到桌面")}
                accessibilityLabel="贴图"
                hoverStyle={{ backgroundColor: getTheme().ghostHover }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 7,
                  backgroundColor: "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                  ...BTN_TRANSITION,
                }}
              >
                <Image src={pinIcon} style={{ width: 15, height: 15, tintColor: getTheme().textIcon }} />
              </Button>

              <Button
                onPress={handleOverlaySave}
                tooltip={pixTooltip("保存 PNG")}
                accessibilityLabel="保存"
                hoverStyle={{ backgroundColor: getTheme().ghostHover }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 7,
                  backgroundColor: "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                  ...BTN_TRANSITION,
                }}
              >
                <Image src={saveIcon} style={{ width: 15, height: 15, tintColor: getTheme().textIcon }} />
              </Button>

              <Button
                onPress={handleCancelRegion}
                tooltip={pixTooltip("关闭 (ESC)")}
                accessibilityLabel="关闭"
                hoverStyle={{ backgroundColor: "rgba(244, 63, 94, 0.18)" }}
                activeStyle={{ transform: [{ scale: 0.94 }] }}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 7,
                  backgroundColor: "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                  ...BTN_TRANSITION,
                }}
              >
                <Image src={closeIcon} style={{ width: 12, height: 12, tintColor: getTheme().textSecondary }} />
              </Button>
            </View>

            <View style={{ width: 1, height: 18, backgroundColor: getTheme().borderDivider, marginLeft: 2, marginRight: 2 }} />

            {/* 隔离主动作：复制 */}
            <Button
              onPress={handleOverlayCopy}
              tooltip={pixTooltip("复制到剪贴板并完成")}
              accessibilityLabel="复制并完成"
              hoverStyle={{ backgroundColor: getTheme().accentHover }}
              activeStyle={{ backgroundColor: getTheme().accentActive, transform: [{ scale: 0.95 }] }}
              style={{
                height: 28,
                borderRadius: 7,
                backgroundColor: getTheme().accentSolid,
                borderWidth: 1,
                borderColor: getTheme().borderViolet,
                paddingLeft: 10,
                paddingRight: 11,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                ...BTN_TRANSITION,
              }}
            >
              <Image src={copyIcon} style={{ width: 13, height: 13, tintColor: getTheme().textOnAccent }} />
              <Text style={{ color: getTheme().textOnAccent, fontSize: 11.5, fontWeight: "600" }}>复制</Text>
            </Button>
          </View>

          {/* 离线 OCR 原文热区（叠加在截图选区上，点击可选中行并按阅读顺序复制） */}
          {overlayOcrOverlayVisible() && overlayOcrBlocks().length > 0 ? (
            <OcrTextOverlay
              visible={overlayOcrOverlayVisible()}
              blocks={overlayOcrBlocks()}
              imageWidth={overlayOcrImageSize().width}
              imageHeight={overlayOcrImageSize().height}
              displayRect={{
                left: r().x,
                top: r().y,
                width: r().w,
                height: r().h,
              }}
              selectedIndices={overlayOcrSelectedBoxes()}
              onToggleIndex={toggleOverlayOcrBoxSelection}
            />
          ) : null}

          {/* 离线 OCR 浮层卡片（与图像查看器共用 OcrResultPanel，功能完全一致） */}
          {overlayOcrBusy() || overlayOcrText() !== null ? (
            <OcrResultPanel
              busy={overlayOcrBusy()}
              stage={overlayOcrStage()}
              progressDone={overlayOcrProgress().done}
              progressTotal={overlayOcrProgress().total}
              elapsedMs={overlayOcrMs()}
              cached={false}
              error={overlayOcrError()}
              text={overlayOcrText() ?? ""}
              markdown={overlayOcrMarkdown()}
              view={overlayOcrView()}
              onViewChange={(mode) => overlayOcrView.set(mode)}
              blocks={overlayOcrBlocks()}
              layout={overlayOcrLayout()}
              figures={overlayOcrFigures()}
              overlayVisible={overlayOcrOverlayVisible()}
              onToggleOverlay={() => overlayOcrOverlayVisible.update((v) => !v)}
              selectedIndices={overlayOcrSelectedBoxes()}
              onClearSelection={() => overlayOcrSelectedBoxes.set([])}
              onSelectAll={() => overlayOcrSelectedBoxes.set(overlayOcrBlocks().map((_, i) => i))}
              onCopy={() => handleCopyOverlayOcr(false)}
              onCopyAndFinish={() => handleCopyOverlayOcr(true)}
              onRerun={handleOverlayOcr}
              onClose={() => clearOverlayOcrState()}
              style={(() => {
                const ocrBox = computeOverlayOcrPanelRect(r(), safeVp());
                return {
                  position: "absolute",
                  left: ocrBox.left,
                  top: ocrBox.top,
                  width: ocrBox.width,
                  maxHeight: ocrBox.maxHeight,
                  backgroundColor: getTheme().glassToolbar,
                  borderColor: getTheme().borderActiveViolet,
                };
              })()}
              scrollMaxHeight={Math.max(110, Math.min(200, safeVp().h - 240))}
            />
          ) : null}

          {/* 渐进式二级浮条（展开“更多标注”或选中任意标注工具后出现） */}
          {showSubBar() ? (
            <View
              onLayout={(e) => {
                const next = e.bounds.size;
                if (next.width <= 0 || next.height <= 0) return;
                const prev = subBarSize();
                if (next.width !== prev.width || next.height !== prev.height) {
                  subBarSize.set({ width: next.width, height: next.height });
                  // 实测值会改变二级条落点：补一次打点，日志才是真正渲染出来的布局。
                  logOverlayBarLayout(effectiveMainBarSize());
                }
              }}
              style={{
                position: "absolute",
                left: barLayout().subLeft,
                top: barLayout().subTop,
                minHeight: 34,
                maxWidth: Math.max(0, safeVp().w - 16),
                backgroundColor: getTheme().glassSubBar,
                borderRadius: 8,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: getTheme().borderHairline,
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 4,
                paddingBottom: 4,
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 6,
                boxShadow: [{ x: 0, y: 6, blur: 16, color: "rgba(0, 0, 0, 0.42)" }],
              }}
            >
              {moreToolsOpen() ? (
                <>
                  {MORE_TOOL_ITEMS.map((item) => {
                    const isSelected = () => activeTool() === item.id;
                    return (
                      <Button
                        onPress={() => handleToggleTool(item.id)}
                        tooltip={pixTooltip(item.label)}
                        accessibilityLabel={item.label}
                        hoverStyle={{ backgroundColor: isSelected() ? getTheme().accentSoftBg : getTheme().ghostHover }}
                        activeStyle={{ transform: [{ scale: 0.94 }] }}
                        style={{
                          height: 24,
                          paddingLeft: 7,
                          paddingRight: 7,
                          borderRadius: 5,
                          backgroundColor: isSelected() ? getTheme().accentSoftBg : "transparent",
                          borderWidth: isSelected() ? 1 : 0,
                          borderColor: isSelected() ? getTheme().borderActiveViolet : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                          ...BTN_TRANSITION,
                        }}
                      >
                        <Text
                          style={{
                            color: isSelected() ? getTheme().violetTint : getTheme().textPrimary,
                            fontSize: 11,
                            fontWeight: isSelected() ? "600" : "500",
                          }}
                        >
                          {item.label}
                        </Text>
                      </Button>
                    );
                  })}
                  {activeTool() !== "none" ? (
                    <View style={{ width: 1, height: 15, backgroundColor: getTheme().borderDivider }} />
                  ) : null}
                </>
              ) : null}

              {activeTool() !== "none" ? (
                <>
                  {activeTool() !== "text" && activeTool() !== "step" && activeTool() !== "inpaint" && activeTool() !== "watermark" ? (
                    <>
                      {THICKNESS_DOTS.map((opt) => {
                        const isSelected = () => activeThickness() === opt.value;
                        return (
                          <Button
                            onPress={() => setAnnotationThickness(opt.value)}
                            tooltip={pixTooltip(`粗细: ${opt.label}`)}
                            hoverStyle={{ backgroundColor: getTheme().ghostHover }}
                            style={{
                              width: 22,
                              height: 22,
                              borderRadius: 5,
                              backgroundColor: isSelected() ? getTheme().accentSoftBg : "transparent",
                              borderWidth: isSelected() ? 1 : 0,
                              borderColor: isSelected() ? getTheme().borderActiveViolet : "transparent",
                              alignItems: "center",
                              justifyContent: "center",
                              ...BTN_TRANSITION,
                            }}
                          >
                            <View
                              style={{
                                width: opt.dotSize,
                                height: opt.dotSize,
                                borderRadius: 999,
                                backgroundColor: isSelected() ? getTheme().violetTint : getTheme().textSecondary,
                              }}
                            />
                          </Button>
                        );
                      })}

                      <View style={{ width: 1, height: 15, backgroundColor: getTheme().borderDivider }} />
                    </>
                  ) : null}

                  {COLOR_SWATCHES.map((hex) => {
                    const isSelected = () => activeColor() === hex;
                    return (
                      <Button
                        onPress={() => setAnnotationColor(hex)}
                        hoverStyle={{ transform: [{ scale: 1.12 }] }}
                        style={{
                          width: 15,
                          height: 15,
                          borderRadius: 999,
                          backgroundColor: hex,
                          borderWidth: isSelected() ? 2 : 1,
                          borderColor: isSelected() ? getTheme().accentSolid : getTheme().borderHairline,
                          ...BTN_TRANSITION,
                        }}
                      />
                    );
                  })}

                  {activeTool() === "polyline" ? (
                    <>
                      <View style={{ width: 1, height: 15, backgroundColor: getTheme().borderDivider }} />
                      <Text style={{ color: getTheme().textSecondary, fontSize: 10.5 }}>
                        {`顶点 ${polylinePoints().length}`}
                      </Text>
                      <Button
                        onPress={commitPolyline}
                        disabled={polylinePoints().length < 2}
                        hoverStyle={{ backgroundColor: getTheme().accentHover }}
                        style={{
                          height: 22,
                          paddingLeft: 8,
                          paddingRight: 8,
                          borderRadius: 5,
                          backgroundColor: polylinePoints().length >= 2 ? getTheme().accentSolid : getTheme().bgSubtle,
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: getTheme().textOnAccent, fontSize: 10.5, fontWeight: "600" }}>完成折线</Text>
                      </Button>
                    </>
                  ) : null}

                  {activeTool() === "watermark" ? (
                    <>
                      <View style={{ width: 1, height: 15, backgroundColor: getTheme().borderDivider }} />
                      <Input
                        autoCorrect={false}
                        value={watermarkText()}
                        placeholder="输入平铺水印文字"
                        onChange={(e) => watermarkText.set(e.value)}
                        style={{
                          width: 136,
                          height: 24,
                          backgroundColor: getTheme().bgWell,
                          borderRadius: 5,
                          borderWidth: 1,
                          borderColor: getTheme().borderHairline,
                          paddingLeft: 7,
                          paddingRight: 7,
                          fontSize: 11,
                          color: getTheme().textPrimary,
                        }}
                      />
                      <Button
                        onPress={applyWatermarkNow}
                        hoverStyle={{ backgroundColor: getTheme().accentHover }}
                        style={{
                          height: 24,
                          paddingLeft: 8,
                          paddingRight: 8,
                          borderRadius: 5,
                          backgroundColor: getTheme().accentSolid,
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: getTheme().textOnAccent, fontSize: 10.5, fontWeight: "600" }}>铺设水印</Text>
                      </Button>
                    </>
                  ) : null}

                  {activeTool() === "text" ? (
                    <>
                      <View style={{ width: 1, height: 15, backgroundColor: getTheme().borderDivider }} />
                      <Input
                        autoCorrect={false}
                        value={annotationText()}
                        placeholder="文字后点击选区放置"
                        onChange={(e) => annotationText.set(e.value)}
                        style={{
                          width: 145,
                          height: 24,
                          backgroundColor: getTheme().bgWell,
                          borderRadius: 5,
                          borderWidth: 1,
                          borderColor: getTheme().borderHairline,
                          paddingLeft: 7,
                          paddingRight: 7,
                          fontSize: 11,
                          color: getTheme().textPrimary,
                        }}
                      />
                      {[18, 26, 38].map((sz) => (
                        <Button
                          onPress={() => textFontSize.set(sz)}
                          hoverStyle={{ backgroundColor: getTheme().ghostHover }}
                          style={{
                            height: 22,
                            paddingLeft: 5,
                            paddingRight: 5,
                            borderRadius: 4,
                            backgroundColor: textFontSize() === sz ? getTheme().accentSoftBg : "transparent",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: getTheme().textPrimary, fontSize: 10, fontVariant: ["tabular-nums"] }}>
                            {`${sz}`}
                          </Text>
                        </Button>
                      ))}
                    </>
                  ) : null}
                </>
              ) : null}
            </View>
          ) : null}
        </>
      ) : null}

      {toastMessage() ? (() => {
        const T = getTheme();
        return (
        <View style={{ position: "absolute", bottom: 24, left: 0, right: 0, alignItems: "center", pointerEvents: "none" }}>
          <View
            style={{
              height: 30,
              paddingLeft: 14,
              paddingRight: 14,
              borderRadius: 999,
              backgroundColor: T.glassToolbar,
              borderWidth: 1,
              borderColor: T.borderActiveViolet,
              justifyContent: "center",
              boxShadow: [{ x: 0, y: 6, blur: 18, color: "rgba(0, 0, 0, 0.50)" }],
            }}
          >
            <Text style={{ color: T.textPrimary, fontSize: 11.5, fontWeight: "500" }}>{toastMessage()}</Text>
          </View>
        </View>
        );
      })() : null}
    </View>
  );
}

// 3. 桌面置顶贴图：与原截屏位置 1:1 衔接的无边框浮图 + 滚轮缩放窗口 + 双击关闭
let lastStickyTapTs = 0;
let lastStickyTapPos = { x: 0, y: 0 };
let stickyDragStart: {
  winX: number;
  winY: number;
  cursorX: number;
  cursorY: number;
  scale: number;
  lastSentX: number;
  lastSentY: number;
} | null = null;

function findDisplayScaleAtLogicalOrigin(x: number, y: number): number {
  if (!isAvailable) return 1;
  const list = displays();
  if (list.length === 0) return 1;
  const matched =
    list.find(
      (d) =>
        x >= d.bounds.origin.x - 40 &&
        x <= d.bounds.origin.x + d.bounds.size.width + 40 &&
        y >= d.bounds.origin.y - 40 &&
        y <= d.bounds.origin.y + d.bounds.size.height + 40,
    ) ??
    list.find((d) => d.primary) ??
    list[0];
  return matched?.scaleFactor || 1;
}

function applyStickyZoom(nextZoom: number) {
  const clamped = Math.round(clampNum(nextZoom, 0.25, 3.0) * 100) / 100;
  stickyZoom.set(clamped);
  const base = stickyBaseSize();
  const targetW = Math.max(80, Math.round(base.width * clamped));
  const targetH = Math.max(60, Math.round(base.height * clamped));
  if (isAvailable) {
    Window.get("sticky-note")?.setBounds({ size: { width: targetW, height: targetH } });
  }
}

function enterStickyCropMode() {
  if (pinWidth() <= 0 || pinHeight() <= 0) {
    showToast("暂无可裁剪图像");
    return;
  }
  stickyCropRect.set(null);
  stickyCropOrigin = null;
  stickyCropMode.set(true);
  stickyRootRef?.focus();
  if (isAvailable) {
    Window.get("sticky-note")?.set({ closeOnEscape: false });
  }
}

function exitStickyCropMode() {
  stickyCropMode.set(false);
  stickyCropRect.set(null);
  stickyCropOrigin = null;
  if (isAvailable) {
    Window.get("sticky-note")?.set({ closeOnEscape: true });
  }
}

function stickyCropLayoutSize(): { width: number; height: number } {
  const layout = stickyLayoutSize();
  if (layout.width > 4 && layout.height > 4) {
    return layout;
  }
  const bounds = isAvailable ? Window.get("sticky-note")?.state()?.bounds.size : undefined;
  if (bounds && bounds.width > 4 && bounds.height > 4) {
    return { width: Math.max(1, bounds.width - 2), height: Math.max(1, bounds.height - 2) };
  }
  return layout;
}

function makeStickyCropRect(origin: { x: number; y: number }, x: number, y: number): Rect {
  return {
    x: Math.min(origin.x, x),
    y: Math.min(origin.y, y),
    w: Math.abs(x - origin.x),
    h: Math.abs(y - origin.y),
  };
}

function applyStickyCropNow(rect: Rect | null) {
  const layout = stickyCropLayoutSize();
  const mapped = rect
    ? mapStickyCropToPixels(rect, layout.width, layout.height, pinWidth(), pinHeight())
    : null;
  if (!mapped) {
    PixWitCore.logViewerEvent(
      `sticky crop invalid rect=${JSON.stringify(rect)} layout=${layout.width}x${layout.height} img=${pinWidth()}x${pinHeight()}`,
    );
    showToast("裁剪区域过小，请重新框选");
    stickyCropRect.set(null);
    return;
  }
  const raw = PixWitCore.cropCurrentPin(mapped.x, mapped.y, mapped.width, mapped.height);
  const res = parseJson<PinCropResult>(raw, {
    ok: false,
    previewUrl: "",
    width: 0,
    height: 0,
    undoDepth: 0,
    elapsedMs: 0,
    message: "裁剪失败",
  });
  if (!res.ok || !res.previewUrl) {
    PixWitCore.logViewerEvent(
      `sticky crop failed rect=${JSON.stringify(rect)} layout=${layout.width}x${layout.height} img=${pinWidth()}x${pinHeight()} mapped=${mapped.x},${mapped.y},${mapped.width}x${mapped.height} raw=${raw.slice(0, 240)}`,
    );
    showToast(res.message || "裁剪失败");
    stickyCropRect.set(null);
    return;
  }
  const oldW = pinWidth();
  const oldH = pinHeight();
  const win = isAvailable ? Window.get("sticky-note") : null;
  const curSize = win?.state()?.bounds.size ?? {
    width: Math.round(stickyBaseSize().width * stickyZoom()),
    height: Math.round(stickyBaseSize().height * stickyZoom()),
  };
  pinPreviewUrl.set(res.previewUrl);
  pinWidth.set(res.width);
  pinHeight.set(res.height);
  undoDepth.set(res.undoDepth);
  const nextSize = computeCroppedStickySize(curSize.width, curSize.height, oldW, oldH, res.width, res.height);
  const zoom = Math.max(0.25, stickyZoom());
  stickyBaseSize.set({
    width: Math.max(80, Math.round(nextSize.width / zoom)),
    height: Math.max(60, Math.round(nextSize.height / zoom)),
  });
  if (win) {
    win.setBounds({ size: { width: nextSize.width, height: nextSize.height } });
    const nextRatio = res.width > 0 && res.height > 0 ? Number((res.width / res.height).toFixed(4)) : null;
    win.set({ aspectRatio: nextRatio });
  }
  exitStickyCropMode();
  showToast(res.message || "已裁剪");
}

function StickyNoteView() {
  const cycleOpacity = () => {
    const cur = stickyOpacity();
    if (cur > 0.9) stickyOpacity.set(0.85);
    else if (cur > 0.7) stickyOpacity.set(0.65);
    else stickyOpacity.set(1.0);
  };

  const stickyPan = PanResponder.create({
    onStartShouldSetPanResponder: () => !stickyCropMode(),
    onMoveShouldSetPanResponder: () => !stickyCropMode(),
    onPanResponderGrant: (e) => {
      if (stickyCropMode()) return;
      const now = Date.now();
      const dist = Math.hypot(e.locationX - lastStickyTapPos.x, e.locationY - lastStickyTapPos.y);
      if (now - lastStickyTapTs <= 320 && dist <= 12) {
        lastStickyTapTs = 0;
        stickyDragStart = null;
        if (isAvailable) {
          Window.get("sticky-note")?.close();
        }
        return;
      }
      lastStickyTapTs = now;
      lastStickyTapPos = { x: e.locationX, y: e.locationY };
      if (!isAvailable) return;
      const win = Window.get("sticky-note");
      const origin = win?.state()?.bounds.origin;
      if (!origin) return;
      const cursor = parseJson<{ x: number; y: number }>(PixWitCore.getCursorScreenPos(), { x: 0, y: 0 });
      const scale = findDisplayScaleAtLogicalOrigin(origin.x, origin.y);
      stickyDragStart = {
        winX: origin.x,
        winY: origin.y,
        cursorX: cursor.x,
        cursorY: cursor.y,
        scale,
        lastSentX: origin.x,
        lastSentY: origin.y,
      };
    },
    onPanResponderMove: () => {
      if (!stickyDragStart || !isAvailable) return;
      const win = Window.get("sticky-note");
      if (!win) return;
      const cur = parseJson<{ x: number; y: number }>(PixWitCore.getCursorScreenPos(), {
        x: stickyDragStart.cursorX,
        y: stickyDragStart.cursorY,
      });
      const next = computeStickyDragOrigin(
        { x: stickyDragStart.winX, y: stickyDragStart.winY },
        { x: stickyDragStart.cursorX, y: stickyDragStart.cursorY },
        cur,
        stickyDragStart.scale,
      );
      if (next.x !== stickyDragStart.lastSentX || next.y !== stickyDragStart.lastSentY) {
        stickyDragStart.lastSentX = next.x;
        stickyDragStart.lastSentY = next.y;
        win.setBounds({ origin: next });
      }
    },
    onPanResponderRelease: () => {
      stickyDragStart = null;
    },
    onPanResponderTerminate: () => {
      stickyDragStart = null;
    },
  });

  const cropPan = PanResponder.create({
    onStartShouldSetPanResponder: () => stickyCropMode(),
    onMoveShouldSetPanResponder: () => stickyCropMode(),
    onPanResponderGrant: (e) => {
      if (!stickyCropMode()) return;
      const lay = stickyCropLayoutSize();
      const x = clampNum(e.locationX, 0, Math.max(1, lay.width));
      const y = clampNum(e.locationY, 0, Math.max(1, lay.height));
      stickyCropOrigin = { x, y };
      stickyCropRect.set({ x, y, w: 0, h: 0 });
    },
    onPanResponderMove: (e) => {
      if (!stickyCropMode() || !stickyCropOrigin) return;
      const lay = stickyCropLayoutSize();
      const x = clampNum(e.locationX, 0, Math.max(1, lay.width));
      const y = clampNum(e.locationY, 0, Math.max(1, lay.height));
      stickyCropRect.set(makeStickyCropRect(stickyCropOrigin, x, y));
    },
    onPanResponderRelease: (e) => {
      if (!stickyCropMode()) return;
      const origin = stickyCropOrigin;
      stickyCropOrigin = null;
      let rect = stickyCropRect();
      if (origin) {
        const lay = stickyCropLayoutSize();
        const x = clampNum(e.locationX, 0, Math.max(1, lay.width));
        const y = clampNum(e.locationY, 0, Math.max(1, lay.height));
        rect = makeStickyCropRect(origin, x, y);
        stickyCropRect.set(rect);
      }
      applyStickyCropNow(rect);
    },
    onPanResponderTerminate: () => {
      stickyCropOrigin = null;
      stickyCropRect.set(null);
    },
  });

  return (
    <View
      ref={(node) => {
        stickyRootRef = node;
      }}
      focusable
      onKeyDown={(e) => {
        const mod = e.modifiers.control || e.modifiers.platform;
        if (mod && (e.key === "x" || e.key === "X")) {
          if (stickyCropMode()) {
            exitStickyCropMode();
          } else {
            enterStickyCropMode();
          }
          return;
        }
        if (e.key === "Escape" && stickyCropMode()) {
          exitStickyCropMode();
        }
      }}
      style={{ flex: 1 }}
    >
      {(() => {
        const T = getTheme();
        return (
          <View
            onMouseEnter={() => stickyHover.set(true)}
      onMouseLeave={() => stickyHover.set(false)}
      onWheel={(e) => {
        const step = e.delta.y < 0 ? 0.1 : -0.1;
        applyStickyZoom(stickyZoom() + step);
      }}
      style={{
        flex: 1,
        backgroundColor: T.canvasBacking,
        borderWidth: 1,
        borderColor: "rgba(167, 139, 250, 0.45)",
        borderRadius: 0,
        overflow: "hidden",
      }}
    >
      <View
        {...stickyPan.panHandlers}
        onContextMenu={(e) => {
          if (!isAvailable || stickyCropMode()) return;
          const items: Array<MenuItem | false> = [
            { label: tr("复制图片", "Copy image"), onSelect: handleStickyCopy },
            { label: tr("保存图片", "Save image"), onSelect: handleStickySave },
            { label: tr("局部裁剪 (Ctrl+X)", "Crop sticky (Ctrl+X)"), onSelect: enterStickyCropMode },
            { label: tr("切换透明度", "Cycle opacity"), onSelect: cycleOpacity },
            { label: tr("重置缩放 100%", "Reset zoom 100%"), onSelect: () => applyStickyZoom(1.0) },
            { type: "separator" },
            { label: tr("关闭贴图 (Esc)", "Close sticky (Esc)"), onSelect: () => Window.get("sticky-note")?.close() },
          ];
          void Menu.popup(items, e.pagePosition);
        }}
        onLayout={(e) => {
          const w = e.bounds.size.width;
          const h = e.bounds.size.height;
          const prev = stickyLayoutSize();
          if (prev.width !== w || prev.height !== h) {
            stickyLayoutSize.set({ width: w, height: h });
          }
        }}
        style={{ flex: 1, cursor: stickyCropMode() ? "crosshair" : "move", opacity: stickyOpacity() }}
      >
        {pinPreviewUrl() ? (
          <Image
            src={pinPreviewUrl()}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "fill",
            }}
          />
        ) : null}
      </View>

      {stickyCropMode() ? (
        <View
          {...cropPan.panHandlers}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            pointerEvents: "box-only",
            cursor: "crosshair",
          }}
        >
          {(() => {
            const cr = stickyCropRect();
            const lay = stickyCropLayoutSize();
            if (!cr || lay.width <= 0 || lay.height <= 0) {
              return (
                <View
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                    backgroundColor: "rgba(9, 9, 14, 0.32)",
                  }}
                />
              );
            }
            const mask = "rgba(9, 9, 14, 0.56)";
            const pixW = Math.max(1, Math.round((cr.w * pinWidth()) / Math.max(1, lay.width)));
            const pixH = Math.max(1, Math.round((cr.h * pinHeight()) / Math.max(1, lay.height)));
            const pillLeft = Math.max(0, Math.min(Math.round(cr.x), Math.max(0, lay.width - 124)));
            let pillTop = cr.y >= 26 ? Math.round(cr.y) - 24 : Math.round(cr.y + cr.h) + 4;
            if (pillTop + 20 > lay.height) {
              pillTop = Math.max(0, lay.height - 20);
            }
            return (
              <>
                <View style={{ position: "absolute", left: 0, top: 0, right: 0, height: Math.max(0, cr.y), backgroundColor: mask }} />
                <View style={{ position: "absolute", left: 0, top: cr.y + cr.h, right: 0, bottom: 0, backgroundColor: mask }} />
                <View style={{ position: "absolute", left: 0, top: cr.y, width: Math.max(0, cr.x), height: cr.h, backgroundColor: mask }} />
                <View style={{ position: "absolute", left: cr.x + cr.w, top: cr.y, right: 0, height: cr.h, backgroundColor: mask }} />
                <View
                  style={{
                    position: "absolute",
                    left: cr.x,
                    top: cr.y,
                    width: cr.w,
                    height: cr.h,
                    borderWidth: 1.5,
                    borderColor: T.violetTint,
                    backgroundColor: "rgba(0, 0, 0, 0.04)",
                    boxShadow: [{ x: 0, y: 0, blur: 6, color: T.borderActiveViolet }],
                  }}
                />
                {cr.w >= 24 && cr.h >= 16 ? (
                  <View
                    style={{
                      position: "absolute",
                      left: pillLeft,
                      top: pillTop,
                      height: 20,
                      paddingLeft: 7,
                      paddingRight: 7,
                      borderRadius: 5,
                      backgroundColor: T.glassToolbar,
                      borderWidth: 1,
                      borderColor: T.borderActiveViolet,
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: T.violetTint,
                        fontSize: 10,
                        fontWeight: "600",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {`${pixW} × ${pixH}`}
                    </Text>
                  </View>
                ) : null}
              </>
            );
          })()}
          <View style={{ position: "absolute", left: 6, right: 6, bottom: 6, alignItems: "center", pointerEvents: "none" }}>
            <View
              style={{
                height: 22,
                paddingLeft: 9,
                paddingRight: 9,
                borderRadius: 999,
                backgroundColor: T.glassToolbar,
                borderWidth: 1,
                borderColor: T.borderActiveViolet,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: T.violetTint, fontSize: 10 }}>拖拽框选裁剪区域 · Ctrl+X 取消</Text>
            </View>
          </View>
        </View>
      ) : null}

      {stickyHover() && !stickyCropMode() ? (
        <View style={{ position: "absolute", top: 6, left: 4, right: 4, alignItems: "center" }}>
          <View
            style={{
              height: 26,
              maxWidth: "100%",
              backgroundColor: T.glassToolbar,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: T.borderHairline,
              paddingLeft: 7,
              paddingRight: 5,
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              overflow: "hidden",
              boxShadow: [{ x: 0, y: 4, blur: 12, color: "rgba(0, 0, 0, 0.45)" }],
            }}
          >
            <Button
              onPress={() => applyStickyZoom(stickyZoom() - 0.25)}
              tooltip={pixTooltip("缩小 (也可使用滚轮)")}
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ width: 18, height: 18, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: T.textPrimary, fontSize: 12, fontWeight: "700" }}>-</Text>
            </Button>
            <Text style={{ color: T.textSecondary, fontSize: 10, fontVariant: ["tabular-nums"] }}>
              {`${Math.round(stickyZoom() * 100)}%`}
            </Text>
            <Button
              onPress={() => applyStickyZoom(stickyZoom() + 0.25)}
              tooltip={pixTooltip("放大 (也可使用滚轮)")}
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ width: 18, height: 18, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: T.textPrimary, fontSize: 12, fontWeight: "700" }}>+</Text>
            </Button>
            <Button
              onPress={cycleOpacity}
              tooltip={pixTooltip("切换透明度")}
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ paddingLeft: 5, paddingRight: 5, height: 18, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: T.violetTint, fontSize: 10 }}>{`透${Math.round(stickyOpacity() * 100)}%`}</Text>
            </Button>

            <Button
              onPress={() => {
                const res = parseJson<AnnotationResult>(PixWitCore.togglePinChromaKey(), {
                  ok: false,
                  previewUrl: "",
                  undoDepth: 0,
                  elapsedMs: 0,
                  message: "去底失败",
                });
                if (res.ok && res.previewUrl) {
                  pinPreviewUrl.set(res.previewUrl);
                }
                showToast(res.message);
              }}
              tooltip={pixTooltip("一键透明纯色背景 / 恢复")}
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ paddingLeft: 5, paddingRight: 5, height: 18, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Text style={{ color: T.textSecondary, fontSize: 10 }}>去底</Text>
            </Button>

            <Button
              onPress={() => {
                if (stickyCropMode()) {
                  exitStickyCropMode();
                } else {
                  enterStickyCropMode();
                }
              }}
              tooltip={pixTooltip("局部裁剪 (Ctrl+X)")}
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{
                paddingLeft: 5,
                paddingRight: 5,
                height: 18,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: stickyCropMode() ? T.accentSoftBg : "transparent",
              }}
            >
              <Text style={{ color: stickyCropMode() ? T.violetTint : T.textSecondary, fontSize: 10 }}>裁剪</Text>
            </Button>

            <View style={{ width: 1, height: 11, backgroundColor: T.borderDivider }} />

            <Button
              onPress={handleStickyCopy}
              tooltip={pixTooltip("复制")}
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ width: 20, height: 20, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Image src={copyIcon} style={{ width: 11, height: 11, tintColor: T.textIcon }} />
            </Button>
            <Button
              onPress={handleStickySave}
              tooltip={pixTooltip("保存")}
              hoverStyle={{ backgroundColor: T.ghostHover }}
              style={{ width: 20, height: 20, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Image src={saveIcon} style={{ width: 11, height: 11, tintColor: T.textIcon }} />
            </Button>
            <Button
              onPress={() => {
                if (isAvailable) Window.get("sticky-note")?.close();
              }}
              tooltip={pixTooltip("关闭贴图")}
              hoverStyle={{ backgroundColor: T.dangerHoverBg }}
              style={{ width: 20, height: 20, borderRadius: 999, alignItems: "center", justifyContent: "center" }}
            >
              <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: T.textSecondary }} />
            </Button>
          </View>
        </View>
      ) : null}

      {toastMessage() ? (
        <View style={{ position: "absolute", bottom: 8, left: 6, right: 6, alignItems: "center", pointerEvents: "none" }}>
          <View
            style={{
              height: 24,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 999,
              backgroundColor: T.glassToolbar,
              borderWidth: 1,
              borderColor: T.borderActiveViolet,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: T.textPrimary, fontSize: 10.5 }}>{toastMessage()}</Text>
          </View>
        </View>
      ) : null}
    </View>
        );
      })()}
    </View>
  );
}

// 4. 录屏控制悬浮胶囊（时间 + 采集/编码/音频标识 + 暂停 + 实时标注 + 停止）
function RecordingBarView() {
  const formatClock = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  };

  return (
    <View
      focusable
      onKeyDown={(e) => {
        if (e.key === "Escape" && recAnnotActive()) {
          exitRecordingAnnotation();
        }
      }}
      style={{ flex: 1 }}
    >
      {recFinalizeActive() && !recState().recording ? (
        <View
          desktop={{ windowDrag: true }}
          style={{
            flex: 1,
            backgroundColor: getTheme().glassToolbar,
            borderRadius: 999,
            borderWidth: 1,
            borderColor:
              recFinalizeStage().includes("失败") || recFinalizeStage().includes("未知")
                ? getTheme().borderHairline
                : getTheme().borderActiveViolet,
            paddingLeft: 14,
            paddingRight: 14,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 999,
              backgroundColor:
                recFinalizeStage().includes("失败") || recFinalizeStage().includes("未知")
                  ? "#F59E0B"
                  : getTheme().accentSolid,
            }}
          />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: getTheme().textPrimary, fontSize: 12, fontWeight: "600", numberOfLines: 1 }}>
              {recFinalizeStage() || tr("正在处理录屏…", "Finalizing recording...")}
            </Text>
            {recFinalizeMessage() ? (
              <Text style={{ color: getTheme().textMuted, fontSize: 10, numberOfLines: 1, textOverflow: "ellipsis" }}>
                {recFinalizeMessage()}
              </Text>
            ) : null}
          </View>
        </View>
      ) : (
        <View
          desktop={{ windowDrag: true }}
          style={{
            flex: 1,
            backgroundColor: getTheme().glassToolbar,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: recAnnotActive() ? getTheme().violetTint : getTheme().borderActiveViolet,
            paddingLeft: 12,
            paddingRight: 8,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 999,
                backgroundColor: recState().paused ? "#F59E0B" : "#F43F5E",
              }}
            />
            <Text style={{ color: getTheme().textPrimary, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {formatClock(recElapsedSec())}
            </Text>
            {formatRecordingMeta(recMeta().captureMode, recMeta().encoder, recMeta().audio) ? (
              <Text
                style={{
                  color: getTheme().textMuted,
                  fontSize: 10,
                  fontWeight: "500",
                  numberOfLines: 1,
                  textOverflow: "ellipsis",
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {formatRecordingMeta(recMeta().captureMode, recMeta().encoder, recMeta().audio)}
              </Text>
            ) : null}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            {recAnnotActive() ? (
              <>
                <Button
                  onPress={() => {
                    recAnnotStrokes.update((list) => list.slice(0, Math.max(0, list.length - 1)));
                    recAnnotRevision.update((n) => n + 1);
                  }}
                  hoverStyle={{ backgroundColor: getTheme().ghostHover }}
                  style={{
                    height: 26,
                    paddingLeft: 7,
                    paddingRight: 7,
                    borderRadius: 6,
                    backgroundColor: getTheme().ghostHover,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: getTheme().textPrimary, fontSize: 11 }}>{tr("撤销", "Undo")}</Text>
                </Button>
                <Button
                  onPress={() => {
                    recAnnotStrokes.set([]);
                    recCurrentStroke.set([]);
                    recAnnotRevision.update((n) => n + 1);
                  }}
                  hoverStyle={{ backgroundColor: getTheme().ghostHover }}
                  style={{
                    height: 26,
                    paddingLeft: 7,
                    paddingRight: 7,
                    borderRadius: 6,
                    backgroundColor: getTheme().ghostHover,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: getTheme().textPrimary, fontSize: 11 }}>{tr("清空", "Clear")}</Text>
                </Button>
              </>
            ) : null}

            <Button
              onPress={() => setRecordingAnnotationActive(!recAnnotActive())}
              tooltip={pixTooltip(tr("切换录制实时标注（本轮笔迹会进入视频）", "Toggle live annotation during recording (strokes are burned into the video)"))}
              hoverStyle={{ backgroundColor: recAnnotActive() ? getTheme().accentSoftBg : getTheme().ghostHover }}
              style={{
                height: 26,
                paddingLeft: 8,
                paddingRight: 8,
                borderRadius: 6,
                backgroundColor: recAnnotActive() ? getTheme().accentSoftBg : getTheme().ghostHover,
                borderWidth: recAnnotActive() ? 1 : 0,
                borderColor: recAnnotActive() ? getTheme().borderActiveViolet : "transparent",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color: recAnnotActive() ? getTheme().violetTint : getTheme().textPrimary,
                  fontSize: 11,
                  fontWeight: recAnnotActive() ? "600" : "400",
                }}
              >
                {recAnnotActive() ? tr("标注中", "Annotating") : tr("标注", "Annotate")}
              </Text>
            </Button>

            <Button
              onPress={() => {
                const res = parseJson<RecordStatusResult>(PixWitCore.togglePauseRecording(), {
                  ok: false,
                  recording: false,
                  paused: false,
                  elapsedSec: 0,
                  filePath: "",
                  message: "",
                });
                if (res.ok) {
                  applyRecPollState(res.recording, res.paused, res.elapsedSec);
                  applyRecStatusMeta(res);
                }
              }}
              hoverStyle={{ backgroundColor: getTheme().ghostHover }}
              style={{
                height: 26,
                paddingLeft: 8,
                paddingRight: 8,
                borderRadius: 6,
                backgroundColor: getTheme().ghostHover,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: getTheme().textPrimary, fontSize: 11 }}>{recState().paused ? tr("继续", "Resume") : tr("暂停", "Pause")}</Text>
            </Button>

            <Button
              onPress={stopActiveRecording}
              hoverStyle={{ backgroundColor: "#E11D48" }}
              style={{
                height: 26,
                paddingLeft: 10,
                paddingRight: 10,
                borderRadius: 6,
                backgroundColor: "#F43F5E",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>{tr("停止", "Stop")}</Text>
            </Button>
          </View>
        </View>
      )}
    </View>
  );
}

// 4a. 录制红框闪烁层（位于录制选区外侧 5px，点击完全穿透，不污染视频画面；持久化节点原地改色）
function RecordingFrameOverlay() {
  return (
    <View style={{ flex: 1, pointerEvents: "none" }}>
      <View
        style={{
          flex: 1,
          borderWidth: 3,
          borderRadius: 7,
          borderColor: `rgba(${recState().paused ? "245, 158, 11" : "244, 63, 94"}, ${recFrameBlinkOn() ? "0.98" : "0.26"})`,
          backgroundColor: "transparent",
          pointerEvents: "none",
        }}
      />
    </View>
  );
}

// 4b. 录制实时标注层（默认穿透；开启标注模式后捕获指针，笔迹随屏幕合成进入视频）
function RecordingAnnotationOverlay() {
  const annotPan = PanResponder.create({
    onStartShouldSetPanResponder: () => recAnnotActive(),
    onMoveShouldSetPanResponder: () => recAnnotActive(),
    onPanResponderGrant: (e) => {
      if (!recAnnotActive()) return;
      recCurrentStroke.set([{ x: e.locationX, y: e.locationY }]);
      recAnnotRevision.update((n) => n + 1);
    },
    onPanResponderMove: (e) => {
      if (!recAnnotActive()) return;
      const pt = { x: e.locationX, y: e.locationY };
      recCurrentStroke.update((pts) => {
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
          return [...pts, pt];
        }
        return pts;
      });
      recAnnotRevision.update((n) => n + 1);
    },
    onPanResponderRelease: () => {
      if (!recAnnotActive()) return;
      const pts = recCurrentStroke();
      recCurrentStroke.set([]);
      if (pts.length > 0) {
        const stroke =
          pts.length === 1 ? [pts[0], { x: pts[0].x + 0.5, y: pts[0].y + 0.5 }] : pts;
        recAnnotStrokes.update((list) => [...list, stroke]);
      }
      recAnnotRevision.update((n) => n + 1);
    },
    onPanResponderTerminate: () => {
      recCurrentStroke.set([]);
      recAnnotRevision.update((n) => n + 1);
    },
  });

  return (
    <View
      {...annotPan.panHandlers}
      ref={(node) => {
        recAnnotViewRef = node;
      }}
      focusable
      onKeyDown={(e) => {
        if (e.key === "Escape" && recAnnotActive()) {
          exitRecordingAnnotation();
        }
      }}
      onAuxClick={(e) => {
        if (e.button === "right" && recAnnotActive()) {
          exitRecordingAnnotation();
        }
      }}
      style={{
        flex: 1,
        backgroundColor: "transparent",
        pointerEvents: recAnnotActive() ? "box-only" : "none",
      }}
    >
      <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, pointerEvents: "none" }}>
        <Canvas
          style={{ flex: 1 }}
          draw={(cx) => {
            void recAnnotRevision();
            const strokes = recAnnotStrokes();
            const current = recCurrentStroke();
            cx.clearRect(0, 0, 99999, 99999);
            cx.lineCap = "round";
            cx.lineJoin = "round";
            cx.lineWidth = 5;
            cx.strokeStyle = activeColor();
            const all = current.length > 0 ? [...strokes, current] : strokes;
            for (const pts of all) {
              if (pts.length === 0) continue;
              cx.beginPath();
              cx.moveTo(pts[0].x, pts[0].y);
              for (let i = 1; i < pts.length; i += 1) {
                cx.lineTo(pts[i].x, pts[i].y);
              }
              if (pts.length === 1) {
                cx.lineTo(pts[0].x + 0.5, pts[0].y + 0.5);
              }
              cx.stroke();
            }
          }}
        />
      </View>
      {recAnnotActive() ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 14,
            alignItems: "center",
            pointerEvents: "none",
          }}
        >
          <View
            style={{
              height: 24,
              paddingLeft: 10,
              paddingRight: 10,
              borderRadius: 999,
              backgroundColor: "rgba(8, 47, 73, 0.94)",
              borderWidth: 1,
              borderColor: "rgba(34, 211, 238, 0.7)",
              justifyContent: "center",
              boxShadow: [{ x: 0, y: 2, blur: 8, color: "rgba(0, 0, 0, 0.4)" }],
            }}
          >
            <Text style={{ color: "#CFFAFE", fontSize: 10.5, fontWeight: "600" }}>
              实时标注中 · 拖动绘制 · 右键或 Esc 退出
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

// 5a. 滚动长截图四角范围框（点击/滚轮完全穿透，位于截屏选区外侧 6px 不污染画面）
function ScrollFrameOverlay() {
  return (
    <View style={{ flex: 1, pointerEvents: "none" }}>
      {(() => {
        const T = getTheme();
        const arm = 22;
        const thick = 3;
        const accent = T.accentHover;
        return (
          <View
            style={{
              flex: 1,
              position: "relative",
              borderWidth: 1,
              borderColor: T.borderActiveViolet,
              borderRadius: 4,
              pointerEvents: "none",
            }}
          >
            {/* 左上 L 角 */}
            <View style={{ position: "absolute", left: 0, top: 0, width: arm, height: thick, backgroundColor: accent }} />
            <View style={{ position: "absolute", left: 0, top: 0, width: thick, height: arm, backgroundColor: accent }} />
            {/* 右上 L 角 */}
            <View style={{ position: "absolute", right: 0, top: 0, width: arm, height: thick, backgroundColor: accent }} />
            <View style={{ position: "absolute", right: 0, top: 0, width: thick, height: arm, backgroundColor: accent }} />
            {/* 左下 L 角 */}
            <View style={{ position: "absolute", left: 0, bottom: 0, width: arm, height: thick, backgroundColor: accent }} />
            <View style={{ position: "absolute", left: 0, bottom: 0, width: thick, height: arm, backgroundColor: accent }} />
            {/* 右下 L 角 */}
            <View style={{ position: "absolute", right: 0, bottom: 0, width: arm, height: thick, backgroundColor: accent }} />
            <View style={{ position: "absolute", right: 0, bottom: 0, width: thick, height: arm, backgroundColor: accent }} />
          </View>
        );
      })()}
    </View>
  );
}

// 5b. 滚动长截图控制条（后台自动监听手动滚屏 + 三重安全自动滚 + 实时拼接尺寸 + 完成贴图/复制）
function ScrollCaptureBarView() {
  let finishing = false;
  const completeAndOutput = (asSticky: boolean) => {
    if (finishing) return;
    finishing = true;
    stopScrollStatusPoller();
    // 立即关闭长截图框与悬浮条，消除点击“完成复制/贴图”时的界面卡顿体感
    closeScrollCaptureWindows(false);
    const res = parseJson<ScrollCaptureStatus>(PixWitCore.finishScrollCaptureMode(asSticky), {
      ok: false,
      active: false,
      autoRunning: false,
      direction: scrollState().direction,
      width: 0,
      height: 0,
      framesCount: 0,
      reachedEnd: true,
      previewUrl: "",
      message: "完成长截图失败",
    });
    if (!res.ok) {
      statusHint.set(res.message);
      showCapsule();
      return;
    }
    if (asSticky) {
      const displayScale = findDisplayScaleAtLogicalOrigin(0, 0);
      const disp = isAvailable ? displays().find((d) => d.primary) ?? displays()[0] : undefined;
      const maxW = Math.max(320, (disp?.visibleBounds.size.width ?? 1280) - 80);
      const maxH = Math.max(240, (disp?.visibleBounds.size.height ?? 720) - 80);
      const rawW = Math.max(80, Math.round(res.width / displayScale));
      const rawH = Math.max(60, Math.round(res.height / displayScale));
      const fitScale = Math.min(1, maxW / rawW, maxH / rawH);
      const sw = Math.max(100, Math.round(rawW * fitScale));
      const sh = Math.max(80, Math.round(rawH * fitScale));

      pinWidth.set(res.width);
      pinHeight.set(res.height);
      pinPreviewUrl.set(res.previewUrl);
      stickyBaseSize.set({ width: sw, height: sh });
      stickyZoom.set(1.0);
      stickyOpacity.set(1.0);
      stickyHover.set(false);
      stickyCropMode.set(false);
      stickyCropRect.set(null);
      stickyCropOrigin = null;
      if (isAvailable) {
        if (!openStickyNoteWindow(180, 100, sw, sh, "长截图贴图失败")) return;
      }
      statusHint.set(res.message);
    } else {
      statusHint.set(`已复制长截图 ${res.width}×${res.height}`);
      showCapsule();
    }
  };

  const isHoriz = () => scrollState().direction === "horizontal";
  const modeTag = () => {
    const st = scrollState();
    const h = st.direction === "horizontal";
    return st.autoRunning
      ? "自动滚中 · ESC停"
      : st.reachedEnd
        ? h
          ? "已到右边界"
          : "已到底部"
        : h
          ? "横向手动滚自动拼"
          : "纵向手动滚自动拼";
  };
  const selectDirection = (nextDir: "vertical" | "horizontal") => {
    const st = scrollState();
    if (st.direction === nextDir) return;
    const updated = parseJson<ScrollCaptureStatus>(
      PixWitCore.setScrollDirection(nextDir),
      { ...st, direction: nextDir },
    );
    scrollState.set(updated);
  };

  // 持久化节点原地更新（不包外层 IIFE），防止 150ms 状态轮询在点击瞬间销毁重建按钮导致吞掉第一次点击
  return (
    <View
      style={{ flex: 1 }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          if (scrollState().autoRunning) {
            toggleAutoScroll();
          } else {
            closeScrollCaptureWindows(true);
          }
        }
      }}
    >
      <View
        desktop={{ windowDrag: true }}
        style={{
          flex: 1,
          backgroundColor: getTheme().glassToolbar,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: scrollState().autoRunning ? "#F59E0B" : getTheme().borderActiveViolet,
          paddingLeft: 10,
          paddingRight: 10,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              height: 28,
              padding: 2,
              borderRadius: 7,
              backgroundColor: getTheme().bgWell,
              borderWidth: 1,
              borderColor: getTheme().borderHairline,
              gap: 2,
            }}
          >
            <Button
              onPress={() => selectDirection("vertical")}
              tooltip={pixTooltip("纵向长截图（上下滚动）")}
              accessibilityLabel="纵向长截图"
              hoverStyle={{ backgroundColor: !isHoriz() ? getTheme().accentSoftBg : getTheme().ghostHover }}
              style={{
                height: 22,
                paddingLeft: 7,
                paddingRight: 7,
                borderRadius: 5,
                backgroundColor: !isHoriz() ? getTheme().accentSoftBg : "transparent",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: !isHoriz() ? getTheme().violetTint : getTheme().textSecondary, fontSize: 11, fontWeight: !isHoriz() ? "600" : "400" }}>
                纵向
              </Text>
            </Button>
            <Button
              onPress={() => selectDirection("horizontal")}
              tooltip={pixTooltip("横向长截图（左右滚动 / Shift+滚轮）")}
              accessibilityLabel="横向长截图"
              hoverStyle={{ backgroundColor: isHoriz() ? getTheme().accentSoftBg : getTheme().ghostHover }}
              style={{
                height: 22,
                paddingLeft: 7,
                paddingRight: 7,
                borderRadius: 5,
                backgroundColor: isHoriz() ? getTheme().accentSoftBg : "transparent",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: isHoriz() ? getTheme().violetTint : getTheme().textSecondary, fontSize: 11, fontWeight: isHoriz() ? "600" : "400" }}>
                横向
              </Text>
            </Button>
          </View>
          <View style={{ flexDirection: "column", flex: 1, minWidth: 0, gap: 1 }}>
            <Text
              style={{ color: getTheme().textPrimary, fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] }}
            >
              {`${scrollState().width}×${scrollState().height} · ${scrollState().framesCount}帧`}
            </Text>
            <Text
              style={{ color: scrollState().autoRunning ? "#FCD34D" : getTheme().textMuted, fontSize: 10 }}
            >
              {modeTag()}
            </Text>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Button
            onPress={toggleAutoScroll}
            hoverStyle={{ backgroundColor: getTheme().ghostHover }}
            style={{
              height: 28,
              paddingLeft: 8,
              paddingRight: 8,
              borderRadius: 6,
              backgroundColor: scrollState().autoRunning ? "rgba(245, 158, 11, 0.28)" : getTheme().bgSubtle,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: scrollState().autoRunning ? "#FCD34D" : getTheme().textPrimary, fontSize: 11, fontWeight: scrollState().autoRunning ? "600" : "400" }}>
              {scrollState().autoRunning ? "停止滚" : "自动滚"}
            </Text>
          </Button>
          <Button
            onPress={() => stepScrollFrame(false)}
            hoverStyle={{ backgroundColor: getTheme().ghostHover }}
            style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, backgroundColor: getTheme().bgSubtle, justifyContent: "center" }}
          >
            <Text style={{ color: getTheme().textSecondary, fontSize: 11 }}>+1帧</Text>
          </Button>
          <Button
            onPress={() => completeAndOutput(true)}
            hoverStyle={{ backgroundColor: getTheme().ghostHover }}
            style={{ height: 28, paddingLeft: 8, paddingRight: 8, borderRadius: 6, backgroundColor: getTheme().accentSoftBg, justifyContent: "center" }}
          >
            <Text style={{ color: getTheme().textPrimary, fontSize: 11 }}>贴图</Text>
          </Button>
          <Button
            onPress={() => completeAndOutput(false)}
            hoverStyle={{ backgroundColor: getTheme().accentHover }}
            style={{ height: 28, paddingLeft: 9, paddingRight: 9, borderRadius: 6, backgroundColor: getTheme().accentSolid, justifyContent: "center" }}
          >
            <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>完成复制</Text>
          </Button>
          <Button
            onPress={() => {
              closeScrollCaptureWindows(true);
            }}
            hoverStyle={{ backgroundColor: getTheme().dangerHover }}
            style={{ height: 28, paddingLeft: 7, paddingRight: 7, borderRadius: 6, justifyContent: "center" }}
          >
            <Text style={{ color: getTheme().dangerText, fontSize: 11 }}>取消</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

mount(() => (
  <Window {...createMainCapsuleWindowOptions(getCapsuleDefaultPosition())}>
    {MainCapsuleView}
  </Window>
));
