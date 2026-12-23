import { createFileRoute } from "@tanstack/react-router";

import { PinTagsSettingsPanel } from "../components/settings/PinTagsSettings";

export const Route = createFileRoute("/_chat/settings/pin-tags")({
  component: PinTagsSettingsPanel,
});
