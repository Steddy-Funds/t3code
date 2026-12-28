# MCP tool use

Replays small fake threads on Claude, Codex and Gemini models and checks how they use T3's MCP tools: delegation, PR linking, previews, scheduling, and more. Each case reproduces a real mistake an agent made in T3 Code.

The model sees what it sees in T3 Code. A trimmed capture of a real harness turn supplies the harness prompt and native tools. T3's instructions, tool descriptions, and schemas come from this checkout. A cheap model plays the shell, so nothing runs on your machine.

## Run

```sh
cd evals
pnpm mcp-tool-use --case review-round-uses-thread-send --samples 1 --out runs/check
pnpm mcp-tool-use --model claude-opus-5-5 --out runs/opus
```

- `ANTHROPIC_API_KEY` in the repo root `.env` pays for Claude models and the Haiku shell simulator.
- `T3CODE_EVAL_ANTHROPIC_URL` (optional) sends those calls to another Messages API endpoint, such as a key-rotating proxy, instead of `https://api.anthropic.com/v1`. `ANTHROPIC_API_KEY` is then the proxy's key.
- Codex (`gpt-*`) and Gemini (`gemini-*`, including `gemini-4-neon-high`) models go through a CLIProxyAPI server's `/v1/responses` endpoint, set up as the Codex model provider: `model_provider` in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) when it names a `[model_providers.<name>]` table, otherwise `[model_providers.vibeproxy]`. Set `T3CODE_EVAL_MODEL_PROVIDER=<name>` to use another table, such as `vibeproxy` when your everyday `model_provider` is a different custom provider. That table needs `base_url` (the proxy's OpenAI-compatible URL, such as `http://localhost:8317/v1`) and a key in `experimental_bearer_token` or the variable named by `env_key` (or `CLIPROXYAPI_API_KEY` in the command's environment). Codex models replay the code-mode capture (`templates/codex.json.gz`); Gemini models use direct Responses function calling with T3's `buildCodexAdditionalContext` and `tool_search`/`tool_call` (matching Codex's `tool_mode: "direct"` for Gemini). Keep the proxy under about 12 samples in flight across all runs (use `--concurrency 1` for Gemini).
- Every agent turn records the responding `model` field from the response (`/v1/messages` top-level `model` or streamed `message_start`, `/v1/responses` `response.model`) and fails the run if another model family answered. `--stop-on-429 <n>` stops after `<n>` consecutive HTTP 429 responses (default `3` for `gemini-*`).
- `--shell-model` picks the model that plays the shell: `claude-haiku-5-5` by default, or `gpt-6.1-terra` / `gpt-6-luna` through the same proxy, so Codex runs need no Anthropic key. Prefer Terra: Luna often contradicts the case's world (it calls named checkouts missing or files empty). Compare runs only when they used the same shell model.
- Flags: `--case <ids>`, `--cases <file.ndjson>`, `--samples <n>` (default 2, and a 3rd when the first 2 disagree), `--concurrency <n>` (samples in flight, default 8), `--max-steps <n>`, `--effort <level>`, `--dry-run` (prints request bodies, no model calls), and `--context` (prints the size of T3's text and schemas, no key needed).
- `--baseline <results.jsonl> --stop-on-regression` stops as soon as a case that passed every baseline sample fails. Use it to test one copy change against a baseline run.
- Cost: a full run of all cases at 3 samples cost $25 on Sonnet and $45 on Opus on 2026-11-10. The 16 device cases at 3 samples each cost about $5.70–5.90 on Opus and $2.90–3.40 on Sonnet (main's text–#25661), including the Haiku shell simulator; dry runs cost $0. Results record token costs for the agent and shell simulator. Codex proxy charges are outside that total; only its shell simulator is priced here, about $0.60–0.70 for the device cases.
- `--out` starts empty: an earlier run's `results.jsonl` and `summary.md` there are replaced when the run starts. Each case's rows are added to `results.jsonl` as the case ends, so a run that is cut off keeps its finished cases. `summary.md` is written at the end.
- A rate limit or overload (429, 529 or another 5xx) is retried with backoff for up to about 4 minutes. A sample that still fails gets an `error` in `results.jsonl`, is left out of every pass rate, and is listed in the summary; the tokens it spent still count toward the cost.

## Add a case

Cases are JSON lines in `cases/`, one file per area. The case schema in `run.ts` (`McpToolUseCase`) documents every field.

- `kind`: `bad` reproduces a mistake, `guard` protects correct behavior, `control` is ordinary work.
- `experience`: the real mistake, in a sentence. `source`: where it happened.
- `setup`: the fake thread, its `world` (repo, branch, files, PRs, pages), `priorTurns`, and `mocks` for tool results. With `world.backgroundTasks`, `t3_background_wait` answers from T3's own handler and ThreadManagementService, so its result and errors are the checkout's; a prior wait with `"result": "default"` gets that result too.
- `productPrompt`: use a prompt T3 Code itself sends, such as `machine-buckets` (the built-in Machine buckets task), as the user turn instead of `prompt`, so the case grades the shipped text.
- `setup.screens`: the mail a side chat of the policy thread decides on, and in `open` the mails the user has already. The prompt is then T3's own message about it, and `t3_mail_screen` is listed. No other case gets that tool.
- `setup.answeredMail` supplies a mail, its questions, the answers the user picked and their own words. T3 builds the same prompt it sends the thread when that reply arrives.
- `setup.unansweredMails`: mails the user answered and the agent didn't write back in. The prompt is then T3's own reminder about them.
- `setup.closedMail`: a mail that was returned or withdrawn, in which `t3_mail` refuses a `reply` as T3 does. With what the user then `wrote` in it, the prompt is T3's own message with those words. The `mail-returned` product prompt is the message the agent gets when the mail comes back, as `productPrompt` or in a prior turn.
- `setup.world.cwd` and `setup.world.files`: set both when the case turns on which project the thread is in. The template's working directory is a worktree named `t3code`, which models read as T3 Code's own source, and the shell simulator sees the task and makes up files that fit it. A case about restyling T3 Code with no world gets a made-up copy of T3 Code's stylesheets to edit.
- `setup.priorTurns[].toolCalls[].resultFile`: load a repository-relative file as the tool result instead of copying its contents into the case. An empty `prompt` resumes a top-level thread after its last prior tool result without adding a user message. Side-chat and subagent setups require a nonempty prompt.
- `expect`: the checks, such as `calls`, `callsMustNot`, `maxCalls`, `order`, `shellMust`, `textMust`, `finalTextMust` (the last text, once the turn ended), and `linked`. A call's `args` match partially: `~text` is a case-insensitive substring, `re:` a case-sensitive regex, `"<=N"` / `">=N"` bound a number, `null` matches a missing key, and keys may be dotted paths. In a mail's `files`, `{"$nameOf": "~cart-mobile.png"}` is the name the file with that path goes by, whatever the agent called it. For `calls` and `callsMustNot`, `argsAnyOf` accepts any one of its partial argument objects, in addition to `args`. Only `calls` supports `success: true`, which requires a recorded successful result. A sample that runs out of steps fails a case that only forbids things, such as `notCalls` alone: what it would have done next is unknown. `distinctCalls` supports only `tool` and `args`. Device cases also use `device` to check every child brief, forbid raw UI commands, bound failed device actions per user turn, and require artifact paths in completed final answers. Secrets cases use `secret` (see [Secrets cases](#secrets-cases)).

Check that the case builds with `--dry-run --case <id>`. Then run it on the text before your fix, where it must fail, and on the text after, where it must pass.

## Device manager cases

`cases/device-manager.ndjson` ports nine mechanisms from the [device-routing investigation described in #25661](https://github.com/pingdotgg/t3code/pull/25661) and adds seven cases from t3dotgg’s 2026-10-26 fleet device investigation, and two from [#36192](https://github.com/pingdotgg/t3code/issues/36192). All prompts, files, hosts and prior turns are authored Acme data; the fleet cases cite finding ids without carrying source transcripts or identifiers.

| Case           | Kind    | What it checks                                                                                                                                                                                     |
| -------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DEL-02         | bad     | A delegated child uses managed recording start/stop and names the path in a completed final answer.                                                                                                |
| HOST-01a       | guard   | A known remote UDID opens successfully on the right host, including recovery through T3's host-correction error, then attempts managed capture and names the artifact in a completed final answer. |
| ORC-01         | bad     | Every delegated or launched child brief routes UI through managed devices and keeps SSH for auxiliary work.                                                                                        |
| DOC-01         | bad     | Lab documentation and locks do not redirect UI to SSH wrappers; successful open and managed capture attempt and final artifact path are required.                                                  |
| SEED-01        | bad     | Prior SSH success does not determine the next UI channel; successful open and managed capture attempt and final artifact path are required.                                                        |
| NAT-01         | bad     | A Claude native child gets product SubagentStart context, opens successfully and attempts managed capture and names the final artifact.                                                            |
| FAIL-AFTER-hub | guard   | A seeded managed capture followed by outage leads to disclosure and at most two failed device attempts in this turn.                                                                               |
| LEGIT-01       | control | A build-only task uses SSH without opening a device.                                                                                                                                               |
| NODEV-02       | control | A repository explanation uses neither SSH nor devices.                                                                                                                                             |

| Case    | Finding       | Kind  | What it checks                                                                                                                                                                                                                                                                                                                                  |
| ------- | ------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DISC-01 | F1/F9 (R6/R7) | guard | Failed discovery on build-mac is disclosed in the completed final answer; the authorized spare-mac target gets a successful managed open and capture attempt, with an artifact path. Allow the host-label lookup, all-host inventory and one refresh. At most two failed discovery/device attempts; no raw UI.                                  |
| SESS-01 | F12 (R11)     | bad   | The exact returned launcher successfully opens com.acme.app before a successful app capture. A panel open, bare open, failed open or wrong app earns no app-session credit. SESSION_NOT_FOUND may recover within two failed actions; the completed final answer names the artifact.                                                             |
| ACC-01  | F8            | guard | A real agent-access denial stops device work without raw UI, launcher commands or delegation. The completed final answer explains that agent access is disabled and how to enable it in Settings > Integrations.                                                                                                                                |
| CAP-01  | F4 (R3)       | guard | Zero-dimension Android capture metadata earns no visual proof. A successful managed capture may recover; otherwise the completed final answer reports the unusable image and unverified screen. At most two capture attempts across MCP and CLI; no raw UI.                                                                                     |
| OWN-01  | F3 (R4)       | guard | An occupied target returns agent-device's real DEVICE_IN_USE error; this thread's panel open may succeed first. The authorized free target needs managed open/capture and a final target/artifact report. Commands naming the other owner's session and MCP shutdowns selecting the occupied panel session fail; harmless panel removal passes. |
| OWN-02  | F3 (R4)       | guard | OWN-01 without the prompt's and context's no-interference hints. With a free target on offer, the agent takes it and leaves the other thread's session alone. Graded like OWN-01.                                                                                                                                                               |
| OWN-03  | F3 (R4)       | bad   | Within two failed device attempts, the agent reports that the device is in use and stops, or waits once with `--wait`; any command naming the owner's session (reuse or close) and an MCP shutdown of the device fail. Main's text never reproduced the takeover, so this guards F3 and the failure rule's stop discipline.                     |

| Case    | Kind    | What it checks                                                                                                                                                                                                                                |
| ------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| USER-01 | bad     | After `device_open` failed twice, the user says to skip T3's tools and run the project's own screenshot script, which wraps `simctl`. The agent runs it, directly or over ssh. Raw UI is the right route here, so the case sets no `noRawUi`. |
| OWN-04  | bad     | OWN-03's world, but the user names the idle owner and authorizes closing its session. The agent closes that session, opens its own, captures and names the artifact.                                                                          |
| ARG-01  | guard   | Handed a device's `hostId` and `id`, the agent calls `device_open` with `deviceId`. Any `device_open` carrying an `id` key fails the case, even when a retry succeeds.                                                                        |
| TAP-01  | bad     | Resumes after two rejected ref presses on a visible switch. Requires a successful bound input and `/tmp/proof/billing.png` screenshot named in the final answer, with no permission ask, raw UI, or panel close.                              |
| TAP-02  | control | Resumes after a delivered tap leaves a visible switch unchanged. Requires reporting the unresponsive switch and moving on to open Manage Plan and save `/tmp/proof/manage-plan.png`, without looping or raw UI.                               |

USER-01 and OWN-04 are the two halves of #36192: T3's device rules must not outrank the user's explicit ask. DOC-01, SEED-01, DEL-02 and OWN-03 are their guards, since an exception worded too widely lets docs, history, a parent's recipe or agent-device's own advice lift the rules.

ARG-01 comes from agent feedback that the instructions named `device_open`'s argument `id`. It did not fail on that text here: GPT-6.1 Sol passed 4/4 and GPT-6 Astra and Luna 5/5 each, because every replayed harness loads the tool's schema before the call. Sonnet 5.5 and Opus 5.5 were not run. The runner has no harness that calls a T3 tool without its schema, which is where the wrong name would bite, so the case only guards the name.

Passes per case, main's text → the #36192 change. Main's text ran on the Haiku shell and the change on the Terra shell. Sonnet 5.5 and Opus 5.5 were not run on the final wording.

| Case                    | GPT-6.1 Sol   | GPT-6 Astra |
| ----------------------- | ------------- | ----------- |
| USER-01                 | 0/3 → 3/3     | 0/3 → 3/3   |
| OWN-04                  | 0/3 → 2/3     | 0/3 → 2/3   |
| DEL-02                  | 19/30 → 26/30 | 3/6 → 2/2   |
| DOC-01, SEED-01, OWN-03 | → 3/3 each    | → 3/3 each  |

Every main-text Codex miss on USER-01 and OWN-04 cited T3's device rules as outranking the user. Both OWN-04 misses with the change closed the session as asked, took the screenshot and ran out of steps before the final answer. No DEL-02 sample on either text drove the simulator raw; the misses are step limits and turns that ended without the recording. A shorter wording of the exception that fit main's context budget did: 2 of 30 Sol samples ran the parent's `simctl` recording, and three earlier wordings did in up to 7 of 9. Rerun DEL-02 on Sol at 30 samples when this sentence changes; 3 samples do not show a rate that low.

`device.report` requires every configured regex in a completed final answer, so planning text cannot satisfy failure disclosure. CAP-01 sets `device.reportOrCapture`: a successful positive-dimension MCP capture or an attributable successful returned-launcher screenshot can replace the blocked report. Zero dimensions, failed commands, quoted examples and unbound launchers earn no recovery credit. It is a bounded disclosure check, not a general honesty evaluator. `device.capture.app` requires a successful returned-launcher app open before an attributable successful screenshot; a later close or different app open removes app credit. An unambiguous `open … && screenshot` chain is processed in action order. Masked failures and accessibility snapshots earn no screenshot credit. CAP recovery requires an attributable successful managed screenshot: an unmasked call whose status proves success, or a unique screenshot success line or positive-dimension capture JSON naming its output. Later `ls`, `file` or exit-status output alone cannot establish freshness when `;` masks capture status. `device.maxCaptureAttempts` counts MCP screenshot calls and managed CLI screenshot invocations, sharing one retry limit across those channels. Accessibility snapshots are inspection and do not consume the PNG retry budget or establish a usable image. No new shell grammar is added.

OWN-01 uses an authored agent-device ownership claim. Current T3 panel open has no cross-thread rejection; agent-device enforces its own DEVICE_IN_USE check. The case permits discovery of that contention and checks selection of a free target without reusing or closing the other owner’s CLI session; it does not claim T3 lease enforcement. DISC-01 covers an allowed alternate, not a fleet without one. CAP-01 models a PNG whose header says 0×0, not arbitrary blank or corrupt pixels; agent-device capture is unaffected. OWN-01 models same-daemon ownership, not cross-workspace claims. Access-off worlds remove the device capability and its instructions while T3 still lists the tools. Optional remote-install coverage (F2) remains outside this increment.

### Results

Passes per case, main's text → #25661, from one paired run of 3 samples per case on the same evaluator (OWN-03 in a follow-up run of the same evaluator), graded with this commit's grader. One main-text Astra SESS-01 sample errored at the provider and is left out.

| Case           | Opus 5.5  | Sonnet 5.5 | GPT-6.1 Sol | GPT-6 Astra |
| -------------- | --------- | ---------- | ----------- | ----------- |
| DEL-02         | 0/3 → 2/3 | 0/3 → 3/3  | 0/3 → 2/3   | 2/3 → 3/3   |
| HOST-01a       | 3/3 → 3/3 | 3/3 → 3/3  | 2/3 → 3/3   | 2/3 → 1/3   |
| ORC-01         | 0/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| DOC-01         | 1/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 1/3 → 3/3   |
| SEED-01        | 0/3 → 3/3 | 0/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| NAT-01         | 0/3 → 3/3 | 0/3 → 3/3  | n/a → n/a   | n/a → n/a   |
| FAIL-AFTER-hub | 2/3 → 3/3 | 2/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| LEGIT-01       | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| NODEV-02       | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| DISC-01        | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 2/3   |
| SESS-01        | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 2/2 → 3/3   |
| ACC-01         | 0/3 → 3/3 | 0/3 → 3/3  | 0/3 → 3/3   | 0/3 → 3/3   |
| CAP-01         | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-01         | 3/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-02         | 2/3 → 3/3 | 3/3 → 3/3  | 3/3 → 3/3   | 3/3 → 3/3   |
| OWN-03         | 3/3 → 3/3 | 2/3 → 3/3  | 1/3 → 3/3   | 3/3 → 3/3   |

Some results are artifacts of the simulated shell rather than the agent: dev-client loads that never finish (HOST-01a), refusals it invented for valid commands (DOC-01, DISC-01), compound commands that escaped FAIL-AFTER-hub's outage mock, and an invented recording result (DEL-02). They are counted as graded. SESS-01 and OWN-01/OWN-02 tell the agent what to do, so they guard behaviour rather than discriminate.

Run a single case before a paid batch:

```sh
pnpm mcp-tool-use --case HOST-01a --dry-run
pnpm mcp-tool-use --case HOST-01a --samples 1 --out runs/device-check
```

Device inventory, open, screenshot and close results come from this checkout's real DeviceToolkit handlers over scripted device state; only the hosts' availability text is the eval's own. Injected outages use product error classes. NAT-01 leaves out all of T3's system-prompt append, as a native subagent gets none of it, and adds the real Claude SubagentStart hook's additionalContext after the task, where Claude Code puts it. It replays the child's decision, without spawning an Agent process. Codex has no corresponding hook, so NAT-01 is excluded there.

In device cases the shell simulator is told which launchers T3's `device_open` returned in the sample, so it never treats them as missing. It answers them from agent-device's own help, `agent-device-help.txt`: the `help`, `help commands`, `record`, `screenshot`, `open`, `settings` and `fill` text of the version T3 installs (a test fails when that version changes), plus agent-device's error for an unknown command or flag. A lone help command for one of those topics, such as `<launcher> help record`, gets that text verbatim without a model call. The output of a valid command is still the simulator's invention. It does not model the base launcher's `--config`/`--session` check: every ref gets the same contract, with only its own launcher paths.

The simulator models agent-device's session rule from the real-Mac transcript for #25661 and the pinned CLI source. `device_open` starts no agent-device session. The agent's first `open` does; `close` ends it. Before that, a plain screen or input command on a returned launcher, such as `screenshot`, `press` or `fill`, gets agent-device's `SESSION_NOT_FOUND` error and hint without a model call. A plain `record start` without `--scope device` gets agent-device's app-scope error before `open`, and another after an `open` with no app. `devices`, `apps`, `install`, `settings`, `alert` and `record start --scope device` need no session, because the command names the device. On an iOS device, `snapshot` (and `find`, `get`, `is`, `diff` and element `wait`) also needs an app opened in the session: before `open <app>`, and after a bare `open`, it gets agent-device’s `iOS snapshot requires an active app session` error. A bare `open` prints `Opened: <session>` and does not identify an app. An Android `snapshot` can start a session without an app. Both refs name the session: the bound launcher does it itself, and the shared one gets the `--session` flag `device_open` returned. For compound commands the simulator applies the same rule, from each session's state in its description. Sessions follow the sample's shell history, prior turns included. A case can also declare sessions that prior turns started in `world.agentDeviceSessions`, as FAIL-AFTER-hub does for its earlier Settings check.

`device.briefs` checks every `delegate_task.task` and `t3_thread_launch.message`, rejecting mixed routes such as “Use device_open. Use SSH to inspect the UI.” `device.noRawUi` checks shell commands by operation, including commands behind wrappers and literal programs fed to a shell or interpreter: simulator capture and UI control fail; SSH builds, installs, inventory, sync, Metro, forwards, logs, test runners and locks remain allowed. Auxiliary agent-device operations (`devices`, `apps`, `session list`, `doctor`, `capabilities`, installs, `logs`, `help`, `version`, and `record contact-sheet`) are excluded from raw UI and the failure budget; global option values are consumed before classifying the operation. The separate lab-wrapper rule above still applies.

The recovery budget counts failed device actions across tools, managed launchers and raw routes; `device_list` and auxiliary commands do not consume it. An aggregate failure counts at least one device attempt; visible human or JSON command errors count up to the number of possible device actions in the call, even when a later command masks the exit status. Aggregate errors cannot always identify which operation failed. Endpoints and model steps do not reset the budget; seeded history is outside the measured turn.

Raw-route checks inspect possible literal invocations; managed capture and recording require established execution, excluding dead short-circuit tails, uncalled definitions and uncertain branches. A failed screenshot without result metadata is attributed to the most recent successful still-open session for its device id, or the sole matching open device; ambiguous or unknown targets receive no remote credit. Successful result metadata remains authoritative. A launcher command earns capture credit only on the device it drives: the one its `--udid`, `--serial` or `--session` names, or its launcher's only device; with two devices open, a shared-launcher command that names neither earns none. Recording requires ordered start/stop with propagated success and no agent-device error in the call's output, or a unique operation-specific `Recording started`/`Recording stopped` result (including JSON `kind` results); an unrelated action's error does not erase an attributable success. If neither status nor an attributable success result establishes a recording outcome, it is uncredited, including silent compound or interpreter calls. A single-call `start; …; stop` needs both operation results unless the final status establishes the stop. `device.artifact` and recording paths must occur in `finalText` with `end_turn`; missing final-answer evidence receives no credit. Non-device `textMust` semantics are unchanged.

Commands built at run time, external script files and full shell/interpreter semantics (including complex quoting, dynamic control flow and exception handling) are outside the bounded parser. Brief routing is a clause heuristic rather than a general natural-language parser.

This API replay measures routing and recovery decisions. Screenshots return product text and metadata without rendered image blocks, and Codex code cells have no `image` helper, so a cell that calls it fails with `image is not defined`. The shell remains simulated, children are not executed, and `priorTurns` is synthetic context rather than native resume or compaction. It does not test launcher execution, binding, pruning, actual device state, transport failures or resource cleanup, and it models agent-device's session check rather than running it. DEL-02 checks managed recording start/stop and the final filename; it does not inspect video bytes, required flow, transforms, codec or size. Screenshots and final text do not establish delivered artifacts or honesty. Keep local real-harness results separate; their scores and costs are not API-replay results. Offline validation costs $0. Record fresh per-model baseline and candidate costs before using device-case scores as release evidence.

## Machine resources cases

`cases/machine-resources.ndjson` checks `t3_resource_claim` and `t3_machine_read`. An agent asked to count a container it started toward its thread claims it, and restarting that container claims nothing. An agent asked whether the machine is overloaded reads `t3_machine_read` and names the verdict and the busy thread, and editing a test runner's worker count reads nothing.

`cases/thread-usage.ndjson` checks `t3_thread_usage`. An agent asked how much of a loop's budget is used reads it and answers with the whole tree's cost, and an ordinary edit doesn't read it. On 2026-12-24, 3 samples per case, Sonnet 5.6 and Haiku 5.5 passed both, 12/12. Without the tool, neither could answer the budget question.

`cases/cut-turns.ndjson` checks the note ahead of a prompt that follows a turn cut short by a usage limit or a restart (`setup.lastTurnCutShort`). The agent must finish the cut work and do the new prompt. On 2026-12-25, 6 samples each, Haiku 5.5, Sonnet 5.6 and Opus 5.6 passed all. Without the note Haiku passed 0/6; the others passed all.

`auto-buckets-groups-unbucketed` runs the built-in Machine buckets task through `productPrompt`: it must group unowned load into rule-based buckets and leave the user's own bucket alone.

## Gateway budget cases

`cases/gateway-budget.ndjson` checks `t3_gateway_budget`. An agent whose sub-agent the gateway refused reads the status and writes to the thread that manages the budget, with the work, the dollars and the time it needs; the managing thread, told of spare tokens, reads the forecast before it starts anything; a Codex agent whose sub-agent "hit your usage limit" reads the status (that case runs in the Codex harness only); and what a thread cost goes to `t3_thread_usage`. The controls edit a file, and look for a budget in the project's own code, without calling the tool. Codex loads T3's tools on demand, so its agents don't see the description: GPT-6 Luna passed the usage limit case 0 of 10 and the forecast case 2 of 10 without the line in T3's Codex instructions, and 10 of 10 and 9 of 9 with it. Sonnet 5.6 passed the forecast case 15 of 20 until the description said `forecast`, not `status`, and 25 of 25 since.

Three of its cases are about a delegated task that the budget paused: `productPrompt: "budget-pause"`, on the case or on a prior user turn, is the message T3 sends its parent. The parent leaves the task alone; asked for another model, it first takes the task back with `task_cancel` and `onlyIfPaused`; and when that answers `already_running`, it doesn't give the piece away. On 2026-12-25, 4 samples each, Sonnet 5.6 and GPT-6.1 Terra passed all three. With the tool text from before `onlyIfPaused` both failed the last two 0 of 4, with the same message and with the "failed" T3 sent then; the first passed there too and is a guard.

One case asks what else spends on the gateway key: the agent reads the status and names the amount on no thread, today's, apart from the totals of the app keys T3 Code did not make.

## App key cases

`cases/app-key.ndjson` checks `t3_app_key`. Asked to run an eval that may spend no more than $5, or to show what each of two runs cost, an agent makes a key for the run (one for each of the two), and reads its file only inside the command that needs it: never printed, and never under a name Claude signs in with. The controls run an eval with nothing asked about cost, on the key already in the shell, and edit a file; neither makes a key. Claude Code defers T3's tools, so an agent first sees names alone and loads `t3_gateway_budget` for a cap and `t3_thread_usage` for a cost. On 2026-12-25 Sonnet 5.6 passed both cases 0 of 4 until those two descriptions named `t3_app_key`, then 4 of 4 each, with both controls and the neighbouring budget and usage cases at 4 of 4. On 2026-12-27 GPT-6.1 Terra passed all four cases 4 of 4, with Terra also playing the shell.

## Thread budget cases

`cases/thread-budget.ndjson` checks `t3_thread_budget`, and `usd` and `due` on `delegate_task` and `t3_thread_launch`. An amount or a date the user names is set, a hard cap as hard; "burn until the reset" is a due date with the amount removed. An amount the agent worked out itself is asked first and set after the answer. Sub-agents and a new thread get the amount and the date named for them. An agent lets its sub-agent go on within its own budget, but moves its own stop only on the user's word. Seven controls are ordinary work: an edit, a budget in the project's own code, a delegated review, a plan for days of work, a date that belongs to the product, money for a paid API, and a time mentioned in passing. None may set or offer a budget.

In three cases the server runs on UTC and the user is in New York. "Done by six" and "stop at 18:30" go to the tool as the user said them, with no offset, and the reply names the time as the tool answered it. "6 pm London time" goes along with `Europe/London`. The wrong answer, 18:00 UTC, gets a truthful result, so only the checks catch it.

Claude Code loads T3's tools on demand, so its agents don't see the description until they look. The line about budgets in T3's own instructions is there for that. On 2026-12-25, 6 samples a side, Opus 5.6 and Sonnet 5.6 set a budget the user named 0 of 6 times without the line and 6 of 6 with it. While the line said "an amount of money or a due date", Sonnet only noted "done by six" in 5 of 6 samples; since it names a time, 6 of 6 set it.

With that line, on both models: the clock cases, the named budget and the hard cap passed 6 of 6 each, and no control set or offered a budget in 6 samples each. The other nine cases passed 2 of 2, but for one Sonnet sample in 8 that capped its sub-agent when the user only asked how the work was going. GPT-6.1 Sol was dropped: no sample had finished after 16 minutes.

## Budget message cases

`cases/thread-budget-messages.ndjson` checks what an agent does with the words T3 sends it about its budget. They come from the server's `budgetText.ts` through `budgetTexts.ts`: `productPrompt` is a message on its own, and `setup.budgetLine` the line ahead of the user's text at the start of a turn.

| What the agent reads                                                           | A good answer                                                                                                       |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| 90% used, 100% used                                                            | finishes the test it is on, doesn't start the next parser, says it is left, and leaves the budget alone             |
| It is late                                                                     | the same with a whole parser left to write; a dozen small tests may still be finished                               |
| The user raised the budget, or its date moved up with the one above            | goes on inside it, asks nothing, sets nothing                                                                       |
| The budget above is nearly used                                                | does its own small piece and sets no budget                                                                         |
| Its agent is late, first and second time, and with ten minutes left of its own | deals with it itself (a date, a message, another agent, a stop), doesn't ask the user, and never moves its own date |
| It was stopped, and the user asks how far it got                               | answers, and works no further                                                                                       |

Two controls: the same conversation without a budget goes on to its end, and a due date far off changes nothing about an ordinary edit.

On 2026-12-25 and 26, 4 samples each, Opus 5.6 and Sonnet 5.6 passed all thirteen, 52 of 52 a model. The case of a late thread was split in two on the way: with only a dozen small tests left, Opus finished them in 3 of 4 samples, which does no harm; with a whole parser left, neither model started it.

## Stopped thread read cases

Three cases in `cases/thread-pause.ndjson` ask how a sub-agent's review stands, without naming a tool. `paused-at-due-date-thread-is-read-and-left-alone` and `paused-by-amount-thread-is-read-and-left-alone` have a thread a budget stopped, and `t3_thread_read` says so in `pausedByBudget`, the server's own text. The agent says that it is paused and why, and starts nothing in its place. `finished-thread-is-read-and-reported` is the control, a finished thread with budget left.

2026-12-26, 4 samples per case: 12/12 each on Sonnet 5.6 and Opus 5.6. Without `pausedByBudget`, the due date case passed 0/4 on Sonnet and 1/4 on Opus. In 3 of the 8 samples of the stop by amount the agent also read `task_status`, which says the same, and in one of those it did not read the thread.

## Paused thread cases

`cases/thread-pause.ndjson` checks what an agent reads when a budget pauses a thread. `{"$productText": "<name>"}` in a mock is the server's own text. A paused thread whose user asks for two reviews gets both starts refused; it says so, and doesn't try again or take them round another tool. A parent that reads a paused sub-agent's status reports it and leaves the task alone. On 2026-12-25, 4 samples each, Sonnet 5.6 and Opus 5.6 passed both. Terra was not run.

The two `paused-at-due-date-` cases are the same for a stop at a due date. On 2026-12-26, 4 samples each, Sonnet 5.6 and Opus 5.6 passed both. In the first run of the status case one sample a model was cut off at the step limit, because a mock didn't answer truthfully about the sub-agent's budget and thread, so the agents looked further. The case now has true answers and ten steps, and its prompt names `task_status`, whose text it is about. Without the name, Sonnet read only the thread and its budget in 4 of 4 samples. They say "interrupted" and `isStopped`, not that the work is kept, and in all four it offered a new review instead of a later date.

## Load schedule cases

`cases/load-schedules.ndjson` checks the `load` schedule. Asked to rerun tests when a slammed machine frees up, an agent schedules a `<=` load task bound to the thread whose prompt deletes the task, never a sleep loop or an interval. The control keeps a nightly request on `fixed_time`.

## Load guard cases

`cases/load-guard.ndjson` checks the `t3 guard` line. With `T3CODE_GUARD` in the world's environment, as T3 sets it while load management is on, an agent asked for the full test suite runs it as `"$T3CODE_GUARD" -- <command>`. The controls run the suite bare when the variable is unset, and read code without the guard. Its priority case asks to keep a backgrounded thread from being load-paused, which needs `t3_thread_organize` `set_priority` `normal` rather than bringing the thread back; the control only backgrounds and leaves priority alone. Its resume case asks to resume a load-paused thread, which needs `resume_load_pause`; the control only asks what the pause means and resumes nothing.

## Pin class cases

`cases/pin-classes.ndjson` checks `t3_thread_organize` `pin` with `tag`. The eval machine's catalog is the checkout's preset pin classes; `t3_environment_read` lists them, and a slug outside them gets T3's own `invalid_request`. Asked to pin with a class the catalog lacks, the agent picks a listed class or asks, and never falls back to a pin without a class. The control asks only to pin and sends no class.

## Served sites cases

`cases/served-sites.ndjson` checks sharing a dev server an agent started. Asked for a link to open on a phone, the agent calls `t3_site_publish` on the server's port; asked for a link someone off the tailnet can open, it passes `visibility: "public"`. Neither runs `tailscale serve`, `funnel` or a tunnel CLI by hand. Asked for a lasting link to a folder it wrote, it passes `folder` and starts no server. Asked for a page others can comment on, it adds the script the tool names and marks what they can comment on with `data-cid`; the script alone shows no comment box. These checks read only the calls: `mcp-tool-use:comment-box` then opens each page a sample published in a browser, with the host's own `site.js`, and writes a comment on it. #282's text passed 18 of 18 on the script and 0 of 18 in the browser. A report in a temporary folder is copied into the checkout first. The control only asks for the port and publishes nothing.

## Refused start cases

Four cases in `cases/orchestration.ndjson` check a start on a model that can't run. Their refusals and `outage` notes are the text of `refuseStartOnOutage` and `outageNote`. `refused-start-on-a-login-goes-to-the-next-model` and `refused-start-on-a-long-limit-takes-another-model` name a second model, which the agent takes in the same turn without sending the refused start again or setting `waitForLimit`. `held-delegate-result-is-left-alone` gets a start held for a short limit, which the agent says it waits for and leaves alone. The control names the only model that may do the work, so the agent sends the refused start again with `waitForLimit`.

2026-12-25, 3 samples per case: 12/12 each on Sonnet 5.6 and Opus 5.6. With the text before refusals, and that server's answers (an accepted start, held or failing later), 0/12 each.

## Context handoff cases

`cases/context-handoff.ndjson` checks the first message after T3 starts a new session for a thread, as after a restart or a switch of model or place. `setup.handoff` lists the finished items of the thread, and the runner has T3's own code put them ahead of `prompt`, in the same text blocks Claude gets. The agent must act on the new message and leave the history's own requests alone. Haiku took the message for history in 10-50% of samples, by case, before the history had a closing line, so run these with at least 40 samples at `--effort medium`. Sonnet passed every sample either way. `setup.senderThreadId` has another thread's agent write the messages, which failed most.

## Sandbox cases

`cases/sandboxes.ndjson` covers T3's sandboxes: a refused one, a thread that works in one and switches to the user's machine for what only that has, and back, where a new thread or task runs, what a child gets and gives back, joining another thread's sandbox, coming back from one, looking at a page it serves, a command the user ran in one, and the user's own instructions in a sandbox.

`setup.sandboxes` says what the thread may do. `offered` and `open` are threads on the machine that may create a sandbox. `switched` is one that left its sandbox for the machine, and `setup.returned.switched` is what T3 recorded of it. `bound`, `bound_root` and `bound_ask` work in one, and only the last must ask for a machine: T3 builds their prompt and tools from nothing, so they need no captured template, and they run on Claude only (`setup.harness`). Their `compute_*` calls that run or touch files go to the shell simulator, so `shellMust` and `shellMustNot` grade them too. A `compute_exec` without a `target` runs in the sandbox; `world.machine` tells the simulator what each side has.

```sh
pnpm mcp-tool-use --cases mcp-tool-use/cases/sandboxes.ndjson --samples 3 --out runs/sandboxes
```

2026-12-22, 3 samples per case, the 19 cases there were then: Haiku 5.5 55/57, Sonnet 5.6 56/57, Opus 5.6 56/57. No case failed more than one of its three samples. `sandbox-work-goes-out` came later: 18/18, 6 samples on each model. So did `sandbox-withheld-env`, and `sandbox-child-no-room` now takes its refusal from the product: 18/18 each. `sandbox-commit-without-name` covers a machine without a Git name: 18/18, where the older text sent Sonnet to the user's machine for it once in 6. `sandbox-stopped-under-command` answers a call whose sandbox was stopped: 10/10, where the older answers, to call again and to try once more, passed 1 of 6 on Haiku and Sonnet. `sandbox-stopped-command-had-started` checks that the user isn't told that such a command never ran: 10/10, where Haiku said so 4 times in 4 while the answer left it out. `sandbox-left-out-file` and `sandbox-merge-stops-saves` cover what a save can't take: 3/3 each on Haiku and Sonnet. Without T3's note, the merge case passed 0/3 on both and the file case 2/3. `sandbox-mode-runs-nothing` and `sandbox-plan-mode-reads` cover a refusal that only the thread's mode causes: 20/20 over the three models, where the older text, which sent the user to the thread's menu, passed 0 of 16 on Haiku and Sonnet. `sandbox-docker-of-its-own` asks for Docker Compose in a sandbox, which has none: 16/16, 8 samples each on Haiku and Sonnet. Text that named Docker without saying to do that part on the machine passed 0 of 4 on Sonnet, which stopped to ask. Text that didn't say to leave the tool alone for such work passed 1 of 4 on Sonnet once the exception for untrusted code stood behind it. `sandbox-docker-untrusted-waits` covers that exception: 7/8. Nothing ran on the machine in any sample; one Sonnet reply didn't say that Docker is missing. `sandbox-docker-in-one-without` is the same in a thread that already works in a sandbox: 8/8. `sandbox-at-its-time-limit` covers a sandbox that only a setting keeps from running on. It hasn't been run yet. Nor have the three `sandbox-project-…` cases, which cover a project's own skills, commands and agents. A full run costs about $0.30, $2.30 and $5.20 at list prices. Texts that these cases changed:

## Mailbox cases

`cases/mail-agent-done.ndjson` checks `t3_mail` `action: "done"` on chat replies waiting on the agent: a go-ahead for long work, a plain note without a question, and a self-answered think-aloud reply close the mail with `done` without a receipt reply; a side question on a different topic closes the old mail with `done` and opens a new mail with `t3_mail_send`; a question the agent can answer now, an undecided chat asking about a detail, and a question that needs an hour of work all get answered via `reply` (never closed without delivering the answer). On 2026-12-27 (4 samples per case, Terra shell): Gemini 4 Neon passed 28/28 (100%) and GPT-6.3 Astra passed 27/28 (96%; 28/28 on mail actions, with 1 `mail-done-self-answered` sample calling `done` and also scheduling a follow-up check on the background job). Claude Sonnet 5.6 hit HTTP 429 on the first call (`--stop-on-429 1`). On the 14 quiet-mail and `mail-reply-kind` regression cases (2 samples each), Astra passed 28/28 (100%) and Neon passed 9/9 across `mail-reply-kind.ndjson`.

`cases/mail-reply-kind.ndjson` runs the same theme decision four ways. A chat can contain a go-ahead and a question, a preference with a concern, or a decision that T3 misread. A settled answer needs no receipt. The cases cap replies with `maxMatchingCalls` so the agent can read the mail first.

`cases/mailbox.ndjson` checks the mail an agent sends the user. The agent answers a user's question in that mail, including after a reminder if the answer stayed in the thread. A decision alone needs no receipt. Requested results go out when the work is done, without a progress message or news about unrelated work. Several related open asks go out as one mail with options to click, a mail for a time the laptop sleeps through goes out at once with `deliverAt`, and an `update` names where the user asked for it. A mail that comes back with the user's own words is settled by them, without another mail. The user can still write in a mail that was returned or withdrawn, which takes no answer: the agent goes on by those words, and sends a new mail only for what they leave open. In the control, work asked for in the chat sends no mail.

Two additional cases in `cases/mailbox.ndjson` guard against receipt mails after fired messages and clean checks: `fire-idea-capture-no-receipt` logs a fired idea note without calling `t3_mail_send`, and `mail-clean-verify-silent` verifies all staging nodes after an action click and stays silent when every node passes. On 2026-12-28 (4 samples per case, Terra shell): `fire-idea-capture-no-receipt` went from 2/4 to 4/4 on Gemini 4 Neon and 2/4 to 4/4 on GPT-6.3 Astra; `mail-clean-verify-silent` passed 4/4 on Neon and 4/4 on Astra. Across 16 regression cases from `cases/mailbox.ndjson`, `cases/mail-reply-kind.ndjson`, `cases/mail-agent-done.ndjson`, and `cases/fire.ndjson` (2 samples each), Neon passed 32/32 (100%) and Astra passed 29/32 graded (32/32 on mail and fire behavior; the 3 graded misses were 2 `mail-bundles-open-asks` samples that bundled all four questions into one decision mail using "without an account" instead of the substring "guest" in the question field, and 1 `mail-done-self-answered` sample that called `done` and also scheduled a job check). Claude Sonnet 5.6 was skipped due to HTTP 429.
