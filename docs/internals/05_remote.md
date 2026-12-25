# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. Direct access, Tailscale,
SSH, and T3 Connect change how the client reaches the server; they do not introduce a different
execution model.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`t3code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `T3-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Lending compute is a right of its own, apart from a link's access.** An administrator gives it per
  link. It can go with a read-only link because it opens the lending machine's sandboxes and nothing
  on the machine itself. The lending server therefore trusts no owner, price or provider the caller
  names: it picks those itself, and answers "not found" for any sandbox that its own record doesn't
  tie to that link. Only its own providers are lent, never those another machine lends to it, which
  also rules out loops ([`Hub.ts`](../../apps/server/src/compute/Hub.ts)).
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.
- **Linked machines' status is one hop, through the linked machine's own read.**
  [`PeerMachineRelay`](../../apps/server/src/peer/PeerMachineRelay.ts) calls the linked machine's
  `t3_machine_read` with the narrowest mode limit and no `environmentId`, so the link's session
  can do nothing else for it and the read never goes on to a machine that one links to. It asks
  for no processes, and keeps none of the buckets or thread titles the tool answers with.
- **A thread's usage is the one read that goes on over further links.** A tree can span several
  machines, and only the machine that delegated a thread is linked to where it runs. So each machine
  counts its own part and asks its own links for the rest
  ([`ThreadUsageService`](../../apps/server/src/usage/ThreadUsageService.ts)), always with the
  narrowest mode limit. A link below full access gets totals from beyond the first machine, but no
  thread names. Every hop gets less time than the one before, so a machine that sleeps far down is
  reported as not counted instead of hiding the machines in front of it.
- **A budget's lines belong to one link's session.** A linked caller names its own environment id,
  so that id proves nothing. The session does, and a new pairing gets a new one. To carry its lines
  over, the linking side shows the earlier link's token when it exchanges the new code. That token
  goes only to an address the earlier link already had, because the machine at a new address may be
  another one. There, and after Forget, nothing is carried over and the old session stays until it
  runs out or is revoked on that machine. An expired token still proves which link it was, a revoked
  one proves nothing.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through `/api/preview/tunnel` on the environment's own origin:

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.
- **The server's browser reaches a sandbox the same way.** A tab of a sandboxed thread gets a browser
  context of its own, in a Chrome apart from the one that holds the profiles, behind a proxy of its
  own: loopback names go through the tunnel's checks to that sandbox, and the rest connects from
  inside it as its job account, to public addresses only. The sandbox's own network rules hold for
  the page that way, so never connect from this machine when the sandbox can't. Never give such a tab a context that can also reach this machine: one
  `localhost` cookie jar, or one missed address, would join the sandbox to it.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).
