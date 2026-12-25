import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { digest } from "../compute/Core.ts";

export const SHELL_EXPORTS = "T3CODE_SHELL_EXPORTS";
export const USERS_FILE = "T3CODE_USER_ENV_FILE";
const FOLDER = "claude-shell-env";

const SCRIPT = `t3code_users_file="\${${USERS_FILE}:-}"
unset ${USERS_FILE}
if [ -n "$t3code_users_file" ] && [ -r "$t3code_users_file" ]; then . "$t3code_users_file"; fi
unset t3code_users_file
eval "\${${SHELL_EXPORTS}:-}"
`;

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export const claudeShell = Effect.fn("claudeShell")(function* (input: {
  readonly variables: Readonly<Record<string, string>>;
  readonly stateDir: string;
  readonly usersFile: Effect.Effect<string | undefined>;
}) {
  const variables = Object.entries(input.variables).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  if (variables.length === 0) return null;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(input.stateDir, FOLDER);
  const file = path.join(folder, `${digest(SCRIPT)}.sh`);
  const written = yield* fileSystem
    .readFileString(file)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (written !== SCRIPT) {
    yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 });
    const draft = yield* fileSystem.makeTempFile({ directory: folder });
    yield* fileSystem.writeFileString(draft, SCRIPT);
    yield* fileSystem.chmod(draft, 0o600);
    yield* fileSystem.rename(draft, file);
  }
  return {
    settings: { CLAUDE_ENV_FILE: file },
    process: {
      [SHELL_EXPORTS]: variables
        .map(([name, value]) => `export ${name}=${quoted(value)}`)
        .join("; "),
      [USERS_FILE]: (yield* input.usersFile) ?? "",
    },
  };
});
