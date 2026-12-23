import { groupIconColorLabels } from "@t3tools/client-runtime/thread-group-editor";
import { ProjectIconColor } from "@t3tools/contracts";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { ThreadGroupIcon } from "./ThreadGroupIcon";

export function IconColorGrid(props: {
  readonly value: ProjectIconColor;
  readonly onChange: (color: ProjectIconColor) => void;
}) {
  const m = useMessages();
  return (
    <View className="flex-row flex-wrap">
      {ProjectIconColor.literals.map((color) => (
        <Pressable
          key={color}
          accessibilityRole="button"
          accessibilityLabel={m(groupIconColorLabels[color])}
          accessibilityState={{ selected: props.value === color }}
          className="size-[44px] items-center justify-center"
          onPress={() => props.onChange(color)}
        >
          <View
            className="size-8 items-center justify-center rounded-full"
            style={{
              borderColor: PROJECT_ICON_COLORS[color],
              borderWidth: props.value === color ? 2 : 0,
            }}
          >
            <View
              className="size-6 rounded-full"
              style={{ backgroundColor: PROJECT_ICON_COLORS[color] }}
            />
          </View>
        </Pressable>
      ))}
    </View>
  );
}

export function LucideIconGrid(props: {
  readonly names: ReadonlyArray<string>;
  readonly value: string | undefined;
  readonly color: ProjectIconColor;
  readonly onChange: (name: string) => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-row flex-wrap">
      {props.names.length === 0 ? (
        <AppText className="text-sm text-foreground-muted">{gt`No results`}</AppText>
      ) : null}
      {props.names.map((name) => (
        <Pressable
          key={name}
          accessibilityRole="button"
          accessibilityLabel={name}
          accessibilityState={{ selected: props.value === name }}
          className={
            props.value === name
              ? "size-[44px] items-center justify-center rounded-xl bg-subtle"
              : "size-[44px] items-center justify-center"
          }
          onPress={() => props.onChange(name)}
        >
          <ThreadGroupIcon icon={{ kind: "lucide", name, color: props.color }} size={22} />
        </Pressable>
      ))}
    </View>
  );
}
