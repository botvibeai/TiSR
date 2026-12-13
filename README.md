# TiSR

**Titanium Smart Routing for AI Gateways.**

One OpenAI-compatible endpoint for your agents. TiSR picks the lane, guards the budget, caches repeats and keeps a record.

```
Hermes agents (GCP VM)
        |
        v
https://tisr.native1api.com/v1  ->  TiSR Worker
                                      |  auth, policy, cache, budget, route
                                      +--> Cloudflare AI Gateway (Workers AI, OpenAI, Anthropic, Google)
                                      +--> direct HTTPS (APInex, CometAPI, AI/ML API)
```

## Status

This is Phase 1. It works as a router with a hard budget guard.

Working now:

- OpenAI-compatible `POST /v1/chat/completions`, streaming and non-streaming.
- Seeded provider lanes: Workers AI, APInex, CometAPI, AI/ML API.
- Entropy-based `tisr/auto` routing, plus `tisr/cheap` and `tisr/frontier`.
- Explicit lane choice by alias, e.g. `comet/gpt-5-mini`.
- Exact response cache in KV.
- Per-agent, per-tenant and global daily caps, plus request, task, minute and request-count caps.
- Atomic reservations in a Durable Object, so parallel calls cannot pass a cap.
- Loop breaker, lane cooldowns, fallback, kill switch.
- Request log in D1 and an admin API.
- mem0 Platform read and write, off the hot path.
- GitHub Actions check and Workers Builds deploy.

Not built yet: semantic cache, prompt compression, batch deflection, learned routing, billing, dashboard. See `Not built yet` at the end.

## What lives where

| Job | Cloudflare product | Note |
|---|---|---|
| API and routing | Worker | One request, one decision |
| Agent keys and usage | D1 | Hashed keys, request log |
| Exact cache | KV | 1 hour by default |
| Budget ledger | Durable Object | Holds the expected cost before the call |
| Session state | Durable Object | Last lane, prefix size, cooldowns, loop hashes |
| Provider keys, supported lanes | AI Gateway BYOK | OpenAI, Anthropic, Google, Workers AI |
| Provider keys, APInex / CometAPI / AI/ML API | Worker secrets | AI Gateway cannot call these three |
| Memory | mem0 Platform | `POST /v3/memories/search/` and `/add/` |

## Setup

You need a Cloudflare account with the `native1api.com` zone, and Node 22 or later.

### 1. Create the Cloudflare resources

```bash
npm install
npx wrangler login
npx wrangler d1 create tisr
npx wrangler kv namespace create CACHE
```

Copy the D1 `database_id` and the KV `id` into `wrangler.jsonc`. Replace `REPLACE_WITH_D1_ID` and `REPLACE_WITH_KV_ID`.

Apply the schema and seed lanes:

```bash
npx wrangler d1 migrations apply tisr --remote
```

### 2. Create the AI Gateway

In the Cloudflare dashboard, open **AI Gateway** and create a gateway with the ID `tisr`. The `AI_GATEWAY_ID` var already says `tisr`.

Add provider keys in **BYOK** for the providers you use through the gateway (OpenAI, Anthropic, Google, Workers AI). Workers AI uses your Cloudflare account, so it needs no BYOK key. You still need an authenticated gateway token.

Open the gateway **Settings**, select **Create authentication token**, and save it as the `AI_GATEWAY_TOKEN` secret. A Cloudflare API token with **AI Gateway Run** also works. The token is account-scoped: it can reach every gateway in the account, including any BYOK keys. Keep it secret.

APInex, CometAPI and AI/ML API are **not** supported by AI Gateway. Their keys go in Worker secrets, not in AI Gateway.

### 3. Set the secrets

```bash
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put AI_GATEWAY_TOKEN
npx wrangler secret put COMETAPI_API_KEY
npx wrangler secret put AIMLAPI_API_KEY
npx wrangler secret put APINEX_API_KEY
npx wrangler secret put MEM0_API_KEY
```

`ADMIN_TOKEN`: make a long random string, for example with `openssl rand -hex 32`.

Optional: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_AI_STUDIO_API_KEY`, `OPENROUTER_API_KEY` if you want the Worker to send keys to the gateway instead of BYOK.

Local development uses `.dev.vars`. Copy `.dev.vars.example` and fill it. Never commit it.

### 4. Deploy

```bash
npm run deploy
```

`wrangler.jsonc` binds the Worker to `tisr.native1api.com`. If the zone is not in this account, remove the `routes` block first and use the `*.workers.dev` URL.

For automatic deploys, connect `botvibeai/TiSR` in **Workers & Pages -> your Worker -> Settings -> Builds**. Use the repository root, build command `npm install --no-audit --no-fund`, deploy command `npx wrangler deploy`. The GitHub Action in `.github/workflows/ci.yml` only checks; it does not deploy.

### 5. Create the first agent key

```bash
curl -s https://tisr.native1api.com/admin/agents \
  -H "x-admin-token: $ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{"tenant":"botvibe","agent":"hermes-1","memory":true}'
```

The response contains `key` once. Store it.

### 6. Test

```bash
curl -s https://tisr.native1api.com/v1/chat/completions \
  -H "Authorization: Bearer $TISR_KEY" \
  -H "content-type: application/json" \
  -d '{"model":"tisr/auto","messages":[{"role":"user","content":"Say pong"}]}'
```

Response headers tell you what happened:

- `x-tisr-lane`: the lane that served the call.
- `x-tisr-cost-usd`: the charged cost.
- `x-tisr-cache`: `exact` on a cache hit.
- `x-tisr-prefix-tokens`: the size of the cached prefix block.
- `x-tisr-cached-tokens`: input tokens the provider served from its own cache.
- `x-tisr-request-id`: join this to the D1 `requests` row.

## Point Hermes at it

Use the generic OpenAI-compatible provider. Replace the direct APInex URL. This moves the call off the GCP VM IP.

```yaml
custom_providers:
  - name: "TiSR"
    base_url: "https://tisr.native1api.com/v1"
    key_env: "TISR_KEY"
    api_mode: "chat_completions"
    discover_models: true
    models:
      - "tisr/auto"
      - "tisr/cheap"
      - "tisr/frontier"
model:
  default: "tisr/auto"
  provider: "custom:tisr"
  base_url: "https://tisr.native1api.com/v1"
  context_length: 200000
```

Keep `TISR_KEY` in the Hermes environment. Do not put a provider key on the VM.

## Lanes

Prices are in USD per 1M tokens. The seed prices come from the live CometAPI catalog and public provider pages on 2026-12-12. Check them before you trust a budget report.

| Lane | Alias | Price in / out | Quality | On? |
|---|---|---|---|---|
| Workers AI Llama 3.1 8B | `cf/meta/llama-3.1-8b-instruct` | free | 1 | yes |
| Workers AI Llama 3.3 70B | `cf/meta/llama-3.3-70b-instruct-fp8-fast` | free | 2 | yes |
| APInex GLM 5.3 Flash | `apinex/free/glm-5.3-flash` | free | 2 | yes, needs top-up |
| APInex DeepSeek 4.1 Flash | `apinex/free/deepseek-v4.1-flash` | free | 2 | yes, needs top-up |
| APInex GPT-6 Luna | `apinex/free/gpt-6-luna` | free | 2 | yes, needs top-up |
| APInex Qwen 3.8 MAX | `apinex/free/qwen-3.8-max` | free | 2 | yes, needs top-up |
| APInex Gemini 3.8 Flash | `apinex/free/gemini-3.8-flash` | free | 2 | yes, needs top-up |
| CometAPI GLM 5.3 Flash | `comet/glm-5.3-flash` | 0.15 / 0.50 | 2 | yes |
| CometAPI GPT-5 nano | `comet/gpt-5-nano` | 0.05 / 0.40 | 3 | yes |
| CometAPI GPT-5 mini | `comet/gpt-5-mini` | 0.25 / 2.00 | 4 | yes |
| CometAPI Gemini 3 Flash | `comet/gemini-3-flash` | 0.50 / 3.00 | 4 | yes |
| AI/ML API GPT-4o mini | `aiml/openai/gpt-4o-mini` | 0.15 / 0.60 | 2 | yes |
| AI/ML API GPT-4.1 mini | `aiml/openai/gpt-4.1-mini` | 0.40 / 1.60 | 3 | yes |

The two CometAPI promo lanes (`comet:gpt-oss-20b-free`, `comet:kimi-k2.5`) are off until you check them.

### How `tisr/auto` picks a tier

TiSR takes the Shannon entropy of the words in the last user message. A short or repetitive prompt scores low. A long, varied one scores high. The score sets a quality tier from 1 to 4.

Every lane that can serve the request stays in the pool, including free quality-2 lanes. A lane below the tier pays $0.0005 per level in the score. A free lane still wins when the paid lane costs more than that.

`tisr/frontier` keeps a hard floor at quality 4. `tisr/cheap` has no floor.

### Prefix cache

The leading system messages plus the tool list form the prefix that providers cache. TiSR hashes that block and remembers the lane that served it for one hour. A later request with the same block goes to the same lane, even in another session. Agents that share a system prompt then share a warm prefix.

TiSR also keeps the memory block next to the newest user turn. It used to sit after the leading system messages, which changed the prefix on every turn and threw the provider cache away.

`x-tisr-prefix-tokens` shows the size of the block. `x-tisr-cached-tokens` shows how many input tokens the provider served from its own cache. The request log keeps the same count in `tokens_cached`.

### Add or change a lane

```bash
curl -s https://tisr.native1api.com/admin/lanes \
  -H "x-admin-token: $ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "provider":"comet",
    "model":"gpt-5-mini",
    "transport":"direct",
    "input_usd_per_mtok":0.25,
    "output_usd_per_mtok":2.0,
    "context_tokens":400000,
    "max_output_tokens":128000,
    "capabilities":["tools","json","vision","reasoning"],
    "quality":4,
    "enabled":true
  }'
```

New lanes start disabled. Send `"enabled": true` when you have checked the model ID and price. The router rejects a lane with no price unless `"free": true`.

## Money guard

Defaults, per agent:

| Cap | Default | Where |
|---|---|---|
| One request | $0.30 | `DEFAULT_REQUEST_USD` |
| One task | $2.00 | `DEFAULT_TASK_USD` |
| One agent, one day | $5.00 | `DEFAULT_AGENT_DAY_USD` |
| One tenant, one day | $5.00 | `DEFAULT_TENANT_DAY_USD` |
| All tenants, one day | $25.00 | `DEFAULT_GLOBAL_DAY_USD` |
| One agent, one minute | $0.50 | `DEFAULT_AGENT_MINUTE_USD` |
| One agent, tokens per minute | 500000 | `DEFAULT_AGENT_MINUTE_TOKENS` |
| Requests per agent per day | 500 | `DEFAULT_AGENT_DAY_REQUESTS` |

How it works:

1. Before a call, TiSR estimates the expected cost: the input tokens plus a share of the output cap. It no longer holds the worst case, because that blocked the next call of a normal run.
2. It takes that cost and the matching token count from a one-minute bucket. The bucket refills every millisecond and holds one minute of budget. The reservation is atomic, so twenty parallel calls cannot all pass the same dollar.
3. After the call, it settles the real usage and returns the unused credit to the bucket.
4. If the provider fails, it releases the reservation.
5. If the bucket is empty, TiSR tries the next cheaper lane. If no lane fits, it returns 429 with a `retry-after` header and logs the refused call. A day or task cap returns 402.
6. A loop breaker blocks the same request after 3 tries in 10 minutes. The per-agent request cap also stops free-lane loops.

Change the defaults in `wrangler.jsonc`, or override them for one agent with `policy.caps` when you create it. The admin agent route accepts `policy`, but the safe path is to change the env vars and redeploy.

### Stop an agent now

```bash
curl -s https://tisr.native1api.com/admin/kill \
  -H "x-admin-token: $ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{"scope":"agent","tenant_id":"botvibe","agent_id":"AGENT_ID","on":true}'
```

Use `scope: "tenant"` or `scope: "global"` for wider stops. Turn it back on with `"on": false`.

### Watch the spend

```bash
curl -s "https://tisr.native1api.com/admin/usage?agent_id=AGENT_ID&limit=50" \
  -H "x-admin-token: $ADMIN_TOKEN"

curl -s "https://tisr.native1api.com/admin/budget/botvibe" \
  -H "x-admin-token: $ADMIN_TOKEN"

curl -s "https://tisr.native1api.com/admin/savings?days=7" \
  -H "x-admin-token: $ADMIN_TOKEN"
```

### Savings meter

Each request row now stores `baseline_usd` and `tokens_cached`.

- `baseline_usd` is what the same tokens would cost on the **priciest lane that could serve the request**. A cheap pick or a cache hit shows what the work would cost without routing.
- `saved_usd` is `baseline_usd` minus `cost_usd`.
- `tokens_cached` is the input tokens the provider served from its own prompt cache.

`GET /admin/savings?days=7` returns totals, a daily series, and a breakdown by lane. Add `tenant_id` or `agent_id` to narrow the window. `days` is 1 to 90.

`GET /admin/dashboard` serves a small HTML page. The page asks for the admin token and calls `/admin/savings`. The page itself holds no data.

### Revoke a key

```bash
curl -s https://tisr.native1api.com/admin/keys/revoke \
  -H "x-admin-token: $ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{"key_id":"KEY_ID"}'
```

## Memory (mem0)

TiSR calls mem0 Platform before and after a request when the agent policy has `memory: true` and `MEM0_API_KEY` is set.

- Read: `POST /v3/memories/search/` with `user_id` = tenant or `x-tisr-user`, `agent_id` = agent, `run_id` = session. Timeout 800 ms. If it fails, the request continues.
- Write: `POST /v3/memories/add/` after a successful turn, through `waitUntil`. Short turns are skipped.
- The memory block is inserted after the leading system messages, not in the tool-call sequence.
- Memory disables the exact cache for that request.
- Turn it off per request with `x-tisr-memory: off`.

mem0's free plan covers 50,000 adds and 10,000 retrievals a month when you connect your own LLM key. Give mem0 a cheap model and its own key. Do not point mem0 back at TiSR with memory on, or you can create a write loop.

## The APInex 403

The VM gets Cloudflare `403 Attention Required` on `api.apinex.bond` before the key is checked. That is bot protection on the APInex zone, not an auth problem.

TiSR moves the call to Cloudflare egress, so the VM IP is no longer the caller. That may be enough. It is not guaranteed, because APInex can also block datacenter and server-to-server traffic.

If APInex still returns 403 through TiSR:

1. Check the response headers. A `cf-ray` header confirms Cloudflare blocked it.
2. Ask APInex support to allow the request, or use a lane they support.
3. Keep the VM out of the provider path. Do not rotate VM IPs. That looks like abuse and can ban the account.

The APInex free allowance also needs a $7 top-up and a daily check-in. Your balance is $0.00, so expect those lanes to fail until you top up. CometAPI and AI/ML API are the funded lanes now.

## Local development

```bash
npm run typecheck
npm test
npx wrangler d1 migrations apply tisr --local
npm run dev
```

The local run uses a placeholder D1 ID and KV ID. That is fine for local SQLite. For a remote deploy, use the real IDs.

## Repo layout

```
src/index.ts              Worker entry
src/routes/chat.ts        OpenAI-compatible chat, cache, budget, fallback, stream settle
src/routes/admin.ts       Agent keys, lanes, usage, budget, kill switch
src/routes/models.ts      /v1/models
src/core/router.ts        Lane filters and cost scoring
src/core/prefix.ts        Prefix fingerprint and prefix to lane map
src/core/cost.ts          Token and USD math
src/core/dispatch.ts      Gateway and direct provider calls
src/do/budget-ledger.ts   Atomic reservations and spend windows
src/do/session-state.ts   Lane affinity, cooldowns, loop hashes
migrations/0001_init.sql  Tables and seeded lanes
migrations/0002_savings.sql  Baseline cost and cached-token columns
test/                     Pure cost and routing tests
```

## Not built yet

- Semantic cache with Vectorize.
- Prompt compression. Rules-based pruning only, later.
- Confidence cascade and a learned classifier.
- Batch API deflection.
- Billing tiers.
- Automatic price sync from provider catalogs.
- Per-provider request limiter. The router reacts to 429 and sets a cooldown; it does not yet keep an exact RPM token bucket.
- ZDR lanes. The `zdr` column and the `x-tisr-data-class: sensitive` check exist, but no seeded lane is marked ZDR, so sensitive requests fail closed.

## Safety notes

- The three aggregators are resellers. Accounts can be banned and prepaid balance can be lost. Keep small balances and keep an official paid lane as fallback.
- Never send secrets or personal data through a reseller lane. Mark those requests `x-tisr-data-class: sensitive`; they will fail closed until you add a ZDR lane.
- The free APInex lanes share 15 RPM across the whole account. They cannot carry agent fan-out.
- AI Gateway spend policies are a useful second layer, but they are estimated and cached responses skip them. The Durable Object ledger is the hard guard.
- The Worker holds the expected cost, not the actual output. A client that disconnects can still be billed by the provider. TiSR settles the estimate in that case.
