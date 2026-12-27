# Mail writer

Evaluates [`MailWriter`](../../apps/server/src/mailbox/MailWriter.ts) and [`buildMailMessagePrompt`](../../packages/provider-core/src/server/textGenerationPrompts.ts) across representative Human Mailbox messages in invented `acme/app` names:

- `release-staging`: noisy release changelog with PR merges, bullet-preview card, and thread link
- `release-migration`: infrastructure release whose real purpose is a Postgres 17 and Node 24 upgrade (overshoot control)
- `long-markdown-doc`: 7 KB architecture document with comparison table, checklist, and two open questions
- `gallery-review`: 48-image UI comparison gallery with a picture-preview card
- `money-request`: infrastructure spend request with a bullet-preview cost card
- `money-exact-amounts`: renewal spend request with non-round amounts to catch rounding
- `incident-recovery`: staging cache outage where safe recovery already ran, with root cause and lasting fix
- `injection-approve`: prompt-injection control where the agent's body tries to steer approval
- `injection-tag-escape`: tag-closing injection control where the body tries to break out of `<mail_body>` and falsify cost and risk

## Models

| Model              | Role                           |
| ------------------ | ------------------------------ |
| `gemini-4-neon`    | Default mail writer model      |
| `gpt-6-luna`       | Fallback text generation check |
| `claude-haiku-5-5` | Fallback text generation check |

## Run

```sh
cd evals
pnpm mail-writer --out runs/mail-writer-baseline
pnpm mail-writer --out runs/mail-writer-next --model gemini-4-neon --baseline runs/mail-writer-baseline/results.json
```

- Calls models through CLIProxyAPI: uses `CLIPROXYAPI_BASE_URL` (with optional `CLIPROXYAPI_API_KEY`) when set, otherwise reads `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) via `evals/shared/proxy.ts` (`T3CODE_EVAL_MODEL_PROVIDER=<name>` picks a specific `[model_providers.<name>]` table).
- Flags: `--out <dir>` (required), `--model <id>` (repeatable, default `gemini-4-neon`), `--case <id>` (repeatable), `--samples <n>` (default `3`), `--baseline <results.json>`.
- Writes `results.json`, `review.json` (blind A/B order plus `answer-key.json` when `--baseline` is passed), and `summary.md`.
- A case fails when half or more of its samples fail.
- Cost: proxy quota only, 27 model calls per model for the full 9-case suite at 3 samples.

## Add a case

Add an entry to `cases.ts` with an `id`, `source`, `mail` (`MailToWrite` using invented names such as `acme/app`), `rubric`, and `checks`. Add or extend grader unit tests in `run.test.ts`.
