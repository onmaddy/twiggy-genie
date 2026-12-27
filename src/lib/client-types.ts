export type UserProfile = {
  id: string;
  email: string;
  name: string | null;
  city: string;
  address: string | null;
  lat: number;
  lng: number;
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[];
  defaultBudget: number;
};

export type CartItem = {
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
  prepMinutes: number;
};

export type CartState = {
  cart: { id: string; restaurantId: string | null; updatedAt: string } | null;
  items: CartItem[];
  totalAmount: number;
  itemCount: number;
  restaurant: { id: string; name: string; city: string; cuisine: string; isOpen: boolean; distanceKm?: number } | null;
  etaMinutes: number;
  requiresHighValueConfirm: boolean;
};

export type DishRecommendation = {
  id: string;
  name: string;
  price: number | null;
  vegType?: string;
  jainFriendly?: boolean;
  spiceLevel?: number;
  allergens?: string[];
  rating?: number;
  etaMinutes?: number;
  restaurantId: string;
  restaurantName?: string;
};

export type GroupOrderStatus = "OPEN" | "LOCKED" | "MERGED" | "CANCELLED";

export type GroupOrderMenuItem = {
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

export type GroupOrderLineItem = {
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
  items: GroupOrderLineItem[];
};

export type GroupOrderMenuVariantOption = {
  key: string;
  variant: string;
  dish: GroupOrderMenuItem;
  memberDishIds: string[];
  duplicateCount: number;
};

export type GroupOrderMenuGroup = {
  key: string;
  name: string;
  variants: GroupOrderMenuVariantOption[];
  memberDishIds: string[];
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
  menu: GroupOrderMenuItem[];
  /** Canonical base-dish groups with variant options; falls back to menu if absent. */
  menuGroups?: GroupOrderMenuGroup[];
  items: GroupOrderLineItem[];
  perPerson: GroupOrderParticipant[];
  participantCount: number;
  totalItems: number;
  grandTotal: number;
  etaMinutes: number;
};

export type GroupOrderMergedItem = {
  id: string;
  participantName: string;
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
};

export type GroupOrderBlockedItem = GroupOrderMergedItem & {
  code: string;
  reason: string;
};

export type GroupOrderMergeResponse = GroupOrderView & {
  mergedItems: GroupOrderMergedItem[];
  blockedItems: GroupOrderBlockedItem[];
  cart: CartState;
};

export type ChatToolTrace = {
  name: string;
  argsSummary: string;
  result: unknown;
  errorCode: string | null;
  isError: boolean;
  durationMs: number;
  /** Safe prior-turn menu metadata for dish-name follow-up grounding. */
  context?: {
    restaurantId?: string;
    restaurantName?: string;
    dishNames?: string[];
  };
  /** Verified safe dishes from this get_menu result for compact UI cards. */
  recommendations?: DishRecommendation[];
  /** Meal-weight clarified results contain ALL matching dishes across restaurants. */
  recommendationScope?: "meal_weight";
  recommendationWeight?: "light" | "heavy";
  /** Safe accompaniment suggestions attached ONLY to successful add_to_cart traces. */
  pairings?: DishRecommendation[];
};

export type ChatQuickOption = {
  label: string;
  prompt: string;
  description?: string;
};

export type ChatPendingClarification = {
  kind: "meal_weight";
  originalText?: string;
};

export type PriorTurnHint = {
  restaurantId?: string;
  restaurantName?: string;
  dishNames?: string[];
  /** Verified safe recommendation-card names shown in the previous turn. */
  recommendedDishNames?: string[];
  assistantText?: string;
  /** Pending meal-weight clarification awaiting a Light/Heavy reply. */
  pendingMealWeight?: ChatPendingClarification;
};

export type OrderCancelledInfo = {
  orderId: string;
  totalAmount?: number;
  etaMinutes?: number;
  updatedAt?: string;
};

export type ChatTurnStatus = "streaming" | "done" | "stopped" | "error" | "interrupted";

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  traces?: ChatToolTrace[];
  /** Actionable reply options (e.g. Light snack / tiffin vs Heavy full meal). */
  options?: ChatQuickOption[];
  /** Pending clarification metadata so chip replies survive history round-trips. */
  pendingClarification?: ChatPendingClarification;
  /** Optional turn lifecycle state (assistant messages). */
  status?: ChatTurnStatus;
  /** Human-readable failure reason when status is error/interrupted. */
  error?: string;
};

export type OrderRecord = {
  id: string;
  restaurantId: string;
  restaurantName?: string | null;
  status: string;
  totalAmount: number;
  etaMinutes: number;
  createdAt: string;
  updatedAt: string;
  itemsSnapshot: Array<{ dishId: string; name: string; quantity: number; unitPrice: number; lineTotal: number }>;
};

export type OrderStreamStatus = {
  orderId: string;
  status: string;
  totalAmount: number;
  etaMinutes: number;
  updatedAt: string;
};

export type OrderPreviewItem = {
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  vegType?: string;
  jainFriendly?: boolean;
  allergens?: string[];
  spiceLevel?: number;
};

export type OrderPreview = {
  confirmationId: string;
  expiresAt: string;
  totalAmount: number;
  itemCount: number;
  etaMinutes: number;
  requiresHighValueConfirm: boolean;
  deliveryAddress?: string;
  restaurant: {
    id: string;
    name: string;
    city?: string;
    cuisine?: string;
    isOpen?: boolean;
  } | null;
  items: OrderPreviewItem[];
  /** Client receipt time, used only for freshness checks if expiresAt is missing. */
  receivedAt?: string;
};

export type PlacedOrderReceipt = {
  orderId: string;
  restaurantId?: string;
  restaurantName?: string;
  status?: string;
  totalAmount: number;
  etaMinutes?: number;
  createdAt: string;
  confirmationId?: string;
  items: OrderPreviewItem[];
};

export type ChatAction =
  | { type: "preview_order" }
  | {
      type: "place_order";
      confirmation_id: string;
      confirm_high_value?: boolean;
    };
