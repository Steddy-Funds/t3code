# Remote access

Drive T3 Code from your phone, browser (`app.t3.codes`), or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## T3 Connect (recommended)

T3 Connect links your host to your other devices without router port-forwarding.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **T3 Connect** (note: closing the desktop app's last window stops its local server—use the [background service](./background-service.md) for unattended access).
- **CLI / headless host**: Run `t3 up` (or `t3 connect` / `t3 up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `t3 status [--json]`.
- **Other devices**: Sign in to the same T3 Connect account. Every environment on the account is added and connects by itself. To leave one out on a device, switch it off or remove it in **Settings → Environments**. A removed environment stays removed on that device until you add it again or sign out.

### Add a machine without signing in on it

On the machine you want to add, run this command with a verified email address on your T3 account. Check the address carefully. Whoever owns it can approve the request and control this machine.

```sh
t3 connect --for you@example.com
```

Save the code the command prints. You can close the terminal. Within 7 days, open your account menu → **T3 Connect** on a signed-in device. Check that the code matches before you approve the machine. The background service connects it automatically.

Run `t3 connect request status` to check progress or `t3 connect request cancel` to withdraw the request. If setup fails after the machine uses your approval, run the command again and approve the new code.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `t3 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Approve new devices

By default, any device signed into your T3 Connect account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `t3 auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `t3 auth connect-device revoke <code>`.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (restarts desktop) and create a one-time pairing link.
- **CLI host**: Run `t3 up --lan` (background service) or `t3 serve --lan` (foreground), then run `t3 pair` to generate a QR code / pairing URL (`t3code://pair` opens directly in the desktop app).
- **Hosted web app (`app.t3.codes`)**: Requires an HTTPS endpoint (T3 Connect or Tailscale HTTPS). For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, SSH, T3 Connect). T3 Code automatically learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. On Android, connections follow the saved order. For example, placing LAN and Tailscale above T3 Connect gives both direct routes time to respond before the app tries the relay. Reorder or add routes in **Settings → Environments** (**Add route**).

Routes T3 Code finds for a machine you added through T3 Connect still sign in through T3 Connect, so they stop working if T3 Connect is unreachable. To make one independent, choose **Pair directly** on that route while you are connected through T3 Connect. The button appears only when the machine runs a T3 Code version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of T3 Connect, or switching accounts, removes these routes from the device.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

A machine that is nearly out of CPU or memory is skipped until it recovers. Among eligible machines, T3 prefers ones that stay online. If none is available, choose a machine manually. Mobile keeps its manual environment selection.

### Machines that are often offline

T3 Code learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

### See when a machine is stressed

When a machine comes under pressure, open its load warning to see which resources and agents are involved. Open **Task manager** from the warning on web and desktop or **Machine resources** on mobile. A dimmed machine icon means the reading is unavailable.

On web and desktop, hover or click the machine icon in the chat header, on a connection row,
or on a machine you mention in a message; on mobile, tap it on a connection row or use the machine button
in the thread header. Either way you see CPU, load, memory, and the top processes. The
process list needs a connection with diagnostics access.

To change a machine's limits on web and desktop, open its settings button in
**Settings → Environments**, or in **Settings → Sharing & access** for the machine you are
on. Limits are saved on that machine, so every client sees the same verdict. You get an alert
when a connected machine goes from fine to stressed while desktop or in-app notifications
are on; turn off **Machine becomes stressed** in **Settings → General → Notifications** to stop
it. Machines running an older T3 Code version keep the plain icon.

#### Task manager

Open **Machines** at the bottom of the sidebar to see every machine in one list, worst first,
or click a machine's icon to open its task manager. The command palette has both as well.
A task manager shows CPU, memory, load, and GPU graphs over the last 15 minutes or hour, the
machine's processes, and the T3 threads running on it.

To end a process, use its kill button. **Kill** asks the process to exit; **Force kill** stops
it at once and can lose unsaved work. On Windows there is a single **Kill**. T3 Code refuses to
signal itself, the resource monitor, or a process that has since exited and had its ID reused.
Killing needs the `environment:maintain` permission.

**Open terminal** starts a shell in the machine's home directory. It needs the
`terminal:operate` permission.

#### Who is using a machine

The **Owner** column says which thread, terminal, bucket or provider each process belongs to.
Choose **Grouped** to sum processes by thread, bucket or provider, and the memory graph colours
memory by its biggest owners. A process an agent's provider starts belongs to that thread. When one
provider process serves several threads, such as Codex's app server, its tools are split by
thread and the rest shows as shared. Cursor runs inside the T3 server, so only the shells it
starts count toward a thread. Anything else is **Other** until a bucket or a claim covers it.

**Buckets** name processes T3 didn't start, such as a database or a build watcher. Create one in
**Buckets & claims** or in the machine's settings, with rules that match a command, executable,
directory, user, container, parent or thread, or pin process IDs. Buckets are saved on that
machine. Agents can create them too, and the list shows who made each one. Totals read
"unmeasured" when the machine's resource monitor isn't running, since T3 then sees only its own
processes. Saving buckets needs a machine on this version of T3 Code or newer.

**Auto-buckets** makes buckets for you. Turn it on or off in the machine's settings, and pick the
model it uses there; **Auto** picks a fast model from an enabled provider. When processes nothing
owns pass a quarter of what's running, T3 starts a background thread that groups them into a few
named buckets. While they stay above that it checks again every hour, and runs at most every 6
hours, only when new processes appear. It only changes buckets it made itself, so a bucket you
created or edited stays as it is. It shows as the built-in **Machine buckets** task in
**Settings → Scheduled tasks**, where **Run now** starts it at once. With no provider enabled it
shows as blocked and doesn't run.

**Claims** tie a process, a container or a cgroup to a thread, so a dev server or a Docker
container an agent started counts toward that thread. Agents make claims. A claim ends when its
process exits, its container or cgroup is removed, or its thread is deleted, and when the server
restarts; archiving a thread keeps them. Removing a claim stops nothing.

To see one thread's use, open the thread's details: **Resources** shows the CPU and memory of the
thread and its subagents, now and over the last 10 minutes. Click it to see their processes on the
machine tab. T3 records this while a turn runs, even with nothing open.

Agents can read the machine too: ask one what is using it, and it can show the machine's state
as a card in the chat. The card stays live until the next turn starts, then keeps the reading it
had.

#### Load management

Load management keeps background agents from overloading a machine. It is off by default; turn on
**Load management** in the same machine settings as its limits. It reaches only agent sessions and
terminals started after you change it, so restart a running agent to include it.

While it is on, agents run heavy builds and test suites as `"$T3CODE_GUARD" -- <command>`. If the
machine stays stressed for the **Guard hold** time, the guard stops the command and exits with code
75, and the agent waits for the machine to free up before trying again. The guard looks at CPU and
RAM only, not GPUs.

When the machine stays stressed for the **Pause hold** time, T3 also pauses low-priority threads
that cause a real share of the load, along with Docker containers only those threads claimed. A
paused thread shows **Paused for load** and continues on its own when the machine clears, or after
30 minutes at most. **Resume now** continues it at once, and so does sending it a message. Turning
load management off resumes every paused thread.

Backgrounded threads are low priority unless you set one to **Normal**; set **Priority** to **Low**
or **Normal** in a thread's ⋯ menu or its details. T3 never pauses a normal-priority thread, a
thread you are looking at or opened in the last 15 minutes, a thread waiting on your approval or
answer, a thread coordinating other agents, a thread whose delegated agents are still working, or
a delegated thread its parent is waiting on.

### Share a server an agent started

Ask an agent to share a server it started and it publishes the server at an
HTTPS address on your tailnet, such as `https://machine.tailnet.ts.net:5173`.
The server's machine needs Tailscale signed in with MagicDNS on. The site
appears under **Sites** in the thread's details, where you can copy its URL or
stop it. It goes away by itself when the server's processes exit. Stop ends the
server's processes and their children; a daemon that detached from them keeps
running.

Public URLs, reachable off the tailnet, need a hook command you provide. Set
`servedSites.publicExposeCommand` in the server's `settings.json` to the
command's argv, such as `["/usr/local/bin/expose-site"]`. T3 Code runs
`<command> expose <name> http://127.0.0.1:<port>`, with `T3_SITE_ID`,
`T3_ENVIRONMENT_ID`, `T3_SITE_THREAD_ID` and `T3_SITE_PROJECT_CWD` set, and uses the one `https://` line it prints as the
public URL; exit code 3 refuses the site. It runs
`<command> unexpose <name>` with the same variables when the site goes away.
Names are unique per T3 server, not per machine, so a hook shared by several
servers should key on `T3_ENVIRONMENT_ID` and the name. Exposed routes stay up
while T3 Code is stopped and are cleaned up when it starts again.

#### Pages from your own host

An agent can also publish a folder as a page that stays up with no server behind
it, on a host of your own. Set `servedSites.hostedCommand` in the server's
`settings.json` to the command's argv, such as `["/usr/local/bin/site-host"]`.
Pages, and development machines the command reports for a thread, show under
**Sites** wherever they were published from. A page has **Take down**. Opening one
uses a new tab.

When your command reports comments on a page, T3 Code sends each one to the
thread that published it, marked as coming from the page. It waits while the
agent works, and while the thread has a question or an approval open for you.
A page shows a place to write them when it loads `/_orch/site.js` with
`data-comments`, which your host has to serve, and marks each thing to comment
on with `data-cid="<name>"`. Agents are told to add both.

T3 Code runs the command with these arguments and reads JSON from its output,
where a site is
`{"name", "threadId", "kind": "page" | "pod", "url", "status": "live" | "asleep" | "starting" | "gone"}`
and `url` starts with `https://`:

- `publish <name> <folder>` prints the site. `T3_SITE_THREAD_ID` and
  `T3_SITE_PROJECT_CWD` name the thread and its project.
- `list` prints an array of the sites of every thread of this server, named by
  `T3_ENVIRONMENT_ID`.
- `remove <name>` takes a page down. `T3_SITE_BY=user` is set when you clicked
  **Take down**. Without it an agent asks, and `T3_SITE_THREAD_ID` names its
  thread. An agent can change its own thread's pages, and those of a thread it
  works for or that works for it.
- `events [--after <position>] [--wait <seconds>]` prints
  `{"messages": [{"key", "site", "url", "threads", "text"}], "last": <position>}`:
  the comments since that position, which T3 Code has saved. Without `--after` it
  prints only `last`. While T3 Code keeps asking, the command delivers nothing
  itself; once T3 Code stops, it takes over from that position. It leaves out of
  a later answer what it delivered itself, so no comment arrives twice. An agent
  reads each comment under a line that says it came from the page, not from you.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). T3 Code downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `t3 auth session revoke <id>`.
- If you open the T3 Code app on the host itself while a server started over SSH uses the host's default T3 home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer T3 Code version is left running, and the app explains how to stop it.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working, except for pages of a [sandbox](./sandboxes.md)).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: T3 Code lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). On Ubuntu 23.10+ or minimal Linux containers, run the one-time setup command on the host:

```sh
sudo t3 browser setup
```

This installs an AppArmor profile for Chrome's sandbox plus missing libraries and fonts. Never run the T3 server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

### Cloudflare Browser Run

Agent tabs can run on [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/),
Cloudflare's hosted Chrome, so the host stops spending memory and CPU on the
pages agents browse. Open **Settings → Browser → Cloudflare Browser Run**,
enter your Cloudflare account ID and an API token with the **Browser Rendering
Edit** permission, select **Check connection**, then turn it on. The setting
belongs to the environment, and applies to a server that runs without the
desktop app, which shows its own environment's tabs itself.

A new agent tab goes to Browser Run when its address resolves to a public
address from the host. It starts logged out: a hosted browser does not hold
your browser profiles. An agent that needs a login opens the tab with that
profile, and the tab stays on the host. `localhost`, private and tailnet
addresses, and names only the host's DNS knows also keep opening in the host's
Chrome. If Cloudflare is unreachable or refuses the token, tabs open on the
host instead.

A tab keeps the browser it opened in. In a Browser Run tab:

- Local addresses do not load, including a redirect to one, such as a sign-in
  callback on `localhost`. Agents open those in a new tab.
- Downloads are not saved.
- Sites see Cloudflare's addresses and its bot headers, and some block them.
  Turn the setting off to browse those from the host.
- The tab closes if the host sleeps or loses its connection for two minutes,
  because Cloudflare ends a browser the host stops talking to.

Cloudflare bills browser time and concurrent browsers. An environment's Browser
Run tabs share one browser, which T3 Code closes five minutes after its last
tab.

## Link another environment

Link two T3 Code machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. On the source machine, open **Settings → Environments → Linked environments → Link** (or drag from one machine's `+` to another on the Environments map, or run `t3 environment link <address> --pairing-code <code> --access <mode>`). Use **Link several…** or `--from <file>` for batch linking. Update both machines first: older versions refuse links unless **Settings → Labs → Linked environments** is on (or `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`).
2. Links are one-way (tick **Also link … back** for two-way) and do not chain. Links expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or **Forget**.

- **Access boundary**: Agents never get more permissions on the target than the link's access level or their own thread mode. Below Full access, linked agents can only modify threads they started and skip project setup scripts.
- **Delegation**: Agents can target a linked machine with `delegate_task`, or ask you to link an unlinked machine via an in-thread approval card.

### Read a linked machine's threads

Open a delegated task or thread link on a linked machine to follow it live (read-only) in the right panel without pairing your client directly. Click **Connect to interact** to pair and take action (one-click if the link has Full access and you can manage access). Files, images, and HTML renders stay on the remote machine until you connect directly.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move. Out of a [sandbox](./sandboxes.md#work-on-your-machine-for-a-while), the agent of a thread with full access moves without the card, over a link that gives full access too.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update T3 Code on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

A thread's budget moves with it, and what the thread has used so far still counts. If a budget has stopped the thread, choose **Let it go on** or raise that budget before you move it. The other machine needs a T3 Code version with thread budgets.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update T3 Code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `t3 auth --help`.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `t3 pair`, `t3 auth pairing create`, or `t3 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`, `relay:configure`). Re-pair with a fresh link to change an existing client's scopes.
- **Deregister from T3 Connect**: Open your account menu → **T3 Connect → Deregister** (or `t3 connect unlink` / `t3 connect logout` on CLI hosts). Idle tunnels are automatically cleaned up after 5–10 minutes offline and recreated on reconnect (hosts on older versions offline for 7+ days need an update first).
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same T3 home, **Open in** still works locally).

## Troubleshooting

See [T3 Connect troubleshooting](./t3-connect-troubleshooting.md) for step-by-step connection diagnostics, and [Outside agents](./outside-agents.md) for MCP connections.
