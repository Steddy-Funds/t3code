# Sandboxes

Let a thread work in a sandbox instead of on your machine. The agent's commands, its file changes, and the thread's terminals run in the sandbox, while the conversation stays in T3 Code. Once you let T3 Code [create sandboxes without asking](#start-new-threads-in-a-sandbox), new threads start in one. Until then, you choose it thread by thread.

Codex and Claude threads can run in a sandbox. Sandboxes come from [Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) or Boat. T3 Code can install Docker Sandboxes for you. For Boat, its CLI must be installed on the machine that runs T3 Code. Codex must be version 0.179.0 or later, and Claude Code 2.1.290 or later. A sandbox thread calls the same model endpoint as the provider's other threads, and it follows your own `AGENTS.md` or `CLAUDE.md` for every project as well as the project's. The MCP servers and hooks in your Codex and Claude settings don't apply to it.

## Set up a sandbox

You need administrator access to the environment for this part. The desktop app has it for the server it runs itself. In any other browser or app, get it once with the pairing link that T3 Code prints when it starts:

1. On the machine that runs T3 Code, stop it. If it runs as a [background service](./background-service.md), run `t3 service uninstall`, which keeps your threads and settings.
2. Run `t3 serve` in a terminal, with the same `--lan`, `--host`, or `--port` you normally use. Values in `service.env` don't apply here.
3. Open the pairing link it prints within 5 minutes, in the browser or app you want to use. If that one is already paired, the link replaces its access.
4. If you use the background service, press Ctrl+C and run `t3 service install`. Your administrator access stays.

Links from `t3 pair` or **Settings → Sharing & access** don't give administrator access, and neither does T3 Connect.

With administrator access:

1. In **Settings → Compute**, on a computer, phone or tablet, choose **Install and turn on**, or **Turn on** if Docker Sandboxes is already installed. It is free and needs a [Docker account](#install-docker-sandboxes). New threads then [start in a sandbox](#start-new-threads-in-a-sandbox). For anything else choose **Add provider**. For Boat, paste an API key, or use the account its CLI is signed in to on that machine. T3 Code tries the account before it adds the provider. You can add several Boat accounts, each with its own name, sizes and spending limit.
2. To put a thread you already have into a sandbox, right-click it and choose **Sandbox…**, then **Create a sandbox…**. The first time, give the thread access to create that kind of sandbox. You see the most it can cost before you confirm.
3. The thread that creates a sandbox can work in a folder of its own there until its access to create sandboxes ends. One billed by the hour is reserved for that thread until it ends. Its whole time limit is set aside from your spending limit at the start. Once it has stopped, only the time it ran counts, and the rest is free again. T3 Code stops it shortly before its time limit ends. If it still runs after that, the extra time counts too, until your spending limit is full. With [**Create without asking**](#start-new-threads-in-a-sandbox) on, other threads can work in it too, unless it has [Docker](#docker-and-larger-sandboxes). Otherwise, and for other folders or skills, give access yourself. Leave the folders empty and the thread gets one of its own, [kept apart](#threads-that-share-a-sandbox) from other threads. To let it work in another thread's folder, name that one.

The first provider also sets limits for everything on that machine: $10 for 30 days, 8 CPU, 16 GB of memory and 80 GB of disk in use together, and 7 days for one sandbox, which [stops much sooner when nobody uses it](#when-a-sandbox-ends). Change them on the same page. Prices come from the provider. For Boat, the kinds `small`, `default` and `large` are turned on.

A spending limit ends on the day you choose. Choose **every month** beside the amount and it starts again every month instead, counted from the day you save it. What is spent by then still counts in the first month. Nothing left over is carried into the next month. A sandbox that runs across the change counts in each month for its time there. A provider's own limit can have a month of its own, and otherwise starts again together with the limit for everything.

A Boat key is kept on the machine that runs T3 Code and isn't shown again. When it expires, the provider's row says **Key expired or revoked**. Choose **Replace key** there.

A Boat plan includes a number of starts a day and hours a month. The provider's row shows what is left, and when the hours will be used up if you go on as in the last 24 hours. An hour of a small sandbox counts as half an hour of the plan, and an hour of a large one as two.

When 100 starts of the day are left, T3 Code keeps them for threads you start yourself, also when the agent goes on or creates a sandbox there. Agents' tasks, threads that agents or schedules start and threads of linked machines use the next provider in your list. If none has a start, they fail with the reason, and with the time of the next start where the provider tells. Write in such a thread and it starts again, with one of the kept starts. On a plan with fewer than 200 starts a day, half of them are kept. If T3 Code can pay for more starts there, agents' tasks and the threads that agents or schedules start on this server use the kept ones too.

Once a plan has no starts left, new sandboxes there wait until it has some again. If you have money in your Boat wallet, you can let T3 Code pay for more: open the provider in **Settings → Compute** and turn on **Use extra starts that cost money**. Set the most for one start, since Boat's price rises with how many you use, and the most for a calendar month (UTC). The page shows what this month's have cost. Once less than the most for one start is left for the month, under your spending limits or in the wallet, T3 Code keeps the last starts of the day for your own threads again. It never pays for a start of a linked machine's threads, so for those the last starts are always kept. The amount is for this provider on this server: another T3 Code server with the same Boat account has an amount of its own, and so does a provider you remove and add again.

T3 Code still uses starts that a plan includes first, those of your other providers too, and stops quiet sandboxes first if there is no room. The price counts toward your spending limits with the sandbox's hours. T3 Code pays only from the wallet: if Boat would put the start on an invoice, or doesn't say what it costs, nothing starts. It never changes your billing settings at Boat. If automatic top-up is on there, Boat can charge your card to refill the wallet, which T3 Code can't see. When an included start is back within a minute, T3 Code waits for it. When something else uses the same Boat account at the same moment, it can take the last included start, and Boat then takes the price of one start from your wallet.

### Install Docker Sandboxes

T3 Code installs Docker Sandboxes on the machine it runs on, with Docker's own packages. That works on Ubuntu 24.04 or later, macOS 14 or later on Apple silicon, and Windows 11 on an Intel or AMD processor. The page says what it installs and what runs with administrator rights before you start, and the installation goes on if you leave it.

Some steps only you can do. T3 Code then stops, names the step, and goes on from there when you choose **Check again**:

- **Sign in to Docker.** Open the sign-in page and compare the code. You can do this in any browser, also when T3 Code runs on another machine. Docker may open the page on that machine too. Signing in accepts Docker's Subscription Service Agreement.
- **Enter an administrator's password** on Ubuntu, unless your user there can run `sudo` without one. T3 Code shows the command to run in a terminal on that machine.
- **Finish another installation** on Ubuntu, if one was cut short. T3 Code shows the command.
- **Correct Docker's package source** on Ubuntu, if you have one that doesn't offer `docker-sbx`. T3 Code names the file. A source that offers it is used as it is.
- **Install Homebrew** on a Mac, or **winget** on Windows, if it is missing.
- **Turn on virtualization**, if the machine has it off. Each sandbox is a virtual machine.

If a download is cut off, choose **Try again**. After an installation that failed or was cancelled, T3 Code removes a package source it added. Docker Sandboxes is added as a provider only when everything works.

Turning on Docker Sandboxes also stops sandboxes from opening pages in the browser of that machine, including those you make yourself. If you allow it again later, T3 Code creates nothing. Run this on that machine, then choose **Check again**:

```bash
sbx settings set browser.enabled false
```

What a sandbox may reach on your computer and local network is decided by your Docker Sandboxes network policy, not by T3 Code. If you have none yet, T3 Code sets Docker's `balanced` policy when it turns Docker Sandboxes on. T3 Code creates sandboxes without any MCP server. If you load one yourself with `sbx mcp load`, jobs in that sandbox can use its tools, and a local one runs on your computer, outside the sandbox.

## Use another machine's providers

A machine can use the providers of one it is [linked](./remote-access.md) to, so that keys, prices and one spending limit stay in one place. Any access level of the link is enough. The other machine never shows its keys, and each linked machine sees only its own sandboxes there. For a linked machine it uses only starts that its plans include, never extra ones that cost money.

1. On the machine whose threads need sandboxes, open **Settings → Compute**, choose **Add provider**, and pick the other machine.
2. On the other machine, an administrator allows it in **Settings → Compute**, under **Used by**. The section appears once a provider is added there, and only providers with **Create without asking** on can be used. If the first machine is to replace providers of its own, allow it first: until then that is refused and changes nothing.

If you turn that off again, no new sandboxes start. Those that run are saved and stop once their threads are quiet. When the link itself ends, they stop within a minute, without saving, and their threads go on in a new sandbox from their last save. Linking the machine again ends the old link too: save first, and allow the new link under **Used by** afterwards. If the earlier link had already ended, or T3 Code restarted right after linking, the provider also waits until you confirm under **Settings → Compute** that it is still the same machine. If a machine is not heard from for an hour, only its sandboxes without unsaved work stop.

An administrator of the other machine can stop any sandbox there, under **Machines**. Only the machine whose thread works in it can save that work, so if some isn't saved, T3 Code says whose it is and offers **Stop without saving**. That also works while your app isn't an administrator of the machine whose thread it is.

Providers of a linked machine that you turned on in an earlier version follow the same rules now: the other machine has to allow them under **Used by**, and what they spend counts under its limit. Sandboxes that already run there go on, also when you link the machine again. Sandboxes that the other machine made for its own threads are no longer listed.

**From a limit on each machine to one limit.** What a machine spent under its own limit moves along and counts under the other's. To never allow more than you do now, go one machine at a time:

1. Switch one machine: add the other machine there, and allow it on the other one. Then open its row and choose **Turn off and move** under **Replaces**. That turns off every paid provider this machine has of its own. If the other machine allowed it before, you can choose them while you add it; one you leave out goes on spending under its own machine's limit. Providers you removed are listed too while what they spent still counts, those of the other machine included. If that is refused because of the spending limit, nothing has changed: lower this machine's limit to what it has spent, raise the other's by the difference, and switch again.
2. Raise the other machine's limit by what the switched machine's limit was, less what you already added.
3. Then switch the next machine.

### Let work from a linked machine use sandboxes

Threads that a linked machine starts here follow the same switch under **Used by**. Once an administrator allows the machine, those threads and their tasks can start in a sandbox as yours do, if the link gives them **Full access**. They use only this machine's own providers, count toward your spending limit, and don't share a sandbox with other threads. The switch gives them no access to a machine.

When you turn the switch off or remove the link, no new sandbox starts, and the ones those threads have are saved and stopped as soon as nothing runs in them. Linking the machine again ends the old link too: threads from before then get no sandbox any more, new ones do once you allow the new link. To let one of those threads go on, give it access with **Sandbox…** in its menu, then choose a new sandbox for it: the one it had still stops.

## Start new threads in a sandbox

A provider you add has **Create without asking** on, unless you turn it off. While it is on, three things change for every thread in **Full access** or **Auto** on this T3 Code server:

- **New threads start in a sandbox.** If one with room already runs for the same project, a thread in **Full access** [joins it](#threads-that-share-a-sandbox). Otherwise T3 Code makes [one with room for others](#threads-that-share-a-sandbox), or of [the size the project asks for](#docker-and-larger-sandboxes), for 4 hours at first and [longer while it is in use](#when-a-sandbox-ends). The thread's files start from the branch you pick. If you pick the branch that is checked out and it has uncommitted changes, the message box says how many and lets you take them along. Some stay on your machine: new files over 32 MB, files named as if they hold credentials, hard links, links that lead out of the project, Git repositories inside it, and files that only another user can read. The sandbox's card names them. Choose **Current checkout** or **New worktree** in the message box to start a thread on the machine instead. If a thread can't have a sandbox, the message box says why before you send.
- **Threads your agents, schedules, and `t3 thread start` start get a sandbox too**, unless they name a machine: then they run there from the start. If it is known beforehand that one can't have a sandbox, it runs on the machine and the result says why. If its sandbox then can't be made, for example because no plan has a start left, its run fails with the reason. From a sandbox, only the agent of a thread of your own with full access can start one on a machine. Any other needs your access there first.
- **Threads can create more sandboxes** in the sizes you chose for the provider and work in them, and so can the threads they start.

With more than one provider, new sandboxes come from the first in the list that has room. Drag them or use the arrows to change the order, or choose **Cheapest first**, **Most room first**, or **Idle machines first**. For one thread, pick the provider in the message box, under **Sandbox**. The thread then joins only a sandbox there, and all that T3 Code makes for it are made there, also the ones it goes on in later. If that provider can't make one, the thread stops with the reason instead of going to another. **Use another provider** names the others with the most a sandbox can cost there, and the thread stays with the one you choose. After a sandbox has ended, you can also change the provider that way before the next message. A new sandbox that you make for the thread yourself changes it too, but moving into one that runs already doesn't. Forks and subagents begin with the provider of the thread they come from.

Your spending cap and other limits still apply. The settings show what is in use now. When a new sandbox doesn't fit, T3 Code first stops sandboxes it started that have been quiet for 5 minutes, the longest first. Their threads go on in a new sandbox with their files. One whose threads could get no new sandbox now is left alone, as when only the kept starts are left. To let threads create sandboxes but start on the machine, turn off **Start new threads in a sandbox**.

To decide it for one project, or for all of them, open **Settings → Threads**, pick the project or all projects at the top, and set **Start new threads** to **In a sandbox** or **On the machine**. **Server default** follows the switch above. The choice needs **Create without asking** and covers threads you, your agents and new schedules start. A place named for a thread wins. A fork goes on where the thread it continues works, and a task that an agent in a sandbox hands out gets a sandbox. In the message box, the sandbox entry says where the default comes from.

These still run on the machine: threads without a first message, threads that continue in a folder you name, workflow steps, and work a linked machine sends here unless you [allow that machine](#let-work-from-a-linked-machine-use-sandboxes). A scheduled task saved before you turned this on also stays where it ran, until you choose a sandbox for it. To let a single thread from a linked machine use sandboxes, right-click it, choose **Sandbox…**, and give it access. If a scheduled run can't get its sandbox, that run fails with the reason and isn't repeated.

Threads in a [project with several repositories](./multi-repo-projects.md) stay on the machine too, because a sandbox gets only one repository. To use a sandbox there, list the repositories inside the project folder under `ignoreRepositories` in its `t3.json`, and remove repositories you added in **Settings → Projects → Repositories**. T3 Code then leaves them out of the project everywhere, not only in sandboxes.

An agent on the machine can give a child its own copy of the project. That copy is then in a sandbox, and when the child is done, T3 Code puts its commits on a branch in your project and tells the agent the name.

An agent in a sandbox gives each task it hands out files of its own too: in the agent's own sandbox if it has room, else in another one with room or a new one. For a task that should have a new sandbox in any case, tell the agent so. They start as the agent's files are then, uncommitted changes included. The agent brings the work back as a branch and merges it. When no sandbox has room and none can be made, the agent hears what is in use, and can run the task in its own folder instead.

If a sandbox can't be created, your message stays in the thread with the reason. Choose **Try again**, or run it on the machine. T3 Code never moves it there by itself. On the machine, messages that other agents had sent for the sandbox end as **Message not run**, except the one you choose to run there.

Forks and child threads made before you turned on **Create without asking** aren't covered: give those access yourself. Turning it off stops new sandboxes, while existing ones run until they end. It stops by itself when the spending limits end.

To stop using a provider without cutting anyone off, turn it off in **Settings → Compute**. It takes no new sandboxes, and those that run go on until they end. **Remove…** takes it off the list and deletes its API key. If sandboxes still run there, T3 Code saves their files and stops them first. If it can't see that one past its time has stopped, it names it. Check at the provider that it no longer runs, then confirm. If the provider still lists one as running, T3 Code asks about that one separately. After the removal, T3 Code can't stop them. With every provider off, new threads start on the machine.

## Docker and larger sandboxes

A project that starts its database or its whole app with Docker Compose needs Docker in its sandboxes, and often more memory. In **Settings → Threads**, choose the project, then:

- Turn on **Docker in sandboxes**. The sandboxes T3 Code starts for the project's threads can then run Docker and Docker Compose. Only that thread and its subagents can work in such a sandbox, because whoever can use Docker there can reach everything in it. A subagent with less access than the thread gets a sandbox of its own.
- Choose a **Sandbox size**: 2 CPU and 4 GB of memory, 4 and 8, 8 and 16, or 16 and 32. The size counts against your limits for all sandboxes together, its disk space included. A thread gets the whole size or no sandbox. A task that an agent hands out gets a smaller one where the whole size doesn't fit. Boat has sandboxes of fixed sizes and prices, so turn on one that is large enough in **Settings → Compute**.

Both apply to sandboxes started from then on. With no project chosen, they apply to every project without a choice of its own. In a project without the setting, an agent on your machine can still create a sandbox with Docker when the work needs it, and its thread keeps Docker when it goes on in a new one. For a thread that already works in a sandbox, turn the setting on and choose **New sandbox…** in the sandbox's card.

Containers keep running when the agent's command is stopped or T3 Code restarts, until something stops them or the sandbox ends. Images, containers and volumes don't come along to another sandbox, and no save has them. Keep a database in a named volume rather than a project folder, and write a dump into the project if you need its content later.

A container can mount files from the project's folder. It doesn't see what the agent keeps in `/tmp`: a folder mounted from there lacks the agent's files, and a single file turns into an empty folder.

## Threads that share a sandbox

For now, T3 Code makes a sandbox with 2 CPU and 4 GB for each thread and each task, and nothing joins one that runs. The rest of this section describes sharing, which comes back in a later version.

T3 Code starts one large sandbox rather than several small ones, so that a project's threads and their subagents pay for few starts. It has 8 CPU and 16 GB of memory. With Docker Sandboxes that is room for eight threads that work at the same time. Boat takes about 1.5 GB for itself, which leaves room for seven. A thread that waits for you counts as a quarter, and a finished task doesn't count.

T3 Code takes the next smaller size, 4 CPU and 8 GB and then 2 CPU and 4 GB, in these cases:

- **Your limits.** The larger one would leave less than 2 CPU and 4 GB for another sandbox. For the largest, allow at least 10 CPU and 20 GB in all. Limits of 4 CPU and 8 GB hold two projects.
- **Your spending cap.** The first hours of the larger one would cost more than half of what is left.
- **Not turned on.** On Boat the sizes are the kinds `large`, `default` and `small`, and each costs twice as much an hour as the next. T3 Code uses those turned on in **Settings → Compute**.

Docker Sandboxes gives a sandbox no more CPU than your machine has, and at most half of its memory. A sandbox an agent creates itself has 2 CPU and 4 GB, because T3 Code sends only that agent's own tasks there, and no other thread of the project. So does one with [Docker](#docker-and-larger-sandboxes), unless the project asks for a size.

A new thread in **Full access** joins a running sandbox when T3 Code started that one for the same project, it lasts at least another hour, and 1 CPU, 2 GB of memory, and disk for the project's copy plus 3 GB are free. For CPU and memory, the average of the last 5 minutes counts, so a short install doesn't send the next thread elsewhere. A task goes to the sandbox of the thread that handed it out first. For all others T3 Code fills the fullest one first, so that few run. When one is full, agents see why. It joins none that is smaller than [its project asks for](#docker-and-larger-sandboxes), and one with Docker only if it does a task for the thread there. A thread in **Auto** gets a sandbox of its own.

Each thread has its own account in the sandbox, with its own home folder, project, and temporary files. Its commands can't read or change another thread's files, or stop what it runs. Only its own files are saved for it, and Git, terminals, and snapshots work as in a sandbox of its own. A subagent that works in its parent's folder uses its parent's account.

Some things are shared:

- **CPU, memory, disk, and network.** A command can use all that is free, except what another thread has reserved. When several threads are busy at once, each gets an equal part of the CPU, however many processes it runs, so two test suites don't hold up a third thread's short command. All commands together get the sandbox's memory without the part it needs itself: about 3.1 of 4 GB with Docker Sandboxes, 2.3 of 4 GB in Boat's `small`, and up to 6.2 of 8 GB in its `default`. When they reach that limit, the largest one is ended, which can be another thread's.
- **Ports.** When two dev servers want the same port, the second one can't start there. The agent picks another. Commands of one thread can reach a server that another one runs.
- **What runs.** Commands can list the other threads' processes with their command lines, and see the sandbox's load.

Put code you don't trust in a sandbox without other threads: ask the agent for a new one. T3 Code sends no thread there except the tasks that agent hands out, but you or an agent can still choose it for one.

In sandboxes made before this version, commands can read and change the files of every thread. The same goes for threads that you give access to one home folder yourself. Access you gave before this version often names `/home/t3-job/project`, one folder for every thread that has it, and a thread that works there keeps it.

## When a sandbox ends

A sandbox has a time limit. One that T3 Code started gets more time while it is in use, an hour at a time, until 7 days after its start or the longest time you allow in **Settings → Compute**. Each hour counts toward your spending cap before it is added. One that a [linked machine](#use-another-machines-providers) lends gets no more time and ends after its first hours. A sandbox is in use while an agent works, a command or terminal runs, or someone has a page from it open. A dev server alone doesn't count. The most a new one can cost, shown before you start, is for its first hours.

T3 Code also stops a sandbox when nobody has used it for 60 minutes, if it is billed by the hour or T3 Code started it for a thread by itself. A sandbox whose threads are all settled gets no more time and stops after 20 minutes, unless a thread comes back to it. A command that still runs then can finish in the time that is left. One that only a task and its subagents used stops 5 minutes after they are done. One that T3 Code started stops at once when its only thread [switches to your machine](#work-on-your-machine-for-a-while). The files, commits, local branches, and stashes are saved first. If they can't all be saved, the sandbox runs on until its time is up. If the provider still shows it as running after that, T3 Code keeps asking it to stop, and an administrator sees in **Settings → Compute** that it is past its time. Until it has stopped, it can cost more than your limit. Files left out only because a [saved value](#give-commands-a-login-or-key) was added to them don't hold it up once you could see them in the thread: at once after a turn or a save of yours, or after an hour if T3 Code found them by itself. Until then the last save that still has such a file is kept.

While other threads keep a sandbox running, T3 Code makes room on its disk. 5 minutes after a task and its subagents are done, T3 Code saves the task's project folder and deletes it from the sandbox, with what Git ignores, such as `node_modules`. The task then shows **Cleared**, and your next message to it goes on from the saved files.

A folder with anything that is neither in the snapshot nor ignored by Git stays until the sandbox ends: a file that was [too large to save or held back for its name](#snapshots), such as a new `.env` that Git doesn't ignore, or a tag, a hook, or a remote the agent added. What the agent wrote outside the project folder stays too, except for package caches.

In the last 15 minutes, the cube in the thread's header shows the time left. When a sandbox in use can't get more time, for example because the spending cap is reached, the cube shows it in the last hour, and why. Raise the cap or the time limit before it ends, and the sandbox runs on. A command that already runs keeps the end it started with, and later ones can run longer.

If T3 Code or an agent made the sandbox, your next message starts a new one with the saved files, and the agent goes on there. The line above the message box says so, with the time of the files if later changes were lost, or what's in the way of a new one. If it costs money, the line also says where the new one is made and the most it can cost. If nothing was saved, the new sandbox starts from the commits you brought out, or else from where the thread began. If you made the sandbox yourself, choose **Start again** above the message box, and your next message does the same. Or choose [another sandbox or your machine](#move-or-go-back).

### When a sandbox stops answering

A sandbox can run on at its provider and still not answer. T3 Code waits 5 minutes for it, which is longer than a short network problem or a restart takes, and the line above the message box says so. You can stop the turn meanwhile. After that:

- **The thread goes on in another sandbox from its last save.** An agent that was working goes on by itself, and a message you sent goes there too. A task goes on with its next message. The usual rules for a new sandbox apply: included starts first, your limits, and no paid start you haven't allowed. If none can be had, the thread says why and waits. It never goes on on your machine by itself.
- **After a second silent sandbox in a row, the thread waits for you.** If the next one stops answering within an hour too, the thread says so and goes on in another one only when you send a message or choose **Start again**. So a bad hour at the provider doesn't use up your starts while you are away.
- **Later changes stay in the old sandbox.** The thread says from when its files are, and which commands may still run there. A command that was sent just before may have run.
- **T3 Code doesn't stop the old sandbox,** because it may hold newer files. It gets no more time, ends when the time it has is over, and counts toward your limits until then.

If the sandbox answers again before the thread has left it, the thread stays there. In a sandbox you made yourself, the thread waits until you choose **Start again** or another place. Several threads that shared the sandbox go on together in one new sandbox if they fit.

## Move a thread into a sandbox

1. Open **Sandbox…** from the thread's menu or the command palette.
2. Pick a running sandbox the thread has access to. One that is billed by the hour asks you to reserve it first and shows the price. One that T3 Code made for another thread needs no reservation, and this thread gets a folder of its own there.
3. Choose the files to start from, then choose **Use this sandbox**. A thread's first sandbox starts from the project's current commit. Uncommitted changes don't come along, so commit what the agent needs first.

A cube in the header shows that the thread is in a sandbox. It turns amber when something needs you. Select it to see the provider and machine, what the sandbox costs an hour, the time left, when the files were last saved, the threads that share the sandbox and what the thread has reserved, and to go on somewhere else. The thread details show the same. Phones and tablets show the sandbox above the composer. Tap it to commit and push, move the thread to another sandbox, or, under **More**, leave the sandbox with its work. There you can also cancel or retry a move, close a port, start again after a sandbox ended, and [switch to your machine and back](#work-on-your-machine-for-a-while). Create a sandbox yourself or share one on the web or desktop.

After a restart or a dropped connection, T3 Code reconnects to a sandbox that still runs, and a message you send meanwhile waits for it. A sandbox that stopped or [stays silent](#when-a-sandbox-stops-answering) doesn't hold the thread up for good: it can go on in a new one with its saved files. See [When a sandbox ends](#when-a-sandbox-ends).

Pages the agent serves on `localhost` in the sandbox open in the [built-in browser](./browser.md), as long as the [preview tunnel](./remote-access.md) is on. In the desktop and mobile apps, open the page in a new tab after the agent restarts its server.

Ask the agent to look at its page, and it opens the page in the browser on the T3 Code server and sees it as you do, in a tab of the same thread. It can open only what its own sandbox serves. If you or the page go to another site in a tab, the agent can't see the tab until it is back on a page of the sandbox. It can't click, type or upload there, and it can't send you the picture, so look at the tab yourself.

### Open a page on another device

Ask the agent for a link to a page it serves in the sandbox, for example to open it on your phone. T3 Code publishes the page at an HTTPS address on your tailnet, through the Tailscale of the machine T3 Code runs on. The sandbox itself doesn't join your tailnet. The link appears under **Sites** in the thread's details, as for [a server on your machine](./remote-access.md#share-a-server-an-agent-started), and **Stop** there ends the page and its server.

This needs a thread with **Full access**. The page also goes away when its server or the sandbox ends, when the thread leaves the sandbox or Full access, and when T3 Code restarts. An open page keeps the sandbox running, but a link that nobody uses doesn't.

## Run one command in a sandbox

Run a single command in a sandbox while the thread stays where it is, such as a long test run you don't want on your machine.

1. In a thread, open the command palette and choose **Run a command in a sandbox…**. To use a shortcut, set one for it in **Settings → Keybindings**.
2. Enter the command and choose where it runs: a sandbox the thread has access to, a new one, or a machine it may run commands on. A new sandbox shows its price first, and later commands can use it again [until it ends](#when-a-sandbox-ends).
3. Choose **Run**. The output appears in the conversation, with **Stop** beside it, and the exit code once the command has ended.

In a sandbox, the command gets a copy of the thread's files as they are now, uncommitted changes included. Very large files, files that may hold credentials, and files Git ignores aren't copied. The copy is the command's own: files the thread left in that sandbox earlier stay as they are, and several commands can run at once. When the command ends, the copy is deleted with everything the command changed, so print what you want to keep. On a machine, it runs in a folder there, nothing is copied, and what it changes stays.

A sandbox that runs for another thread is marked, and is never chosen for you: threads in one sandbox can read each other's files.

The command goes on when you close the window, and its result is there when you come back. A restart of T3 Code can end it, and the conversation then says how it ended. The agent hears with your next message which command you ran and how it ended, but not its output.

This is on the web and desktop, for people who may work in the thread. The thread needs **Full access** or **Auto**, and can't be in Plan mode. In **Auto**, the command can't run on a machine or in a sandbox that runs for another thread.

## Let agents move themselves

With **Create without asking** on, tell the agent in any thread in **Full access** or **Auto** to do its work in a sandbox. It joins one that runs already and has room, in a folder of its own, or creates one within your spending limits. In **Auto** it creates one of its own. Then it goes on with the task there. Ask for a new sandbox if you don't want it to join one. It starts from the project's current commit, so have it commit what it needs first.

If the move fails, the thread stays on your machine and the agent tells you why. To bring a thread back, select the cube in its header.

## Work on your machine for a while

Some work needs what only your machine has: a login, a tool, Docker, or a device. The agent of a thread with full access can take its whole thread there by itself. It finishes the task there, and goes back to a sandbox only when much work is left that doesn't need your machine. Name the machine in your message to have it do so, or tell it to stay in its sandbox. It can go to the machine that runs T3 Code, and to a [linked one](./remote-access.md#link-another-environment) whose link gives full access.

You can do the same: open **Sandbox…** and choose **Switch to** your machine, or use the button above the composer on phones and tablets.

- **It takes effect with the next message**, never in the middle of a turn. When the agent asked for it, T3 Code goes on by itself. Until then you can cancel, and the message the agent had left for itself goes too.
- **The sandbox is saved first.** Its commits come to a branch in your project. Files in no commit stay in the save, except files Git ignores and files that hold credentials, which are lost when the sandbox stops, as are Docker containers, images and volumes. If something can't be saved, the thread stays in its sandbox and says why. If the sandbox has already ended, its last save counts: T3 Code says how old that is and what it left out before you switch.
- **A sandbox that T3 Code started stops after the switch.** One that you or an agent made, or that you reserved, runs on until its time is up or nobody uses it. If another thread works in the sandbox, it runs on too, and only this thread's home folder in it is emptied soon after the switch, including files Git ignores.
- **On the machine, the agent works in the thread's own worktree,** if it has one. If new threads of the project start in a worktree, it gets a new one with the commits from the sandbox, or from the commit the thread started with, whatever your project's folder has checked out. If that worktree can't be made, try again or go back to a sandbox. Otherwise it starts in the project's folder, and moves to a worktree before it changes files, unless you want the work in that folder. Your own uncommitted changes stay as they are. The header and the line above the message box name the machine for as long as it works there, and the conversation shows each switch.
- **Back to a sandbox** ends it with one click. It needs [**Create without asking**](#start-new-threads-in-a-sandbox). While that is off, there is no way back, and you see that before you switch. An agent then switches only once its work is committed and its commits are in your project, and also when your limits have ended or are used up. Stashes and other branches stay in the saved sandbox. The new sandbox starts with the files of the last one and the commits made on the machine. Changes the agent didn't commit there stay in the folder it used.
- **Subagents at work in the same files hold the switch,** both ways, because what they change afterwards doesn't come along. The agent waits for them or cancels them. You can choose **Switch anyway**.

Threads that this one started earlier stay where they are, and subagents it starts after the switch work where it does. Threads that others started for it, and threads without full access, can't switch by themselves, but you can switch them. The same holds for every thread an agent started while **Settings → Threads → Agents’ tasks on the machine** is below **Full access**.

When a thread goes on to a linked machine, only its commits come along. If its sandbox has files in no commit, or ended with work that was never saved, it stops on this machine and tells you. To bring it back, [continue it here](./remote-access.md#continue-a-thread-on-another-machine) from there.

## What is different in a sandbox

- **Your machine's copy stays as it was.** The **Files** and **Changes** panels show the thread's own files instead, read-only: those in the sandbox while it runs, and those of the last save once it has ended or doesn't answer, with the time. **Changes** compares them with the commit the thread began at. Files that are left out of the last save can't be compared then, and **Changes** says so. Files that hold credentials are never shown. Typing `@` in the message box finds the same files by name. Both panels also open your machine's copy. To get the agent's work, [bring its commits out](#bring-commits-out). **Open in** is hidden until the thread returns. A link to a text file the agent made in the sandbox opens it from there on the web and desktop, read-only.
- **The project's skills and commands are instructions, nothing more.** The agent reads the ones in `.claude/skills`, `.claude/commands`, and `.agents/skills` when they fit the task or you name one, such as `/deploy`, and runs their commands in the sandbox. Permissions, hooks, and models they set don't apply. The rest of the project's `.claude` and `.codex` folders, such as agents, rules, hooks, and settings, stays on your machine, and the agent is told which files those are.
- **No system packages.** Commands run without `sudo`, so install tools inside the project or your home folder there. Docker works only in a [sandbox that was made with it](#docker-and-larger-sandboxes). T3 Code tells the agent which versions of Node and the package manager your project asks for, and how to get them.
- **A copy of the Git history.** It holds at most the last 100 commits of a branch and has no remote, so the agent can't fetch or look further back.
- **A separate browser on the web.** On the web, each browser tab of a thread in a sandbox starts signed out, whatever profile you pick. It opens the sandbox's pages and public sites, but no files from your machine and no sites on your private network. Everything it loads goes through the sandbox, so your Docker Sandboxes network policy applies to it too, and public sites can load more slowly. If the sandbox runs on a linked machine, public sites open only once T3 Code is up to date there too. Moving a thread into or out of a sandbox closes the browser tabs it has open on the T3 Code server.
- **A restart of T3 Code ends running commands.** So does a lost connection. Files and commits stay, but commands, dev servers, and terminals in the sandbox end. The agent hears about it with your next message and can start them again. Docker Sandboxes also stops a sandbox about 30 seconds after T3 Code quits.
- **No rewind.** A thread in a sandbox can't go back to an earlier message.

## Give commands a login or key

A private package registry or an app may need a key that isn't in the project. Save it for the project instead of pasting it into the chat:

1. On the web or desktop, open the project in **Settings → Projects** and choose **Add value** under **Saved values**. You need permission to change settings and manage providers.
2. Name it after the environment variable the program reads, such as `NPM_TOKEN`, and paste the login or key. It needs at least 8 characters. The settings never show it again.

Agents in the project's sandboxes see the names. A command gets a value only if the agent names it for that command, and the run's details list the values it used. Commands on a machine, your own terminals, and threads from guest links or linked machines get none, and neither does a subagent that has less access than the thread that started it, or a subagent or fork once the thread it came from is deleted. Turn a value off, replace it or remove it at any time, on phones and tablets too. A command that already runs keeps it. After you replace or remove a key, also revoke the old one where it came from, since a sandbox can still hold a copy.

T3 Code goes on looking for a value you removed or replaced, for as long as a sandbox or a save can still have it. If the value was no secret, such as an ordinary word that also turns up in your files, choose **It wasn't a secret: stop looking for it** when you remove it. For one you removed before, choose **Stop looking for it** next to the files or commits that T3 Code refuses because of it. T3 Code keeps up to 200 removed or replaced values for a project. After that it refuses to remove or replace another one, unless you say it wasn't a secret.

T3 Code shows an agent `***` in place of the value, also after you replaced or removed it, but a picture of a page the agent looks at can still show one. People who can open the thread's files see it there as it is. Files where a value was added stay out of saves and pushes. That prevents accidents, not misuse: an agent that uses a key can do whatever the key allows, and can send it elsewhere or write it down in another form. Subagents that work in the thread's folder, or in its sandbox with Docker, may be able to read it too while the command runs. Save a key that can do only what the project needs, such as a read-only registry token.

## Saved files

T3 Code saves the sandbox's files after each turn that changed something, and again in the last minutes before a sandbox ends. **Save now** in the sandbox's card saves them at once. The saved files are what lets a thread go on in another sandbox after its own has ended. If a save fails, the thread keeps the last good one.

Saves and commits leave out files that hold credentials, such as `.env`. Select **Files saved** in the card, or **Saved files** in the mobile apps, to see what the last save has and which files stay behind. Files Git ignores aren't saved either.

Some files are left out, and everything else is saved without them. The card lists them under the time of the last save:

- New files over 32 MB, files with a second name on the disk (hard links), and files named as if they hold credentials. Choose **Save too…** to have them saved. A large file is then also saved when it changes later, any other only as it is now. You can also have the agent commit a large file, since files in Git are saved whatever their size.
- Links that lead out of the project, Git repositories inside it, and files or folders that belong to another user in the sandbox, such as the data folder of a database in a container. These can't be saved.
- Files to which one of the project's [saved values](#give-commands-a-login-or-key) was added, also one you removed or replaced since. These can't be saved either.

If the sandbox ends before that, these files are lost.

Nothing can be saved while Git has unresolved conflicts, while the project has a submodule with content, or once more than 2 GB has changed. The thread then says why, and since when nothing has been saved.

## See what a run did

Select the cube under an agent's reply to see that run: how long it took, where it ran, which files, instructions and skills it had, what it was allowed to do, what it started, and what the sandbox cost. A run that failed or was stopped has a cube too. **Save** next to **Agent's log** downloads everything the agent read and wrote. On a phone or tablet, it opens the share sheet. You need permission to operate the thread, so people with a guest link don't see any of this.

**Run again in a new sandbox…** opens a new thread with the same message, model, files and skills. Change what you like, then send it. The first thread stays as it is. Attachments don't come along, so add them again.

Agents can do the same. Ask one to look at an earlier run, for example "find out why yesterday's run in the billing thread failed, then try it again". It can look through the runs of your threads, open a run's log and instructions, and start a new thread with that run's files, skills, message and model. Permissions, your own instructions, installed packages and the agent's version are the current ones, and the new thread's agent is told so. Files T3 Code doesn't save, such as `.env` and ignored ones, are missing. The chat shows which thread the run came from. If you choose to run it on your machine instead, it works with your project's files as they are now, and the chat no longer names the run.

Only your own threads with full access can look at another thread's runs. Subagents, threads with fewer permissions, guests' threads and threads sent from another machine see only their own and those of threads they started. An agent in a sandbox can't open a log while other work shares that sandbox, because a log can hold whatever a command printed.

T3 Code keeps the files of an ended run for 14 days, and its log until you delete the thread. When files and logs reach 5 GB together, the oldest files go first, and logs only when no files are left. Without its files you can't run it again, but its other details stay. An agent you ask to try it again can start from the commit the run was based on, if your project still has it, and tells you that the uncommitted changes are missing.

## Bring commits out

A sandbox isn't signed in to your Git server. T3 Code takes the commits out and pushes them from your machine, to a branch of the thread's own whose name starts with `t3/`. Ask the agent to push its work and open a pull request, or push it yourself:

1. In the sandbox's card, choose **Push … commits…**. The dialog lists the commits and the uncommitted files. To take those along too, enter a message once no turn is running, and they are committed in the sandbox first. You can also ask the agent to commit them. Files to which a [saved value](#give-commands-a-login-or-key) was added, files that only another user in the sandbox can read, and changes to the project's `.claude/skills` and `.claude/commands` stay there uncommitted, and the dialog names them. Commits that are already on your machine and not pushed yet are listed too. Select a commit to see its message and what it changed. Once commits are pushed, look at them on your Git server or on the branch: they can't be opened from here.
2. Choose **Push to …**, or **Bring to** your machine to only make the branch there. Your checkout doesn't change.

T3 Code only adds commits to that branch. If the agent rewrote commits that were already brought, or the branch is checked out somewhere, the commits go to a new branch beside it. The earlier commits stay in the list until you push or delete their branch. Git hooks on your machine don't run. The agent can open and update a pull request from that branch, but can't merge it. It can also [show pictures in it](./source-control.md#create-review-and-merge-pull-requests).

For larger work, you can ask the agent for several pull requests on top of each other. Each gets a branch of its own. The thread shows the newest one, and what you push yourself goes there. If the push of an earlier one fails, the thread says so.

All commits stay behind if one of them holds a file such as `.env`, a change to the project's `.claude/skills` or `.claude/commands`, an added saved value, a changed submodule, or a new Git LFS file. The dialog names the file and can ask the agent to take it out. Change the project's skills in a thread on your machine instead. At most 100 commits go at once.

If the sandbox has ended, you can still bring the commits from its last saved files.

## Put what an agent built on a machine

Ask the agent, for example, "build the notes app and put it in `~/apps/notes` on my-mac". It builds in the sandbox, and T3 Code copies the result to that folder on the machine T3 Code runs on or a [linked one](./remote-access.md). Everything in the folder goes along, `.env`, `.git`, keys and [saved values](#give-commands-a-login-or-key) in its files too, so have the agent send only the finished build. A thread with **Full access** needs no approval for this, and nothing is started there. A thread that an agent started asks first while **Settings → Threads → Agents’ tasks on the machine** is below **Full access**. A task that reports back to its thread can only use a machine you gave that thread access to.

In **Auto** and **Auto-accept edits**, the agent asks first. The request in the thread shows the machine, the folder, for how long, and the command the agent wants to run there after each copy, if any. An administrator can allow it. Until the time is up, the agent can then put new versions in that folder and run exactly that command, and nothing else on that machine. A different folder or command is a new request. The command, and whatever it starts, runs as the user T3 Code runs as and can reach everything that user can. The agent decides what is in the files it sends, so it also decides what commands such as `./start.sh`, `make` or `docker compose up` do. The command's output goes to the agent and into the thread. A thread with **Full access** asks in the same way when it only needs one command there. Only the thread that asked gets this access, not the tasks it hands out, and it rests while the thread is in **Supervised** or plan mode. End it early under **Access**.

What the command starts keeps running until you stop it. When the time is up, or you stop the turn or revoke the access, only a command that is still running ends. If T3 Code runs as a service on Linux, stopping that service also ends what the command left running. Have the command start an app that should stay through Docker, systemd or launchd.

- The folder ends up with exactly what was sent, so an app should save its own data somewhere else. If anything in it changed since the last time, or it came from another project, the old folder stays beside it with `.before-` and the time in its name, and the agent tells you. T3 Code doesn't delete those. What the approved command changed there by the time it ended counts as sent, so the next version replaces it. While it runs, nothing new goes into the folder.
- T3 Code never replaces a folder that already has other files in it, and refuses common folders for logins and settings, such as `.ssh`, `.config` and `.local`, as well as `~/bin` and `~/Library/LaunchAgents`. It doesn't know every folder a program reads by itself, such as `~/.vim`. If the copy breaks off or the disk is full, the version you had stays. The machine needs room for both versions at once.
- At most 2 GB go at once, and symbolic links may only lead to files inside the folder. Windows machines can't receive files yet.
- Both machines need a version of T3 Code that can do this.

## Reach something on a machine

Ask the agent, for example, "run the migrations against the database on my-mac, port 5432". T3 Code connects that port of the machine to `localhost` in the sandbox, over the connection it already has. The machine can be the one T3 Code runs on or a [linked one](./remote-access.md). Only ports of that machine itself can be opened. A thread with **Full access** needs no approval for this. A task it hands out can only use a machine you gave the thread access to. A thread that an agent started needs access from you too, while **Settings → Threads → Agents’ tasks on the machine** is below **Full access**.

The thread details list the open ports, on phones and tablets above the composer. Choose **Close** there to cut one off. It then stays closed until you write to the thread again. The agent is told so if it tries to open it. A port also closes when T3 Code restarts, when the thread leaves the sandbox, and when it may no longer use the machine. A thread can use up to 8 numbers on `localhost`. A closed port keeps its number until the thread leaves the sandbox, and the agent can use that number again for another port.

- For the machine, these connections come from T3 Code on it. A program that lets anyone on that machine in without a login, as many databases do, lets this thread in too.
- Other threads in the sandbox don't reach the port, except those that work in the same folder: tasks, side chats, forks, and threads that run a command there. If one of them may not use the machine, T3 Code closes the port and cuts its connections, also in the middle of a migration. For a side chat or fork, its own Full access is not enough, so wait with a question there until the work on the port is done. Afterwards the agent can open the port again.
- With Docker, threads in a sandbox can't be kept apart. There a port opens only while no other thread works in the sandbox, tasks and single commands included, and closes within seconds when one joins. A task that is done still counts, since a container it left running could reach the port.
- Logins stay as they are. For SSH, the sandbox needs a key of its own, and a certificate still names the real host instead of `localhost`.
- It carries TCP only. T3 Code itself can't be reached this way, and neither can Windows machines yet.
- Everything passes through the machine T3 Code runs on, so large files into a Boat sandbox can take long. The ports of a sandbox share a small part of that connection, so that commands and saves don't wait for them. With a linked machine, a connection that stays silent for 5 minutes is cut.
- All machines involved need a version of T3 Code that can do this.

## Move or go back

Select the cube in the header, or open **Sandbox…** from the thread's menu.

- **New sandbox…** takes the thread's work along into a new one while its sandbox still runs. You pick the provider and see the most it can cost, with what its start may cost. That provider is used even if its start costs money and another one has included starts. It needs **Create without asking** on.
- **More → Move to a sandbox I choose…** does the same with a sandbox that runs already, or a provider an administrator picks. A running one the thread may use is selected first. A running one billed by the hour asks you to reserve it first, and it needs as many folders as this one.
- **How a move goes:** T3 Code waits until no turn is running, saves the files, makes the new sandbox, and changes over. Commands, dev servers, and terminals that the thread and its subagents have in the old sandbox end. A fork that works in the same folder stays there, and what it runs goes on. If that keeps changing files, the move can fail until you stop it. The line above the message box shows how far the move is and lets you cancel it. If a step fails, the thread stays where it is, and you can try again.
- **When the old sandbox has ended or doesn't answer**, a move continues from the files saved last. Later changes are lost if it ended. If it only doesn't answer, they stay behind in it and are lost when it stops. For that you confirm that you go on without them. Once the thread has returned to your machine, it can't go on from those files. While T3 Code is only reconnecting, wait: the thread can move once the sandbox answers.
- **What stays behind:** files Git ignores, files that hold credentials, files a save leaves out, which the dialog lists before you move, tags, and commits on no branch. The old sandbox stops after the move. If another thread works there, only this thread's home folder in it is emptied. Copy what you need first. The current branch comes along with its last 100 commits, and so do the stashes and local branches that have commits of their own, up to 50 in all, 200 commits, and 32 MB. If they don't fit, the thread isn't moved while its sandbox runs. Have the agent merge or delete some first.
- **More → Leave the sandbox…** takes the thread back to your machine with its work. The commits come to the thread's own worktree, or to a new worktree if it has none, so your checkout doesn't change. Uncommitted files come along too and stay uncommitted, unless you turn that off. Changes to the project's `.claude/skills` and `.claude/commands` stay in the sandbox, and T3 Code names them once the thread is back. You can return once no turn is running, in this thread or in a subagent that works in the same files. Before you return, T3 Code names the files that stay in the sandbox, and says what is lost if you leave uncommitted files there. Uncommitted files that the thread took along from its own worktree are replaced there by its version if you haven't changed or staged them since, and the dialog says how many. T3 Code changes nothing in the thread's worktree and offers a new one instead if files you changed there are in the way, which it lists, if it is on another branch than when the thread left, if a merge, rebase, or similar isn't finished there, or if another thread is working in it. If the work can't come along, for example because commits [can't be brought out](#bring-commits-out) or the sandbox can't be saved, you can have the agent fix that first or return without the work. The dialog says what you would lose. If the sandbox doesn't answer, its last saved files come along. The dialog says when they were saved and that later changes are lost. If the sandbox answers again while the dialog is open, its files are saved again first. If nothing changed in the sandbox, the thread goes on with the files on your machine. Messages that other agents had queued for it end as **Message not run**. Send one yourself if the agent should do it on your machine. If the thread created a sandbox billed by the hour, that sandbox stays reserved for it. Any other reservation is given up. A sandbox billed by the hour goes on costing money until it stops. **Continue on another machine**, **Move to project** and **Turn into project** use the files on your machine, so they wait until the thread has returned.

Files that Git ignores, that hold credentials, or that a save leaves out don't come along, and neither do other branches and stashes. If you need them, have the agent [put them on a machine](#put-what-an-agent-built-on-a-machine), or copy the folder before you return, while the sandbox still runs, on the machine that runs it. This works with Docker Sandboxes. **More → Copy sandbox name** in the card gives you the name, and the card shows the thread's folder:

```bash
sbx cp <name>:<folder> ./from-sandbox
```

Stop anything still running in the sandbox before you return.

## What a thread may do

The thread's [permission mode](./permission-modes.md) sets the most it can do in a sandbox. Nothing in the sandbox waits for your approval:

| Mode                         | In its own sandbox           | On machines                                                                                                                                             |
| ---------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Full access**              | Everything                   | What you allow, and your own threads can [switch there](#work-on-your-machine-for-a-while) and [put files there](#put-what-an-agent-built-on-a-machine) |
| **Auto**                     | Everything                   | Only [files in a folder you allow](#put-what-an-agent-built-on-a-machine), and one command after each copy                                              |
| **Auto-accept edits**        | Reads and changes files only | The same as in **Auto**                                                                                                                                 |
| **Supervised**, or plan mode | Reads only                   | Nothing                                                                                                                                                 |

Use **Auto** for work that needs no machine, such as running code you don't trust. Agents can start a task in **Auto** themselves, and a task never gets a higher mode than the thread that started it. A task below **Full access** that gets its own sandbox can't use the sandbox of the thread that started it. To hold every task an agent starts in a sandbox to **Auto**, set **Settings → Threads → Agents’ tasks in sandboxes**.

A command that already runs on a machine goes on when you switch its thread from **Full access** to a lower mode, but the agent can no longer read its output or start another. To end it, revoke the thread's access under **Access**.

In a sandbox, an agent needs **Full access** to start or message separate threads and to schedule tasks. In every mode it can start tasks that report back to it.

If the sandbox runs on a linked machine, **Auto** needs a T3 Code version there that knows it. Otherwise the start fails and says to update that machine.

Under **Access**, in the card's **More** menu, you choose what each thread may use and until when, and can revoke it at any time. Revoking also stops everything still running with that access, including in threads this one started. Only what the command of a deploy [has left running](#put-what-an-agent-built-on-a-machine) goes on. A job counts as running until the sandbox confirms that it ended. Containers it started with Docker aren't jobs: they run until the sandbox ends, and **Stop sandbox** ends it.

A thread with full access [goes to the machine itself](#work-on-your-machine-for-a-while) when its work needs it. A request for access to a machine appears in the thread with the reason, the time, and whether it wants to read folders, run commands or only [put files in one folder](#put-what-an-agent-built-on-a-machine). An administrator can allow it for that long, 1 hour unless the agent asks for another time. The agent's own work stays in the sandbox, and only the calls it makes to the machine run there. End it early under **Access**.

A thread can also get access to a machine itself, this one or a linked one, without a sandbox. Reading and changing files there is limited to the folders you list and runs no commands. **Run commands** is different: commands run as the user T3 Code runs as and can reach everything that user can, whatever folders you list. If a command there leaves a background program that T3 Code can't find, the command still ends, and its output says that something may still be running. Threads it starts in **Full access** get the same access. They get none while **Settings → Threads → Agents’ tasks on the machine** is below **Full access**.

### Give a machine when you start a thread

With administrator access, you can give a new thread a machine before you send its first message. Choose **No machine access** next to where the thread runs, then pick the machine, what the thread may do there, the folders, and for how long. It works like access you give later: the thread needs **Full access**, and you see and revoke it under **Access**.

The access starts with the thread, not while you write the message or while it waits to be sent, and the time counts from then. If T3 Code can't give it at that moment, for example because the machine is no longer linked, the thread starts without it and asks you in a card. A thread that never starts gets none. If the start fails and you choose **Try again**, the thread still gets the machine. If someone else does, it asks in a card. If you choose another project for the message, choose the machine again.

## Watch use and cost

**Machines** lists every sandbox with the machines: its load, the threads in it, running jobs, and when it last responded. This includes idle sandboxes and ones that stopped responding. Everyone who can work in threads there sees them. Select one to see all of its threads.

Administrators also see prices, limits, and reservations, and can choose **Stop sandbox** to end a sandbox for all of its threads. Their files are saved first, which can take 10 minutes for a large project. If something can't be saved, the sandbox isn't stopped, and you see which threads would lose work and since when. Try again, or choose **Stop without saving**.

A reservation counts toward the spending cap until you release it or it runs out. Settling a thread, or returning it to your machine, releases what it no longer uses, and a job that is still running counts until it ends.

A thread that created a sandbox billed by the hour keeps it reserved, even when you settle or return the thread. The reservation lasts until the sandbox ends, you delete the thread, or you release it: choose **Release…** in the sandbox's card, or right-click a thread that has left it and choose **Sandbox…**, then **Release**. While another thread works in the sandbox, you can't release it, and deleting the first thread leaves it reserved. Releasing it lets other threads use the sandbox. It costs the same whoever uses it, so only stopping it saves money. The thread's messages stop until you reserve the sandbox again or the thread moves on. If you delete a sandbox on the provider's side before T3 Code has seen it stopped, its whole time limit counts.

Messages don't run in a sandbox billed by the hour once its reservation is over. The card then says so. Choose **Reserve…** there to see the price and go on.

## If something doesn't work

- **Creating a Docker sandbox takes minutes**: when Docker has published a new image, the first sandbox after that waits for its download. The next ones start faster.
- **One of these folders can't be used**: for access you give yourself, leave the folders empty for one of the thread's own, or name only folders in the same home folder of that sandbox.
- **No running sandbox has room**: stop work in one, or create another. Or raise the limits in **Settings → Compute**: they count all sandboxes together.
- **This project's sandbox size doesn't fit**: choose a smaller [size](#docker-and-larger-sandboxes) for the project, raise the limits, or turn on a larger size for a provider in **Settings → Compute**.
- **The sandbox can't be reached**: nothing runs on your machine in its place. Choose **Try again** in the card when the sandbox is back, move the thread to another one, or leave the sandbox.
