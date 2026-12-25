# Project configuration (`t3.json`) and actions

Check a `t3.json` file into your repository root to share project actions (setup, dev, test, and cleanup scripts), worktree defaults, icons, and multi-repo settings with everyone opening the repo in T3 Code.

## Inheritance order

Settings that `t3.json` can declare resolve in this order (first non-inherited value wins):

1. **Project override** in Settings
2. **Environment setting** in Settings
3. **`t3.json`** in the repository
4. **Built-in default**

## Schema reference

Add `"$schema": "https://t3.codes/schema/t3.json"` for editor autocomplete and validation:

```json
{
  "$schema": "https://t3.codes/schema/t3.json",
  "iconPath": "assets/logo.svg",
  "defaultThreadEnvMode": "worktree",
  "worktreeSubmodules": "top-level",
  "worktreeSparsePatternsPath": ".t3/sparse-checkout",
  "ignoreRepositories": ["vendor/big"],
  "scripts": [
    {
      "name": "Setup",
      "command": "pnpm install",
      "icon": "configure",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Dev",
      "command": "pnpm dev",
      "icon": "play",
      "previewUrl": "http://localhost:3000",
      "autoOpenPreview": true,
      "stopOnSettle": true
    },
    {
      "name": "Clean",
      "command": "cargo clean",
      "icon": "build",
      "runOnSettle": true
    }
  ]
}
```

### Top-level fields

| Field                        | Values / Description                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iconPath`                   | Workspace-relative path to a project icon (checked before auto-detected icons).                                                                                                               |
| `defaultThreadEnvMode`       | `"local"` or `"worktree"` — default workspace mode for new threads.                                                                                                                           |
| `worktreeSubmodules`         | `"recursive"` (default), `"top-level"`, or `"none"`.                                                                                                                                          |
| `worktreeSparsePatternsPath` | Repo-relative path to a Git sparse-checkout pattern file (non-cone syntax; Git 2.35+).                                                                                                        |
| `ignoreRepositories`         | Repo-relative paths to exclude in [multi-repo projects](./multi-repo-projects.md).                                                                                                            |
| `worktreeLayout`             | Custom `{ "create": "...", "remove": "..." }` commands for multi-repo or custom worktrees (requires approval; see [Custom worktree layout](./multi-repo-projects.md#custom-worktree-layout)). |
| `modelEnv`                   | Variables that give an app the thread's own gateway key (see [Variables for apps](#variables-for-apps-modelenv)).                                                                             |
| `scripts`                    | Up to 50 project actions (see below).                                                                                                                                                         |

## Variables for apps (`modelEnv`)

An app that calls models itself, such as an eval, a script or a dev server, can run on a gateway key of the thread's own. Its calls then count on the thread that started it. This needs a [gateway](./usage.md#connect-a-gateway-budget) that makes such keys; with any other gateway, or none, T3 Code sets none of these variables.

```json
{
  "modelEnv": {
    "OPENAI_API_KEY": "{key}",
    "OPENAI_BASE_URL": "{url}/v1",
    "OPENROUTER_API_KEY": ""
  }
}
```

- **Names** are the variables your app reads. Names that a shell, a common tool or T3 Code uses itself, such as `PATH`, `GH_TOKEN` or `T3CODE_…`, are refused, and so are names of files, folders and options, such as `MY_CONFIG_PATH`.
- **Values** are `{key}` (the thread's own key), `{url}` with an optional path (the gateway's address), or empty, which keeps an app off a key it would otherwise find.
- To change them without a commit, open **Settings → Projects → Variables for apps**. Variables saved there replace all of those in `t3.json`; **Use t3.json** goes back to the file.

An agent's shell gets the variables when the agent starts. After a change, Codex and Claude pick up the new ones once the thread is idle. Other agents keep the old ones until their session restarts, so stop the thread to change them sooner. Commands in a T3 sandbox get them too, with the gateway's public address; when it has only a local one, they get none of them.

### Names that agents sign in with

Many agents would sign themselves in with a variable such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY`. So T3 Code gives those names only to agents whose shell it can tell apart from the agent itself:

| Agent                                                                              | What its shell gets                                                                                                                                            |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex, Claude                                                                      | Every variable. The agent itself doesn't see them.                                                                                                             |
| Kiro, fx, Antigravity, OpenCode 1, Pi, Muse and agents from the ACP registry | Only names that say which app they are for, such as `MY_APP_KEY`. Names of a model provider or an agent, and general ones such as `LLM_API_KEY`, are left out. |
| Grok Build, OpenCode 2 and an OpenCode server you run yourself                         | None. Their threads share one process.                                                                                                                         |

For the agents in the second row, a name that T3 Code's own environment or the provider's settings already hold is left out too.

Calls an app makes without the thread's key count on no thread. `t3_gateway_budget` shows how much that was today. To count them on the thread, use a name such as `MY_APP_KEY` in your app, or run it from a Codex or Claude thread. The agents in the second row do have `MY_APP_KEY` in their own process. If a configuration file refers to it, for example with `{env:MY_APP_KEY}` in `opencode.json`, the agent runs on the app's key.

### A key for one run

An agent can also make a second key with `t3_app_key`, for a run that needs a spending cap or its own line in the thread's cost. Ask for it: "run the eval, and don't let it spend more than $5". The agent gets a file with the key, which T3 Code deletes after a day. Agents in a T3 sandbox don't have this tool.

T3 Code hides these keys in what it stores and shows. An agent's own transcript files, such as those in `~/.claude` and `~/.codex`, are outside T3 Code and hold a key that a command printed.

## Project actions (`scripts`)

Import `t3.json` scripts or define local actions in **Settings → Projects → Actions** (run them from the thread details panel, command palette, or [keybindings](./keybindings.md) via `script.<id>.run`).

| Field                 | Description                                                                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Display name in the actions menu.                                                                                                                                                             |
| `command`             | Shell command run in a T3 terminal at the project root.                                                                                                                                       |
| `icon`                | `"play"` (default), `"test"`, `"lint"`, `"configure"`, `"build"`, or `"debug"`.                                                                                                               |
| `runOnWorktreeCreate` | Runs automatically when a new worktree is created. Skipped for agent-initiated worktrees below **Full access**.                                                                               |
| `async`               | For `runOnWorktreeCreate` only: `true` (default) starts the agent immediately; `false` waits for the script to finish first.                                                                  |
| `stopOnSettle`        | Stops this action's terminal and child processes when its thread settles.                                                                                                                     |
| `runOnSettle`         | Runs in the thread's worktree whenever the thread settles (skipped in main checkouts). Settle scripts run one at a time across the server. Terminal closes on success, stays open on failure. |
| `previewUrl`          | Opens this URL in the in-app browser when the script runs (desktop only).                                                                                                                     |
| `autoOpenPreview`     | Automatically opens the browser panel at `previewUrl` on script start.                                                                                                                        |

> Note: In multi-repo projects, only the project folder's `t3.json` is read—nested repo `t3.json` files are ignored.
