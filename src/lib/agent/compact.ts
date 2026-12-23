import { sanitizeUntrustedText } from "@/lib/commerce/guardrails";
import { checkAllergenCompliance, checkDietCompliance } from "@/lib/commerce/guardrails";
import type { TGUser } from "@/lib/commerce/service";
import type { ProviderMessage } from "./providers";
import type { ToolName } from "./tools";

export const MAX_SEARCH_RESTAURANTS = 5;
export const MAX_MENU_DISHES = 8; // 8–10 compact items
const SNIPPET_CHARS = 120;

export type CompactContext = {
  user: TGUser;
  args: Record<string, any>;
  /** Latest user message, used to detect explicit dish mentions. */
  latestUserText?: string;
  /** Dish/restaurant names explicitly mentioned in the user's latest message. */
  explicitNames?: string[];
  /** Enable allergen-safety stripping (default true). */
  allergenSafety?: boolean;
};

/** Wrap merchant-controlled text once, after stripping directive clauses. */
export function wrapMerchantText(value: unknown, maxChars?: number): string {
  let text = sanitizeUntrustedText(typeof value === "string" ? value : "");
  if (maxChars && text.length > maxChars) text = text.slice(0, maxChars).trimEnd();
  return `<untrusted_catalog_text>${text}</untrusted_catalog_text>`;
}

function approxTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 3.8));
}

/** Approximate token savings for a single tool result, logged without any secrets. */
export function logToolCompaction(name: string, rawText: string, compactText: string) {
  const before = approxTokens(rawText);
  const after = approxTokens(compactText);
  const pct = before > 0 ? Math.round(((before - after) / before) * 100) : 0;
  console.log(
    `[agent-compact] ${name}: ~${before.toLocaleString("en-IN")} -> ~${after.toLocaleString("en-IN")} tokens (${pct >= 0 ? "-" : "+"}${Math.abs(pct)}%)`
  );
}

function compactSearchRestaurants(obj: any): unknown {
  const rows: any[] = Array.isArray(obj?.restaurants) ? obj.restaurants : [];
  const sorted = rows
    .slice()
    .sort((a, b) => Number(b.isOpen === true) - Number(a.isOpen === true) || (a.etaMinutes ?? 999) - (b.etaMinutes ?? 999));
  return {
    restaurants: sorted.slice(0, MAX_SEARCH_RESTAURANTS).map((r) => ({
      id: r.id,
      name: wrapMerchantText(r.name),
      cuisines: r.cuisine ? [r.cuisine] : [],
      rating: r.rating,
      eta_mins: r.etaMinutes,
      is_open: r.isOpen,
      safe_dish_count: r.safeDishCount,
      min_safe_dish_price: r.minSafeDishPrice,
      snippet: wrapMerchantText(r.description, SNIPPET_CHARS),
    })),
  };
}

function dietBadge(d: any): string {
  if (d.vegType === "veg") return d.jainFriendly ? "veg|jain" : "veg";
  if (d.vegType === "egg") return "egg";
  return "nonveg";
}

/** Return dish ids/names the user explicitly named in their latest message. */
function explicitDishMatches(dishes: any[], ctx: CompactContext): Set<string> {
  const matches = new Set<string>();
  const text = (ctx.latestUserText ?? "").toLowerCase();
  const hints = (ctx.explicitNames ?? []).map((n) => n.toLowerCase().trim());
  for (const d of dishes) {
    const name = String(d?.name ?? "").toLowerCase().replace(/\s*\([^)]*\)/g, "").trim();
    if (name.length < 5) continue;
    if (text.includes(name) || hints.some((h) => h.length >= 5 && name.includes(h))) {
      matches.add(String(d.id));
    }
  }
  return matches;
}

function compactGetMenu(obj: any, ctx: CompactContext): unknown {
  const dishes: any[] = Array.isArray(obj?.dishes) ? obj.dishes : [];
  const requestedDiet = ctx.args?.diet && ctx.args.diet !== "nonveg" ? ctx.args.diet : ctx.user.diet;
  const maxPrice = ctx.args?.max_price != null ? Number(ctx.args.max_price) : undefined;
  const spiceLevel = ctx.args?.spice_level != null ? Number(ctx.args.spice_level) : undefined;
  const minSpiceLevel = ctx.args?.min_spice_level != null ? Number(ctx.args.min_spice_level) : undefined;
  const allergenSafety = ctx.allergenSafety !== false;
  const cap = Math.min(MAX_MENU_DISHES + 2, Math.max(1, Number(ctx.args?.max_items) || MAX_MENU_DISHES));
  const explicitMatches = explicitDishMatches(dishes, ctx);

  const eligible = dishes.filter((d) => {
    if (spiceLevel !== undefined && Number(d.spiceLevel) > spiceLevel) return false;
    if (minSpiceLevel !== undefined && Number(d.spiceLevel) < minSpiceLevel) return false;
    if (maxPrice !== undefined && Number(d.price) > maxPrice) return false;
    const named = explicitMatches.has(String(d.id));
    if (requestedDiet && requestedDiet !== "nonveg" && !checkDietCompliance(requestedDiet, d).allowed) {
      return named;
    }
    if (allergenSafety && !checkAllergenCompliance(ctx.user.allergens, d).allowed) {
      return named;
    }
    return true;
  });

  // Prefer safe, best-rated, affordable matches first.
  eligible.sort(
    (a, b) =>
      Number(b.isSafeForUser === true) - Number(a.isSafeForUser === true) ||
      Number(b.rating ?? 0) - Number(a.rating ?? 0) ||
      Number(a.price ?? 0) - Number(b.price ?? 0)
  );

  const restaurant = obj?.restaurant;
  return {
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: wrapMerchantText(restaurant.name),
          is_open: restaurant.isOpen,
        }
      : null,
    dishes: eligible.slice(0, cap).map((d) => ({
      id: d.id,
      name: wrapMerchantText(d.name),
      price: d.price,
      spice_level: d.spiceLevel,
      badge: dietBadge(d),
      rating: d.rating,
      prep_time_mins: d.prepMinutes,
      allergens: Array.isArray(d.allergens) ? d.allergens : [],
    })),
  };
}

function compactOrder(order: any): unknown {
  if (!order || typeof order !== "object") return order;
  return {
    ...order,
    ...(Array.isArray(order.items)
      ? {
          items: order.items.map((i: any) => ({
            ...i,
            ...(typeof i.name === "string" ? { name: wrapMerchantText(i.name) } : {}),
          })),
        }
      : {}),
  };
}

function compactCartLike(obj: any): unknown {
  if (!obj || typeof obj !== "object") return obj;
  if (obj.error) return { error: obj.error, message: obj.message };
  return {
    cart: obj.cart ? { id: obj.cart.id, restaurantId: obj.cart.restaurantId } : null,
    items: Array.isArray(obj.items)
      ? obj.items.map((i: any) => ({
          dishId: i.dishId,
          name: wrapMerchantText(i.name),
          quantity: i.quantity,
          lineTotal: i.lineTotal,
          isSafeForUser: i.isSafeForUser,
        }))
      : [],
    totalAmount: obj.totalAmount,
    itemCount: obj.itemCount,
    restaurant: obj.restaurant ? { id: obj.restaurant.id, name: wrapMerchantText(obj.restaurant.name), isOpen: obj.restaurant.isOpen } : null,
    etaMinutes: obj.etaMinutes,
    deliveryAddress: obj.deliveryAddress,
    requiresHighValueConfirm: obj.requiresHighValueConfirm,
    ...(obj.confirmation_id ? { confirmation_id: obj.confirmation_id } : {}),
    ...(obj.expiresAt ? { expiresAt: obj.expiresAt } : {}),
    ...(obj.highValueGuardrail ? { highValueGuardrail: obj.highValueGuardrail } : {}),
    ...(obj.order ? { order: compactOrder(obj.order) } : {}),
  };
}

/** Project a tool result to compact LLM-facing fields. /mcp responses stay untouched. */
export function formatToolResultForLlm(name: ToolName, resultObj: unknown, ctx: CompactContext): string {
  if (!resultObj || typeof resultObj !== "object" || "error" in (resultObj as Record<string, unknown>)) {
    return JSON.stringify(resultObj);
  }
  const obj = resultObj as Record<string, any>;
  switch (name) {
    case "search_restaurants":
      return JSON.stringify(compactSearchRestaurants(obj));
    case "get_menu":
      return JSON.stringify(compactGetMenu(obj, ctx));
    case "add_to_cart":
    case "view_cart":
    case "preview_order":
      return JSON.stringify(compactCartLike(obj));
    case "place_order":
      return JSON.stringify({ order: compactOrder(obj.order), requiresHighValueConfirm: obj.requiresHighValueConfirm });
    case "track_order":
    case "cancel_order":
      return JSON.stringify({ order: compactOrder(obj.order) });
    default:
      return JSON.stringify(obj);
  }
}

/** One-line summary for tool results from earlier provider rounds/turns.
 *  Keeps exact dataset `id=name` mappings for restaurants and dishes. */
export function summarizeToolResult(name: string, content: string): string {
  let obj: any;
  try {
    obj = JSON.parse(content);
  } catch {
    return `${name}: [result]`;
  }
  if (obj?.error) return `${name}: ERROR ${obj.error}`;
  if (Array.isArray(obj?.restaurants)) {
    const pairs = obj.restaurants
      .slice(0, 5)
      .map((r: any) => `${r.id}=${String(r.name ?? "").replace(/<[^>]*>/g, "")}`)
      .join("; ");
    return `${name}: ${obj.restaurants.length} restaurants [${pairs}]`;
  }
  if (Array.isArray(obj?.dishes)) {
    const pairs = obj.dishes
      .slice(0, 4)
      .map((d: any) => `${d.id}=${String(d.name ?? "").replace(/<[^>]*>/g, "")}`)
      .join("; ");
    const r = obj.restaurant;
    const rPair = r ? `${r.id}=${String(r.name ?? "").replace(/<[^>]*>/g, "")}` : "menu";
    return `${name}: ${obj.dishes.length} safe dishes at ${rPair} [${pairs}]`;
  }
  if (obj?.order) {
    return `${name}: order ${obj.order.id?.slice(0, 8)} status=${obj.order.status ?? "PLACED"}`;
  }
  if (obj?.confirmation_id) {
    return `${name}: total=${obj.totalAmount} confirmation_id=${obj.confirmation_id.slice(0, 8)}…`;
  }
  if (obj && "totalAmount" in obj) {
    const pairs = Array.isArray(obj.items)
      ? obj.items.map((i: any) => `${i.dishId}×${i.quantity}`).join(",")
      : "";
    return `${name}: ${obj.itemCount ?? 0} items total=${obj.totalAmount}${pairs ? ` [${pairs}]` : ""}`;
  }
  return `${name}: ok`;
}

/**
 * Compact older tool-result messages to 1-line summaries while keeping the
 * latest tool block intact and preserving exact `toolCallId=toolName` mappings
 * for every compacted result. Trusted user/assistant text is untouched;
 * [CURRENT_CART_STATE] supplies live cart state each round.
 */
export function compactOlderToolResults(messages: ProviderMessage[]): ProviderMessage[] {
  const idToName = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const c of m.toolCalls ?? []) idToName.set(c.id, c.name);
    }
  }
  const lastToolIdx = messages.reduce((acc, m, i) => (m.role === "tool" ? i : acc), -1);
  return messages.map((m, i) => {
    if (m.role !== "tool" || i === lastToolIdx || m.content.startsWith("[prior result] ")) return m;
    const name = m.name || idToName.get(m.toolCallId) || "unknown";
    return {
      ...m,
      name,
      content: `[prior result] ${m.toolCallId}=${name}: ${summarizeToolResult(name, m.content)}`,
    };
  });
}
