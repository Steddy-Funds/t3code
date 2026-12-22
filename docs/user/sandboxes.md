# Sandboxes

Let a thread work in a sandbox instead of on your machine. The agent's commands, its file changes, and the thread's terminals run in the sandbox, while the conversation stays in T3 Code. Once you let T3 Code [create sandboxes without asking](#start-new-threads-in-a-sandbox), new threads start in one of their own. Until then, you choose it thread by thread.

Codex and Claude threads can run in a sandbox. Sandboxes come from [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) or Boat, and the provider's CLI must be installed and signed in on the machine that runs T3 Code. Codex must be version 0.179.0 or later. A sandbox thread calls the same model endpoint as the provider's other threads, and it follows your own `AGENTS.md` or `CLAUDE.md` for every project as well as the project's. The MCP servers and hooks in your Codex and Claude settings don't apply to it.

## Set up a sandbox

You need administrator access to the environment for this part. The desktop app has it for the server it runs itself. In any other browser or app, get it once with the pairing link that T3 Code prints when it starts:

1. On the machine that runs T3 Code, stop it. If it runs as a [background service](./background-service.md), run `t3 service uninstall`, which keeps your threads and settings.
2. Run `t3 serve` in a terminal, with the same `--lan`, `--host`, or `--port` you normally use. Values in `service.env` don't apply here.
3. Open the pairing link it prints within 5 minutes, in the browser or app you want to use. If that one is already paired, the link replaces its access.
4. If you use the background service, press Ctrl+C and run `t3 service install`. Your administrator access stays.

Links from `t3 pair` or **Settings → Sharing & access** don't give administrator access, and neither does T3 Connect.

With administrator access:

1. In **Settings → Environments → Sandboxes**, turn on Docker Sandboxes or Boat for the machine that should run them. Then set the most you want to spend and until when, the CPU, memory and disk that all sandboxes together may use, and an hourly price for each kind of sandbox you plan to create. Enter `0` for sandboxes that cost nothing extra. The spending cap starts at $0, which allows only those.
2. Right-click a thread and choose **Sandbox…**, then **Create a sandbox…**. The first time, give the thread access to create that kind of sandbox. You see the most it can cost before you confirm.
3. The thread that creates a sandbox can work in its `/home/t3-job/project` folder until its access to create sandboxes ends. One billed by the hour is reserved for that thread and paid for until it ends. With [**Create without asking**](#start-new-threads-in-a-sandbox) on, other threads can work in it too. Otherwise, and for other folders or skills, give access yourself. Folders must be below `/home/t3-job`.

If Docker Sandboxes can open a browser on the host, T3 Code creates nothing. Run this on that machine, then try again:

```bash
sbx settings set browser.enabled false
```

What a sandbox may reach on your computer and local network is decided by your Docker Sandboxes network policy, not by T3 Code. T3 Code creates sandboxes without any MCP server. If you load one yourself with `sbx mcp load`, jobs in that sandbox can use its tools, and a local one runs on your computer, outside the sandbox.

## Start new threads in a sandbox

Save a price for a kind of sandbox, then turn on **Create without asking** for its provider in **Settings → Environments → Sandboxes**. Three things change for every thread with full access on this T3 Code server:

- **New threads start in a sandbox of their own**, with 2 CPU and 4 GB of memory, for up to 4 hours. The sandbox starts from the branch you pick. If you pick the branch that is checked out and it has uncommitted changes, the message box says how many and lets you take them along. Some stay on your machine: new files over 32 MB, files named as if they hold credentials, hard links, links that lead out of the project, and Git repositories inside it. The thread details name them. Choose **Current checkout** or **New worktree** in the message box to start a thread on the machine instead. If a thread can't have a sandbox, the message box says why before you send.
- **Threads your agents, schedules, and `t3 thread start` start get a sandbox too**, unless they name a machine: then they run there from the start. If one can't have a sandbox, it runs on the machine and the result says why. From a sandbox, only the agent of a thread of your own with full access can start one on a machine. Any other needs your access there first.
- **Threads can create more sandboxes** at your saved prices and work in them, and so can the threads they start.

Your spending cap and other limits still apply. The settings show what is in use now and how many more sandboxes fit. When a new sandbox doesn't fit, T3 Code first stops sandboxes it started that have been quiet for 5 minutes, the longest first. Their threads go on in a new sandbox with their files. To let threads create sandboxes but start on the machine, turn off **Start new threads in a sandbox**.

These still run on the machine: threads without a first message, threads that continue in a folder you name, workflow steps, and work a linked machine sends here. A scheduled task saved before you turned this on also stays where it ran, until you choose a sandbox for it. If a scheduled run can't get its sandbox, that run fails with the reason and isn't repeated.

Threads in a [project with several repositories](./multi-repo-projects.md) stay on the machine too, because a sandbox gets only one repository. To use a sandbox there, list the repositories inside the project folder under `ignoreRepositories` in its `t3.json`, and remove repositories you added in **Settings → Projects → Repositories**. T3 Code then leaves them out of the project everywhere, not only in sandboxes.

An agent on the machine can give a child its own copy of the project. That copy is then in a sandbox, and when the child is done, T3 Code puts its commits on a branch in your project and tells the agent the name.

An agent in a sandbox gives each task it hands out a sandbox of its own too, with 1 CPU and 2 GB of memory. It starts with the agent's files as they are then, uncommitted changes included. The agent brings the work back as a branch in its own sandbox and merges it there. When there is no room for another sandbox, the agent hears what is in use, and can run the task in its own sandbox instead.

If a sandbox can't be created, your message stays in the thread with the reason. Choose **Try again**, or run it on the machine. T3 Code never moves it there by itself. On the machine, messages that other agents had sent for the sandbox end as **Message not run**, except the one you choose to run there.

Forks and child threads made before you turned on **Create without asking** aren't covered: give those access yourself. Turning it off stops new sandboxes, while existing ones run until they end. It stops by itself when the spending limits end.

To stop using a provider without cutting anyone off, turn on **Empty Docker Sandboxes** or **Empty Boat** in the same settings. It takes no new sandboxes or threads, and T3 Code saves and stops each quiet sandbox there once its threads can go on at another provider. The others run until their time is up. **Machines** shows them all as **Emptying**. While no other provider may create without asking, new threads start on the machine, and the message box says why.

## When a sandbox ends

A sandbox has a time limit. T3 Code also stops one when nobody has used it for 60 minutes, if it is billed by the hour or T3 Code started it for a thread by itself. One for a task that an agent in a sandbox handed out stops 5 minutes after the task is done, and so does one T3 Code started whose thread returned to your machine. One that T3 Code started stops at once when its thread [switches to your machine](#work-on-your-machine-for-a-while). A sandbox whose threads are all settled stops too. The files, commits, local branches, and stashes are saved first. If they can't all be saved, the sandbox runs on until its time is up. In the last 15 minutes, the cube in the thread's header shows the time left.

If T3 Code or an agent made the sandbox, your next message starts a new one with the saved files, and the agent goes on there. The line above the message box says so, with the time of the files if later changes were lost, or what's in the way of a new one. If nothing was saved, the new sandbox starts from the commits you brought out, or else from where the thread began. If you made the sandbox yourself, choose **Start again** above the message box, and your next message does the same. Or choose [another sandbox or your machine](#move-or-go-back).

If the sandbox ends while the agent works, the agent in one of your own threads with full access goes on by itself, wherever your next message would. It hears when the files were last saved, ends its turn, and continues in a new sandbox. Until that starts you can cancel its message. It stops and tells you instead if someone stopped the sandbox, or if two sandboxes in a row were lost within an hour and T3 Code can't tell why. A subagent tells the thread that gave it the task.

## Move a thread into a sandbox

1. Open **Sandbox…** from the thread's menu or the command palette.
2. Pick a running sandbox the thread has access to. One that is billed by the hour asks you to reserve it first and shows the price. One that T3 Code made for another thread needs no reservation, and this thread gets a folder of its own there.
3. Choose the files to start from, then choose **Use this sandbox**. A thread's first sandbox starts from the project's current commit. Uncommitted changes don't come along, so commit what the agent needs first.

A cube in the header shows that the thread is in a sandbox, and the thread details show its provider, machine, folders, the time left, when its files were last saved, and the threads that share it. Select the cube to change anything. Phones and tablets show the sandbox above the composer, where you can also cancel or retry a move, start again after a sandbox ended, and [switch to your machine and back](#work-on-your-machine-for-a-while). Change anything else on the web or desktop.

After a restart or a dropped connection, T3 Code reconnects to a sandbox that still runs, and a message you send meanwhile waits a moment for it. A sandbox that stopped doesn't come back itself, but the thread can go on in a new one with its saved files: see [When a sandbox ends](#when-a-sandbox-ends).

Pages the agent serves on `localhost` in the sandbox open in the [built-in browser](./browser.md) of the desktop and mobile apps. When the agent restarts its server, open the page in a new tab.

## Let agents move themselves

With **Create without asking** on, tell the agent in any of your own threads with full access to do its work in a sandbox. T3 Code creates one within your spending limits, and the agent goes on there by itself once its turn ends. Until then you can cancel. An agent can also choose this by itself when much work is left that doesn't need your machine.

- **The sandbox starts from the commit the thread's folder is on.** Nothing can be fetched there, so the agent hears how far that commit is behind the branch it follows, and can start from a newer one, such as `origin/main`. You can name the branch in your message.
- **Uncommitted changes come along from a worktree of the thread's own,** and stay there too. In the project's folder they can be yours, so they stay there and the agent hears which ones. Files over 32 MB, files named as if they hold credentials, and files Git ignores stay on your machine either way.
- **Commits come back on a new branch.** If the thread's worktree already has an open pull request, commits made in the sandbox don't go to it.
- **If no sandbox can start,** the thread stays on your machine. The agent goes on there if the sandbox was its own choice, and tells you why if you asked for one. If the sandbox fails to start after the turn ended, the thread goes on on your machine too, and the line above the message box says why.

When its work is done and nothing waits for you, an agent in a sandbox can settle its own thread, so that the sandbox can stop. To bring a thread back, select the cube in its header, or let it [go to your machine](#work-on-your-machine-for-a-while).

To move into a sandbox that runs already, name it in your message, or [move the thread yourself](#move-a-thread-into-a-sandbox).

## Work on your machine for a while

Some work needs what only your machine has: a login, a tool, Docker, or a device. The agent of a thread with full access can take its whole thread there by itself. It finishes the task there, and goes back to a sandbox only when much work is left that doesn't need your machine. Name the machine in your message to have it do so, or tell it to stay in its sandbox. It can go to the machine that runs T3 Code, and to a [linked one](./remote-access.md#link-another-environment) whose link gives full access.

You can do the same: open **Sandbox…** and choose **Switch to** your machine, or use the button above the composer on phones and tablets.

- **It takes effect with the next message**, never in the middle of a turn. When the agent asked for it, T3 Code goes on by itself. Until then you can cancel, and the message the agent had left for itself goes too.
- **The sandbox is saved first.** Its commits come to a branch in your project. Files in no commit stay in the save, except files Git ignores and files that hold credentials, which are lost when the sandbox stops. If something can't be saved, the thread stays in its sandbox and says why. If the sandbox has already ended, its last save counts: T3 Code says how old that is and what it left out before you switch.
- **A sandbox that T3 Code started stops after the switch.** One that you or an agent made, or that you reserved, runs on until its time is up or nobody uses it.
- **On the machine, the agent works in the thread's own worktree,** if it has one. If new threads of the project start in a worktree, it gets a new one with the commits from the sandbox, or from the commit the thread started with, whatever your project's folder has checked out. If that worktree can't be made, try again or go back to a sandbox. Otherwise it starts in the project's folder, and moves to a worktree before it changes files, unless you want the work in that folder. Your own uncommitted changes stay as they are. The header and the line above the message box name the machine for as long as it works there, and the conversation shows each switch.
- **Back to a sandbox** ends it with one click. It needs [**Create without asking**](#start-new-threads-in-a-sandbox). While that is off, there is no way back, and you see that before you switch. An agent then switches only once its work is committed and its commits are in your project, and also when your limits have ended or are used up. Stashes and other branches stay in the saved sandbox. The new sandbox starts with the files of the last one and the commits made on the machine. Changes the agent didn't commit there stay in the folder it used.
- **Subagents at work in the same files hold the switch,** both ways, because what they change afterwards doesn't come along. The agent waits for them or cancels them. You can choose **Switch anyway**.

Threads that this one started earlier stay where they are, and subagents it starts after the switch work where it does. Threads that others started for it, and threads without full access, can't switch by themselves, but you can switch them.

When a thread goes on to a linked machine, only its commits come along. If its sandbox has files in no commit, or ended with work that was never saved, it stops on this machine and tells you. To bring it back, [continue it here](./remote-access.md#continue-a-thread-on-another-machine) from there.

## What is different in a sandbox

- **Your machine's copy stays as it was.** The Files and Changes panels say so and show that copy only when you open it. To get the agent's work, [bring its commits out](#bring-commits-out). **Open in** is hidden until the thread returns. A link to a text file the agent made in the sandbox opens it from there on the web and desktop, read-only.
- **No system packages.** Commands run without `sudo` or Docker, so install tools inside the project or your home folder there.
- **No built-in browser on the web.** While a thread is in a sandbox, its browser works only in the desktop and mobile apps. Moving a thread into a sandbox closes the browser tabs it has open on the T3 Code server.
- **A restart of T3 Code ends running commands.** So does a lost connection. Files and commits stay, but commands, dev servers, and terminals in the sandbox end. The agent hears about it with your next message and can start them again. Docker Sandboxes also stops a sandbox about 30 seconds after T3 Code quits.
- **No rewind.** A thread in a sandbox can't go back to an earlier message.

## Snapshots

T3 Code saves a snapshot of the sandbox's files after each turn that changed something, and again in the last minutes before a sandbox ends. A snapshot is what lets a thread go on in another sandbox after its own has ended. If one can't be saved, the thread keeps its last good one.

Files that hold credentials, such as `.env`, never leave the sandbox, and T3 Code lists the ones that stay behind. Files Git ignores aren't saved either.

Some files are left out, and everything else is saved without them. The thread details list them under the time of the last save:

- New files over 32 MB, files with a second name on the disk (hard links), and files named as if they hold credentials. Choose **Save too…** to have them saved. A large file is then also saved when it changes later, any other only as it is now. You can also have the agent commit a large file, since files in Git are saved whatever their size.
- Links that lead out of the project, and Git repositories inside it. These can't be saved.

If the sandbox ends before that, these files are lost.

Nothing can be saved while Git has unresolved conflicts, while the project has a submodule with content, or once more than 2 GB has changed. The thread then says why, and since when nothing has been saved.

## See what a run did

Select the cube under an agent's reply to see that run: how long it took, where it ran, which files, instructions and skills it had, what it was allowed to do, what it started, and what the sandbox cost. A run that failed or was stopped has a cube too. On the web and desktop, **Save** next to **Agent's log** downloads everything the agent read and wrote. You need permission to operate the thread, so people with a guest link don't see any of this.

**Run again in a new sandbox…** opens a new thread with the same message, model, files and skills. Change what you like, then send it. The first thread stays as it is. Attachments don't come along, so add them again. Phones and tablets show the details only.

T3 Code keeps the files of an ended run for 14 days, and its log until you delete the thread. When files and logs reach 5 GB together, the oldest files go first, and logs only when no files are left. Without its files you can't run it again, but its other details stay.

## Bring commits out

A sandbox isn't signed in to your Git server. T3 Code takes the commits out and pushes them from your machine, to a branch of the thread's own whose name starts with `t3/`. Ask the agent to push its work and open a pull request, or push it yourself on the web or desktop:

1. In the thread details, choose **Push … commits…**. The dialog lists the commits and the uncommitted files. To take those along too, enter a message once no turn is running, and they are committed in the sandbox first. You can also ask the agent to commit them.
2. Choose **Push to …**, or **Bring to** your machine to only make the branch there. Your checkout doesn't change.

T3 Code only adds commits to that branch. If the agent rewrote commits that were already brought, or the branch is checked out somewhere, the commits go to a new branch beside it. Git hooks on your machine don't run. The agent can open and update a pull request from that branch, but can't merge it.

All commits stay behind if one of them holds a file such as `.env`, a changed submodule, or a new Git LFS file. The dialog names the file and can ask the agent to take it out. At most 100 commits go at once.

If the sandbox has ended, you can still bring the commits from its last snapshot.

## Move or go back

- **Move to another sandbox** takes the thread's work along while its sandbox still runs. Pick a running sandbox, or, as an administrator with **Create without asking** on, a new one. A running one billed by the hour asks you to reserve it first, and it needs as many folders as this one. T3 Code waits until no turn is running, saves the files, makes the new sandbox, and changes over. Commands, dev servers, and terminals that the thread and its subagents have in the old sandbox end. A fork that works in the same folder stays there, and what it runs goes on. If that keeps changing files, the move can fail until you stop it. The line above the message box shows how far the move is and lets you cancel it. If a step fails, the thread stays where it is, and you can try again.
- **When the old sandbox has ended or doesn't answer**, a move continues from its last snapshot. Changes made after that are lost.
- **What stays behind:** files Git ignores, files that hold credentials, files a snapshot leaves out, which the dialog lists before you move, tags, and commits on no branch. The old sandbox stops after the move unless another thread works there, so copy what you need first. The current branch comes along with its last 100 commits, and so do the stashes and local branches that have commits of their own, up to 50 in all, 200 commits, and 32 MB. If they don't fit, the thread isn't moved while its sandbox runs. Have the agent merge or delete some first.
- **Return to** your machine takes the work along. The commits come to the thread's own worktree, or to a new worktree if it has none, so your checkout doesn't change. Uncommitted files come along too and stay uncommitted, unless you turn that off. You can return once no turn is running, in this thread or in a subagent that works in the same files. Before you return, T3 Code names the files that stay in the sandbox. Uncommitted files that the thread took along are replaced there by its version if you haven't changed them since, and the dialog says how many. T3 Code changes nothing in the thread's worktree and offers a new one instead if files you changed there are in the way, which it lists, if it is on another branch than when the thread left, if a merge, rebase, or similar isn't finished there, or if another thread is working in it. If the work can't come along, for example because commits [can't be brought out](#bring-commits-out) or the sandbox can't be saved, you can have the agent fix that first or return without the work. The dialog says how many commits and files you would lose. If nothing changed in the sandbox, the thread goes on with the files on your machine. Messages that other agents had queued for it end as **Message not run**. Send one yourself if the agent should do it on your machine. If the thread created a sandbox billed by the hour, that sandbox stays reserved for it. Any other reservation is given up, and what a sandbox billed by the hour cost isn't refunded. **Continue on another machine**, **Move to project** and **Turn into project** use the files on your machine, so they wait until the thread has returned.

Files that Git ignores, that hold credentials, or that a snapshot leaves out don't come along, and neither do other branches and stashes. If you need them, copy the folder before you return, while the sandbox still runs, on the machine that runs it. This works with Docker Sandboxes, and **Manage** in the thread details shows the sandbox's full name and folders:

```bash
sbx cp <name>:/home/t3-job/project ./from-sandbox
```

Stop anything still running in the sandbox before you return.

## What a thread may do

Under **Access** you choose what each thread may use and until when, and can revoke it at any time. Revoking also stops everything still running with that access, including in threads this one started. A job counts as running until the sandbox confirms that it ended.

A thread with full access [goes to the machine itself](#work-on-your-machine-for-a-while) when its work needs it. A request for access to a machine appears in the thread with the reason, the time, and whether it wants to read folders or run commands. An administrator can allow it for that long, 1 hour unless the agent asks for another time. The agent's own work stays in the sandbox, and only the calls it makes to the machine run there. End it early under **Access**.

A thread can also get access to a machine itself, this one or a linked one, without a sandbox. Reading and changing files there is limited to the folders you list and runs no commands. **Run commands** is different: commands run as the user T3 Code runs as and can reach everything that user can, whatever folders you list. If a command there leaves a background program that T3 Code can't find, the command still ends, and its output says that something may still be running. Threads started by a thread with full access get the same access.

## Watch use and cost

**Machines** lists every sandbox with the machines: its load, the threads in it, running jobs, and when it last responded. This includes idle sandboxes and ones that stopped responding. Everyone who can work in threads there sees them. Select one to see all of its threads.

Administrators also see prices, limits, and reservations, and can choose **Stop sandbox** to end a sandbox for all of its threads. Their files are saved first, which can take 10 minutes for a large project. If something can't be saved, the sandbox isn't stopped, and you see which threads would lose work and since when. Try again, or choose **Stop without saving**.

Threads in the same sandbox share it. A command can use all of it, except what another thread has reserved.

A thread that joins another's sandbox gets a folder of its own there, with its own project, and only that folder is saved for it. Commands can still read and change the other threads' files and stop what they run. Put work that must stay apart in separate sandboxes.

A reservation counts toward the spending cap until you release it or it runs out. Settling a thread, or returning it to your machine, releases what it no longer uses, and a job that is still running counts until it ends.

A thread that created a sandbox billed by the hour keeps it reserved, even when you settle or return the thread. The reservation lasts until the sandbox ends, you delete the thread, or you release it: right-click the thread, choose **Sandbox…**, then **Release**. While another thread works in the sandbox, you can't release it, and deleting the first thread leaves it reserved. Releasing it lets other threads use the sandbox. It was paid for when it was created, so that returns no money.

## If something doesn't work

- **One of these folders can't be used**: choose folders below `/home/t3-job`.
- **No running sandbox has room**: stop work in one, or create another. Or raise the limits in **Settings → Environments → Sandboxes**: they count all sandboxes together.
- **The sandbox can't be reached**: nothing runs on your machine in its place. Try again when the sandbox is back, move the thread to another one, or return to your machine.
