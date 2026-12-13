# TSP editor timing

Run from the repository root with the project's Node and Vite+ versions. Use the test resource queue on a shared host. The fixture stays in the ignored worktree directory. The original runs used TSP commit `919e60d0eed`.

```sh
unset T3CODE_PORT T3CODE_HOME
vp i
mkdir -p .t3/perf
git -C "$HOME/projects/tsp" show 919e60d0eed:examples/data-and-stores/records.tsp > .t3/perf/records.tsp
for name in typing revision replay type-through concurrency; do
  node "levers/tsp-ide-perf/$name.mjs"
done
```

The scripts report nearest-rank p50 and p95. Thread CPU excludes time waiting to run. Short samples may fall below the thread clock's resolution. The 5,000-line fixture repeats the example and truncates at the last line.

- `typing` runs the typing adapter at the end of two long files. It counts line reads and times batches of five keys. Run the shared cases separately with `node packages/client-runtime/src/tspTyping.bench.ts`.
- `revision` times an incremental sync and the matching completion snapshot. It checks the hash against the sent revision and checks an older snapshot too.
- `replay` measures filtering, applying changes and converting edits. Wire sizes are JSON payload bytes before framing, using an empty prediction history. A virtual clock models a 100 ms RPC with 150 ms and 500 ms between showing a suggestion and pressing Tab. The final prefetch is counted.
- `type-through` resolves the obsolete request at 80 ms after a matching key, before the 120 ms debounce. It counts regular requests and checks whether the suffix survived.
- `concurrency` uses the real prediction service with Effect's test clock, two independent 25 ms waits and 100 ms streams. Each trial starts three predictions for one document.

## Browser

Run `node levers/tsp-ide-perf/browser.mjs` inside the Playwright container with Chromium installed. For example, on a Linux host with cached Playwright browsers and a compatible Node binary:

```sh
docker run --rm --network none --shm-size=1g -u "$(id -u):$(id -g)" \
  -e PLAYWRIGHT_BROWSERS_PATH=/browsers -e HOME=/tmp \
  -v "$HOME/.cache/ms-playwright:/browsers:ro" -v "$(realpath "$(command -v node)"):/usr/local/bin/perf-node:ro" \
  -v "$PWD:$PWD" -w "$PWD" mcr.microsoft.com/playwright:v1.58.2-noble \
  perf-node levers/tsp-ide-perf/browser.mjs
```

The harness bundles the production React completion popup and the virtualized Pierre editor with the TSP grammar. It supplies minimal styling and substitutes translation, class joining, the command palette icon class and Markdown. It measures script through forced layout, before compositor presentation. Each filter changes the matched characters on all 200 items. It checks the last selection, scrolling, pointer indices, shrinking and expanding. The deterministic prediction provider counts requests before the synchronous edit callback. The CDP trace goes to `.t3/perf/trace.json`.

## Server

```sh
node levers/tsp-ide-perf/server.mjs /path/to/trusted/tsp 20
```

The lever starts a temporary workspace with a local TSP binary and uses the real Effect services. It drops one warmup and makes a one-character change before every completion. The calls omit the websocket and rendering. Signature help may return an empty result. Context preparation uses a new prediction session, one empty recent file and no chat. Inspect warmup fetcher outcomes for timeouts.

The outside-pipe metric subtracts the matching language-server span from each operation before ranking. The paired p95 row instead ranks the whole operation and shows the language-server time from that same sample. The pipe includes IPC and scheduling. Pushed diagnostics have no separate request span. Server thread CPU includes concurrent work on that thread and excludes the child process.

## Model pilot

```sh
node levers/tsp-ide-perf/proxy.mjs 1
node levers/tsp-ide-perf/proxy.mjs 16
```

This optional run reads the local CLIProxyAPI credential into memory and sends only example edits to the loopback proxy. It checks the model list first and stops after a rate limit. Each pair runs concurrently. Both replies finish so the report can compare first content, first parsed change and valid final edits. Production races cancel the loser. A fast reply with no usable edit cannot win this benchmark.
