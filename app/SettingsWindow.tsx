import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Application, isAvailable } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

interface SettingsPayload {
  historyDir: string;
  effectiveHistoryDir: string;
  autoCopyOnCapture: boolean;
  recordFps: number;
}

interface SaveSettingsResult {
  ok: boolean;
  effectiveHistoryDir: string;
  recordFps: number;
  autoCopyOnCapture: boolean;
  message: string;
}

const S = {
  bgCanvas: "#110F1A",
  bgSurface: "#191626",
  bgCard: "rgba(255, 255, 255, 0.04)",
  borderHairline: "rgba(255, 255, 255, 0.11)",
  borderViolet: "rgba(167, 139, 250, 0.50)",
  accentSolid: "#7C3AED",
  accentHover: "#8B5CF6",
  ghostHover: "rgba(255, 255, 255, 0.09)",
  textPrimary: "#F4F4F5",
  textSecondary: "#A1A1AA",
  violetTint: "#C4B5FD",
  successText: "#34D399",
} as const;

const launchAtLogin = signal<boolean>(false);
const historyDirInput = signal<string>("");
const effectiveHistoryDir = signal<string>("");
const autoCopyOnCapture = signal<boolean>(true);
const recordFps = signal<number>(30);
const settingsStatus = signal<string>("设置自动持久化至 %LOCALAPPDATA%\\PixWit\\settings.json");

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function loadPreferences() {
  const payload = parseJson<SettingsPayload>(PixWitCore.getSettings(), {
    historyDir: "",
    effectiveHistoryDir: "",
    autoCopyOnCapture: true,
    recordFps: 30,
  });
  historyDirInput.set(payload.historyDir);
  effectiveHistoryDir.set(payload.effectiveHistoryDir);
  autoCopyOnCapture.set(payload.autoCopyOnCapture);
  recordFps.set(payload.recordFps);

  if (isAvailable) {
    void Application.launchAtLogin()
      .then((enabled) => launchAtLogin.set(enabled))
      .catch(() => {});
  }
}

export function getConfiguredRecordFps(): number {
  return recordFps();
}

async function handleToggleLaunchAtLogin() {
  if (!isAvailable) return;
  const next = !launchAtLogin();
  try {
    await Application.setLaunchAtLogin(next);
    launchAtLogin.set(next);
    settingsStatus.set(next ? "已开启开机自启动" : "已关闭开机自启动");
  } catch {
    settingsStatus.set("当前为开发运行态 (nsh run)，打包安装后即可写入系统开机自启");
  }
}

function handleSavePreferences() {
  const res = parseJson<SaveSettingsResult>(
    PixWitCore.saveSettings(
      JSON.stringify({
        historyDir: historyDirInput(),
        autoCopyOnCapture: autoCopyOnCapture(),
        recordFps: recordFps(),
      }),
    ),
    {
      ok: false,
      effectiveHistoryDir: effectiveHistoryDir(),
      recordFps: recordFps(),
      autoCopyOnCapture: autoCopyOnCapture(),
      message: "保存失败",
    },
  );
  if (res.ok) {
    effectiveHistoryDir.set(res.effectiveHistoryDir);
    recordFps.set(res.recordFps);
    autoCopyOnCapture.set(res.autoCopyOnCapture);
  }
  settingsStatus.set(res.message);
}

export function SettingsWindow() {
  return (
    <View style={{ flex: 1, backgroundColor: S.bgCanvas, padding: 18, gap: 12 }}>
      <View
        style={{
          backgroundColor: S.bgSurface,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: S.borderHairline,
          padding: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <View style={{ gap: 2 }}>
          <Text style={{ color: S.textPrimary, fontSize: 13, fontWeight: "600" }}>全局截图快捷键</Text>
          <Text style={{ color: S.textSecondary, fontSize: 11 }}>已按项目规范独占绑定，避免冲突</Text>
        </View>
        <View
          style={{
            height: 26,
            paddingLeft: 10,
            paddingRight: 10,
            borderRadius: 6,
            backgroundColor: "rgba(139, 92, 246, 0.22)",
            borderWidth: 1,
            borderColor: S.borderViolet,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: S.violetTint, fontSize: 12, fontWeight: "700" }}>Alt + W</Text>
        </View>
      </View>

      <View
        style={{
          backgroundColor: S.bgCard,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: S.borderHairline,
          padding: 14,
          gap: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <View style={{ gap: 2 }}>
            <Text style={{ color: S.textPrimary, fontSize: 12, fontWeight: "600" }}>开机自启动</Text>
            <Text style={{ color: S.textSecondary, fontSize: 11 }}>登录 Windows 后自动常驻托盘</Text>
          </View>
          <Button
            onPress={() => void handleToggleLaunchAtLogin()}
            hoverStyle={{ backgroundColor: S.ghostHover }}
            style={{
              height: 28,
              paddingLeft: 12,
              paddingRight: 12,
              borderRadius: 6,
              backgroundColor: launchAtLogin() ? S.accentSolid : S.bgSurface,
              borderWidth: 1,
              borderColor: launchAtLogin() ? S.borderViolet : S.borderHairline,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: S.textPrimary, fontSize: 11, fontWeight: "600" }}>
              {launchAtLogin() ? "已开启" : "已关闭"}
            </Text>
          </Button>
        </View>

        <View style={{ height: 1, backgroundColor: "rgba(255,255,255,0.06)" }} />

        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <View style={{ gap: 2 }}>
            <Text style={{ color: S.textPrimary, fontSize: 12, fontWeight: "600" }}>截图后自动写入剪贴板</Text>
            <Text style={{ color: S.textSecondary, fontSize: 11 }}>开启后完成选区即自动复制并带去重</Text>
          </View>
          <Button
            onPress={() => autoCopyOnCapture.set(!autoCopyOnCapture())}
            hoverStyle={{ backgroundColor: S.ghostHover }}
            style={{
              height: 28,
              paddingLeft: 12,
              paddingRight: 12,
              borderRadius: 6,
              backgroundColor: autoCopyOnCapture() ? S.accentSolid : S.bgSurface,
              borderWidth: 1,
              borderColor: autoCopyOnCapture() ? S.borderViolet : S.borderHairline,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: S.textPrimary, fontSize: 11, fontWeight: "600" }}>
              {autoCopyOnCapture() ? "自动复制" : "仅手动复制"}
            </Text>
          </Button>
        </View>

        <View style={{ height: 1, backgroundColor: "rgba(255,255,255,0.06)" }} />

        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ color: S.textPrimary, fontSize: 12, fontWeight: "600" }}>默认录屏帧率</Text>
          <View style={{ flexDirection: "row", gap: 6 }}>
            {[15, 24, 30, 60].map((fps) => (
              <Button
                onPress={() => recordFps.set(fps)}
                style={{
                  height: 26,
                  paddingLeft: 9,
                  paddingRight: 9,
                  borderRadius: 6,
                  backgroundColor: recordFps() === fps ? S.accentSolid : S.bgSurface,
                  borderWidth: 1,
                  borderColor: recordFps() === fps ? S.borderViolet : S.borderHairline,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: S.textPrimary, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                  {`${fps} fps`}
                </Text>
              </Button>
            ))}
          </View>
        </View>
      </View>

      <View
        style={{
          backgroundColor: S.bgCard,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: S.borderHairline,
          padding: 14,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ color: S.textPrimary, fontSize: 12, fontWeight: "600" }}>历史截图存储目录</Text>
          <View style={{ flexDirection: "row", gap: 6 }}>
            <Button
              onPress={() => {
                const chosen = PixWitCore.pickImageFolder().trim();
                if (chosen) historyDirInput.set(chosen);
              }}
              hoverStyle={{ backgroundColor: S.ghostHover }}
              style={{
                height: 26,
                paddingLeft: 10,
                paddingRight: 10,
                borderRadius: 6,
                backgroundColor: S.bgSurface,
                borderWidth: 1,
                borderColor: S.borderHairline,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: S.textPrimary, fontSize: 11 }}>选择目录...</Text>
            </Button>
            <Button
              onPress={() => historyDirInput.set("")}
              hoverStyle={{ backgroundColor: S.ghostHover }}
              style={{
                height: 26,
                paddingLeft: 10,
                paddingRight: 10,
                borderRadius: 6,
                backgroundColor: S.bgSurface,
                borderWidth: 1,
                borderColor: S.borderHairline,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: S.textSecondary, fontSize: 11 }}>恢复默认</Text>
            </Button>
          </View>
        </View>
        <Text
          style={{
            color: S.violetTint,
            fontSize: 11,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {historyDirInput() || effectiveHistoryDir() || "%LOCALAPPDATA%\\PixWit\\ScreenshotHistory\\images"}
        </Text>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 2 }}>
        <Text style={{ color: S.successText, fontSize: 11, flex: 1, numberOfLines: 1, textOverflow: "ellipsis" }}>
          {settingsStatus()}
        </Text>
        <Button
          onPress={handleSavePreferences}
          hoverStyle={{ backgroundColor: S.accentHover }}
          style={{
            height: 32,
            paddingLeft: 16,
            paddingRight: 16,
            borderRadius: 7,
            backgroundColor: S.accentSolid,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "600" }}>保存设置</Text>
        </Button>
      </View>
    </View>
  );
}
