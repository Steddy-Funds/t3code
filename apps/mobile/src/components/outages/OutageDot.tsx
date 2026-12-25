import type { OutageTone } from "@t3tools/client-runtime/provider-outages";
import type { ReactNode } from "react";
import { View } from "react-native";

import { cn } from "../../lib/cn";

export function OutageDot(props: { readonly tone: OutageTone; readonly corner?: boolean }) {
  return (
    <View
      pointerEvents="none"
      className={cn(
        "size-2 shrink-0 rounded-full",
        props.tone === "act"
          ? "bg-danger-foreground"
          : "border-2 border-foreground-muted bg-screen",
        props.corner && "absolute -top-0.5 -right-0.5",
      )}
    />
  );
}

export function WithOutageDot(props: {
  readonly tone: OutageTone | null | undefined;
  readonly children: ReactNode;
}) {
  return (
    <View>
      {props.children}
      {props.tone ? <OutageDot tone={props.tone} corner /> : null}
    </View>
  );
}
