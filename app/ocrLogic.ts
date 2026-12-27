export interface OcrBox {
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  score: number;
}

export interface OcrFigure {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  areaRatio: number;
}

export interface OcrLayoutBlock {
  kind: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrResultData {
  ok: boolean;
  text: string;
  markdown?: string;
  blocks?: OcrBox[];
  layout?: OcrLayoutBlock[];
  figures?: OcrFigure[];
  imageWidth?: number;
  imageHeight?: number;
  cached?: boolean;
  elapsedMs: number;
  error?: string | null;
}

export interface OcrAsyncPoll {
  ready: boolean;
  inFlight: boolean;
  requestId: number;
  stage?: string;
  progressDone?: number;
  progressTotal?: number;
  result: OcrResultData | null;
}

export type OcrViewMode = "markdown" | "text";

export interface StageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface OcrLayoutSummary {
  totalBlocks: number;
  tables: number;
  formulas: number;
  figures: number;
}

/**
 * Formats a concise localized progress string from `AsyncOcrResult` fields.
 */
export function formatOcrProgressText(
  stage: string | undefined,
  done: number | undefined,
  total: number | undefined,
  trFn: (zh: string, en: string) => string = (zh) => zh,
): string {
  const safeDone = Math.max(0, Math.floor(done ?? 0));
  const safeTotal = Math.max(0, Math.floor(total ?? 0));
  if (stage === "recognizing" && safeTotal > 0) {
    return trFn(
      `正在识别文字 (${Math.min(safeDone, safeTotal)}/${safeTotal})…`,
      `Recognizing text (${Math.min(safeDone, safeTotal)}/${safeTotal})...`,
    );
  }
  if (stage === "detecting") {
    return trFn("正在检测文字区域…", "Detecting text regions...");
  }
  return trFn("正在离线识别文字（后台线程）…", "Running offline OCR in background...");
}

/**
 * Computes a 0..1 progress fraction for the OCR progress bar.
 */
export function computeOcrProgressRatio(
  stage: string | undefined,
  done: number | undefined,
  total: number | undefined,
): number {
  if (stage === "done") return 1;
  const safeTotal = Math.max(0, total ?? 0);
  const safeDone = Math.max(0, Math.min(safeTotal, done ?? 0));
  if (stage === "recognizing" && safeTotal > 0) {
    // Reserve 20% for DET and 80% for REC slices.
    return Math.min(0.98, 0.2 + 0.78 * (safeDone / safeTotal));
  }
  return 0.16;
}

/**
 * Computes the rendered image rectangle inside a container using `objectFit: "contain"`.
 */
export function computeContainedImageRect(
  containerWidth: number,
  containerHeight: number,
  imageWidth: number,
  imageHeight: number,
): StageRect {
  const cw = Math.max(0, containerWidth);
  const ch = Math.max(0, containerHeight);
  if (cw <= 0 || ch <= 0 || imageWidth <= 0 || imageHeight <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const scale = Math.min(cw / imageWidth, ch / imageHeight);
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  return {
    left: (cw - width) / 2,
    top: (ch - height) / 2,
    width,
    height,
  };
}

/**
 * Maps an `OcrBox` in source image pixels onto a target display rectangle.
 */
export function mapOcrBoxToStageRect(
  box: Pick<OcrBox, "x" | "y" | "width" | "height">,
  imageWidth: number,
  imageHeight: number,
  displayRect: StageRect,
): StageRect {
  if (imageWidth <= 0 || imageHeight <= 0 || displayRect.width <= 0 || displayRect.height <= 0) {
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  const sx = displayRect.width / imageWidth;
  const sy = displayRect.height / imageHeight;
  return {
    left: displayRect.left + box.x * sx,
    top: displayRect.top + box.y * sy,
    width: Math.max(6, box.width * sx),
    height: Math.max(6, box.height * sy),
  };
}

/**
 * Builds the text string for selected OCR boxes in their natural reading order.
 */
export function buildSelectedOcrText(
  blocks: readonly OcrBox[],
  selectedIndices: readonly number[],
): string {
  if (blocks.length === 0 || selectedIndices.length === 0) return "";
  const uniqueSorted = Array.from(
    new Set(selectedIndices.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < blocks.length)),
  ).sort((a, b) => a - b);
  return uniqueSorted
    .map((idx) => blocks[idx]!.text.trim())
    .filter((s) => s.length > 0)
    .join("\n");
}

/**
 * Resolves the text payload to copy given current view mode and optional Live Text box selection.
 */
export function resolveOcrCopyPayload(params: {
  view: OcrViewMode;
  text: string;
  markdown: string;
  blocks: readonly OcrBox[];
  selectedIndices: readonly number[];
}): { content: string; isSelection: boolean } {
  const selected = buildSelectedOcrText(params.blocks, params.selectedIndices);
  if (selected.length > 0) {
    return { content: selected, isSelection: true };
  }
  const content =
    params.view === "markdown"
      ? (params.markdown.trim() ? params.markdown : params.text)
      : params.text;
  return { content, isSelection: false };
}

/**
 * Summarizes Stage B layout blocks and detected figure regions.
 */
export function summarizeOcrLayout(
  layout: readonly OcrLayoutBlock[],
  figures: readonly OcrFigure[],
): OcrLayoutSummary {
  let tables = 0;
  let formulas = 0;
  for (const b of layout) {
    if (b.kind === "table") tables += 1;
    else if (b.kind === "formula") formulas += 1;
  }
  return {
    totalBlocks: layout.length,
    tables,
    formulas,
    figures: figures.length,
  };
}

/**
 * Picks the default OCR view mode: Markdown when rich structure differs from plain text, else text.
 */
export function pickDefaultOcrView(text: string, markdown: string): OcrViewMode {
  const t = text.trim();
  const m = markdown.trim();
  return m && m !== t ? "markdown" : "text";
}
