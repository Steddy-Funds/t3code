import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ComputeWorkspaceSource, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useProject, useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { isFullCommit } from "./sandbox.logic";

type From = "current" | "commit" | "worker";

/** The commit and branch the thread's folder is on, which the server also imports from. */
function useCurrentCommit({ environmentId, threadId }: ScopedThreadRef) {
  const shell = useQuietThreadShell({ environmentId, threadId });
  const project = useProject(shell && scopeProjectRef(environmentId, shell.projectId));
  const cwd = shell?.worktreePath ?? project?.workspaceRoot;
  // Compared with itself, HEAD is its own merge base, which is returned in full.
  const { data, error } = useEnvironmentQuery(
    cwd === undefined
      ? null
      : reviewEnvironment.diffPreview({
          environmentId,
          input: {
            cwd,
            baseRef: "HEAD",
            sourceKind: "branch-range",
            metadataOnly: true,
            trackedOnly: true,
          },
        }),
  );
  const head = data?.sources[0];
  return {
    loading: cwd !== undefined && data === null && error === null,
    commit: head?.mergeBase && isFullCommit(head.mergeBase) ? head.mergeBase : null,
    branch: head && head.headRef !== "HEAD" ? head.headRef : null,
  };
}

/**
 * What a thread's files in the sandbox start from. `first` is false once it had a sandbox. In a
 * `shared` one it gets a folder of its own, which is not there before it has worked in it.
 */
export function useSandboxStart(
  threadRef: ScopedThreadRef,
  roots: readonly string[],
  first: boolean,
  shared = false,
) {
  const current = useCurrentCommit(threadRef);
  const [picked, setPicked] = useState<From | null>(null);
  const [typed, setTyped] = useState("");
  // The server imports a commit into a single folder only.
  const commits = roots.length === 1;
  const hasCurrent = current.loading || current.commit !== null;
  // Later on the sandbox can hold the thread's own work, which a commit would move aside.
  const wanted = picked ?? (first || shared ? "current" : "worker");
  const files = !commits || !first || !shared;
  const usable = wanted === "worker" ? files : commits && (wanted === "commit" || hasCurrent);
  const from: From = usable ? wanted : files ? "worker" : hasCurrent ? "current" : "commit";
  const commit = from === "current" ? current.commit : typed.trim().toLowerCase();
  const source: ComputeWorkspaceSource | null =
    from === "worker"
      ? { kind: "worker" }
      : commit !== null && isFullCommit(commit)
        ? { kind: "revision", commit }
        : null;
  return {
    source,
    field: { from, setFrom: setPicked, typed, setTyped, commits, files, current, first },
  };
}

export function SandboxStart({
  from,
  setFrom,
  typed,
  setTyped,
  commits,
  files,
  current,
  first,
}: ReturnType<typeof useSandboxStart>["field"]) {
  const gt = useGT();
  const hasCurrent = current.loading || current.commit !== null;
  return (
    <div className="flex flex-col gap-2">
      <RadioGroup
        aria-label={gt`Files to start from`}
        value={from}
        onValueChange={(next) => setFrom(next as From)}
      >
        {commits && hasCurrent ? (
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
        {commits ? (
          <label className="flex items-center gap-2.5">
            <Radio value="commit" />
            {hasCurrent ? <T>Start from another commit</T> : <T>Start from a commit</T>}
          </label>
        ) : null}
        {files ? (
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
