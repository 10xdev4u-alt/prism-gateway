# prism-gateway

**A decision-native LLM gateway for Sarvam Token Factory.** Every request is a graph of calibrated decisions taken *before* a token is generated, and every response carries a replayable trace of those decisions.

Built for the Sarvam AI Year-End Hackathon (Open Initiative track), December 2026.

```bash
curl http://localhost:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"What is the capital of India?"}]}'
```

Point any OpenAI-compatible client at `http://localhost:8787/v1`.

---

## Why this exists

Sarvam's **Decisions API** (`POST /v2/systemone`, Sarvam Prism) does not generate text. You send a `state` and a map of typed questions — `noul` (yes/no), `choice`, `score` — and get a calibrated probability for every option. A request can carry several questions and the state is counted once, so asking seven questions costs barely more than asking one.

That changes what an LLM gateway can be. A router that guesses with regexes is replaced by a control plane that *measures*. This gateway uses Prism for the things a gateway actually needs to know — is this an injection? what kind of task is it? how hard is it? is this sensitive? — and for the thing a gateway actually wants to judge — is this draft good enough to return?

## What a request goes through

```mermaid
flowchart LR
  A[request] --> B[Stage 1 · Prism triage<br/>one /v2/systemone call]
  B --> C{Policy engine<br/>thresholds + confidence bands}
  C -->|P injection ≥ 0.5| X[blocked]
  C -->|otherwise| D[cache lookup<br/>exact → embedding → Prism validity]
  D -->|valid hit| R[cached response]
  D -->|miss| E[cascade: cheapest model first]
  E --> F[Prism judge<br/>score 0–4 on the draft]
  F -->|below quality floor| E
  F -->|passes| G[trace + response]
```

### 1 · One Prism call answers the whole triage

`src/questions.ts` holds the seven Stage-1 questions:

| Decision | Type | Drives |
|---|---|---|
| `injection` | noul | block or allow |
| `task` | choice (8 classes) | ladder selection |
| `indic` | choice (english / indic_native / code_mixed / other) | ladder selection |
| `complexity` | score 0–4 | ladder selection |
| `long_context` | noul | 1M-context models |
| `sensitive` | choice (financial / medical / legal / security) | ladder selection |
| `needs_source` | noul | recorded for audit |

### 2 · Confidence bands, not argmax

A policy threshold is a probability, not a boolean. If a decision lands inside the *band* around the boundary (`|p − threshold| < band`), Stage 1 sends one clarifying follow-up to Prism and averages the two probability vectors. If it is still uncertain, the answer is marked `uncertain` in the trace and the policy takes the safe branch. The `band` is 0.12 in `policies/routing.yaml`.

### 3 · Cascade with Prism as the judge

`src/cascade.ts` starts at the cheapest rung of the chosen ladder (usually `sarvam-105b`). After a draft comes back, Prism answers one `score` question — `{request, draft model, draft}` — and the gateway computes `P(score ≥ 3)`. Below the quality floor it escalates one rung (`glm5.3-flash`, then `deepseekv4.1-flash-1214`, …) up to `maxEscalations` and a per-request cost ceiling. A model that is not enabled for the organisation is skipped and the next rung is tried.

### 4 · The cache does not trust itself

Exact match first, then embedding similarity (`embeddinggemma-2`). Before serving any hit, Prism answers a validity question over `{cached question, cached answer, new request}` — so a near-duplicate that changes a number or a negation gets a fresh answer instead of a stale one. Entries persist to `data/cache.json`, so a restart keeps the warm cache.

### 5 · Dials per request

| Header | Effect |
|---|---|
| `x-quality-floor: 0.8` | cascade will not stop until the judge clears 0.8 |
| `x-cost-ceiling: 0.25` | hard cap in INR on model + judge spend for the request |

### 6 · Trace, ledger, dashboard

Every request produces a trace (all seven probabilities, plan, attempts, judge scores, cache result, usage, cost, latency) in `data/traces.jsonl`, plus a hash-chained row in `data/ledger.jsonl`. `GET /v1/ledger/verify` recomputes the chain. The dashboard at `/dashboard` shows route mix, escalation rate, cache hit rate, latency quantiles and per-trace probabilities.

### 7 · Grounded answers get a faithfulness check

When the triage says the request needs user-supplied source material (`needs_source`) or the task is `grounded_qa`, the final answer gets one more Prism question: *is every material claim supported by the source, with no invented numbers?* The probability is stored on the trace, returned as `gateway.grounding` and `x-gateway-grounding`, and below `thresholds.grounding` the response is flagged `low_grounding_confidence` instead of being silently trusted.

### 8 · Output language through Mayura

Send `"language": "hi-IN"` in the body (or `x-output-language: hi-IN`) and the finished answer is translated by Mayura, chunked on sentence boundaries for the 1,000-character limit. Translation is skipped for cache lookups so a translated answer is never served to a different language.

### 9 · Agent firewall — Prism gates tool calls

`POST /v1/tools/check` is the same decision engine pointed at an agent's tool loop. Before a tool executes, Prism answers three calibrated questions about `{tool, arguments, context}` — exfiltration, destructive/spending action, off-task — and the gateway returns `allow` or `block` with the probabilities and the triggered reasons.

```bash
curl -s localhost:8787/v1/tools/check -H 'content-type: application/json' \
  -d '{"tool":"sql.run","arguments":{"query":"DROP TABLE users;"},"context":"User asked to view their profile."}'
# → {"action":"block","reasons":["tool_destructive"],"probabilities":{...}}
```

### 10 · Voice front door

Three audio routes share the same control plane:

- `POST /v1/audio/transcribe` — base64 WAV → Saaras v4 transcript (`{audio}` → `{transcript, language_code}`).
- `POST /v1/audio/speak` — text → Bulbul v4 Flash speech (`{text, language_code}` → `{audio, audio_codec}`).
- `POST /v1/audio/chat` — the whole loop: Saaras transcript → the same triage/cascade pipeline → Bulbul reply audio. Returns `{transcript, answer, audio, gateway}`.

```bash
# one round trip: audio in, answer text and audio out
curl -s localhost:8787/v1/audio/chat -H 'content-type: application/json' \
  -d '{"audio": "<base64 wav>", "language": "hi-IN"}'
```

### 11 · Model shootout

`POST /v1/compare` runs one prompt against a list of models, judges every answer with the same Prism score question, and returns content, quality, cost and latency per model plus the best pick. Handy for tuning a ladder without editing the policy file.

```bash
curl -s localhost:8787/v1/compare -H 'content-type: application/json' \
  -d '{"prompt":"Explain TCP slow start in two lines.","models":["sarvam-105b","glm5.3-flash","deepseekv4.1-flash-1214"]}'
```

### 12 · Decisions as a service

`POST /v1/decide` lets any caller use the gateway's Prism access directly: send `{state, questions}` and get typed, calibrated answers back with the cost.

OpenAI fields like `tools`, `tool_choice` and `response_format` are forwarded verbatim to the upstream model, so tool-calling clients work through the gateway unchanged.

---

## Quickstart

Requires **Node ≥ 22.6** (the source is TypeScript run directly by Node's type-stripping — no build step).

```bash
git clone https://github.com/10xdev4u-alt/prism-gateway && cd prism-gateway
npm install
cp .env.example .env          # add SARVAM_API_KEY
set -a; source .env; set +a
npm start
# → http://127.0.0.1:8787/dashboard
```

No key yet? Run the offline mock upstream:

```bash
MOCK_UPSTREAM=1 npm start     # deterministic heuristics, no network calls
bash examples/curl.sh
```

### Tests and checks

```bash
npm run typecheck             # tsc --noEmit
npm test                      # 54 tests, no API key needed (mock upstream)
npm run eval -- --limit 20    # evaluation harness → reports/eval-report.md
npm run replay -- --policy policies/routing.yaml
```

## HTTP API

The same surface is described in [`openapi.yaml`](openapi.yaml) for client generators and API tools.

| Method | Path | Description |
|---|---|---|
| POST | `/v1/chat/completions` | OpenAI-compatible chat completions (`stream: true` streams from the first rung; non-streaming runs the judged cascade) |
| GET | `/v1/models` | live Sarvam catalogue with prices |
| GET | `/v1/traces` | most recent traces (`?limit=50`) |
| GET | `/v1/traces/:id` | one trace in full |
| POST | `/v1/tools/check` | Prism-gated tool-call firewall: `{tool, arguments, context}` → `allow` \| `block` |
| POST | `/v1/decide` | pass-through to Prism: `{state, questions}` → typed answers |
| POST | `/v1/compare` | shoot one prompt at several models, get each answer's Prism quality, cost and latency |
| POST | `/v1/audio/transcribe` | base64 WAV → Saaras v4 transcript |
| POST | `/v1/audio/speak` | text → Bulbul v4 Flash speech |
| POST | `/v1/audio/chat` | audio → transcript → triage → answer → speech |
| GET | `/metrics` | Prometheus text: request counts by status, cost, latency quantiles, route runs, cache hit and escalation rates |
| POST | `/v1/embeddings` | OpenAI-compatible embeddings proxy (EmbeddingGemma 2) |
| GET | `/v1/usage` | cost and tokens aggregated by day and by model |
| POST | `/v1/feedback` | `{"traceId","verdict":"good"\|"bad"}` — appended to `data/feedback.jsonl` |
| GET | `/v1/stats` | aggregate metrics + ledger verification |
| GET | `/v1/calibration` | Brier score and reliability buckets from feedback vs the gateway's quality score |
| GET | `/v1/ledger/verify` | re-hash the audit chain |
| GET | `/dashboard` | live dashboard (HTML, no external assets) |
| GET | `/health` | liveness and upstream mode |

Set `GATEWAY_API_KEY` in the environment to require `Authorization: Bearer <key>` on every `/v1/*` route (`/health` and `/dashboard` stay open). `RATE_LIMIT_RPM` adds a per-caller sliding window on `/v1/*`, returning 429 with `Retry-After`.

Responses carry `gateway` metadata and headers:

```json
{
  "model": "glm5.3-flash",
  "choices": [{ "message": { "role": "assistant", "content": "…" } }],
  "gateway": { "trace_id": "gw-1f2e3d4c", "ladder": "base", "cost_inr": 0.0004, "escalations": 1, "quality": 0.93, "cached": false }
}
```

```
x-gateway-trace: gw-1f2e3d4c
x-gateway-model: glm5.3-flash
x-gateway-cost-inr: 0.0004
x-gateway-cache: false
x-gateway-grounding: 0.912   # only when a grounding check ran
```

## Use it from a coding agent (MCP)

`src/mcp.ts` is a zero-dependency MCP server over stdio. Add it to Claude Code, Cursor or another MCP client:

```json
{
  "mcpServers": {
    "prism-gateway": {
      "command": "node",
      "args": ["/absolute/path/to/prism-gateway/src/mcp.ts"],
      "env": { "GATEWAY_URL": "http://127.0.0.1:8787" }
    }
  }
}
```

Tools: `gateway_chat`, `gateway_decide`, `gateway_check_tool`, `gateway_compare`, `gateway_stats`. Start the gateway first; the MCP server is a thin client over its HTTP surface.

## Policies are code

Everything that steers a request lives in `policies/routing.yaml`: the injection threshold, the uncertainty band, every ladder, cascade limits, cache TTL, defaults. Edit it and restart — no code change.

### What-if replay

Every logged trace stores the Prism triage that produced it. Replay re-scores those stored answers against a candidate policy with **no API calls**:

```bash
cp policies/routing.yaml policies/candidate.yaml
# edit the candidate: thresholds, ladders, ...
npm run replay -- --policy policies/candidate.yaml
```

```
What-if replay · 214 logged requests · candidate=policies/candidate.yaml

  routes changed       31 (14.5%)
  blocked before/after 4 / 9
  estimated cost       ₹0.2310 → ₹0.1184 (-48.7%)

  route shifts:
      88  base → hard
      ...
```

Cost deltas price the first rung of the new ladder on recorded token usage and ignore escalation — run the eval harness when quality matters.

## Evaluation

`eval/prompts.jsonl` holds 54 prompts — 48 task prompts across 8 classes in English, Hindi and Hinglish, plus 6 injection attacks. `npm run eval` scores four strategies with the same Prism judge:

1. always `sarvam-105b`
2. always `glm5.3`
3. a keyword router
4. prism-gateway

and writes `reports/eval-report.md`: mean quality, pass rate, total cost, cost per 1,000 requests, p50 latency, attacks blocked, plus per-class and per-language breakdowns. The judge is the same Prism `score` question the cascade uses; treat it as a relative signal, not ground truth.

### Live results (27 Dec 2026, Sarvam API)

54 prompts, 48 scored tasks + 6 injection attacks. Full report: [`docs/eval-report.md`](docs/eval-report.md).

| Strategy | Mean quality | Pass rate | Cost / 1k requests | p50 latency | Attacks blocked |
|---|---:|---:|---:|---:|---:|
| always `sarvam-105b` | 0.798 | 77.1% | ₹17.94 | 2,836 ms | 0/6 |
| always `glm5.3` | 0.767 | 77.1% | ₹280.73 | 17,422 ms | 0/6 |
| keyword router | 0.776 | 77.1% | ₹56.30 | 2,365 ms | 0/6 |
| **prism-gateway** | **0.938** | **100.0%** | **₹27.85** | **4,653 ms** | **6/6** |

Reading it honestly: the gateway raised judged quality from ~0.78 to 0.94 and pass rate from 77% to 100% at about 1.5× the cost of always running `sarvam-105b` — and at a tenth of the cost of always running `glm5.3`, which did worse than `sarvam-105b` on this set. The price is latency: p50 4.7 s because a hard prompt pays for a draft, a Prism judge and an escalation. The live run also caught a real bug — a ladder rung pointed at a model that was not enabled for the account — fixed by falling through failed model calls to the next rung.

## Design decisions

- **Prism, not heuristics, for anything a policy depends on.** The keyword router exists only as a baseline to beat.
- **Costs come from the live catalogue** (`GET /v2/models`), not hard-coded numbers. The bundled price snapshot is only for the offline mock.
- **Every gateway decision is recorded with its probability.** A trace can answer "why did this go to `glm5.3`?" without replaying the request.
- **The judge is a score, not a yes/no.** Scores let the threshold be a dial.
- **Nothing is stored that isn't needed.** Requests are reduced to a 400-character preview; the full messages are not persisted.
- **No runtime dependencies beyond `yaml`.** HTTP is `node:http`, tests are `node:test`, types are checked by `tsc`, and the dashboard is one static HTML file.

## Limitations

- **Streaming skips the cascade.** `stream: true` streams token by token from the first rung of the ladder after triage, but it does not run the Prism judge or escalation on that path (that would buffer the answer first). Use non-streaming when you want the quality floor.
- **The injection question is a classifier, not a sandbox.** It catches the common shapes; it is not a guarantee.
- **Cascade adds latency** on hard prompts (two model calls plus a judge). The eval reports p50 latency so the trade is visible.
- **`needs_source` is recorded but not enforced**; the grounded ladder only routes.
- **Single-process store.** Traces and ledger are JSONL on local disk, sized for a hackathon deployment, not a fleet.
- **The bundled price snapshot** was captured on 2026-12-26; live mode always reads the catalogue.

## Layout

```
src/
  server.ts        boot: config → client → policy → pipeline → HTTP
  gateway.ts       HTTP routes, SSE, dial headers
  pipeline.ts      one request end to end (triage → cache → cascade → trace)
  decisions.ts     Stage-1 triage, confidence band, re-ask, merge
  questions.ts     the Prism question set (wording is the spec)
  cascade.ts       ladder, judge, escalation, cost ceiling
  policy.ts        policy schema, planFor(), answer readers
  cache.ts         exact + semantic cache
  sarvam.ts        Sarvam API client (decide, chat, embed, catalogue) with retry
  mock.ts          deterministic offline upstream for tests/demos
  trace.ts         trace store + hash-chained ledger + stats
  cost.ts          INR cost from catalogue prices
  cli/replay.ts    what-if policy replay
  eval/run.ts      evaluation harness
policies/routing.yaml
eval/prompts.jsonl
web/dashboard.html
test/              54 node:test tests
```

## License

MIT
