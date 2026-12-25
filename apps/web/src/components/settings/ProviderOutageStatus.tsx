import {
  canSignInHere,
  outageAction,
  type OutageCause,
  outageExplanation,
  outageStatus,
} from "@t3tools/client-runtime/provider-outages";
import { msg, T, useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";

import { type OutageCheck, useOutageCheck, useOutageFormat } from "../../state/providerOutages";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { OutageCheckButton } from "../outages/OutageCheckButton";
import { OutageDot } from "../outages/OutageDot";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";
import { SettingsRow } from "./settingsLayout";

export function ProviderOutageStatusRow({
  title,
  causes,
  readOnly,
  offersSignIn,
  children,
}: {
  readonly title: string;
  readonly causes: readonly [OutageCause, ...OutageCause[]];
  readonly readOnly: boolean;
  readonly offersSignIn: boolean;
  readonly children?: ReactNode;
}) {
  const check = useOutageCheck(causes.flatMap(({ standing }) => standing));
  const actions = causes.map(outageAction);
  const signIn = actions.find((action) => action?.type === "sign_in");
  const billing = actions.find((action) => action?.type === "billing");
  return (
    <SettingsRow
      title={title}
      status={
        <div className="grid gap-1">
          {causes.map((cause) => (
            <OutageLine key={cause.key} cause={cause} check={check} />
          ))}
          {children}
        </div>
      }
      control={
        <div className="flex flex-wrap items-center gap-2">
          <OutageCheckButton check={check} />
          {signIn && offersSignIn && canSignInHere(signIn.standing.provider) ? (
            <SignInButton standing={signIn.standing} readOnly={readOnly} />
          ) : null}
          {billing ? (
            <Button
              size="xs"
              render={<a href={billing.url} target="_blank" rel="noopener noreferrer" />}
            >
              <T>Billing</T>
              <ArrowUpRightIcon aria-hidden />
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

function OutageLine({
  cause,
  check,
}: {
  readonly cause: OutageCause;
  readonly check: OutageCheck;
}) {
  const m = useMessages();
  const format = useOutageFormat();
  const words = cause.standing[0].outage.message;
  const explanation = outageExplanation(cause.kind);
  const status = (
    <>
      <span className="flex h-[1.45em] shrink-0 items-center">
        <OutageDot tone={cause.tone} />
      </span>
      <span aria-live="polite" className="min-w-0 text-pretty wrap-anywhere">
        {m(outageStatus(cause, format))}
        {check.checkedJustNow ? ` · ${m(msg("Checked just now"))}` : null}
        {explanation === null ? null : (
          <span className="block text-2xs text-muted-foreground">{m(explanation)}</span>
        )}
      </span>
    </>
  );
  if (cause.kind === "not_starting") {
    return (
      <div className="grid gap-1.5">
        <div className="flex items-start gap-1.5">{status}</div>
        {words ? (
          <code className="block max-h-40 overflow-y-auto rounded-md bg-muted px-2.5 py-1.5 font-mono text-2xs whitespace-pre-wrap wrap-anywhere">
            {words}
          </code>
        ) : null}
      </div>
    );
  }
  if (!words) return <div className="flex w-fit items-start gap-1.5">{status}</div>;
  return (
    <SharedTooltipTrigger
      render={<div tabIndex={0} className="flex w-fit items-start gap-1.5" />}
      label={words}
      className="whitespace-pre-wrap wrap-anywhere"
    >
      {status}
    </SharedTooltipTrigger>
  );
}

function SignInButton({
  standing: { environmentId, provider },
  readOnly,
}: {
  readonly standing: OutageCause["standing"][0];
  readonly readOnly: boolean;
}) {
  const start = useAtomCommand(serverEnvironment.startProviderAuth);
  const permitted = useAtomValue(serverEnvironment.startProviderAuth.permissionAtom(environmentId));
  return (
    <Button
      size="xs"
      disabled={readOnly || !permitted}
      onClick={() =>
        void start({
          environmentId,
          input: {
            instanceId: provider.instanceId,
            callbackMode: readProviderAuthCallbackMode(environmentId),
          },
        })
      }
    >
      <T>Sign in</T>
    </Button>
  );
}
