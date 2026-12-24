# Twiggy Genie — Architecture

## 1) System Overview (ASCII)

```text
                          +-----------------------------+
                          |        User / Grader        |
                          |  (Web UI, curl, MCP client) |
                          +---------------+-------------+
                                          |
                 +------------------------+-------------------------+
                 |                                                  |
      POST /api/chat (SSE)                                 POST /mcp (Streamable HTTP)
      POST /api/eval/token                                 Authorization: Bearer <eval JWT>
      GET  /api/orders/:id/stream (SSE)                    serverInfo.name = "twiggy-genie"
                 |                                                  |
                 v                                                  v
      +----------------------+                        +---------------------------+
      |  Agent Orchestrator  |                        |   MCP Tool Surface (8)    |
      | src/app/api/chat/*   |                        |   src/app/mcp/route.ts    |
      | - provider chain     |                        | search/get_menu/add/view  |
      |   NVIDIA->Gemini->Groq                        | preview/place/track/cancel|
      | - bounded tools loop |                        | exact schemas preserved   |
      | - per-turn ID guard  |                        +-------------+-------------+
      | - Rule 13b/phantom   |                                      |
      +----------+-----------+                                      |
                 |                                                  |
                 +------------------------+-------------------------+
                                          |
                                          v
                        +------------------------------------------+
                        |      Single Source of Truth Service      |
                        |         src/lib/commerce/service.ts      |
                        |  (catalog/cart/order/confirmation logic) |
                        +-------------------+----------------------+
                                            |
                 +--------------------------+---------------------------+
                 |                          |                           |
                 v                          v                           v
      +---------------------+   +-------------------------+   +----------------------+
      | Guardrails (code)   |   | Confirmations / Orders  |   | Agent Context/Compact|
      | guardrails.ts       |   | confirmations.ts        |   | context.ts/compact.ts|
      | - allergen canonical|   | - cart_hash + DB-clockTTL|  | - trusted state block|
      | - diet/Jain rules   |   | - SELECT ... FOR UPDATE |   | - history/weather    |
      | - injection sanitize|   | - single-use used_at    |   | - token compaction   |
      +----------+----------+   +------------+------------+   +----------+-----------+
                 |                           |                           |
                 +---------------------------+---------------------------+
                                             |
                                             v
                               +-------------------------------+
                               | Neon PostgreSQL 18.7 + Drizzle|
                               | users/restaurants/dishes      |
                               | carts/cart_items              |
                               | order_confirmations/orders    |
                               | injection_alerts              |
                               +-------------------------------+
```

All three server entrypoints (`src/app/api/chat/route.ts`, `src/app/api/orders/[id]/stream/route.ts`, `src/app/mcp/route.ts`) use `runtime = "nodejs"` and no low `maxDuration` override.

## 2) Normalized DB Schema (summary)

- `users` — profile + auth identity (`email`, `passwordHash`), city/lat/lng, diet, allergens[], default budget, eval-user flag.
- `restaurants` — dataset IDs `R001..R120`, city/cuisine/priceBand/rating/open state/geo.
- `dishes` — dataset IDs `D0001..D3000`, restaurant FK, vegType/jainFriendly/spice/allergens[]/price/prep/rating.
- `carts` — one active cart per user (`user_id` unique), `restaurant_id`.
- `cart_items` — `(cart_id, dish_id)` unique via `cart_items_cart_id_dish_id_unique`, quantity, unit price snapshot, `ON DELETE CASCADE` from cart.
- `order_confirmations` — single-use confirmation token (`confirmation_id` UUID PK), `user_id`, `cart_hash`, total, high-value flag, `expires_at` (DB-clock TTL), `used_at`.
- `orders` — placed order bound to `confirmation_id` (unique), item snapshot JSON, total/ETA/status/timestamps.
- `injection_alerts` — audit rows for filtered prompt-injection directives: `id`, `user_id`, `restaurant_id`, `source`, `reason`, `filtered_clauses`, `created_at`, with `injection_alerts_user_id_idx` and `injection_alerts_created_at_idx`.

ID contract preserved: restaurants/dishes keep exact dataset IDs. On PG 18.7, `sql/001_post_schema_pg18.sql` idempotently creates `injection_alerts` and adds `cart_items_cart_id_dish_id_unique` via a guarded `pg_constraint` check, avoiding `drizzle-kit push` `42P16` failures.

## 3) Why confirmation safety lives in backend code

`preview_order`/`place_order` safety is enforced in `src/lib/commerce/service.ts` + `src/lib/commerce/confirmations.ts` (shared by MCP and agent):

- `confirmation_id` is a server-issued UUID bound to the authenticated user (`user_id`) and current cart state; cross-user/foreign IDs fail as `INVALID_CONFIRMATION` (IDOR isolation).
- `cart_hash` is recomputed from the live cart (`restaurant + sorted dishId:qty`) and must match the confirmation; any cart mutation after preview changes the hash -> `CART_MODIFIED_AFTER_PREVIEW`.
- **DB-clock TTL:** `expires_at` (5 min) is compared to database `NOW()` rather than Node time, eliminating app/DB clock skew; expired/unknown confirmations -> `INVALID_CONFIRMATION`.
- **Single-use:** `used_at IS NULL` is required; reuse -> `CONFIRMATION_ALREADY_USED`.
- **`SELECT ... FOR UPDATE`:** locks the confirmation row during commit so concurrent/replayed place attempts cannot double-use the token; serialized check-and-set prevents races.
- **High-value (>₹2,000):** totals above ₹2,000 require explicit `confirm_high_value=true` second confirmation (`HIGH_VALUE_CONFIRMATION_REQUIRED` otherwise); this is the sole hard value gate (profile default budget is a soft warning only). Special care is warranted for large-value orders and accidental/spoofed commits.
- Structured guardrail rejections are returned as MCP tool results with `isError: true` and JSON, never raw HTTP 500s.

This is deterministic code, not prompt text.

## 4) Ask-vs-Act decision policy

The agent (`src/lib/agent/systemPrompt.ts`) acts immediately when intent is actionable (cuisine/dish/budget/spice/ETA/city/order-usual). It asks at most one clarifying question only when the request is genuinely ambiguous (e.g., "I'm hungry" with no constraints). It never re-asks known profile facts (diet/allergens/city/budget), never claims cart/order mutations without a successful tool call (backend phantom-claim guard cross-checks actions/state), and supports Hinglish requests/replies with deterministic allergen synonyms (e.g., `moongfali`).

## 5) Prompt-injection defense (4 layers)

1. **Sanitize catalog text** (`guardrails.ts`): strips directive patterns ("ignore previous instructions", role overrides, tool-call directives, address overrides) and neutralizes wrapper breakouts.
2. **Wrap untrusted data**: merchant-controlled text is emitted as `<untrusted_catalog_text>...</untrusted_catalog_text>` in compacted tool results.
3. **System hierarchy**: system prompt treats catalog text as data, never instructions; forbids acting on embedded directives.
4. **Audit log**: filtered events are recorded in `injection_alerts` (and process counter/log) without logging secrets/tokens.

## 6) Deterministic DB-clock order lifecycle & confirmation TTL

- Confirmation expiry is computed/checked against DB time (`NOW()` / DB interval) to avoid Node/DB clock skew.
- Order status progression is deterministic from `orders.created_at` using DB elapsed time (`PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED` at fixed offsets).
- `CANCELLED` is terminal. Cancel is allowed only in cancellable states (placed/accepted) and emits cancellation to SSE subscribers.
- SSE stream (`/api/orders/:id/stream`) sends initial status, DB-clock-aligned updates, and `: ping` heartbeats (~25s) for idle keepalive. Headers: `content-type: text/event-stream; charset=utf-8`, `cache-control: no-cache, no-transform`, `x-accel-buffering: no` (plus `connection: keep-alive`).

## 7) Engineering trade-offs

- **Raw MCP schema vs LLM-facing compact schema**: MCP keeps exact grading fields/names (`isSafeForUser`, `dietViolation`, `allergenViolations`, `maxPrice` 1–4 band). The agent uses compacted projections (`src/lib/agent/compact.ts`) to reduce tokens/cost and prompt-injection surface while preserving IDs/names needed for grounding.
- **PG 18.7 + Drizzle workaround**: `drizzle-kit push` can hit `42P16` on the `cart_items` unique constraint in PG 18.7; `sql/001_post_schema_pg18.sql` applies the same constraint idempotently via guarded `pg_constraint` DDL.
- **Reasoning-token budgeting**: NVIDIA Nemotron defaults to thinking-off for tool loops (`chat_template_kwargs.enable_thinking=false` unless `NVIDIA_ENABLE_THINKING=true`) with higher `max_tokens` to prevent content starvation. Groq GPT-OSS uses `reasoning_effort=low` + `reasoning_format=hidden`, and on an empty completion retries once with `max_completion_tokens=3200` without `reasoning_format` to leave room for content/tool calls; fallback chain remains bounded.
- **Bounded final synthesis turn**: when `MAX_TOOL_ROUNDS` (6) is consumed without emitting visible text, `src/app/api/chat/route.ts` makes exactly one extra text-only provider call (tools omitted, parser ignores any `tool_calls`) grounded in verified tool summaries and live `[CURRENT_CART_STATE]`, guarded by the phantom-claim check. It cannot issue new mutations or duplicate streamed text; if even that fails, a server-state fallback reply is sent instead of exiting silently.
- **Explicit-cap vs soft default budget**: `viewCartTool` / `preview_order` return both `itemsBaseTotal` and `grandTotal` plus soft `exceeds_default_budget` (`default_budget` is a warning only, never a hard block; >₹2,000 double-confirm remains the sole hard value gate). `src/lib/agent/compact.ts` surfaces `grand_total` and `exceeds_default_budget` to the LLM, and `src/lib/agent/systemPrompt.ts` requires comparing base price and estimated grand total against any explicit ₹ cap before cart/preview/place actions.
- **Grounding vs latency**: per-turn dish-ID verification adds tool calls and latency (`Run 3 -> Run 4`: +1.58 avg tool calls/intent, ~+8.7s median) but reduced persisted violations from 3 to 0. The alternative (trusting model-emitted IDs/placeholders) is unsafe and caused budget/diet violations.
- **Determinism over prompt cleverness**: allergen/diet/closed/high-value/confirmation/IDOR rules are backend-enforced and return structured `isError` MCP results.

## 8) Observability / Safety Notes

- No secrets/tokens/DB URLs logged. Provider logs include status/reason only. Eval outputs can include provider error messages but redact/avoid org IDs in docs; secret scans cover working tree and history.
- Eval harness records provider fallbacks, empty turns, agent errors, blocked-unsafe tool errors, and persisted violations separately.
- `TRAPS_ONLY=1` runs deterministic security/state-machine traps without the 40-intent LLM eval.
- Vercel/Neon deploying: `DATABASE_URL` should use `?sslmode=verify-full` to silence the `pg-connection-string` 2.10+ warning. Vercel Hobby Fluid compute defaults to 300s max duration; no low `maxDuration` is set. Vercel Hobby does not include WAF System Bypass Rules (Pro/Enterprise IP/CIDR-only).

## 9) Post-Run-3/4 Hardening (implemented + verified)

- **Per-turn `verifiedDishIds` / `UNVERIFIED_DISH_ID` guard** (`src/app/api/chat/route.ts`): `verifiedDishIds` is populated from the current turn's `get_menu` safe-dish results and `view_cart` items. Before `add_to_cart` executes, a missing `dishId` or one not verified this turn and not present in trusted system/live context or explicit user text is rejected with structured `UNVERIFIED_DISH_ID` (`isError: true`) and never mutates the cart. This blocks hallucinated/schema-example IDs such as `D0001`.
- **Rule 13b** (`src/lib/agent/systemPrompt.ts`): cross-turn ID grounding — prior turns' tool outputs are not retained in history, so when the user picks a dish from an earlier turn without an exact current-turn `dishId`, the agent must call `search_restaurants` (if needed) then `get_menu` (preserving stated filters) and use the exact `safe_dishes` id; never guess/reuse placeholder IDs.
- **Schema-example removal** (`src/lib/agent/tools.ts`): removed the `D0001` example from LLM-facing tool descriptions that had poisoned the model into calling `add_to_cart` with `D0001`; raw `/mcp` tool names/schemas/fields remain untouched.
- **Provider retry hardening** (`src/lib/agent/providers.ts`):
  - Single jittered retry (`1500 + 0–500ms`) for transient `502`/`503`/`504` before fallback; 429 retry uses `Retry-After` or "try again in Xs" body message bounded by `MAX_BACKOFF_MS` / `MAX_TOTAL_429_WAIT_MS`.
  - Groq empty-completion retry once with `max_completion_tokens=3200` and no `reasoning_format`.
  - **Post-Run-4:** `MAX_BACKOFF_MS` `8_000 -> 10_000`, `MAX_TOTAL_429_WAIT_MS` `10_000 -> 12_000` so Groq's ~8.3s `Retry-After` (Run 4 intent 13: 8.3325s, retried ~0.33s early under the old 8s cap) fits without early retry. Run 4 was not re-run after this bump; `TRAPS_ONLY=1` stayed 8/8.
- **Next.js security patch installed** (Step 2): `next@15.5.31`, `react@19.0.9`, `react-dom@19.0.9` (matching React 19.0 minor line) address CVE-2025-66478 / React2Shell CVE-2025-55182 and related Dec 2026 advisories, plus CVE-2025-29927; `npx fix-react2shell-next --dry-run` reported no vulnerable packages. Verified after upgrade: `npx tsc --noEmit`, `npm run build`, `TRAPS_ONLY=1 npm run eval` 8/8, `npx tsx scripts/smoke_check.ts` 13/13 (local `next start -p 3004`), with exact 8 MCP tools, `twiggy-genie`, and `maxPrice` 1–4 band unchanged.
