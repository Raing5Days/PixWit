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
  DEFAULT_CAPTURE_SHORTCUT,
  normalizeCaptureShortcut,
  shortcutFromKeyEvent,
} from "./captureShortcut";
import { openFolderPicker } from "./FolderPickerWindow";
import { activeLocale, normalizeLocale, t, type AppLocale } from "./i18n";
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
const settingsStatus = signal<string>("所有更改已自动保存");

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
    locale: "zh-CN",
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
  const mode = normalizeThemeMode(payload.themeMode);
  applyThemeMode(mode, { syncNative: false });
  applyAppTheme(normalizeThemeId(payload.themeId), { syncNative: true });
  shortcutRecording.set(false);
  shortcutHint.set("");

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
      message: "保存失败",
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
    if (res.locale) activeLocale.set(normalizeLocale(res.locale));
  }
  settingsStatus.set(hintText && res.ok ? hintText : res.message);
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
    settingsStatus.set(next ? "已开启开机自启动" : "已关闭开机自启动");
  } catch {
    settingsStatus.set("当前为开发运行态，正式打包安装后生效");
  }
}

function PillSwitch(props: { checked: () => boolean; label: string; onToggle: () => void }) {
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
        borderColor: on() ? S.borderActiveViolet : "rgba(255, 255, 255, 0.10)",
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
          backgroundColor: "#FFFFFF",
        }}
      />
    </Button>
  );
}

function SettingRow(props: { title: string; desc: string; right: JSX.Element }) {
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
}

export function SettingsWindow() {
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
            shortcutHint.set("");
          } else if (isAvailable) {
            Window.get("settings-window")?.close();
          }
          return;
        }
        if (!shortcutRecording()) return;
        const captured = shortcutFromKeyEvent(e);
        if (!captured) {
          shortcutHint.set("请同时按下 Ctrl / Alt / Shift / Win 与一个按键；Esc 取消");
          return;
        }
        const normalized = normalizeCaptureShortcut(captured);
        captureShortcutInput.set(normalized);
        shortcutRecording.set(false);
        shortcutHint.set("");
        persistSettingsNow(`已更新截图快捷键为 ${captureShortcutKeycaps(normalized).join("+")}`);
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
          accessibilityLabel="关闭设置"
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
                  {t("settings.theme.title").replace("%{name}", S.name)}
                </Text>
                <Text style={{ color: S.textSecondary, fontSize: 11.5, lineHeight: 16 }}>
                  {t("settings.theme.desc")}
                </Text>
              </View>
            </View>

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {THEME_LIST.map((t) => {
                const active = activeThemeId() === t.id;
                return (
                  <Button
                    onPress={() => {
                      applyAppTheme(t.id);
                      persistSettingsNow(`已切换为「${t.name}」主题并更新图标`);                    }}
                    accessibilityLabel={`主题 ${t.name}`}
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
                        backgroundColor: t.swatch,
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
                      {t.name}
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
                        persistSettingsNow(`外观模式已切换为「${t(`settings.mode.${mode}`)}」`);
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
                        persistSettingsNow(loc === "en-US" ? "Language: English" : "界面语言：简体中文");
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
            常规与桌面入口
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
                    persistSettingsNow(next ? "已开启悬浮胶囊" : "已关闭悬浮胶囊，不再自动弹出");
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
                  : shortcutHint() || t("settings.captureShortcut.desc")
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
                      shortcutHint.set(t("settings.captureShortcut.hint"));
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
                    <Text style={{ color: shortcutRecording() ? S.violetTint : "#FFFFFF", fontSize: 11, fontWeight: "600" }}>
                      {shortcutRecording() ? t("settings.captureShortcut.recording") : t("settings.captureShortcut.change")}
                    </Text>
                  </Button>
                  {captureShortcutInput() !== DEFAULT_CAPTURE_SHORTCUT ? (
                    <Button
                      onPress={() => {
                        shortcutRecording.set(false);
                        captureShortcutInput.set(DEFAULT_CAPTURE_SHORTCUT);
                        activeCaptureShortcut.set(DEFAULT_CAPTURE_SHORTCUT);
                        shortcutHint.set("");
                        persistSettingsNow("已恢复默认截图快捷键 Alt+W");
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
            截图与录屏行为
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
              title="截图后自动写入剪贴板"
              desc="确认选区时自动写入系统剪贴板并去重"
              right={
                <PillSwitch
                  checked={autoCopyOnCapture}
                  label="截图后自动写入剪贴板"
                  onToggle={() => {
                    autoCopyOnCapture.set(!autoCopyOnCapture());
                    persistSettingsNow();
                  }}
                />
              }
            />

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <SettingRow
              title="默认录屏帧率"
              desc="影响新开启的 MP4 录屏采集帧率"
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
                          persistSettingsNow(`已将默认录屏帧率设为 ${fps} fps`);
                        }}
                        hoverStyle={{ backgroundColor: active ? S.accentSegBg : "rgba(255, 255, 255, 0.05)" }}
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
                            color: active ? S.textPrimary : "#9CA3AF",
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
              title="录制系统声"
              desc="采集系统回放音频（WASAPI 回环，与画面合流为 AAC）"
              right={
                <PillSwitch
                  checked={recordSystemAudio}
                  label="录制系统声"
                  onToggle={() => {
                    recordSystemAudio.set(!recordSystemAudio());
                    persistSettingsNow();
                  }}
                />
              }
            />

            <View style={{ height: 1, backgroundColor: S.borderDivider }} />

            <SettingRow
              title="录制麦克风"
              desc="同步混入麦克风输入，与系统声饱和叠加"
              right={
                <PillSwitch
                  checked={recordMicAudio}
                  label="录制麦克风"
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
            存储位置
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
              <Text style={{ color: S.textPrimary, fontSize: 13, fontWeight: "500" }}>默认图片存放文件夹</Text>
              <Button
                onPress={() => {
                  historyDirInput.set("");
                  persistSettingsNow("已恢复默认历史目录");
                }}
                hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.06)" }}
                style={{
                  height: 24,
                  paddingLeft: 8,
                  paddingRight: 8,
                  borderRadius: 5,
                  backgroundColor: "transparent",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: "#9CA3AF", fontSize: 11 }}>恢复默认</Text>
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
                    color: "#D4D4D8",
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
                    title: "选择默认图片存放文件夹",
                    initialPath: historyDirInput() || effectiveHistoryDir(),
                    onSelect: (chosen) => {
                      historyDirInput.set(chosen);
                      persistSettingsNow("已更新默认截图保存目录");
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
                <Text style={{ color: "#FFFFFF", fontSize: 11.5, fontWeight: "600" }}>更改...</Text>
              </Button>
            </View>
          </View>
        </View>

        {/* 分组四：独立媒体查看器与默认文件关联 */}
        <View style={{ gap: 7 }}>
          <Text style={{ color: S.textSection, fontSize: 11, fontWeight: "600", letterSpacing: 0.4, paddingLeft: 4 }}>
            图片 / 视频查看器与默认文件关联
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
              <Text style={{ color: S.textPrimary, fontSize: 13, fontWeight: "500" }}>绑定图片 / 视频后缀直接打开</Text>
              <Text style={{ color: S.textSecondary, fontSize: 11.5, lineHeight: 16 }}>
                选中后支持右键「打开方式」或双击直达 PixWit 查看器（图片预览、视频原生播放，HKCU 免管理员）
              </Text>
            </View>

            {(["image", "video"] as const).map((kind) => (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <Text style={{ color: S.textSecondary, fontSize: 11, width: 32 }}>
                  {kind === "image" ? "图片" : "视频"}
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
                            color: checked ? S.textPrimary : "#9CA3AF",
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
                <Text style={{ color: S.violetTint, fontSize: 11.5, fontWeight: "500" }}>全选并应用</Text>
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
                <Text style={{ color: "#FFFFFF", fontSize: 11.5, fontWeight: "600" }}>应用选中关联</Text>
              </Button>

              <Button
                onPress={() => {
                  const opened = PixWitCore.openDefaultAppsSettings();
                  settingsStatus.set(opened ? "已打开系统默认应用设置，可在其中确认为默认看图和视频播放程序" : "无法打开系统设置");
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
                <Text style={{ color: "#D4D4D8", fontSize: 11.5 }}>系统默认应用...</Text>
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
                <Text style={{ color: "#9CA3AF", fontSize: 11.5 }}>全部取消</Text>
              </Button>

              <Button
                onPress={() => {
                  const status = refreshAssocStatus();
                  settingsStatus.set(status.ok ? "已刷新系统关联状态" : "读取关联状态失败");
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
                <Text style={{ color: "#9CA3AF", fontSize: 11.5 }}>刷新状态</Text>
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
                      backgroundColor: "rgba(245, 158, 11, 0.10)",
                      borderWidth: 1,
                      borderColor: "rgba(245, 158, 11, 0.28)",
                      borderRadius: 7,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 7,
                      paddingBottom: 7,
                    }}
                  >
                    <Text style={{ color: "#FCD34D", fontSize: 11, lineHeight: 16 }}>
                      {`检测到系统媒体关联当前指向旧目录的 PixWit（${staleSample}）。因为你从新目录启动了本程序，点击上方「全选并应用」即可一键更新为当前版本路径。`}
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
                      backgroundColor: "rgba(245, 158, 11, 0.10)",
                      borderWidth: 1,
                      borderColor: "rgba(245, 158, 11, 0.28)",
                      borderRadius: 7,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 7,
                      paddingBottom: 7,
                    }}
                  >
                    <Text style={{ color: "#FCD34D", fontSize: 11, lineHeight: 16 }}>
                      {`PixWit 已注册进「打开方式」，但 Windows 默认打开方式尚未指向 PixWit：${lockedExts} 仍指向 ${targetLabel}。系统不允许应用静默修改默认程序，请点「系统默认应用...」或右键对应视频「打开方式 → 选择其他应用 → PixWit → 始终使用」；设置完成后点「刷新状态」即可消除此提示。`}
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
            运行环境与离线依赖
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
                {runtimeDiag()?.summary ?? "点击刷新检测当前运行环境与离线模型"}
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
                <Text style={{ color: S.textPrimary, fontSize: 11.5 }}>打开依赖目录</Text>
              </Button>
            </View>

            {runtimeDiag() ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {[
                  { label: "FFmpeg 录屏/剪辑", ok: runtimeDiag()!.ffmpegReady && runtimeDiag()!.ffprobeReady },
                  { label: "ONNX Runtime + PP-OCR", ok: runtimeDiag()!.ortReady && runtimeDiag()!.ocrModelsReady },
                  { label: "VC++ x64 运行库", ok: runtimeDiag()!.vcRuntimeReady },
                ].map((item) => (
                  <View
                    style={{
                      height: 24,
                      paddingLeft: 9,
                      paddingRight: 9,
                      borderRadius: 6,
                      backgroundColor: item.ok ? "rgba(52, 211, 153, 0.12)" : "rgba(245, 158, 11, 0.12)",
                      borderWidth: 1,
                      borderColor: item.ok ? "rgba(52, 211, 153, 0.35)" : "rgba(245, 158, 11, 0.35)",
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
                    <Text style={{ color: item.ok ? "#6EE7B7" : "#FCD34D", fontSize: 11 }}>
                      {item.label}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {runtimeDiag() && runtimeDiag()!.missingItems.length > 0 ? (
              <Text style={{ color: "#FCD34D", fontSize: 11, lineHeight: 16 }}>
                {`缺失提示：${runtimeDiag()!.missingItems.join("、")}。可将对应依赖置于程序同级目录或点右上角「打开依赖目录」放入 ${runtimeDiag()!.appDataDir}。`}
              </Text>
            ) : null}
          </View>
        </View>
      </Scroll>

      {/* 底部状态条 */}
      <View
        style={{
          height: 42,
          backgroundColor: S.bgFooter,
          borderTopWidth: 1,
          borderTopColor: "rgba(255, 255, 255, 0.06)",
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
              color: assocDirty() ? "#FCD34D" : "#9CA3AF",
              fontSize: 11.5,
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {assocDirty() ? "后缀勾选未应用，请点击「应用选中关联」生效" : settingsStatus()}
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
          <Text style={{ color: S.textPrimary, fontSize: 11 }}>关闭</Text>
        </Button>
      </View>
    </View>
        );
      })()}
    </View>
  );
}
