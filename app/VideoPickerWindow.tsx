import { Image, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { isAvailable, Window, type WindowRef } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

import closeIcon from "./assets/icons/close.svg";
import folderIcon from "./assets/icons/folder.svg";
import { buildBreadcrumbs } from "./FolderPickerWindow";
import { t, tr } from "./i18n";
import { activeThemeId, getTheme } from "./theme";
import { createVideoPickerWindowOptions } from "./windowOptions";

interface QuickFolderItem {
  id: string;
  label: string;
  path: string;
  kind: string;
}

interface DirEntryItem {
  name: string;
  path: string;
}

interface VideoFileEntry {
  name: string;
  path: string;
  fileSize: number;
}

interface ListVideoEntriesResult {
  ok: boolean;
  path: string;
  parent: string;
  dirs: DirEntryItem[];
  videos: VideoFileEntry[];
  error?: string | null;
}

const quickFolders = signal<QuickFolderItem[]>([]);
const currentPath = signal<string>("");
const parentPath = signal<string>("");
const dirEntries = signal<DirEntryItem[]>([]);
const videoEntries = signal<VideoFileEntry[]>([]);
const selectedVideoPath = signal<string>("");
const listError = signal<string | null>(null);

let activeOnSelect: ((filePath: string) => void) | null = null;
let lastVideoTapPath = "";
let lastVideoTapTs = 0;
let pickerBoundWindow: WindowRef | null = null;
let pickerCloseUnsubscribe: (() => void) | null = null;

function cleanupVideoPicker() {
  activeOnSelect = null;
  quickFolders.set([]);
  dirEntries.set([]);
  currentPath.set("");
  parentPath.set("");
  listError.set(null);
  videoEntries.set([]);
  selectedVideoPath.set("");
  lastVideoTapPath = "";
  lastVideoTapTs = 0;
  pickerCloseUnsubscribe?.();
  pickerCloseUnsubscribe = null;
  pickerBoundWindow = null;
}

function bindVideoPickerClose(win: WindowRef) {
  if (pickerBoundWindow === win) return;
  pickerCloseUnsubscribe?.();
  pickerBoundWindow = win;
  pickerCloseUnsubscribe = win.on("close", cleanupVideoPicker);
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizePathCompare(p: string): string {
  return p.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function formatSize(bytes: number): string {
  if (bytes <= 0) return "--";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function navigateTo(targetPath: string) {
  const res = parseJson<ListVideoEntriesResult>(PixWitCore.listVideoEntries(targetPath), {
    ok: false,
    path: targetPath,
    parent: "",
    dirs: [],
    videos: [],
    error: tr("读取目录失败", "Failed to read directory"),
  });
  currentPath.set(res.path);
  parentPath.set(res.parent);
  dirEntries.set(res.dirs);
  videoEntries.set(res.videos);
  selectedVideoPath.set("");
  listError.set(res.ok ? null : (res.error ?? tr("无法读取目录", "Unable to read directory")));
}

function closeVideoPicker() {
  cleanupVideoPicker();
  if (isAvailable) {
    Window.get("video-picker")?.close();
  }
}

function confirmVideoSelection(explicitPath?: string) {
  const chosen = (explicitPath ?? selectedVideoPath()).trim();
  const cb = activeOnSelect;
  if (!chosen) return;
  closeVideoPicker();
  if (cb) cb(chosen);
}

export function openVideoPicker(options: {
  initialPath?: string;
  onSelect: (filePath: string) => void;
}) {
  activeOnSelect = options.onSelect;
  lastVideoTapPath = "";
  lastVideoTapTs = 0;
  const quick = parseJson<QuickFolderItem[]>(PixWitCore.getQuickFolders(), []);
  quickFolders.set(quick);
  navigateTo(options.initialPath ?? "");

  if (isAvailable) {
    const win = Window.open(VideoPickerWindow, createVideoPickerWindowOptions());
    bindVideoPickerClose(win);
    win.focus();
    setTimeout(() => {
      try {
        PixWitCore.applyThemeIcon(activeThemeId());
      } catch {
        // Ignore outside native runtime
      }
    }, 120);
  }
}

export function VideoPickerWindow() {
  const segments = () => buildBreadcrumbs(currentPath());
  const visibleSegments = () => {
    const all = segments();
    return all.length > 4 ? all.slice(all.length - 4) : all;
  };
  const hasTruncatedBreadcrumbs = () => segments().length > 4;

  const specialFolders = () => quickFolders().filter((q) => q.kind !== "drive");
  const driveFolders = () => quickFolders().filter((q) => q.kind === "drive");

  return (
    <View style={{ flex: 1 }}>
      {(() => {
        const V = getTheme();
        return (
          <View
      style={{
        flex: 1,
        backgroundColor: V.bgDialog,
        borderRadius: 12,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: V.borderCard,
        overflow: "hidden",
        flexDirection: "column",
      }}
    >
      {/* 1. 无边框拖拽标题栏 */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 42,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingLeft: 16,
          paddingRight: 12,
          borderBottomWidth: 1,
          borderBottomColor: V.borderHairline,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Image src={V.brandIcon} style={{ width: 16, height: 16 }} />
          <Text style={{ color: V.textPrimary, fontSize: 13, fontWeight: "600" }}>{t("picker.videoTitle")}</Text>
          <Text style={{ color: V.textMuted, fontSize: 11 }}>MP4 / M4V / MKV / MOV / AVI / WebM</Text>
        </View>
        <Button
          onPress={closeVideoPicker}
          accessibilityLabel={tr("关闭视频选择", "Close video picker")}
          hoverStyle={{ backgroundColor: V.bgHover }}
          style={{ width: 26, height: 26, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
        >
          <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
        </Button>
      </View>

      {/* 2. 面包屑路径导航栏 */}
      <View
        style={{
          height: 38,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          backgroundColor: V.bgBar,
          borderBottomWidth: 1,
          borderBottomColor: V.borderHairline,
        }}
      >
        <Button
          onPress={() => {
            if (parentPath()) navigateTo(parentPath());
          }}
          disabled={!parentPath()}
          hoverStyle={{ backgroundColor: V.bgHover }}
          style={{
            height: 24,
            paddingLeft: 8,
            paddingRight: 8,
            borderRadius: 6,
            backgroundColor: V.bgSubtle,
            justifyContent: "center",
            opacity: parentPath() ? 1 : 0.4,
          }}
        >
          <Text style={{ color: V.textPrimary, fontSize: 11 }}>{t("picker.up")}</Text>
        </Button>

        <View
          style={{
            flex: 1,
            flexShrink: 1,
            height: 26,
            borderRadius: 6,
            backgroundColor: V.bgWell,
            borderWidth: 1,
            borderColor: V.borderHairline,
            paddingLeft: 8,
            paddingRight: 8,
            flexDirection: "row",
            alignItems: "center",
            gap: 2,
            overflow: "hidden",
          }}
        >
          {hasTruncatedBreadcrumbs() ? <Text style={{ color: V.textMuted, fontSize: 11 }}>… ›</Text> : null}
          {visibleSegments().map((seg, idx) => (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              {idx > 0 ? <Text style={{ color: V.textMuted, fontSize: 11 }}>›</Text> : null}
              <Button
                onPress={() => navigateTo(seg.path)}
                hoverStyle={{ backgroundColor: V.bgHover }}
                style={{ height: 20, paddingLeft: 5, paddingRight: 5, borderRadius: 4, justifyContent: "center" }}
              >
                <Text style={{ color: V.textPrimary, fontSize: 11 }}>{seg.label}</Text>
              </Button>
            </View>
          ))}
        </View>
      </View>

      {/* 3. 左右分栏内容区 */}
      <View style={{ flex: 1, flexDirection: "row", overflow: "hidden" }}>
        <View
          style={{
            width: 158,
            backgroundColor: V.bgSidebar,
            borderRightWidth: 1,
            borderRightColor: V.borderHairline,
            padding: 8,
          }}
        >
          <Scroll style={{ flex: 1 }} contentStyle={{ gap: 2 }}>
            <Text style={{ color: V.textMuted, fontSize: 10.5, fontWeight: "600", paddingLeft: 6, paddingBottom: 3 }}>
              {tr("快速访问", "Quick access")}
            </Text>
            {specialFolders().map((item) => {
              const active = normalizePathCompare(currentPath()) === normalizePathCompare(item.path);
              return (
                <Button
                  onPress={() => navigateTo(item.path)}
                  hoverStyle={{ backgroundColor: active ? V.accentSoft : V.bgSubtle }}
                  style={{
                    height: 28,
                    borderRadius: 6,
                    paddingLeft: 8,
                    paddingRight: 8,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 7,
                    backgroundColor: active ? V.accentSoft : "transparent",
                    borderWidth: active ? 1 : 0,
                    borderColor: active ? V.borderViolet : "transparent",
                  }}
                >
                  <Image src={folderIcon} style={{ width: 13, height: 13, tintColor: active ? V.violetTint : V.textSecondary }} />
                  <Text style={{ flex: 1, color: active ? V.textPrimary : V.textSecondary, fontSize: 11.5, numberOfLines: 1, textOverflow: "ellipsis" }}>
                    {item.label}
                  </Text>
                </Button>
              );
            })}

            <View style={{ height: 1, backgroundColor: V.borderHairline, marginTop: 6, marginBottom: 6 }} />
            <Text style={{ color: V.textMuted, fontSize: 10.5, fontWeight: "600", paddingLeft: 6, paddingBottom: 3 }}>
              {tr("此电脑", "This PC")}
            </Text>
            {driveFolders().map((item) => {
              const active = normalizePathCompare(currentPath()) === normalizePathCompare(item.path);
              return (
                <Button
                  onPress={() => navigateTo(item.path)}
                  hoverStyle={{ backgroundColor: active ? V.accentSoft : V.bgSubtle }}
                  style={{
                    height: 28,
                    borderRadius: 6,
                    paddingLeft: 8,
                    paddingRight: 8,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 7,
                    backgroundColor: active ? V.accentSoft : "transparent",
                  }}
                >
                  <Image src={folderIcon} style={{ width: 13, height: 13, tintColor: active ? V.violetTint : V.textSecondary }} />
                  <Text style={{ flex: 1, color: active ? V.textPrimary : V.textSecondary, fontSize: 11.5, numberOfLines: 1 }}>
                    {item.label}
                  </Text>
                </Button>
              );
            })}
          </Scroll>
        </View>

        <View style={{ flex: 1, backgroundColor: V.bgList, padding: 8 }}>
          {listError() ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: V.dangerText, fontSize: 12 }}>{listError()!}</Text>
            </View>
          ) : dirEntries().length === 0 && videoEntries().length === 0 ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: V.textMuted, fontSize: 12 }}>{tr("当前目录无子文件夹或视频文件", "No subfolders or videos in this folder")}</Text>
            </View>
          ) : (
            <Scroll style={{ flex: 1 }} contentStyle={{ gap: 2 }}>
              {dirEntries().map((dir) => (
                <Button
                  onPress={() => navigateTo(dir.path)}
                  hoverStyle={{ backgroundColor: V.bgHover }}
                  style={{
                    height: 30,
                    borderRadius: 6,
                    paddingLeft: 10,
                    paddingRight: 10,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    backgroundColor: "transparent",
                  }}
                >
                  <Image src={folderIcon} style={{ width: 14, height: 14, tintColor: V.textSecondary }} />
                  <Text style={{ flex: 1, color: V.textPrimary, fontSize: 12, numberOfLines: 1, textOverflow: "ellipsis" }}>
                    {dir.name}
                  </Text>
                  <Text style={{ color: V.textMuted, fontSize: 11 }}>{tr("文件夹 ›", "Folder ›")}</Text>
                </Button>
              ))}

              {videoEntries().map((vid) => {
                const selected = normalizePathCompare(selectedVideoPath()) === normalizePathCompare(vid.path);
                return (
                  <Button
                    onPress={() => {
                      const now = Date.now();
                      if (lastVideoTapPath === vid.path && now - lastVideoTapTs <= 360) {
                        lastVideoTapTs = 0;
                        confirmVideoSelection(vid.path);
                        return;
                      }
                      lastVideoTapPath = vid.path;
                      lastVideoTapTs = now;
                      selectedVideoPath.set(vid.path);
                    }}
                    hoverStyle={{ backgroundColor: selected ? V.accentSoft : V.bgHover }}
                    style={{
                      height: 32,
                      borderRadius: 6,
                      paddingLeft: 10,
                      paddingRight: 10,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      backgroundColor: selected ? V.accentSoft : "transparent",
                      borderWidth: selected ? 1 : 0,
                      borderColor: selected ? V.borderViolet : "transparent",
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, flexShrink: 1 }}>
                      <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: selected ? V.accentHover : V.violetTint }} />
                      <Text style={{ flex: 1, color: V.textPrimary, fontSize: 12, fontWeight: selected ? "600" : "400", numberOfLines: 1, textOverflow: "ellipsis" }}>
                        {vid.name}
                      </Text>
                    </View>
                    <Text style={{ color: V.textMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                      {formatSize(vid.fileSize)}
                    </Text>
                  </Button>
                );
              })}
            </Scroll>
          )}
        </View>
      </View>

      {/* 4. 底部确认栏 */}
      <View
        style={{
          height: 50,
          backgroundColor: V.bgBar,
          borderTopWidth: 1,
          borderTopColor: V.borderHairline,
          paddingLeft: 14,
          paddingRight: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <Text style={{ flex: 1, color: V.textSecondary, fontSize: 11.5, numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
          {selectedVideoPath()
            ? tr(`已选中：${selectedVideoPath()}`, `Selected: ${selectedVideoPath()}`)
            : tr("单击选中视频，双击或点右侧按钮载入剪辑", "Select a video; double-click or use the button to edit")}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Button
            onPress={closeVideoPicker}
            hoverStyle={{ backgroundColor: V.bgHover }}
            style={{
              height: 30,
              paddingLeft: 14,
              paddingRight: 14,
              borderRadius: 7,
              backgroundColor: V.bgSubtle,
              borderWidth: 1,
              borderColor: V.borderHairline,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.textPrimary, fontSize: 12 }}>{t("picker.cancel")}</Text>
          </Button>
          <Button
            onPress={() => confirmVideoSelection()}
            disabled={!selectedVideoPath()}
            hoverStyle={{ backgroundColor: V.accentHover }}
            activeStyle={{ backgroundColor: V.accentActive }}
            style={{
              height: 30,
              paddingLeft: 16,
              paddingRight: 16,
              borderRadius: 7,
              backgroundColor: V.accentSolid,
              justifyContent: "center",
              opacity: selectedVideoPath() ? 1 : 0.45,
            }}
          >
            <Text style={{ color: V.textOnAccent, fontSize: 12, fontWeight: "600" }}>{tr("打开视频", "Open video")}</Text>
          </Button>
        </View>
      </View>
    </View>
        );
      })()}
    </View>
  );
}
