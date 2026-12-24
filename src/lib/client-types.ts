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

export type ChatToolTrace = {
  name: string;
  argsSummary: string;
  result: unknown;
  errorCode: string | null;
  isError: boolean;
  durationMs: number;
};

export type ChatTurnStatus = "streaming" | "done" | "stopped" | "error" | "interrupted";

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  traces?: ChatToolTrace[];
  /** Optional turn lifecycle state (assistant messages). */
  status?: ChatTurnStatus;
  /** Human-readable failure reason when status is error/interrupted. */
  error?: string;
};

export type OrderRecord = {
  id: string;
  restaurantId: string;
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
