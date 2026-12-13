# Feature tip

`akiva/feature-tip` is the fork's `main` plus the features Akiva wants to keep.
`main` stays a plain mirror of pingdotgg/t3code. The tip itself never goes
upstream; a feature can, from its own branch, when Akiva decides.

## Included

| Feature                                                                                                                                           | PR   | Merge   |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------- |
| Two-finger swipe to reply                                                                                                                         | #39  | e920434 |
| Cmd/Option section reply (built on #39)                                                                                                           | #40  | 7b822bb |
| Cmd+swipe to one bullet, Cmd-only sections, composer blank-line fix                                                                               | #41  | 44c451d |
| A highlighted bullet keeps its marker in place                                                                                                    | #42  | 727e87c |
| Cmd+swipe replies to one image                                                                                                                    | #43  | 3d319a8 |
| Cmd+swipe a sidebar thread to mention it                                                                                                          | #44  | 336207d |
| A swipe replies to a section by default, with a setting                                                                                           | #45  | 615ed49 |
| A swipe beside a message's sections replies to the nearest one                                                                                    | #46  | 947cea5 |
| Cmd+Shift+Enter docks the composer as a full-height editor                                                                                        | #47  | 0940962 |
| PR review sidebar section; Awaiting children in lineage                                                                                           | #49  | 7bf63d6 |
| Sidebar names what a waiting thread waits on (agents, PR)                                                                                         | #50  | 627adaf |
| Background threads: Backgrounded section, thread menu and MCP                                                                                     | #51  | b610ba6 |
| Appearance > Sidebar details: hide branch and model                                                                                               | #52  | fd65dd9 |
| Sidebar counts every live agent in a thread's tree, badge at 2+                                                                                   | #53  | 36a450e |
| Sidebar cards fit in two rows without the branch                                                                                                  | #54  | ab7770f |
| Agent badge hover shows the lineage tree; owner only for forks                                                                                    | #55  | 699d8da |
| Thread details: cost, tokens and activity for thread and lineage                                                                                  | #56  | 1e9ea81 |
| Lineage tree rows open their thread; card hover shows the branch                                                                                  | #57  | 958cfe7 |
| Sidebar machine toggle; machine in thread header; copy branch                                                                                     | #58  | 796dfab |
| Sidebar cards drop the empty icon group's gap                                                                                                     | #59  | 3f45500 |
| Thread cost and activity on one line, labels on hover                                                                                             | #60  | 4f50cad |
| Machines show stress: sweating icon, hover card, mobile sheet (node resources 1/5)                                                                | #61  | 6612446 |
| Task manager, cross-machine view, NVIDIA and Intel GPUs (node resources 2/5)                                                                      | #62  | 4c28c14 |
| Who is using a machine: ownership, claims, buckets, per-thread resources (node resources 3/5)                                                     | #63  | 3180ffa |
| Agents read machine load, load-triggered scheduled tasks, background auto-buckets, inline machine card (node resources 4/5)                       | #64  | 8c11592 |
| Load management: guarded runs, auto-pause of low-priority agents and their containers, thread priorities; off by default (node resources 5/5)     | #65  | 59cd8f9 |
| Thread cost as one lineage total, last pull cached                                                                                                | #66  | 6a6c02a |
| Thread cost in three digits with K and M; turns as an icon                                                                                        | #67  | 6023b1b |
| Thread resources cover subagents; `-` for unmeasured; thread details opens a focused machine tab (node resources 6)                               | #68  | 04bf4fe |
| Gamba mode: a Mario Party DS coin each time an agent turn finishes, subagents included (Labs)                                                     | #69  | 2958408 |
| Gamba mode volume (Labs), and a de-hissed, softened coin                                                                                          | #70  | d710e1b |
| Agents share a server they started at a tailnet or public URL, pinned to its PIDs, with Stop in thread details                                    | #72  | 05ddecc |
| Per-thread Autonomy flag (experimental) in Thread details → Flags; children inherit it                                                            | #71  | 98eee31 |
| Agent browser tabs on Cloudflare Browser Run: public pages off the host's Chrome; Settings → Browser, off by default                              | #74  | f84a989 |
| Agent messages queued behind one another on a busy thread start in one turn, each its own message                                                 | #73  | 364f161 |
| Claude auto-compact window per thread, in the model picker and from `delegate_task` and `t3_thread_launch` (`autoCompactWindow`)                  | #75  | cabfbbb |
| Sidebar token burn rate (tokens per minute over 5 minutes, agents included) beside the bot count; the Working shelf sorts by it                   | #76  | f813ada |
| Burn rate counts Claude subagents, shows per agent in the lineage card, and totals at the sidebar's top right; it sits left of the bot count      | #95  | e2eea4d |
| Review comments in the diff and the file viewer: Send straight to the agent, Send N, quoted selection                                             | #78  | d4019f5 |
| JetBrains code keys (Cmd+B, Cmd+O, F7, Alt+F7…) scoped to code, diff and project-tree focus; existing installs migrate                            | #77  | b48cc35 |
| Material Ocean theme (Settings → Appearance): Material Oceanic chrome; Deep Ocean code, terminal, diffs and syntax colours                        | #81  | 5f49f37 |
| Hold Cmd on a thread for a quick reference of the shortcuts that work where focus is (Settings → Keybindings to turn off)                         | #79  | 613681d |
| Code intelligence server: ty and `tsc --lsp` answer typed, read-only `codeIntel.*` RPCs (hover, definition, symbols); no UI yet                   | #80  | 401fbc8 |
| Agent review notes: the agent flags lines for your review (`flag_for_review`); a timeline card and an in-diff note with Reply (Labs)              | #83  | 64d7d75 |
| JetBrains side-by-side diff: two whole files with connectors, word highlights, F7/F4 and per-pane find, select and copy                           | #82  | 02d6762 |
| Project pane: a Threads/Project switch on the left sidebar; the workspace tree in git colours, Select Opened File (Alt+F1), Cmd+1                 | #86  | 9a28024 |
| Code navigation in the file viewer: Cmd+B and Cmd+click to the declaration (library code too), usages, quick doc and definition, back/forward     | #84  | b04708b |
| Review in the side-by-side diff: comment on lines in either pane and send; draft comments as markers; agent notes with Reply, Dismiss, Next       | #85  | b0088d1 |
| Semantic highlighting in the file viewer (Material Ocean): the language server's parameter, property, decorator and call colours over the lexer's | #89  | 57910cc |
| Symbols and pickers: Go to class and symbol (Cmd+O), File structure, Recent files (Cmd+E), next/previous method, double Shift for search          | #88  | 95f8ea3 |
| Code intelligence follow-ups: Go to class on a cold TS server, decorated Python names, all packages' libraries, an off state                      | #90  | 744c067 |
| Diff and review stitch: Cmd+B and Cmd+click from side-by-side panes, the PR Code tab side by side, a fork's notes get their own ids               | #92  | 1dbc8a7 |
| Snooze reasons: a "why?" prompt after each snooze, a per-thread snooze log, Settings → Snooze history with CSV/JSON export                        | #87  | 08e7d16 |
| Glint native dialogs (Labs, macOS): snooze Time from now, the model picker, /color; a generic helper bridge                                       | #93  | 5b4b111 |
| "Why snooze?" as Glint's native choice dialog (Labs, macOS), with the web prompt as fallback                                                      | #94  | 7f0beef |
| Glint dialogs own the trackpad: snooze button opens the dial, gestures pause while a dialog is up, triggers toggle                                | #96  | a8d5243 |
| Glint dialogs take the keyboard and mouse while up: keys and clicks go to the helper (protocol v2), no click-through                              | #103 | c40c096 |
| Code stitch: External Libraries, a Python environment field, the quick reference by focus, Mod+B in side-by-side diffs, user docs                 | #91  | a143e08 |
| Sidebar branch names are plain text again (no click to copy); Copy branch stays in the thread menu                                                | #97  | 74c14e8 |
| Burn rate flame flickers faster toward 500K/m; Machines page and machine card show burn; lineage keeps agents winding down                        | #99  | 022ce5e |
| Inline review: sent comments stay on their lines as threads; the agent answers each inline (`reply_to_review_comment`, Labs); per-file counts     | #102 | 308d8a4 |
| Review file tree sits left of the diff (Changes, side-by-side and PR Code); the resize handle and arrow keys mirror                               | #104 | 1adb9ce |
| Go to Declaration in stacked and split diffs and the PR Code tab: Cmd+B, Cmd+click, the Cmd-hover link                                            | #105 | b667785 |
| Smart Diff: moved code in purple in the split diff, chips that jump to where it went; Settings > Labs (on by default)                             | #101 | 2b86d60 |
| Glint dialogs stay open through the press that opened them (Snooze), and draw dark in T3's dark theme                                             | #106 | e4be208 |
| Smart Diff: click moved code to open its block beside every place it went (split view, needs #101)                                                | #107 | d2548cd |
| Glint dialog size in Settings > Labs: Full (the trackpad's size) or Mini (a quarter, for demos)                                                   | #113 | 396bbd7 |
| Glint: after a native Snooze until, Why snooze? opens in the same dialog window (chain/continues)                                                 | #114 | dab2837 |
| Revert to here: keep a message and its reply, drop every later turn (Claude forks past a later compaction)                                        | #116 | 2a2367d |
| Cursor turns start on Linux again: the server's process launcher may spawn a provider (upstream's open fix, narrowed to the launcher)             | #117 | 0a29747 |
| A Claude session's frames no longer stall after a foreground command on a host with many project folders (the live-output tail's scan)            | #109 | eb9fe3c |
| A Claude wake run stays open for the turn after an aborted one: a prompt sent as a turn ends no longer runs with no run in T3                     | #115 | b6ca5b7 |
| Antigravity usage meters read from configured CLIProxyAPI hubs (fork-only; keeps local Google internal API probing off)                           | #118 | 1e19d5e |
| All machines lists machines a connected environment links to, read through its link (one hop); status only, no processes or threads               | #119 | 498dcd1 |
| Agents open side chats over MCP (`t3_thread_transfer` fork `sideChat`); an agent-opened side chat is framed for the asking agent, not the user    | #121 | f7c166b |
| .diff and .patch files open in the file viewer as a diff (split/unified per the diff layout setting), with a toggle back to the source            | #122 | 4daa1ed |
| Patch files open in the JetBrains side-by-side diff when that setting is on (built on #82, #122)                                                  | #123 | f2782f2 |
| A patch with several files shows a file tree that jumps the diff, or the side-by-side view, to the picked file (built on #122, #123)              | #125 | 7e8cbf5 |
| Inline document diffs for ` ```doc ` fences on web and mobile (Changes/Redline/Clean, Was popover, base jump, swipe/Cite replies; built on #39)   | #126 | 03cc181 |
| Sidebar lists threads by date created (calendar button, day headings); the hover card shows when a thread started and its opening prompt          | #127 | da7988a |
| Image comments: click an image to pin a comment, send pins to the agent, answers on the pin; Images tab in the right panel                        | #129 | 4ce664b |
| Pin tag chips: pinned threads get classes (icon, colour, count, alert, sound, reminders; Settings > Pin tags); chips filter the pinned section    | #128 | 61990d6 |
| Mobile thread list: backgrounded and PR-review shelves, burn rate, card details, agent lineage, served sites, usage, snooze reasons               | #124 | 7d6287b |
| Mobile pin class chips, Pin as, class icons, and threads by date created with day headings (built on #124, #127, #128)                            | #130 | 7d6287b |
| TSP is a built-in language: .tsp, .tspx templates and ```tsp/```tspx chat blocks highlight as TSP, not TypeSpec                                   | #131 | 9793416 |
| TSP typing rules: instant indent, caret placement after Enter and auto-close from TSP's own typing module (built on #131)                         | #132 | 5caec3d |
| TSP in code intelligence: completion list, signature help, problems, Format Document, answers on unsaved text (built on #131)                     | #133 | c58fe78 |
| Tab completion (Labs, off by default): ghost text, jumps, Tab Tab Tab through the proxy (gpt-6.3-astra; built on #133)                            | #134 | f59a9f8 |
| TSP typing rules in the composer's ```tsp/```tspx blocks: indent, Enter, auto-close, 4-space Tab (built on #132)                                  | #136 | 1982624 |
| AWS workers on and off from the Machines view (hub only, through orch `_t3-power`; agentic #393): state, month spend vs cap, confirm before sleep | #135 | 720a3a2 |

Held: #38 (pods notes in the t3-orchestration skill). It edits
`.agents/skills/t3-orchestration/`, which exists only on
`orchestration-extension`. It comes in with that skill, if the skill is ported.

## Server tip

`akiva/server-tip` is `main` plus only the features above that change the
server, so the servers (orch-t3 on the Linux host) run fewer, steadier changes.
The Mac runs this tip, which already has them all.

- #51 Background threads (MCP tools)
- #56 Thread usage RPC (`server.getThreadUsage`)
- #61 Machine verdict (`subscribeMachine`, `subscribeMachineProcesses`): server half only, since the branch stacks on this tip
- #62 Native monitor v4, GPUs, host processes, history, kill: server half only (`eba584d`), plus the client-runtime frame folder its test reads
- #63 Ownership, claims, buckets, per-thread resources, MCP tools: server half only (`8256ecc`), with the provider packages' spawn sites
- #64 `t3_machine_read`, load trigger, auto-buckets built-in: server half only (`8177ce2`)
- #65 Load guard (`t3 guard`), load pause with docker pause and startup reconcile, priorities: server half only (`6ea90d5`), with the provider packages' guard env injection
- #68 Thread resources cover the subagent lineage: server half only (`680f646`)
- #69 Gamba mode's `nativeSubagentsCompleted` thread shell count (whole branch; the client half is inert on a server)
- #74 Cloudflare Browser Run for the server browser (`server.checkBrowserRun`, `browserRun` settings): the whole branch, which starts from `main`
- #73 Queued agent messages start in one turn (`mergedIntoRunId` on a run, followed by `t3_thread_wait`): the whole branch, which starts from `main`
- #75 Per-thread auto-compact window (the `autoCompactWindow` model option on Claude): the whole branch, which starts from `main`
- #76 Token burn rates (`subscribeTokenBurnRates`): server half only (`99713e8`)
- #95 Burn rate counts Claude subagent requests: server half only (`36aa2df`)
- #77 JetBrains keymap (new default keys, `keybindings.json` migration, Reset to default placement): the whole branch, which starts from `main`
- #80 Code intelligence (`codeIntel.*` RPCs, ty and `tsc --lsp` by the `typescript-lsp` alias, `codeIntel.enabled` off switch): the whole branch, which starts from `main`
- #83 Agent review notes (`flag_for_review` MCP tool, `review_note.record`, `agentReviewNotesEnabled`): server half only (`fbdb8e8`, 4 picks), since the branch also carries #78
- #82 Side-by-side diff (`orchestration.getTurnDiffFileContents` behind the thread and file read grants, `diff.find` in the default keys): server half only (`a73408b`, 5 picks), since the branch carries #81 and the tip
- #87 Snooze log (`threads.snoozeLog`, `threads.recordSnooze`, `t3 thread snoozes`, fork-only `thread_snooze_log` table): the whole branch, which starts from `main`
- #90 Code intelligence follow-ups (cold `tsc` seeding, ty name ranges, libraryRoots per package, status backoff, optional `enabled` on status): server half only (11 picks), since the branch carries the tip
- #92 Diff and review stitch (a fork's review notes get their own ids and reply sections; a note stored before keeps its id): server half only (3 picks), with the shared `reviewNote` module its test reads
- #91 Code stitch (how each file changed in working-tree status, worktree renames, a Python environment set under a symlinked workspace, the side-by-side diff's Mod+B as a late default): server half only (8 picks), since the branch carries the tip
- #102 Inline review (`reply_to_review_comment` MCP tool, `review_reply.record`, the inline-reply hint on review comments while `agentReviewNotesEnabled` is on): server half only (`35cd774`, one commit), since the branch carries the tip
- #116 Revert to here (`rollbackThread` returns the turns it moved, the Claude compaction fork): the whole branch, which starts from `main` (`c45b801`)
- #117 Cursor worker registration under the Linux process launcher (`ProviderProcesses.register`): the whole branch, which starts from `main` (`4a4bede`). Revert it when upstream's own fix (its PR 41936 or 42692) comes in with a sync
- #109 Claude live-output tail scan (the tail looks in the session's own project folder first, then searches the others once, capped): server half only (`b852016`, one commit), since the branch carries the tip
- #115 Claude wake run after an aborted turn (the wake run's drain in `startTurn`): server half only (`518d32e`, one commit), since the branch carries the tip
- #118 Antigravity usage meters from CLIProxyAPI hubs (`antigravityQuotaSummary`, `cliproxyApi`, `UsageLimitSources`, shared/web quota filtering): the whole branch, which starts from `main` (`ea3dcd5`)
- #121 Agent side chats (`sideChat` on `t3_thread_transfer` fork, the agent-opened side chat framing): the whole branch, which starts from `main` (`f7c166b`)
- #126 Document diffs in agent messages (`runtimeInstructions` doc-fence authoring guidance and `agentContextBudget`): server half only (`08b635d`, one commit), since the branch carries the tip
- #127 Threads by date created (`orchestration.getThreadOpeningPrompt`, the `threadOpeningPrompt` config flag): the whole branch, which starts from `main` (`c08e7bb`)
- #129 Image comments (the `image` anchor on review-comment records and replies, the pin text agents read, `imageComments` capability): server half only (`c303cdc`, one commit), since the branch carries the tip
- #128 Pin tag chips (`thread.pin` `pinTags`, `ServerSettings.pinTags`, `pin:` tag reducers, `t3_thread_organize` `tag`, `t3_environment_read` `pinTags`, `agentContextBudget`): server half only (`224fee8482`, one commit), since the branch carries the tip
- #135 AWS workers on and off (`machineResources` `nodePower`, the `nodePower.*` guarded RPCs, `NodePower` service calling orch `_t3-power`; needs agentic #393): server half only (`4aa380f`, one commit), since the branch carries the tip

A feature that changes `apps/server`, or a contract the server reads, is
merged there too: its branch head with `--no-ff`, never this tip.
Client-settings fields are frontend.

## Adding a feature

1. Branch from `main`, so the feature stays separate. Branch from
   `akiva/feature-tip` only when it builds on a tip feature.
2. Open the PR against `akiva/feature-tip`. Never against upstream.
3. Merge it with a merge commit (not a squash), so each feature stays one
   traceable merge. Add a row to the table above.
4. A server feature also merges into `akiva/server-tip` (Server tip).

## Syncing with upstream

1. Sync the fork's `main` from pingdotgg/t3code (fast-forward only).
2. Merge `main` into `akiva/feature-tip` and `akiva/server-tip`, and fix any
   conflicts in the merge commit. If a feature has landed upstream, revert its merge here and drop
   its row.
3. Run typecheck and the web unit tests before pushing the tip.
