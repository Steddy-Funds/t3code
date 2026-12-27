import {
  computeClosesBrowser,
  computeProviderFailureCopy,
} from "@t3tools/client-runtime/state/compute-providers";
import type { ComputeSetup, ComputeSetupState, EnvironmentId } from "@t3tools/contracts";
import { ExternalLinkIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { useComputeProviderRequests } from "~/state/computeProviders";
import { MessageCopyButton } from "../chat/MessageCopyButton";
import { useSandboxRequest } from "../compute/useSandboxRequest";
import { Button } from "../ui/button";
import { ComputeError, ComputeInstallLink } from "./ComputeProviderFields";
import { SettingsRow } from "./settingsLayout";

const TERMS = "https://www.docker.com/legal/docker-subscription-service-agreement/";

/** What a press changes on the machine, said before it. */
export function DockerSetupNotes({
  machine,
  installer,
  installed,
  startsInSandbox,
  keepsBrowser = false,
}: {
  readonly machine: string;
  readonly installer: ComputeSetup["installer"];
  readonly installed: boolean;
  readonly startsInSandbox: boolean;
  /** The press leaves alone whether sandboxes open pages in the machine's browser. */
  readonly keepsBrowser?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  // Without an installer it may still be a Linux system, on which someone installed it by hand.
  const asRoot = installer === "apt" || installer === null;
  return (
    <ul className="list-disc space-y-1 ps-4 text-start">
      {installer === "apt" ? (
        installed ? (
          <li>{gt`If the installation of the package docker-sbx was cut short, T3 Code finishes it.`}</li>
        ) : (
          <li>{gt`T3 Code refreshes the package lists of ${{ machine }} and installs the package docker-sbx. If Docker’s package source is missing there, a script from get.docker.com adds it first, with the packages ca-certificates and curl.`}</li>
        )
      ) : installed ? null : installer === "homebrew" ? (
        <li>{gt`T3 Code installs docker/tap/sbx on ${{ machine }} with Homebrew.`}</li>
      ) : installer === "winget" ? (
        <li>{gt`T3 Code installs Docker.sbx on ${{ machine }} with winget, for your user there.`}</li>
      ) : null}
      {asRoot ? (
        <>
          <li>{gt`If your user on ${{ machine }} can’t run virtual machines yet, T3 Code adds it to the group kvm and gives it access to /dev/kvm.`}</li>
          <li>{gt`This runs with administrator rights. If your user there has them without a password, T3 Code doesn’t ask for one. Otherwise it shows you the command to run.`}</li>
        </>
      ) : null}
      <li>{gt`You sign in with a Docker account, unless ${{ machine }} already is.`}</li>
      <li>{gt`Sandboxes get Docker’s “balanced” network rules, unless you have set others.`}</li>
      {keepsBrowser ? null : <li>{computeClosesBrowser(machine, m)}</li>}
      {startsInSandbox ? <li>{gt`Once it is on, new threads start in a sandbox.`}</li> : null}
    </ul>
  );
}

function useStateCopy(
  state: ComputeSetupState,
  machine: string,
  installer: ComputeSetup["installer"],
): { readonly title: string; readonly text?: string; readonly page?: string } {
  const gt = useGT();
  const m = useMessages();
  switch (state.kind) {
    case "running":
      if (state.stopping) return { title: gt`Stopping once this step is done…` };
      switch (state.step) {
        case "checking":
          return { title: gt`Looking at what ${{ machine }} has…` };
        case "installing":
          return {
            title: gt`Installing Docker Sandboxes on ${{ machine }}…`,
            text: gt`This can take a few minutes. It goes on if you leave this page.`,
          };
        case "allowing":
          return { title: gt`Allowing virtual machines on ${{ machine }}…` };
        case "signing_in":
          return state.signIn
            ? {
                title: gt`Sign in to Docker`,
                text: state.signIn.code
                  ? gt`Docker’s page must show the code ${{ code: state.signIn.code }}. It may also open on ${{ machine }} itself. It goes on here by itself once you have signed in.`
                  : gt`Docker’s page may also open on ${{ machine }} itself. It goes on here by itself once you have signed in.`,
              }
            : { title: gt`Asking Docker for a sign-in…` };
        case "turning_on":
          return { title: gt`Turning on…` };
      }
    case "needs":
      switch (state.need) {
        case "system":
          return {
            title: gt`Docker doesn’t support ${{ machine }}`,
            text: gt`Docker Sandboxes needs Ubuntu 24.04 or later, macOS 14 or later on Apple silicon, or Windows 11 on an Intel or AMD processor.`,
          };
        case "password":
          return {
            title: gt`One step needs an administrator’s password`,
            text: state.file
              ? gt`Run this in a terminal on ${{ machine }}, then choose Check again. If it doesn’t find docker-sbx, correct Docker’s package source in ${{ file: state.file }} and run it again.`
              : gt`Run this in a terminal on ${{ machine }}, then choose Check again. T3 Code does the rest.`,
          };
        case "packages":
          return {
            title: gt`Another installation on ${{ machine }} isn’t finished`,
            text: gt`It has to end first, and T3 Code doesn’t do that by itself. Run this in a terminal on ${{ machine }}, then choose Check again.`,
          };
        case "source":
          return {
            title: gt`Docker’s package source on ${{ machine }} doesn’t offer docker-sbx`,
            text: gt`It is in ${{ file: state.file ?? "/etc/apt" }}. Correct it, or remove it so that T3 Code adds Docker’s own, then choose Check again.`,
          };
        case "homebrew":
          return {
            title: gt`Install Homebrew on ${{ machine }}`,
            text: gt`Docker Sandboxes comes through Homebrew there. Install it, then choose Check again.`,
            page: "https://brew.sh",
          };
        case "winget":
          return {
            title: gt`Install winget on ${{ machine }}`,
            text: gt`Docker Sandboxes comes through winget there. Install “App Installer” from the Microsoft Store, then choose Check again.`,
            page: "https://apps.microsoft.com/detail/9nblggh4nns1",
          };
        case "virtualization":
          return {
            title: gt`${{ machine }} can’t run virtual machines`,
            text:
              installer === "homebrew"
                ? gt`Each sandbox is one. If this Mac is a virtual machine itself, its host must allow nested virtualization. Then choose Check again.`
                : gt`Each sandbox is one. Turn on virtualization in the BIOS or UEFI settings. If this is a virtual machine itself, its host must allow nested virtualization. Then choose Check again.`,
          };
        case "hypervisor":
          return {
            title: gt`Turn on the Windows Hypervisor Platform`,
            text: gt`Run this in PowerShell as an administrator on ${{ machine }}. Restart Windows if it asks you to, then choose Check again.`,
          };
        case "new_login":
          return {
            title: gt`Log in again on ${{ machine }}`,
            text: gt`Your user may run virtual machines from the next login on. Restart ${{ machine }}, or log out and in there and start T3 Code again. Then choose Check again.`,
          };
        case "sign_in":
          return {
            title: gt`You aren’t signed in to Docker yet`,
            text: gt`The sign-in ran out or was refused. Choose Check again for a new one.`,
          };
      }
    case "failed": {
      const text =
        (state.failure &&
          computeProviderFailureCopy(state.failure, "sbx", "machine", { providers: [] }, m)) ||
        state.detail;
      const because = text ? { text } : {};
      switch (state.step) {
        case "checking":
          return { title: gt`Docker Sandboxes doesn’t work on ${{ machine }} yet`, ...because };
        case "installing":
          return {
            title: gt`Docker Sandboxes couldn’t be installed on ${{ machine }}`,
            ...because,
          };
        case "signing_in":
          return { title: gt`Docker’s sign-in didn’t start`, ...because };
        case "turning_on":
          return { title: gt`Docker Sandboxes couldn’t be turned on`, ...because };
      }
    }
  }
}

function PageButton({ href, children }: { readonly href: string; readonly children: ReactNode }) {
  return (
    <Button size="sm" render={<a href={href} target="_blank" rel="noreferrer" />}>
      {children}
      <ExternalLinkIcon />
    </Button>
  );
}

/** How far it is on one machine, for everyone who may set it up, and the way on or out. */
export function DockerSetupProgress({
  environmentId,
  machine,
  installer,
  state,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly installer: ComputeSetup["installer"];
  readonly state: ComputeSetupState;
}) {
  const gt = useGT();
  const { setUpProvider, cancelSetUp } = useComputeProviderRequests(environmentId);
  const { pending, error, send } = useSandboxRequest();
  const { title, text, page } = useStateCopy(state, machine, installer);
  const running = state.kind === "running";
  const command = state.kind === "needs" ? state.command : undefined;
  const signIn = running && !state.stopping ? state.signIn : undefined;
  return (
    <SettingsRow
      title={title}
      descriptionInline
      description={text}
      status={
        signIn ? (
          <a href={TERMS} target="_blank" rel="noreferrer" className="underline">
            {gt`Signing in accepts Docker’s Subscription Service Agreement.`}
          </a>
        ) : command ? (
          <span className="flex items-start gap-1">
            <code className="rounded-md border bg-code px-2 py-1 font-mono wrap-anywhere select-text">
              {command}
            </code>
            <MessageCopyButton
              text={command}
              label={gt`Copy command`}
              size="icon-xs"
              variant="ghost"
            />
          </span>
        ) : null
      }
      control={
        <>
          {signIn ? (
            <PageButton href={signIn.url}>
              <T>Open sign-in page</T>
            </PageButton>
          ) : null}
          {page ? (
            <PageButton href={page}>
              <T>Get it</T>
            </PageButton>
          ) : null}
          {state.kind === "failed" || (state.kind === "needs" && state.need === "system") ? (
            <ComputeInstallLink provider="sbx" />
          ) : null}
          {running ? null : (
            <Button
              size="sm"
              variant={page ? "outline" : "default"}
              disabled={pending}
              onClick={() => void send(setUpProvider())}
            >
              {state.kind === "failed" ? gt`Try again` : gt`Check again`}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={pending || (running && state.stopping)}
            onClick={() => void send(cancelSetUp())}
          >
            {running ? gt`Cancel` : gt`Close`}
          </Button>
        </>
      }
    >
      <ComputeError>{error}</ComputeError>
    </SettingsRow>
  );
}
