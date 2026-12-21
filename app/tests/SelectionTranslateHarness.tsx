import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { SelectionTranslateButton } from "../SelectionTranslateButton";
import { activeLocale } from "../i18n";
import { activeThemeId, activeThemeMode, THEME_LIST } from "../theme";

activeLocale.set("zh-CN");
activeThemeId.set(THEME_LIST[0].id);
activeThemeMode.set("dark");
const message = signal("");
let themeIndex = 0;

function Harness() {
  return (
    <View style={{ padding: 12, gap: 12 }}>
      <View style={{ flexDirection: "row", gap: 4 }}>
        <Button accessibilityLabel="OCR" onPress={() => message.set("OCR")}><Text>OCR</Text></Button>
        <SelectionTranslateButton onPress={(notice) => message.set(notice)} />
        <Button accessibilityLabel="录屏" onPress={() => message.set("录屏")}><Text>录屏</Text></Button>
        <Button accessibilityLabel="长截图" onPress={() => message.set("长截图")}><Text>长截图</Text></Button>
      </View>
      <Button accessibilityLabel="下一主题" onPress={() => {
        themeIndex = (themeIndex + 1) % (THEME_LIST.length * 2);
        activeThemeId.set(THEME_LIST[themeIndex % THEME_LIST.length].id);
        activeThemeMode.set(themeIndex < THEME_LIST.length ? "dark" : "light");
      }}><Text>下一主题</Text></Button>
      <Button accessibilityLabel="English" onPress={() => activeLocale.set("en-US")}><Text>English</Text></Button>
      <Text>{message()}</Text>
    </View>
  );
}

mount(Harness);
