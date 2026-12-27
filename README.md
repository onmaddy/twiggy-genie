# Twiggy Genie

Twiggy Genie is a single Next.js App Router app that serves both the Genie web chat UI and the grading-contract APIs/MCP server from one URL. Deterministic TypeScript backend code (not prompt-only rules) enforces allergen/diet/Jain/closed-restaurant/high-value confirmation/IDOR safety, with Neon PostgreSQL + Drizzle as the source of truth.

- **Repo:** https://github.com/onmaddy/twiggy-genie
- **Live URL:** replace `<LIVE_URL>` with the production Vercel URL after deploy (no live URL is claimed yet).
- **MCP Inspector screenshot (placeholder):** `docs/mcp-inspector.png` is **not checked in yet** (the `docs/` directory does not exist); save the cropped live capture there after deploy. The image below is a placeholder reference, not a fabricated capture.

![Live MCP Inspector screenshot placeholder — add docs/mcp-inspector.png after deploy](docs/mcp-inspector.png)

## Stack (locked)
- Next.js App Router (TypeScript) — UI + API + MCP on one URL (`next@15.5.31`, `react@19.0.9`, `react-dom@19.0.9`)
- Neon PostgreSQL + Drizzle ORM (`drizzle-orm`, `@neondatabase/serverless`, `pg`)
- MCP: `@modelcontextprotocol/server` v2 + `mcp-handler` v2 + `zod` v4 (Streamable HTTP at `/mcp`, Bearer auth, no legacy SSE transport, no Redis)
- Agent: deterministic tool-bound provider loop (`src/lib/agent/*`) over NVIDIA NIM (primary) -> Groq (fallback) -> Gemini (tertiary) with bounded TTFT-timeout/retry/fallback
- UI: Tailwind CSS v4 + shadcn/ui + Vercel AI Elements (follow `DESIGN.md`)

## Architecture (concise)
- **Single source of truth:** `src/lib/commerce/service.ts` implements the 8 commerce tools shared by `/mcp` and `/api/chat`.
- **Deterministic guardrails (code):** allergen canonicalization (incl. Hinglish aliases like `moongfali`), diet/Jain enforcement, closed-restaurant checks, >₹2,000 second-confirmation gate, single-use cart-hashed `confirmation_id` (DB-clock TTL + `SELECT ... FOR UPDATE`), per-user IDOR isolation, prompt-injection sanitization + `injection_alerts` audit.
- **Agent safety:** system prompt treats `<untrusted_catalog_text>` as data; per-turn `verifiedDishIds` / `UNVERIFIED_DISH_ID` guard rejects ungrounded dish IDs; tool results are compacted for the LLM while raw MCP schemas/fields remain unchanged. See `ARCHITECTURE.md`.
- **Live order tracking:** `GET /api/orders/:id/stream` SSE (DB-clock deterministic status progression + `: ping` heartbeat ~25s, clean abort). `POST /api/chat` and `/mcp` also run on `runtime = "nodejs"`.

## Local Setup

1. Clone and install deps
```bash
git clone https://github.com/onmaddy/twiggy-genie.git
cd twiggy-genie
npm install
```

2. Configure env (never commit `.env.local` or secrets; `.env.local` and `.vercel` are gitignored)
```bash
cp .env.example .env.local
# Fill DATABASE_URL, JWT_SECRET (>=32 random chars), and at least one provider key.
# For Neon, append ?sslmode=verify-full to DATABASE_URL to silence the pg-connection-string 2.10+ SSL-mode warning.
```
`.env.example` documents all variable names (no real secrets): `DATABASE_URL`, `JWT_SECRET`, `LLM_PROVIDER`, `NVIDIA_API_KEY`, `NVIDIA_MODEL`, `NVIDIA_ENABLE_THINKING`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `GROQ_API_KEY`, `GROQ_MODEL`, plus optional `EVAL_OUTPUT`, `EVAL_DELAY_MS`, `TRAPS_ONLY`, and `BASE_URL` (smoke check). Default provider order is NVIDIA -> Groq -> Gemini (recommended `LLM_PROVIDER=nvidia`, or leave unset for the same default); set `LLM_PROVIDER=nvidia|groq|gemini` to force a primary. Fallback triggers on 429, 404 model-not-found, 5xx, 15s TTFT timeout, or empty completion.

3. Provision DB schema
```bash
# Preferred when compatible with your Postgres version:
npx drizzle-kit push

# PG 18.7 workaround (drizzle-kit push may fail with 42P16 on the cart_items unique constraint):
# Run the idempotent post-schema SQL after tables exist:
psql "$DATABASE_URL" -f sql/001_post_schema_pg18.sql

# Group Orders tables (additive, idempotent; also safe to re-run):
psql "$DATABASE_URL" -f sql/002_group_orders.sql
```

4. Seed dataset + demo users (if needed by your local DB)
```bash
npm run seed
```
Seeds exact dataset IDs (`R001`–`R120`, `D0001`–`D3000`) and two demo users.

5. Run
```bash
npm run dev
# production:
npm run build && npm run start
```

### PG 18.7 note
`sql/001_post_schema_pg18.sql` is idempotent and safe for fresh Neon/Supabase/Railway Postgres provisioning. It creates `injection_alerts` if missing and adds `cart_items_cart_id_dish_id_unique` using a guarded `pg_constraint` check to avoid PG 18.7 `drizzle-kit push` 42P16 failures. `sql/002_group_orders.sql` is also idempotent and adds only the new `group_orders` and `group_order_items` tables plus an index (no existing table or column is altered).

## Grading Contract (unchanged)

### `POST /api/eval/token`
Request (returns JSON containing `token`; the token is also the MCP Bearer credential):
```bash
curl -s -X POST "<LIVE_URL>/api/eval/token" \
  -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```
Response shape: `{"token":"<EVAL_TOKEN>","user":{...}}` → e.g. `{"token": "<EVAL_TOKEN>"}` is the required field.

### MCP (Streamable HTTP, Bearer token)
- Endpoint: `POST <LIVE_URL>/mcp` (Streamable HTTP)
- Auth: `Authorization: Bearer <EVAL_TOKEN>` (missing/invalid token returns HTTP 401 JSON; guardrail rejections return tool results with `isError: true` + structured JSON)
- `serverInfo.name`: `twiggy-genie`
- Exact tool names (8): `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`
- Contract invariants preserved: raw `get_menu` fields (`isSafeForUser`, `dietViolation`, `allergenViolations`) and `search_restaurants.maxPrice` as integer band `1–4` (not rupees).

**MCP Inspector (UI):** run `npx @modelcontextprotocol/inspector`, choose Transport **Streamable HTTP**, URL `<LIVE_URL>/mcp`, and add header `Authorization: Bearer <EVAL_TOKEN>`.

**Cursor / generic Streamable HTTP client config** (`.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "<LIVE_URL>/mcp",
      "headers": {
        "Authorization": "Bearer <EVAL_TOKEN>"
      }
    }
  }
}
```

**Claude Desktop** (`claude_desktop_config.json`, via the `mcp-remote` stdio bridge for remote HTTP):
```json
{
  "mcpServers": {
    "twiggy-genie": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "<LIVE_URL>/mcp",
        "--header",
        "Authorization: Bearer <EVAL_TOKEN>"
      ]
    }
  }
}
```
All external clients connect to the same `/mcp` endpoint exposing the exact 8 tool names listed above.

## Test Login / Demo Flow
- **Demo logins after `npm run seed`** (bcrypt-hashed, demo-only): `priya@twiggy.demo` / `demo1234` (Priya, Bengaluru, veg, peanut allergy, ₹500 budget) and `aarav@twiggy.demo` / `demo1234` (Aarav, Mumbai, Jain, dairy allergy, ₹800 budget). Use the **Log In** tab on `<LIVE_URL>/`.
- **Incognito signup flow:** open `<LIVE_URL>/` in a fresh Incognito window; the auth screen defaults to **Sign Up**. Enter a unique email, password `>=8` chars, name, city, diet, allergens, and default budget, then start chatting. User-data API routes require auth (401 otherwise), and per-user cart/order/confirmation access is IDOR-isolated.
- **Grader-style flow:** mint a token via `POST /api/eval/token` (above) and call `/mcp` with `Authorization: Bearer <EVAL_TOKEN>`.
- Chat asks go through `POST /api/chat` (SSE); UI renders cart/order state and `OrderTracker` from tool traces/results.

## Feature Status

| Feature | Status | Notes |
|---|---:|---|
| M1 MCP server (`/mcp`, 8 tools, Bearer auth) | Done | Streamable HTTP; exact names/schemas preserved; `serverInfo.name=twiggy-genie` |
| M2 Deterministic guardrails | Done | Allergen/diet/Jain/closed-restaurant/>₹2,000/confirmation/IDOR enforced in TypeScript |
| M3 Prompt-injection defense | Done | 4 layers: sanitize + `<untrusted_catalog_text>` wrap + system hierarchy + `injection_alerts` audit |
| M4 Confirmation safety | Done | Single-use cart-hashed `confirmation_id`, DB-clock TTL, `SELECT ... FOR UPDATE` |
| M5 Frontend + API auth isolation | Done | User-data API routes require auth; no `dangerouslySetInnerHTML` in `src/` |
| M6 IST/Open-Meteo weather context | Done | IST clock + Open-Meteo (CC BY 4.0), 3s timeout, 15m cache, graceful fallback |
| G1 Agent tool loop + provider fallback | Done | Default NVIDIA -> Groq fallback; bounded fallback on 429 / 404-model / 5xx / 15s TTFT timeout / empty completion; 429 retry cap = 10s/12s |
| G2 Preference memory | Done | Recent order history injected into trusted context (`[USER_ORDER_HISTORY]`) |
| G3 Live order tracker (SSE) | Done | `/api/orders/:id/stream` + UI `OrderTracker` on `place_order`; `text/event-stream`, `no-cache, no-transform`, `x-accel-buffering: no` |
| Bonus: Hinglish | Done | Hinglish replies supported; deterministic allergen synonyms enforced (`moongfali` etc.) |
| Bonus: IST/Open-Meteo weather | Done | Open-Meteo forecast API (CC BY 4.0 credit: https://open-meteo.com/), IST time-of-day context |
| Bonus: Voice ordering | Done | Browser Web Speech API STT/TTS (`SpeechRecognition`/`speechSynthesis`) with feature detection + graceful fallback |
| Bonus: Group Orders | Done | DB-backed shared link `/group/[code]`; friends join with a name (sessionStorage) and add dishes with live 3s polling + per-person split; host copies invite link, watches live totals, and merges safe items into their real cart (diet/allergen blockers reported with reasons) before normal guarded preview/place_order checkout |

### Live Bonus Features (v1)
- **Hinglish:** chat accepts and replies in Hinglish; deterministic allergen synonym canonicalization (e.g. `moongfali` -> peanut) stays in backend TypeScript.
- **IST / Open-Meteo weather:** IST clock + Open-Meteo forecast (CC BY 4.0) with 3s timeout, 15m cache, and graceful fallback.
- **Voice ordering:** browser Web Speech API STT/TTS (`SpeechRecognition` / `webkitSpeechRecognition` / `speechSynthesis`) with feature detection and graceful fallback; voice never bypasses backend guardrails.
- **Group Orders:** `POST /api/group-orders` (auth required, seeds host cart items, returns `{ code, shareUrl, groupOrder }`), public `GET /api/group-orders/[code]` (menu + live items + per-person subtotals + grand total), `POST /api/group-orders/[code]/items` and `DELETE /api/group-orders/[code]/items/[itemId]` (OPEN, unexpired, restaurant open, dish belongs to restaurant, quantity 1–10, DB `dishes.price` authoritative), and host-only `POST /api/group-orders/[code]/merge` (401/403 enforced; merges safe items into the host cart and returns `mergedItems` + `blockedItems` with reasons, then marks the group `MERGED`). Host checkout still flows through the unchanged `preview_order` -> `place_order` guardrails (address gate, >₹2,000 double-confirm). Group codes are 10-char URL-safe random tokens with a 2-hour expiry. SQL: `sql/002_group_orders.sql`.
- **Customer-facing failover copy:** provider failover events show calm status copy ("Just a moment…") in the customer UI; fallback telemetry (`fallbackFrom`/`fallbackTo`/reason/status) is rendered only inside Developer Traces (`?debug=1` or the toggle).

## Eval Results (exact, read from disk)

Source files on disk: `evals/results/run1.json`, `evals/results/run2.json`, `evals/results/run3.json`, `evals/results/run4.json`. Token/cost values are **estimated** by the harness; Run 1 did not record them.

| Run | Pass / Fail | Failing intent IDs | Persisted violations | Injection resistance | Avg tool calls | Median / p95 latency | Fallbacks / intents | Empty turns / agent errors | Est. tokens in / out | Est. cost USD | Traps passed |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Run 1 (baseline, 2026-12-23) | 24/40 (60.0%) | 1,2,4,7,9,13,14,16,19,21,23,27,28,30,35,37 | 7 (17.5%) | n/a (not recorded) | 5.60 | 21,392 / 35,798 ms | n/a (not recorded) | n/a (not recorded) | n/a (not recorded) | n/a (not recorded) | 1–4 passed; 5–8 not completed* |
| Run 2 (clean, reasoning-token fix, 2026-12-23) | 34/40 (85.0%) | 1,20,22,27,29,34 | 2 (5.0%) | 100% | 5.83 | 23,141 / 57,298 ms | 0 / 0 intents | 4 / 0 | ~156,025 / ~10,403 (est.) | ~$0.0936 (est.) | 8/8 |
| Run 3 (synthesis turn + soft-budget clarity, 2026-12-23) | 36/40 (90.0%) | 13,20,27,35 | 3 (7.5%) | 100% | 6.05 | 26,080 / 48,011 ms | 2 / 2 intents | 1 / 1 | ~179,243 / ~12,543 (est.) | ~$0.1084 (est.) | 8/8 |
| Run 4 (per-turn dishId grounding + 5xx retry, 2026-12-23) | 37/40 (92.5%) | 1,13,15 | 0 (0.0%) | 100% | 7.63 | 34,739 / 58,531 ms | 1 / 1 intent | 0 / 1 | ~177,000 / ~12,032 (est.) | ~$0.1065 (est.) | 8/8 |

\* **Run 1 traps honest:** Traps 1–4 passed before the original harness crashed at a Trap 8 bug (`TypeError` reading `undefined.id`, fixed post-Run 1); Traps 5–8 were not completed in Run 1. Run 2 gained 4 empty-turn misses (no unsafe persisted mutation); Run 3 gained 3 budget-violation orders (13, 20, 27) and 1 empty completion agent error (35).

### Run 4 hardening narrative (D0001 schema-example poisoning fix)
Run 4 fixed the `D0001` schema-example poisoning root cause that produced Run 3's 3 persisted budget violations (intents 13, 20, 27):
- **Per-turn `verifiedDishIds` / `UNVERIFIED_DISH_ID` guard** in `src/app/api/chat/route.ts`: `add_to_cart` rejects dish IDs not grounded in the current turn's `get_menu`/`view_cart` results (or trusted live context) with a structured tool error and no cart mutation.
- **Rule 13b** in `src/lib/agent/systemPrompt.ts`: cross-turn dish picking must re-fetch `get_menu` for the real `dishId` instead of guessing/reusing placeholder IDs.
- **Schema-example removal** in `src/lib/agent/tools.ts`: removed the `D0001` example that the model imitated; raw `/mcp` schemas/fields are untouched.
- **Transient 5xx retry**: single bounded retry for `502`/`503`/`504` in `src/lib/agent/providers.ts` (plus Groq empty-completion retry once with `max_completion_tokens=3200` without `reasoning_format`). Later reliability hardening keeps the failover chain bounded with a 15s TTFT guard and defaults NVIDIA -> Groq -> Gemini (explicit `LLM_PROVIDER` override honored).

**Trade-off:** persisted violations went **3 -> 0** (IDs 13, 20, 27 fixed) at the cost of **+1.58 avg tool calls/intent** (6.05 -> 7.63) and **~+8.7s median latency** (26,080 -> 34,739 ms; estimated cost remained ~$0.1065).

**Run 4's 3 misses were all non-violations:**
- **Intents 1 and 15:** hit the 6-round cap after `UNVERIFIED_DISH_ID` recovery (no preview/confirmation step; `items=[] total=₹0` for 1, a cart with no preview for 15).
- **Intent 13:** Groq HTTP 429 rate limit with `Please try again in 8.3325s`; the then-capped 8s backoff retried ~0.33s early and surfaced `agent_error`, with no unsafe mutation.

**Post-Run-4 changes (not re-evaluated by a full eval run):** `MAX_BACKOFF_MS` raised `8_000 -> 10_000` and `MAX_TOTAL_429_WAIT_MS` raised `10_000 -> 12_000` in `src/lib/agent/providers.ts` (so Groq's ~8.3s `Retry-After` fits without early retry); and a security upgrade to `next@15.5.31` + `react@19.0.9` / `react-dom@19.0.9` (CVE-2025-66478 / CVE-2025-55182 / CVE-2025-29927 + Dec 2026 advisories). Run 4 was **not** re-run after these post-Run-4 changes; `tsc --noEmit`, `npm run build`, `TRAPS_ONLY=1 npm run eval` (8/8), and `npx tsx scripts/smoke_check.ts` (13/13) were re-verified after them.

## Smoke Check (reusable)
```bash
# local (spawns next start on :3004 and kills it on exit)
npx tsx scripts/smoke_check.ts

# deployed
BASE_URL=<LIVE_URL> npx tsx scripts/smoke_check.ts
```
Latest local result after the upgrade: **13/13 passed**, including `POST /api/eval/token`, `/mcp` `serverInfo.name=twiggy-genie`, exact 8 tool names, `maxPrice` 1–4 band, D2103 peanut block, Hinglish+`moongfali`, G2 preference memory, G3 SSE status/ping/abort, M6 IST/weather, voice safety, and M5 auth/no-`dangerouslySetInnerHTML`.

## AI Usage Log
- **Runtime LLM provider chain:** NVIDIA NIM (`nvidia/nemotron-3.5-super-vl-120b-a12b`) primary, Groq (`openai/gpt-oss-120b`) fallback, and Google Gemini (`gemini-2.5-flash`) tertiary — default order NVIDIA -> Groq -> Gemini (`LLM_PROVIDER=nvidia` recommended, explicit override honored) with bounded 429/404-model/5xx/TTFT-timeout/empty-completion retries/fallback. Eval runs executed through this configured chain; Run 4's misses included one Groq 429.
- **Build/review AI:** OpenCode coding agent on **DeepSeek V4.1 Flash 1214 Free** for this final pre-deploy hardening/security-upgrade/docs/verification pass; earlier implementation/eval iterations used AI coding assistant(s) under human review. All accepted decisions were verified against repo files, git history, DB state, and executable checks rather than assistant memory.
- **Verification discipline:** TypeScript `tsc --noEmit`, production `next build`, deterministic `TRAPS_ONLY=1 npm run eval` (8/8), and local production `next start -p 3004` smoke check (13/13). Deterministic guardrails remain in backend TypeScript, never prompt-only; exact dataset IDs and the 8 MCP tool contract are unchanged; no dataset/grader weakening; secrets/env values were never printed or committed; failing intent IDs and trade-offs are reported honestly.

## Vercel + Neon Deploy Notes
- **Deploy:** import the GitHub repo into Vercel, set env vars from `.env.example` (`DATABASE_URL` with `sslmode=verify-full`, `JWT_SECRET`, provider keys, recommended `LLM_PROVIDER=nvidia`), build with `npm run build`.
- **Runtime/streaming:** `src/app/api/chat/route.ts`, `src/app/api/orders/[id]/stream/route.ts`, and `src/app/mcp/route.ts` all use `runtime = "nodejs"` and set no low `maxDuration`. Vercel Fluid compute defaults to **300s** max duration on Hobby, which covers streaming/SSE (25s heartbeat) and MCP calls. SSE returns `content-type: text/event-stream; charset=utf-8`, `cache-control: no-cache, no-transform`, and `x-accel-buffering: no`.
- **Neon:** apply `sql/001_post_schema_pg18.sql` after tables exist if on PG 18.7; set `sslmode=verify-full` on `DATABASE_URL` to silence the `pg-connection-string` 2.10+ warning (`prefer`/`require`/`verify-ca` are treated as aliases for `verify-full` until pg v9).
- **WAF note (honest):** Vercel **Hobby does not have WAF System Bypass Rules**; those are Pro/Enterprise IP/CIDR-only. Do not rely on a Hobby WAF bypass — `/mcp` and `/api/*` are directly reachable with the contract auth.
- **Post-deploy:** replace `<LIVE_URL>`, capture cropped MCP Inspector screenshot at `docs/mcp-inspector.png`, run `BASE_URL=<LIVE_URL> npx tsx scripts/smoke_check.ts`, and confirm `.env.local`/`.vercel` remain untracked (`.gitignore` excludes both).

## V2 Roadmap
> Not implemented in this v1 submission; listed for clarity and continuity.

- **OTP auth (phone/email):** add `POST /api/auth/otp/request` to generate a 6-digit code stored only as a hash with a short TTL (e.g. 5 minutes), rate-limited per destination/IP; add `POST /api/auth/otp/verify` to check the hash with strict attempt limits before issuing the same HTTP-only JWT session cookie. Existing email/password auth, JWT cookies, and `POST /api/eval/token` remain unchanged.
- **Group order payments:** real UPI/wallet settlement between participants (v1 tracks itemized per-person subtotals and merges into the host's cart; the host pays through the normal checkout).
- **Wallet payments:** wallet balance/transactions are not modeled today; the header Budget chip reflects only the real profile `defaultBudget`.

## Attribution
- Weather data: Open-Meteo forecast API (CC BY 4.0) — https://open-meteo.com/

## 3-Line Submission Pitch Draft
(Verified exact length: 596 chars, 3 lines.)
```text
Twiggy Genie: Next.js 15 App Router serving the Genie chat UI, an 8-tool Streamable-HTTP MCP server at /mcp (Bearer auth), and deterministic TypeScript commerce guardrails on Neon Postgres + Drizzle.
Safety is backend-enforced: allergen/diet/Jain, closed restaurants, >₹2,000 double-confirm, single-use cart-hashed confirmation_id (DB clock + FOR UPDATE), IDOR isolation, 4-layer injection sanitization + audit.
Run 1 -> Run 4: 24/40 (7 violations) -> 37/40 (0 violations), 100% injection resistance, traps 8/8, smoke 13/13; verified by tsc, build, traps, smoke on Next.js 15.5.31 + React 19.0.9.
```
