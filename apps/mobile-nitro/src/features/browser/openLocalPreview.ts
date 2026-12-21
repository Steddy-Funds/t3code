import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { PreviewService, ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readThreadSandboxed } from "../../state/compute.ts";
import { openSandboxService } from "../../state/preview.ts";
import { alert } from "../../ui/uikit.ts";
import type { ThreadInspectorPreviewTarget } from "../thread/threadInspectorContext.ts";

/**
 * apps/mobile's useOpenLocalPreview: a localhost page of the thread's environment, or of the
 * sandbox it works in, in this device's webview.
 */
export function openLocalPreview(
  navigation: StackNavigationProp<DetailRoutes>,
  source: ScopedThreadRef,
  url: string,
  openInspector: ((target: ThreadInspectorPreviewTarget) => void) | null = null,
) {
  const { environmentId } = source;
  const show = (service?: PreviewService) =>
    openInspector === null
      ? navigation.push("ThreadLocalPreview", { environmentId, url, service })
      : openInspector({ type: "localPreview", environmentId, url, service });
  if (!readThreadSandboxed(source)) return show();
  void openSandboxService(source, url).then(show, (error: unknown) =>
    alert(
      m(msg("Could not open this page from the sandbox")),
      errorDisplayMessage(error, m) ?? m(msg("Try again.")),
    ),
  );
}
