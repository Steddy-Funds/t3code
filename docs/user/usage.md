# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Usage access**: T3 Code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage providers → Add hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, Grok and Antigravity accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

## Connect a gateway budget

If your CLIProxyAPI gateway gives each key a budget, connect it so agents can see what is left and when more opens.

1. Open **Settings → Providers → Gateway budget**, choose the environment, and enter the **Gateway URL**.
2. Enter the **Gateway key**. A manager key lets the managing thread change budgets; any other key only reads them.
3. Pick the **Managing thread**, the only thread that can change budgets.
4. Click **Check connection**.

**When a key's budget runs out**: A thread it stops is paused, not failed, and goes on by itself once the budget opens, whatever **Resume after usage limits** says. What agents start meanwhile waits too; what you type goes out at once. An agent whose task is paused for longer than 15 minutes hears so with the time and how to take the task back, and once more if it is still paused an hour after that time. A thread you stop, settle, archive or move to another model stays as you left it. A day after the opening T3 Code starts nothing by itself anymore: the agent above hears that the task failed, and the managing thread hears of threads with nobody above them.

An agent on another linked machine isn't told of a pause, only of the result. For threads left stopped on a machine without the managing thread, ask an agent to list them: `t3_thread_list` shows them as `stopped`.

**When a login at the gateway needs you**: With a manager key, T3 Code shows a notice when one of the gateway's logins needs a new sign-in or its provider blocked it, even while the other logins still answer. You need no managing thread for this. **Sign in** opens the gateway's dashboard. A dismissed notice stays away until that login works again, and **Settings → Providers → Gateway budget** keeps listing the login. It needs a gateway version that reports this.

**Add the key without typing it** (Linux and macOS): Save the key on one line in `<t3-home>/userdata/gateway-budget.key` on the environment's machine, as the user T3 Code runs as, with mode `600`. Save the gateway URL first. T3 Code stores the key and deletes the file within a minute, or when you click **Check connection**, which also tells you if the file was not accepted. A new file replaces the saved key.

**Give your own threads a key of their own**: By default every thread of a provider uses that provider's key. With one or two more keys, T3 Code picks the key for each Claude and Codex thread whose provider calls this gateway:

| Thread                                                                                                                                                              | Key                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Started by the managing thread, and everything under it                                                                                                             | `gateway-spare.key`    |
| You started it, or you typed in it and it is not a subagent. The managing thread and those listed in `gatewayBudget.standingThreadIds` in `settings.json` count too | `gateway-user.key`     |
| Everything else                                                                                                                                                     | the provider's own key |

Save each key like `gateway-budget.key`, in the same folder and with the same mode. Without a file, its threads stay on the provider's own key, and so does a provider with a key set in Claude's settings as `ANTHROPIC_AUTH_TOKEN` or in Codex's as `env_key`. When you type in a thread that an agent started, it changes to your key with that message, or with the first one after its background work has ended.

A thread that the managing thread starts on a linked machine uses that machine's `gateway-spare.key`.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.
