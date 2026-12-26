import { useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Toast } from "../../components/ui/Toast";
import { dismissMailArrivalNotice, useMailArrivalNotice } from "./mailNotifications";

export function MailArrivalToast(props: { readonly onOpen: (deepLink: string) => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const notice = useMailArrivalNotice();
  if (notice === null) return null;

  return (
    <View
      pointerEvents="box-none"
      className="absolute inset-x-4 z-50"
      style={{ top: Math.max(insets.top, 12) + 6 }}
    >
      <Toast
        message={notice.title}
        description={notice.agent}
        dismissMode="swipe"
        onDismiss={dismissMailArrivalNotice}
        leading={<SymbolView name="tray.fill" size={18} tintColorClassName="accent-primary" />}
        action={{
          label: gt`Open`,
          onPress: () => {
            const target = notice.deepLink;
            dismissMailArrivalNotice();
            props.onOpen(target);
          },
        }}
      />
    </View>
  );
}
