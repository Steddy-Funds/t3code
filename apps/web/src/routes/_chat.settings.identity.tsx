import { createFileRoute } from "@tanstack/react-router";
import { IdentitySettings } from "../components/settings/IdentitySettings";

function SettingsIdentityRoute() {
  return <IdentitySettings />;
}

export const Route = createFileRoute("/_chat/settings/identity")({
  component: SettingsIdentityRoute,
});
