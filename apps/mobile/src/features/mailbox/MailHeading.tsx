import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import type { MailDetail } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";

export function MailHeading({ mail }: { readonly mail: MailDetail }) {
  const titleDir = textDirection(mail.title);
  return (
    <View className="min-w-0 flex-1 gap-1">
      <Text
        accessibilityRole="header"
        textRole="title"
        className="font-t3-bold text-foreground"
        style={titleDir ? { writingDirection: titleDir } : undefined}
      >
        {mail.title}
      </Text>
      <View accessible className="flex-row items-baseline">
        <Text textRole="caption" numberOfLines={1} className="min-w-0 shrink text-foreground-muted">
          {mailAgentName(mail.origin)}
        </Text>
        <Text textRole="caption" className="max-w-full shrink-0 text-foreground-muted">
          {" · "}
          <RelativeTime timestamp={mail.sentAt} />
          {mail.amount !== undefined ? ` · ${mail.amount}` : null}
        </Text>
      </View>
    </View>
  );
}
