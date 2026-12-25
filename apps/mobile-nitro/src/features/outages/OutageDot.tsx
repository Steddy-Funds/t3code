import type { OutageTone } from "@t3tools/client-runtime/provider-outages";
import type { ReactNode } from "react";
import { View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";

const SIZE = { width: 8, height: 8, flexShrink: 0 } as const;
const IN_LINE = { ...SIZE, borderWidth: 2 } as const;
const IN_CORNER = { ...IN_LINE, position: "absolute", top: -2, right: -2 } as const;

export function OutageDot(props: { readonly tone: OutageTone; readonly corner?: boolean }) {
  const theme = useTheme();
  return (
    <View
      isUserInteractionEnabled={false}
      layout={props.corner ? IN_CORNER : IN_LINE}
      style={
        props.tone === "act"
          ? { background: theme.danger, borderColor: theme.danger, cornerRadius: 4 }
          : { background: theme.screen, borderColor: theme.muted, cornerRadius: 4 }
      }
    />
  );
}

export function WithOutageDot(props: {
  readonly tone: OutageTone | null;
  readonly children: ReactNode;
}) {
  return (
    <View layout={{ flexShrink: 0 }}>
      {props.children}
      {props.tone === null ? null : <OutageDot tone={props.tone} corner />}
    </View>
  );
}
