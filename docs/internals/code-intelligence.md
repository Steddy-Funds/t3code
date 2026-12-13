# Code intelligence

The server runs language servers beside a project's files and answers typed
`codeIntel.*` RPCs for navigation, symbols, semantic tokens, and editing (completion, signature
help, diagnostics, formatting). This page holds the constraints
that are not visible from one file. The code is in
[`apps/server/src/codeIntel`](../../apps/server/src/codeIntel).

## Who may make a language server see what

Every `codeIntel` method, `codeIntel.syncBuffer` included, requires only the scope
`projects.readFile` requires. That holds because of three rules, and stops holding the moment one
is relaxed:

- **Nothing that lives in a workspace is executed.** The Python environment is found by reading
  `pyvenv.cfg`, `pyrightconfig.json`, `pyproject.toml`, and the worktree's `.git` pointer; no
  interpreter and no `git` process runs. TypeScript is always the server's own `typescript`
  package, never a project's `node_modules/typescript`. Automatic type acquisition, which installs
  packages from npm, is answered off. `tsp lsp` is never started with `--allow-comptime`, so it
  evaluates none of a project's comptime code. A language server that can only work by running a
  project's code does not fit here: starting one would need `terminal:operate`.
- **Files reach a language server only through the read rule.** A request names a file and a
  position, and the file is read through
  [`WorkspaceFileSystem`](../../apps/server/src/workspace/WorkspaceFileSystem.ts) under the rule
  `projects.readFile` applies. Unsaved text from any reader reaches the language server too, through
  `syncBuffer`, for a file that rule accepts. So a reader can write an `import` of a path it may not
  read and learn that file's names from completions. The user accepted that on 2026-12-13: a reader
  learns names and types, never a file's text.
- **A buffer is its connection's alone.** Buffers are kept per RPC connection
  ([`BufferStore`](../../apps/server/src/codeIntel/BufferStore.ts)) and dropped with it. A request
  naming a buffer revision is answered from that connection's buffer or not at all.

A binary is never looked up on `PATH`. `tsp` there may be TypeSpec's compiler or a task spooler, so
TSP's server is found only at the path in settings or the one its installer recorded, with the
recorded sha256 checked before it runs. `codeIntel.installServer` downloads a binary, so it is
client-guarded behind settings write. It is the only code path that reaches the network, and the
release it fetches is pinned and checked against a sha256 in the server's own table.

## Revisions, and whose text a request is about

Every answer carries the `revision` (`fileContentRevision`) of the text it was computed against,
and a client applies it only to text of that revision. A request names its text one of two ways:

- `ifRevision`: the file on disk, refused as `stale_document` when the disk holds another text.
  Diff panes, agents and read-only clients ask this way.
- `buffer`: this connection's unsaved text at that revision. The editor sends `syncBuffer` and the
  request together without waiting, so the server waits briefly for the revision to arrive, then
  answers `stale_document`. A sync is a list of changes against the last revision the server
  confirmed. A base the server does not hold answers `stale_buffer`, and the client sends the whole
  text once. A saved buffer and the file share a revision, so nothing is sent again after a save.

Under its lock a request gives the language server exactly its own text. Two clients editing one
file each get answers for their own text, at the cost of a re-parse when their texts alternate.

Pushed diagnostics are kept per document version, and a diagnostics request waits for the push
whose version is the one its text was synced under. A server that pushes without a version is
matched by arrival: the first push after the sync. Versions are never reused within a session, so
a push for a closed document's old text cannot pass for its new one.

## Traps

- **Position encoding.** Both servers choose UTF-8 when it is offered, and client offsets are
  UTF-16. Only UTF-16 is offered; a server that insists on another encoding fails to start.
- **A replaced file is `changed`, not `created`.** Neither server watches files, so the service
  watches for them. An atomic save (write a temporary file, rename it over the original) arrives
  from the OS as a new entry. TypeScript told "created" about a file it already knows keeps the old
  text. The watcher remembers the paths it has seen to tell the two apart.
- **An open document hides the disk.** A document the service opened for one request shadows later
  edits on disk. On a watcher event it is closed, which makes the disk the truth again.
- **Empty answers while loading.** A server answers `[]` while it loads a project. An empty answer
  given while the server reports progress is asked again within the request's deadline; a slow
  server during that time does not count toward the three timeouts that restart it.
- **Watch cost.** Linux needs one inotify watch a directory, from a per-user budget every process
  shares. The watcher skips dependency and build directories, gives up past 8,192 directories, and
  then checks only the files an answer points at. Third-party changes are picked up from the
  manifests that signal them (`package.json`, `pyproject.toml`, `pyvenv.cfg`, lockfiles), by
  restarting that root's server.

## Limits that differ by platform

A language server must never take memory from a provider turn. On Linux each one runs in its own
systemd scope with a memory maximum and a higher OOM score than agents, so the kernel kills it
first and alone. Elsewhere there are no scopes: TypeScript's Go runtime gets a soft heap limit
(`GOMEMLIMIT`), and ty has no such flag. On every platform a server is given this process's PID
and exits when it is gone, runs in its own process group, and is killed after a bounded grace.
