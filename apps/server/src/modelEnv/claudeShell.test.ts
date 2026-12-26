import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Claude Code reads the file with a real shell.
import * as NodeChildProcess from "node:child_process";

import { claudeShell } from "./claudeShell.ts";

const KEY = `sk-t3c-${"5f".repeat(16)}`;

it.effect("gives a shell the app's names and the user's own file, and holds no key on disk", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped();
    const usersFile = `${stateDir}/my own.sh`;
    yield* fileSystem.writeFileString(usersFile, "export MINE=kept\n");
    const shell = yield* claudeShell({
      variables: { ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: "" },
      stateDir,
      usersFile: Effect.succeed(usersFile),
    });
    assert.isNotNull(shell);
    assert.notProperty(shell!.process, "ANTHROPIC_API_KEY");
    assert.notInclude(Object.values(shell!.process), KEY);
    const file = shell!.settings.CLAUDE_ENV_FILE;
    assert.notInclude(yield* fileSystem.readFileString(file), KEY);
    assert.equal((yield* fileSystem.stat(file)).mode & 0o777, 0o600);
    const printed = (environment: Record<string, string | undefined>) =>
      NodeChildProcess.execFileSync(
        "/bin/bash",
        ["-euc", '. "$0"; echo "$ANTHROPIC_API_KEY|${ANTHROPIC_AUTH_TOKEN-unset}|${MINE-}"', file],
        { env: { ...environment, ANTHROPIC_AUTH_TOKEN: "the agent's own" }, encoding: "utf8" },
      ).trim();
    assert.equal(printed(shell!.process), `${KEY}||kept`);
    assert.equal(printed({ ...shell!.process, T3CODE_USER_ENV_FILE: "" }), `${KEY}||`);
    assert.equal(printed({ ...shell!.process, T3CODE_USER_ENV_FILE: file }), `${KEY}||`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
