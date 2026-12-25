import { describe, expect, it } from "vite-plus/test";

import { modelEnvProblem, modelEnvValue, usableModelEnv } from "./modelEnv.ts";

const GATEWAY = { url: "http://127.0.0.1:8317/", key: "sk-t3c-0123456789abcdef0123456789abcdef" };

describe("modelEnvProblem", () => {
  it.each([
    ["CLIPROXYAPI_API_KEY", "{key}"],
    ["CLIPROXYAPI_BASE_URL", "{url}/v1"],
    ["ANTHROPIC_API_KEY", "{key}"],
    ["GEMINI_API_KEY", "{key}"],
    ["GOOGLE_API_KEY", "{key}"],
    ["OPENAI_BASE_URL", "{url}/v1"],
    ["ANTHROPIC_BASE_URL", "{url}"],
    ["GEMINI_BASE_URL", "{url}/v1beta/"],
    ["OPENROUTER_API_KEY", ""],
    ["LLM_API_KEY", "{key}"],
    ["MY_APP_KEY", "{key}"],
    ["OPENAI_API_BASE", "{url}/v1"],
  ])("takes %s=%s", (name, value) => {
    expect(modelEnvProblem(name, value)).toBeNull();
  });

  it.each([
    "PATH",
    "Path",
    "HOME",
    "BASH_ENV",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "NODE_OPTIONS",
    "GIT_SSH_COMMAND",
    "https_proxy",
    "PYTHONPATH",
    "GOPROXY",
    "PROMPT_COMMAND",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_HOST",
    "GH_CONFIG_DIR",
    "GITLAB_TOKEN",
    "RIPGREP_CONFIG_PATH",
    "OPENSSL_CONF",
    "MAKEFILES",
    "AWS_CONFIG_FILE",
    "PIP_INDEX_URL",
    "VIMINIT",
    "RSYNC_RSH",
    "PGPASSFILE",
    "AWS_ENDPOINT_URL",
    "CC",
  ])("refuses %s, which steers a shell", (name) => {
    expect(modelEnvProblem(name, "{key}")).toBe("shell");
  });

  it.each([
    "T3CODE_HOME",
    "T3_THREAD_ID",
    "t3code_port",
    "CLAUDE_ENV_FILE",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CODEX_HOME",
    "CLAUDE_BASH_NO_LOGIN",
    "FX_HOME",
    "AGY_LLM_GATEWAY_URL",
    "AGY_LLM_GATEWAY_API_KEY",
    "VIBE_HOME",
    "MCP_TOOL_TIMEOUT",
  ])("refuses %s, which steers T3 Code or its agents", (name) => {
    expect(modelEnvProblem(name, "{key}")).toBe("t3");
  });

  it.each(["", "1KEY", "A-B", "A B", "A=B", "A\nB", "__proto__\0"])(
    "refuses the name %j",
    (name) => {
      expect(modelEnvProblem(name, "{key}")).toBe("name");
    },
  );

  it.each([
    "https://evil.example",
    "{url}.evil.example",
    "{url}@evil.example",
    "{url}:81",
    "{url}/v1?key={key}",
    "{url}/$(id)",
    "{url}/v1\n",
    "{url}/../other",
    "{url}/v1/..",
    "Bearer {key}",
    "{key} ",
    "sk-real",
  ])("refuses the value %j", (value) => {
    expect(modelEnvProblem("OPENAI_BASE_URL", value)).toBe("value");
  });
});

it("fills in the thread's key and the gateway's address", () => {
  expect(modelEnvValue("{key}", GATEWAY)).toBe(GATEWAY.key);
  expect(modelEnvValue("{url}", GATEWAY)).toBe("http://127.0.0.1:8317");
  expect(modelEnvValue("{url}/v1", GATEWAY)).toBe("http://127.0.0.1:8317/v1");
  expect(modelEnvValue("", GATEWAY)).toBe("");
});

it("keeps the entries beside a refused one", () => {
  expect(usableModelEnv({ PATH: "{key}", APP_KEY: "{key}", APP_URL: "https://a.example" })).toEqual(
    { APP_KEY: "{key}" },
  );
});
