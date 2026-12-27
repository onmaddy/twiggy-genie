import {
  pgTable,
  text,
  integer,
  doublePrecision,
  real,
  boolean,
  timestamp,
  uuid,
  jsonb,
  pgEnum,
  unique,
} from "drizzle-orm/pg-core";

export const dietEnum = pgEnum("diet", ["veg", "jain", "eggetarian", "nonveg"]);
export const vegTypeEnum = pgEnum("veg_type", ["veg", "egg", "nonveg"]);
export const orderStatusEnum = pgEnum("order_status", [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
]);

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").unique().notNull(),
  passwordHash: text("password_hash").notNull(),
  name: text("name"),
  city: text("city").notNull(),
  address: text("address"),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  diet: dietEnum("diet").notNull().default("nonveg"),
  allergens: text("allergens")
    .array()
    .notNull()
    .default([] as any),
  defaultBudget: integer("default_budget").notNull().default(500),
  isEvalUser: boolean("is_eval_user").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const restaurants = pgTable("restaurants", {
  id: text("id").primaryKey(), // R001-R120
  name: text("name").notNull(),
  city: text("city").notNull(),
  cuisine: text("cuisine").notNull(),
  description: text("description").notNull(),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  rating: real("rating").notNull(),
  openHours: text("open_hours").notNull(),
  isOpen: boolean("is_open").notNull(),
  priceBand: integer("price_band").notNull(),
});

export const dishes = pgTable("dishes", {
  id: text("id").primaryKey(), // D0001-D3000
  restaurantId: text("restaurant_id")
    .notNull()
    .references(() => restaurants.id),
  name: text("name").notNull(),
  vegType: vegTypeEnum("veg_type").notNull(),
  jainFriendly: boolean("jain_friendly").notNull(),
  spiceLevel: integer("spice_level").notNull(),
  allergens: text("allergens")
    .array()
    .notNull()
    .default([] as any),
  price: integer("price").notNull(),
  prepMinutes: integer("prep_minutes").notNull(),
  rating: real("rating").notNull(),
});

export const carts = pgTable("carts", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id),
  restaurantId: text("restaurant_id").references(() => restaurants.id),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const cartItems = pgTable(
  "cart_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    cartId: uuid("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    dishId: text("dish_id")
      .notNull()
      .references(() => dishes.id),
    quantity: integer("quantity").notNull(),
    unitPrice: integer("unit_price").notNull(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    unq: unique().on(t.cartId, t.dishId),
  })
);

export const orderConfirmations = pgTable("order_confirmations", {
  confirmationId: uuid("confirmation_id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  cartHash: text("cart_hash").notNull(),
  totalAmount: integer("total_amount").notNull(),
  requiresHighValueConfirm: boolean("requires_high_value_confirm")
    .notNull()
    .default(false),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const orders = pgTable("orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  restaurantId: text("restaurant_id")
    .notNull()
    .references(() => restaurants.id),
  confirmationId: uuid("confirmation_id")
    .notNull()
    .unique()
    .references(() => orderConfirmations.confirmationId),
  itemsSnapshot: jsonb("items_snapshot").notNull(),
  totalAmount: integer("total_amount").notNull(),
  etaMinutes: integer("eta_minutes").notNull(),
  status: orderStatusEnum("status").notNull().default("PLACED"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const injectionAlerts = pgTable("injection_alerts", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  restaurantId: text("restaurant_id"),
  source: text("source").notNull(),
  reason: text("reason").notNull(),
  filteredClauses: integer("filtered_clauses").notNull().default(1),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type GroupOrderStatus = "OPEN" | "LOCKED" | "MERGED" | "CANCELLED";

export const groupOrders = pgTable("group_orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  hostUserId: uuid("host_user_id")
    .notNull()
    .references(() => users.id),
  restaurantId: text("restaurant_id")
    .notNull()
    .references(() => restaurants.id),
  hostName: text("host_name").notNull(),
  status: text("status").$type<GroupOrderStatus>().notNull().default("OPEN"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  expiresAt: timestamp("expires_at").notNull(),
});

export const groupOrderItems = pgTable(
  "group_order_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupOrderId: uuid("group_order_id")
      .notNull()
      .references(() => groupOrders.id, { onDelete: "cascade" }),
    participantName: text("participant_name").notNull(),
    dishId: text("dish_id")
      .notNull()
      .references(() => dishes.id),
    quantity: integer("quantity").notNull(),
    unitPrice: integer("unit_price").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    unq: unique("group_order_items_participant_dish_unique").on(
      t.groupOrderId,
      t.participantName,
      t.dishId
    ),
  })
);
