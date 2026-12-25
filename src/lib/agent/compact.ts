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

function compactSafeAlternatives(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 3).map((entry) => {
    if (!entry || typeof entry !== "object") return null;
    const item = entry as Record<string, any>;
    return {
      dish_id: item.dishId,
      dish_name: wrapMerchantText(item.name),
      id_name: `${item.dishId}=${String(item.name ?? "")}`,
      price: item.price,
      spice_level: item.spiceLevel,
      restaurant_id: item.restaurantId,
      restaurant_name: wrapMerchantText(item.restaurantName),
      restaurant_id_name: `${item.restaurantId}=${String(item.restaurantName ?? "")}`,
    };
  }).filter(Boolean);
}

function compactSearchRestaurants(obj: any): unknown {
  const rows: any[] = Array.isArray(obj?.restaurants) ? obj.restaurants : [];
  const alternatives = compactSafeAlternatives(obj?.safe_alternatives);
  const sorted = rows
    .slice()
    .sort((a, b) => Number(b.isOpen === true) - Number(a.isOpen === true) || (a.etaMinutes ?? 999) - (b.etaMinutes ?? 999) || (b.safeDishCount ?? 0) - (a.safeDishCount ?? 0));
  if (!rows.length) {
    return {
      restaurants: [],
      safe_alternatives: alternatives,
      note: alternatives.length
        ? "No exact restaurant matched. safe_alternatives are verified profile-safe, open-first options already filtered by the stated budget/spice/diet/allergen constraints. Offer these or suggest relaxing only budget/spice/ETA/cuisine — never diet or allergens."
        : "No profile-safe restaurant matched the stated filters. Never suggest relaxing diet or allergens; offer to adjust budget, spice, cuisine, or ETA.",
    };
  }
  return {
    restaurants: sorted.slice(0, MAX_SEARCH_RESTAURANTS).map((r) => ({
      id: r.id,
      name: wrapMerchantText(r.name),
      id_name: `${r.id}=${String(r.name ?? "")}`,
      cuisines: r.cuisine ? [r.cuisine] : [],
      rating: r.rating,
      eta_mins: r.etaMinutes,
      is_open: r.isOpen,
      safe_dish_count: r.safeDishCount,
      min_safe_dish_price: r.minSafeDishPrice,
      snippet: wrapMerchantText(r.description, SNIPPET_CHARS),
    })),
    note: "Pick restaurants with is_open=true and safe_dish_count>0. Use get_menu(restaurantId) before naming dishes/prices.",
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

const MENU_QUERY_FILLER_WORDS = new Set([
  "about", "aaj", "all", "allergic", "allergies", "allergy", "am", "and", "andar",
  "another", "any", "anything", "approx", "approximately", "are", "around", "available",
  "avoid", "be", "been", "being", "below", "best", "bhai", "bro", "budget", "can",
  "chahiye", "chaiye", "cheap", "could", "craving", "de", "dega", "delivery", "dena",
  "dijiye", "dish", "dishes", "do", "dost", "drop", "either", "else", "everything",
  "filter", "fine", "for", "free", "from", "get", "give", "good", "great", "hai", "hain",
  "have", "ho", "i", "im", "in", "inr", "intolerant", "is", "it", "jaldi", "just", "ka",
  "kam", "kar", "karo", "karna", "ke", "khaana", "khaane", "khana", "khane", "ki", "koi",
  "kuch", "lagao", "lagado", "less", "level", "light", "like", "liye", "lunch", "mangade",
  "mangado", "mangwa", "mangwana", "mangwade", "mangwao", "max", "maximum", "me", "meal",
  "mein", "min", "mins", "minute", "minutes", "more", "mujhe", "my", "na", "nahi",
  "near", "need", "nice", "no", "not", "now", "of", "ok", "okay", "on", "only", "open",
  "option", "options", "or", "order", "other", "please", "pls", "plz", "raise",
  "recommend", "rs", "rupee", "rupees", "safe", "sasta", "saste", "sasti", "se", "show",
  "sirf", "snack", "snacks", "some", "something", "stuff", "suggest", "table", "tak",
  "that", "the", "thing", "things", "this", "to", "today", "try", "under", "up", "upto",
  "want", "wala", "wale", "wali", "we", "whatever", "with", "within", "without", "works",
  "would", "yaar", "you", "your", "breakfast", "dinner", "food", "spicy", "mild", "non",
  "veg", "jain", "egg", "eggetarian", "nonveg", "vegetarian", "teekha", "tikha", "tez",
  "fiery", "hot", "healthy", "eat", "choices", "choice", "picks", "pick", "list", "meal",
  "tonight", "quick", "fast", "affordable", "cheaper", "hearty", "filling", "protein",
]);

type MenuTextConstraints = {
  maxPrice?: number;
  minSpice?: number;
  maxSpice?: number;
  category?: "veg" | "egg" | "nonveg";
  keywords: string[];
};

/**
 * Parse budget/spice/category/keyword intent from the latest user text so the
 * compact menu slice never truncates out the exact dish the user asked for
 * (e.g. "Spicy veg under ₹400" on a profile-safe menu with 15+ dishes).
 */
function parseMenuTextConstraints(text: unknown): MenuTextConstraints {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return { keywords: [] };
  const lower = raw.toLowerCase();

  let maxPrice: number | undefined;
  const capPatterns = [
    /(?:₹|\b(?:rs\.?|inr)\b)\s*([\d,]+)/i,
    /\b([\d,]+)\s*(?:rs\.?|rupees?|inr)\b/i,
    /\b(?:under|below|less\s+than|upto|up\s*to|within|max(?:imum)?|budget(?:\s+of)?|around|approx(?:imately)?|<=?|≤)\s*:?\s*(?:₹|rs\.?|inr)?\s*([\d,]+)(?!\s*(?:min|mins|minutes?|hrs?|hours?|km))\b/i,
    /\b([\d,]+)\s*(?:ke\s+(?:andar|under)|or\s+less|se\s+kam)\b/i,
  ];
  for (const re of capPatterns) {
    const match = lower.match(re);
    if (!match) continue;
    const n = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n >= 10 && n <= 100_000) {
      maxPrice = Math.round(n);
      break;
    }
  }

  let minSpice: number | undefined;
  let maxSpice: number | undefined;
  if (
    /\b(?:not\s+spicy|mild|less\s+spicy|no\s+spice|non[-\s]?spicy|kam\s+teekha|halka)\b/i.test(
      lower
    )
  ) {
    maxSpice = 2;
  } else {
    const explicitSpice = lower.match(
      /\bspice\s*level\s*(?:>=|at\s+least)?\s*([1-5])\b/i
    );
    if (explicitSpice) minSpice = Number(explicitSpice[1]);
    else if (
      /\b(?:spicy|teekha|tikha|tez|fiery|chilli(?:y)?|masaledar)\b/i.test(lower)
    ) {
      minSpice = 3;
    }
  }
  const maxSpiceExplicit = lower.match(
    /\b(?:max(?:imum)?|at\s+most|<=?|up\s+to)\s*spice(?:\s*level)?\s*([1-5])\b/i
  );
  if (maxSpiceExplicit) maxSpice = Number(maxSpiceExplicit[1]);

  let category: MenuTextConstraints["category"];
  if (
    /\bnon[\s-]?veg(?:etarian)?\b|\bnonveg\b|\b(?:chicken|mutton|meat|beef|pork|fish|prawn|prawns|crab|lobster|seafood|keema|gosht)\b/i.test(
      lower
    )
  ) {
    category = "nonveg";
  } else if (/\b(?:egg(?:s)?|anda|ande|eggetarian)\b/i.test(lower)) {
    category = "egg";
  } else if (/\b(?:veg(?:etarian)?|jain|shakahari)\b/i.test(lower)) {
    category = "veg";
  }

  const keywordText = lower
    .replace(/(?:₹|\b(?:rs\.?|inr)\b)\s*[\d,]+/gi, " ")
    .replace(/\b[\d,]+\s*(?:rs\.?|rupees?|inr)\b/gi, " ")
    .replace(
      /\b(?:under|below|less\s+than|upto|up\s*to|within|max(?:imum)?|budget(?:\s+of)?|around|approx(?:imately)?|<=?|≤)\s*:?\s*(?:₹|rs\.?|inr)?\s*[\d,]+/gi,
      " "
    )
    .replace(/\b[\d,]+\s*(?:ke\s+(?:andar|under)|or\s+less|se\s+kam)\b/gi, " ")
    .replace(/\bspice\s*level\s*(?:>=|at\s+least)?\s*[1-5]\b/gi, " ")
    .replace(/\b(?:max(?:imum)?|at\s+most|<=?|up\s+to)\s*spice(?:\s*level)?\s*[1-5]\b/gi, " ");
  const keywords = Array.from(
    new Set(
      keywordText
        .replace(/[^\p{L}\p{N}\s]+/gu, " ")
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(
          (t) =>
            t.length >= 3 &&
            !/^\d+$/.test(t) &&
            !MENU_QUERY_FILLER_WORDS.has(t)
        )
    )
  ).slice(0, 4);

  return {
    ...(maxPrice !== undefined ? { maxPrice } : {}),
    ...(minSpice !== undefined ? { minSpice } : {}),
    ...(maxSpice !== undefined ? { maxSpice } : {}),
    ...(category ? { category } : {}),
    keywords,
  };
}

function compactGetMenu(obj: any, ctx: CompactContext): unknown {
  const dishes: any[] = Array.isArray(obj?.dishes) ? obj.dishes : [];
  const requestedDiet = ctx.args?.diet && ctx.args.diet !== "nonveg" ? ctx.args.diet : ctx.user.diet;
  const maxPrice = ctx.args?.max_price != null ? Number(ctx.args.max_price) : undefined;
  const spiceLevel = ctx.args?.spice_level != null ? Number(ctx.args.spice_level) : undefined;
  const minSpiceLevel = ctx.args?.min_spice_level != null ? Number(ctx.args.min_spice_level) : undefined;
  const allergenSafety = ctx.allergenSafety !== false;
  const cap = Math.min(12, Math.max(1, Number(ctx.args?.max_items) || MAX_MENU_DISHES));
  const explicitMatches = explicitDishMatches(dishes, ctx);
  const textConstraints = parseMenuTextConstraints(ctx.latestUserText);

  const safe: any[] = [];
  const unsafeNamed: any[] = [];
  let unsafeFilteredOut = 0;

  for (const d of dishes) {
    if (spiceLevel !== undefined && Number(d.spiceLevel) > spiceLevel) continue;
    if (minSpiceLevel !== undefined && Number(d.spiceLevel) < minSpiceLevel) continue;
    if (maxPrice !== undefined && Number(d.price) > maxPrice) continue;
    const named = explicitMatches.has(String(d.id));
    const dietCheck = requestedDiet && requestedDiet !== "nonveg" ? checkDietCompliance(requestedDiet, d) : { allowed: true, reason: null as string | null };
    const allergenCheck = allergenSafety ? checkAllergenCompliance(ctx.user.allergens, d) : { allowed: true, reason: null as string | null, matched: [] as string[] };
    const isSafe = Boolean(d.isSafeForUser) && dietCheck.allowed && allergenCheck.allowed;
    if (isSafe) {
      safe.push(d);
      continue;
    }
    unsafeFilteredOut++;
    if (named) {
      const reasons = [dietCheck.reason, allergenCheck.reason].filter(Boolean).join("; ") || "not safe for profile";
      unsafeNamed.push({ id: d.id, name: d.name, reason: reasons });
    }
  }

  safe.sort(
    (a, b) =>
      Number(b.rating ?? 0) - Number(a.rating ?? 0) ||
      Number(a.price ?? 0) - Number(b.price ?? 0)
  );

  // Keep dishes explicitly named by the user (or the prior-turn follow-up
  // hint) in the visible compact list so the model can never claim a listed
  // dish is "not on the menu" just because the menu was truncated. Then
  // prioritize dishes matching stated text constraints (budget/spice/category/
  // keyword) BEFORE slicing so a valid match is never truncated out.
  const hardConstraintMatch = (d: any): boolean => {
    const price = Number(d?.price);
    if (
      textConstraints.maxPrice !== undefined &&
      !(Number.isFinite(price) && price <= textConstraints.maxPrice)
    ) {
      return false;
    }
    const spice = Number(d?.spiceLevel ?? 0);
    if (
      textConstraints.minSpice !== undefined &&
      !(Number.isFinite(spice) && spice >= textConstraints.minSpice)
    ) {
      return false;
    }
    if (
      textConstraints.maxSpice !== undefined &&
      !(Number.isFinite(spice) && spice <= textConstraints.maxSpice)
    ) {
      return false;
    }
    if (textConstraints.category && String(d?.vegType ?? "") !== textConstraints.category) {
      return false;
    }
    return true;
  };
  const keywordMatch = (d: any): boolean => {
    if (!textConstraints.keywords.length) return true;
    const name = String(d?.name ?? "").toLowerCase();
    return textConstraints.keywords.some((k) => name.includes(k));
  };
  const hardMatches = safe.filter(hardConstraintMatch);
  const constraintMatches = textConstraints.keywords.length
    ? hardMatches.filter(keywordMatch)
    : hardMatches;
  const prioritizedMatches =
    constraintMatches.length > 0 || !textConstraints.keywords.length
      ? constraintMatches
      : hardMatches;
  const importantIds = new Set<string>([
    ...explicitMatches,
    ...prioritizedMatches.map((d) => String(d.id)),
  ]);
  const prioritizedSafe = [
    ...safe.filter((d) => explicitMatches.has(String(d.id))),
    ...prioritizedMatches.filter((d) => !explicitMatches.has(String(d.id))),
    ...safe.filter((d) => !importantIds.has(String(d.id))),
  ];
  const restaurant = obj?.restaurant;
  const out: any = {
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: wrapMerchantText(restaurant.name),
          id_name: `${restaurant.id}=${String(restaurant.name ?? "")}`,
          is_open: restaurant.isOpen,
        }
      : null,
    safe_dishes: prioritizedSafe.slice(0, cap).map((d) => ({
      id: d.id,
      name: wrapMerchantText(d.name),
      id_name: `${d.id}=${String(d.name ?? "")}`,
      price: d.price,
      spice_level: d.spiceLevel,
      badge: dietBadge(d),
      rating: d.rating,
      prep_time_mins: d.prepMinutes,
      allergens: [],
      is_safe_for_user: true,
    })),
    unsafe_filtered_out_count: unsafeFilteredOut,
  };
  if (maxPrice !== undefined) out.user_budget_cap_rupees = maxPrice;
  if (unsafeNamed.length) {
    out.unsafe_named_dishes = unsafeNamed.slice(0, 3).map((d) => ({
      id: d.id,
      name: wrapMerchantText(d.name),
      reason: d.reason,
    }));
  }
  out.note = "Only safe_dishes may be added. Never add unsafe/named-unsafe dishes; refuse with reason and suggest safe_dishes instead.";
  return out;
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
    items_base_total: obj.itemsBaseTotal ?? obj.totalAmount,
    grand_total: obj.grandTotal ?? obj.totalAmount,
    exceeds_default_budget: obj.exceeds_default_budget ?? (obj.defaultBudget != null && Number(obj.totalAmount) > Number(obj.defaultBudget)),
    default_budget: obj.defaultBudget,
    itemCount: obj.itemCount,
    restaurant: obj.restaurant ? { id: obj.restaurant.id, name: wrapMerchantText(obj.restaurant.name), isOpen: obj.restaurant.isOpen } : null,
    etaMinutes: obj.etaMinutes,
    deliveryAddress: obj.deliveryAddress,
    requiresHighValueConfirm: obj.requiresHighValueConfirm,
    budget_note: "grand_total is the full payable amount (items base + any taxes/fees). Compare grand_total and each item's lineTotal against an explicit ₹ cap before add_to_cart/preview_order/place_order; default_budget is a soft warning only, never a hard block.",
    ...(obj.exceeds_default_budget ? { soft_budget_warning: `Grand total ₹${Number(obj.grandTotal ?? obj.totalAmount).toLocaleString("en-IN")} exceeds the profile default budget ₹${Number(obj.defaultBudget ?? 0).toLocaleString("en-IN")}; only warn, do not block a deliberate user approval.` } : {}),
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
    const altPairs = Array.isArray(obj?.safe_alternatives)
      ? obj.safe_alternatives
          .slice(0, 3)
          .map((d: any) => `${d.dishId}=${String(d.name ?? "").replace(/<[^>]*>/g, "")}@${d.restaurantId}`)
          .join("; ")
      : "";
    return `${name}: ${obj.restaurants.length} restaurants [${pairs}]${altPairs ? ` alternatives [${altPairs}]` : ""}`;
  }
  if (Array.isArray(obj?.dishes) || Array.isArray(obj?.safe_dishes)) {
    const list = Array.isArray(obj?.safe_dishes) ? obj.safe_dishes : obj.dishes;
    const pairs = list
      .slice(0, 4)
      .map((d: any) => `${d.id}=${String(d.name ?? "").replace(/<[^>]*>/g, "")}`)
      .join("; ");
    const r = obj.restaurant;
    const rPair = r ? `${r.id}=${String(r.name ?? "").replace(/<[^>]*>/g, "")}` : "menu";
    const unsafe = obj?.unsafe_filtered_out_count ? `, unsafe_filtered=${obj.unsafe_filtered_out_count}` : "";
    return `${name}: ${list.length} safe dishes at ${rPair} [${pairs}]${unsafe}`;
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
