import { randomInt } from "crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import {
  carts,
  cartItems,
  dishes,
  groupOrderItems,
  groupOrders,
  restaurants,
  users,
  type GroupOrderStatus,
} from "@/db/schema";
import {
  checkAllergenCompliance,
  checkDietCompliance,
  sanitizeCatalogTextDetailed,
} from "./guardrails";
import { calculateDistance, calculateETA } from "./search";
import type { TGUser } from "./service";
import { getCartPayload, type CartPayload } from "./cartView";
import { buildMenuGroups, type MenuBaseGroup } from "./menuGrouping";
import {
  normalizeGroupOrderParticipantName,
  normalizeGroupOrderView,
} from "./groupOrderSync";
import type { GroupOrderView as ClientGroupOrderView } from "@/lib/client-types";

const GROUP_CODE_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const GROUP_ORDER_TTL_HOURS = 2;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type GroupOrderError = {
  ok: false;
  status: number;
  error: string;
  message: string;
};

export type GroupOrderItemView = {
  id: string;
  participantName: string;
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  prepMinutes: number;
  createdAt: string;
};

export type GroupOrderParticipant = {
  participantName: string;
  itemCount: number;
  subtotal: number;
  items: GroupOrderItemView[];
};

export type GroupOrderMenuItemView = {
  id: string;
  restaurantId: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  price: number;
  prepMinutes: number;
  rating: number;
};

export type GroupOrderView = {
  groupOrder: {
    id: string;
    code: string;
    hostName: string;
    restaurantId: string;
    status: GroupOrderStatus;
    createdAt: string;
    expiresAt: string;
    isExpired: boolean;
  };
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    description: string;
    rating: number;
    openHours: string;
    priceBand: number;
    isOpen: boolean;
    etaMinutes: number;
  };
  menu: GroupOrderMenuItemView[];
  /** Canonical base-dish groups with size/variant options. */
  menuGroups: MenuBaseGroup<GroupOrderMenuItemView>[];
  items: GroupOrderItemView[];
  perPerson: GroupOrderParticipant[];
  participantCount: number;
  totalItems: number;
  grandTotal: number;
  etaMinutes: number;
};

export type MergedGroupItem = {
  id: string;
  participantName: string;
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
};

export type BlockedGroupItem = MergedGroupItem & {
  code: string;
  reason: string;
};

export type GroupOrderMergeResult = {
  ok: true;
  view: GroupOrderView;
  mergedItems: MergedGroupItem[];
  blockedItems: BlockedGroupItem[];
  cart: CartPayload;
};

function fail(status: number, error: string, message: string): GroupOrderError {
  return { ok: false, status, error, message };
}

/** 10-char URL-safe unguessable token (mixed-case alphanumeric, ~59.5 bits). */
export function generateGroupCode(): string {
  let out = "";
  for (let i = 0; i < 10; i++) {
    out += GROUP_CODE_ALPHABET[randomInt(0, GROUP_CODE_ALPHABET.length)];
  }
  return out;
}

export function normalizeParticipantName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 80);
}

function parseGroupItemQuantity(raw: unknown): number | null {
  const value = raw === undefined ? 1 : raw;
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < 1 || value > 10) return null;
  return value;
}

async function buildGroupOrderView(
  group: typeof groupOrders.$inferSelect,
  expired: boolean
): Promise<{ ok: true; view: GroupOrderView } | GroupOrderError> {
  const [restaurantRows, menuRows, itemRows, hostRows] = await Promise.all([
    db.select().from(restaurants).where(eq(restaurants.id, group.restaurantId)).limit(1),
    db
      .select()
      .from(dishes)
      .where(eq(dishes.restaurantId, group.restaurantId))
      .orderBy(asc(dishes.name)),
    db
      .select({ item: groupOrderItems, dish: dishes })
      .from(groupOrderItems)
      .innerJoin(dishes, eq(groupOrderItems.dishId, dishes.id))
      .where(eq(groupOrderItems.groupOrderId, group.id))
      .orderBy(asc(groupOrderItems.createdAt), asc(groupOrderItems.id)),
    db
      .select({ lat: users.lat, lng: users.lng })
      .from(users)
      .where(eq(users.id, group.hostUserId))
      .limit(1),
  ]);

  const restaurant = restaurantRows[0];
  if (!restaurant) {
    return fail(404, "RESTAURANT_NOT_FOUND", "Restaurant not found.");
  }

  const items: GroupOrderItemView[] = itemRows.map(({ item, dish }) => ({
    id: item.id,
    participantName: item.participantName,
    dishId: dish.id,
    name: dish.name,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    lineTotal: item.quantity * item.unitPrice,
    vegType: dish.vegType,
    jainFriendly: dish.jainFriendly,
    spiceLevel: dish.spiceLevel,
    allergens: dish.allergens,
    prepMinutes: dish.prepMinutes,
    createdAt: item.createdAt.toISOString(),
  }));

  const byParticipant = new Map<string, GroupOrderParticipant>();
  for (const item of items) {
    let participant = byParticipant.get(item.participantName);
    if (!participant) {
      participant = {
        participantName: item.participantName,
        itemCount: 0,
        subtotal: 0,
        items: [],
      };
      byParticipant.set(item.participantName, participant);
    }
    participant.items.push(item);
    participant.itemCount += item.quantity;
    participant.subtotal += item.lineTotal;
  }
  const perPerson = Array.from(byParticipant.values());
  const grandTotal = items.reduce((sum, item) => sum + item.lineTotal, 0);
  const totalItems = items.reduce((sum, item) => sum + item.quantity, 0);

  const host = hostRows[0];
  const distanceKm = host
    ? calculateDistance(host.lat, host.lng, restaurant.lat, restaurant.lng)
    : 0;
  const maxPrep = items.length ? Math.max(...items.map((item) => item.prepMinutes)) : 15;
  const etaMinutes = calculateETA(distanceKm, maxPrep);

  const sanitizedDesc = sanitizeCatalogTextDetailed(restaurant.description);

  const menu: GroupOrderMenuItemView[] = menuRows.map((dish) => ({
    id: dish.id,
    restaurantId: dish.restaurantId,
    name: dish.name,
    vegType: dish.vegType,
    jainFriendly: dish.jainFriendly,
    spiceLevel: dish.spiceLevel,
    allergens: dish.allergens,
    price: dish.price,
    prepMinutes: dish.prepMinutes,
    rating: dish.rating,
  }));

  const rawView: GroupOrderView = {
    groupOrder: {
      id: group.id,
      code: group.code,
      hostName: group.hostName,
      restaurantId: group.restaurantId,
      status: group.status,
      createdAt: group.createdAt.toISOString(),
      expiresAt: group.expiresAt.toISOString(),
      isExpired: expired,
    },
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      description: sanitizedDesc.text,
      rating: restaurant.rating,
      openHours: restaurant.openHours,
      priceBand: restaurant.priceBand,
      isOpen: restaurant.isOpen,
      etaMinutes,
    },
    menu,
    menuGroups: buildMenuGroups(menu),
    items,
    perPerson,
    participantCount: perPerson.length,
    totalItems,
    grandTotal,
    etaMinutes,
  };

  const normalized = normalizeGroupOrderView<ClientGroupOrderView>(
    rawView as ClientGroupOrderView
  ) as GroupOrderView;

  return { ok: true, view: normalized };
}

export async function createGroupOrder(
  user: TGUser,
  input: { restaurantId?: unknown }
): Promise<
  | { ok: true; code: string; groupOrder: typeof groupOrders.$inferSelect }
  | GroupOrderError
> {
  let requestedRestaurantId: string | undefined;
  if (
    input.restaurantId !== undefined &&
    input.restaurantId !== null &&
    input.restaurantId !== ""
  ) {
    if (typeof input.restaurantId !== "string") {
      return fail(400, "INVALID_RESTAURANT_ID", "restaurantId must be a string.");
    }
    requestedRestaurantId = input.restaurantId.trim();
    if (!requestedRestaurantId) {
      return fail(400, "INVALID_RESTAURANT_ID", "restaurantId must not be empty.");
    }
  }

  const [cart] = await db
    .select()
    .from(carts)
    .where(eq(carts.userId, user.id))
    .limit(1);

  const restaurantId = requestedRestaurantId ?? cart?.restaurantId ?? undefined;
  if (!restaurantId) {
    return fail(
      400,
      "RESTAURANT_REQUIRED",
      "Add a dish to your cart or choose an open restaurant before starting a group order."
    );
  }

  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);
  if (!restaurant) {
    return fail(404, "RESTAURANT_NOT_FOUND", "Restaurant not found.");
  }
  if (!restaurant.isOpen) {
    return fail(
      409,
      "RESTAURANT_CLOSED",
      "This restaurant is not accepting orders right now."
    );
  }

  let seedRows: Array<{ dishId: string; quantity: number; price: number }> = [];
  if (cart) {
    const rows = await db
      .select({ item: cartItems, dish: dishes })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .where(
        and(eq(cartItems.cartId, cart.id), eq(dishes.restaurantId, restaurantId))
      );
    seedRows = rows.map(({ item, dish }) => ({
      dishId: dish.id,
      quantity: Math.min(10, Math.max(1, Math.trunc(item.quantity))),
      price: dish.price,
    }));
  }

  const expiresRes = await pool.query(
    "SELECT (NOW() + ($1::text || ' hours')::interval) AS expires_at",
    [String(GROUP_ORDER_TTL_HOURS)]
  );
  const expiresAt = new Date(expiresRes.rows[0].expires_at);
  const hostName = (
    user.name?.trim() ||
    user.email?.split("@")[0] ||
    "Host"
  ).slice(0, 80);

  let created: typeof groupOrders.$inferSelect | undefined;
  for (let attempt = 0; attempt < 6 && !created; attempt++) {
    const code = generateGroupCode();
    const [row] = await db
      .insert(groupOrders)
      .values({
        code,
        hostUserId: user.id,
        restaurantId,
        hostName,
        status: "OPEN",
        expiresAt,
      })
      .onConflictDoNothing({ target: groupOrders.code })
      .returning();
    if (row) created = row;
  }
  if (!created) {
    return fail(
      500,
      "GROUP_ORDER_CODE_FAILED",
      "Could not allocate a group order code. Please try again."
    );
  }

  if (seedRows.length > 0) {
    await db.insert(groupOrderItems).values(
      seedRows.map((row) => ({
        groupOrderId: created!.id,
        participantName: hostName,
        dishId: row.dishId,
        quantity: row.quantity,
        unitPrice: row.price,
      }))
    );
  }

  return { ok: true, code: created.code, groupOrder: created };
}

export async function getGroupOrderView(
  code: string
): Promise<{ ok: true; view: GroupOrderView } | GroupOrderError> {
  const trimmed = typeof code === "string" ? code.trim() : "";
  if (!trimmed) {
    return fail(404, "GROUP_ORDER_NOT_FOUND", "Group order not found.");
  }
  const [row] = await db
    .select({
      order: groupOrders,
      expired: sql<boolean>`(${groupOrders.expiresAt} <= NOW())`,
    })
    .from(groupOrders)
    .where(eq(groupOrders.code, trimmed))
    .limit(1);
  if (!row) {
    return fail(404, "GROUP_ORDER_NOT_FOUND", "Group order not found.");
  }
  return buildGroupOrderView(row.order, Boolean(row.expired));
}

export async function addGroupOrderItem(
  code: string,
  input: { participantName?: unknown; dishId?: unknown; quantity?: unknown }
): Promise<
  | { ok: true; item: GroupOrderItemView; view: GroupOrderView }
  | GroupOrderError
> {
  const participantName = normalizeParticipantName(input.participantName);
  if (!participantName) {
    return fail(
      400,
      "PARTICIPANT_NAME_REQUIRED",
      "Enter your name before adding dishes."
    );
  }
  const dishId = typeof input.dishId === "string" ? input.dishId.trim() : "";
  if (!dishId) {
    return fail(400, "DISH_REQUIRED", "dishId is required.");
  }
  const quantity = parseGroupItemQuantity(input.quantity);
  if (quantity === null) {
    return fail(
      400,
      "INVALID_QUANTITY",
      "Quantity must be a whole number between 1 and 10."
    );
  }

  const trimmed = typeof code === "string" ? code.trim() : "";
  if (!trimmed) {
    return fail(404, "GROUP_ORDER_NOT_FOUND", "Group order not found.");
  }

  const [row] = await db
    .select({
      order: groupOrders,
      expired: sql<boolean>`(${groupOrders.expiresAt} <= NOW())`,
    })
    .from(groupOrders)
    .where(eq(groupOrders.code, trimmed))
    .limit(1);
  if (!row) {
    return fail(404, "GROUP_ORDER_NOT_FOUND", "Group order not found.");
  }
  if (row.order.status !== "OPEN") {
    return fail(
      409,
      "GROUP_ORDER_NOT_OPEN",
      `This group order is ${row.order.status.toLowerCase()} and can no longer be edited.`
    );
  }
  if (row.expired) {
    return fail(
      409,
      "GROUP_ORDER_EXPIRED",
      "This group order has expired."
    );
  }

  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, row.order.restaurantId))
    .limit(1);
  if (!restaurant) {
    return fail(404, "RESTAURANT_NOT_FOUND", "Restaurant not found.");
  }
  if (!restaurant.isOpen) {
    return fail(
      409,
      "RESTAURANT_CLOSED",
      "This restaurant is not accepting orders right now."
    );
  }

  const [dish] = await db
    .select()
    .from(dishes)
    .where(eq(dishes.id, dishId))
    .limit(1);
  if (!dish) {
    return fail(404, "DISH_NOT_FOUND", "Dish not found.");
  }
  if (dish.restaurantId !== row.order.restaurantId) {
    return fail(
      400,
      "DISH_RESTAURANT_MISMATCH",
      "That dish is not on this group order's restaurant menu."
    );
  }

  const [saved] = await db
    .insert(groupOrderItems)
    .values({
      groupOrderId: row.order.id,
      participantName,
      dishId: dish.id,
      quantity,
      unitPrice: dish.price,
    })
    .onConflictDoUpdate({
      target: [
        groupOrderItems.groupOrderId,
        groupOrderItems.participantName,
        groupOrderItems.dishId,
      ],
      set: { quantity, unitPrice: dish.price },
    })
    .returning();

  const viewResult = await getGroupOrderView(trimmed);
  if (!viewResult.ok) return viewResult;
  const item =
    viewResult.view.items.find((entry) => entry.id === saved.id) ?? {
      id: saved.id,
      participantName: saved.participantName,
      dishId: saved.dishId,
      name: dish.name,
      quantity: saved.quantity,
      unitPrice: saved.unitPrice,
      lineTotal: saved.quantity * saved.unitPrice,
      vegType: dish.vegType,
      jainFriendly: dish.jainFriendly,
      spiceLevel: dish.spiceLevel,
      allergens: dish.allergens,
      prepMinutes: dish.prepMinutes,
      createdAt: saved.createdAt.toISOString(),
    };

  return { ok: true, item, view: viewResult.view };
}

export async function removeGroupOrderItem(
  code: string,
  itemId: string
): Promise<{ ok: true; removedItemId: string; view: GroupOrderView } | GroupOrderError> {
  const trimmed = typeof code === "string" ? code.trim() : "";
  if (!trimmed) {
    return fail(404, "GROUP_ORDER_NOT_FOUND", "Group order not found.");
  }
  if (typeof itemId !== "string" || !UUID_RE.test(itemId.trim())) {
    return fail(404, "ITEM_NOT_FOUND", "That group order item was not found.");
  }

  const [row] = await db
    .select({
      order: groupOrders,
      expired: sql<boolean>`(${groupOrders.expiresAt} <= NOW())`,
    })
    .from(groupOrders)
    .where(eq(groupOrders.code, trimmed))
    .limit(1);
  if (!row) {
    return fail(404, "GROUP_ORDER_NOT_FOUND", "Group order not found.");
  }
  if (row.order.status !== "OPEN") {
    return fail(
      409,
      "GROUP_ORDER_NOT_OPEN",
      `This group order is ${row.order.status.toLowerCase()} and can no longer be edited.`
    );
  }
  if (row.expired) {
    return fail(409, "GROUP_ORDER_EXPIRED", "This group order has expired.");
  }

  const deleted = await db
    .delete(groupOrderItems)
    .where(
      and(
        eq(groupOrderItems.id, itemId.trim()),
        eq(groupOrderItems.groupOrderId, row.order.id)
      )
    )
    .returning({ id: groupOrderItems.id });
  if (deleted.length === 0) {
    return fail(404, "ITEM_NOT_FOUND", "That group order item was not found.");
  }

  const viewResult = await getGroupOrderView(trimmed);
  if (!viewResult.ok) return viewResult;
  return { ok: true, removedItemId: deleted[0].id, view: viewResult.view };
}

export async function mergeGroupOrder(
  code: string,
  user: TGUser
): Promise<GroupOrderMergeResult | GroupOrderError> {
  const trimmed = typeof code === "string" ? code.trim() : "";
  if (!trimmed) {
    return fail(404, "GROUP_ORDER_NOT_FOUND", "Group order not found.");
  }

  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        order: groupOrders,
        expired: sql<boolean>`(${groupOrders.expiresAt} <= NOW())`,
      })
      .from(groupOrders)
      .where(eq(groupOrders.code, trimmed))
      .limit(1)
      .for("update");
    if (!row) {
      return fail(404, "GROUP_ORDER_NOT_FOUND", "Group order not found.");
    }
    const { order } = row;
    if (order.hostUserId !== user.id) {
      return fail(
        403,
        "FORBIDDEN",
        "Only the group order host can merge it into a cart."
      );
    }
    if (order.status !== "OPEN") {
      return fail(
        409,
        "GROUP_ORDER_NOT_OPEN",
        `This group order is ${order.status.toLowerCase()} and can no longer be merged.`
      );
    }
    if (row.expired) {
      return fail(409, "GROUP_ORDER_EXPIRED", "This group order has expired.");
    }

    const [restaurant] = await tx
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, order.restaurantId))
      .limit(1);
    if (!restaurant) {
      return fail(404, "RESTAURANT_NOT_FOUND", "Restaurant not found.");
    }

    const itemRows = await tx
      .select({ item: groupOrderItems, dish: dishes })
      .from(groupOrderItems)
      .innerJoin(dishes, eq(groupOrderItems.dishId, dishes.id))
      .where(eq(groupOrderItems.groupOrderId, order.id))
      .orderBy(asc(groupOrderItems.createdAt), asc(groupOrderItems.id));

    const [existingCart] = await tx
      .select()
      .from(carts)
      .where(eq(carts.userId, user.id))
      .limit(1);
    const existingCartItems = existingCart
      ? await tx
          .select({ id: cartItems.id })
          .from(cartItems)
          .where(eq(cartItems.cartId, existingCart.id))
      : [];
    const cartHasOtherRestaurant = Boolean(
      existingCart?.restaurantId &&
        existingCart.restaurantId !== order.restaurantId &&
        existingCartItems.length > 0
    );

    const mergedItems: MergedGroupItem[] = [];
    const blockedItems: BlockedGroupItem[] = [];
    const safeByDish = new Map<string, { dish: typeof dishes.$inferSelect; quantity: number }>();

    for (const { item, dish } of itemRows) {
      const line: MergedGroupItem = {
        id: item.id,
        participantName:
          normalizeGroupOrderParticipantName(item.participantName) ||
          item.participantName,
        dishId: dish.id,
        name: dish.name,
        quantity: item.quantity,
        unitPrice: dish.price,
        lineTotal: item.quantity * dish.price,
      };

      let block: { code: string; reason: string } | null = null;
      if (cartHasOtherRestaurant) {
        block = {
          code: "CART_RESTAURANT_MISMATCH",
          reason: `Your cart already contains items from another restaurant. Clear your cart before merging ${restaurant.name}.`,
        };
      } else if (!restaurant.isOpen) {
        block = {
          code: "RESTAURANT_CLOSED",
          reason: "This restaurant is not accepting orders right now.",
        };
      } else {
        const dietCheck = checkDietCompliance(user.diet, dish);
        if (!dietCheck.allowed) {
          block = {
            code: "DIET_VIOLATION",
            reason:
              dietCheck.reason ||
              `Not compatible with your ${user.diet} diet profile.`,
          };
        } else {
          const allergenCheck = checkAllergenCompliance(user.allergens, dish);
          if (!allergenCheck.allowed) {
            const matched = allergenCheck.matched?.length
              ? ` (${allergenCheck.matched.join(", ")})`
              : "";
            block = {
              code: "ALLERGEN_VIOLATION",
              reason: `${allergenCheck.reason || "Contains a declared allergen"}${matched}.`,
            };
          }
        }
      }

      if (block) {
        blockedItems.push({ ...line, ...block });
        continue;
      }

      mergedItems.push(line);
      const existing = safeByDish.get(dish.id);
      if (existing) {
        existing.quantity += item.quantity;
      } else {
        safeByDish.set(dish.id, { dish, quantity: item.quantity });
      }
    }

    if (!cartHasOtherRestaurant && mergedItems.length > 0) {
      let targetCart = existingCart;
      if (!targetCart && safeByDish.size > 0) {
        [targetCart] = await tx
          .insert(carts)
          .values({
            userId: user.id,
            restaurantId: order.restaurantId,
            updatedAt: new Date(),
          })
          .returning();
      }
      if (targetCart) {
        await tx.delete(cartItems).where(eq(cartItems.cartId, targetCart.id));
        if (safeByDish.size > 0) {
          await tx.insert(cartItems).values(
            Array.from(safeByDish.values()).map(({ dish, quantity }) => ({
              cartId: targetCart!.id,
              dishId: dish.id,
              quantity,
              unitPrice: dish.price,
            }))
          );
        }
        await tx
          .update(carts)
          .set({
            restaurantId: safeByDish.size > 0 ? order.restaurantId : null,
            updatedAt: new Date(),
          })
          .where(eq(carts.id, targetCart.id));
      }
    }

    const [updated] = await tx
      .update(groupOrders)
      .set({ status: "MERGED" })
      .where(eq(groupOrders.id, order.id))
      .returning();
    if (!updated) {
      return fail(500, "MERGE_FAILED", "Could not update the group order.");
    }

    return {
      ok: true as const,
      mergedItems,
      blockedItems,
    };
  });

  if (!outcome.ok) return outcome;

  const viewResult = await getGroupOrderView(trimmed);
  if (!viewResult.ok) return viewResult;
  const cart = await getCartPayload(user);

  return {
    ok: true,
    view: viewResult.view,
    mergedItems: outcome.mergedItems,
    blockedItems: outcome.blockedItems,
    cart,
  };
}
