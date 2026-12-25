import * as Schema from "effect/Schema";

export const MODEL_ENV_KEY = "{key}";
export const MODEL_ENV_URL = "{url}";

export const MODEL_ENV_NAME_PATTERN = "^[A-Za-z_][A-Za-z0-9_]{0,127}$";
export const MODEL_ENV_VALUE_PATTERN =
  "^(?!.*/\\.\\.(?:/|$))(?:\\{key\\}|\\{url\\}(?:/[A-Za-z0-9._~/-]*)?)?$";
export const MODEL_ENV_MAX_NAMES = 50;

export const ModelEnv = Schema.Record(Schema.String, Schema.String).check(
  Schema.isMaxProperties(MODEL_ENV_MAX_NAMES),
);
export type ModelEnv = typeof ModelEnv.Type;

const isName = new RegExp(MODEL_ENV_NAME_PATTERN);
const isValue = new RegExp(MODEL_ENV_VALUE_PATTERN);

const STEERS_A_SHELL = new RegExp(
  `^(?:${[
    "PATH|HOME|USER|USERNAME|LOGNAME|SHELL|PWD|OLDPWD|IFS|ENV|CDPATH|FPATH|MANPATH|INFOPATH",
    "PS[0-9]|PROMPT|PROMPT_COMMAND|SHELLOPTS|GLOBIGNORE|HISTFILE|ZDOTDIR|FCEDIT|INPUTRC",
    "TERM|TERMINFO|TERMINFO_DIRS|COLORTERM|TZ|LANG|LANGUAGE|HOSTNAME|PORT|DISPLAY",
    "TMP|TEMP|TMPDIR|EDITOR|VISUAL|PAGER|BROWSER|LESSOPEN|LESSCLOSE|MAKEFLAGS|MAKEFILES|VIMINIT|EXINIT",
    "CC|CXX|CPP|LD|AR|AS|NM|RANLIB|MAKE",
    "COMSPEC|PATHEXT|PSMODULEPATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|USERPROFILE|APPDATA|LOCALAPPDATA",
    "GCONV_PATH|LOCPATH|NLSPATH|HOSTALIASES|RES_OPTIONS|CLASSPATH|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS",
    "SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|CURL_HOME|WGETRC|NETRC|KUBECONFIG",
    "(?:HTTP|HTTPS|ALL|NO|FTP)_PROXY",
    "(?:LC|LD|DYLD|BASH|GIT|NODE|NPM|PNPM|YARN|BUN|DENO|XDG|SSH|GPG|SUDO|DOCKER|SYSTEMD|DBUS|MSYS|CYGWIN|WSL)_.*",
    "(?:MALLOC|GLIBC|PYTHON|RUBY|PERL|CARGO|RUST|ELECTRON).*",
    "(?:GH|GITHUB|GLAB|GITLAB|BITBUCKET|PIP|PIPX|UV|POETRY|CONDA|HOMEBREW|MISE|ASDF|DIRENV|FZF|RIPGREP)_.*",
    "(?:ZSH|KSH|FISH|OPENSSL|CURL|WGET|HG|JJ|COMPOSE|BUILDKIT|PODMAN|HELM|CLOUDSDK|GCLOUD)_.*",
    "SHINIT|SVN_SSH|CPATH|PGPASSFILE|PGSERVICEFILE|PGSYSCONFDIR|GOOGLE_APPLICATION_CREDENTIALS|AWS_(?:CA_BUNDLE|ENDPOINT_URL.*)",
    ".*_(?:PATH|FILE|DIR|HOME|CONF|CONFIG|RC|OPTIONS|OPTS|FLAGS|ARGS|COMMAND|CMD|RSH|PRELOAD|PROXY)|.*FLAGS",
    "GEM_(?:HOME|PATH)|GO(?:PATH|ROOT|BIN|FLAGS|ENV|PROXY|TOOLCHAIN|PRIVATE|SUMDB|INSECURE)",
  ].join("|")})$`,
  "i",
);

const STEERS_T3 =
  /^(?:T3.*|CLAUDECODE|(?:CODEX|PI|AGY)_.*|(?:CLAUDE|OPENCODE|ANTIGRAVITY|FX|OMP|HERMES|VIBE|DROID)_(?!API_KEY$).*|MCP_(?:TIMEOUT|TOOL_TIMEOUT|CONNECTION_.*)|ENABLE_TOOL_SEARCH)$/i;

export type ModelEnvProblem = "name" | "shell" | "t3" | "value";

export function modelEnvProblem(name: string, value: string): ModelEnvProblem | null {
  if (!isName.test(name)) return "name";
  if (STEERS_T3.test(name)) return "t3";
  if (STEERS_A_SHELL.test(name)) return "shell";
  return isValue.test(value) ? null : "value";
}

export const usableModelEnv = (modelEnv: ModelEnv): ModelEnv =>
  Object.fromEntries(
    Object.entries(modelEnv).filter(([name, value]) => modelEnvProblem(name, value) === null),
  );

export function modelEnvValue(value: string, app: { readonly url: string; readonly key: string }) {
  if (value === MODEL_ENV_KEY) return app.key;
  return value.startsWith(MODEL_ENV_URL)
    ? `${app.url.replace(/\/+$/, "")}${value.slice(MODEL_ENV_URL.length)}`
    : value;
}
