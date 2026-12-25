import type { StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useAndroidWorkspaceBack } from "../layout/workspace/useAndroidWorkspaceNavigation";
import type { MailRouteParams } from "./mailRouteParams";

export function MailRouteScreen(_props: StaticScreenProps<MailRouteParams>) {
  const gt = useGT();
  const returnToList = useAndroidWorkspaceBack();
  return (
    <View className="flex-1 bg-screen">
      <AppBar title={gt({ context: "mailbox" })`Mail`} onBackToList={returnToList} />
      <View className="flex-1 items-center justify-center">
        <AppActivityIndicator />
      </View>
    </View>
  );
}
