import {
  isSecretReference,
  type EnvironmentId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Switch } from "../ui/switch";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const isAccountId = (value: string) => /^[0-9a-f]{32}$/i.test(value);

export function ThreadRecordSettings() {
  const gt = useGT();
  const { environment, scope } = useSettingsScope();
  if (scope.kind !== "environment" || !environment) {
    return (
      <SettingsScopeNotice inline target="environment" targetId="thread-records">
        {gt`Choose one environment to set up its thread records.`}
      </SettingsScopeNotice>
    );
  }
  // An older server sends no such settings.
  if (environment.serverConfig?.settings?.threadRecords === undefined) return null;
  return (
    <ThreadRecordForm key={environment.environmentId} environmentId={environment.environmentId} />
  );
}

function ThreadRecordForm({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const saved = useScopedSettings((settings) => settings.threadRecords);
  const updateSettings = useUpdateScopedSettings();
  const secretSources = useSecretSources(environmentId);
  const [rejectedAccountId, setRejectedAccountId] = useState<string | null>(null);
  const save = (patch: NonNullable<ServerSettingsPatch["threadRecords"]>) =>
    updateSettings({ threadRecords: patch });
  // A saved token arrives redacted and a secret reference as written; both are non-empty.
  const tokenSaved = saved.apiToken !== "";

  return (
    <>
      <SettingsRow
        serverScoped
        title={gt`Keep a record of each thread`}
        description={gt`T3 Code writes down what you asked for, what is built and what you decided, so agents can check themselves against it. Uses your Claude plan, or Antigravity, Cursor or Codex when Claude is at its limit.`}
        control={
          <Switch
            aria-label={gt`Keep a record of each thread`}
            checked={saved.enabled}
            onCheckedChange={(enabled) => save({ enabled })}
          />
        }
      />
      <SettingsRow
        serverScoped
        title={gt`Cloudflare account ID`}
        description={gt`Also saves each record and its history to its own Cloudflare Artifacts repository. Optional.`}
        status={
          rejectedAccountId === null ? undefined : (
            <span role="alert" className="text-destructive">
              {gt`Enter the 32-character account ID from the Cloudflare dashboard.`}
            </span>
          )
        }
        control={
          <div className="w-full sm:w-72">
            <DraftInput
              nativeInput
              size="sm"
              font="mono"
              aria-label={gt`Cloudflare account ID`}
              aria-invalid={rejectedAccountId !== null}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              value={rejectedAccountId ?? saved.accountId}
              onCommit={(next) => {
                const accountId = next.trim();
                const valid = accountId === "" || isAccountId(accountId);
                setRejectedAccountId(valid ? null : next);
                if (valid && accountId !== saved.accountId) save({ accountId });
              }}
            />
          </div>
        }
      />
      <SettingsRow
        serverScoped
        title={gt`Cloudflare API token`}
        description={gt`A token with the Artifacts Read and Edit permissions.`}
        control={
          <div className="flex w-full min-w-0 items-start gap-1.5 sm:w-72">
            <div className="min-w-0 flex-1">
              <SecretSourceInput
                size="sm"
                aria-label={gt`Cloudflare API token`}
                value={isSecretReference(saved.apiToken) ? saved.apiToken : ""}
                configured={tokenSaved}
                sources={secretSources}
                onCommit={(next) => {
                  const apiToken = next.trim();
                  if (apiToken !== "") save({ apiToken });
                }}
                onSecretChange={(secret) => save({ apiToken: secret ?? "" })}
              />
            </div>
            {tokenSaved ? (
              <Button size="sm" variant="outline" onClick={() => save({ apiToken: "" })}>
                {gt`Remove`}
              </Button>
            ) : null}
          </div>
        }
      />
    </>
  );
}
