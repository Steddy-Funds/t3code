# Edit prediction

Tab completion asks a model for the next edit at the caret, in the tagged-line format of
`apps/server/src/editPrediction/EditFormats.ts`. This eval replays caret states over TSP fixtures
through a real model API and reports, per model:

- whether the reply parses, whether it writes the line the author wrote (exact), and whether its
  first eight characters after the caret are right
- first token, first edit and total time, p50 and p95, and the chained call (the edit after an
  accepted one) separately
- how often the provider reused a cached prompt prefix
- a race arm: two models asked at once, the first clean answer kept
- with `--tsp`, how often `tsp/cursorContext` answered within its 40 ms deadline right after a change

It imports the prompt, the format and the model profiles from the server, so it always tests the
text the editor sends. The context blocks a real editor adds (recent files, the thread's chat) are
left out; the TSP blocks come from the language server when `--tsp` is given.

## Cases

`cases.ts` builds them from `fixtures/shop/*.tsp`, files written for this eval: each picked code
line is cut a little before its middle, and the model should finish it. Three jump cases change a
file in one place (a new enum member, a renamed parameter, a new size) and expect the edit that
change calls for somewhere else. Add a jump case for each real miss you see in the editor.

## Run

From `evals/`, with the model API's key in `CLIPROXYAPI_API_KEY`:

```
pnpm edit-prediction --out runs/<name> [--models a,b] [--race a,b] [--case <id>] [--tsp <tsp binary>] [--base-url <url>]
```

The base URL defaults to a local CLIProxyAPI (`http://127.0.0.1:8317/v1`). Calls through it are
the pool's, not billed per call; against a paid API a full run is about 500 calls of under 3,000
tokens each.
