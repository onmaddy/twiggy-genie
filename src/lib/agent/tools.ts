import { z } from "zod";
import {
  searchRestaurantsTool,
  getMenuTool,
  addToCartTool,
  viewCartTool,
  trackOrderTool,
  cancelOrderTool,
  guardrailRejection,
  type TGUser,
} from "@/lib/commerce/service";
import { commitOrderWithConfirmation, issueOrderConfirmation } from "@/lib/commerce/confirmations";
import { sanitizeUntrustedText } from "@/lib/commerce/guardrails";
import { formatToolResultForLlm, logToolCompaction, type CompactContext } from "./compact";

export const TOOL_NAMES = [
  "search_restaurants",
  "get_menu",
  "add_to_cart",
  "view_cart",
  "preview_order",
  "place_order",
  "track_order",
  "cancel_order",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

const dietEnum = z.enum(["veg", "jain", "eggetarian", "nonveg"]);

/** Identical input schemas to /mcp (plus agent preview/place confirmation contract). */
export const TOOL_SCHEMAS: Record<ToolName, z.ZodObject<any>> = {
  search_restaurants: z.object({
    query: z.string().optional(),
    cuisine: z.string().optional(),
    maxPrice: z.number().int().min(1).max(4).optional(),
    minRating: z.number().min(0).max(5).optional(),
    maxEtaMinutes: z.number().int().positive().optional(),
    diet: dietEnum.optional(),
    spiceLevel: z.number().int().min(1).max(5).optional(),
    city: z.string().optional(),
    openOnly: z.boolean().optional(),
  }),
  get_menu: z.object({
    restaurantId: z.string(),
    diet: dietEnum.optional(),
    spiceLevel: z.number().int().min(1).max(5).optional(),
    // Agent-only compacting filters (never alter /mcp tool schemas).
    allergen_safety: z.boolean().optional(),
    max_price: z.number().nonnegative().optional(),
    spice_level: z.number().int().min(1).max(5).optional(),
    // Agent-only min spice filter: use 3 for "spicy" requests.
    min_spice_level: z.number().int().min(1).max(5).optional(),
    max_items: z.number().int().min(1).max(10).optional(),
  }),
  add_to_cart: z.object({
    dishId: z.string(),
    quantity: z.number().int().positive().optional(),
  }),
  view_cart: z.object({}),
  preview_order: z.object({}),
  place_order: z.object({
    confirmation_id: z.string().optional(),
    confirm_high_value: z.boolean().optional(),
  }),
  track_order: z.object({
    orderId: z.string().optional(),
    confirmationId: z.string().optional(),
  }),
  cancel_order: z.object({
    orderId: z.string().optional(),
    confirmationId: z.string().optional(),
  }),
};

type JSONSchema = {
  type: string;
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: string[];
  enum?: string[];
  minimum?: number;
  maximum?: number;
  default?: unknown;
};

const S = {
  str: (description: string): JSONSchema => ({ type: "string", description }),
  int: (description: string, minimum?: number, maximum?: number): JSONSchema => ({
    type: "integer",
    description,
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
  }),
  num: (description: string, minimum?: number, maximum?: number): JSONSchema => ({
    type: "number",
    description,
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
  }),
  bool: (description: string): JSONSchema => ({ type: "boolean", description }),
  diet: (description: string): JSONSchema => ({
    type: "string",
    description,
    enum: ["veg", "jain", "eggetarian", "nonveg"],
  }),
};

export const TOOL_JSON_SCHEMAS: Record<ToolName, JSONSchema> = {
  search_restaurants: {
    type: "object",
    properties: {
      query: S.str("Single dish/restaurant keyword (e.g. biryani, dosa, paneer). Never pass meal phrases or budget text like 'spicy veg dinner under 300' — use structured filters for those."),
      cuisine: S.str("Broad cuisine category filter (e.g. North Indian, South Indian, Chinese, Desserts, Street Food, Healthy, Seafood). Never pass a specific dish like biryani, curry, or dosa here — put dish names in query."),
      maxPrice: S.int("Restaurant price BAND 1-4 only (1=budget,2=mid,3=premium,4=luxury). NOT rupees. Do NOT use this for a rupee budget like \"under ₹300\".", 1, 4),
      minRating: S.num("Minimum rating", 0, 5),
      maxEtaMinutes: S.int("Max estimated delivery minutes", 1),
      diet: S.diet("Diet filter"),
      spiceLevel: S.int("Max spice level", 1, 5),
      city: S.str("City (defaults to the user's city)"),
      openOnly: S.bool("Only open restaurants"),
    },
  },
  get_menu: {
    type: "object",
    properties: {
      restaurantId: S.str("Exact restaurant id returned by search_restaurants in the current turn; never guess or fabricate an id"),
      diet: S.diet("Diet filter"),
      spiceLevel: S.int("Max spice level", 1, 5),
      allergen_safety: S.bool("Strip dishes unsafe for the user's allergens (default true)"),
      max_price: S.num("Max dish price in ₹"),
      spice_level: S.int("Max dish spice level", 1, 5),
      min_spice_level: S.int("Minimum dish spice level (1-5); use 3 for 'spicy' requests", 1, 5),
      max_items: S.int("Max compact dish items to return (1-10)", 1, 10),
    },
    required: ["restaurantId"],
  },
  add_to_cart: {
    type: "object",
    properties: {
      dishId: S.str("Exact dish id returned by get_menu in the current turn for the dish the user picked; never guess or fabricate an id"),
      quantity: S.int("Quantity to add", 1),
    },
    required: ["dishId"],
  },
  view_cart: { type: "object", properties: {} },
  preview_order: {
    type: "object",
    properties: {},
    description: "Preview itemized order, total, ETA, and get a single-use confirmation_id. Never call place_order in the same turn.",
  },
  place_order: {
    type: "object",
    properties: {
      confirmation_id: S.str("Single-use confirmation_id returned by preview_order"),
      confirm_high_value: S.bool("Required when total exceeds ₹2,000 after explicit second user confirmation"),
    },
    required: ["confirmation_id"],
    description: "Place the confirmed order using a valid, unexpired confirmation_id.",
  },
  track_order: {
    type: "object",
    properties: {
      orderId: S.str("Order id"),
      confirmationId: S.str("Confirmation id"),
    },
  },
  cancel_order: {
    type: "object",
    properties: {
      orderId: S.str("Order id"),
      confirmationId: S.str("Confirmation id"),
    },
  },
};

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  search_restaurants: "Search restaurants in the user's city with optional filters.",
  get_menu: "Get a compact, compliant menu for one restaurant. At most 1 top menu per turn; never call twice for the same restaurant in one turn.",
  add_to_cart: "Add a dish to the authenticated user's cart (enforces diet, allergens, open status).",
  view_cart: "View the authenticated user's cart with totals, ETA, and compliance flags.",
  preview_order: "Preview the cart as an itemized order and issue a single-use confirmation_id. Never call place_order in the same turn.",
  place_order: "Place the order using a valid, unexpired confirmation_id from preview_order. Orders above ₹2,000 require confirm_high_value: true.",
  track_order: "Track an order by orderId or confirmationId (own orders only).",
  cancel_order: "Cancel an order by orderId or confirmationId (own orders only, PLACED/ACCEPTED).",
};

export function groqToolDefinitions() {
  return TOOL_NAMES.map((name) => ({
    type: "function",
    function: {
      name,
      description: TOOL_DESCRIPTIONS[name],
      parameters: TOOL_JSON_SCHEMAS[name],
    },
  }));
}

/** Convert JSON Schema to Gemini's uppercased FunctionDeclaration schema. */
function toGeminiSchema(schema: JSONSchema): Record<string, unknown> {
  const out: Record<string, unknown> = { type: schema.type.toUpperCase() };
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.minimum !== undefined) out.minimum = schema.minimum;
  if (schema.maximum !== undefined) out.maximum = schema.maximum;
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, toGeminiSchema(v)])
    );
  }
  if (schema.required?.length) out.required = schema.required;
  return out;
}

export function geminiToolDefinitions() {
  return [
    {
      functionDeclarations: TOOL_NAMES.map((name) => ({
        name,
        description: TOOL_DESCRIPTIONS[name],
        parameters: toGeminiSchema(TOOL_JSON_SCHEMAS[name]),
      })),
    },
  ];
}

/** Generic sanitization fallback for compacted or error tool payloads. */
export function sanitizeToolOutputForLlm(value: unknown): unknown {
  if (typeof value === "string") return sanitizeUntrustedText(value);
  if (Array.isArray(value)) return value.map(sanitizeToolOutputForLlm);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key === "passwordHash" || key === "userId" || key === "email") continue;
      out[key] = sanitizeToolOutputForLlm(val);
    }
    return out;
  }
  return value;
}

export function summarizeArgs(name: ToolName, args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args ?? {})) {
    if (value === undefined || value === null) continue;
    if (key === "confirmation_id" && typeof value === "string") {
      parts.push(`${key}=${value.slice(0, 8)}…`);
    } else {
      parts.push(`${key}=${JSON.stringify(value)}`);
    }
  }
  return parts.length ? `${name}(${parts.join(", ")})` : `${name}()`;
}

export type ToolTraceEvent = {
  type: "tool_trace";
  name: ToolName;
  argsSummary: string;
  result: unknown;
  errorCode: string | null;
  isError: boolean;
  durationMs: number;
};

function traceText(value: unknown, maxChars = 120): string {
  return typeof value === "string" ? value.slice(0, maxChars) : "";
}

function traceNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function traceItems(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const entry of raw.slice(0, 40)) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const name = traceText(item.name);
    if (!name) continue;
    const quantity = Math.max(1, Math.round(traceNumber(item.quantity) || 1));
    const unitPrice = Math.max(0, traceNumber(item.unitPrice));
    out.push({
      dishId: traceText(item.dishId, 16),
      name,
      quantity,
      unitPrice,
      lineTotal: Math.max(0, traceNumber(item.lineTotal) || unitPrice * quantity),
      ...(typeof item.vegType === "string" ? { vegType: item.vegType } : {}),
      ...(typeof item.jainFriendly === "boolean" ? { jainFriendly: item.jainFriendly } : {}),
      ...(Array.isArray(item.allergens)
        ? {
            allergens: item.allergens
              .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
              .slice(0, 8),
          }
        : {}),
      ...(Number.isFinite(Number(item.spiceLevel)) && Number(item.spiceLevel) > 0
        ? { spiceLevel: Math.round(Number(item.spiceLevel)) }
        : {}),
    });
  }
  return out;
}

/**
 * UI-safe structured summary of a successful tool call. Never sent to the LLM;
 * only attached to the SSE tool_trace event so the client can render the
 * preview/confirmation state machine, receipt, and zero-result recovery chips
 * without exposing raw MCP payloads.
 */
function buildUiTraceResult(name: ToolName, rawResult: unknown): Record<string, unknown> {
  if (!rawResult || typeof rawResult !== "object") return { ok: true };
  const obj = rawResult as Record<string, any>;
  switch (name) {
    case "search_restaurants": {
      const alternatives = Array.isArray(obj.safe_alternatives)
        ? obj.safe_alternatives.slice(0, 3).map((d: any) => ({
            dishId: traceText(d?.dishId, 16),
            name: traceText(d?.name),
            price: traceNumber(d?.price),
            restaurantId: traceText(d?.restaurantId, 16),
            restaurantName: traceText(d?.restaurantName),
          }))
        : [];
      return {
        ok: true,
        count: Array.isArray(obj.restaurants) ? obj.restaurants.length : 0,
        ...(alternatives.length ? { safeAlternatives: alternatives } : {}),
      };
    }
    case "get_menu": {
      const dishes = Array.isArray(obj.dishes) ? obj.dishes : [];
      return {
        ok: true,
        restaurantId: traceText(obj.restaurant?.id, 16),
        restaurantName: traceText(obj.restaurant?.name),
        safeDishCount: dishes.filter((d: any) => Boolean(d?.isSafeForUser)).length,
      };
    }
    case "preview_order": {
      const restaurant = obj.restaurant && typeof obj.restaurant === "object"
        ? {
            id: traceText(obj.restaurant.id, 16),
            name: traceText(obj.restaurant.name),
            ...(typeof obj.restaurant.city === "string" ? { city: obj.restaurant.city } : {}),
            ...(typeof obj.restaurant.cuisine === "string" ? { cuisine: obj.restaurant.cuisine } : {}),
            ...(typeof obj.restaurant.isOpen === "boolean" ? { isOpen: obj.restaurant.isOpen } : {}),
          }
        : null;
      return {
        ok: true,
        confirmation_id: traceText(obj.confirmation_id ?? obj.confirmationId, 80),
        expiresAt: typeof obj.expiresAt === "string" ? obj.expiresAt : null,
        totalAmount: traceNumber(obj.totalAmount),
        itemCount: Math.round(traceNumber(obj.itemCount)),
        etaMinutes: Math.round(traceNumber(obj.etaMinutes)),
        requiresHighValueConfirm:
          Boolean(obj.requiresHighValueConfirm) || traceNumber(obj.totalAmount) > 2000,
        deliveryAddress: traceText(obj.deliveryAddress, 200),
        restaurant,
        items: traceItems(obj.items),
      };
    }
    case "place_order": {
      const order = obj.order && typeof obj.order === "object" ? obj.order : null;
      if (!order) return { ok: true };
      return {
        ok: true,
        order: {
          id: traceText(order.id, 80),
          confirmationId: traceText(order.confirmationId, 80),
          restaurantId: traceText(order.restaurantId, 16),
          restaurantName: traceText(order.restaurantName),
          status: traceText(order.status, 30),
          totalAmount: traceNumber(order.totalAmount),
          etaMinutes: Math.round(traceNumber(order.etaMinutes)),
          createdAt: typeof order.createdAt === "string" ? order.createdAt : null,
          items: traceItems(order.items),
        },
      };
    }
    default:
      return { ok: true };
  }
}

/** Execute one of the 8 exact tool handlers, strictly bound to the authenticated user. */
export async function executeBoundTool(
  user: TGUser,
  name: ToolName,
  rawArgs: Record<string, unknown>,
  compactCtx?: Partial<CompactContext>
): Promise<{ trace: ToolTraceEvent; resultText: string; rawResult: unknown }> {
  const started = Date.now();
  const parsed = TOOL_SCHEMAS[name].safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const rejection = guardrailRejection("INVALID_ARGS", parsed.error.issues.map((i) => i.message).join("; "));
    const resultText = rejection.content[0].text;
    return {
      trace: {
        type: "tool_trace",
        name,
        argsSummary: summarizeArgs(name, rawArgs ?? {}),
        result: JSON.parse(resultText),
        errorCode: "INVALID_ARGS",
        isError: true,
        durationMs: Date.now() - started,
      },
      resultText,
      rawResult: JSON.parse(resultText),
    };
  }
  const args = parsed.data as Record<string, any>;

  let response: { isError?: boolean; content: Array<{ type: "text"; text: string }> };
  switch (name) {
    case "search_restaurants":
      response = await searchRestaurantsTool(user, args);
      break;
    case "get_menu":
      response = await getMenuTool(user, args);
      break;
    case "add_to_cart":
      response = await addToCartTool(user, args);
      break;
    case "view_cart":
      response = await viewCartTool(user, {});
      break;
    case "preview_order":
      response = await issueOrderConfirmation(user);
      break;
    case "place_order":
      response = await commitOrderWithConfirmation(user, args);
      break;
    case "track_order":
      response = await trackOrderTool(user, args);
      break;
    case "cancel_order":
      response = await cancelOrderTool(user, args);
      break;
  }

  const resultText = response.content[0]?.text ?? "{}";
  let resultObj: unknown;
  try {
    resultObj = JSON.parse(resultText);
  } catch {
    resultObj = resultText;
  }
  const errorCode =
    response.isError && resultObj && typeof resultObj === "object" && "error" in resultObj
      ? String((resultObj as { error: unknown }).error)
      : response.isError
      ? "TOOL_ERROR"
      : null;

  const compactResult =
    errorCode || !compactCtx
      ? JSON.stringify(sanitizeToolOutputForLlm(resultObj))
      : formatToolResultForLlm(name, resultObj, {
          user,
          args,
          latestUserText: compactCtx.latestUserText,
          explicitNames: compactCtx.explicitNames,
          allergenSafety: compactCtx.allergenSafety,
        });
  if (!errorCode) logToolCompaction(name, resultText, compactResult);

  return {
    resultText: compactResult,
    rawResult: resultObj,
    trace: {
      type: "tool_trace",
      name,
      argsSummary: summarizeArgs(name, args),
      result: errorCode ? { error: errorCode } : buildUiTraceResult(name, resultObj),
      errorCode,
      isError: Boolean(response.isError),
      durationMs: Date.now() - started,
    },
  };
}
