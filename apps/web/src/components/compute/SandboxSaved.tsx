import { computeSavedFiles, SAVED_FILES_PAGE } from "@t3tools/client-runtime/state/compute";
import type { ComputeBinding, ComputeDigest, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { computeEnvironment } from "~/state/compute";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useSandboxSnapshot, useSandboxTime } from "./SandboxStatus";
import { SandboxView } from "./SandboxView";

/** The files of the last save, and those that stay in the sandbox. */
export function SandboxSaved({
  threadRef,
  binding: { snapshotDigest: digest },
  savedAtMs,
  onBack,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly binding: ComputeBinding;
  readonly savedAtMs: number | undefined;
  readonly onBack: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formatTime = useSandboxTime();
  const page = useSandboxSnapshot(threadRef, digest);
  const { withheld = [], snapshot } = page ?? {};
  const atMs = savedAtMs ?? snapshot?.verifiedAtMs;
  const rest = (snapshot?.withheldCount ?? 0) - withheld.length;
  return (
    <SandboxView
      title={
        atMs === undefined ? gt`Saved files` : gt`Files saved ${{ time: formatTime(atMs) }}`
      }
      description={
        <T>What the thread changed. All other files are as in the commit it works from.</T>
      }
      error={null}
      onBack={onBack}
      footer={
        <Button size="sm" onClick={onClose}>
          <T context="button that closes the dialog">Done</T>
        </Button>
      }
    >
      {digest === null ? (
        <p>
          <T>Nothing is saved yet.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1 font-mono text-xs leading-5">
          <SavedPage key={digest} threadRef={threadRef} digest={digest} offset={0} />
        </ul>
      )}
      {withheld.length > 0 ? (
        <section className="flex flex-col gap-1">
          <h3 className="font-medium">
            <T>These stay in the sandbox</T>
          </h3>
          <ul className="flex flex-col gap-1 font-mono text-xs leading-5">
            {withheld.map(({ root, path }) => (
              <li key={`${root}:${path}`} className="wrap-anywhere">
                {path}
              </li>
            ))}
            {rest > 0 ? <li>{gt`and ${{ rest }} more`}</li> : null}
          </ul>
        </section>
      ) : null}
    </SandboxView>
  );
}

function SavedPage({
  threadRef: { environmentId, threadId },
  digest,
  offset,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly digest: ComputeDigest;
  readonly offset: number;
}) {
  const m = useMessages();
  const [more, setMore] = useState(false);
  const { data, error, refresh } = useEnvironmentQuery(
    computeEnvironment.snapshot({
      environmentId,
      input: { threadId, digest, offset, limit: SAVED_FILES_PAGE },
    }),
  );
  if (data === null)
    return (
      <li className="font-sans">
        {error === null ? (
          <Spinner size="sm" />
        ) : (
          <span role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
            {error}
            <Button size="xs" variant="outline" onClick={refresh}>
              <T>Try again</T>
            </Button>
          </span>
        )}
      </li>
    );
  const next = offset + SAVED_FILES_PAGE;
  return (
    <>
      {offset === 0 && data.entries.length === 0 ? (
        <li className="font-sans">
          <T>Nothing had changed.</T>
        </li>
      ) : null}
      {computeSavedFiles(data.entries, m).map(({ key, label }) => (
        <li key={key} className="wrap-anywhere">
          {label}
        </li>
      ))}
      {data.entries.length < SAVED_FILES_PAGE ? null : more ? (
        <SavedPage threadRef={{ environmentId, threadId }} digest={digest} offset={next} />
      ) : (
        <li>
          <Button size="xs" variant="outline" onClick={() => setMore(true)}>
            <T>Show more</T>
          </Button>
        </li>
      )}
    </>
  );
}
