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
const HYPERVISOR =
  "Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All";
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

const Diagnosis = Schema.fromJsonString(
  Schema.Struct({
    checks: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })),
  }),
);
const readDiagnosis = Schema.decodeOption(Diagnosis);

const needs = (need: Need, command?: string) =>
  Effect.fail<Stop>({ kind: "needs", need, ...(command && { command }) });

const failed = (
  step: Extract<Stop, { kind: "failed" }>["step"],
  output?: { readonly stdout: string; readonly stderr: string } | null,
) => {
  const said = (output?.stderr.trim() || output?.stdout.trim() || "").replace(ANSI, "");
  const detail = said.split("\n").at(-1)?.trim().slice(0, 300);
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
  readonly kvm?: string;
  readonly osRelease?: string;
}

export const makeSbxSetup = Effect.fn("SbxSetup.make")(function* ({
  command,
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
  const succeeds = (program: string, args: ReadonlyArray<string>) =>
    Effect.map(run(program, args), (output) => output?.code === 0);
  const sbx = (args: ReadonlyArray<string>) => run(command, ["--no-input", ...args]);

  const install = Effect.fnUntraced(function* (...input: Parameters<typeof run>) {
    const [program, args, options] = input;
    const output = yield* run(program, args, { timeout: DOWNLOAD_TIMEOUT, ...options });
    if (output?.code !== 0) return yield* failed("installing", output);
  });

  const canSudo = isRoot ? Effect.succeed(true) : succeeds("sudo", ["-n", "true"]);
  const asRoot = (args: ReadonlyArray<string>) => {
    const line = ["env", "DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_SUSPEND=1", ...args];
    return isRoot ? install("env", line.slice(1)) : install("sudo", ["-n", ...line]);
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
  const allowKvm = [
    ["usermod", "-aG", "kvm", user],
    ["setfacl", "-m", `u:${user}:rw`, kvm],
  ];
  const quote = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word}'`);
  const byHand = (lines: ReadonlyArray<ReadonlyArray<string>>) =>
    lines.map((line) => ["sudo", ...line].map(quote).join(" "));

  const installWithApt = Effect.gen(function* () {
    if (!(yield* canSudo))
      return yield* needs(
        "password",
        [
          "curl -fsSL https://get.docker.com | sudo REPO_ONLY=1 sh",
          "sudo apt-get install -y docker-sbx",
          ...((yield* hasKvm) && !(yield* mayUseKvm) ? byHand(allowKvm) : []),
        ].join(" && "),
      );
    const folder = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-docker-sandboxes-" })
      .pipe(Effect.catch(() => failed("installing")));
    const script = path.join(folder, "get-docker.sh");
    yield* install("curl", ["-fsSL", "--retry", "3", "-o", script, "https://get.docker.com"]);
    // An installation of anything that was cut short blocks every later one until this.
    const keep = ["--force-confdef", "--force-confold"];
    yield* toItsEnd(asRoot(["dpkg", ...keep, "--configure", "-a"]));
    yield* toItsEnd(asRoot(["REPO_ONLY=1", "sh", script]));
    // Apart from the installation and without root, so that a person can cancel the long part.
    yield* install("apt-get", ["download", "docker-sbx"], { cwd: folder });
    const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []));
    const file = names.find((name) => name.endsWith(".deb"));
    if (!file) return yield* failed("installing");
    const wait = ["-o", "DPkg::Lock::Timeout=300"];
    yield* toItsEnd(asRoot(["apt-get", ...wait, "install", "-y", path.join(folder, file)]));
  }).pipe(Effect.scoped);

  const installWithHomebrew = Effect.gen(function* () {
    const found = yield* resolveCommandPath("brew", { env }).pipe(Effect.provideContext(services));
    const usual = "/opt/homebrew/bin/brew";
    const brew =
      found ??
      ((yield* fs.exists(usual).pipe(Effect.orElseSucceed(() => false))) ? usual : null);
    if (brew === null) return yield* needs("homebrew");
    // Older versions of Homebrew trust every tap and don't know this command.
    yield* run(brew, ["trust", "docker/tap"]);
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
    const here = yield* isCommandAvailable(command, { env }).pipe(
      Effect.provideContext(services),
      Effect.provideService(CommandResolutionCache, new Map()),
    );
    if (!here || !(yield* succeeds(command, ["version"]))) return false;
    if (installer !== "apt") return true;
    // Its files can be there before the package is.
    const known = yield* run("dpkg-query", ["-W", "-f=${Status}", "docker-sbx"]);
    return known?.code !== 0 || known.stdout.trim().endsWith(" ok installed");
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
      signedIn: signedIn
        ? signedIn === "pass"
        : (yield* sbx(["ls", "--json"]))?.code === 0,
    };
  });

  const allowVirtualMachines = Effect.gen(function* () {
    if (platform === "win32") return yield* needs("hypervisor", HYPERVISOR);
    if (platform !== "linux" || !(yield* hasKvm)) return yield* needs("virtualization");
    if (!(yield* canSudo)) {
      const groups = yield* run("id", ["-nG", user]);
      if (groups?.stdout.trim().split(/\s+/).includes("kvm")) return yield* needs("new_login");
      return yield* needs("password", byHand(allowKvm).join(" && "));
    }
    yield* report({ step: "allowing" });
    // Whether they helped shows when sbx looks again.
    for (const line of allowKvm) yield* toItsEnd(Effect.ignore(asRoot(line)));
    if (!(yield* diagnose).virtualization) return yield* needs("new_login");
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
          Effect.onInterrupt(() => SubscriptionRef.set(state, null)),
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
