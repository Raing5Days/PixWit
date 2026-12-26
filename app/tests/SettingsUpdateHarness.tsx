import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { activeLocale } from "../i18n";
import { SettingsWindow } from "../SettingsWindow";

activeLocale.set("zh-CN");
const settingsOpen = signal(false);

function Harness() {
  return (
    <View style={{ flex: 1 }}>
      <View style={{ flexDirection: "row", gap: 8, padding: 8 }}>
        <Button testID="settings-open" onPress={() => settingsOpen.set(true)}>
          <Text>打开设置</Text>
        </Button>
        <Button testID="settings-close" onPress={() => settingsOpen.set(false)}>
          <Text>关闭设置</Text>
        </Button>
        <Button testID="locale-en" onPress={() => activeLocale.set("en-US")}>
          <Text>English</Text>
        </Button>
      </View>
      {settingsOpen() ? <SettingsWindow /> : null}
    </View>
  );
}

mount(Harness);
