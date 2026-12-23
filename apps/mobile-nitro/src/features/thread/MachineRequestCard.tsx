import { useAtomValue } from "@effect/atom-react";
import {
  machineRequestAdministratorLabel,
  machineRequestAllowLabel,
  machineRequestCopy,
  machineRequestDisplay,
  machineRequestFailureMessage,
  type MachineRequestItem,
} from "@t3tools/client-runtime/machine-request";
import { savedAtLabel } from "@t3tools/client-runtime/state/compute";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { computeEnvironment, useThreadAgentName } from "../../state/compute.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useTheme } from "../../ui/theme.ts";
import { Card, RequestError, RequestNote, RequestOutcome } from "./RequestCards.tsx";

const TITLE = msg("Machine access");

/** An agent's ask to use a machine: an administrator allows it for a while, or anyone declines. */
export function MachineRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "machine_request") return null;
  const display = machineRequestDisplay(item, visibility, savedAtLabel, m);
  if (display.kind === "pending") {
    return <PendingMachineRequest environmentId={props.environmentId} item={item} />;
  }
  return (
    <RequestOutcome
      icon={display.kind === "pending-elsewhere" ? "lock" : display.allowed ? "checkmark" : "minus"}
      label={`${m(TITLE)} · ${display.label}`}
    />
  );
}

function PendingMachineRequest({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: MachineRequestItem;
}) {
  const theme = useTheme();
  const { monoFont } = useAppearanceTypography();
  const m = useMessages();
  const { request, threadId } = item;
  const server =
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.entry.target.label ??
    m(msg("This machine"));
  const agent = useThreadAgentName({ environmentId, threadId });
  const mayAnswer = useAtomValue(computeEnvironment.answerMachine.permissionAtom(environmentId));
  const mayAllow = useAtomValue(computeEnvironment.grant.permissionAtom(environmentId));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { title, reason, reach, runs } = machineRequestCopy(request, agent, m);
  const answer = async (choice: "allow" | "decline") => {
    setPending(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      computeEnvironment.answerMachine,
      { environmentId, input: { threadId, turnItemId: item.id, answer: choice } },
      { reportFailure: false },
    );
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(machineRequestFailureMessage(squashAtomCommandFailure(result), request, mNow));
  };
  return (
    <Card>
      <View layout={{ gap: 4 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
          {title}
        </Text>
        <Text fontSize={14} lineHeight={20} color={theme.foreground}>
          {reason}
        </Text>
      </View>
      <RequestNote>{[reach, ...request.folders].join("\n")}</RequestNote>
      {runs ? <RequestNote>{runs.note}</RequestNote> : null}
      {runs?.command === undefined ? null : (
        <Text
          {...(monoFont === undefined ? {} : { font: monoFont })}
          fontSize={12}
          lineHeight={17}
          color={theme.foreground}
        >
          {runs.command}
        </Text>
      )}
      {runs?.after === undefined ? null : <RequestNote>{runs.after}</RequestNote>}
      <RequestError message={error} />
      {error === null && !mayAllow ? (
        <RequestNote>{machineRequestAdministratorLabel(server, m)}</RequestNote>
      ) : null}
      <Button
        label={machineRequestAllowLabel(request, m)}
        tone="primary"
        fullWidth
        disabled={pending || !mayAnswer || !mayAllow}
        onPress={() => void answer("allow")}
      />
      <Button
        label={m(msg("Not now"))}
        tone="text"
        fullWidth
        disabled={pending || !mayAnswer}
        onPress={() => void answer("decline")}
      />
    </Card>
  );
}
