import { Image, Text, View } from "nsh";
import { Button } from "nsh/base";
import translateIcon from "./assets/icons/translate.svg";
import { tr } from "./i18n";
import { pixTooltip } from "./PixTooltip";
import { getTheme } from "./theme";

export function selectionTranslateNotice(): string {
  return tr("翻译功能待接入，当前选区保持不变", "Translation is not available yet. Your selection is unchanged.");
}

export function SelectionTranslateButton(props: { onPress: (message: string) => void }) {
  return (
    <View>
      {(() => {
        const T = getTheme();
        return (
          <Button
            onPress={() => props.onPress(selectionTranslateNotice())}
            tooltip={pixTooltip(tr("翻译（功能待接入）", "Translate (not available yet)"))}
            accessibilityLabel={tr("翻译", "Translate")}
            hoverStyle={{ backgroundColor: T.accentSoftBg }}
            activeStyle={{ transform: [{ scale: 0.94 }] }}
            style={{
              height: 28,
              paddingLeft: 8,
              paddingRight: 9,
              borderRadius: 7,
              backgroundColor: T.accentSoft,
              borderWidth: 1,
              borderColor: T.borderViolet,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              transitionProperty: "background-color, border-color, opacity, transform",
              transitionDuration: "110ms",
              transitionTimingFunction: "ease-out",
            }}
          >
            <Image src={translateIcon} style={{ width: 13, height: 13, tintColor: T.violetTint }} />
            <Text style={{ color: T.violetTint, fontSize: 11.5, fontWeight: "600" }}>{tr("翻译", "Translate")}</Text>
          </Button>
        );
      })()}
    </View>
  );
}
