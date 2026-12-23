# Feature tip

`akiva/feature-tip` is the fork's `main` plus the features Akiva wants to keep.
`main` stays a plain mirror of pingdotgg/t3code. The tip itself never goes
upstream; a feature can, from its own branch, when Akiva decides.

Synced to upstream v0.1.17 (`7d83e0cad9`). Upstream #42692 handles Cursor worker
registration under the Linux process launcher, so #117 stays reverted.

## Included

| Feature                                                                                                                                                                                          | PR                                                               | Merge   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ------- |
| Two-finger swipe to reply                                                                                                                                                                        | #39                                                              | e920434 |
| Cmd/Option section reply (built on #39)                                                                                                                                                          | #40                                                              | 7b822bb |
| Cmd+swipe to one bullet, Cmd-only sections, composer blank-line fix                                                                                                                              | #41                                                              | 44c451d |
| A highlighted bullet keeps its marker in place                                                                                                                                                   | #42                                                              | 727e87c |
| Cmd+swipe replies to one image                                                                                                                                                                   | #43                                                              | 3d319a8 |
| Cmd+swipe a sidebar thread to mention it                                                                                                                                                         | #44                                                              | 336207d |
| A swipe replies to a section by default, with a setting                                                                                                                                          | #45                                                              | 615ed49 |
| A swipe beside a message's sections replies to the nearest one                                                                                                                                   | #46                                                              | 947cea5 |
| Cmd+Shift+Enter docks the composer as a full-height editor                                                                                                                                       | #47                                                              | 0940962 |
| PR review uses the shared thread shelves. The lineage tree shows agents waiting for children                                                                                                     | #49                                                              | 7bf63d6 |
| Sidebar names what a waiting thread waits on (agents, PR)                                                                                                                                        | #50                                                              | 627adaf |
| Background threads use the shared shelves and keep their thread menu and MCP actions                                                                                                             | #51                                                              | b610ba6 |
| Branch and model visibility in the configurable sidebar row layout                                                                                                                               | #52                                                              | fd65dd9 |
| Sidebar counts every live agent in a thread's tree, badge at 2+                                                                                                                                  | #53                                                              | 36a450e |
| Sidebar cards collapse unused lines with the shared row layout                                                                                                                                   | #54                                                              | ab7770f |
| The lineage badge loads the full thread family on hover, including finished nested agents                                                                                                        | #55                                                              | 699d8da |
| Thread details: cost, tokens and activity for thread and lineage                                                                                                                                 | #56                                                              | 1e9ea81 |
| Lineage tree rows open their thread; card hover shows the branch                                                                                                                                 | #57                                                              | 958cfe7 |
| Sidebar machine toggle; machine in thread header; copy branch                                                                                                                                    | #58                                                              | 796dfab |
| Sidebar cards drop the empty icon group's gap                                                                                                                                                    | #59                                                              | 3f45500 |
| Thread cost and activity on one line, labels on hover                                                                                                                                            | #60                                                              | 4f50cad |
| Upstream machine pressure drives the load warning, machine hover card and mobile resources sheet (node resources 1/5)                                                                            | #61                                                              | 6612446 |
| Task manager, cross-machine view, NVIDIA and Intel GPUs (node resources 2/5)                                                                                                                     | #62                                                              | 4c28c14 |
| Who is using a machine: ownership, claims, buckets, per-thread resources (node resources 3/5)                                                                                                    | #63                                                              | 3180ffa |
| Agents read machine load, load-triggered scheduled tasks, background auto-buckets, inline machine card (node resources 4/5)                                                                      | #64                                                              | 8c11592 |
| LoadGuard and auto-pause use host pressure, with fork GPU rules and thread priorities. Off by default (node resources 5/5)                                                                       | #65                                                              | 59cd8f9 |
| Lineage cost uses upstream request tiers per measured turn, with the last pull cached                                                                                                            | #66                                                              | 6a6c02a |
| Thread cost in three digits with K and M; turns as an icon                                                                                                                                       | #67                                                              | 6023b1b |
| Thread resources cover subagents; `-` for unmeasured; thread details opens a focused machine tab (node resources 6)                                                                              | #68                                                              | 04bf4fe |
| Gamba mode uses the completed subagent count from compact shell snapshots and sparse updates (Labs)                                                                                              | #69                                                              | 2958408 |
| Gamba mode volume (Labs), and a de-hissed, softened coin                                                                                                                                         | #70                                                              | d710e1b |
| Agents share a server they started at a tailnet or public URL, pinned to its PIDs, with Stop in thread details                                                                                   | #72                                                              | 05ddecc |
| Per-thread Autonomy flag (experimental) in Thread details → Flags; children inherit it                                                                                                           | #71                                                              | 98eee31 |
| Agent browser tabs on Cloudflare Browser Run: public pages off the host's Chrome; Settings → Browser, off by default                                                                             | #74                                                              | f84a989 |
| Queued agent messages can share a turn unless explicitly queued. Thread waits follow the delivering run through the upstream resolver                                                            | #73                                                              | 364f161 |
| Claude auto-compact window per thread, in the model picker and from `delegate_task` and `t3_thread_launch` (`autoCompactWindow`)                                                                 | #75                                                              | cabfbbb |
| Sidebar token burn rate (tokens per minute over 5 minutes, agents included) beside the bot count; the Working shelf sorts by it                                                                  | #76                                                              | f813ada |
| Burn rate counts Claude subagents, shows per agent in the lineage card, and totals at the sidebar's top right; it sits left of the bot count                                                     | #95                                                              | e2eea4d |
| Review comments in the diff and the file viewer: Send straight to the agent, Send N, quoted selection                                                                                            | #78                                                              | d4019f5 |
| JetBrains code keys (Cmd+B, Cmd+O, F7, Alt+F7…) scoped to code, diff and project-tree focus; existing installs migrate                                                                           | #77                                                              | b48cc35 |
| Material Ocean theme (Settings → Appearance): Material Oceanic chrome; Deep Ocean code, terminal, diffs and syntax colours                                                                       | #81                                                              | 5f49f37 |
| Hold Cmd on a thread for a quick reference of the shortcuts that work where focus is (Settings → Keybindings to turn off)                                                                        | #79                                                              | 613681d |
| Code intelligence server: ty and `tsc --lsp` answer typed, read-only `codeIntel.*` RPCs (hover, definition, symbols); no UI yet                                                                  | #80                                                              | 401fbc8 |
| Agent review notes: the agent flags lines for your review (`flag_for_review`); a timeline card and an in-diff note with Reply (Labs)                                                             | #83                                                              | 64d7d75 |
| JetBrains side-by-side diff: two whole files with connectors, word highlights, F7/F4 and per-pane find, select and copy                                                                          | #82                                                              | 02d6762 |
| Project pane: a Threads/Project switch on the left sidebar; the workspace tree in git colours, Select Opened File (Alt+F1), Cmd+1                                                                | #86                                                              | 9a28024 |
| Code navigation in the file viewer: Cmd+B and Cmd+click to the declaration (library code too), usages, quick doc and definition, back/forward                                                    | #84                                                              | b04708b |
| Review in the side-by-side diff: comment on lines in either pane and send; draft comments as markers; agent notes with Reply, Dismiss, Next                                                      | #85                                                              | b0088d1 |
| Semantic highlighting in the file viewer (Material Ocean): the language server's parameter, property, decorator and call colours over the lexer's                                                | #89                                                              | 57910cc |
| Symbols and pickers: Go to class and symbol (Cmd+O), File structure, Recent files (Cmd+E), next/previous method, double Shift for search                                                         | #88                                                              | 95f8ea3 |
| Code intelligence follow-ups: Go to class on a cold TS server, decorated Python names, all packages' libraries, an off state                                                                     | #90                                                              | 744c067 |
| Diff and review stitch: Cmd+B and Cmd+click from side-by-side panes, the PR Code tab side by side, a fork's notes get their own ids                                                              | #92                                                              | 1dbc8a7 |
| Snooze reasons: a "why?" prompt after each snooze, a per-thread snooze log, Settings → Snooze history with CSV/JSON export                                                                       | #87                                                              | 08e7d16 |
| Glint native dialogs (Labs, macOS): snooze Time from now, the model picker, /color; a generic helper bridge                                                                                      | #93                                                              | 5b4b111 |
| "Why snooze?" as Glint's native choice dialog (Labs, macOS), with the web prompt as fallback                                                                                                     | #94                                                              | 7f0beef |
| Glint dialogs own the trackpad: snooze button opens the dial, gestures pause while a dialog is up, triggers toggle                                                                               | #96                                                              | a8d5243 |
| Glint dialogs take the keyboard and mouse while up: keys and clicks go to the helper (protocol v2), no click-through                                                                             | #103                                                             | c40c096 |
| Code stitch: External Libraries, a Python environment field, the quick reference by focus, Mod+B in side-by-side diffs, user docs                                                                | #91                                                              | a143e08 |
| Sidebar branch names are plain text again (no click to copy); Copy branch stays in the thread menu                                                                                               | #97                                                              | 74c14e8 |
| Burn rate flame flickers faster toward 500K/m; Machines page and machine card show burn; lineage keeps agents winding down                                                                       | #99                                                              | 022ce5e |
| Inline review: sent comments stay on their lines as threads; the agent answers each inline (`reply_to_review_comment`, Labs); per-file counts                                                    | #102                                                             | 308d8a4 |
| Review file tree sits left of the diff (Changes, side-by-side and PR Code); the resize handle and arrow keys mirror                                                                              | #104                                                             | 1adb9ce |
| Go to Declaration in stacked and split diffs and the PR Code tab: Cmd+B, Cmd+click, the Cmd-hover link                                                                                           | #105                                                             | b667785 |
| Smart Diff: moved code in purple in the split diff, chips that jump to where it went; Settings > Labs (on by default)                                                                            | #101                                                             | 2b86d60 |
| Glint dialogs stay open through the press that opened them (Snooze), and draw dark in T3's dark theme                                                                                            | #106                                                             | e4be208 |
| Smart Diff: click moved code to open its block beside every place it went (split view, needs #101)                                                                                               | #107                                                             | d2548cd |
| Glint dialog size in Settings > Labs: Full (the trackpad's size) or Mini (a quarter, for demos)                                                                                                  | #113                                                             | 396bbd7 |
| Glint: after a native Snooze until, Why snooze? opens in the same dialog window (chain/continues)                                                                                                | #114                                                             | dab2837 |
| Revert to here follows Claude's copied cursor chain through compactions and keeps the selected reply                                                                                             | #116                                                             | 2a2367d |
| Reverted in `266e3ec6b30`. Upstream #42692 handles Cursor workers started by the Linux process launcher                                                                                          | #117                                                             | 0a29747 |
| A Claude session's frames no longer stall after a foreground command on a host with many project folders (the live-output tail's scan)                                                           | #109                                                             | eb9fe3c |
| A Claude wake run stays open for the turn after an aborted one: a prompt sent as a turn ends no longer runs with no run in T3                                                                    | #115                                                             | b6ca5b7 |
| Antigravity usage combines local and CLIProxyAPI accounts by email with a fingerprint fallback                                                                                                   | #118                                                             | 1e19d5e |
| All machines lists machines a connected environment links to, read through its link (one hop); status only, no processes or threads                                                              | #119                                                             | 498dcd1 |
| Agents open side chats over MCP (`t3_thread_transfer` fork `sideChat`); an agent-opened side chat is framed for the asking agent, not the user                                                   | #121                                                             | f7c166b |
| .diff and .patch files open in the file viewer as a diff (split/unified per the diff layout setting), with a toggle back to the source                                                           | #122                                                             | 4daa1ed |
| Patch files open in the JetBrains side-by-side diff when that setting is on (built on #82, #122)                                                                                                 | #123                                                             | f2782f2 |
| A patch with several files shows a file tree that jumps the diff, or the side-by-side view, to the picked file (built on #122, #123)                                                             | #125                                                             | 7e8cbf5 |
| Inline document diffs for ` ```doc ` fences on web and mobile (Changes/Redline/Clean, Was popover, base jump, swipe/Cite replies; built on #39)                                                  | #126                                                             | 03cc181 |
| Sidebar lists threads by date created (calendar button, day headings); the hover card shows when a thread started and its opening prompt                                                         | #127                                                             | da7988a |
| Image comments: click an image to pin a comment, send pins to the agent, answers on the pin; Images tab in the right panel                                                                       | #129                                                             | 4ce664b |
| Pin classes, chips, alerts and reminders. Offline triage compares classes even when the server omits order keys                                                                                  | #128                                                             | 61990d6 |
| Mobile uses shared thread shelves and loads full agent families on demand. Keeps background, PR review, burn, sites, usage and snooze reasons                                                    | #124                                                             | 7d6287b |
| Mobile pin chips, Pin as, class icons and created-day headings use shared thread ordering                                                                                                        | #130                                                             | 7d6287b |
| Built-in TSP highlighting for `.tsp` files, `.tspx` templates and chat blocks tagged `tsp` or `tspx`                                                                                             | #131                                                             | 9793416 |
| TSP typing rules: instant indent, caret placement after Enter and auto-close from TSP's own typing module (built on #131)                                                                        | #132                                                             | 5caec3d |
| TSP in code intelligence: completion list, signature help, problems, Format Document, answers on unsaved text (built on #131)                                                                    | #133                                                             | c58fe78 |
| Tab completion (Labs, off by default): ghost text, jumps, Tab Tab Tab through the proxy (gpt-6.3-astra; built on #133)                                                                           | #134                                                             | f59a9f8 |
| TSP typing rules in composer blocks tagged `tsp` or `tspx` include indentation, Enter, auto-close and 4-space Tab (built on #132)                                                                | #136                                                             | 1982624 |
| Code intelligence finds TSP's install manifest in %LOCALAPPDATA% on Windows (built on #133)                                                                                                      | #137                                                             | 5658475 |
| Code intelligence in composer ```tsp blocks: completion, signature help, problems, hover, scope chips; path comments act as virtual files (built on #133, #136)                                  | #138                                                             | 6663a32 |
| Tab completion in composer ```tsp blocks: ghost text, jumps as distances, Tab Tab Tab; context from the caret's section (Labs; built on #134, #138)                                              | #139                                                             | 29dc9bb |
| Free-form scope comments in composer ```tsp blocks, placed by gpt-6.3-astra among TSP's candidates; chip states and picker (Labs; built on #138, #139)                                           | #140                                                             | 0a75ec7 |
| AWS workers on and off from the Machines view (hub only, through orch `_t3-power`; agentic #393): state, month spend vs cap, confirm before sleep                                                | #135                                                             | 720a3a2 |
| Two or more images in a row of image-only paragraphs become one sideways-scrolling strip: trackpad swipe, height-sized, up to 80% of the column, snap to center                                  | #141                                                             | b71dd81 |
| An assistant reply's image strip overscans past the column to the row's edges, clear of the minimap, details card and mini player (built on #141)                                                | #143                                                             | 9521e25 |
| Image comments batch silently and send after 45 seconds of inactivity across viewer, panel and thread switches; no manual Pending bar (built on #129)                                            | #142                                                             | 4f040c4 |
| `/btw` or `/side` with a leading `@model` chip runs the side chat on that model (web, desktop, both mobile apps)                                                                                 | #144                                                             | 4082434 |
| Promote a lineage child to its own top-level row and back, keeping its lineage (sidebar, lineage panel, header, palette, both mobile apps, `t3_thread_organize` promote/demote)                  | #145                                                             | 1932249 |
| Phone builds signed by a personal team are Akiva Bot: own name, tree icon and team id, only with `T3CODE_IOS_PERSONAL_TEAM=1`. Take these two commits with every phone build                     | none                                                             | cddf306 |
| Cluster card on Machines and the phone's All machines: a tile per CPU core, memory as blocks (built on #62, #119)                                                                                | none                                                             | v0.1.17 |
| One row for machines and sandboxes; AWS workers behind a button that turns red on trouble (built on #62, #135)                                                                                   | none                                                             | v0.1.17 |
| Pin class editor, pin sounds, reminders and the opening prompt on long press in the phone app (built on #127, #128, #130)                                                                        | none                                                             | v0.1.17 |
| Threads in sandboxes (Docker Sandboxes, Boat): default start, own sandbox per child, going on in a new one, commits out, machine access, rows in Machines (off until an administrator allows it) | #146, #153                                                       | bfddcc2 |
| Threads move between sandboxes; a full quota makes room by saving and stopping quiet ones; a provider can be emptied (built on #146)                                                             | #150, #154, #155, #157, #156, #158, #159, #161, #162, #163, #165 | cb33b31 |
| Run details for sandbox runs: files, instructions, skills, rights and the agent's log, and Run again in a new sandbox (built on #146)                                                            | #160                                                             | 16f7e81 |
| Machines shows sandboxes to everyone who may read threads, without money or limits for people who are not administrators (built on #146)                                                         | #164                                                             | 53874dd |
| Compute page: sandbox providers added like AI providers, with several accounts, an order and limits each (built on #146)                                                                         | #166, #173                                                       | 4f7966c |
| Agents in sandboxes and T3's own text runs read only the files their work is about; a refusal says why (built on #146)                                                                           | #186, #191, #194                                                 | c2ccfa2 |
| Trust levels in sandboxes: Auto does everything in its own and reaches no machine; a limit for agents' tasks, on the machine and in sandboxes (built on #166)                                    | #175, #176                                                       | 0f2865b |
| Docker inside a sandbox for one thread and its subagents, and a sandbox size per project; containers stay off the internet (built on #146)                                                       | #167, #207                                                       | 7e702c3 |
| A project says where its new threads start, and holds saved logins and keys that a command can ask for (built on #146)                                                                           | #170, #178                                                       | 1dd6bcf |
| Both phone apps: return to the machine, go on in a new sandbox, push commits, Run again (built on #150, #160)                                                                                    | #168                                                             | 9c693ed |
| A thread goes from its sandbox to the machine and back, by a person or by its agent, and the agent goes on there by itself (built on #150)                                                       | #172, #232                                                       | 1dbbc6c |
| Agents look into an old sandbox run and try it again (built on #160)                                                                                                                             | #183                                                             | 381296c |
| One card for a thread's sandbox, the provider for a new thread's sandbox, and clearer sandbox and Compute screens (built on #166)                                                                | #185, #234                                                       | d8714b8 |
| One press installs Docker Sandboxes (built on #166)                                                                                                                                              | #199                                                             | a18c155 |
| Files and Changes show what is in the thread's sandbox; a click on a commit in the push list shows its changes (built on #146)                                                                   | #171, #189                                                       | 1872ef1 |
| Uncommitted changes come along to a sandbox and back; on phones too, where a thread also moves to another sandbox (built on #150, #168)                                                          | #195, #200, #237                                                 | 1325b36 |
| A thread in a sandbox publishes work in layers, one branch on the other (built on #146)                                                                                                          | #209                                                             | 92349d7 |
| An agent in a sandbox knows what it has, hears its instructions once, and reads the output of running jobs; job files are saved before a sandbox stops (built on #146)                           | #193, #224, #228                                                 | fa01c8f |
| A sandbox's pages open in the browser on the web, and its agent can look at them (built on #146)                                                                                                 | #188, #206                                                       | 1989f1c |
| Choose at a thread's start which machine it may use, for what and how long (built on #175)                                                                                                       | #203                                                             | 178459c |
| An agent puts what it built in its sandbox on a machine; a person can allow one folder with one command (built on #175)                                                                          | #187, #204, #241                                                 | a21de3d |
| Compute providers on phones and tablets: add, sign in, order, limits (built on #166)                                                                                                             | #174                                                             | 00125fc |
| Attached context goes to Claude in its own block, and a review guide's agent reads only the checkout it reviews (built on #191)                                                                  | #210, #214, #218                                                 | b619624 |
| Threads share a sandbox with room, each under its own account and with a fair part of the CPU; it runs up to a week while in use (built on #150)                                                 | #169, #192, #223, #226, #229, #231                               | 794a366 |
| Sandbox money: only the time a sandbox ran counts, limits can start again monthly, a plan's hours and starts are shown, paid Boat starts (built on #166)                                         | #179, #182, #184, #222                                           | d82e795 |
| Agents get the sandbox size they ask for, and hear what keeps a sandbox from running longer (built on #169)                                                                                      | #230, #238                                                       | e6eb706 |
| Linked machines: use their sandbox providers under one spending limit, and let their threads work in a sandbox here (built on #166)                                                              | #196, #212                                                       | 781da15 |
| Fixes where these pieces meet, and a steadier driver test                                                                                                                                        | #211, #239                                                       | 43a2bd1 |
| A large copy into a sandbox survives calls that hang: a second try runs beside the first (built on #146)                                                                                         | #246                                                             | 2498f20 |
| A record of what the user asked for, decided and said in each thread, with its history; off until turned on per machine                                                                          | #181                                                             | d62ecc5 |

Rows without a PR number that say `v0.1.17` came in with the merge of that release.

## Known limits

- Two T3 servers on one computer count as two machines in the cluster card, so
  that computer's cores and memory are added twice. The client can't tell that
  they share a host. The likely fix is a host identity in the environment
  descriptor.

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
- #117 Reverted on the server tip as well. Superseded by upstream #42692.
- #109 Claude live-output tail scan (the tail looks in the session's own project folder first, then searches the others once, capped): server half only (`b852016`, one commit), since the branch carries the tip
- #115 Claude wake run after an aborted turn (the wake run's drain in `startTurn`): server half only (`518d32e`, one commit), since the branch carries the tip
- #118 Antigravity usage meters from CLIProxyAPI hubs (`antigravityQuotaSummary`, `cliproxyApi`, `UsageLimitSources`, shared/web quota filtering): the whole branch, which starts from `main` (`ea3dcd5`)
- #121 Agent side chats (`sideChat` on `t3_thread_transfer` fork, the agent-opened side chat framing): the whole branch, which starts from `main` (`f7c166b`)
- #126 Document diffs in agent messages (`runtimeInstructions` doc-fence authoring guidance and `agentContextBudget`): server half only (`08b635d`, one commit), since the branch carries the tip
- #127 Threads by date created (`orchestration.getThreadOpeningPrompt`, the `threadOpeningPrompt` config flag): the whole branch, which starts from `main` (`c08e7bb`)
- #129 Image comments (the `image` anchor on review-comment records and replies, the pin text agents read, `imageComments` capability): server half only (`c303cdc`, one commit), since the branch carries the tip
- #128 Pin tag chips (`thread.pin` `pinTags`, `ServerSettings.pinTags`, `pin:` tag reducers, `t3_thread_organize` `tag`, `t3_environment_read` `pinTags`, `agentContextBudget`): server half only (`224fee8482`, one commit), since the branch carries the tip
- #135 AWS workers on and off (`machineResources` `nodePower`, the `nodePower.*` guarded RPCs, `NodePower` service calling orch `_t3-power`; needs agentic #393): server half only (`4aa380f`, one commit), since the branch carries the tip
- #133 TSP in CodeIntel (`codeIntel.syncBuffer`, completion, signature help, diagnostics, formatting, the `tsp` language row and binary lookup, read scope for buffers): server half only (`33eb834`, one commit), since the branch carries the tip
- #134 Tab completion (`apps/server/src/editPrediction`, `TextGeneratorDriver.stream`, the `editPrediction.*` RPCs, `ServerSettings.tabCompletion`): server half only (`8bbbda4`, one commit), since the branch carries the tip
- #137 TSP's install manifest from `LOCALAPPDATA` on Windows: server half only (`0d41506`, one commit), since the branch carries the tip
- #138 Composer code intel (`CodeDocument.scratch`, `codeIntel.scopes`, `scopePeek`): server half only (`c0d3ed6`, one commit), since the branch carries the tip
- #139 Composer tab completion (the `editPrediction` section-context row from `tsp/fileContext` by position): server half only (`887371a`, one commit), since the branch carries the tip
- #140 Free-form scope comments (`editPrediction.resolveScope`, `ScopeResolver`): server half only (`7c810fc`, one commit), since the branch carries the tip
- #145 Thread promotion (`promotedAt`, `thread.promote`/`thread.demote`, the `threadPromotion` capability, `t3_thread_organize` promote/demote): server half only (`915ab7a`, one commit), since the branch carries the tip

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
3. Run `vp run check <paths>` for the affected packages, then the web unit
   and browser tests, `vp run i18n:check` and `vp run check:changed` before pushing.
   The check script loads the Effect rules and replaces per-package typecheck tasks.
