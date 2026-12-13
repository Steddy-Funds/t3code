import {
  SIDEBAR_DETAILS_ITEMS as SHARED_SIDEBAR_DETAILS_ITEMS,
  type SidebarDetailsItemId,
} from "@t3tools/client-runtime/state/thread-shelves";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

export {
  resolveSidebarDetailsVisibility,
  setSidebarDetailsItem,
  type SidebarDetailsVisibility,
} from "@t3tools/client-runtime/state/thread-shelves";

const LABELS: Readonly<Record<SidebarDetailsItemId, string>> = {
  branch: m(msg("Branch")),
  model: m(msg("Model")),
  machine: m(msg("Machine")),
  agentLineage: m(msg("Full agent lineage")),
};

export const SIDEBAR_DETAILS_ITEMS = SHARED_SIDEBAR_DETAILS_ITEMS.map((item) => ({
  ...item,
  label: LABELS[item.id],
}));
