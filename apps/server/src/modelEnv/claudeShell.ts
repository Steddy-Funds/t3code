import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { digest } from "../compute/Core.ts";

const HELD_AS = "T3CODE_SHELL_";
const USERS_FILE = "T3CODE_USER_ENV_FILE";

const scriptFor = (names: ReadonlyArray<string>) =>
  [
    `if [ -n "\${${USERS_FILE}:-}" ] && [ -r "$${USERS_FILE}" ]; then . "$${USERS_FILE}"; fi`,
    ...names.map((name) => `export ${name}="$${HELD_AS}${name}"`),
    "",
  ].join("\n");

export const claudeShell = Effect.fn("claudeShell")(function* (input: {
  readonly variables: Readonly<Record<string, string>>;
  readonly stateDir: string;
  readonly usersFile: Effect.Effect<string | undefined>;
}) {
  const names = Object.keys(input.variables).toSorted();
  if (names.length === 0) return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const script = scriptFor(names);
  const folder = path.join(input.stateDir, "claude-shell-env");
  const file = path.join(folder, `${digest(script)}.sh`);
  const written = yield* fileSystem
    .readFileString(file)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (written !== script) {
    yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 });
    const draft = yield* fileSystem.makeTempFile({ directory: folder });
    yield* fileSystem.writeFileString(draft, script);
    yield* fileSystem.chmod(draft, 0o600);
    yield* fileSystem.rename(draft, file);
  }
  return {
    settings: { CLAUDE_ENV_FILE: file },
    process: {
      ...Object.fromEntries(names.map((name) => [`${HELD_AS}${name}`, input.variables[name]])),
      [USERS_FILE]: (yield* input.usersFile) ?? "",
    },
  };
});
