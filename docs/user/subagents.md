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
- **Cost**: The cost in a thread's details covers the thread and everything under it, linked machines and deleted threads included. Hover it for the thread alone, its most expensive threads, and what is left out: threads its agents started as top-level threads, and threads on a machine that couldn't be read. A `+` after the amount means some use couldn't be counted. A top-level thread that an agent started on another machine isn't shown here: open that thread to see its cost. An agent can read the same figures with `t3_thread_usage`.
- **Budget**: You can name an amount or a due date for a subagent, such as "give the tests an hour and $20". [See thread budgets](./thread-budgets.md).
- **Usage limits**: When a model's usage limit ends soon, a new subagent waits for it and starts by itself, and its thread shows when T3 Code tries next. Soon is 15 minutes; change it in **Settings → Threads → Agents’ tasks**. For a longer limit the agent is told when it ends and that it can use another model. If only that model will do, ask the agent to wait for the limit, however long it is.
- **Gateway budgets**: A subagent that your gateway key's budget stops is paused and goes on by itself. [See what happens](./usage.md#connect-a-gateway-budget).
- **Models that can't run**: When a model needs a sign-in or a payment, or doesn't start, agents are told so before they start work on it, and nothing is created. T3 Code keeps checking, so they can use the model again once it answers. You can still send to it yourself. [See what is out](./thread-sidebar.md#when-a-model-cant-run).
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md), and you can limit it further under **Settings → Threads → Agents’ tasks**.
- **Another account for agents' work**: With two or more instances of a provider, set **Agents started here run on** on an instance in **Settings → Providers**. What an agent on it starts (delegated subagents, new threads, scheduled threads, workflow steps) runs on the instance you pick, and so does everything below that. Provider-native subagents run inside their parent, so they stay on its instance. If the instance you picked is disabled or gone, agents can't start new work until you change the setting.
- **Your own account for your messages**: **Your messages here run on**, in the same place, names the instance that runs what you type. In a thread you started, a message that asks for this instance runs on the one you name, with the model and options you picked, and the thread moves there with its context. A turn or background command still running keeps its instance, so messages sent meanwhile stay on it and a later one moves the thread. Threads that agents, workflows or schedules started are left alone. If the instance you named is disabled, gone, signed out or lacks the model, your message runs on the instance you picked. `/logout` signs out the instance you picked.
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
- **Linked machines**: Delegating to a linked machine runs a regular thread on that host and wakes the parent when done; you can watch it live (read-only) without pairing directly ([Read a linked machine's threads](./remote-access.md#read-a-linked-machines-threads)).
