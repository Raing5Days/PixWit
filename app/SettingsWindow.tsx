import { Image, Scroll, signal, Text, View, type ViewRef } from "nsh";
import type { JSX } from "nsh/jsx-runtime";
import { Button } from "nsh/base";
import { Application, isAvailable, Window } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

import closeIcon from "./assets/icons/close.svg";
import folderIcon from "./assets/icons/folder.svg";
import {
  activeCaptureShortcut,
  captureShortcutKeycaps,
  captureShortcutStatus,
  DEFAULT_CAPTURE_SHORTCUT,
  normalizeCaptureShortcut,
  setCaptureShortcutRecordingActive,
  setCaptureShortcutStatus,
  shortcutFromKeyEvent,
  validateCaptureShortcut,
} from "./captureShortcut";
import { openFolderPicker } from "./FolderPickerWindow";
import { activeLocale, normalizeLocale, t, tr, type AppLocale } from "./i18n";
import { classifyMediaPath } from "./mediaKinds";
import { resolveSettingsEscapeAction } from "./settingsWindowLogic";
import {
  activeThemeId,
  activeThemeMode,
  applyAppTheme,
  applyThemeMode,
  getTheme,
  normalizeThemeId,
  normalizeThemeMode,
  THEME_LIST,
  type ThemeMode,
} from "./theme";
import { appVersion, checkingUpdate, checkUpdate, updateError, updateStatus } from "./updates";

interface SettingsPayload {
  historyDir: string;
  effectiveHistoryDir: string;
  autoCopyOnCapture: boolean;
  recordFps: number;
  showFloatingCapsule: boolean;
  recordSystemAudio: boolean;
  recordMicAudio: boolean;
  themeId?: string;
  captureShortcut?: string;
  themeMode?: string;
  locale?: string;
}

interface SaveSettingsResult {
  ok: boolean;
  effectiveHistoryDir: string;
  recordFps: number;
  autoCopyOnCapture: boolean;
  showFloatingCapsule: boolean;
  recordSystemAudio: boolean;
  recordMicAudio: boolean;
  themeId?: string;
  captureShortcut?: string;
  themeMode?: string;
  locale?: string;
  message: string;
}

interface ExtAssocEntry {
  ext: string;
  registered: boolean;
  activeProgId: string;
  isSystemDefault: boolean;
  pointsToOtherPixwit?: boolean;
}

interface FileAssocStatus {
  ok: boolean;
  exePath: string;
  entries: ExtAssocEntry[];
  message: string;
}

interface RuntimeDiagnostics {
  ffmpegReady: boolean;
  ffprobeReady: boolean;
  ortReady: boolean;
  ocrModelsReady: boolean;
  vcRuntimeReady: boolean;
  missingItems: string[];
  exeDir: string;
  appDataDir: string;
  summary: string;
}

const runtimeDiag = signal<RuntimeDiagnostics | null>(null);

const assocDirty = signal<boolean>(false);
const settingsStatus = signal<string>("");

const launchAtLogin = signal<boolean>(false);
const historyDirInput = signal<string>("");
const effectiveHistoryDir = signal<string>("");
const autoCopyOnCapture = signal<boolean>(true);
const recordFps = signal<number>(30);
const showFloatingCapsule = signal<boolean>(true);
const recordSystemAudio = signal<boolean>(true);
const recordMicAudio = signal<boolean>(true);
const captureShortcutInput = signal<string>(DEFAULT_CAPTURE_SHORTCUT);
const shortcutRecording = signal<boolean>(false);
const shortcutHint = signal<string>("");
let settingsRootRef: ViewRef | null = null;

/** Focuses the mounted settings root, retrying briefly while a new window attaches. */
export function focusSettingsRoot(attempts = 4) {
  if (settingsRootRef) {
    settingsRootRef.focus();
    return;
  }
  if (attempts > 0) {
    setTimeout(() => focusSettingsRoot(attempts - 1), 20);
  }
}

const assocEntries = signal<ExtAssocEntry[]>([
  { ext: ".png", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".jpg", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".jpeg", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".webp", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".bmp", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".gif", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".ico", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".mp4", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".m4v", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".mkv", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".mov", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".avi", registered: false, activeProgId: "", isSystemDefault: false },
  { ext: ".webm", registered: false, activeProgId: "", isSystemDefault: false },
]);

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function readFileAssocStatus(): FileAssocStatus {
  return parseJson<FileAssocStatus>(PixWitCore.getFileAssociations(), {
    ok: false,
    exePath: "",
    entries: assocEntries(),
    message: "读取关联状态失败",
  });
}

function refreshAssocStatus(): FileAssocStatus {
  const status = readFileAssocStatus();
  if (status.entries.length > 0) {
    assocEntries.set(status.entries);
  }
  assocDirty.set(false);
  return status;
}

export function loadPreferences() {
  let systemLocale = "zh-CN";
  try {
    systemLocale = normalizeLocale(PixWitCore.getSystemLocale());
  } catch {}
  const payload = parseJson<SettingsPayload>(PixWitCore.getSettings(), {
    historyDir: "",
    effectiveHistoryDir: "",
    autoCopyOnCapture: true,
    recordFps: 30,
    showFloatingCapsule: true,
    recordSystemAudio: true,
    recordMicAudio: true,
    themeId: "violet",
    captureShortcut: DEFAULT_CAPTURE_SHORTCUT,
    themeMode: "dark",
    locale: systemLocale,
  });
  historyDirInput.set(payload.historyDir);
  effectiveHistoryDir.set(payload.effectiveHistoryDir);
  autoCopyOnCapture.set(payload.autoCopyOnCapture);
  recordFps.set(payload.recordFps);
  showFloatingCapsule.set(payload.showFloatingCapsule);
  recordSystemAudio.set(payload.recordSystemAudio !== false);
  recordMicAudio.set(payload.recordMicAudio !== false);
  const normalizedShortcut = normalizeCaptureShortcut(payload.captureShortcut);
  captureShortcutInput.set(normalizedShortcut);
  activeCaptureShortcut.set(normalizedShortcut);
  activeLocale.set(normalizeLocale(payload.locale));
  settingsStatus.set(t("settings.saved"));
  const mode = normalizeThemeMode(payload.themeMode);
  applyThemeMode(mode, { syncNative: false });
  applyAppTheme(normalizeThemeId(payload.themeId), { syncNative: true });
  shortcutRecording.set(false);
  setCaptureShortcutRecordingActive(false);
  shortcutHint.set("");
  setCaptureShortcutStatus(null);

  refreshAssocStatus();

  const diag = parseJson<RuntimeDiagnostics | null>(PixWitCore.getRuntimeDiagnostics(), null);
  runtimeDiag.set(diag);

  if (isAvailable) {
    void Application.launchAtLogin()
      .then((enabled) => launchAtLogin.set(enabled))
      .catch(() => {});
  }
}

export function getConfiguredRecordFps(): number {
  return recordFps();
}

export function getConfiguredRecordAudio(): { system: boolean; mic: boolean } {
  return { system: recordSystemAudio(), mic: recordMicAudio() };
}

export function isFloatingCapsuleEnabled(): boolean {
  return showFloatingCapsule();
}

function persistSettingsNow(hintText?: string) {
  const shortcutValidation = validateCaptureShortcut(captureShortcutInput());
  if (!shortcutValidation.ok) {
    const msg = shortcutValidation.error ?? tr("截图快捷键无效", "Invalid capture shortcut");
    shortcutHint.set(msg);
    settingsStatus.set(msg);
    setCaptureShortcutStatus({ kind: "error", message: msg });
    return;
  }
  if (shortcutValidation.shortcut !== captureShortcutInput()) {
    captureShortcutInput.set(shortcutValidation.shortcut);
  }
  const res = parseJson<SaveSettingsResult>(
    PixWitCore.saveSettings(
      JSON.stringify({
        historyDir: historyDirInput(),
        autoCopyOnCapture: autoCopyOnCapture(),
        recordFps: recordFps(),
        showFloatingCapsule: showFloatingCapsule(),
        recordSystemAudio: recordSystemAudio(),
        recordMicAudio: recordMicAudio(),
        themeId: activeThemeId(),
        captureShortcut: captureShortcutInput(),
        themeMode: activeThemeMode(),
        locale: activeLocale(),
      }),
    ),
    {
      ok: false,
      effectiveHistoryDir: effectiveHistoryDir(),
      recordFps: recordFps(),
      autoCopyOnCapture: autoCopyOnCapture(),
      showFloatingCapsule: showFloatingCapsule(),
      recordSystemAudio: recordSystemAudio(),
      recordMicAudio: recordMicAudio(),
      themeId: activeThemeId(),
      captureShortcut: captureShortcutInput(),
      themeMode: activeThemeMode(),
      locale: activeLocale(),
      message: tr("保存失败", "Save failed"),
    },
  );
  if (res.ok) {
    effectiveHistoryDir.set(res.effectiveHistoryDir);
    recordFps.set(res.recordFps);
    autoCopyOnCapture.set(res.autoCopyOnCapture);
    showFloatingCapsule.set(res.showFloatingCapsule);
    recordSystemAudio.set(res.recordSystemAudio !== false);
    recordMicAudio.set(res.recordMicAudio !== false);
    if (res.captureShortcut) {
      const applied = normalizeCaptureShortcut(res.captureShortcut);
      captureShortcutInput.set(applied);
      activeCaptureShortcut.set(applied);
    }
    if (res.themeMode) {
      applyThemeMode(normalizeThemeMode(res.themeMode), { syncNative: false });
    }
    if (res.themeId) {
      applyAppTheme(normalizeThemeId(res.themeId), { syncNative: true });
    }
    if (res.locale) activeLocale.set(normalizeLocale(res.locale));
    settingsStatus.set(hintText ?? res.message);
    if (res.captureShortcut && normalizeCaptureShortcut(res.captureShortcut) !== res.captureShortcut) {
      shortcutHint.set(tr(
        `快捷键已规范为 ${captureShortcutKeycaps(normalizeCaptureShortcut(res.captureShortcut)).join("+")}`,
        `Shortcut normalized to ${captureShortcutKeycaps(normalizeCaptureShortcut(res.captureShortcut)).join("+")}`,
      ));
    }
  } else {
    settingsStatus.set(res.message);
    const validation = validateCaptureShortcut(captureShortcutInput());
    if (!validation.ok) {
      shortcutHint.set(validation.error ?? res.message);
      setCaptureShortcutStatus({ kind: "error", message: validation.error ?? res.message });
    }
  }
}

/** Persists a fallback capture shortcut chosen by the main process after a
 * failed registration, keeping the stored preference in sync with runtime. */
export function persistCaptureShortcutValue(raw: string) {
  const normalized = normalizeCaptureShortcut(raw);
  captureShortcutInput.set(normalized);
  activeCaptureShortcut.set(normalized);
  persistSettingsNow();
}

async function handleToggleLaunchAtLogin() {
  if (!isAvailable) return;
  const next = !launchAtLogin();
  try {
    await Application.setLaunchAtLogin(next);
    launchAtLogin.set(next);
    settingsStatus.set(next ? tr("已开启开机自启动", "Launch at login enabled") : tr("已关闭开机自启动", "Launch at login disabled"));
  } catch {
    settingsStatus.set(tr("当前为开发运行态，正式打包安装后生效", "Unavailable in dev runtime; works in packaged builds"));
  }
}

let settingsBoundWindow: unknown = null;
let settingsCloseUnsubscribe: (() => void) | null = null;

function bindSettingsWindowLifecycle() {
  if (!isAvailable) return;
  const win = Window.get("settings-window");
  if (!win || settingsBoundWindow === win) return;
  settingsCloseUnsubscribe?.();
  settingsBoundWindow = win;
  settingsCloseUnsubscribe = win.on("close", () => {
    shortcutRecording.set(false);
    setCaptureShortcutRecordingActive(false);
    shortcutHint.set("");
    setCaptureShortcutStatus(null);
    settingsRootRef = null;
    settingsCloseUnsubscribe = null;
    settingsBoundWindow = null;
  });
}

function PillSwitch(props: { checked: () => boolean; label: string; onToggle: () => void }) {
  return (() => {
    const S = getTheme();
    const on = () => props.checked();
    return (
      <Button
        onPress={props.onToggle}
        accessibilityLabel={props.label}
        style={{
          width: 36,
          height: 20,
          borderRadius: 999,
          padding: 2,
          backgroundColor: on() ? S.accentSolid : S.trackOff,
          borderWidth: 1,
          borderColor: on() ? S.borderActiveViolet : S.borderHairline,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: on() ? "flex-end" : "flex-start",
        }}
      >
        <View
          style={{
            width: 14,
            height: 14,
            borderRadius: 999,
            backgroundColor: S.textOnAccent,
          }}
        />
      </Button>
    );
  })();
}

function SettingRow(props: { title: string; desc: string; right: JSX.Element }) {
  return (() => {
    const S = getTheme();
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: S.textPrimary, fontSize: 13, fontWeight: "500" }}>{props.title}</Text>
          <Text style={{ color: S.textSecondary, fontSize: 11.5, lineHeight: 16 }}>{props.desc}</Text>
        </View>
        {props.right}
      </View>
    );
  })();
}

/** Isolated reactive section so update checks never rebuild the full SettingsWindow or reset Scroll. */
function UpdateSection() {
  return (
    <View style={{ gap: 7 }}>
      {(() => {
        const S = getTheme();
        const checking = checkingUpdate();
        const version = appVersion();
        const status = updateStatus();
        const error = updateError();
        return (
          <View style={{ gap: 7 }}>
            <Text style={{ color: S.textSection, fontSize: 11, fontWeight: "600", letterSpacing: 0.4, paddingLeft: 4 }}>
              {t("settings.updates")}
            </Text>
            <View
              style={{
                backgroundColor: S.bgSurface,
                borderRadius: 11,
                borderCurve: "continuous",
                borderWidth: 1,
                borderColor: S.borderHairline,
                padding: 16,
                gap: 10,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: S.textPrimary, fontSize: 13, fontWeight: "500" }}>{t("settings.updates.title")}</Text>
                  <Text style={{ color: S.textSecondary, fontSize: 11.5, lineHeight: 16 }}>
                    {t("settings.updates.desc")}
                  </Text>
                </View>
                <Text testID="update-version" style={{ color: S.textSecondary, fontSize: 11.5 }}>
                  {version ? `v${version}` : t("settings.updates.fallbackVersion")}
                </Text>
              </View>

              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Button
                  testID="settings-check-update"
                  disabled={checking}
                  onPress={() => {
                    void checkUpdate();
                  }}
                  hoverStyle={{ backgroundColor: checking ? S.bgSubtle : S.accentHover }}
                  activeStyle={{ backgroundColor: checking ? S.bgSubtle : S.accentActive }}
                  style={{
                    flex: 1,
                    height: 32,
                    borderRadius: 7,
                    backgroundColor: checking ? S.bgSubtle : S.accentSolid,
                    borderWidth: checking ? 1 : 0,
                    borderColor: S.borderHairline,
                    justifyContent: "center",
                    alignItems: "center",
                  }}
                >
                  <Text
                    style={{
                      color: checking ? S.textSecondary : S.textOnAccent,
                      fontSize: 12,
                      fontWeight: "600",
                    }}
                  >
                    {checking ? t("settings.updates.checking") : t("settings.updates.check")}
                  </Text>
                </Button>
              </View>

              {!!status && (
                <View
                  testID="update-status"
                  style={{
                    paddingLeft: 10,
                    paddingRight: 10,
                    paddingTop: 7,
                    paddingBottom: 7,
                    borderRadius: 7,
                    backgroundColor: S.bgWell,
                    borderWidth: 1,
                    borderColor: S.borderHairline,
                  }}
                >
                  <Text style={{ color: S.textPrimary, fontSize: 11.5, lineHeight: 16 }}>{status}</Text>
                </View>
              )}

              {!!error && (
                <View
                  testID="update-error"
                  style={{
                    paddingLeft: 10,
                    paddingRight: 10,
                    paddingTop: 7,
                    paddingBottom: 7,
                    borderRadius: 7,
                    backgroundColor: S.dangerHoverBg,
                  }}
                >
                  <Text role="alert" style={{ color: S.dangerText, fontSize: 11.5, lineHeight: 16 }}>
                    {error}
                  </Text>
                </View>
              )}
            </View>
          </View>
        );
      })()}
    </View>
  );
}

export function SettingsWindow() {
  bindSettingsWindowLifecycle();
  return (
    <View style={{ flex: 1 }}>
      {(() => {
        const S = getTheme();
        return (
          <View
      ref={(node) => {
        settingsRootRef = node;
      }}
      focusable
      captureKeys={["escape"]}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          if (resolveSettingsEscapeAction(shortcutRecording()) === "cancel-recording") {
            shortcutRecording.set(false);
            setCaptureShortcutRecordingActive(false);
            shortcutHint.set("");
            setCaptureShortcutStatus({ kind: "info", message: tr("已取消录制，保留当前快捷键", "Recording cancelled; current shortcut kept") });
          } else if (isAvailable) {
            Window.get("settings-window")?.close();
          }
          return;
        }
        if (!shortcutRecording()) return;
        const captured = shortcutFromKeyEvent(e);
        if (!captured) {
          shortcutHint.set(tr("请同时按下 Ctrl / Alt / Shift / Win 与一个按键；Esc 取消", "Hold Ctrl / Alt / Shift / Win with another key; Esc cancels"));
          return;
        }
        const validation = validateCaptureShortcut(captured);
        if (!validation.ok) {
          const msg = validation.error ?? tr("该快捷键不可用，请换一个组合", "Shortcut unavailable; try another combination");
          shortcutHint.set(tr(
            `${msg}（仍在录制，可继续按新组合或 Esc 取消）`,
            `${msg} (still recording; press another combination or Esc)`,
          ));
          setCaptureShortcutStatus({ kind: "error", message: msg });
          return;
        }
        const normalized = validation.shortcut;
        captureShortcutInput.set(normalized);
        activeCaptureShortcut.set(normalized);
        shortcutRecording.set(false);
        setCaptureShortcutRecordingActive(false);
        shortcutHint.set("");
        setCaptureShortcutStatus({ kind: "info", message: tr("正在注册新快捷键…", "Registering new shortcut...") });
        persistSettingsNow(tr(
          `已保存截图快捷键为 ${captureShortcutKeycaps(normalized).join("+")}，正在注册`,
          `Saved capture shortcut ${captureShortcutKeycaps(normalized).join("+")}; registering`,
        ));
      }}
      style={{
        flex: 1,
        backgroundColor: S.bgCanvas,
        borderRadius: 12,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: S.borderCard,
        overflow: "hidden",
      }}
    >
      {/* 顶部无边框拖拽标题栏 */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 44,
          paddingLeft: 20,
          paddingRight: 14,
          borderBottomWidth: 1,
          borderBottomColor: S.borderDivider,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Image src={S.brandIcon} style={{ width: 18, height: 18 }} />
          <Text style={{ color: S.textPrimary, fontSize: 13.5, fontWeight: "600" }}>{t("settings.title")}</Text>
          <Text style={{ color: S.textMuted, fontSize: 11 }}>PixWit</Text>
        </View>
        <Button
          onPress={() => {
            if (isAvailable) Window.get("settings-window")?.close();
          }}
          accessibilityLabel={t("settings.closeAria")}
          hoverStyle={{ backgroundColor: S.ghostHover }}
          style={{
            width: 28,
            height: 28,
            borderRadius: 7,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Image src={closeIcon} style={{ width: 11, height: 11, tintColor: S.textSecondary }} />
        </Button>
      </View>

      <Scroll
        style={{ flex: 1 }}
        contentStyle={{ paddingTop: 18, paddingBottom: 18, paddingLeft: 20, paddingRight: 20, gap: 18 }}
      >
        {/* 分组零：外观与主题 */}
        <View style={{ gap: 7 }}>
          <Text style={{ color: S.textSection, fontSize: 11, fontWeight: "600", letterSpacing: 0.4, paddingLeft: 4 }}>
             {t("settings.appearance")}
          </Text>
          <View
            style={{
              backgroundColor: S.bgSurface,
              borderRadius: 11,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: S.borderHairline,
              padding: 16,
              gap: 12,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <Image src={S.brandIcon} style={{ width: 32, height: 32 }} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: S.textPrimary, fontSize: 13, fontWeight: "600" }}>
                  {t("settings.theme.title").replace("%{name}", t(`theme.${activeThemeId()}`))}
                </Text>
                <Text style={{ color: S.textSecondary, fontSize: 11.5, lineHeight: 16 }}>
                  {t("settings.theme.desc")}
                </Text>
              </View>
            </View>

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {THEME_LIST.map((themeItem) => {
                const active = activeThemeId() === themeItem.id;
                return (
                  <Button
                    onPress={() => {
                      applyAppTheme(themeItem.id);
                      persistSettingsNow(tr(
                        `已切换为「${t(`theme.${themeItem.id}`)}」主题并更新图标`,
                        `Switched to ${t(`theme.${themeItem.id}`)} theme and updated icons`,
                      ));
                    }}
                    accessibilityLabel={t(`theme.${themeItem.id}`)}
                    hoverStyle={{ backgroundColor: active ? S.accentSegBg : S.bgSubtle }}
                    style={{
                      height: 30,
                      paddingLeft: 10,
                      paddingRight: 11,
                      borderRadius: 8,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 7,
                      backgroundColor: active ? S.accentSegBg : S.bgRow,
                      borderWidth: 1,
                      borderColor: active ? S.borderActiveViolet : S.borderHairline,
                    }}
                  >
                    <View
                      style={{
                        width: 11,
                        height: 11,
                        borderRadius: 999,
                        backgroundColor: themeItem.swatch,
                        borderWidth: 1,
                        borderColor: S.borderCard,
                      }}
                    />
                    <Text
                      style={{
                        color: active ? S.textPrimary : S.textSecondary,
                        fontSize: 11.5,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {t(`theme.${themeItem.id}`)}
                    </Text>
                  </Button>
                );
              })}
            </View>

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <Text style={{ color: S.textSecondary, fontSize: 11.5 }}>{t("settings.themeMode")}</Text>
              <View
                style={{
                  flexDirection: "row",
                  padding: 3,
                  gap: 2,
                  borderRadius: 8,
                  backgroundColor: S.bgWell,
                  borderWidth: 1,
                  borderColor: S.borderHairline,
                }}
              >
                {(["dark", "light", "system"] as ThemeMode[]).map((mode) => {
                  const active = activeThemeMode() === mode;
                  return (
                    <Button
                      onPress={() => {
                        applyThemeMode(mode, { syncNative: false });
                        persistSettingsNow(tr(
                          `外观模式已切换为「${t(`settings.mode.${mode}`)}」`,
                          `Appearance mode: ${t(`settings.mode.${mode}`)}`,
                        ));
                      }}
                      accessibilityLabel={t(`settings.mode.${mode}`)}
                      hoverStyle={{ backgroundColor: active ? S.accentSegBg : S.ghostHover }}
                      style={{
                        height: 24,
                        paddingLeft: 10,
                        paddingRight: 10,
                        borderRadius: 6,
                        backgroundColor: active ? S.accentSegBg : "transparent",
                        borderWidth: active ? 1 : 0,
                        borderColor: active ? S.borderViolet : "transparent",
                        justifyContent: "center",
                      }}
                    >
                      <Text
                        style={{
                          color: active ? S.textPrimary : S.textSecondary,
                          fontSize: 11,
                          fontWeight: active ? "600" : "500",
                        }}
                      >
                        {t(`settings.mode.${mode}`)}
                      </Text>
                    </Button>
                  );
                })}
              </View>
            </View>

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <Text style={{ color: S.textSecondary, fontSize: 11.5 }}>{t("settings.language")}</Text>
              <View style={{ flexDirection: "row", gap: 6 }}>
                {(["zh-CN", "en-US"] as AppLocale[]).map((loc) => {
                  const active = activeLocale() === loc;
                  return (
                    <Button
                      onPress={() => {
                        activeLocale.set(loc);
                        persistSettingsNow(tr("界面语言：简体中文", "Language: English"));
                      }}
                      accessibilityLabel={t(loc === "zh-CN" ? "settings.language.zh" : "settings.language.en")}
                      hoverStyle={{ backgroundColor: active ? S.accentSegBg : S.ghostHover }}
                      style={{
                        height: 26,
                        paddingLeft: 10,
                        paddingRight: 10,
                        borderRadius: 7,
                        backgroundColor: active ? S.accentSegBg : S.bgRow,
                        borderWidth: 1,
                        borderColor: active ? S.borderViolet : S.borderHairline,
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: active ? S.textPrimary : S.textSecondary, fontSize: 11.5, fontWeight: active ? "600" : "500" }}>
                        {t(loc === "zh-CN" ? "settings.language.zh" : "settings.language.en")}
                      </Text>
                    </Button>
                  );
                })}
              </View>
            </View>
          </View>
        </View>

        {/* 分组一：常规与桌面入口 */}
        <View style={{ gap: 7 }}>
          <Text style={{ color: S.textSection, fontSize: 11, fontWeight: "600", letterSpacing: 0.4, paddingLeft: 4 }}>
             {t("settings.general")}
          </Text>
          <View
            style={{
              backgroundColor: S.bgSurface,
              borderRadius: 11,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: S.borderHairline,
              paddingLeft: 16,
              paddingRight: 16,
              paddingTop: 2,
              paddingBottom: 2,
            }}
          >
            <SettingRow
              title={t("settings.capsule")}
              desc={t("settings.capsule.desc")}
              right={
                <PillSwitch
                  checked={showFloatingCapsule}
                  label={t("settings.capsule")}
                  onToggle={() => {
                    const next = !showFloatingCapsule();
                    showFloatingCapsule.set(next);
                    if (isAvailable) {
                      if (next) Window.get("main")?.show();
                      else Window.get("main")?.hide();
                    }
                    persistSettingsNow(next
                      ? tr("已开启悬浮胶囊", "Floating capsule enabled")
                      : tr("已关闭悬浮胶囊，不再自动弹出", "Floating capsule hidden"));
                  }}
                />
              }
            />

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <SettingRow
              title={t("settings.captureShortcut")}
              desc={
                shortcutRecording()
                  ? t("settings.captureShortcut.hint")
                  : shortcutHint() || captureShortcutStatus()?.message || t("settings.captureShortcut.desc")
              }
              right={
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    {captureShortcutKeycaps(captureShortcutInput()).map((cap, idx, caps) => (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        {idx > 0 ? <Text style={{ color: S.textMuted, fontSize: 11 }}>+</Text> : null}
                        <View
                          style={{
                            height: 24,
                            minWidth: 26,
                            paddingLeft: 8,
                            paddingRight: 8,
                            borderRadius: 6,
                            backgroundColor: S.bgSubtle,
                            borderWidth: 1,
                            borderBottomWidth: 2,
                            borderColor: S.borderCard,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: S.textPrimary, fontSize: 11, fontWeight: "600" }}>{cap}</Text>
                        </View>
                      </View>
                    ))}
                  </View>
                  <Button
                    onPress={() => {
                      shortcutRecording.set(true);
                      setCaptureShortcutRecordingActive(true);
                      shortcutHint.set(t("settings.captureShortcut.hint"));
                      setCaptureShortcutStatus({ kind: "info", message: tr("录制中：按 Esc 取消，旧快捷键已临时暂停", "Recording: press Esc to cancel; old shortcut paused") });
                      setTimeout(() => settingsRootRef?.focus(), 0);
                    }}
                    accessibilityLabel={t("settings.captureShortcut.change")}
                    hoverStyle={{ backgroundColor: S.accentHover }}
                    style={{
                      height: 26,
                      paddingLeft: 9,
                      paddingRight: 9,
                      borderRadius: 7,
                      backgroundColor: shortcutRecording() ? S.accentSegBg : S.accentSolid,
                      borderWidth: 1,
                      borderColor: S.borderViolet,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ color: shortcutRecording() ? S.violetTint : S.textOnAccent, fontSize: 11, fontWeight: "600" }}>
                      {shortcutRecording() ? t("settings.captureShortcut.recording") : t("settings.captureShortcut.change")}
                    </Text>
                  </Button>
                  {captureShortcutInput() !== DEFAULT_CAPTURE_SHORTCUT ? (
                    <Button
                      onPress={() => {
                        shortcutRecording.set(false);
                        setCaptureShortcutRecordingActive(false);
                        captureShortcutInput.set(DEFAULT_CAPTURE_SHORTCUT);
                        activeCaptureShortcut.set(DEFAULT_CAPTURE_SHORTCUT);
                        shortcutHint.set("");
                        setCaptureShortcutStatus({ kind: "info", message: tr("正在恢复默认快捷键…", "Restoring default shortcut...") });
                        persistSettingsNow(tr("已恢复默认截图快捷键 Alt+W", "Restored default capture shortcut Alt+W"));
                      }}
                      accessibilityLabel={t("settings.captureShortcut.reset")}
                      hoverStyle={{ backgroundColor: S.ghostHover }}
                      style={{
                        height: 26,
                        paddingLeft: 8,
                        paddingRight: 8,
                        borderRadius: 7,
                        backgroundColor: "transparent",
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: S.textSecondary, fontSize: 11 }}>{t("settings.captureShortcut.reset")}</Text>
                    </Button>
                  ) : null}
                </View>
              }
            />

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <SettingRow
              title={t("settings.launchAtLogin")}
              desc={t("settings.launchAtLogin.desc")}
              right={
                <PillSwitch
                  checked={launchAtLogin}
                  label={t("settings.launchAtLogin")}
                  onToggle={() => void handleToggleLaunchAtLogin()}
                />
              }
            />
          </View>
        </View>

        {/* 分组二：截图与录屏 */}
        <View style={{ gap: 7 }}>
          <Text style={{ color: S.textSection, fontSize: 11, fontWeight: "600", letterSpacing: 0.4, paddingLeft: 4 }}>
            {t("settings.capture")}
          </Text>
          <View
            style={{
              backgroundColor: S.bgSurface,
              borderRadius: 11,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: S.borderHairline,
              paddingLeft: 16,
              paddingRight: 16,
              paddingTop: 2,
              paddingBottom: 2,
            }}
          >
            <SettingRow
              title={t("settings.copyToClipboard")}
              desc={t("settings.copyToClipboard.desc")}
              right={
                <PillSwitch
                  checked={autoCopyOnCapture}
                  label={t("settings.copyToClipboard")}
                  onToggle={() => {
                    autoCopyOnCapture.set(!autoCopyOnCapture());
                    persistSettingsNow();
                  }}
                />
              }
            />

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <SettingRow
              title={t("settings.recordFps")}
              desc={t("settings.recordFps.desc")}
              right={
                <View
                  style={{
                    flexDirection: "row",
                    padding: 3,
                    gap: 2,
                    borderRadius: 8,
                    backgroundColor: S.bgWell,
                    borderWidth: 1,
                    borderColor: S.borderHairline,
                  }}
                >
                  {[15, 24, 30, 60].map((fps) => {
                    const active = recordFps() === fps;
                    return (
                      <Button
                        onPress={() => {
                          recordFps.set(fps);
                          persistSettingsNow(tr(
                            `已将默认录屏帧率设为 ${fps} fps`,
                            `Default recording frame rate set to ${fps} fps`,
                          ));
                        }}
                        hoverStyle={{ backgroundColor: active ? S.accentSegBg : S.bgSubtle }}
                        style={{
                          height: 24,
                          paddingLeft: 10,
                          paddingRight: 10,
                          borderRadius: 6,
                          backgroundColor: active ? S.accentSegBg : "transparent",
                          borderWidth: active ? 1 : 0,
                          borderColor: active ? S.borderViolet : "transparent",
                          justifyContent: "center",
                        }}
                      >
                        <Text
                          style={{
                            color: active ? S.textPrimary : S.textSecondary,
                            fontSize: 11,
                            fontWeight: active ? "600" : "500",
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {`${fps}`}
                        </Text>
                      </Button>
                    );
                  })}
                </View>
              }
            />

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <SettingRow
              title={t("settings.systemAudio")}
              desc={t("settings.systemAudio.desc")}
              right={
                <PillSwitch
                  checked={recordSystemAudio}
                  label={t("settings.systemAudio")}
                  onToggle={() => {
                    recordSystemAudio.set(!recordSystemAudio());
                    persistSettingsNow();
                  }}
                />
              }
            />

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <SettingRow
              title={t("settings.micAudio")}
              desc={t("settings.micAudio.desc")}
              right={
                <PillSwitch
                  checked={recordMicAudio}
                  label={t("settings.micAudio")}
                  onToggle={() => {
                    recordMicAudio.set(!recordMicAudio());
                    persistSettingsNow();
                  }}
                />
              }
            />
          </View>
        </View>
        <View style={{ gap: 7 }}>
          <Text style={{ color: S.textSection, fontSize: 11, fontWeight: "600", letterSpacing: 0.4, paddingLeft: 4 }}>
            {t("settings.storage")}
          </Text>
          <View
            style={{
              backgroundColor: S.bgSurface,
              borderRadius: 11,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: S.borderHairline,
              padding: 16,
              gap: 10,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <Text style={{ color: S.textPrimary, fontSize: 13, fontWeight: "500" }}>{t("settings.historyDir")}</Text>
              <Button
                onPress={() => {
                  historyDirInput.set("");
                  persistSettingsNow(tr("已恢复默认历史目录", "Restored default history folder"));
                }}
                hoverStyle={{ backgroundColor: S.bgSubtle }}
                style={{
                  height: 24,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 5,
                  backgroundColor: "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.textSecondary, fontSize: 11 }}>{t("settings.resetDefault")}</Text>
              </Button>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View
                style={{
                  flex: 1,
                  flexShrink: 1,
                  height: 32,
                  borderRadius: 7,
                  backgroundColor: S.bgWell,
                  borderWidth: 1,
                  borderColor: S.borderHairline,
                  paddingLeft: 10,
                  paddingRight: 10,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Image src={folderIcon} style={{ width: 13, height: 13, tintColor: S.textSection }} />
                <Text
                  style={{
                    flex: 1,
                    flexShrink: 1,
                    color: S.textPrimary,
                    fontSize: 11.5,
                    numberOfLines: 1,
                    textOverflow: "ellipsis-middle",
                  }}
                >
                  {historyDirInput() || effectiveHistoryDir() || "%LOCALAPPDATA%\\PixWit\\ScreenshotHistory\\images"}
                </Text>
              </View>

              <Button
                onPress={() => {
                  openFolderPicker({
                    title: t("settings.historyDir"),
                    initialPath: historyDirInput() || effectiveHistoryDir(),
                    onSelect: (chosen) => {
                      historyDirInput.set(chosen);
                      persistSettingsNow(tr("已更新默认截图保存目录", "Default screenshot folder updated"));
                    },
                  });
                }}
                hoverStyle={{ backgroundColor: S.accentHover }}
                activeStyle={{ backgroundColor: S.accentActive }}
                style={{
                  height: 32,
                  paddingLeft: 12,
                  paddingRight: 12,
                  borderRadius: 7,
                  backgroundColor: S.accentSolid,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.textOnAccent, fontSize: 11.5, fontWeight: "600" }}>{t("settings.changeFolder")}</Text>
              </Button>
            </View>
          </View>
        </View>

        {/* 分组四：独立媒体查看器与默认文件关联 */}
        <View style={{ gap: 7 }}>
          <Text style={{ color: S.textSection, fontSize: 11, fontWeight: "600", letterSpacing: 0.4, paddingLeft: 4 }}>
            {t("settings.associations")}
          </Text>
          <View
            style={{
              backgroundColor: S.bgSurface,
              borderRadius: 11,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: S.borderHairline,
              padding: 16,
              gap: 12,
            }}
          >
            <View style={{ gap: 3 }}>
              <Text style={{ color: S.textPrimary, fontSize: 13, fontWeight: "500" }}>{t("settings.assocTitle")}</Text>
              <Text style={{ color: S.textSecondary, fontSize: 11.5, lineHeight: 16 }}>
                {t("settings.assocDesc")}
              </Text>
            </View>

            {(["image", "video"] as const).map((kind) => (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <Text style={{ color: S.textSecondary, fontSize: 11, width: 32 }}>
                  {kind === "image" ? t("settings.assocImages") : t("settings.assocVideos")}
                </Text>
                {assocEntries()
                  .filter((like) => classifyMediaPath(like.ext) === kind)
                  .map((entry) => {
                    const checked = entry.registered;
                    return (
                      <Button
                        onPress={() => {
                          assocEntries.update((list) =>
                            list.map((it) => (it.ext === entry.ext ? { ...it, registered: !it.registered } : it)),
                          );
                          assocDirty.set(true);
                        }}
                        hoverStyle={{ backgroundColor: checked ? S.accentSegBg : S.ghostHover }}
                        style={{
                          height: 28,
                          paddingLeft: 10,
                          paddingRight: 10,
                          borderRadius: 7,
                          backgroundColor: checked ? S.accentSegBg : S.bgWell,
                          borderWidth: 1,
                          borderColor: checked ? S.borderViolet : S.borderHairline,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 5,
                        }}
                      >
                        <View
                          style={{
                            width: 6,
                            height: 6,
                            borderRadius: 999,
                            backgroundColor: checked ? S.violetTint : S.trackOff,
                          }}
                        />
                        <Text
                          style={{
                            color: checked ? S.textPrimary : S.textSecondary,
                            fontSize: 11.5,
                            fontWeight: checked ? "600" : "500",
                          }}
                        >
                          {entry.ext}
                        </Text>
                      </Button>
                    );
                  })}
              </View>
            ))}

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Button
                onPress={() => {
                  const next = assocEntries().map((it) => ({ ...it, registered: true }));
                  assocEntries.set(next);
                  const selected = next.map((e) => e.ext);
                  const res = parseJson<FileAssocStatus>(PixWitCore.setFileAssociations(JSON.stringify(selected)), {
                    ok: false,
                    exePath: "",
                    entries: next,
                    message: "应用关联失败",
                  });
                  if (res.entries.length > 0) {
                    assocEntries.set(res.entries);
                  }
                  assocDirty.set(false);
                  settingsStatus.set(res.message);
                }}
                hoverStyle={{ backgroundColor: S.ghostHover }}
                style={{
                  height: 30,
                  paddingLeft: 10,
                  paddingRight: 10,
                  borderRadius: 7,
                  backgroundColor: S.bgSubtle,
                  borderWidth: 1,
                  borderColor: S.borderHairline,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.violetTint, fontSize: 11.5, fontWeight: "500" }}>{t("settings.assocSelectAll")}</Text>
              </Button>

              <Button
                onPress={() => {
                  const selected = assocEntries()
                    .filter((e) => e.registered)
                    .map((e) => e.ext);
                  const res = parseJson<FileAssocStatus>(PixWitCore.setFileAssociations(JSON.stringify(selected)), {
                    ok: false,
                    exePath: "",
                    entries: assocEntries(),
                    message: "应用关联失败",
                  });
                  if (res.entries.length > 0) {
                    assocEntries.set(res.entries);
                  }
                  assocDirty.set(false);
                  settingsStatus.set(res.message);
                }}
                hoverStyle={{ backgroundColor: S.accentHover }}
                activeStyle={{ backgroundColor: S.accentActive }}
                style={{
                  height: 30,
                  paddingLeft: 12,
                  paddingRight: 12,
                  borderRadius: 7,
                  backgroundColor: S.accentSolid,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.textOnAccent, fontSize: 11.5, fontWeight: "600" }}>{t("settings.assocApply")}</Text>
              </Button>

              <Button
                onPress={() => {
                  const opened = PixWitCore.openDefaultAppsSettings();
                  settingsStatus.set(opened
                    ? tr("已打开系统默认应用设置，可在其中确认为默认看图和视频播放程序", "Opened system default apps; confirm PixWit there")
                    : tr("无法打开系统设置", "Unable to open system settings"));
                }}
                hoverStyle={{ backgroundColor: S.ghostHover }}
                style={{
                  height: 30,
                  paddingLeft: 11,
                  paddingRight: 11,
                  borderRadius: 7,
                  backgroundColor: S.bgSubtle,
                  borderWidth: 1,
                  borderColor: S.borderHairline,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.textPrimary, fontSize: 11.5 }}>{t("settings.assocSystemDefault")}</Text>
              </Button>

              <Button
                onPress={() => {
                  const res = parseJson<FileAssocStatus>(PixWitCore.setFileAssociations("[]"), {
                    ok: false,
                    exePath: "",
                    entries: assocEntries(),
                    message: "取消关联失败",
                  });
                  if (res.entries.length > 0) {
                    assocEntries.set(res.entries);
                  }
                  assocDirty.set(false);
                  settingsStatus.set(res.message);
                }}
                hoverStyle={{ backgroundColor: S.ghostHover }}
                style={{
                  height: 30,
                  paddingLeft: 10,
                  paddingRight: 10,
                  borderRadius: 7,
                  backgroundColor: "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.textSecondary, fontSize: 11.5 }}>{t("settings.assocClear")}</Text>
              </Button>

              <Button
                onPress={() => {
                  const status = refreshAssocStatus();
                  settingsStatus.set(status.ok
                    ? tr("已刷新系统关联状态", "Association status refreshed")
                    : tr("读取关联状态失败", "Failed to read association status"));
                }}
                hoverStyle={{ backgroundColor: S.ghostHover }}
                style={{
                  height: 30,
                  paddingLeft: 10,
                  paddingRight: 10,
                  borderRadius: 7,
                  backgroundColor: "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.textSecondary, fontSize: 11.5 }}>{t("settings.assocRefresh")}</Text>
              </Button>
            </View>

            {(() => {
              const stalePixwit = assocEntries().filter((e) => e.pointsToOtherPixwit);
              const otherApps = assocEntries().filter(
                (e) => e.activeProgId && !e.isSystemDefault && !e.pointsToOtherPixwit,
              );
              if (stalePixwit.length > 0) {
                const staleSample = stalePixwit
                  .slice(0, 3)
                  .map((e) => `${e.ext}(${e.activeProgId})`)
                  .join("、");
                return (
                  <View
                    style={{
                      backgroundColor: S.warningBg,
                      borderWidth: 1,
                      borderColor: S.warningBorder,
                      borderRadius: 7,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 7,
                      paddingBottom: 7,
                    }}
                  >
                    <Text style={{ color: S.warningText, fontSize: 11, lineHeight: 16 }}>
                      {tr(
                        `检测到系统媒体关联当前指向旧目录的 PixWit（${staleSample}）。因为你从新目录启动了本程序，点击上方「全选并应用」即可一键更新为当前版本路径。`,
                        `System media associations still point to an older PixWit path (${staleSample}). Click "Select all & apply" above to update them to this build.`,
                      )}
                    </Text>
                  </View>
                );
              }
              if (otherApps.length > 0) {
                const lockedExts = otherApps.map((e) => e.ext).join("、");
                const lockedTargets = Array.from(new Set(otherApps.map((e) => e.activeProgId)));
                const targetLabel =
                  lockedTargets.length === 1 ? lockedTargets[0] : lockedTargets.slice(0, 3).join("、");
                return (
                  <View
                    style={{
                      backgroundColor: S.warningBg,
                      borderWidth: 1,
                      borderColor: S.warningBorder,
                      borderRadius: 7,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 7,
                      paddingBottom: 7,
                    }}
                  >
                    <Text style={{ color: S.warningText, fontSize: 11, lineHeight: 16 }}>
                      {tr(
                        `PixWit 已注册进「打开方式」，但 Windows 默认打开方式尚未指向 PixWit：${lockedExts} 仍指向 ${targetLabel}。系统不允许应用静默修改默认程序，请点「系统默认应用...」或右键对应文件「打开方式 → 选择其他应用 → PixWit → 始终使用」；设置完成后点「刷新状态」即可消除此提示。`,
                        `PixWit is registered under "Open with", but Windows defaults still point elsewhere: ${lockedExts} → ${targetLabel}. Windows blocks silent default changes. Use "System default apps..." or right-click the file → Open with → Choose another app → PixWit → Always, then click Refresh status.`,
                      )}
                    </Text>
                  </View>
                );
              }
              return null;
            })()}
          </View>
        </View>

        {/* 分组五：运行环境与离线依赖 */}
        <View style={{ gap: 7 }}>
          <Text style={{ color: S.textSection, fontSize: 11, fontWeight: "600", letterSpacing: 0.4, paddingLeft: 4 }}>
            {t("settings.runtime")}
          </Text>
          <View
            style={{
              backgroundColor: S.bgSurface,
              borderRadius: 11,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: S.borderHairline,
              padding: 16,
              gap: 10,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <Text style={{ color: S.textSecondary, fontSize: 11.5, flex: 1 }}>
                {runtimeDiag()?.summary ?? t("settings.depsRefreshHint")}
              </Text>
              <Button
                onPress={() => {
                  const diag = parseJson<RuntimeDiagnostics | null>(PixWitCore.getRuntimeDiagnostics(), null);
                  runtimeDiag.set(diag);
                  PixWitCore.openAppDataDir();
                }}
                hoverStyle={{ backgroundColor: S.ghostHover }}
                style={{
                  height: 28,
                  paddingLeft: 10,
                  paddingRight: 10,
                  borderRadius: 6,
                  backgroundColor: S.bgSubtle,
                  borderWidth: 1,
                  borderColor: S.borderHairline,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.textPrimary, fontSize: 11.5 }}>{t("settings.openDeps")}</Text>
              </Button>
            </View>

            {runtimeDiag() ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {[
                  { label: t("settings.depsFfmpeg"), ok: runtimeDiag()!.ffmpegReady && runtimeDiag()!.ffprobeReady },
                  { label: t("settings.depsOcr"), ok: runtimeDiag()!.ortReady && runtimeDiag()!.ocrModelsReady },
                  { label: t("settings.depsVc"), ok: runtimeDiag()!.vcRuntimeReady },
                ].map((item) => (
                  <View
                    style={{
                      height: 24,
                      paddingLeft: 9,
                      paddingRight: 9,
                      borderRadius: 6,
                      backgroundColor: item.ok ? S.accentSoftBg : S.warningBg,
                      borderWidth: 1,
                      borderColor: item.ok ? S.borderViolet : S.warningBorder,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 999,
                        backgroundColor: item.ok ? S.successDot : "#F59E0B",
                      }}
                    />
                    <Text style={{ color: item.ok ? S.successText : S.warningText, fontSize: 11 }}>
                      {item.label}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {runtimeDiag() && runtimeDiag()!.missingItems.length > 0 ? (
              <Text style={{ color: S.warningText, fontSize: 11, lineHeight: 16 }}>
                {tr(
                  `缺失提示：${runtimeDiag()!.missingItems.join("、")}。可将对应依赖置于程序同级目录或点右上角「打开依赖目录」放入 ${runtimeDiag()!.appDataDir}。`,
                  `Missing: ${runtimeDiag()!.missingItems.join(", ")}. Place dependencies beside the executable or use "Open dependencies folder" → ${runtimeDiag()!.appDataDir}.`,
                )}
              </Text>
            ) : null}
          </View>
        </View>

        {/* 分组六：应用更新 */}
        <UpdateSection />
      </Scroll>

      {/* 底部状态条 */}
      <View
        style={{
          height: 42,
              backgroundColor: S.bgFooter,
              borderTopWidth: 1,
              borderTopColor: S.borderHairline,
          paddingLeft: 20,
          paddingRight: 20,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, flexShrink: 1 }}>
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 999,
              backgroundColor: assocDirty() ? "#F59E0B" : S.successDot,
            }}
          />
          <Text
            style={{
              color: assocDirty() ? S.warningText : S.textSecondary,
              fontSize: 11.5,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {assocDirty() ? t("settings.assocDirty") : (settingsStatus() || t("settings.saved"))}
          </Text>
        </View>
        <Button
          onPress={() => {
            if (isAvailable) Window.get("settings-window")?.close();
          }}
          hoverStyle={{ backgroundColor: S.ghostHover }}
          style={{
            height: 26,
            paddingLeft: 12,
            paddingRight: 12,
            borderRadius: 6,
            backgroundColor: S.bgRow,
            borderWidth: 1,
            borderColor: S.borderHairline,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: S.textPrimary, fontSize: 11 }}>{t("settings.close")}</Text>
        </Button>
      </View>
    </View>
        );
      })()}
    </View>
  );
}
