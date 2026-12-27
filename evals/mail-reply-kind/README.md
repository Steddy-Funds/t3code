# Mail reply kind

Does the human want to keep talking in this mail (`chat`), or have they settled it for now (`answer`)? A question for the agent to answer here keeps the mail open even alongside a choice. A request to do work and bring back the result is an answer. So is permission to proceed if a condition holds, even when the person expresses a worry as a question.

The eval runs [the product prompt](../../packages/provider-core/src/server/textGenerationPrompts.ts) on 94 invented replies. Twenty also have an earlier draft. All 114 inputs are graded separately. A mistaken dismissal hides a conversation that still needs a response, so the report counts it separately from an answer left open.

## Models

| Proxy model             | Role                    |
| ----------------------- | ----------------------- |
| `gemini-3.5-flash-lite` | Candidate               |
| `gpt-6-luna`            | Candidate               |
| `claude-haiku-5-5`      | Candidate               |
| `claude-sonnet-5-6`     | Independent label check |

## Run

Run from `evals/` with `CLIPROXYAPI_API_KEY` in the command environment. The default endpoint is `http://127.0.0.1:8317/v1`. Set `CLIPROXYAPI_BASE_URL` to use another CLIProxyAPI endpoint. Set `MODEL` and `JUDGE` to IDs from the table.

```sh
pnpm mail-reply-kind --route t3 --model "$MODEL" --case go --samples 1 --out runs/smoke
pnpm mail-reply-kind --route blind --model "$JUDGE" --out runs/labels
pnpm mail-reply-kind --route t3 --model "$MODEL" --concurrency 4 --out runs/before
pnpm mail-reply-kind --route t3 --model "$MODEL" --concurrency 4 --out runs/after --baseline runs/before/results.json
```

- `proxy` (default) posts directly to Chat Completions. `t3` streams through [TextGenerators](../../apps/server/src/textGeneration/TextGenerators.ts) using its OpenAI-compatible driver with in-memory settings. It needs no running T3, database or provider CLI. Both request no reasoning.
- `blind` sends only the formatted mail and reply with a separate labelling rubric. The judge sees neither the expected label nor the candidate instruction, case ID, stage or matching reply. Review disagreements before changing a label.
- Repeat `--model` or `--case` to select several. Each selected case includes its draft if any. A full run costs 342 calls per candidate (three samples) or 114 per judge (one sample) against proxy quota. `--samples` overrides either default.
- `--baseline` compares the same model, route, case, stage and sample with the same expected label. Add `--retry-missing` to reuse valid verdicts from a saved run with the same prompt and retry only missing ones.

For ten serial calls per route, leave concurrency at its default of one. The two drafts bring this set of eight replies to ten calls.

```sh
for route in proxy t3; do
  pnpm mail-reply-kind --route "$route" --model "$MODEL" --out "runs/time-$route" --samples 1 \
    --case go --case weekday --case chart-phone --case budget-refusal --case thanks \
    --case dictate-doubt --case layouts-gallery --case layouts-phone
done
```

## Read a run

`results.json` contains one row per attempt. `review.json` adds the exact input and any baseline result. `summary.md` lists every disagreement, including missing verdicts. If any verdict is missing, the command exits unsuccessfully after writing the files.

- A case passes when more than half its samples are correct. Error fractions count individual attempts. Missing verdicts have their own count and fail that sample.
- Draft stability compares each prediction with the corresponding final prediction. The report also checks it against the final **label**, including how often reusing the draft would have dismissed a chat.
- Latency runs from the call to a validated word, including completion of the response or stream. The report gives the median, nearest-rank p90 and maximum for valid verdicts. Use serial runs to measure the wait at Send.
- Token estimates use reported input and output usage only. The daily estimate assumes 100 replies with four calls each. Missing usage is excluded from the average.

## Add a case

Add an invented mail or another reply to an existing mail in [cases.ts](cases.ts). Give each reply a unique ID, the picks or typed answers if any, the reply text and its expected kind. For a draft, use an exact shorter prefix and label what it says at that point. Pair difficult examples with close alternatives that should go the other way. Run the blind check on both and the grader tests in [run.test.ts](run.test.ts).
