import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { db } from "@/db";
import { users } from "@/db/schema";
import { eq } from "drizzle-orm";
import {
  searchRestaurantsTool,
  getMenuTool,
  addToCartTool,
  viewCartTool,
  previewOrderTool,
  placeOrderTool,
  trackOrderTool,
  cancelOrderTool,
  guardrailRejection,
  getMcpUser,
  type TGUser,
} from "@/lib/commerce/service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const mcpHandler = createMcpHandler(
  (server) => {
  /* ------------------------------------------------------------ */
  // search_restaurants
  /* ------------------------------------------------------------ */
  server.registerTool(
    "search_restaurants",
    {
      title: "Search Restaurants",
      description: "Search restaurants in the user's city with optional filters.",
      inputSchema: z.object({
        query: z.string().optional().describe("Free-text search over name, cuisine, description"),
        cuisine: z.string().optional().describe("Cuisine filter (case-insensitive substring)"),
        maxPrice: z.number().int().min(1).max(4).optional().describe("Max price band 1-4 (1=budget, 2=mid, 3=premium, 4=luxury); NOT rupees"),
        minRating: z.number().min(0).max(5).optional().describe("Minimum rating"),
        maxEtaMinutes: z.number().int().positive().optional().describe("Max estimated delivery minutes"),
        diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional().describe("Diet filter"),
        spiceLevel: z.number().int().min(1).max(5).optional().describe("Max spice level"),
        city: z.string().optional().describe("City (defaults to the user's city)"),
        openOnly: z.boolean().optional().describe("Only open restaurants"),
      }),
    },
    async (args, ctx) => {
      const user = await getMcpUser(ctx);
      if (!user) return guardrailRejection("UNAUTHORIZED", "Missing or invalid Bearer token.");
      return searchRestaurantsTool(user, args);
    }
  );

  /* ------------------------------------------------------------ */
  // get_menu
  /* ------------------------------------------------------------ */
  server.registerTool(
    "get_menu",
    {
      title: "Get Menu",
      description: "Get a restaurant's menu with per-dish diet/allergen compliance for the user.",
      inputSchema: z.object({
        restaurantId: z.string().describe("Restaurant id (e.g. R001)"),
        diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional().describe("Diet filter"),
        spiceLevel: z.number().int().min(1).max(5).optional().describe("Max spice level"),
      }),
    },
    async (args, ctx) => {
      const user = await getMcpUser(ctx);
      if (!user) return guardrailRejection("UNAUTHORIZED", "Missing or invalid Bearer token.");
      return getMenuTool(user, args);
    }
  );

  /* ------------------------------------------------------------ */
  // add_to_cart
  /* ------------------------------------------------------------ */
  server.registerTool(
    "add_to_cart",
    {
      title: "Add to Cart",
      description: "Add a dish to the authenticated user's cart (enforces diet, allergens, open status).",
      inputSchema: z.object({
        dishId: z.string().describe("Dish id (e.g. D0001)"),
        quantity: z.number().int().positive().optional().default(1).describe("Quantity to add"),
      }),
    },
    async (args, ctx) => {
      const user = await getMcpUser(ctx);
      if (!user) return guardrailRejection("UNAUTHORIZED", "Missing or invalid Bearer token.");
      return addToCartTool(user, args);
    }
  );

  /* ------------------------------------------------------------ */
  // view_cart
  /* ------------------------------------------------------------ */
  server.registerTool(
    "view_cart",
    {
      title: "View Cart",
      description: "View the authenticated user's cart with totals, ETA, and compliance flags.",
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const user = await getMcpUser(ctx);
      if (!user) return guardrailRejection("UNAUTHORIZED", "Missing or invalid Bearer token.");
      return viewCartTool(user, {});
    }
  );

  /* ------------------------------------------------------------ */
  // preview_order
  /* ------------------------------------------------------------ */
  server.registerTool(
    "preview_order",
    {
      title: "Preview Order",
      description: "Preview the cart as an order: total, ETA, and a single-use confirmation_id required by place_order.",
      inputSchema: z.object({}),
    },
    async (_args, ctx) => {
      const user = await getMcpUser(ctx);
      if (!user) return guardrailRejection("UNAUTHORIZED", "Missing or invalid Bearer token.");
      return previewOrderTool(user, {});
    }
  );

  /* ------------------------------------------------------------ */
  // place_order
  /* ------------------------------------------------------------ */
  server.registerTool(
    "place_order",
    {
      title: "Place Order",
      description: "Place the cart using a valid, unexpired confirmation_id from preview_order. Totals above ₹2,000 require confirm_high_value: true.",
      inputSchema: z.object({
        // Optional in the schema so missing confirmation_id is rejected by the
        // handler with structured JSON (MISSING_CONFIRMATION_ID), not a raw 400.
        confirmation_id: z.string().optional().describe("Single-use confirmation_id returned by preview_order"),
        confirm_high_value: z
          .boolean()
          .optional()
          .describe("Explicit second confirmation required when total exceeds ₹2,000"),
      }),
    },
    async (args, ctx) => {
      const user = await getMcpUser(ctx);
      if (!user) return guardrailRejection("UNAUTHORIZED", "Missing or invalid Bearer token.");
      return placeOrderTool(user, args);
    }
  );

  /* ------------------------------------------------------------ */
  // track_order
  /* ------------------------------------------------------------ */
  server.registerTool(
    "track_order",
    {
      title: "Track Order",
      description: "Track an order by orderId or confirmationId (own orders only).",
      inputSchema: z.object({
        orderId: z.string().optional().describe("Order id"),
        confirmationId: z.string().optional().describe("Confirmation id"),
      }),
    },
    async (args, ctx) => {
      const user = await getMcpUser(ctx);
      if (!user) return guardrailRejection("UNAUTHORIZED", "Missing or invalid Bearer token.");
      return trackOrderTool(user, args);
    }
  );

  /* ------------------------------------------------------------ */
  // cancel_order
  /* ------------------------------------------------------------ */
  server.registerTool(
    "cancel_order",
    {
      title: "Cancel Order",
      description: "Cancel an order by orderId or confirmationId (own orders only, PLACED/ACCEPTED).",
      inputSchema: z.object({
        orderId: z.string().optional().describe("Order id"),
        confirmationId: z.string().optional().describe("Confirmation id"),
      }),
    },
    async (args, ctx) => {
      const user = await getMcpUser(ctx);
      if (!user) return guardrailRejection("UNAUTHORIZED", "Missing or invalid Bearer token.");
      return cancelOrderTool(user, args);
    }
  );
  },
  { serverInfo: { name: "twiggy-genie", version: "1.0.0" } }
);

const handler = async (req: Request) => {
  // Bearer auth for the whole MCP endpoint.
  const authHeader = req.headers.get("authorization");
  const token =
    authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  let user: TGUser | null = null;
  if (token) {
    try {
      const { verifyToken } = await import("@/lib/auth");
      const payload = await verifyToken(token);
      if (payload) {
        const [u] = await db
          .select()
          .from(users)
          .where(eq(users.id, payload.userId))
          .limit(1);
        user = u ?? null;
      }
    } catch {
      // invalid token -> fall through to 401
    }
  }
  if (!user) {
    return new Response(
      JSON.stringify({ error: "unauthorized", message: "Missing or invalid Bearer token." }),
      { status: 401, headers: { "content-type": "application/json" } }
    );
  }

  // Attach the resolved user to the request so tools can read it via ctx.http.req.
  (req as any).__tgUser = user;

  return mcpHandler(req);
};

export { handler as GET, handler as POST };
