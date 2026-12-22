import { groupIconSvg } from "@t3tools/client-runtime/thread-group-editor";
import type { ProjectIconOverride } from "@t3tools/contracts";
import { SvgXml } from "react-native-svg";

import { ProjectIconGlyphView } from "../../components/ProjectFavicon";

export function ThreadGroupIcon({ icon, size }: { icon: ProjectIconOverride; size: number }) {
  return icon.kind === "lucide" ? (
    <SvgXml xml={groupIconSvg(icon)} width={size} height={size} />
  ) : (
    <ProjectIconGlyphView glyph={icon} size={size} />
  );
}
