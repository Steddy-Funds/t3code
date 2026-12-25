# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

## Two kinds of subagents

| Type                         | How it starts                                                                                                                                                        | Interactive?                                | Where approvals go                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another provider/model, an isolated git worktree, or a [linked machine](./remote-access.md#link-another-environment)) | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi                                                                                              | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Follow and manage subagents

To follow a subagent or a task on a linked machine in your sidebar, open **Lineage** or **Agents** and choose **Show as top-level thread** on its row. It stays in its parent's agent list and still reports back. Use the arrow on its sidebar row to open the parent.

Showing a settled child this way reopens it. It follows your usual automatic settlement rules while it has its own row. Choose **Show under parent** from its menu to return it to the child list only.

Deleting a parent also deletes its local subagents, including any you show at the top level.

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **One count everywhere**: The sidebar's agent count, **Lineage**, the **Subagents** panel, and mobile's **Agents** screen agree on which agents are working, on every machine. The sidebar also counts the thread itself. Side chats aren't agents, and an archived or deleted agent isn't counted or listed. A thread or agent that has finished its own turn shows as **Waiting** while an agent below it still works, and isn't counted as working.
- **Done means all of it is done**: While an agent below a finished thread works, on any machine, the thread stays under **Working**, isn't settled automatically, and doesn't notify you that it's done. That notification comes once, when the last agent has finished. Questions, approvals, plans to review, and failures reach you right away, an agent's own ones included. A side chat never keeps its thread waiting. A push to your phone can come early in one case: the only agent left was started by an agent on another machine.
- **Agents on a machine you can't reach**: An agent on a linked machine that is offline shows as **Offline** with the state it was last seen in, and isn't counted as working. It updates by itself once the machine is back.
- **Cost**: The cost in a thread's details covers the thread and everything under it, linked machines and deleted threads included. Hover it for the thread alone, its most expensive threads, and what is left out: threads its agents started as top-level threads, and threads on a machine that couldn't be read. A `+` after the amount means some use couldn't be counted. A top-level thread that an agent started on another machine isn't shown here: open that thread to see its cost. An agent can read the same figures with `t3_thread_usage`.
- **Usage limits**: When a provider refuses new work, delegated subagents wait and start by themselves. The subagent's thread shows when T3 Code tries next.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md), and you can limit it further under **Settings → Threads → Agents’ tasks**.
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).
