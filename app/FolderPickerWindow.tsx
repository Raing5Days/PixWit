import { Image, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { isAvailable, Window } from "nsh/desktop";
import { PixWitCore } from "pixwit-native";

import closeIcon from "./assets/icons/close.svg";
import folderIcon from "./assets/icons/folder.svg";
import { createFolderPickerWindowOptions } from "./windowOptions";

interface QuickFolderItem {
  id: string;
  label: string;
  path: string;
  kind: "history" | "special" | "drive" | string;
}

interface DirEntryItem {
  name: string;
  path: string;
}

interface ListDirsResult {
  ok: boolean;
  path: string;
  parent: string;
  dirs: DirEntryItem[];
  error?: string | null;
}

interface CreateFolderResult {
  ok: boolean;
  path: string;
  error?: string | null;
}

interface BreadcrumbSegment {
  label: string;
  path: string;
}

const F = {
  bgDialog: "#14121D",
  bgBar: "#100E18",
  bgSidebar: "#110F1A",
  bgList: "#15131F",
  bgWell: "#0B0A10",
  bgSubtle: "rgba(255, 255, 255, 0.045)",
  bgHover: "rgba(255, 255, 255, 0.075)",
  accentSolid: "#7C3AED",
  accentHover: "#8B5CF6",
  accentActive: "#6D28D9",
  accentSoft: "rgba(139, 92, 246, 0.16)",
  borderHairline: "rgba(255, 255, 255, 0.08)",
  borderCard: "rgba(255, 255, 255, 0.12)",
  borderViolet: "rgba(139, 92, 246, 0.40)",
  textPrimary: "#F4F4F5",
  textSecondary: "#9CA3AF",
  textMuted: "#6B7280",
  textSubtle: "#52525B",
  violetTint: "#C4B5FD",
  dangerText: "#FDA4AF",
} as const;

const pickerTitle = signal<string>("选择图片存储文件夹");
const quickFolders = signal<QuickFolderItem[]>([]);
const currentPath = signal<string>("");
const parentPath = signal<string>("");
const dirEntries = signal<DirEntryItem[]>([]);
const selectedPath = signal<string>("");
const listError = signal<string | null>(null);

const showNewFolderRow = signal<boolean>(false);
const newFolderName = signal<string>("");
const createFolderError = signal<string | null>(null);

let activeOnSelect: ((folder: string) => void) | null = null;

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function buildBreadcrumbs(fullPath: string): BreadcrumbSegment[] {
  const normalized = fullPath.trim().replace(/\//g, "\\");
  if (!normalized) return [];

  const parts = normalized.split("\\").filter(Boolean);
  if (parts.length === 0) return [];

  const segments: BreadcrumbSegment[] = [];
  let acc = "";
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (i === 0 && /^[A-Za-z]:$/.test(part)) {
      acc = `${part}\\`;
    } else if (acc.endsWith("\\")) {
      acc = `${acc}${part}`;
    } else {
      acc = acc ? `${acc}\\${part}` : part;
    }
    segments.push({ label: part, path: acc });
  }
  return segments;
}

function normalizePathCompare(p: string): string {
  return p.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function navigateTo(targetPath: string) {
  const res = parseJson<ListDirsResult>(PixWitCore.listDirectoryEntries(targetPath), {
    ok: false,
    path: targetPath,
    parent: "",
    dirs: [],
    error: "读取目录失败",
  });
  currentPath.set(res.path);
  parentPath.set(res.parent);
  dirEntries.set(res.dirs);
  selectedPath.set("");
  listError.set(res.ok ? null : (res.error ?? "无法读取目录"));
}

function closePickerWindow() {
  activeOnSelect = null;
  showNewFolderRow.set(false);
  newFolderName.set("");
  createFolderError.set(null);
  if (isAvailable) {
    Window.get("folder-picker")?.close();
  }
}

function confirmSelection() {
  const chosen = (selectedPath() || currentPath()).trim();
  const cb = activeOnSelect;
  closePickerWindow();
  if (chosen && cb) {
    cb(chosen);
  }
}

function handleCreateNewFolder() {
  const name = newFolderName().trim();
  if (!name) {
    createFolderError.set("请输入文件夹名称");
    return;
  }
  const res = parseJson<CreateFolderResult>(PixWitCore.createDirectory(currentPath(), name), {
    ok: false,
    path: "",
    error: "创建失败",
  });
  if (!res.ok) {
    createFolderError.set(res.error ?? "创建失败");
    return;
  }
  showNewFolderRow.set(false);
  newFolderName.set("");
  createFolderError.set(null);
  navigateTo(res.path);
}

export function openFolderPicker(options: {
  title?: string;
  initialPath?: string;
  onSelect: (folder: string) => void;
}) {
  pickerTitle.set(options.title ?? "选择图片存储文件夹");
  activeOnSelect = options.onSelect;
  showNewFolderRow.set(false);
  newFolderName.set("");
  createFolderError.set(null);

  const quick = parseJson<QuickFolderItem[]>(PixWitCore.getQuickFolders(), []);
  quickFolders.set(quick);
  navigateTo(options.initialPath ?? "");

  if (isAvailable) {
    const win = Window.open(FolderPickerWindow, createFolderPickerWindowOptions());
    win.focus();
  }
}

export function FolderPickerWindow() {
  const segments = () => buildBreadcrumbs(currentPath());
  const visibleSegments = () => {
    const all = segments();
    return all.length > 4 ? all.slice(all.length - 4) : all;
  };
  const hasTruncatedBreadcrumbs = () => segments().length > 4;

  const specialFolders = () => quickFolders().filter((q) => q.kind !== "drive");
  const driveFolders = () => quickFolders().filter((q) => q.kind === "drive");

  const renderQuickRow = (item: QuickFolderItem) => {
    const active = normalizePathCompare(currentPath()) === normalizePathCompare(item.path);
    return (
      <Button
        onPress={() => navigateTo(item.path)}
        hoverStyle={{ backgroundColor: active ? F.accentSoft : "rgba(255, 255, 255, 0.05)" }}
        style={{
          height: 30,
          borderRadius: 6,
          paddingLeft: 8,
          paddingRight: 8,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: active ? F.accentSoft : "transparent",
          borderWidth: active ? 1 : 0,
          borderColor: active ? F.borderViolet : "transparent",
        }}
      >
        <Image
          src={folderIcon}
          style={{ width: 14, height: 14, tintColor: active ? F.violetTint : F.textSecondary }}
        />
        <Text
          style={{
            flex: 1,
            flexShrink: 1,
            color: active ? F.textPrimary : "#D4D4D8",
            fontSize: 12,
            fontWeight: active ? "600" : "500",
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {item.label}
        </Text>
      </Button>
    );
  };

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: F.bgDialog,
        borderRadius: 12,
        borderCurve: "continuous",
        borderWidth: 1,
        borderColor: F.borderCard,
        overflow: "hidden",
        flexDirection: "column",
      }}
    >
      {/* 1. 顶部拖拽标题栏 */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: 44,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingLeft: 16,
          paddingRight: 12,
          borderBottomWidth: 1,
          borderBottomColor: F.borderHairline,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Image src={folderIcon} style={{ width: 14, height: 14, tintColor: F.violetTint }} />
          <Text style={{ color: F.textPrimary, fontSize: 13, fontWeight: "600" }}>{pickerTitle()}</Text>
        </View>
        <Button
          onPress={closePickerWindow}
          accessibilityLabel="关闭文件夹选择"
          hoverStyle={{ backgroundColor: F.bgHover }}
          style={{
            width: 26,
            height: 26,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: F.textSecondary }} />
        </Button>
      </View>

      {/* 2. 面包屑路径导航栏 */}
      <View
        style={{
          height: 40,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 12,
          paddingRight: 12,
          backgroundColor: F.bgBar,
          borderBottomWidth: 1,
          borderBottomColor: F.borderHairline,
        }}
      >
        <Button
          onPress={() => {
            if (parentPath()) navigateTo(parentPath());
          }}
          disabled={!parentPath()}
          accessibilityLabel="返回上一级"
          tooltip="返回上一级目录"
          hoverStyle={{ backgroundColor: F.bgHover }}
          disabledStyle={{ opacity: 0.32 }}
          style={{
            width: 26,
            height: 26,
            borderRadius: 6,
            backgroundColor: F.bgSubtle,
            borderWidth: 1,
            borderColor: F.borderHairline,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: "#D4D4D8", fontSize: 12, fontWeight: "600" }}>↑</Text>
        </Button>

        <View
          style={{
            flex: 1,
            flexShrink: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 2,
            overflow: "hidden",
          }}
        >
          {hasTruncatedBreadcrumbs() ? (
            <>
              <Text style={{ color: F.textMuted, fontSize: 11, paddingLeft: 4, paddingRight: 2 }}>...</Text>
              <Text style={{ color: F.textSubtle, fontSize: 11 }}>›</Text>
            </>
          ) : null}
          {visibleSegments().map((seg, idx, arr) => {
            const isLast = idx === arr.length - 1;
            return (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: isLast ? 1 : 0 }}>
                <Button
                  onPress={() => navigateTo(seg.path)}
                  hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.07)" }}
                  style={{
                    height: 24,
                    paddingLeft: 7,
                    paddingRight: 7,
                    borderRadius: 5,
                    justifyContent: "center",
                    flexShrink: isLast ? 1 : 0,
                  }}
                >
                  <Text
                    style={{
                      color: isLast ? F.textPrimary : F.textSecondary,
                      fontSize: 11.5,
                      fontWeight: isLast ? "600" : "500",
                      numberOfLines: 1,
                      textOverflow: "ellipsis",
                    }}
                  >
                    {seg.label}
                  </Text>
                </Button>
                {!isLast ? <Text style={{ color: F.textSubtle, fontSize: 11 }}>›</Text> : null}
              </View>
            );
          })}
        </View>

        <Button
          onPress={() => {
            showNewFolderRow.set(!showNewFolderRow());
            createFolderError.set(null);
          }}
          accessibilityLabel="新建文件夹"
          hoverStyle={{ backgroundColor: F.bgHover }}
          style={{
            height: 26,
            paddingLeft: 8,
            paddingRight: 8,
            borderRadius: 6,
            backgroundColor: showNewFolderRow() ? F.accentSoft : F.bgSubtle,
            borderWidth: 1,
            borderColor: showNewFolderRow() ? F.borderViolet : F.borderHairline,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: showNewFolderRow() ? F.violetTint : "#D4D4D8", fontSize: 11 }}>+ 新建</Text>
        </Button>
      </View>

      {/* 可选：内联新建文件夹输入框 */}
      {showNewFolderRow() ? (
        <View
          style={{
            backgroundColor: "#12101B",
            borderBottomWidth: 1,
            borderBottomColor: F.borderHairline,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 7,
            paddingBottom: 7,
            gap: 4,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Input
              value={newFolderName()}
              placeholder="输入新文件夹名称..."
              onChange={(e) => {
                newFolderName.set(e.value);
                createFolderError.set(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  handleCreateNewFolder();
                }
              }}
              style={{
                flex: 1,
                height: 26,
                backgroundColor: F.bgWell,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: F.borderViolet,
                paddingLeft: 8,
                paddingRight: 8,
                fontSize: 11.5,
                color: F.textPrimary,
              }}
            />
            <Button
              onPress={handleCreateNewFolder}
              hoverStyle={{ backgroundColor: F.accentHover }}
              style={{
                height: 26,
                paddingLeft: 10,
                paddingRight: 10,
                borderRadius: 6,
                backgroundColor: F.accentSolid,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600" }}>创建</Text>
            </Button>
            <Button
              onPress={() => {
                showNewFolderRow.set(false);
                newFolderName.set("");
                createFolderError.set(null);
              }}
              hoverStyle={{ backgroundColor: F.bgHover }}
              style={{
                height: 26,
                paddingLeft: 8,
                paddingRight: 8,
                borderRadius: 6,
                backgroundColor: F.bgSubtle,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: F.textSecondary, fontSize: 11 }}>取消</Text>
            </Button>
          </View>
          {createFolderError() ? (
            <Text style={{ color: F.dangerText, fontSize: 10.5 }}>{createFolderError()}</Text>
          ) : null}
        </View>
      ) : null}

      {/* 3. 主体分栏：左侧快速访问 + 右侧单列目录 */}
      <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
        {/* 左侧快速访问侧栏 */}
        <View
          style={{
            width: 158,
            flexShrink: 0,
            backgroundColor: F.bgSidebar,
            borderRightWidth: 1,
            borderRightColor: F.borderHairline,
          }}
        >
          <Scroll style={{ flex: 1 }} contentStyle={{ padding: 8, gap: 2 }}>
            <Text
              style={{
                fontSize: 10,
                fontWeight: "600",
                letterSpacing: 0.5,
                color: F.textMuted,
                paddingLeft: 8,
                paddingTop: 4,
                paddingBottom: 4,
              }}
            >
              快速访问
            </Text>
            {specialFolders().map(renderQuickRow)}
            {driveFolders().length > 0 ? (
              <View style={{ height: 1, backgroundColor: "rgba(255, 255, 255, 0.06)", marginTop: 4, marginBottom: 4 }} />
            ) : null}
            {driveFolders().map(renderQuickRow)}
          </Scroll>
        </View>

        {/* 右侧单列子目录列表 */}
        <View style={{ flex: 1, minWidth: 0, backgroundColor: F.bgList }}>
          <Scroll style={{ flex: 1 }} contentStyle={{ padding: 8, gap: 2 }}>
            {listError() ? (
              <View style={{ padding: 24, alignItems: "center", gap: 4 }}>
                <Text style={{ color: F.dangerText, fontSize: 12 }}>{listError()}</Text>
                <Text style={{ color: F.textMuted, fontSize: 11 }}>请从左侧切换其他目录</Text>
              </View>
            ) : dirEntries().length === 0 ? (
              <View style={{ paddingTop: 72, alignItems: "center", gap: 6 }}>
                <Text style={{ color: F.textMuted, fontSize: 12 }}>当前目录无子文件夹</Text>
                <Text style={{ color: F.textSubtle, fontSize: 11 }}>可直接点击右下角确认选择当前路径</Text>
              </View>
            ) : (
              dirEntries().map((dir) => {
                const isSelected = selectedPath() === dir.path;
                return (
                  <Button
                    onPress={() => {
                      if (selectedPath() === dir.path) {
                        navigateTo(dir.path);
                      } else {
                        selectedPath.set(dir.path);
                      }
                    }}
                    hoverStyle={{ backgroundColor: isSelected ? F.accentSoft : "rgba(255, 255, 255, 0.055)" }}
                    style={{
                      height: 32,
                      borderRadius: 6,
                      paddingLeft: 10,
                      paddingRight: 10,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      backgroundColor: isSelected ? F.accentSoft : "transparent",
                      borderWidth: isSelected ? 1 : 0,
                      borderColor: isSelected ? F.borderViolet : "transparent",
                    }}
                  >
                    <View style={{ flex: 1, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: 9 }}>
                      <Image
                        src={folderIcon}
                        style={{ width: 15, height: 15, tintColor: isSelected ? F.violetTint : "#8B88A0" }}
                      />
                      <Text
                        style={{
                          flex: 1,
                          flexShrink: 1,
                          color: F.textPrimary,
                          fontSize: 12.5,
                          fontWeight: "500",
                          numberOfLines: 1,
                          textOverflow: "ellipsis",
                        }}
                      >
                        {dir.name}
                      </Text>
                    </View>
                    <Text style={{ color: isSelected ? F.violetTint : F.textSubtle, fontSize: 12, flexShrink: 0 }}>
                      ›
                    </Text>
                  </Button>
                );
              })
            )}
          </Scroll>
        </View>
      </View>

      {/* 4. 底部选中路径井与确认操作 */}
      <View
        style={{
          height: 52,
          backgroundColor: F.bgBar,
          borderTopWidth: 1,
          borderTopColor: F.borderHairline,
          paddingLeft: 14,
          paddingRight: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <View
          style={{
            flex: 1,
            flexShrink: 1,
            height: 30,
            borderRadius: 6,
            backgroundColor: F.bgWell,
            borderWidth: 1,
            borderColor: F.borderHairline,
            paddingLeft: 10,
            paddingRight: 10,
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              color: "#D4D4D8",
              fontSize: 11,
              numberOfLines: 1,
              textOverflow: "ellipsis-middle",
            }}
          >
            {selectedPath() || currentPath() || "未选择路径"}
          </Text>
        </View>

        <View style={{ flexDirection: "row", gap: 8, flexShrink: 0 }}>
          <Button
            onPress={closePickerWindow}
            hoverStyle={{ backgroundColor: "rgba(255, 255, 255, 0.09)" }}
            style={{
              height: 30,
              paddingLeft: 12,
              paddingRight: 12,
              borderRadius: 6,
              backgroundColor: "rgba(255, 255, 255, 0.05)",
              borderWidth: 1,
              borderColor: "rgba(255, 255, 255, 0.09)",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: "#D4D4D8", fontSize: 12, fontWeight: "500" }}>取消</Text>
          </Button>
          <Button
            onPress={confirmSelection}
            hoverStyle={{ backgroundColor: F.accentHover }}
            activeStyle={{ backgroundColor: F.accentActive }}
            style={{
              height: 30,
              paddingLeft: 14,
              paddingRight: 14,
              borderRadius: 6,
              backgroundColor: F.accentSolid,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: "#FFFFFF", fontSize: 12, fontWeight: "600" }}>选择文件夹</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}
