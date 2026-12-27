import { Text } from "nsh";
import { Tooltip } from "nsh/base";
import { getTheme } from "./theme";

/**
 * Renders a themed `nsh/base` Tooltip element for desktop hover/focus hints.
 * NSH requires `tooltip` props to receive a `Tooltip` JSX element rather than a bare string.
 */
export function pixTooltip(text: string) {
  const T = getTheme();
  return (
    <Tooltip
      style={{
        backgroundColor: T.bgElevated,
        borderWidth: 1,
        borderColor: T.borderHairline,
        borderRadius: 6,
        paddingLeft: 8,
        paddingRight: 8,
        paddingTop: 4,
        paddingBottom: 4,
        boxShadow: [{ x: 0, y: 4, blur: 12, color: "rgba(0, 0, 0, 0.35)" }],
      }}
    >
      <Text style={{ color: T.textPrimary, fontSize: 11 }}>{text}</Text>
    </Tooltip>
  );
}
