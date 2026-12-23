import { View } from "react-native";
import type { ReactNode } from "react";

import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { AppText as Text } from "./AppText";
import { Button } from "./Button";

export function EmptyState(props: {
  readonly title: string;
  readonly detail: string;
  /** Shown above the title in the plain variant. */
  readonly icon?: AppSymbolName | undefined;
  readonly actionLabel?: string | undefined;
  readonly actionIcon?: AppSymbolName | undefined;
  readonly onAction?: (() => void) | undefined;
  readonly action?: ReactNode;
  readonly variant?: "card" | "plain";
}) {
  if (props.variant === "plain") {
    return (
      <View className="items-center px-8 py-8">
        {props.icon ? (
          <View className="mb-4 size-13 items-center justify-center rounded-2xl border border-border bg-card">
            <SymbolView name={props.icon} size={24} tintColorClassName="accent-icon-muted" />
          </View>
        ) : null}
        <Text textRole="title" className="text-center font-t3-bold text-foreground">
          {props.title}
        </Text>
        <Text
          textRole="body"
          className="mt-2 text-center font-sans leading-normal text-foreground-muted"
        >
          {props.detail}
        </Text>
        {props.action ? (
          <View className="mt-5">{props.action}</View>
        ) : props.actionLabel && props.onAction ? (
          <View className="mt-5">
            <Button
              tone="primary"
              label={props.actionLabel}
              {...(props.actionIcon ? { icon: props.actionIcon } : {})}
              onPress={props.onAction}
            />
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View className="rounded-[22px] border border-border bg-card p-5">
      <Text textRole="headline" className="font-t3-bold text-foreground">
        {props.title}
      </Text>
      <Text textRole="footnote" className="mt-2 font-sans leading-relaxed text-foreground-muted">
        {props.detail}
      </Text>
      {props.action ? (
        <View className="mt-4 self-start">{props.action}</View>
      ) : props.actionLabel && props.onAction ? (
        <View className="mt-4 self-start">
          <Button tone="primary" label={props.actionLabel} onPress={props.onAction} />
        </View>
      ) : null}
    </View>
  );
}
