import { useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { PreviewService, ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { readThreadSandboxed } from "../../state/compute";
import { openSandboxService } from "../../state/preview";
import { useOpenThreadInspector } from "../threads/thread-inspector-navigation";

/**
 * Opens a localhost page of the thread's environment, or of the sandbox it works in, on this
 * device: in the inspector pane where there is one.
 */
export function useOpenLocalPreview() {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  return (source: ScopedThreadRef, url: string) => {
    const show = (service?: PreviewService) => {
      if (openInspector(source, { type: "localPreview", ...source, url, service })) return;
      navigation.navigate("ThreadLocalPreview", {
        environmentId: source.environmentId,
        url,
        service,
      });
    };
    if (!readThreadSandboxed(source)) return show();
    void openSandboxService(source, url).then(show, (error: unknown) =>
      Dialog.alert(
        m(msg("Could not open this page from the sandbox")),
        errorDisplayMessage(error, m) ?? m(msg("Try again.")),
      ),
    );
  };
}
