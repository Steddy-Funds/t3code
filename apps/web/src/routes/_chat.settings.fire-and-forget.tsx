import { createFileRoute } from "@tanstack/react-router";

import { FireAndForgetSettings } from "../components/settings/FireAndForgetSettings";

export const Route = createFileRoute("/_chat/settings/fire-and-forget")({
  component: FireAndForgetSettings,
});
