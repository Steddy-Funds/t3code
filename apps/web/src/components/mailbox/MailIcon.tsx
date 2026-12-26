import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import type { MailOrigin, MailProjectIcon } from "@t3tools/contracts";

import { deriveProjectIdentity } from "~/projectIdentity";

import { ProjectIconGlyph } from "../ProjectFavicon";
import { ProjectMonogram } from "../ProjectMonogram";

export function MailIcon({
  icon,
  origin,
}: {
  icon: MailProjectIcon | null | undefined;
  origin: MailOrigin;
}) {
  if (icon?.kind === "image") {
    return (
      <img
        src={`data:${icon.mimeType};base64,${icon.base64}`}
        alt=""
        className="size-4 shrink-0 rounded-[25%] object-contain"
      />
    );
  }
  if (icon) return <ProjectIconGlyph icon={icon} className="size-4" />;
  const { monogram, color } = deriveProjectIdentity(
    origin.claimed.project?.title ?? mailAgentName(origin),
  );
  return <ProjectMonogram text={monogram} color={color} className="size-4" />;
}
