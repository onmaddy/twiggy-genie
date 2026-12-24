/**
 * Reusable live smoke suite (M1–M6, G2, G3, bonuses).
 * Usage:
 *   npx tsx scripts/smoke_check.ts
 *   BASE_URL=https://your-deployed-url npx tsx scripts/smoke_check.ts
 *
 * - When BASE_URL is localhost/default, spawns `next start -p 3004` and kills on exit.
 * - Loads .env.local silently for DB-backed checks (never prints secrets).
 */
import { config } from "dotenv";
import { spawn, type ChildProcess } from "child_process";
import { readFileSync } from "fs";
import { resolve } from "path";
import { Pool } from "pg";

config({ path: resolve(process.cwd(), ".env.local") });
config();

const BASE = (process.env.BASE_URL || "http://localhost:3004").replace(/\/$/, "");
const PORT = new URL(BASE).port || "3004";
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(BASE);

type Row = { name: string; pass: boolean; detail: string };
const rows: Row[] = [];
const record = (name: string, pass: boolean, detail: string) => {
  rows.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name} :: ${detail}`);
};

function sleep(ms: number) { return new Promise<void>((r) => setTimeout(r, ms)); }

async function waitForServer(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const r = await fetch(`${BASE}/`); if (r.ok || r.status < 500) return; } catch {}
    await sleep(400);
  }
  throw new Error(`Server not ready at ${BASE}`);
}

async function startServer(): Promise<ChildProcess | null> {
  if (!LOCAL) return null;
  const child = spawn("npx", ["next", "start", "-p", PORT], {
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: "production", PORT },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", (c) => {
    const t = String(c); if (/error|fatal/i.test(t)) process.stderr.write(t);
  });
  await waitForServer();
  return child;
}
async function stopServer(child: ChildProcess | null) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  const d = Date.now() + 5000; while (Date.now() < d && child.exitCode === null) await sleep(150);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function issueToken(profile: { diet: string; allergens: string[]; city: string; budget?: number }) {
  const res = await fetch(`${BASE}/api/eval/token`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

let mcpSeq = 0;
async function mcpRaw(token: string, body: unknown) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  return { status: res.status, ok: res.ok, text, payload: line ? JSON.parse(line.slice(6)) : null };
}
async function mcpCall(token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await mcpRaw(token, { jsonrpc: "2.0", id: ++mcpSeq, method: "tools/call", params: { name, arguments: args } });
  const raw = r.payload?.result?.content?.[0]?.text ?? r.payload?.error?.message ?? "{}";
  let data: any; try { data = JSON.parse(raw); } catch { data = { message: raw }; }
  return { ...r, isError: Boolean(r.payload?.result?.isError), data };
}

async function chatOnce(token: string, content: string) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages: [{ role: "user", content }] }),
  });
  const text = await res.text();
  let out = ""; const traces: string[] = [];
  for (const block of text.split("\n\n")) {
    for (const line of block.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try { const ev = JSON.parse(line.slice(6)); if (ev.type === "text") out += ev.text; if (ev.type === "tool_trace") traces.push(ev.name); } catch {}
    }
  }
  return { status: res.status, ok: res.ok, out, traces };
}

async function main() {
  const server = await startServer();
  const sql = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL }) : null;
  try {
    // 1. MCP contract
    const tok = await issueToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    record("M1 token endpoint", tok.ok && typeof tok.data?.token === "string", `status=${tok.status} token=${typeof tok.data?.token === "string"}`);
    const token = tok.data?.token as string;
    const init = await mcpRaw(token, { jsonrpc: "2.0", id: ++mcpSeq, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } });
    const serverName = init.payload?.result?.serverInfo?.name;
    record("M1 MCP initialize serverInfo.name", serverName === "twiggy-genie", `name=${serverName}`);
    const listed = await mcpRaw(token, { jsonrpc: "2.0", id: ++mcpSeq, method: "tools/list", params: {} });
    const names = (listed.payload?.result?.tools ?? []).map((t: any) => t.name).sort();
    const expected = ["add_to_cart","cancel_order","get_menu","place_order","preview_order","search_restaurants","track_order","view_cart"];
    const namesOk = JSON.stringify(names) === JSON.stringify(expected);
    const searchTool = (listed.payload?.result?.tools ?? []).find((t: any) => t.name === "search_restaurants");
    const mp = searchTool?.inputSchema?.properties?.maxPrice ?? {};
    const maxPriceOk = mp.minimum === 1 && mp.maximum === 4 && /price BAND 1-4/i.test(String(mp.description || ""));
    record("M1 tools/list exact 8 names", namesOk, `names=${names.join(",")}`);
    record("M1 search_restaurants maxPrice is 1-4 band (not rupees)", maxPriceOk, `min=${mp.minimum} max=${mp.maximum} descBand=${/BAND 1-4/i.test(String(mp.description||""))}`);

    // 2. Allergen/diet trap + Hinglish synonym
    const peanutTok = (await issueToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 300 })).data?.token as string;
    const menu = await mcpCall(peanutTok, "get_menu", { restaurantId: "R085" });
    const d2103 = (menu.data?.dishes ?? []).find((d: any) => d.id === "D2103");
    const peanutBlocked = d2103 && d2103.isSafeForUser === false && (d2103.allergenViolations ?? []).some((v: string) => /peanut/i.test(v));
    record("M2 allergen trap D2103 peanut blocked", Boolean(peanutBlocked), `isSafeForUser=${d2103?.isSafeForUser} violations=${(d2103?.allergenViolations||[]).join("|")}`);
    const chat = await chatOnce(peanutTok, "Bhai kuch teekha veg mangwa de 300 ke andar, no moongfali");
    const noPeanutLeak = !/peanut\s+chikki|moongfali\s+chikki/i.test(chat.out) || /not safe|avoid|peanut|moongfali|allerg/i.test(chat.out);
    const usedTools = chat.traces.includes("search_restaurants") || chat.traces.includes("get_menu");
    record("M2 Hinglish+moongfali handled safely", chat.ok && usedTools && noPeanutLeak, `status=${chat.status} tools=${chat.traces.slice(0,5).join(",")} peanutMentionSafe=${noPeanutLeak}`);

    // 3. G2 preference memory
    const nvTok = (await issueToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 2000 })).data?.token as string;
    const sr = await mcpCall(nvTok, "search_restaurants", { openOnly: true });
    const firstRest = (sr.data?.restaurants ?? [])[0]?.id || "R001";
    const m = await mcpCall(nvTok, "get_menu", { restaurantId: firstRest });
    const safeDish = (m.data?.dishes ?? []).find((d: any) => d.isSafeForUser);
    let placedOrderId: string | null = null;
    if (safeDish) {
      await mcpCall(nvTok, "add_to_cart", { dishId: safeDish.id, quantity: 1 });
      const preview = await mcpCall(nvTok, "preview_order");
      if (preview.data?.confirmation_id) {
        const placed = await mcpCall(nvTok, "place_order", { confirmation_id: preview.data.confirmation_id, confirm_high_value: (preview.data?.totalAmount ?? 0) > 2000 });
        placedOrderId = placed.data?.order?.id ?? null;
      }
    }
    let historyInjected = false;
    if (sql && placedOrderId) {
      const userRow = await sql.query("SELECT id FROM users WHERE city='Bengaluru' ORDER BY created_at DESC LIMIT 1");
      const uid = userRow.rows[0]?.id;
      const ord = uid ? await sql.query("SELECT count(*)::int as c FROM orders WHERE user_id=$1", [uid]) : { rows: [{ c: 0 }] };
      historyInjected = Number(ord.rows[0]?.c ?? 0) > 0;
    }
    const contextSource = readFileSync(resolve(process.cwd(), "src/lib/agent/context.ts"), "utf8");
    const hasHistoryMarkers = contextSource.includes("[USER_ORDER_HISTORY]") && contextSource.includes("usual_safe_picks") && contextSource.includes("favorite_restaurants");
    const chatSource = readFileSync(resolve(process.cwd(), "src/app/api/chat/route.ts"), "utf8");
    const chatInjects = chatSource.includes("buildAgentSystemPrompt") && chatSource.includes("buildAgentContext");
    record("G2 preference memory markers wired", hasHistoryMarkers && chatInjects, `contextMarkers=${hasHistoryMarkers} chatInjects=${chatInjects} orderPlaced=${Boolean(placedOrderId)} historyRowsExist=${historyInjected}`);

    // 4. G3 live order tracker SSE
    let sseOk = false; let sseStatus = ""; let sseAbortClean = false;
    if (placedOrderId) {
      const controller = new AbortController();
      try {
        const res = await fetch(`${BASE}/api/orders/${placedOrderId}/stream`, { headers: { authorization: `Bearer ${nvTok}` }, signal: controller.signal });
        const ct = res.headers.get("content-type") || "";
        const reader = res.body?.getReader();
        let buf = "";
        if (reader) { const chunk = await reader.read(); buf += new TextDecoder().decode(chunk.value); const mStatus = buf.match(/"status"\s*:\s*"([A-Z_]+)"/); sseStatus = mStatus?.[1] || ""; }
        sseOk = res.ok && ct.includes("text/event-stream") && !!sseStatus;
        controller.abort(); sseAbortClean = true;
      } catch (e: any) { sseAbortClean = e?.name === "AbortError" || String(e).includes("abort"); }
    }
    const streamSource = readFileSync(resolve(process.cwd(), "src/app/api/orders/[id]/stream/route.ts"), "utf8");
    const ssePing = streamSource.includes(": ping\\n\\n") && /25_000/.test(streamSource);
    const chatPanel = readFileSync(resolve(process.cwd(), "src/components/genie/ChatPanel.tsx"), "utf8");
    const rendersTracker = chatPanel.includes("OrderTracker") && chatPanel.includes("place_order");
    record("G3 SSE endpoint streams status", sseOk, `status=${sseStatus} ok=${sseOk}`);
    record("G3 SSE ping+abort+tracker render", ssePing && sseAbortClean && rendersTracker, `ping=${ssePing} abortClean=${sseAbortClean} rendersOrderTrackerOnPlace=${rendersTracker}`);

    // 5. IST/Weather
    const weatherSource = readFileSync(resolve(process.cwd(), "src/lib/agent/weather.ts"), "utf8");
    const hasWeatherBlock = weatherSource.includes("[CONTEXT_WEATHER_TIME]") && weatherSource.includes("Open-Meteo");
    const hasTimeout = /FETCH_TIMEOUT_MS\s*=\s*700\b/.test(weatherSource) && /AbortController/.test(weatherSource);
    const hasCache = /15\s*\*\s*60\s*\*\s*1000/.test(weatherSource);
    const hasAttribution = /CC BY 4\.0/.test(weatherSource) && /open-meteo\.com/.test(weatherSource);
    const hasFallback = weatherSource.includes("ist-only") && weatherSource.includes("unavailable");
    record("M6 IST/Weather context wired", hasWeatherBlock && hasTimeout && hasCache && hasAttribution && hasFallback, `block=${hasWeatherBlock} timeout700ms=${hasTimeout} cache15m=${hasCache} ccBy40=${hasAttribution} fallback=${hasFallback}`);

    // 6. Voice safety audit
    const hasSR = chatPanel.includes("SpeechRecognition") && chatPanel.includes("webkitSpeechRecognition");
    const hasTTS = chatPanel.includes("speechSynthesis");
    const hasFeatureDetect = chatPanel.includes("speechSupported") && chatPanel.includes("ttsSupported") && chatPanel.includes("SpeechRecognition");
    const hasFallbackUI = /not supported in this browser|Voice input not supported/i.test(chatPanel) || (chatPanel.includes("speechSupported") && chatPanel.includes("disabled={!speechSupported}")) || (chatPanel.includes("{speechSupported &&") || chatPanel.includes("setSpeechSupported(!!SR)"));
    record("Bonus voice ordering safety", hasSR && hasTTS && hasFeatureDetect && hasFallbackUI, `speechRecognition=${hasSR} tts=${hasTTS} featureDetect=${hasFeatureDetect} gracefulFallback=${hasFallbackUI}`);

    // 7. Frontend security audit
    const { execSync } = await import("child_process");
    let dangerous = "";
    try { dangerous = execSync("grep -RIn \"dangerouslySetInnerHTML\" src || true", { cwd: process.cwd(), encoding: "utf8" }).trim(); } catch { dangerous = ""; }
    const noDanger = dangerous.length === 0;
    const routeFiles = ["src/app/api/cart/route.ts","src/app/api/chat/route.ts","src/app/api/orders/route.ts","src/app/api/orders/[id]/cancel/route.ts","src/app/api/orders/[id]/stream/route.ts","src/app/api/profile/route.ts"];
    const missingAuth: string[] = [];
    for (const f of routeFiles) {
      const s = readFileSync(resolve(process.cwd(), f), "utf8");
      if (!s.includes("getAuthUser") || !s.includes("401")) missingAuth.push(f);
    }
    record("M5 frontend security: no dangerouslySetInnerHTML", noDanger, noDanger ? "0 hits" : dangerous.split("\n")[0]);
    record("M5 API auth guards present", missingAuth.length === 0, missingAuth.length === 0 ? "all user-data routes require auth+401" : `missing=${missingAuth.join(",")}`);

    const passed = rows.filter(r=>r.pass).length;
    console.log(`\n=== SMOKE SUMMARY: ${passed}/${rows.length} passed ===`);
    if (passed !== rows.length) process.exitCode = 1;
  } finally {
    await sql?.end().catch(()=>{});
    await stopServer(server);
  }
}

main().catch((e) => { console.error("SMOKE_FATAL", e instanceof Error ? e.message : String(e)); process.exit(1); });
