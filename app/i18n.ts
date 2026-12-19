import { signal } from "nsh";

export type AppLocale = "zh-CN" | "en-US";

export const activeLocale = signal<AppLocale>("zh-CN");

const EN: Record<string, string> = {
  "settings.title": "Preferences",
  "settings.appearance": "Appearance & Theme",
  "settings.themeMode": "Appearance mode",
  "settings.mode.dark": "Dark",
  "settings.mode.light": "Light",
  "settings.mode.system": "Follow system",
  "settings.language": "Language",
  "settings.language.zh": "简体中文",
  "settings.language.en": "English",
  "settings.captureShortcut": "Global capture shortcut",
  "settings.captureShortcut.desc": "Triggers freeze overlay, window probe and region selection",
  "settings.captureShortcut.change": "Change",
  "settings.captureShortcut.recording": "Press new shortcut…",
  "settings.captureShortcut.hint": "Press a combination with Ctrl / Alt / Shift / Win. Esc cancels.",
  "settings.captureShortcut.reset": "Reset to Alt+W",
  "settings.capsule": "Show floating capsule on desktop",
  "settings.capsule.desc": "When off, capsule is hidden; use capture shortcut and tray",
  "settings.launchAtLogin": "Launch at login",
  "settings.launchAtLogin.desc": "Stay quietly in system tray after Windows sign-in",
  "settings.theme.title": "Current theme: %{name}",
  "settings.theme.desc": "Syncs app palette, tray icon, taskbar icon and media association icon",
  "viewer.localInsight": "Local insight",
  "viewer.ocrMarkdown": "Markdown",
  "viewer.ocrText": "Plain text",
  "viewer.ocrExportMd": "Export .md",
  "viewer.ocrCopyMd": "Copy Markdown",
  "viewer.perspective": "Perspective",
  "viewer.print": "Print",
  "viewer.perspective.reset": "Reset",
  "viewer.perspective.apply": "Apply",
  "viewer.perspective.hint": "Drag the four corners, Enter applies, Esc cancels",
  "editor.speed": "Speed",
  "editor.timeline": "Timeline",
  "editor.snap": "Snap to keyframes",
  "editor.multiCut": "Multi-segment cut",
};

const ZH: Record<string, string> = {
  "settings.title": "偏好设置",
  "settings.appearance": "外观与主题",
  "settings.themeMode": "外观模式",
  "settings.mode.dark": "深色",
  "settings.mode.light": "浅色",
  "settings.mode.system": "跟随系统",
  "settings.language": "界面语言",
  "settings.language.zh": "简体中文",
  "settings.language.en": "English",
  "settings.captureShortcut": "全局截图快捷键",
  "settings.captureShortcut.desc": "触发冻结遮罩、窗口探测与区域选区",
  "settings.captureShortcut.change": "更改",
  "settings.captureShortcut.recording": "请按下新快捷键…",
  "settings.captureShortcut.hint": "按下包含 Ctrl / Alt / Shift / Win 的组合键，Esc 取消",
  "settings.captureShortcut.reset": "恢复 Alt+W",
  "settings.capsule": "显示桌面右侧悬浮胶囊",
  "settings.capsule.desc": "关闭后彻底隐藏悬浮胶囊，仅通过截图快捷键与托盘使用",
  "settings.launchAtLogin": "开机自动启动",
  "settings.launchAtLogin.desc": "登录 Windows 后静默常驻系统托盘",
  "settings.theme.title": "当前主题：%{name}",
  "settings.theme.desc": "同步切换应用配色、托盘图标、任务栏图标与媒体关联图标",
  "viewer.localInsight": "本地解读",
  "viewer.ocrMarkdown": "Markdown",
  "viewer.ocrText": "纯文本",
  "viewer.ocrExportMd": "导出 .md",
  "viewer.ocrCopyMd": "复制 Markdown",
  "viewer.perspective": "透视校正",
  "viewer.print": "打印",
  "viewer.perspective.reset": "重置",
  "viewer.perspective.apply": "应用",
  "viewer.perspective.hint": "拖动四个角点，Enter 应用，Esc 取消",
  "editor.speed": "倍速",
  "editor.timeline": "时间线",
  "editor.snap": "吸附关键帧",
  "editor.multiCut": "多段删减",
};

export function normalizeLocale(raw: unknown): AppLocale {
  return typeof raw === "string" && raw.trim().toLowerCase().startsWith("en") ? "en-US" : "zh-CN";
}

export function t(key: string): string {
  if (activeLocale() === "en-US" && key in EN) return EN[key];
  if (key in ZH) return ZH[key];
  return key;
}

export function interpolate(template: string, params: Record<string, string>): string {
  let out = template;
  for (const [k, v] of Object.entries(params)) {
    out = out.split(`%{${k}}`).join(v);
  }
  return out;
}

export function translateWithLocale(locale: AppLocale, key: string): string {
  if (locale === "en-US" && key in EN) return EN[key];
  if (key in ZH) return ZH[key];
  return key;
}
