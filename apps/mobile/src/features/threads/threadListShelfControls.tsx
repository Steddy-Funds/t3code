import type {
  PullRequestShelfFilter,
  WorkingShelfSort,
} from "@t3tools/client-runtime/state/thread-shelves";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { cn } from "../../lib/cn";
import { useScopeBurnRate } from "../../state/tokenBurnRates";
import type { ReviewShelfCounts } from "./threadList";

const REVIEW_FILTERS: ReadonlyArray<{
  readonly value: PullRequestShelfFilter;
  readonly label: string | Msg;
}> = [
  { value: "all", label: msg({ context: "PR review shelf filter" })`All` },
  { value: "draft", label: msg({ context: "PR review shelf filter" })`Draft` },
  { value: "open", label: msg({ context: "PR review shelf filter" })`Open` },
];

const WORKING_SORTS: ReadonlyArray<{
  readonly value: WorkingShelfSort;
  readonly label: string | Msg;
}> = [
  { value: "recent", label: msg({ context: "working shelf sort" })`Recent` },
  { value: "burn", label: msg({ context: "working shelf sort" })`Burn rate` },
];

export function WorkingShelfBurnRate(props: {
  readonly environmentId: EnvironmentId | null;
  readonly sidebarPane: boolean;
}) {
  const gt = useGT();
  const rate = useScopeBurnRate(props.environmentId);
  if (rate <= 0) return null;
  const formatted = formatTokens(rate);
  const label = `${formatted}/m`;
  return (
    <View
      accessible
      accessibilityLabel={gt`${{ rate: formatted }} tokens per minute`}
      className="flex-row items-center gap-0.5"
    >
      <SymbolView
        name="flame"
        size={11}
        tintColorClassName="accent-warning-foreground"
        type="monochrome"
      />
      <Text
        className={cn(
          "text-xs font-t3-medium tabular-nums",
          props.sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
      >
        {label}
      </Text>
    </View>
  );
}

function ShelfControlPill(props: {
  readonly label: string;
  readonly count?: number;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly sidebarPane: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      hitSlop={{ top: 7, bottom: 7 }}
      className={cn(
        "min-h-[30px] flex-row items-center gap-1 rounded-full px-3 py-1",
        props.selected ? "bg-primary/15" : props.sidebarPane ? "bg-drawer-border/50" : "bg-subtle",
      )}
      style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
    >
      <Text
        className={cn(
          "text-xs font-t3-medium",
          props.selected
            ? "text-primary"
            : props.sidebarPane
              ? "text-drawer-foreground-muted"
              : "text-foreground-muted",
        )}
      >
        {props.label}
      </Text>
      {props.count !== undefined ? (
        <Text
          className={cn(
            "text-xs tabular-nums",
            props.selected
              ? "text-primary/80"
              : props.sidebarPane
                ? "text-drawer-foreground-muted/75"
                : "text-foreground-tertiary",
          )}
        >
          {props.count}
        </Text>
      ) : null}
    </Pressable>
  );
}

const pillRowClassName = (sidebarPane: boolean) =>
  cn("mb-1.5 flex-row flex-wrap items-center gap-1.5", sidebarPane ? "px-3" : "px-5");

export function ReviewShelfFilterPills(props: {
  readonly counts: ReviewShelfCounts;
  readonly filter: PullRequestShelfFilter;
  readonly disabled?: boolean | undefined;
  readonly sidebarPane: boolean;
  readonly onChange: (filter: PullRequestShelfFilter) => void;
}) {
  const m = useMessages();
  return (
    <View className={pillRowClassName(props.sidebarPane)}>
      {REVIEW_FILTERS.map((entry) => (
        <ShelfControlPill
          key={entry.value}
          label={m(entry.label)}
          count={props.counts[entry.value]}
          selected={props.filter === entry.value}
          disabled={props.disabled}
          sidebarPane={props.sidebarPane}
          onPress={() => props.onChange(entry.value)}
        />
      ))}
    </View>
  );
}

export function WorkingShelfSortPills(props: {
  readonly sort: WorkingShelfSort;
  readonly disabled?: boolean | undefined;
  readonly sidebarPane: boolean;
  readonly onChange: (sort: WorkingShelfSort) => void;
}) {
  const m = useMessages();
  return (
    <View className={pillRowClassName(props.sidebarPane)}>
      {WORKING_SORTS.map((entry) => (
        <ShelfControlPill
          key={entry.value}
          label={m(entry.label)}
          selected={props.sort === entry.value}
          disabled={props.disabled}
          sidebarPane={props.sidebarPane}
          onPress={() => props.onChange(entry.value)}
        />
      ))}
    </View>
  );
}

/** Above the list while it shows threads by day: names the order and switches back to shelves. */
export function ThreadListCreatedViewBar(props: {
  readonly sidebarPane: boolean;
  readonly onShowByStatus: () => void;
}) {
  const gt = useGT();
  return (
    <View
      className={cn(
        "flex-row items-center justify-between gap-3 pb-1 pt-1",
        props.sidebarPane ? "px-3" : "px-5",
      )}
    >
      <SegmentedControl
        className="w-[184px]"
        size="compact"
        options={[
          { value: "status", label: gt`By status` },
          { value: "date", label: gt({ context: "thread list view: by date created" })`By date` },
        ]}
        selected="date"
        onSelect={(value) => {
          if (value === "status") props.onShowByStatus();
        }}
      />
      <Text
        className={cn(
          "text-xs",
          props.sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
      >
        {gt`Newest first`}
      </Text>
    </View>
  );
}
