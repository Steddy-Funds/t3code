// Stand-in programs only: nothing here installs anything or contacts Docker.
// oxlint-disable effecttsgo/node-builtin-import -- The stand-ins are real executables, so every spawned command is recorded.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ComputeSetupState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ProcessRunner from "../../processRunner.ts";
import { makeSbxSetup, signInPage, supportedInstaller } from "./SbxSetup.ts";

const live = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));
/** Root's own copy of the package is what gets installed. */
const INSTALLED = /^apt-get .*install -y \/var\/tmp\/\S+\.deb$/gm;
const PAGE = "https://login.docker.com/activate?user_code=ABCD-EFGH";

/** An Ubuntu machine whose files say what is there: `sbx`, `signed-in`, `no-sudo` and so on. */
const machine = Effect.fn(function* () {
  const folder = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-sbx-setup-"))),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const file = (name: string) => NodePath.join(folder, name);
  const put = (name: string, text = "") =>
    Effect.promise(() => NodeFSP.writeFile(file(name), text, { mode: 0o755 }));
  const drop = (name: string) => Effect.promise(() => NodeFSP.rm(file(name)));
  const program = (name: string, body: string) =>
    put(name, `#!/bin/sh\necho "${name} $*" >> '${folder}/calls'\nat='${folder}'\n${body}\n`);
  const sbx = `case "$*" in
    version) ;;
    *diagnose*)
      auth=fail; [ -e "$at/signed-in" ] && auth=pass
      kvm=pass; [ -e "$at/no-kvm-right" ] && kvm=fail
      printf '{"checks":[{"id":"authentication","status":"%s"},{"id":"virtualization","status":"%s"}]}' $auth $kvm ;;
    login)
      echo "By logging in, you agree: https://www.docker.com/legal/ "
      echo "Open this URL to sign in: ${PAGE}"
      while [ ! -e "$at/approve" ]; do [ -e "$at/refuse" ] && exit 1; sleep 0.05; done
      touch "$at/signed-in" ;;
  esac`;
  // Nothing else is on the PATH, so that no test can reach what is really installed here.
  const tools = ["sh", "env", "cat", "cp", "rm", "touch", "sleep", "true", "chmod", "mktemp"];
  for (const tool of [...tools, "sha256sum"])
    yield* Effect.promise(async () => {
      const here = await NodeFSP.access(`/bin/${tool}`).then(
        () => `/bin/${tool}`,
        () => `/usr/bin/${tool}`,
      );
      await NodeFSP.symlink(here, file(tool));
    });
  yield* put("os-release", 'ID=ubuntu\nVERSION_ID="24.04"\n');
  yield* put("kvm");
  yield* put("calls");
  yield* program("sudo", '[ -e "$at/no-sudo" ] && exit 1\nshift\nexec "$@"');
  yield* Effect.promise(() => NodeFSP.mkdir(file("apt/sources.list.d"), { recursive: true }));
  yield* Effect.promise(() => NodeFSP.mkdir(file("apt/keyrings")));
  yield* put(
    "docker-script",
    `echo "docker-script $REPO_ONLY$CHANNEL" >> '${folder}/calls'
     echo > '${folder}/apt/keyrings/docker.asc'
     echo > '${folder}/apt/sources.list.d/docker.list'\n`,
  );
  yield* program("curl", 'cat "$at/docker-script"');
  yield* program("dpkg", 'rm -f "$at/package"');
  yield* program(
    "dpkg-query",
    'case "$*" in *docker-sbx*) cat "$at/package" ;; *) cat "$at/packages" ;; esac 2>/dev/null',
  );
  const digest = NodeCrypto.createHash("sha256").update("docker-sbx").digest("hex");
  yield* program(
    "apt-cache",
    `[ -e "$at/listed" ] || [ -e "$at/apt/sources.list.d/docker.list" ] || exit 0
    case "$1" in madison) echo "docker-sbx | 1" ;; show) echo "SHA256: ${digest}" ;; esac`,
  );
  yield* program("usermod", "exit 0");
  yield* program("setfacl", 'rm -f "$at/no-kvm-right"; chmod 600 "$at/kvm"');
  yield* program("id", "echo me");
  yield* put("sbx.new", `#!/bin/sh\necho "sbx $*" >> '${folder}/calls'\nat='${folder}'\n${sbx}\n`);
  yield* program(
    "apt-get",
    `case "$*" in
      indextargets*) cat "$at/sources" 2>/dev/null ;;
      update)
        [ -e "$at/apt/sources.list.d/docker.sources" ] && [ -e "$at/apt/sources.list.d/docker.list" ] &&
          { echo "E: Conflicting values set for option Signed-By" >&2; echo "W: more" >&2; exit 100; }
        exit 0 ;;
      download*)
        [ -e "$at/offline" ] && { echo "E: Failed to fetch docker-sbx" >&2; exit 100; }
        printf docker-sbx > docker-sbx_1_amd64.deb
        [ -e "$at/swapped" ] && echo more >> docker-sbx_1_amd64.deb
        exit 0 ;;
      *install*)
        [ -p "$at/slow" ] && { echo > "$at/begun"; cat "$at/slow"; }
        [ -e "$at/broken" ] && { printf 'install ok unpacked' > "$at/package"; exit 100; }
        cp "$at/sbx.new" "$at/sbx"; printf 'install ok installed' > "$at/package" ;;
    esac`,
  );
  const setup = yield* makeSbxSetup({
    command: "sbx",
    stateDir: folder,
    apt: file("apt"),
    kvm: file("kvm"),
    osRelease: file("os-release"),
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(HostProcess.KernelRelease, "6.8.0"),
    Effect.provideService(HostProcess.Username, "me"),
    Effect.provideService(HostProcess.Environment, { PATH: folder, CHANNEL: "test" }),
  );
  const states = yield* Queue.unbounded<ComputeSetupState | null>();
  yield* setup.changes.pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  yield* Effect.yieldNow;
  /** Everything it said until `done`, which is the last of it. */
  const until = Effect.fnUntraced(function* (done: (state: ComputeSetupState | null) => boolean) {
    const seen: Array<ComputeSetupState | null> = [];
    while (true) {
      const state = yield* Queue.take(states);
      seen.push(state);
      if (done(state)) return seen;
    }
  });
  const calls = Effect.promise(() => NodeFSP.readFile(file("calls"), "utf8"));
  let on = 0;
  const start = setup.start(Effect.sync(() => void on++));
  /** What a person does in a terminal: a whole installation, and the sign-in. */
  const byHand = Effect.gen(function* () {
    yield* Effect.promise(() => NodeFSP.copyFile(file("sbx.new"), file("sbx")));
    yield* put("package", "install ok installed");
    yield* put("signed-in");
  });
  const kvmRight = (mode: number) => Effect.promise(() => NodeFSP.chmod(file("kvm"), mode));
  const dockerFiles = Effect.promise(async () =>
    (await NodeFSP.readdir(file("apt"), { recursive: true })).filter((name) => /docker/.test(name)),
  );
  return {
    setup,
    dockerFiles,
    kvmRight,
    file,
    put,
    drop,
    calls,
    until,
    start,
    byHand,
    turnedOn: () => on,
  };
});
const ended = (state: ComputeSetupState | null) => state?.kind !== "running";
const signingIn = (state: ComputeSetupState | null) => state?.kind === "running" && !!state.signIn;

it.layer(live, { excludeTestServices: true })("SbxSetup", (it) => {
  it.effect("installs, shows Docker's page for the sign-in and turns it on", () =>
    Effect.gen(function* () {
      const { put, until, start, calls, turnedOn } = yield* machine();
      yield* start;
      yield* start;
      const seen = yield* until(signingIn);
      assert.deepEqual(seen.at(-1), {
        kind: "running",
        step: "signing_in",
        signIn: { url: PAGE, code: "ABCD-EFGH" },
      });
      assert.equal(turnedOn(), 0);
      yield* put("approve");
      assert.isNull((yield* until(ended)).at(-1));
      assert.equal(turnedOn(), 1);
      const made = yield* calls;
      assert.equal(made.match(INSTALLED)?.length, 1);
      assert.match(made, /^docker-script 1$/m);
      assert.include(made, "sbx --no-input policy init balanced");
    }),
  );

  it.effect("names the one command that needs a password, and goes on after it", () =>
    Effect.gen(function* () {
      const { put, until, start, calls, byHand, turnedOn } = yield* machine();
      yield* put("no-sudo");
      yield* start;
      assert.deepEqual((yield* until(ended)).at(-1), {
        kind: "needs",
        need: "password",
        command:
          "curl -fsSL https://get.docker.com | sudo REPO_ONLY=1 sh && sudo apt-get install -y docker-sbx",
      });
      assert.notMatch(yield* calls, /^sudo (?!-n true)/m);
      assert.equal(turnedOn(), 0);

      yield* byHand;
      yield* start;
      assert.isNull((yield* until(ended)).at(-1));
      assert.equal(turnedOn(), 1);
      assert.notInclude(yield* calls, "curl");
    }),
  );

  it.effect("starts over after a cut-off download or a half-installed package", () =>
    Effect.gen(function* () {
      const { put, drop, until, start, calls, byHand, turnedOn, dockerFiles } = yield* machine();
      yield* put("apt/keyrings/docker.gpg");
      yield* put("offline");
      yield* start;
      assert.deepEqual((yield* until(ended)).at(-1), {
        kind: "failed",
        step: "installing",
        detail: "E: Failed to fetch docker-sbx",
      });
      assert.deepEqual(yield* dockerFiles, ["keyrings/docker.gpg"]);

      yield* drop("offline");
      yield* put("broken");
      yield* start;
      assert.equal((yield* until(ended)).at(-1)?.kind, "failed");
      assert.match(yield* calls, /^dpkg .*--remove docker-sbx$/m);
      assert.deepEqual(yield* dockerFiles, ["keyrings/docker.gpg"]);

      yield* drop("broken");
      yield* byHand;
      yield* put("package", "install ok unpacked");
      yield* start;
      assert.isNull((yield* until(ended)).at(-1));
      assert.equal(turnedOn(), 1);
      assert.match(yield* calls, INSTALLED);
    }),
  );

  it.effect("leaves Docker's source alone where there is one, and other unfinished packages", () =>
    Effect.gen(function* () {
      const { file, put, drop, until, start, calls, dockerFiles } = yield* machine();
      const source = file("apt/sources.list.d/docker.sources");
      yield* put("apt/sources.list.d/docker.sources");
      yield* put("sources", `${source}:1 https://download.docker.com/linux/ubuntu\n`);
      yield* start;
      assert.deepEqual((yield* until(ended)).at(-1), {
        kind: "needs",
        need: "source",
        file: source,
      });

      yield* put("listed");
      yield* put("packages", "bash install ok installed\nother install ok half-configured\n");
      yield* start;
      assert.deepEqual((yield* until(ended)).at(-1), {
        kind: "needs",
        need: "packages",
        command: "sudo dpkg --configure -a",
      });
      yield* drop("packages");

      yield* put("swapped");
      yield* start;
      const swapped = (yield* until(ended)).at(-1);
      assert.equal(swapped?.kind === "failed" && swapped.step, "installing");
      assert.notMatch(yield* calls, INSTALLED);
      yield* drop("swapped");

      yield* start;
      yield* until(signingIn);
      assert.notMatch(yield* calls, /^(docker-script|dpkg) /m);
      assert.deepEqual(yield* dockerFiles, ["sources.list.d/docker.sources"]);
    }),
  );

  it.effect("ends a cancelled sign-in at once, and an installation once the package is whole", () =>
    Effect.gen(function* () {
      const { file, put, drop, until, start, setup, turnedOn } = yield* machine();
      yield* Effect.sync(() => {
        NodeChildProcess.execFileSync("mkfifo", [file("begun"), file("slow")]);
      });
      yield* start;
      yield* Effect.promise(() => NodeFSP.readFile(file("begun")));
      yield* setup.cancel;
      const stopping = yield* until((state) => state?.kind === "running" && !!state.stopping);
      assert.deepEqual(stopping.at(-1), {
        kind: "running",
        step: "installing",
        stopping: true,
      });
      yield* put("slow", "go on");
      assert.isNull((yield* until(ended)).at(-1));
      assert.equal(
        yield* Effect.promise(() => NodeFSP.readFile(file("package"), "utf8")),
        "install ok installed",
      );
      yield* drop("slow");

      yield* start;
      yield* until(signingIn);
      yield* setup.cancel;
      assert.isNull((yield* until(ended)).at(-1));
      yield* start;
      yield* until(signingIn);
      yield* put("refuse");
      assert.deepEqual((yield* until(ended)).at(-1), { kind: "needs", need: "sign_in" });
      assert.equal(turnedOn(), 0);
    }),
  );

  it.effect("gives the server's user the right to run virtual machines", () =>
    Effect.gen(function* () {
      const { file, put, drop, until, start, calls, byHand, turnedOn, kvmRight } = yield* machine();
      yield* byHand;
      yield* put("no-kvm-right");
      yield* start;
      assert.deepEqual((yield* until(ended)).at(-1), { kind: "needs", need: "virtualization" });
      assert.notInclude(yield* calls, "usermod");

      yield* kvmRight(0);
      yield* put("no-sudo");
      yield* start;
      assert.deepEqual((yield* until(ended)).at(-1), {
        kind: "needs",
        need: "password",
        command: `sudo usermod -aG kvm me && sudo setfacl -m u:me:rw ${file("kvm")}`,
      });
      yield* drop("no-sudo");
      yield* start;
      assert.isNull((yield* until(ended)).at(-1));
      assert.include(yield* calls, "usermod -aG kvm me");
      assert.equal(turnedOn(), 1);

      yield* put("no-kvm-right");
      yield* drop("kvm");
      yield* start;
      assert.deepEqual((yield* until(ended)).at(-1), { kind: "needs", need: "virtualization" });
    }),
  );
});

it("installs only where Docker supports it", () => {
  const on = (
    platform: NodeJS.Platform,
    architecture: NodeJS.Architecture,
    kernelRelease: string,
    osRelease = "",
  ) => supportedInstaller({ platform, architecture, kernelRelease, osRelease });
  const ubuntu = (version: string) => `NAME="Ubuntu"\nVERSION_ID="${version}"\nID=ubuntu\n`;
  assert.equal(on("linux", "arm64", "6.8.0", ubuntu("24.04")), "apt");
  assert.isNull(on("linux", "x64", "5.15.0", ubuntu("22.04")));
  assert.isNull(
    on("linux", "x64", "6.8.0", 'ID=linuxmint\nID_LIKE="ubuntu"\nVERSION_ID="24.04"\n'),
  );
  assert.equal(on("darwin", "arm64", "23.0.0"), "homebrew");
  assert.isNull(on("darwin", "arm64", "22.6.0"));
  assert.isNull(on("darwin", "x64", "24.0.0"));
  assert.equal(on("win32", "x64", "10.0.22631"), "winget");
  assert.isNull(on("win32", "x64", "10.0.19045"));
});

it("takes the sign-in page only from Docker, and only once its line is whole", () => {
  assert.deepEqual(signInPage(`Open this URL to sign in: ${PAGE}\n`), {
    url: PAGE,
    code: "ABCD-EFGH",
  });
  assert.isNull(signInPage(`Open this URL to sign in: ${PAGE}`));
  assert.isNull(signInPage("https://docker.com.example.org/activate?user_code=ABCD-EFGH\n"));
});
