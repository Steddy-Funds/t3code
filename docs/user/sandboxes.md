# Sandboxes

Let a thread work in a sandbox instead of on your machine. The agent's commands, its file changes, and the thread's terminals run in the sandbox, while the conversation stays in T3 Code. Once you let T3 Code [create sandboxes without asking](#start-new-threads-in-a-sandbox), new threads start in one. Until then, you choose it thread by thread.

Codex and Claude threads can run in a sandbox. Sandboxes come from [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) or Boat, and the provider's CLI must be installed on the machine that runs T3 Code. Codex must be version 0.179.0 or later. A sandbox thread calls the same model endpoint as the provider's other threads, and it follows your own `AGENTS.md` or `CLAUDE.md` for every project as well as the project's. The MCP servers and hooks in your Codex and Claude settings don't apply to it.

## Set up a sandbox

You need administrator access to the environment for this part. The desktop app has it for the server it runs itself. In any other browser or app, get it once with the pairing link that T3 Code prints when it starts:

1. On the machine that runs T3 Code, stop it. If it runs as a [background service](./background-service.md), run `t3 service uninstall`, which keeps your threads and settings.
2. Run `t3 serve` in a terminal, with the same `--lan`, `--host`, or `--port` you normally use. Values in `service.env` don't apply here.
3. Open the pairing link it prints within 5 minutes, in the browser or app you want to use. If that one is already paired, the link replaces its access.
4. If you use the background service, press Ctrl+C and run `t3 service install`. Your administrator access stays.

Links from `t3 pair` or **Settings → Sharing & access** don't give administrator access, and neither does T3 Connect.

With administrator access:

1. In **Settings → Compute**, choose **Add provider**. Docker Sandboxes is free and needs no account. For Boat, paste an API key, or use the account its CLI is signed in to on that machine. T3 Code tries the account before it adds the provider. You can add several Boat accounts, each with its own name, sizes and spending limit.
2. Right-click a thread and choose **Sandbox…**, then **Create a sandbox…**. The first time, give the thread access to create that kind of sandbox. You see the most it can cost before you confirm.
3. The thread that creates a sandbox can work in a folder of its own there until its access to create sandboxes ends. One billed by the hour is reserved for that thread and paid for until it ends. With [**Create without asking**](#start-new-threads-in-a-sandbox) on, other threads can work in it too. Otherwise, and for other folders or skills, give access yourself. Folders must then be below `/home/t3-job`, where threads aren't [kept apart](#threads-that-share-a-sandbox).

The first provider also sets limits for everything on that machine: $10 for 30 days, 8 CPU, 16 GB of memory and 80 GB of disk in use together, and 7 days for one sandbox. Change them on the same page. Prices come from the provider.

A Boat key is kept on the machine that runs T3 Code and isn't shown again. When it expires, the provider's row says **Key expired or revoked**. Choose **Replace key** there.

If Docker Sandboxes can open a browser on the host, T3 Code creates nothing. Run this on that machine, then choose **Check again**:

```bash
sbx settings set browser.enabled false
```

What a sandbox may reach on your computer and local network is decided by your Docker Sandboxes network policy, not by T3 Code. T3 Code creates sandboxes without any MCP server. If you load one yourself with `sbx mcp load`, jobs in that sandbox can use its tools, and a local one runs on your computer, outside the sandbox.

## Start new threads in a sandbox

A provider you add has **Create without asking** on, unless you turn it off. While it is on, three things change for every thread with full access on this T3 Code server:

- **New threads start in a sandbox.** If one with room already runs for the same project, the thread [joins it](#threads-that-share-a-sandbox). Otherwise T3 Code makes [one with room for others](#threads-that-share-a-sandbox), for 4 hours at first and [longer while it is in use](#when-a-sandbox-ends). The thread's files start from the branch you pick, without your uncommitted changes. Choose **Current checkout** or **New worktree** in the message box to start a thread on the machine instead. If a thread can't have a sandbox, the message box says why before you send.
- **Threads your agents, schedules, and `t3 thread start` start get a sandbox too**, unless they ask for the machine. If one can't have a sandbox, it runs on the machine and the result says why. An agent that works in a sandbox itself can't start one on the machine unless you gave it access there.
- **Threads can create more sandboxes** in the sizes you chose for the provider and work in them, and so can the threads they start.

With more than one provider, new sandboxes come from the first in the list that has room. Drag to change the order, or choose **Cheapest first** or **Most room first**.

Your spending cap and other limits still apply. The settings show what is in use now. When a new sandbox doesn't fit, T3 Code first stops sandboxes it started that have been quiet for 5 minutes, the longest first. Their threads go on in a new sandbox with their files. To let threads create sandboxes but start on the machine, turn off **Start new threads in a sandbox**.

These still run on the machine: threads without a first message, threads that continue in a folder you name, workflow steps, and work a linked machine sends here. A scheduled task saved before you turned this on also stays where it ran, until you choose a sandbox for it. If a scheduled run can't get its sandbox, that run fails with the reason and isn't repeated.

Threads in a [project with several repositories](./multi-repo-projects.md) stay on the machine too, because a sandbox gets only one repository. To use a sandbox there, list the repositories inside the project folder under `ignoreRepositories` in its `t3.json`, and remove repositories you added in **Settings → Projects → Repositories**. T3 Code then leaves them out of the project everywhere, not only in sandboxes.

An agent on the machine can give a child its own copy of the project. That copy is then in a sandbox, and when the child is done, T3 Code puts its commits on a branch in your project and tells the agent the name.

An agent in a sandbox gives each task it hands out files of its own too: in the agent's own sandbox if it has room, else in another one with room or a new one. They start as the agent's files are then, uncommitted changes included. The agent brings the work back as a branch and merges it. When no sandbox has room and none can be made, the agent hears what is in use, and can run the task in its own folder instead.

If a sandbox can't be created, your message stays in the thread with the reason. Choose **Try again**, or run it on the machine. T3 Code never moves it there by itself. On the machine, messages that other agents had sent for the sandbox end as **Message not run**, except the one you choose to run there.

Forks and child threads made before you turned on **Create without asking** aren't covered: give those access yourself. Turning it off stops new sandboxes, while existing ones run until they end. It stops by itself when the spending limits end.

To stop using a provider without cutting anyone off, turn it off in **Settings → Compute**. It takes no new sandboxes, and those that run go on until they end. **Remove…** takes it off the list and deletes its API key. If sandboxes still run there, T3 Code saves their files and stops them first. With every provider off, new threads start on the machine.

## Threads that share a sandbox

T3 Code starts a sandbox with 4 CPU and 8 GB of memory. With Docker Sandboxes that is room for four threads that work at the same time. Boat takes about 1.5 GB for itself, which leaves room for three. A thread that waits for you counts as a quarter, and a finished task doesn't count, so ten threads usually need one or two sandboxes.

When your limits don't allow that size, the sandbox is smaller, down to what one thread needs. It has 2 CPU and 4 GB when the larger one would leave less than that for another sandbox, so limits of 4 CPU and 8 GB hold two projects. On Boat, 4 CPU and 8 GB is the kind `default`, which costs twice as much an hour as `small`. T3 Code uses `small`, with 2 CPU and 4 GB for one thread, when `default` is off in the settings or doesn't fit your limits. A sandbox an agent creates itself also has 2 CPU and 4 GB, because T3 Code sends no other thread there.

A new thread joins a running sandbox when T3 Code started that one for the same project, it lasts at least another hour, and 1 CPU, 2 GB of memory, and disk for the project's copy plus 3 GB are free. For CPU and memory, the average of the last 5 minutes counts, so a short install doesn't send the next thread elsewhere. T3 Code fills the fullest one first, so that few run. When one is full, agents see why.

Each thread has its own account in the sandbox, with its own home folder, project, and temporary files. Its commands can't read or change another thread's files, or stop what it runs. Only its own files are saved for it, and Git, terminals, and snapshots work as in a sandbox of its own. A subagent that works in its parent's folder uses its parent's account.

Some things are shared:

- **CPU, memory, disk, and network.** A command can use all that is free, except what another thread has reserved, so a heavy one slows the others down. All commands together get the sandbox's memory without the part it needs itself: about 3.1 of 4 GB with Docker Sandboxes, 2.3 of 4 GB in Boat's `small`, and up to 6.2 of 8 GB in its `default`. When they reach that limit, the largest one is ended, which can be another thread's.
- **Ports.** When two dev servers want the same port, the second one can't start there. The agent picks another. Commands of one thread can reach a server that another one runs.
- **What runs.** Commands can list the other threads' processes with their command lines, and see the sandbox's load.

Put code you don't trust in a sandbox without other threads: ask the agent for a new one. T3 Code sends no other thread there, but you or an agent can still choose it for one.

Sandboxes made before this version, and folders you give access to yourself, work as before: commands there can read and change the files of every thread in them.

## A second sandbox for heavy work

When a job needs more CPU or memory than is free in a thread's sandbox, such as a full test suite or a large build, its agent can run it in a second one and go on working in the first. You can also ask for that. T3 Code sends the job to the running sandbox with the most room. If none has room and **Create without asking** is on, it starts a new one within your limits. The line above the message box then names the second sandbox and what it costs an hour. If no sandbox can take the job, the agent runs it where it is or tells you what is in the way.

Later jobs go to the same sandbox, so only files that changed are sent. Files that Git ignores, such as `node_modules`, don't go along, and each job installs what it needs. Subagents work there too when the first sandbox is full. The second one [ends like any other](#when-a-sandbox-ends).

T3 Code saves the files a job changed within a minute of its end, and the agent brings them back as a branch. If the thread moves, returns to your machine, or loses a sandbox before that, the agent is told which jobs still have files to bring and which files are gone. T3 Code keeps those of the last few jobs for up to 7 days. An agent can bring them only while its thread is in a sandbox.

## When a sandbox ends

A sandbox has a time limit. One that T3 Code started gets more time while it is in use, an hour at a time, until 7 days after its start or the longest time you allow in **Settings → Compute**. Each hour counts toward your spending cap before it is added. A sandbox is in use while an agent works, a command or terminal runs, or someone has a page from it open. A dev server alone doesn't count.

T3 Code also stops a sandbox when nobody has used it for 60 minutes, if it is billed by the hour or T3 Code started it for a thread by itself. A sandbox whose threads are all settled gets no more time and stops after 20 minutes, unless a thread comes back to it. A command that still runs then can finish in the time that is left. One that only a task and its subagents used stops 5 minutes after they are done. The files, commits, local branches, and stashes are saved first. If they can't all be saved, the sandbox runs on until its time is up.

While other threads keep a sandbox running, T3 Code makes room on its disk. 5 minutes after a task and its subagents are done, T3 Code saves the task's project folder and deletes it from the sandbox, with what Git ignores, such as `node_modules`. The task then shows **Cleared**, and your next message to it goes on from the saved files.

A folder with anything that is neither in the snapshot nor ignored by Git stays until the sandbox ends: a file that was [too large to save or held back for its name](#snapshots), such as a new `.env` that Git doesn't ignore, or a tag, a hook, or a remote the agent added. What the agent wrote outside the project folder stays too, except for package caches.

In the last 15 minutes, the cube in the thread's header shows the time left. When a sandbox in use can't get more time, for example because the spending cap is reached, the cube shows it in the last hour, and why. Raise the cap or the time limit before it ends, and the sandbox runs on. A command that already runs keeps the end it started with, and later ones can run longer.

If T3 Code or an agent made the sandbox, your next message starts a new one with the saved files, and the agent goes on there. The line above the message box says so, with the time of the files if later changes were lost, or what's in the way of a new one. If nothing was saved, the new sandbox starts from the commits you brought out, or else from where the thread began. If you made the sandbox yourself, you choose what comes next: [another sandbox or your machine](#move-or-go-back).

## Move a thread into a sandbox

1. Open **Sandbox…** from the thread's menu or the command palette.
2. Pick a running sandbox the thread has access to. One that is billed by the hour asks you to reserve it first and shows the price. One that T3 Code made for another thread needs no reservation, and this thread gets a folder of its own there.
3. Choose the files to start from, then choose **Use this sandbox**. A thread's first sandbox starts from the project's current commit. Uncommitted changes don't come along, so commit what the agent needs first.

A cube in the header shows that the thread is in a sandbox, and the thread details show its provider, machine, folders, the time left, when its files were last saved, and the threads that share it. Select the cube to change anything. Phones and tablets show the sandbox above the composer, where you can also cancel or retry a move. Change anything else on the web or desktop.

After a restart or a dropped connection, T3 Code reconnects to a sandbox that still runs, and a message you send meanwhile waits a moment for it. A sandbox that stopped isn't started again: see [When a sandbox ends](#when-a-sandbox-ends).

Pages the agent serves on `localhost` in the sandbox open in the [built-in browser](./browser.md) of the desktop and mobile apps. When the agent restarts its server, open the page in a new tab.

## Let agents move themselves

With **Create without asking** on, tell the agent in any thread with full access to do its work in a sandbox. It joins one that runs already and has room, in a folder of its own, or creates one within your spending limits. Then it goes on with the task there. Ask for a new sandbox if you don't want it to join one. It starts from the project's current commit, so have it commit what it needs first.

If the move fails, the thread stays on your machine and the agent tells you why. To bring a thread back, select the cube in its header.

## What is different in a sandbox

- **Your machine's copy stays as it was.** The **Files** and **Changes** panels show the thread's own files instead, read-only: those in the sandbox while it runs, and those of the last save once it has ended or doesn't answer, with the time. **Changes** compares them with the commit the thread began at. Files that are left out of the last save can't be compared then, and **Changes** says so. Files that hold credentials are never shown. Both panels also open your machine's copy. To get the agent's work, [bring its commits out](#bring-commits-out). **Open in** is hidden until the thread returns. A link to a text file the agent made in the sandbox opens it from there on the web and desktop, read-only.
- **No system packages.** Commands run without `sudo` or Docker, so install tools inside the project or your home folder there.
- **No built-in browser on the web.** While a thread is in a sandbox, its browser works only in the desktop and mobile apps. Moving a thread into a sandbox closes the browser tabs it has open on the T3 Code server.
- **A restart of T3 Code ends running commands.** So does a lost connection. Files and commits stay, but commands, dev servers, and terminals in the sandbox end. The agent hears about it with your next message and can start them again. Docker Sandboxes also stops a sandbox about 30 seconds after T3 Code quits.
- **No rewind.** A thread in a sandbox can't go back to an earlier message.

## Snapshots

T3 Code saves a snapshot of the sandbox's files after each turn that changed something, and again in the last minutes before a sandbox ends. A snapshot is what lets a thread go on in another sandbox after its own has ended. If one can't be saved, the thread keeps its last good one.

To see which files the last save has, open the thread's sandbox details and select **Files saved**, or **Saved files** in the mobile apps.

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

1. In the thread details, choose **Push … commits…**. The dialog lists the commits and says how many uncommitted files stay behind.
2. Choose **Push to …**, or **Bring to** your machine to only make the branch there. Your checkout doesn't change.

T3 Code only adds commits to that branch. If the agent rewrote commits that were already brought, or the branch is checked out somewhere, the commits go to a new branch beside it. Git hooks on your machine don't run. The agent can open and update a pull request from that branch, but can't merge it.

All commits stay behind if one of them holds a file such as `.env`, a changed submodule, or a new Git LFS file. The dialog names the file and can ask the agent to take it out. At most 100 commits go at once.

If the sandbox has ended, you can still bring the commits from its last snapshot.

## Move or go back

- **Move to another sandbox** takes the thread's work along while its sandbox still runs. Pick a running sandbox, or, as an administrator with **Create without asking** on, a new one. A running one billed by the hour asks you to reserve it first, and it needs as many folders as this one. T3 Code waits until no turn is running, saves the files, makes the new sandbox, and changes over. Commands, dev servers, and terminals that the thread and its subagents have in the old sandbox end. A fork that works in the same folder stays there, and what it runs goes on. If that keeps changing files, the move can fail until you stop it. The line above the message box shows how far the move is and lets you cancel it. If a step fails, the thread stays where it is, and you can try again.
- **When the old sandbox has ended or doesn't answer**, a move continues from its last snapshot. Changes made after that are lost.
- **What stays behind:** files Git ignores, files that hold credentials, files a snapshot leaves out, which the dialog lists before you move, tags, and commits on no branch. The old sandbox stops after the move. If another thread works there, only this thread's home folder in it is emptied. Copy what you need first. The current branch comes along with its last 100 commits, and so do the stashes and local branches that have commits of their own, up to 50 in all, 200 commits, and 32 MB. If they don't fit, the thread isn't moved while its sandbox runs. Have the agent merge or delete some first.
- **Return to** your machine continues with the files there. Files changed in the sandbox stay in the sandbox. Messages that other agents had queued for it end as **Message not run**. Send one yourself if the agent should do it on your machine. If the thread created a sandbox billed by the hour, that sandbox stays reserved for it. Any other reservation is given up, and what a sandbox billed by the hour cost isn't refunded. **Continue on another machine**, **Move to project** and **Turn into project** use the files on your machine, so they wait until the thread has returned.

Bring over what you want to keep before you return. Commits can [go to a branch](#bring-commits-out). For anything else, copy the folder while the sandbox still runs, on the machine that runs it. This works with Docker Sandboxes, and **Manage** in the thread details shows the sandbox's full name and the thread's folder:

```bash
sbx cp <name>:<folder> ./from-sandbox
```

Stop anything still running in the sandbox before you return.

## What a thread may do

Under **Access** you choose what each thread may use and until when, and can revoke it at any time. Revoking also stops everything still running with that access, including in threads this one started. A job counts as running until the sandbox confirms that it ended.

When an agent in a sandbox needs something only a machine has, such as a tool, a login or a file, it can ask for that machine. The request appears in the thread with the reason, the time, and whether it wants to read folders or run commands. An administrator can allow it for that long, 1 hour unless the agent asks for another time. The agent's own work stays in the sandbox, and only the calls it makes to the machine run there. End it early under **Access**.

A thread can also get access to a machine itself, this one or a linked one, without a sandbox. Reading and changing files there is limited to the folders you list and runs no commands. **Run commands** is different: commands run as the user T3 Code runs as and can reach everything that user can, whatever folders you list. If a command there leaves a background program that T3 Code can't find, the command still ends, and its output says that something may still be running. Threads started by a thread with full access get the same access.

## Watch use and cost

**Machines** lists every sandbox with the machines: its load, the threads in it, running jobs, and when it last responded. This includes idle sandboxes and ones that stopped responding. Everyone who can work in threads there sees them. Select one to see all of its threads.

Administrators also see prices, limits, and reservations, and can choose **Stop sandbox** to end a sandbox for all of its threads. Their files are saved first, which can take 10 minutes for a large project. If something can't be saved, the sandbox isn't stopped, and you see which threads would lose work and since when. Try again, or choose **Stop without saving**.

A reservation counts toward the spending cap until you release it or it runs out. Settling a thread, or returning it to your machine, releases what it no longer uses, and a job that is still running counts until it ends.

A thread that created a sandbox billed by the hour keeps it reserved, even when you settle or return the thread. The reservation lasts until the sandbox ends, you delete the thread, or you release it: right-click the thread, choose **Sandbox…**, then **Release**. While another thread works in the sandbox, you can't release it, and deleting the first thread leaves it reserved. Releasing it lets other threads use the sandbox. Its time was paid for in advance, so that returns no money.

## If something doesn't work

- **One of these folders can't be used**: for access you give yourself, choose folders below `/home/t3-job`.
- **No running sandbox has room**: stop work in one, or create another. Or raise the limits in **Settings → Compute**: they count all sandboxes together.
- **The sandbox can't be reached**: nothing runs on your machine in its place. Try again when the sandbox is back, move the thread to another one, or return to your machine.
