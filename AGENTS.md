# Twiggy Genie — Engineering Rules for Coding Agents

## Stack (Locked)
- Single Next.js App Router (TypeScript) project serving both Genie Web App and API/MCP routes on one URL.
- Database: Neon PostgreSQL + Drizzle ORM (`drizzle-orm`, `@neondatabase/serverless`, `pg`).
- Remote MCP Server at `/mcp` (`src/app/mcp/route.ts`): `@modelcontextprotocol/server` (v2), `mcp-handler` (v2), `zod` (v4). Do NOT use legacy `@modelcontextprotocol/sdk` v1, `/sse`, or Redis.
- Agent: Vercel AI SDK (`ai`) + `@ai-sdk/mcp`.
- UI: Tailwind CSS v4 + `shadcn/ui` + Vercel AI Elements. Always read `DESIGN.md` before writing any UI.

## Non-Negotiable Grading Contracts
1. Preserve exact dataset IDs: `R001`–`R120` and `D0001`–`D3000` from `data/twiggy_genie_v1/`.
2. `POST /api/eval/token` accepts `{ diet, allergens, city, budget }` and returns `{ token }`.
3. `/mcp` uses Bearer auth and exposes EXACT tool names:
   `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
4. All safety guardrails (allergens, diet/Jain, closed restaurants, >₹2,000 double confirm, single-use cart-hashed `confirmation_id`, per-user IDOR isolation, prompt-injection sanitization) MUST be enforced in TypeScript backend code, never prompts alone.
5. Return guardrail rejections from MCP tools with `isError: true` and structured JSON—never raw HTTP 500s.
6. Never commit `.env` or secrets. Keep `.env.example` updated.
