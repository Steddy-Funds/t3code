import { useAtomValue } from "@effect/atom-react";
import {
  ComputeFailure,
  type ComputeTailnetChoice,
  type ComputeThreadTailnet,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { computeEnvironment, computeTailnetAtom } from "~/state/compute";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { SecretInput } from "../settings/SecretInput";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSandboxRequest } from "./useSandboxRequest";

const isComputeFailure = Schema.is(ComputeFailure);

const LEVELS = {
  off: { name: msg({ context: "how much of a tailnet a sandbox gets" })`Off`, what: null },
  limited: {
    name: msg({ context: "how much of a tailnet a sandbox gets" })`Limited`,
    what: msg("Devices on your tailnet open its pages. It can't reach any of them."),
  },
  full: {
    name: msg({ context: "how much of a tailnet a sandbox gets" })`Full`,
    what: msg("Devices on your tailnet open its pages, and it can reach all of them."),
  },
} satisfies Record<ComputeTailnetChoice, { name: unknown; what: string | null }>;

const PROBLEMS = {
  not_set_up: msg("Not joined. First save a Tailscale client in Settings, under Sandboxes."),
  refused: msg(
    "Tailscale refused it. Check the client in Settings and the tags in your Tailscale policy.",
  ),
  unreachable: msg("It couldn't join. T3 Code tries again every few minutes."),
  shared: msg(
    "Not joined, because this sandbox also belongs to other threads. Move this thread to a new sandbox.",
  ),
  mode: msg(
    "Not joined, because of the mode of a thread in this sandbox. Full access allows Full, and Auto allows Limited.",
  ),
} satisfies Record<NonNullable<ComputeThreadTailnet["problem"]>, string>;

const LOWERED = msg(
  "Limited for now, because of the mode or the setting of a thread in this sandbox.",
);

/** Why it has less than was chosen. */
function lessBecause({ choice, current, problem }: ComputeThreadTailnet) {
  if (current?.state === "joined")
    return choice === "full" && current.level === "limited" ? LOWERED : null;
  return problem ? PROBLEMS[problem] : null;
}

/** Whether the thread's sandbox is a machine on the user's tailnet, for an administrator to change. */
export function SandboxTailnet({
  threadRef: { environmentId, threadId },
  tailnet = { choice: "off" },
}: {
  readonly threadRef: ScopedThreadRef;
  readonly tailnet: ComputeThreadTailnet | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const mayChange = useAtomValue(computeTailnetAtom(environmentId));
  const setTailnet = useAtomCommand(computeEnvironment.setTailnet, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const { choice, current } = tailnet;
  if (!mayChange && choice === "off" && !current) return null;
  const items = (["off", "limited", "full"] as const).map((value) => ({
    value,
    label: m(LEVELS[value].name),
  }));
  const { what } = LEVELS[choice];
  const note = lessBecause(tailnet);
  return (
    <div className="flex flex-col gap-1.5">
      <label className="flex items-center justify-between gap-3">
        <T>On your tailnet</T>
        <Select
          items={items}
          value={choice}
          disabled={!mayChange || pending}
          onValueChange={(next) => {
            if (next !== null && next !== choice)
              void send(setTailnet({ environmentId, input: { threadId, choice: next } }));
          }}
        >
          <SelectTrigger size="sm" className="w-40" aria-label={gt`On your tailnet`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </label>
      {what ? <p className="text-muted-foreground text-xs">{m(what)}</p> : null}
      {current?.state === "joined" ? (
        <p className="text-xs">
          {gt`A server on port 3000 opens at ${{ address: `http://${current.name}:3000` }}`}
        </p>
      ) : null}
      {note ? (
        <p role="status" className="text-warning-foreground text-xs">
          {m(note)}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The Tailscale client that lets sandboxes join. Its secret goes to the server and never back. */
export function TailnetClientForm({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return useAtomValue(computeTailnetAtom(environmentId)) ? (
    <TailnetClient environmentId={environmentId} />
  ) : null;
}

function TailnetClient({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { data, error: unread } = useEnvironmentQuery(
    computeEnvironment.tailnetClient(environmentId),
  );
  const save = useAtomCommand(computeEnvironment.setTailnetClient, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest((failed) =>
    !isComputeFailure(failed) || failed.reason !== "policy"
      ? null
      : failed.code === "denied"
        ? gt`Tailscale refused this client, so it wasn't saved. Check its secret, its scope and both tags.`
        : gt`Tailscale didn't answer, so the client wasn't saved. Try again.`,
  );
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const saved = data?.saved ?? false;
  const client = { id: id.trim(), secret: secret.trim() };
  const clear = () => {
    setId("");
    setSecret("");
  };
  return (
    <form
      className="flex max-w-xl flex-col gap-3 px-3 py-3 text-sm sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (client.id && client.secret && !pending)
          void send(save({ environmentId, input: { client } }), clear);
      }}
    >
      <div className="flex flex-col gap-1">
        <span className="font-medium">
          <T>Sandboxes on your tailnet</T>
        </span>
        <p className="text-muted-foreground text-xs">
          <T>
            With an OAuth client from Tailscale, you can let a thread&apos;s sandbox join your
            tailnet. It needs the scope <code className="font-mono">auth_keys</code> and the tags{" "}
            <code className="font-mono">tag:t3-sandbox</code> and{" "}
            <code className="font-mono">tag:t3-sandbox-full</code>. Saving it creates a key for each
            tag and deletes it again.
          </T>
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className="flex min-w-0 flex-col gap-1.5">
          <T>Client ID</T>
          <Input
            size="sm"
            spellCheck={false}
            autoComplete="off"
            value={id}
            onChange={(event) => setId(event.currentTarget.value)}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1.5">
          <T>Client secret</T>
          <SecretInput
            size="sm"
            configured={saved}
            value={secret}
            onChange={(event) => setSecret(event.currentTarget.value)}
          />
        </label>
      </div>
      {(error ?? unread) ? (
        <p role="alert" className="text-destructive">
          {error ?? unread}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!client.id || !client.secret || pending}>
          <T context="button, save the Tailscale client">Save client</T>
        </Button>
        {saved ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending}
            onClick={() => void send(save({ environmentId, input: { client: null } }), clear)}
          >
            <T context="button, delete the Tailscale client">Remove client</T>
          </Button>
        ) : null}
      </div>
    </form>
  );
}
