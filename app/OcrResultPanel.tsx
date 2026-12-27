import { Image, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import closeIcon from "./assets/icons/close.svg";
import { t, tr } from "./i18n";
import { getTheme } from "./theme";
import { pixTooltip } from "./PixTooltip";
import {
  computeOcrProgressRatio,
  formatOcrProgressText,
  summarizeOcrLayout,
  type OcrBox,
  type OcrFigure,
  type OcrLayoutBlock,
  type OcrViewMode,
} from "./ocrLogic";

export interface OcrResultPanelProps {
  busy: boolean;
  stage?: string;
  progressDone?: number;
  progressTotal?: number;
  elapsedMs: number;
  cached?: boolean;
  error: string | null;
  text: string;
  markdown: string;
  view: OcrViewMode;
  onViewChange: (mode: OcrViewMode) => void;
  blocks: readonly OcrBox[];
  layout: readonly OcrLayoutBlock[];
  figures: readonly OcrFigure[];
  overlayVisible: boolean;
  onToggleOverlay: () => void;
  selectedIndices: readonly number[];
  onClearSelection: () => void;
  onSelectAll: () => void;
  onCopy: () => void;
  onCopyAndFinish?: () => void;
  onExportMarkdown?: () => void;
  onRerun: () => void;
  onClose: () => void;
  style?: Record<string, unknown>;
  scrollMaxHeight?: number;
}

/**
 * Shared offline OCR result panel used by both ViewerWindow and Screenshot Overlay
 * so both surfaces offer identical capabilities (progress, Markdown/Plain Text,
 * Stage B layout summary, Live Text box selection, cached badge, and re-run).
 */
export function OcrResultPanel(props: OcrResultPanelProps) {
  const V = getTheme();
  const hasContent = Boolean(props.text.trim() || props.markdown.trim());
  const selectedCount = props.selectedIndices.length;
  const hasBoxes = props.blocks.length > 0;
  const summary = summarizeOcrLayout(props.layout, props.figures);
  const progressRatio = computeOcrProgressRatio(props.stage, props.progressDone, props.progressTotal);
  const progressText = formatOcrProgressText(props.stage, props.progressDone, props.progressTotal, tr);

  const primaryCopyLabel =
    selectedCount > 0
      ? tr(`复制选中 (${selectedCount})`, `Copy selected (${selectedCount})`)
      : props.view === "markdown"
        ? t("viewer.ocrCopyMd")
        : tr("复制文字", "Copy text");

  return (
    <View
      style={{
        width: 368,
        maxHeight: 440,
        backgroundColor: V.bgElevated,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: V.borderViolet,
        padding: 12,
        gap: 8,
        boxShadow: [{ x: 0, y: 8, blur: 24, color: "rgba(0, 0, 0, 0.55)" }],
        ...(props.style ?? {}),
      }}
    >
      {/* Header row */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
          <Text style={{ color: V.violetTint, fontSize: 12, fontWeight: "600", numberOfLines: 1, textOverflow: "ellipsis" }}>
            {props.busy
              ? progressText
              : props.cached
                ? tr("离线 OCR · 缓存命中", "Offline OCR · Cached")
                : tr(`离线 OCR · ${Math.round(props.elapsedMs)}ms`, `Offline OCR · ${Math.round(props.elapsedMs)}ms`)}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Button
            onPress={props.onRerun}
            disabled={props.busy}
            tooltip={pixTooltip(tr("忽略缓存重新识别", "Re-run OCR bypassing cache"))}
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{
              height: 22,
              paddingLeft: 7,
              paddingRight: 7,
              borderRadius: 5,
              backgroundColor: V.bgCard,
              borderWidth: 1,
              borderColor: V.borderHairline,
              justifyContent: "center",
              opacity: props.busy ? 0.45 : 1,
            }}
          >
            <Text style={{ color: V.textSecondary, fontSize: 10.5, fontWeight: "500" }}>
              {tr("重识", "Re-run")}
            </Text>
          </Button>
          <Button
            onPress={props.onClose}
            tooltip={pixTooltip(tr("关闭 OCR 面板", "Close OCR panel"))}
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{ width: 22, height: 22, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: V.bgCard }}
          >
            <Image src={closeIcon} style={{ width: 10, height: 10, tintColor: V.textSecondary }} />
          </Button>
        </View>
      </View>

      {/* Progress bar while running */}
      {props.busy ? (
        <View style={{ height: 4, borderRadius: 2, backgroundColor: V.bgCard, overflow: "hidden" }}>
          <View
            style={{
              height: 4,
              width: `${Math.round(progressRatio * 100)}%`,
              backgroundColor: V.accentSolid,
              borderRadius: 2,
            }}
          />
        </View>
      ) : null}

      {/* View mode + Live Text overlay controls */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {(["markdown", "text"] as const).map((mode) => {
          const active = props.view === mode;
          return (
            <Button
              onPress={() => props.onViewChange(mode)}
              disabled={props.busy || !hasContent}
              hoverStyle={{ backgroundColor: active ? V.accentHover : V.ghostHover }}
              style={{
                height: 24,
                paddingLeft: 8,
                paddingRight: 8,
                borderRadius: 5,
                backgroundColor: active ? V.accentSoft : V.bgCard,
                borderWidth: 1,
                borderColor: active ? V.borderViolet : V.borderHairline,
                justifyContent: "center",
                opacity: props.busy || !hasContent ? 0.45 : 1,
              }}
            >
              <Text style={{ color: active ? V.violetTint : V.textSecondary, fontSize: 10.5, fontWeight: active ? "600" : "500" }}>
                {mode === "markdown" ? "Markdown" : t("viewer.ocrText")}
              </Text>
            </Button>
          );
        })}

        {hasBoxes ? (
          <Button
            onPress={props.onToggleOverlay}
            disabled={props.busy}
            tooltip={pixTooltip(tr("在原图上显示可点击选中的文字框", "Toggle clickable text boxes on the image"))}
            hoverStyle={{ backgroundColor: props.overlayVisible ? V.accentHover : V.ghostHover }}
            style={{
              height: 24,
              paddingLeft: 8,
              paddingRight: 8,
              borderRadius: 5,
              backgroundColor: props.overlayVisible ? V.accentSoft : V.bgCard,
              borderWidth: 1,
              borderColor: props.overlayVisible ? V.borderViolet : V.borderHairline,
              justifyContent: "center",
              opacity: props.busy ? 0.45 : 1,
            }}
          >
            <Text style={{ color: props.overlayVisible ? V.violetTint : V.textSecondary, fontSize: 10.5, fontWeight: props.overlayVisible ? "600" : "500" }}>
              {props.overlayVisible ? tr("隐藏热区", "Hide boxes") : tr("原文热区", "Text boxes")}
            </Text>
          </Button>
        ) : null}

        {hasBoxes && props.overlayVisible ? (
          <Button
            onPress={selectedCount > 0 ? props.onClearSelection : props.onSelectAll}
            disabled={props.busy}
            hoverStyle={{ backgroundColor: V.ghostHover }}
            style={{
              height: 24,
              paddingLeft: 7,
              paddingRight: 7,
              borderRadius: 5,
              backgroundColor: V.bgCard,
              borderWidth: 1,
              borderColor: V.borderHairline,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>
              {selectedCount > 0 ? tr("清空选中", "Clear") : tr("全选框", "Select all")}
            </Text>
          </Button>
        ) : null}
      </View>

      {/* Primary action row: Copy / Copy & Finish / Export .md */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Button
          onPress={props.onCopy}
          disabled={props.busy || (!hasContent && selectedCount === 0)}
          hoverStyle={{ backgroundColor: V.accentHover }}
          style={{
            height: 24,
            paddingLeft: 9,
            paddingRight: 9,
            borderRadius: 5,
            backgroundColor: V.accentSolid,
            justifyContent: "center",
            opacity: props.busy || (!hasContent && selectedCount === 0) ? 0.45 : 1,
          }}
        >
          <Text style={{ color: V.textOnAccent, fontSize: 10.5, fontWeight: "600" }}>
            {primaryCopyLabel}
          </Text>
        </Button>

        {props.onCopyAndFinish ? (
          <Button
            onPress={props.onCopyAndFinish}
            disabled={props.busy || (!hasContent && selectedCount === 0)}
            hoverStyle={{ backgroundColor: V.accentHover }}
            style={{
              height: 24,
              paddingLeft: 9,
              paddingRight: 9,
              borderRadius: 5,
              backgroundColor: V.accentSoft,
              borderWidth: 1,
              borderColor: V.borderViolet,
              justifyContent: "center",
              opacity: props.busy || (!hasContent && selectedCount === 0) ? 0.45 : 1,
            }}
          >
            <Text style={{ color: V.violetTint, fontSize: 10.5, fontWeight: "600" }}>
              {selectedCount > 0 ? tr("复制选中并完成", "Copy & finish") : tr("复制并完成", "Copy & finish")}
            </Text>
          </Button>
        ) : null}

        <View style={{ flex: 1 }} />

        {props.onExportMarkdown ? (
          <Button
            onPress={props.onExportMarkdown}
            disabled={props.busy || !hasContent}
            hoverStyle={{ backgroundColor: V.accentHover }}
            style={{
              height: 24,
              paddingLeft: 9,
              paddingRight: 9,
              borderRadius: 5,
              backgroundColor: V.bgCard,
              borderWidth: 1,
              borderColor: V.borderViolet,
              justifyContent: "center",
              opacity: props.busy || !hasContent ? 0.45 : 1,
            }}
          >
            <Text style={{ color: V.violetTint, fontSize: 10.5, fontWeight: "600" }}>
              {t("viewer.ocrExportMd")}
            </Text>
          </Button>
        ) : null}
      </View>

      {/* Stage B layout summary */}
      {!props.busy && !props.error ? (
        <Text style={{ color: V.textMuted, fontSize: 10, numberOfLines: 2 }}>
          {tr(
            `Stage B 版式：${summary.totalBlocks} 块 · 表格 ${summary.tables} · 公式 ${summary.formulas} · 图区块 ${summary.figures}${hasBoxes ? ` · 行框 ${props.blocks.length}` : ""}`,
            `Stage B layout: ${summary.totalBlocks} blocks · ${summary.tables} tables · ${summary.formulas} formulas · ${summary.figures} figures${hasBoxes ? ` · ${props.blocks.length} boxes` : ""}`,
          )}
        </Text>
      ) : null}

      {/* Scrollable OCR content */}
      <Scroll style={{ maxHeight: props.scrollMaxHeight ?? 230 }}>
        {props.busy ? (
          <Text style={{ color: V.textSecondary, fontSize: 12 }}>
            {tr(
              "后台线程正在解码、识别并构建 Markdown / 版式结构，界面保持可响应…",
              "Running OCR and layout analysis in background while keeping UI responsive...",
            )}
          </Text>
        ) : props.error ? (
          <Text style={{ color: V.dangerText, fontSize: 12 }}>{props.error}</Text>
        ) : !hasContent ? (
          <Text style={{ color: V.textSecondary, fontSize: 12 }}>
            {tr("（未检测到可导出的文字或图区块）", "(No text or figure regions detected)")}
          </Text>
        ) : (
          <View style={{ gap: 8 }}>
            <Text style={{ color: V.textPrimary, fontSize: 12 }}>
              {props.view === "markdown" ? (props.markdown || props.text) : props.text}
            </Text>
            {props.figures.length > 0 ? (
              <View style={{ gap: 4, paddingTop: 6, borderTopWidth: 1, borderTopColor: V.borderHairline }}>
                <Text style={{ color: V.textSection, fontSize: 10.5, fontWeight: "600" }}>
                  {tr("图区块（导出 .md 时自动裁剪为 assets）", "Figure blocks (cropped to assets when exporting .md)")}
                </Text>
                {props.figures.map((fig) => (
                  <Text style={{ color: V.textSecondary, fontSize: 10.5 }}>
                    {tr(
                      `图 ${fig.index} · ${fig.width}×${fig.height} @ (${fig.x}, ${fig.y})`,
                      `Figure ${fig.index} · ${fig.width}×${fig.height} @ (${fig.x}, ${fig.y})`,
                    )}
                  </Text>
                ))}
              </View>
            ) : null}
          </View>
        )}
      </Scroll>
    </View>
  );
}
