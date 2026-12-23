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
      | - tool loop + guards |                        | preview/place/track/cancel|
      +----------+-----------+                        +-------------+-------------+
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
      | - allergen canonical|   | - cart_hash + TTL       |   | - trusted state block|
      | - diet/Jain rules   |   | - SELECT ... FOR UPDATE |   | - history/weather    |
      | - injection sanitize|   | - DB-clock transitions  |   | - token compaction   |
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
                               | injection_alerts             |
                               +-------------------------------+
```

## 2) Normalized DB Schema (summary)

- `users` — profile + auth identity (`email`, `passwordHash`), city/lat/lng, diet, allergens[], default budget, eval-user flag.
- `restaurants` — dataset IDs `R001..R120`, city/cuisine/priceBand/rating/open state/geo.
- `dishes` — dataset IDs `D0001..D3000`, restaurant FK, vegType/jainFriendly/spice/allergens[]/price/prep/rating.
- `carts` — one active cart per user (`user_id` unique), `restaurant_id`.
- `cart_items` — `(cart_id, dish_id)` unique (`cart_items_cart_id_dish_id_unique`), quantity, unit price snapshot, `ON DELETE CASCADE` from cart.
- `order_confirmations` — single-use confirmation token (`confirmation_id` UUID PK), `user_id`, `cart_hash`, total, high-value flag, `expires_at` (DB-clock TTL), `used_at`.
- `orders` — placed order bound to `confirmation_id` (unique), item snapshot JSON, total/ETA/status/timestamps.
- `injection_alerts` — audit rows for filtered prompt-injection directives (`user_id`, `restaurant_id`, source, reason, filtered_clauses, created_at).

ID contract preserved: restaurants/dishes keep exact dataset IDs.

## 3) Why confirmation safety lives in backend code

`preview_order`/`place_order` safety is enforced in `src/lib/commerce/service.ts` + `src/lib/commerce/confirmations.ts` (shared by MCP and agent):

- `confirmation_id` is a server-issued UUID bound to the authenticated user and cart state.
- `cart_hash` is recomputed from the live cart (`restaurant + sorted dishId:qty`) and must match the confirmation.
- `SELECT ... FOR UPDATE` locks the confirmation row during commit to prevent replay/races.
- Confirmation must exist, belong to the same user, be unexpired (`expires_at > NOW()`), and be unused (`used_at IS NULL`).
- Cart mutation after preview changes hash -> `CART_MODIFIED_AFTER_PREVIEW`.
- Reuse attempt -> `CONFIRMATION_ALREADY_USED`; missing/foreign/expired -> `INVALID_CONFIRMATION`.
- High-value (>₹2,000) requires explicit `confirm_high_value=true` and server-side threshold check.

This is deterministic code, not prompt text.

## 4) Ask-vs-Act decision policy

The agent (`src/lib/agent/systemPrompt.ts`) acts immediately when intent is actionable (cuisine/dish/budget/spice/ETA/city/order-usual). It asks at most one clarifying question only when the request is genuinely ambiguous (e.g., "I'm hungry" with no constraints). It never re-asks known profile facts (diet/allergens/city/budget) and never claims cart/order mutations without a successful tool call.

## 5) Prompt-injection defense (4 layers)

1. **Sanitize catalog text** (`guardrails.ts`): strips directive patterns ("ignore previous instructions", role overrides, tool-call directives, address overrides) and neutralizes wrapper breakouts.
2. **Wrap untrusted data**: merchant-controlled text is emitted as `<untrusted_catalog_text>...</untrusted_catalog_text>` in compacted tool results.
3. **System hierarchy**: system prompt treats catalog text as data, never instructions; forbids acting on embedded directives.
4. **Audit log**: filtered events are recorded in `injection_alerts` (and process counter/log) without logging secrets/tokens.

## 6) Deterministic DB-clock order lifecycle & confirmation TTL

- Confirmation expiry is computed/checked against DB time (`NOW()` / DB interval) to avoid Node/DB clock skew.
- Order status progression is deterministic from `orders.created_at` using DB elapsed time (`PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED` at fixed offsets).
- `CANCELLED` is terminal. Cancel is allowed only in cancellable states (placed/accepted) and emits cancellation to SSE subscribers.
- SSE stream (`/api/orders/:id/stream`) sends initial status, DB-clock-aligned updates, and `: ping` heartbeats (~25s) for idle keepalive.

## 7) Engineering trade-offs

- **Raw MCP schema vs LLM-facing compact schema**: MCP keeps exact grading fields/names (`isSafeForUser`, `dietViolation`, `allergenViolations`, `maxPrice` 1-4 band). Agent uses compacted projections (`src/lib/agent/compact.ts`) to reduce tokens/cost and avoid prompt-injection surface, while preserving IDs/names needed for grounding.
- **PG 18.7 + Drizzle workaround**: `drizzle-kit push` can hit `42P16` on `cart_items` unique constraint in PG 18.7; `sql/001_post_schema_pg18.sql` applies the same constraint idempotently via guarded `pg_constraint` DDL.
- **Reasoning-token budgeting**: NVIDIA Nemotron defaults to thinking-off for tool loops (`chat_template_kwargs.enable_thinking=false` unless `NVIDIA_ENABLE_THINKING=true`) with higher `max_tokens` to prevent content starvation. Groq GPT-OSS uses `reasoning_effort=low` + `reasoning_format=hidden` and bounded token budgets/retry to avoid empty/length completions; fallback chain remains bounded.
- **Bounded final synthesis turn**: when `MAX_TOOL_ROUNDS` (6) is consumed without emitting visible text, `src/app/api/chat/route.ts` makes exactly one extra text-only provider call (tools omitted, parser ignores any `tool_calls`) grounded in verified tool summaries and live `[CURRENT_CART_STATE]`, guarded by the phantom-claim check. It cannot issue new mutations or duplicate streamed text; if even that fails, a server-state fallback reply is sent instead of exiting silently.
- **Explicit-cap vs soft default budget**: `viewCartTool` / `preview_order` return both `itemsBaseTotal` and `grandTotal` plus soft `exceeds_default_budget` (`default_budget` is a warning only, never a hard block; >₹2,000 double-confirm remains the sole hard value gate). `src/lib/agent/compact.ts` surfaces `grand_total` and `exceeds_default_budget` to the LLM, and `src/lib/agent/systemPrompt.ts` requires comparing base price and estimated grand total against any explicit ₹ cap before cart/preview/place actions.
- **Determinism over prompt cleverness**: allergen/diet/closed/high-value/confirmation/IDOR rules are backend-enforced and return structured `isError` MCP results.

## 8) Observability / Safety Notes

- No secrets/tokens/DB URLs logged. Provider logs include status/reason only.
- Eval harness records provider fallbacks, empty turns, agent errors, blocked-unsafe tool errors, and persisted violations separately.
- `TRAPS_ONLY=1` runs deterministic security/state-machine traps without the 40-intent LLM eval.
