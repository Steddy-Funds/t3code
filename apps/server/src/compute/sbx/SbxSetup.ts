// Puts Docker Sandboxes on this machine the way Docker's documentation tells people to, then gets it
// ready: virtual machines, the sign-in and the network rules. Each run looks at the machine again and
// goes on from what is there, so nothing half done from an earlier one can pass for ready.
import type { ComputeFailure, ComputeSetup, ComputeSetupState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CommandResolutionCache,
  isCommandAvailable,
  resolveCommandPath,
} from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { refreshPathFromLoginShell, refreshWindowsPath } from "../../os-jank.ts";
import * as ProcessRunner from "../../processRunner.ts";

type Running = Extract<ComputeSetupState, { kind: "running" }>;
/** Where a run ends without Docker Sandboxes being ready. */
type Stop = Exclude<ComputeSetupState, Running>;
type Need = Extract<Stop, { kind: "needs" }>["need"];

const DOWNLOAD_TIMEOUT = "30 minutes";
/** Docker's codes run out after 15 minutes. */
const SIGN_IN_TIMEOUT = "16 minutes";
const HYPERVISOR = "Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All";
const PACKAGE = "docker-sbx";
/** dpkg's words for a package whose installation was cut short. */
const UNFINISHED = / (unpacked|half-installed|half-configured|triggers-awaited|triggers-pending)$/;
const FINISH_PACKAGES = "sudo dpkg --configure -a";
/** Copies the package out of its user's reach before it is checked against Docker's signed list. */
const INSTALL_CHECKED = `set -e
folder=$(mktemp -d /var/tmp/t3-docker-sandboxes-XXXXXX)
trap 'rm -rf "$folder"' EXIT
cp "$1" "$folder/${PACKAGE}.deb"
echo "$2  $folder/${PACKAGE}.deb" | sha256sum --check --quiet
apt-get -o DPkg::Lock::Timeout=300 install -y "$folder/${PACKAGE}.deb"`;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

const Diagnosis = Schema.fromJsonString(
  Schema.Struct({
    checks: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })),
  }),
);
const readDiagnosis = Schema.decodeOption(Diagnosis);

const needs = (need: Need, how: { readonly command?: string; readonly file?: string } = {}) =>
  Effect.fail<Stop>({ kind: "needs", need, ...how });

const failed = (
  step: Extract<Stop, { kind: "failed" }>["step"],
  output?: { readonly stdout: string; readonly stderr: string } | null,
) => {
  const said = (output?.stderr.trim() || output?.stdout.trim() || "").replace(ANSI, "");
  const lines = said.split("\n");
  // apt says why in such a line, and may go on after it.
  const detail = (lines.find((line) => line.startsWith("E: ")) ?? lines.at(-1))?.trim().slice(0, 300);
  return Effect.fail<Stop>({ kind: "failed", step, ...(detail && { detail }) });
};

/** Docker's page for this sign-in, once `sbx login` has printed all of its line. */
export function signInPage(printed: string): Running["signIn"] | null {
  for (const [, link = ""] of printed.matchAll(/(https:\/\/\S+)\s/g)) {
    const url = URL.parse(link);
    const code = url?.searchParams.get("user_code");
    if (url && code && /(^|\.)docker\.com$/.test(url.hostname)) return { url: url.href, code };
  }
  return null;
}

/** What Docker supports: https://docs.docker.com/ai/sandboxes/get-started/ */
export const supportedInstaller = (host: {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly kernelRelease: string;
  readonly osRelease: string;
}): ComputeSetup["installer"] => {
  const { platform, architecture, kernelRelease, osRelease } = host;
  const [major = 0, , build = 0] = kernelRelease.split(".").map(Number);
  if (platform === "darwin") return architecture === "arm64" && major >= 23 ? "homebrew" : null;
  if (platform === "win32") return architecture === "x64" && build >= 22_000 ? "winget" : null;
  if (platform !== "linux" || !["x64", "arm64"].includes(architecture)) return null;
  const field = (name: string) =>
    new RegExp(`^${name}="?([^"\n]*)"?$`, "m").exec(osRelease)?.[1] ?? "";
  return field("ID") === "ubuntu" && Number(field("VERSION_ID")) >= 24.04 ? "apt" : null;
};

export interface SbxSetupOptions {
  readonly command: string;
  readonly stateDir: string;
  readonly apt?: string;
  readonly kvm?: string;
  readonly osRelease?: string;
}

export const makeSbxSetup = Effect.fn("SbxSetup.make")(function* ({
  command,
  stateDir,
  apt = "/etc/apt",
  kvm = "/dev/kvm",
  osRelease = "/etc/os-release",
}: SbxSetupOptions) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const user = (yield* HostProcess.Username) ?? env.USER ?? "root";
  const isRoot = user === "root";
  const installer = supportedInstaller({
    platform,
    architecture: yield* HostProcess.Architecture,
    kernelRelease: yield* HostProcess.KernelRelease,
    osRelease: yield* fs.readFileString(osRelease).pipe(Effect.orElseSucceed(() => "")),
  });

  const state = yield* SubscriptionRef.make<ComputeSetupState | null>(null);
  const gate = yield* Semaphore.make(1);
  let fiber: Fiber.Fiber<void> | null = null;
  /** What a run that failed or was cancelled couldn't put right. */
  let aptBroken: Stop | null = null;

  const report = (next: Pick<Running, "step" | "signIn">) =>
    SubscriptionRef.update(state, (current): ComputeSetupState => ({
      kind: "running",
      ...next,
      ...(current?.kind === "running" && current.stopping && { stopping: true }),
    }));

  /** Null if it couldn't start or took too long. Every program here is told not to ask anything. */
  const run = (
    program: string,
    args: ReadonlyArray<string>,
    options: {
      readonly timeout?: Duration.Input;
      readonly cwd?: string;
      readonly stdin?: string;
      readonly onStdoutChunk?: (chunk: Uint8Array) => void;
    } = {},
  ) =>
    runner
      .run({
        command: program,
        args,
        env: { ...env, NONINTERACTIVE: "1", HOMEBREW_NO_ENV_HINTS: "1" },
        timeout: "1 minute",
        ...options,
      })
      .pipe(Effect.orElseSucceed(() => null));
  const isThere = (program: string) =>
    isCommandAvailable(program, { env }).pipe(
      Effect.provideContext(services),
      Effect.provideService(CommandResolutionCache, new Map()),
    );
  const succeeds = (program: string, args: ReadonlyArray<string>) =>
    Effect.map(run(program, args), (output) => output?.code === 0);
  const sbx = (args: ReadonlyArray<string>) => run(command, ["--no-input", ...args]);

  const install = Effect.fnUntraced(function* (...input: Parameters<typeof run>) {
    const [program, args, options] = input;
    const output = yield* run(program, args, { timeout: DOWNLOAD_TIMEOUT, ...options });
    if (output?.code === 0) return output;
    return yield* output?.stderr.includes("dpkg --configure -a")
      ? needs("packages", { command: FINISH_PACKAGES })
      : failed("installing", output);
  });

  const canSudo = isRoot ? Effect.succeed(true) : succeeds("sudo", ["-n", "true"]);
  const asRoot = (args: ReadonlyArray<string>, options?: { readonly stdin: string }) => {
    // Docker's script reads the first three, and a server that is root itself may have them.
    const unset = ["CHANNEL", "DOWNLOAD_URL", "DRY_RUN"].flatMap((name) => ["-u", name]);
    const line = [...unset, "DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_SUSPEND=1", ...args];
    return isRoot ? install("env", line, options) : install("sudo", ["-n", "env", ...line], options);
  };
  /** Nobody but root can stop these, and cutting them short is what breaks a package. */
  const toItsEnd = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join), Effect.uninterruptible);

  const mayUseKvm = fs.access(kvm, { readable: true, writable: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  const hasKvm = fs.exists(kvm).pipe(Effect.orElseSucceed(() => false));
  // The group counts from the next login on, the access rule until the next start.
  const allowKvm = Effect.map(isThere("setfacl"), (setfacl) => [
    ["usermod", "-aG", "kvm", user],
    ...(setfacl ? [["setfacl", "-m", `u:${user}:rw`, kvm]] : []),
  ]);
  const quote = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word}'`);
  const byHand = (lines: ReadonlyArray<ReadonlyArray<string>>) =>
    lines.map((line) => ["sudo", ...line].map(quote).join(" "));

  const packageStatus = run("dpkg-query", ["-W", "-f=${Status}", PACKAGE]).pipe(
    Effect.map((output) => (output?.code === 0 ? output.stdout.trim() : "")),
  );
  const hasPackage = run("apt-cache", ["madison", PACKAGE]).pipe(
    Effect.map((output) => (output?.stdout.trim() ?? "") !== ""),
  );
  /** Where Docker's packages come from on this machine, whatever that file is called. */
  const dockerSource = Effect.gen(function* () {
    const format = ["--format", "$(SOURCESENTRY) $(SITE)", "Created-By: Packages"];
    const sources = yield* run("apt-get", ["indextargets", ...format]);
    const used = /^(.+?)(?::\d+)? \S*\bdownload\.docker\.com\b/m.exec(sources?.stdout ?? "")?.[1];
    if (used) return { file: used, used: true };
    // Docker's script writes over this one, and whoever turned it off had a reason.
    const file = path.join(apt, "sources.list.d", "docker.list");
    const there = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false));
    return there ? { file, used: false } : null;
  });
  const dockerFiles = Effect.forEach(["sources.list.d", "keyrings"], (name) =>
    fs.readDirectory(path.join(apt, name)).pipe(
      Effect.orElseSucceed(() => []),
      Effect.map((files) =>
        files
          .filter((file) => file.startsWith("docker"))
          .map((file) => path.join(apt, name, file)),
      ),
    ),
  ).pipe(Effect.map((found) => found.flat()));

  const installWithAptByHand = Effect.gen(function* () {
    const known = yield* hasPackage;
    const source = known ? null : yield* dockerSource;
    if (source && !source.used) return yield* needs("source", { file: source.file });
    const kvmToo = (yield* hasKvm) && !(yield* mayUseKvm);
    return yield* needs("password", {
      command: [
        known || source
          ? "sudo apt-get update"
          : "curl -fsSL https://get.docker.com | sudo REPO_ONLY=1 sh",
        `sudo apt-get install -y ${PACKAGE}`,
        ...(kvmToo ? byHand(yield* allowKvm) : []),
      ].join(" && "),
      ...(source && { file: source.file }),
    });
  });

  /** What runs as root is either never on the disk before it does, or checked by root itself. */
  const addPackage = Effect.fnUntraced(function* (addSource: boolean) {
    if (addSource) {
      const script = yield* install("curl", ["-fsSL", "--retry", "3", "https://get.docker.com"]);
      yield* toItsEnd(asRoot(["REPO_ONLY=1", "sh"], { stdin: script.stdout }));
    }
    const folder = yield* fs
      .makeTempDirectoryScoped({ directory: stateDir, prefix: "docker-sandboxes-" })
      .pipe(Effect.catch(() => failed("installing")));
    // Apart from the installation and without root, so that a person can cancel the long part.
    yield* install("apt-get", ["download", PACKAGE], { cwd: folder });
    const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []));
    const file = names.find((name) => name.endsWith(".deb"));
    const about = yield* run("apt-cache", ["show", "--no-all-versions", PACKAGE]);
    const digest = /^SHA256: ([0-9a-f]{64})$/m.exec(about?.stdout ?? "")?.[1];
    if (!file || !digest) return yield* failed("installing");
    yield* toItsEnd(asRoot(["sh", "-c", INSTALL_CHECKED, "sh", path.join(folder, file), digest]));
  }, Effect.scoped);

  const installWithApt = Effect.gen(function* () {
    // apt would finish these along with ours, and nobody asked for that.
    const all = yield* run("dpkg-query", ["-W", "-f=${Package} ${Status}\\n"]);
    const others = (all?.stdout ?? "")
      .split("\n")
      .filter((line) => !line.startsWith(`${PACKAGE} `) && !line.endsWith(" half-installed"));
    if (others.some((line) => UNFINISHED.test(line)))
      return yield* needs("packages", { command: FINISH_PACKAGES });
    if (!(yield* canSudo)) return yield* installWithAptByHand;

    yield* toItsEnd(asRoot(["apt-get", "update"]));
    const known = yield* hasPackage;
    const source = known ? null : yield* dockerSource;
    if (source) return yield* needs("source", { file: source.file });

    const filesBefore = yield* dockerFiles;
    const halfBefore = UNFINISHED.test(yield* packageStatus);
    /** Leaves apt as it was. Says so where it doesn't work any more. */
    const takeBack = Effect.gen(function* () {
      if (!halfBefore && UNFINISHED.test(yield* packageStatus))
        yield* Effect.ignore(asRoot(["dpkg", "--force-remove-reinstreq", "--remove", PACKAGE]));
      const added = (yield* dockerFiles).filter((file) => !filesBefore.includes(file));
      if (added.length > 0) yield* Effect.ignore(asRoot(["rm", "-f", ...added]));
      return yield* asRoot(["apt-get", "update"]).pipe(
        Effect.as(null),
        Effect.catch((stop) => Effect.succeed(stop)),
      );
    });
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(restore(addPackage(!known)));
        if (Exit.isSuccess(exit) || (yield* packageStatus).endsWith(" ok installed"))
          return yield* exit;
        aptBroken = yield* takeBack;
        return yield* aptBroken ? Effect.fail(aptBroken) : exit;
      }),
    );
  });

  const installWithHomebrew = Effect.gen(function* () {
    const found = yield* resolveCommandPath("brew", { env }).pipe(Effect.provideContext(services));
    const usual = "/opt/homebrew/bin/brew";
    const brew =
      found ?? ((yield* fs.exists(usual).pipe(Effect.orElseSucceed(() => false))) ? usual : null);
    if (brew === null) return yield* needs("homebrew");
    yield* install(brew, ["install", "docker/tap/sbx"]);
  });

  const installWithWinget = Effect.gen(function* () {
    if (!(yield* succeeds("winget", ["--version"]))) return yield* needs("winget");
    const agreed = ["--accept-source-agreements", "--accept-package-agreements"];
    yield* install("winget", ["install", "-h", "--exact", "--id", "Docker.sbx", ...agreed]);
  });

  /** Homebrew and winget change the PATH of new shells, not of a server that already runs. */
  const readPath = platform === "win32" ? refreshWindowsPath() : refreshPathFromLoginShell();
  const refreshPath = (platform === "linux" ? Effect.void : readPath).pipe(
    Effect.provideContext(services),
    Effect.provideService(HostProcess.Environment, env),
    Effect.ignoreCause,
  );
  const isInstalled = Effect.gen(function* () {
    if (!(yield* isThere(command)) || !(yield* succeeds(command, ["version"]))) return false;
    // Its files can be there before the package is.
    return installer !== "apt" || !UNFINISHED.test(yield* packageStatus);
  });

  const diagnose = Effect.gen(function* () {
    const output = yield* sbx(["diagnose", "--format", "json"]);
    const checks = readDiagnosis(output?.stdout ?? "").pipe(
      Option.match({ onNone: () => [], onSome: (found) => found.checks }),
    );
    const statusOf = (id: string) => checks.find((check) => check.id === id)?.status;
    const signedIn = statusOf("authentication");
    return {
      virtualization: statusOf("virtualization") !== "fail",
      // A warning is no reason to replace a sign-in that works.
      signedIn:
        signedIn === "pass" ||
        (signedIn !== "fail" && (yield* sbx(["ls", "--json"]))?.code === 0),
    };
  });

  const allowVirtualMachines = Effect.gen(function* () {
    if (platform === "win32") return yield* needs("hypervisor", { command: HYPERVISOR });
    // With the right to use them already there, more rights can't help.
    if (platform !== "linux" || !(yield* hasKvm) || (yield* mayUseKvm))
      return yield* needs("virtualization");
    if (!(yield* canSudo)) {
      const groups = yield* run("id", ["-nG", user]);
      if (groups?.stdout.trim().split(/\s+/).includes("kvm")) return yield* needs("new_login");
      return yield* needs("password", { command: byHand(yield* allowKvm).join(" && ") });
    }
    yield* report({ step: "allowing" });
    // Whether they helped shows when sbx looks again.
    for (const line of yield* allowKvm) yield* toItsEnd(Effect.ignore(asRoot(line)));
    if (!(yield* diagnose).virtualization)
      return yield* needs((yield* mayUseKvm) ? "virtualization" : "new_login");
  });

  const signIn = Effect.gen(function* () {
    yield* report({ step: "signing_in" });
    const page = yield* Deferred.make<NonNullable<Running["signIn"]>>();
    const decoder = new TextDecoder();
    let printed = "";
    yield* Deferred.await(page).pipe(
      Effect.flatMap((found) => report({ step: "signing_in", signIn: found })),
      Effect.forkScoped,
    );
    const output = yield* run(command, ["login"], {
      timeout: SIGN_IN_TIMEOUT,
      onStdoutChunk: (chunk) => {
        printed += decoder.decode(chunk, { stream: true });
        const found = signInPage(printed);
        if (found) Deferred.doneUnsafe(page, Effect.succeed(found));
      },
    });
    if (output?.code === 0) return;
    return yield* signInPage(printed) ? needs("sign_in") : failed("signing_in", output);
  }).pipe(Effect.scoped);

  const prepare = Effect.gen(function* () {
    yield* report({ step: "checking" });
    if (!(yield* isInstalled)) yield* refreshPath;
    if (!(yield* isInstalled)) {
      if (installer === null) return yield* needs("system");
      yield* report({ step: "installing" });
      const ended = yield* Effect.result(
        { apt: installWithApt, homebrew: installWithHomebrew, winget: installWithWinget }[
          installer
        ],
      );
      yield* refreshPath;
      // An installer may complain although everything is there.
      if (!(yield* isInstalled))
        return yield* Result.isFailure(ended) ? Effect.fail(ended.failure) : failed("installing");
      yield* report({ step: "checking" });
    }
    const found = yield* diagnose;
    if (!found.virtualization) yield* allowVirtualMachines;
    if (!found.signedIn) yield* signIn;
    // Without rules it makes no sandbox. It refuses this where a person has set some.
    const rules = yield* sbx(["policy", "init", "balanced"]);
    if (rules?.code !== 0 && (yield* sbx(["policy", "ls"]))?.code !== 0)
      return yield* failed("checking", rules);
  });

  return {
    look: Effect.map(SubscriptionRef.get(state), (now): ComputeSetup => ({
      installer,
      state: now,
    })),
    changes: SubscriptionRef.changes(state).pipe(Stream.drop(1)),

    /** Goes on by itself. While it runs, another start changes nothing. */
    start: Effect.fn("SbxSetup.start")(
      function* (turnOn: Effect.Effect<unknown, ComputeFailure>) {
        if ((yield* SubscriptionRef.get(state))?.kind === "running") return;
        aptBroken = null;
        yield* report({ step: "checking" });
        const last = report({ step: "turning_on" }).pipe(
          Effect.andThen(turnOn),
          Effect.mapError((failure): Stop => ({ kind: "failed", step: "turning_on", failure })),
        );
        fiber = yield* prepare.pipe(
          Effect.andThen(last),
          Effect.as(null),
          Effect.catch((stop) => Effect.succeed(stop)),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.succeed(null)
              : Effect.logError("Docker Sandboxes can't be set up", cause).pipe(
                  Effect.as<Stop>({ kind: "failed", step: "checking" }),
                ),
          ),
          Effect.flatMap((end) => SubscriptionRef.set(state, end)),
          Effect.onInterrupt(() => SubscriptionRef.set(state, aptBroken)),
          Effect.forkIn(scope),
        );
      },
      (effect) => gate.withPermit(Effect.uninterruptible(effect)),
    ),

    /** Also takes back what it says of an earlier run. */
    cancel: gate.withPermit(
      Effect.gen(function* () {
        const now = yield* SubscriptionRef.get(state);
        if (now?.kind !== "running" || fiber === null)
          return yield* SubscriptionRef.set(state, null);
        yield* SubscriptionRef.set(state, { ...now, stopping: true });
        yield* Fiber.interrupt(fiber).pipe(Effect.forkIn(scope));
      }),
    ),
  };
});
export type SbxSetup = Effect.Success<ReturnType<typeof makeSbxSetup>>;
