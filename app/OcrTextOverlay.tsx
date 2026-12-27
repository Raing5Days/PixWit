import { View } from "nsh";
import { Button } from "nsh/base";
import { getTheme } from "./theme";
import { pixTooltip } from "./PixTooltip";
import { mapOcrBoxToStageRect, type OcrBox, type StageRect } from "./ocrLogic";

export interface OcrTextOverlayProps {
  visible: boolean;
  blocks: readonly OcrBox[];
  imageWidth: number;
  imageHeight: number;
  displayRect: StageRect;
  selectedIndices: readonly number[];
  onToggleIndex: (index: number) => void;
}

/**
 * Interactive Live Text overlay shared by both ViewerWindow (image stage)
 * and App (screenshot selection overlay). Click any recognized text box
 * to toggle selection for reading-order copy.
 */
export function OcrTextOverlay(props: OcrTextOverlayProps) {
  if (
    !props.visible ||
    props.blocks.length === 0 ||
    props.imageWidth <= 0 ||
    props.imageHeight <= 0 ||
    props.displayRect.width <= 0 ||
    props.displayRect.height <= 0
  ) {
    return null;
  }

  const T = getTheme();
  const selectedSet = new Set(props.selectedIndices);

  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        pointerEvents: "box-none",
      }}
    >
      {props.blocks.map((box, idx) => {
        const rect = mapOcrBoxToStageRect(box, props.imageWidth, props.imageHeight, props.displayRect);
        const selected = selectedSet.has(idx);
        return (
          <Button
            onPress={() => props.onToggleIndex(idx)}
            tooltip={pixTooltip(box.text)}
            hoverStyle={{
              backgroundColor: selected ? "rgba(124, 58, 237, 0.36)" : "rgba(124, 58, 237, 0.20)",
              borderColor: T.violetTint,
            }}
            style={{
              position: "absolute",
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
              borderRadius: 3,
              borderWidth: selected ? 1.5 : 1,
              borderColor: selected ? T.accentSolid : "rgba(167, 139, 250, 0.65)",
              backgroundColor: selected ? "rgba(124, 58, 237, 0.28)" : "rgba(124, 58, 237, 0.08)",
            }}
          />
        );
      })}
    </View>
  );
}
