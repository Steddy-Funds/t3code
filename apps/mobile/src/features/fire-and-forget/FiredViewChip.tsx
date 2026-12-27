import { readView, type ComposerContextRecord } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { Sheet } from "../../components/ui/Sheet";
import { resolveFiredView, type FiredViewChipData } from "./firedMessage";

export function FiredViewChip({
  records,
  summaries,
}: {
  readonly records: readonly ComposerContextRecord[] | undefined;
  readonly summaries: readonly (FiredViewChipData & { readonly kind: string })[] | undefined;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const view = resolveFiredView(records, summaries);
  if (!view) return null;

  const details = readView(view.payload);
  const { thread, mail, side, terminal } = details;
  const label = view.label || thread?.title || mail?.title || gt`View`;
  const rows = (
    [
      [gt`Thread`, thread?.title === label ? undefined : thread?.title],
      [gt`In view`, thread?.startsWith],
      [gt`Mail`, mail?.title === label ? undefined : mail?.title],
      [gt`From`, mail?.from?.title],
      [gt`Page`, details.page],
      [gt`Side panel`, side?.showing],
      [gt`Terminal`, terminal ? (terminal.focused ? gt`In focus` : gt`Open`) : null],
      [
        gt`Other threads`,
        details.threadsInView
          ?.filter(
            (item) =>
              item.threadId !== thread?.threadId || item.environmentId !== thread.environmentId,
          )
          .map((item) => item.title)
          .join(", "),
      ],
      [gt`Last link`, details.lastLink?.url],
      [gt`Left out`, details.leftOut?.join(", ")],
    ] as ReadonlyArray<readonly [string, string | null | undefined]>
  ).filter((row): row is readonly [string, string] => Boolean(row[1]));

  return (
    <View className="mt-1.5 items-end">
      <Chip
        size="small"
        icon="desktopcomputer"
        trailingIcon="chevron.right"
        label={label}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <FiredViewSheet
          title={label}
          rows={rows}
          fallback={view.content || gt`No view details available`}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}

function FiredViewSheet({
  title,
  rows,
  fallback,
  onClose,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<readonly [string, string]>;
  readonly fallback: string;
  readonly onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <Sheet title={title} onClose={onClose}>
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-3.5 px-4 pt-3"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 16 }}
      >
        {rows.length > 0 ? (
          rows.map(([name, value]) => (
            <View key={name} className="gap-0.5">
              <Text className="text-xs text-foreground-muted">{name}</Text>
              <Text selectable className="text-sm text-foreground">
                {value}
              </Text>
            </View>
          ))
        ) : (
          <Text className="text-sm text-foreground-secondary">{fallback}</Text>
        )}
      </ScrollView>
    </Sheet>
  );
}
