import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  type ComputeStartFrom,
  computeCurrentCommit,
  computeStartFiles,
  CURRENT_COMMIT_PREVIEW,
} from "@t3tools/client-runtime/state/compute-choice";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useProject, useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";

/** The commit and branch the thread's folder is on, which the server also imports from. */
function useCurrentCommit({ environmentId, threadId }: ScopedThreadRef) {
  const shell = useQuietThreadShell({ environmentId, threadId });
  const project = useProject(shell && scopeProjectRef(environmentId, shell.projectId));
  const cwd = shell?.worktreePath ?? project?.workspaceRoot;
  const { data, error } = useEnvironmentQuery(
    cwd === undefined
      ? null
      : reviewEnvironment.diffPreview({
          environmentId,
          input: { cwd, ...CURRENT_COMMIT_PREVIEW },
        }),
  );
  return {
    loading: cwd !== undefined && data === null && error === null,
    ...computeCurrentCommit(data),
  };
}

/** What a thread's files in the sandbox start from: see `computeStartFiles`. */
export function useSandboxStart(
  threadRef: ScopedThreadRef,
  roots: readonly string[],
  first: boolean,
  shared = false,
) {
  const current = useCurrentCommit(threadRef);
  const [picked, setPicked] = useState<ComputeStartFrom | null>(null);
  const [typed, setTyped] = useState("");
  const { from, choices, source } = computeStartFiles(picked, typed, roots, first, shared, current);
  return { source, field: { from, choices, setFrom: setPicked, typed, setTyped, current, first } };
}

export function SandboxStart({
  from,
  choices,
  setFrom,
  typed,
  setTyped,
  current,
  first,
}: ReturnType<typeof useSandboxStart>["field"]) {
  const gt = useGT();
  const hasCurrent = choices.includes("current");
  return (
    <div className="flex flex-col gap-2">
      <RadioGroup
        aria-label={gt`Files to start from`}
        value={from}
        onValueChange={(next) => setFrom(next as ComputeStartFrom)}
      >
        {hasCurrent ? (
          <label className="flex items-start gap-2.5">
            <Radio className="mt-0.5" value="current" />
            <span className="flex min-w-0 flex-col">
              <T>Start from the project’s current commit</T>
              <span className="text-muted-foreground text-xs wrap-anywhere">
                {current.commit === null
                  ? "…"
                  : [current.branch, current.commit.slice(0, 8)].filter(Boolean).join(" · ")}
              </span>
            </span>
          </label>
        ) : null}
        {choices.includes("commit") ? (
          <label className="flex items-center gap-2.5">
            <Radio value="commit" />
            {hasCurrent ? <T>Start from another commit</T> : <T>Start from a commit</T>}
          </label>
        ) : null}
        {choices.includes("worker") ? (
          <label className="flex items-center gap-2.5">
            <Radio value="worker" />
            <T>Start from the files already in the sandbox</T>
          </label>
        ) : null}
      </RadioGroup>
      {from === "commit" ? (
        <Input
          size="sm"
          aria-label={gt`Full commit hash`}
          placeholder={gt`Full commit hash`}
          spellCheck={false}
          value={typed}
          onChange={(event) => setTyped(event.currentTarget.value)}
        />
      ) : null}
      {from === "worker" ? null : (
        <p className="text-muted-foreground text-xs">
          <T>Uncommitted changes don’t come along.</T>{" "}
          {first ? null : (
            <T>Files this thread left in the sandbox move to a folder beside the new ones.</T>
          )}
        </p>
      )}
    </div>
  );
}
