import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import type { MailOrigin, MailProjectIcon } from "@t3tools/contracts";
import { Image } from "expo-image";
import { useState } from "react";
import { View } from "react-native";

import { ProjectIconGlyphView } from "../../components/ProjectFavicon";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  projectAutoMonogram,
  projectIconColorClassNames,
  resolveProjectIconGlyph,
  resolveProjectIconSymbol,
} from "../../lib/projectIcon";

export function MailIcon(props: {
  readonly icon: MailProjectIcon | null | undefined;
  readonly origin: MailOrigin;
  readonly size?: number;
}) {
  const size = props.size ?? 22;
  const { icon, origin } = props;
  const imageUri = icon?.kind === "image" ? `data:${icon.mimeType};base64,${icon.base64}` : null;
  const [failedUri, setFailedUri] = useState<string | null>(null);

  if (imageUri !== null && failedUri !== imageUri) {
    return (
      <Image
        source={{ uri: imageUri }}
        contentFit="contain"
        cachePolicy="memory"
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ width: size, height: size, borderRadius: size * 0.25 }}
        onError={() => setFailedUri(imageUri)}
      />
    );
  }

  const override = icon && icon.kind !== "image" ? icon : null;
  const symbol = resolveProjectIconSymbol(override);
  if (symbol !== null) {
    return (
      <View
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
      >
        <SymbolView
          name={symbol.name}
          size={size}
          tintColorClassName={projectIconColorClassNames(symbol.color).tint}
          type="monochrome"
        />
      </View>
    );
  }

  const label = origin.claimed.project?.title ?? mailAgentName(origin);
  const glyph = resolveProjectIconGlyph(override, label) ?? projectAutoMonogram(label);
  if (glyph !== null) {
    return (
      <View
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <ProjectIconGlyphView glyph={glyph} size={size} />
      </View>
    );
  }

  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
    >
      <SymbolView name="tray" size={size * 0.8} tintColorClassName="accent-icon-muted" />
    </View>
  );
}
