import { View } from "react-native";

import { cn } from "../../lib/cn";

const CHIPS = [
  { id: "a", width: 56 },
  { id: "b", width: 52 },
  { id: "c", width: 52 },
  { id: "d", width: 48 },
];
const ROWS = [
  { id: "a", title: "w-4/5", meta: "w-2/5" },
  { id: "b", title: "w-2/3", meta: "w-1/3" },
  { id: "c", title: "w-5/6", meta: "w-1/2" },
  { id: "d", title: "w-3/5", meta: "w-1/3" },
  { id: "e", title: "w-3/4", meta: "w-2/5" },
  { id: "f", title: "w-2/3", meta: "w-1/3" },
  { id: "g", title: "w-4/5", meta: "w-2/5" },
];

/** The list's first load: still shapes where the pin chips and rows will be, so nothing jumps. */
export function ThreadListSkeleton(props: { readonly label: string }) {
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={props.label}>
      <View className="flex-row gap-1.5 px-5 pb-1.5 pt-1">
        {CHIPS.map(({ id, width }) => (
          <View key={id} className="h-[34px] rounded-full bg-subtle" style={{ width }} />
        ))}
      </View>
      {ROWS.map((row) => (
        <View key={row.id}>
          <View className="flex-row gap-2 px-5 py-2.5">
            <View className="size-5 rounded-md bg-subtle" />
            <View className="flex-1 gap-2.5 pt-0.5">
              <View className={cn("h-4 rounded-md bg-subtle", row.title)} />
              <View className="flex-row justify-between">
                <View className={cn("h-3 rounded-md bg-subtle", row.meta)} />
                <View className="h-3 w-10 rounded-md bg-subtle" />
              </View>
            </View>
          </View>
          <View className="ml-5 h-px bg-border-subtle" />
        </View>
      ))}
    </View>
  );
}
