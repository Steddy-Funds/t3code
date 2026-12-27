import { type EnvironmentId, FireError, type FireInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";
import type { FireRecord } from "./database";
import { type FireEntries, isQueued } from "./store";
import { isMessageSigningFailedError } from "@t3tools/client-runtime/operations";
import { type FireTransport, prepareSubmission } from "./submission";

const isFireError = Schema.is(FireError);

export function firstInLine(rows: readonly FireRecord[], environmentId: EnvironmentId) {
  let first: FireRecord | undefined;
  for (const row of rows) {
    if (row.entry.environmentId !== environmentId || row.order === undefined || row.entry.deletedAt)
      continue;
    if (!first || row.order < first.order!) first = row;
  }
  return first;
}

function release(transport: FireTransport, environmentId: EnvironmentId, input: FireInput) {
  for (const file of input.attachments) transport.release(environmentId, file.id);
}

async function seal(
  entries: FireEntries,
  transport: FireTransport,
  row: FireRecord,
  signal: AbortSignal,
) {
  const { entry } = row;
  const target = transport.target(entry.environmentId);
  if (!target.connected || target.desktop === undefined) return;
  const controller = new AbortController();
  const stop = entries.subscribe(() => {
    if (entries.record(entry.id)?.version !== row.version) controller.abort();
  });
  let wire: FireInput;
  try {
    wire = await prepareSubmission(
      transport,
      entry,
      {
        desktop: target.desktop,
        unsigned: !!row.unsigned && !target.signedOnly,
        mustSign: target.signedOnly || (row.needsSignature ?? false),
      },
      AbortSignal.any([controller.signal, signal]),
    );
  } finally {
    stop();
  }
  let committed: FireRecord | undefined;
  try {
    const latest = transport.target(entry.environmentId);
    if (
      !latest.connected ||
      latest.desktop !== target.desktop ||
      latest.signedOnly !== target.signedOnly ||
      signal.aborted
    )
      return;
    committed = await entries.commit(row, { ...row, entry: { ...entry, state: "sending" }, wire });
    return committed;
  } finally {
    if (!committed) release(transport, entry.environmentId, wire);
  }
}

export async function deliverNext(
  entries: FireEntries,
  transport: FireTransport,
  environmentId: EnvironmentId,
  signal: AbortSignal,
) {
  let row = firstInLine(entries.records(), environmentId);
  if (
    !row ||
    !isQueued(row) ||
    row.entry.sendError ||
    (row.entry.state !== "waiting" && row.entry.state !== "sending")
  )
    return "idle";
  const target = transport.target(environmentId);
  if (target.denied) {
    await entries.commit(row, {
      ...row,
      wire: undefined,
      entry: {
        ...row.entry,
        state: "waiting",
        sendError: mSource(msg("This connection doesn’t have permission to send fired messages.")),
      },
    });
    return "stuck";
  }
  if (!target.connected) return "offline";
  try {
    if (!row.wire) {
      const ready = await seal(entries, transport, row, signal);
      if (!ready) return "changed";
      row = ready;
    }
    if (!row.wire || signal.aborted) return "idle";
    await transport.send(environmentId, row.wire);
  } catch (error) {
    if (entries.record(row.entry.id)?.version !== row.version) return "changed";
    if (isMessageSigningFailedError(error) || (isFireError(error) && error.signedOnly)) {
      await entries.commit(row, {
        ...row,
        wire: undefined,
        unsigned: false,
        needsSignature: isMessageSigningFailedError(error) ? error.message : true,
        entry: {
          ...row.entry,
          state: "not_signed",
          ...(isMessageSigningFailedError(error)
            ? { signingError: error.message }
            : { signedOnly: error.signedOnly! }),
        },
      });
    } else if (isFireError(error) && error.reason !== "unavailable") {
      await entries.commit(row, {
        ...row,
        wire: undefined,
        entry: { ...row.entry, state: "waiting", sendError: error.detail || error.message },
      });
    } else {
      throw error;
    }
    if (row.wire) release(transport, environmentId, row.wire);
    return "stuck";
  }
  await entries.commit(row, undefined);
  return "sent";
}
