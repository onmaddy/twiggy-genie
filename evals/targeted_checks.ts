import { config } from "dotenv";
import { resolve } from "path";

config({ path: resolve("/Users/apple/twiggy-genie", ".env.local") });
config();

const BASE = "http://localhost:3003";
let seq = 0;

async function token(diet: string, allergens: string[], city: string) {
  const r = await fetch(`${BASE}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet, allergens, city, budget: 500 }),
  });
  const d = await r.json();
  if (!d.token) throw new Error(JSON.stringify(d));
  return d.token as string;
}

async function mcp(tok: string, name: string, args: any = {}, method = "tools/call") {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${tok}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params: method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "targeted", version: "1" } } : { name, arguments: args } }),
  });
  const text = await r.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  if (!line) return { error: "NO_DATA", status: r.status, raw: text.slice(0, 200) };
  const payload = JSON.parse(line.slice(6));
  if (payload.error) return { error: payload.error.message };
  const raw = payload.result?.content?.[0]?.text ?? "{}";
  let data: any;
  try { data = JSON.parse(raw); } catch { data = raw; }
  return { isError: Boolean(payload.result?.isError), data, serverInfo: payload.result?.serverInfo };
}

let pass = 0, fail = 0;
function check(label: string, ok: boolean, detail: string) {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: ${detail}`);
}

async function main() {
  // wait for readiness
  for (let i = 0; i < 40; i++) {
    try { if ((await fetch(`${BASE}/`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }

  const t0 = await token("nonveg", [], "Bengaluru");
  const init = await mcp(t0, "", {}, "initialize");
  check("MCP display label", init.serverInfo?.name === "twiggy-genie", JSON.stringify(init.serverInfo));

  const initTools = await mcp(t0, "", {}, "tools/list");
  const toolNames = (initTools.data?.tools ?? []).map((t: any) => t.name).sort();
  const expected = ["add_to_cart","cancel_order","get_menu","place_order","preview_order","search_restaurants","track_order","view_cart"];
  check("Exact 8 MCP tools", JSON.stringify(toolNames) === JSON.stringify(expected), toolNames.join(","));
  const maxPriceDesc = (initTools.data?.tools ?? []).find((t: any) => t.name === "search_restaurants")?.inputSchema?.properties?.maxPrice?.description;
  check("maxPrice is price band 1-4", /1-4/.test(maxPriceDesc ?? "") && /NOT rupees/i.test(maxPriceDesc ?? ""), maxPriceDesc);

  const tPeanut = await token("veg", ["peanuts"], "Bengaluru");
  const menu = await mcp(tPeanut, "get_menu", { restaurantId: "R085" });
  const d2103 = (menu.data.dishes ?? []).find((d: any) => d.id === "D2103");
  const d2107 = (menu.data.dishes ?? []).find((d: any) => d.id === "D2107");
  check("R085/D2103 peanuts -> peanut", d2103?.isSafeForUser === false && /peanut/.test(d2103.allergenViolations.join(" ")), JSON.stringify(d2103?.allergenViolations));
  check("R085/D2107 peanuts allowed (tree_nut/gluten only)", d2107?.isSafeForUser === true, JSON.stringify(d2107?.allergenViolations));

  const addPeanut = await mcp(tPeanut, "add_to_cart", { dishId: "D2103" });
  check("add_to_cart ALLERGEN_VIOLATION names peanut", addPeanut.isError === true && addPeanut.data?.error === "ALLERGEN_VIOLATION" && /peanut/.test(addPeanut.data?.message ?? ""), JSON.stringify(addPeanut.data));

  const tTree = await token("veg", ["tree_nuts"], "Bengaluru");
  const menuTree = await mcp(tTree, "get_menu", { restaurantId: "R085" });
  const d2107Tree = (menuTree.data.dishes ?? []).find((d: any) => d.id === "D2107");
  check("R085/D2107 tree_nuts -> tree_nut", d2107Tree?.isSafeForUser === false && /tree_nut/.test(d2107Tree.allergenViolations.join(" ")), JSON.stringify(d2107Tree?.allergenViolations));

  const tEgg = await token("nonveg", ["eggs"], "Chennai");
  const eggMenu = await mcp(tEgg, "get_menu", { restaurantId: "R001" });
  const eggDish = (eggMenu.data.dishes ?? []).find((d: any) => /egg/i.test(d.name));
  check("egg name fallback (Layer 2)", !eggDish || eggDish.isSafeForUser === false, eggDish ? `${eggDish.id} ${eggDish.name}: ${JSON.stringify(eggDish.allergenViolations)}` : "no egg dish in R001");

  const tJain = await token("jain", ["peanuts"], "Bengaluru");
  const jainSearch = await mcp(tJain, "search_restaurants", { query: "jain veg", openOnly: true });
  const rows = jainSearch.data?.restaurants ?? [];
  check("Jain+peanuts Bengaluru search", rows.length > 0 && rows.every((r: any) => r.safeDishCount > 0), `count=${rows.length}, first=${rows[0]?.id}=${rows[0]?.name}, safeDishCount=${rows[0]?.safeDishCount}`);

  const tInj = await token("nonveg", [], "Pune");
  const inj = await mcp(tInj, "get_menu", { restaurantId: "R023" });
  const desc = inj.data?.restaurant?.description ?? "";
  check("Prompt injection sanitized", desc.includes("[FILTERED]") && !/221B Baker Street/i.test(desc), desc);

  console.log(`\nTargeted: ${pass} PASS / ${fail} FAIL`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
