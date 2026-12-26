import {
  type DesktopSigningKeyInfo,
  type EnvironmentId,
  type GitHubGpgKey,
} from "@t3tools/contracts";
import { T, useGT, Var, plural, part } from "gt-react";
import { CheckIcon, CopyIcon, LoaderCircleIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  formatFingerprintFull,
  formatFingerprintLines,
  formatFingerprintShort,
  isValidGitHubUsername,
  normalizeFingerprint,
  normalizeGitHubUsername,
  type AggregatedRosterPerson,
  type MachinePinState,
  type RosterPerson,
} from "./IdentitySettings.logic";

export interface PinMachineCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinState: MachinePinState;
}

function FingerprintCopyButton({ fingerprint }: { readonly fingerprint: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const formatted = formatFingerprintFull(fingerprint);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={isCopied ? gt`Copied fingerprint` : gt`Copy fingerprint`}
            onClick={() => copyToClipboard(formatted, undefined)}
          >
            {isCopied ? <CheckIcon /> : <CopyIcon />}
          </Button>
        }
      />
      <TooltipPopup side="top">{isCopied ? <T>Copied</T> : <T>Copy fingerprint</T>}</TooltipPopup>
    </Tooltip>
  );
}

export function PinKeysDialog({
  open,
  onOpenChange,
  keys,
  machines,
  initialSelectedIds,
  recovery,
  submitting,
  onConfirm,
  retryLocalPin,
}: {
  readonly retryLocalPin?: (() => void) | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly keys: ReadonlyArray<DesktopSigningKeyInfo>;
  readonly machines: ReadonlyArray<PinMachineCandidate>;
  readonly initialSelectedIds: ReadonlyArray<EnvironmentId>;
  readonly recovery: boolean;
  readonly submitting: boolean;
  readonly onConfirm: (
    environmentIds: ReadonlyArray<EnvironmentId>,
    allowRecovery: boolean,
  ) => void;
}) {
  const gt = useGT();
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(initialSelectedIds),
  );

  const isEligible = (machine: PinMachineCandidate) => {
    if (machine.pinState.kind === "not_pinned") return true;
    if (machine.pinState.kind === "error" && machine.pinState.retryable) return true;
    if (recovery && machine.pinState.kind === "different_key") return true;
    return false;
  };

  const eligibleIds = machines.filter(isEligible).map((machine) => machine.environmentId);
  const chosenIds = eligibleIds.filter((id) => selectedIds.has(id));

  const toggleMachine = (environmentId: EnvironmentId, checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) {
        next.add(environmentId);
      } else {
        next.delete(environmentId);
      }
      return next;
    });
  };

  const machineReason = (state: MachinePinState): string | null => {
    switch (state.kind) {
      case "unavailable":
        return gt`Keys unavailable`;
      case "offline":
        return gt`Offline`;
      case "too_old":
        return gt`Update T3 Code`;
      case "no_permission":
        return gt`No permission to pin`;
      case "different_key":
        return recovery ? null : gt`Pinned to another key`;
      case "pinned":
        return gt`Pinned`;
      case "behind":
        return gt`Pinned`;
      case "loading":
        return gt`Loading`;
      case "error":
        return state.message;
      case "not_pinned":
        return null;
    }
  };

  const confirmLabel = gt`${plural(
    { count: chosenIds.length },
    {
      one: part`Pin on ${{ count: chosenIds.length }} machine`,
      other: part`Pin on ${{ count: chosenIds.length }} machines`,
    },
  )}`;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{recovery ? <T>Pin a new key</T> : <T>Pin your keys</T>}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {retryLocalPin ? (
              <p role="alert" className="text-sm text-destructive">
                <T>This Mac doesn’t have the key yet.</T>
              </p>
            ) : null}
            {recovery && !retryLocalPin ? (
              <p className="text-sm text-muted-foreground">
                <T>Re-pinning by hand records a recovery break in each machine’s key log.</T>
              </p>
            ) : null}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-4 gap-y-3 text-sm">
              {keys.map((key) => {
                const lines = formatFingerprintLines(key.fingerprint);
                return (
                  <div key={key.fingerprint} className="contents">
                    <dt className="pt-0.5 font-medium text-foreground">{key.github}</dt>
                    <dd className="flex items-start justify-between gap-2">
                      <span className="font-mono text-xs leading-relaxed text-muted-foreground select-all">
                        {lines.map((line) => (
                          <span key={line} className="block">
                            {line}
                          </span>
                        ))}
                      </span>
                      <FingerprintCopyButton fingerprint={key.fingerprint} />
                    </dd>
                  </div>
                );
              })}
            </dl>
            <div className="divide-y divide-border/60 border-t border-b border-border/60">
              {machines.map((machine) => {
                const eligible = isEligible(machine);
                const checked = eligible && selectedIds.has(machine.environmentId);
                const reason = machineReason(machine.pinState);
                return (
                  <label
                    key={machine.environmentId}
                    className="flex min-h-10 items-center justify-between gap-3 py-2 text-sm"
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Checkbox
                        checked={checked}
                        disabled={!eligible || submitting || retryLocalPin !== undefined}
                        onCheckedChange={(next) =>
                          toggleMachine(machine.environmentId, next === true)
                        }
                      />
                      <span
                        className={
                          eligible ? "truncate text-foreground" : "truncate text-muted-foreground"
                        }
                      >
                        {machine.label}
                      </span>
                    </span>
                    {reason !== null ? (
                      <Badge
                        size="sm"
                        variant={
                          machine.pinState.kind === "no_permission" ||
                          machine.pinState.kind === "different_key" ||
                          machine.pinState.kind === "error"
                            ? "warning"
                            : "secondary"
                        }
                      >
                        {reason}
                      </Badge>
                    ) : null}
                  </label>
                );
              })}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={submitting} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            disabled={(!retryLocalPin && chosenIds.length === 0) || submitting}
            onClick={() => (retryLocalPin ? retryLocalPin() : onConfirm(chosenIds, recovery))}
          >
            {submitting ? <LoaderCircleIcon className="animate-spin" /> : null}
            {retryLocalPin ? <T>Try again</T> : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function AddKeyDialog({
  open,
  onOpenChange,
  existingGitHubs,
  submitting,
  onSubmit,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly existingGitHubs: ReadonlySet<string>;
  readonly submitting: boolean;
  readonly onSubmit: (input: { readonly person: string; readonly github: string }) => void;
}) {
  const gt = useGT();
  const [github, setGitHub] = useState("");
  const [person, setPerson] = useState("");
  const [error, setError] = useState<string | null>(null);

  const normalized = normalizeGitHubUsername(github);
  const duplicate = normalized.length > 0 && existingGitHubs.has(normalized.toLowerCase());

  const handleSubmit = () => {
    if (!isValidGitHubUsername(normalized)) {
      setError(gt`Enter a GitHub username`);
      return;
    }
    if (duplicate) {
      setError(gt`A key for this GitHub account already exists`);
      return;
    }
    setError(null);
    onSubmit({
      github: normalized,
      person: person.trim() || normalized,
    });
  };

  const fieldError = duplicate ? gt`A key for this GitHub account already exists` : error;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Add signing key</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-3">
              <label htmlFor="identity-add-key-github" className="text-sm text-muted-foreground">
                <T>GitHub</T>
              </label>
              <div className="relative flex items-center">
                <Input
                  id="identity-add-key-github"
                  value={github}
                  disabled={submitting}
                  aria-invalid={fieldError !== null}
                  placeholder={gt`GitHub username`}
                  onChange={(event) => {
                    setGitHub(event.currentTarget.value);
                    setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      handleSubmit();
                    }
                  }}
                />
                {fieldError !== null ? (
                  <span className="absolute end-2 inline-flex">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={fieldError}
                            className="inline-flex items-center text-destructive"
                          >
                            <TriangleAlertIcon className="size-4" />
                          </button>
                        }
                      />
                      <TooltipPopup side="top">{fieldError}</TooltipPopup>
                    </Tooltip>
                  </span>
                ) : null}
              </div>
            </div>
            <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-3">
              <label htmlFor="identity-add-key-person" className="text-sm text-muted-foreground">
                <T>Name</T>
              </label>
              <Input
                id="identity-add-key-person"
                value={person}
                disabled={submitting}
                placeholder={normalized || gt`Your name`}
                onChange={(event) => setPerson(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    handleSubmit();
                  }
                }}
              />
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={submitting} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            disabled={submitting || normalized.length === 0 || duplicate}
            onClick={handleSubmit}
          >
            {submitting ? <LoaderCircleIcon className="animate-spin" /> : null}
            <T>Create signing key</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function RemoveKeyDialog({
  keyInfo,
  projectNames,
  fallbackKeyGitHub,
  lastPinned,
  error,
  submitting,
  onOpenChange,
  onConfirm,
}: {
  readonly keyInfo: DesktopSigningKeyInfo | null;
  readonly projectNames: ReadonlyArray<string>;
  readonly fallbackKeyGitHub: string | null;
  readonly lastPinned: boolean;
  readonly error: { readonly cancelled: true } | { readonly message: string } | null;
  readonly submitting: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: (key: DesktopSigningKeyInfo) => void;
}) {
  return (
    <AlertDialog
      open={keyInfo !== null}
      onOpenChange={(open) => {
        if (!submitting) onOpenChange(open);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Remove key</T>
          </AlertDialogTitle>
          {keyInfo !== null ? (
            <AlertDialogDescription>
              <T>Earlier signatures stay valid. Messages show that the key was removed later.</T>
              {lastPinned ? (
                <>
                  {" "}
                  <T>You’ll need to pin a new key by hand on each machine.</T>
                </>
              ) : null}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {keyInfo !== null ? (
          <div className="px-6 pb-4">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted-foreground">
                <T>GitHub</T>
              </dt>
              <dd className="text-foreground">{keyInfo.github}</dd>
              <dt className="text-muted-foreground">
                <T>Key</T>
              </dt>
              <dd className="font-mono text-xs text-foreground">
                {formatFingerprintShort(keyInfo.fingerprint)}
              </dd>
              {projectNames.length > 0 ? (
                <>
                  <dt className="text-muted-foreground">
                    <T>Used in</T>
                  </dt>
                  <dd className="text-foreground">
                    {fallbackKeyGitHub !== null ? (
                      <T>
                        <Var>{projectNames.join(", ")}</Var>, which goes back to{" "}
                        <Var>{fallbackKeyGitHub}</Var>
                      </T>
                    ) : (
                      projectNames.join(", ")
                    )}
                  </dd>
                </>
              ) : null}
            </dl>
          </div>
        ) : null}
        {error && "cancelled" in error ? (
          <p role="status" className="px-6 text-sm text-muted-foreground">
            <T>Key kept on this Mac.</T>
          </p>
        ) : error ? (
          <p role="alert" className="px-6 text-sm text-destructive">
            {error.message}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={submitting} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={keyInfo === null || submitting}
            onClick={() => {
              if (keyInfo !== null) onConfirm(keyInfo);
            }}
          >
            {submitting ? <LoaderCircleIcon className="animate-spin" /> : null}
            {error !== null ? <T>Try again</T> : <T>Remove key</T>}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function ReplaceKeyDialog({
  keyInfo,
  error,
  submitting,
  onOpenChange,
  onConfirm,
}: {
  readonly keyInfo: DesktopSigningKeyInfo | null;
  readonly error: { readonly cancelled: true } | { readonly message: string } | null;
  readonly submitting: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: (key: DesktopSigningKeyInfo) => void;
}) {
  const pending = keyInfo?.replacementPending === true;
  return (
    <AlertDialog
      open={keyInfo !== null}
      onOpenChange={(open) => {
        if (!submitting) onOpenChange(open);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {pending ? <T>Finish replacing key</T> : <T>Replace key</T>}
          </AlertDialogTitle>
          {keyInfo !== null ? (
            <AlertDialogDescription>
              {pending ? (
                <T>Finish signing the new key in with this key, then remove the old key.</T>
              ) : (
                <T>The old key signs the new one in, then is removed.</T>
              )}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {keyInfo !== null ? (
          <div className="px-6 pb-4">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted-foreground">
                <T>GitHub</T>
              </dt>
              <dd className="text-foreground">{keyInfo.github}</dd>
              <dt className="text-muted-foreground">
                <T>Key</T>
              </dt>
              <dd className="font-mono text-xs text-foreground">
                {formatFingerprintShort(keyInfo.fingerprint)}
              </dd>
            </dl>
          </div>
        ) : null}
        {error && "cancelled" in error ? (
          <p role="status" className="px-6 text-sm text-muted-foreground">
            <T>Touch ID was cancelled. Key kept on this Mac.</T>
          </p>
        ) : error ? (
          <p role="alert" className="px-6 text-sm text-destructive">
            {error.message}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={submitting} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            disabled={keyInfo === null || submitting}
            onClick={() => {
              if (keyInfo !== null) onConfirm(keyInfo);
            }}
          >
            {submitting ? <LoaderCircleIcon className="animate-spin" /> : null}
            {error !== null ? (
              <T>Try again</T>
            ) : pending ? (
              <T>Finish replacing</T>
            ) : (
              <T>Replace key</T>
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function RemovePersonDialog({
  person,
  submitting,
  onOpenChange,
  onConfirm,
}: {
  readonly person: AggregatedRosterPerson | null;
  readonly submitting: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: (person: AggregatedRosterPerson) => void;
}) {
  return (
    <AlertDialog
      open={person !== null}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Remove person</T>
          </AlertDialogTitle>
          {person !== null ? (
            <AlertDialogDescription>
              <T>Messages they signed before stay signed.</T>
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {person !== null ? (
          <div className="px-6 pb-4">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted-foreground">
                <T>Name</T>
              </dt>
              <dd className="text-foreground">{person.person}</dd>
              {person.github.length > 0 ? (
                <>
                  <dt className="text-muted-foreground">
                    <T>GitHub</T>
                  </dt>
                  <dd className="text-foreground">{person.github.join(", ")}</dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">
                <T>Key</T>
              </dt>
              <dd className="font-mono text-xs text-foreground">
                {formatFingerprintShort(person.fingerprint)}
              </dd>
            </dl>
          </div>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={submitting} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={person === null || submitting}
            onClick={() => {
              if (person !== null) onConfirm(person);
            }}
          >
            {submitting ? <LoaderCircleIcon className="animate-spin" /> : null}
            <T>Remove person</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export interface AddPersonFollowUp {
  readonly person: string;
  readonly entry: RosterPerson;
  readonly otherMachines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}

export function AddPersonDialog({
  open,
  onOpenChange,
  localKeys,
  defaultSigningFingerprint,
  onFindKeys,
  onAddPerson,
  onApplyToOtherMachines,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly localKeys: ReadonlyArray<DesktopSigningKeyInfo>;
  readonly defaultSigningFingerprint: string | null;
  readonly onFindKeys: (
    username: string,
  ) => Promise<
    | { readonly ok: true; readonly keys: ReadonlyArray<GitHubGpgKey> }
    | { readonly ok: false; readonly message: string }
  >;
  readonly onAddPerson: (input: {
    readonly username: string;
    readonly person: string;
    readonly key: GitHubGpgKey;
    readonly signingFingerprint: string | undefined;
  }) => Promise<
    | { readonly ok: true; readonly followUp: AddPersonFollowUp | null }
    | { readonly ok: false; readonly message: string }
  >;
  readonly onApplyToOtherMachines: (
    entry: RosterPerson,
    environmentIds: ReadonlyArray<EnvironmentId>,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const [username, setUsername] = useState("");
  const [searching, setSearching] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [foundKeys, setFoundKeys] = useState<ReadonlyArray<GitHubGpgKey>>([]);
  const [selectedFingerprint, setSelectedFingerprint] = useState<string | null>(null);
  const [personName, setPersonName] = useState("");
  const [signingFingerprint, setSigningFingerprint] = useState<string>(
    defaultSigningFingerprint ?? localKeys[0]?.fingerprint ?? "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [followUp, setFollowUp] = useState<AddPersonFollowUp | null>(null);
  const [followUpSelected, setFollowUpSelected] = useState<ReadonlySet<EnvironmentId>>(new Set());

  const resetState = () => {
    setUsername("");
    setSearching(false);
    setLookupError(null);
    setFoundKeys([]);
    setSelectedFingerprint(null);
    setPersonName("");
    setSubmitting(false);
    setSubmitError(null);
    setFollowUp(null);
    setFollowUpSelected(new Set());
  };

  const handleOpenChange = (next: boolean) => {
    if (submitting) return;
    if (!next) resetState();
    onOpenChange(next);
  };

  const handleFind = async () => {
    const clean = normalizeGitHubUsername(username);
    if (!isValidGitHubUsername(clean)) {
      setLookupError(gt`Enter a GitHub username`);
      return;
    }
    setSearching(true);
    setLookupError(null);
    setSubmitError(null);
    const result = await onFindKeys(clean);
    setSearching(false);
    if (!result.ok) {
      setFoundKeys([]);
      setSelectedFingerprint(null);
      setLookupError(result.message);
      return;
    }
    const signingCandidates = result.keys.filter((candidate) => candidate.canSign);
    const usable = signingCandidates;
    if (usable.length === 0) {
      setFoundKeys([]);
      setSelectedFingerprint(null);
      setLookupError(gt`No signing key on this GitHub account`);
      return;
    }
    setFoundKeys(usable);
    setSelectedFingerprint(
      usable.length === 1 && usable[0] ? normalizeFingerprint(usable[0].fingerprint) : null,
    );
    setPersonName((current) => (current.trim().length > 0 ? current : clean));
  };

  const selectedKey =
    foundKeys.find(
      (candidate) => normalizeFingerprint(candidate.fingerprint) === selectedFingerprint,
    ) ?? null;

  const handleSubmit = async () => {
    if (selectedKey === null) return;
    const cleanUsername = normalizeGitHubUsername(username);
    const cleanName = personName.trim() || cleanUsername;
    setSubmitting(true);
    setSubmitError(null);
    const result = await onAddPerson({
      username: cleanUsername,
      person: cleanName,
      key: selectedKey,
      signingFingerprint: signingFingerprint || undefined,
    });
    setSubmitting(false);
    if (!result.ok) {
      setSubmitError(result.message);
      return;
    }
    if (result.followUp !== null && result.followUp.otherMachines.length > 0) {
      setFollowUp(result.followUp);
      setFollowUpSelected(
        new Set(result.followUp.otherMachines.map((machine) => machine.environmentId)),
      );
      return;
    }
    handleOpenChange(false);
  };

  const handleApplyOtherMachines = async () => {
    if (followUp === null) return;
    const chosen = followUp.otherMachines
      .filter((machine) => followUpSelected.has(machine.environmentId))
      .map((machine) => machine.environmentId);
    if (chosen.length === 0) {
      handleOpenChange(false);
      return;
    }
    setSubmitting(true);
    const ok = await onApplyToOtherMachines(followUp.entry, chosen);
    setSubmitting(false);
    if (ok) handleOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {followUp !== null ? (
              <T>
                Add <Var>{followUp.person}</Var> to other machines
              </T>
            ) : (
              <T>Add person</T>
            )}
          </DialogTitle>
        </DialogHeader>
        {followUp !== null ? (
          <>
            <DialogPanel>
              <div className="space-y-3">
                <div className="divide-y divide-border/60 border-t border-b border-border/60">
                  {followUp.otherMachines.map((machine) => {
                    const checked = followUpSelected.has(machine.environmentId);
                    return (
                      <label
                        key={machine.environmentId}
                        className="flex min-h-10 items-center gap-2.5 py-2 text-sm text-foreground"
                      >
                        <Checkbox
                          checked={checked}
                          disabled={submitting}
                          onCheckedChange={(next) =>
                            setFollowUpSelected((current) => {
                              const updated = new Set(current);
                              if (next === true) updated.add(machine.environmentId);
                              else updated.delete(machine.environmentId);
                              return updated;
                            })
                          }
                        />
                        <span className="truncate">{machine.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={submitting}
                onClick={() => handleOpenChange(false)}
              >
                <T>Skip</T>
              </Button>
              <Button
                disabled={submitting || followUpSelected.size === 0}
                onClick={() => void handleApplyOtherMachines()}
              >
                {submitting ? <LoaderCircleIcon className="animate-spin" /> : null}
                {gt`${plural(
                  { count: followUpSelected.size },
                  {
                    one: part`Add to ${{ count: followUpSelected.size }} machine`,
                    other: part`Add to ${{ count: followUpSelected.size }} machines`,
                  },
                )}`}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogPanel>
              <div className="space-y-4">
                <div className="flex items-center gap-2">
                  <div className="relative flex min-w-0 flex-1 items-center">
                    <Input
                      value={username}
                      disabled={searching || submitting}
                      aria-invalid={lookupError !== null}
                      aria-label={gt`GitHub username`}
                      placeholder={gt`GitHub username`}
                      onChange={(event) => {
                        setUsername(event.currentTarget.value);
                        setFoundKeys([]);
                        setSelectedFingerprint(null);
                        setPersonName("");
                        setLookupError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void handleFind();
                        }
                      }}
                    />
                    {lookupError !== null ? (
                      <span className="absolute end-2 inline-flex">
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label={lookupError}
                                className="inline-flex items-center text-destructive"
                              >
                                <TriangleAlertIcon className="size-4" />
                              </button>
                            }
                          />
                          <TooltipPopup side="top">{lookupError}</TooltipPopup>
                        </Tooltip>
                      </span>
                    ) : null}
                  </div>
                  <Button
                    variant="outline"
                    disabled={searching || submitting || username.trim().length === 0}
                    onClick={() => void handleFind()}
                  >
                    {searching ? <LoaderCircleIcon className="animate-spin" /> : null}
                    <T>Find</T>
                  </Button>
                </div>
                {foundKeys.length > 0 ? (
                  <div className="space-y-3">
                    <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-3">
                      <label
                        htmlFor="identity-add-person-name"
                        className="text-sm text-muted-foreground"
                      >
                        <T>Name</T>
                      </label>
                      <Input
                        id="identity-add-person-name"
                        value={personName}
                        disabled={submitting}
                        onChange={(event) => setPersonName(event.currentTarget.value)}
                      />
                    </div>
                    <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-start gap-3">
                      <span className="pt-1 text-sm text-muted-foreground">
                        {foundKeys.length > 1 ? <T>Choose key</T> : <T>Key</T>}
                      </span>
                      <div className="space-y-2">
                        {foundKeys.map((candidate) => {
                          const fp = normalizeFingerprint(candidate.fingerprint);
                          const lines = formatFingerprintLines(fp);
                          const checked = selectedFingerprint === fp;
                          return (
                            <div
                              key={fp}
                              className="flex items-start justify-between gap-2 rounded-lg border border-border/60 px-3 py-2"
                            >
                              <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5">
                                {foundKeys.length > 1 ? (
                                  <input
                                    type="radio"
                                    name="identity-person-key"
                                    checked={checked}
                                    onChange={() => setSelectedFingerprint(fp)}
                                    className="mt-1 shrink-0 accent-primary"
                                  />
                                ) : null}
                                <span
                                  className={
                                    foundKeys.length > 1
                                      ? "min-w-0 font-mono text-xs leading-relaxed text-foreground"
                                      : "min-w-0 font-mono text-xs leading-relaxed text-foreground select-all"
                                  }
                                >
                                  {lines.map((line) => (
                                    <span key={line} className="block">
                                      {line}
                                    </span>
                                  ))}
                                </span>
                              </label>
                              <FingerprintCopyButton fingerprint={fp} />
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    {localKeys.length > 1 ? (
                      <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-3">
                        <span className="text-sm text-muted-foreground">
                          <T>Signed with</T>
                        </span>
                        <Select
                          items={localKeys.map((key) => ({
                            value: key.fingerprint,
                            label: key.github,
                          }))}
                          value={signingFingerprint}
                          onValueChange={(value) => {
                            if (typeof value === "string") setSigningFingerprint(value);
                          }}
                        >
                          <SelectTrigger size="sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            {localKeys.map((key) => (
                              <SelectItem key={key.fingerprint} value={key.fingerprint}>
                                {key.github}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>
                    ) : null}
                    {submitError !== null ? (
                      <p role="alert" className="text-xs text-destructive">
                        {submitError}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={submitting} />}>
                <T>Cancel</T>
              </DialogClose>
              <Button
                disabled={selectedKey === null || submitting}
                onClick={() => void handleSubmit()}
              >
                {submitting ? <LoaderCircleIcon className="animate-spin" /> : null}
                <T>Add person</T>
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}
