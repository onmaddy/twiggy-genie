import { viewCartTool, type TGUser } from "./service";

export type CartPayload = {
  cart: { id: string; restaurantId: string | null; updatedAt: string } | null;
  items: Array<{
    cartItemId: string;
    dishId: string;
    name: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    vegType: string;
    jainFriendly: boolean;
    spiceLevel: number;
    allergens: string[];
    isSafeForUser: boolean;
    dietViolation: string | null;
    allergenViolations: string[];
    prepMinutes: number;
  }>;
  totalAmount: number;
  itemCount: number;
  restaurant: { id: string; name: string; city: string; cuisine: string; isOpen: boolean; distanceKm?: number } | null;
  etaMinutes: number;
  requiresHighValueConfirm: boolean;
};

/** Returns the user's cart payload using the same scoping as view_cart. */
export async function getCartPayload(user: TGUser): Promise<CartPayload> {
  const res = await viewCartTool(user, {});
  return JSON.parse(res.content[0].text) as CartPayload;
}
