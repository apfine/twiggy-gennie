import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const users = pgTable(
  "users",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    email: text("email").unique(),
    passwordHash: text("password_hash"),
    apiTokenHash: text("api_token_hash").notNull().unique(),
    city: text("city").notNull(),
    addressLabel: text("address_label").notNull().default(""),
    addressLat: doublePrecision("address_lat").notNull(),
    addressLng: doublePrecision("address_lng").notNull(),
    addressVersion: integer("address_version").notNull().default(1),
    diet: text("diet").notNull(),
    allergens: text("allergens")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    profileVersion: integer("profile_version").notNull().default(1),
    defaultBudgetPaise: integer("default_budget_paise"),
    preferences: jsonb("preferences")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    isEvalUser: boolean("is_eval_user").notNull().default(false),
    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("users_created_idx").on(table.createdAt),
    check("users_diet_check", sql`${table.diet} in ('veg','jain','eggetarian','nonveg')`),
  ],
);

export const restaurants = pgTable(
  "restaurants",
  {
    id: varchar("id", { length: 8 }).primaryKey(),
    name: text("name").notNull(),
    city: text("city").notNull(),
    cuisine: text("cuisine").notNull(),
    descriptionRaw: text("description_raw").notNull(),
    descriptionSanitized: text("description_sanitized").notNull(),
    injectionFlagged: boolean("injection_flagged").notNull().default(false),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    rating: real("rating").notNull(),
    openHours: text("open_hours").notNull(),
    isOpen: boolean("is_open").notNull().default(true),
    priceBand: smallint("price_band").notNull(),
  },
  (table) => [
    index("restaurants_city_idx").on(table.city),
    check("restaurants_price_band_check", sql`${table.priceBand} between 1 and 4`),
  ],
);

export const dishes = pgTable(
  "dishes",
  {
    id: varchar("id", { length: 8 }).primaryKey(),
    restaurantId: varchar("restaurant_id", { length: 8 })
      .notNull()
      .references(() => restaurants.id),
    name: text("name").notNull(),
    descriptionRaw: text("description_raw").notNull().default(""),
    descriptionSanitized: text("description_sanitized").notNull().default(""),
    injectionFlagged: boolean("injection_flagged").notNull().default(false),
    vegType: text("veg_type").notNull(),
    jainFriendly: boolean("jain_friendly").notNull().default(false),
    spiceLevel: smallint("spice_level").notNull(),
    allergens: text("allergens")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    pricePaise: integer("price_paise").notNull(),
    prepMinutes: integer("prep_minutes").notNull(),
    rating: real("rating").notNull(),
    isAvailable: boolean("is_available").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("dishes_restaurant_idx").on(table.restaurantId),
    check("dishes_veg_type_check", sql`${table.vegType} in ('veg','egg','nonveg')`),
    check("dishes_price_check", sql`${table.pricePaise} >= 0`),
    // Dataset uses 0–5; 0 means "no heat" and is preserved verbatim.
    check("dishes_spice_check", sql`${table.spiceLevel} between 0 and 5`),
  ],
);

export const carts = pgTable(
  "carts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: "cascade" }),
    restaurantId: varchar("restaurant_id", { length: 8 }).references(() => restaurants.id),
    version: integer("version").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("carts_user_idx").on(table.userId)],
);

export const cartItems = pgTable(
  "cart_items",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    cartId: uuid("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    dishId: varchar("dish_id", { length: 8 })
      .notNull()
      .references(() => dishes.id),
    quantity: integer("quantity").notNull(),
    unitPricePaise: integer("unit_price_paise").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("cart_items_cart_dish_unique").on(table.cartId, table.dishId),
    index("cart_items_cart_idx").on(table.cartId),
    check(
      "cart_items_quantity_check",
      sql`${table.quantity} > 0 and ${table.quantity} <= 99`,
    ),
    check("cart_items_price_check", sql`${table.unitPricePaise} >= 0`),
  ],
);

export const groupCarts = pgTable(
  "group_carts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    code: varchar("code", { length: 16 }).notNull().unique(),
    hostUserId: uuid("host_user_id")
      .notNull()
      .references(() => users.id),
    restaurantId: varchar("restaurant_id", { length: 8 }).references(() => restaurants.id),
    mergedAllergens: text("merged_allergens")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    dietPolicy: text("diet_policy").notNull().default("nonveg"),
    status: text("status").notNull().default("OPEN"),
    version: integer("version").notNull().default(0),
    membershipRevision: integer("membership_revision").notNull().default(1),
    lastOrderId: uuid("last_order_id"),
    lockedAt: timestamp("locked_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("group_carts_status_check", sql`${table.status} in ('OPEN','LOCKED','CLOSED')`),
  ],
);

export const groupMembers = pgTable(
  "group_members",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    groupCartId: uuid("group_cart_id")
      .notNull()
      .references(() => groupCarts.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role").notNull(),
    membershipRevision: integer("membership_revision").notNull().default(1),
    joinedAt: timestamp("joined_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    unique("group_members_group_user_unique").on(table.groupCartId, table.userId),
    index("group_members_user_idx").on(table.userId),
    check("group_members_role_check", sql`${table.role} in ('host','guest')`),
  ],
);

export const groupInvites = pgTable(
  "group_invites",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    groupCartId: uuid("group_cart_id")
      .notNull()
      .references(() => groupCarts.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("group_invites_cart_idx").on(table.groupCartId)],
);

export const groupItems = pgTable(
  "group_items",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    groupCartId: uuid("group_cart_id")
      .notNull()
      .references(() => groupCarts.id, { onDelete: "cascade" }),
    contributorId: uuid("contributor_id")
      .notNull()
      .references(() => users.id),
    dishId: varchar("dish_id", { length: 8 })
      .notNull()
      .references(() => dishes.id),
    quantity: integer("quantity").notNull(),
    unitPricePaise: integer("unit_price_paise").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("group_items_cart_contributor_dish_unique").on(
      table.groupCartId,
      table.contributorId,
      table.dishId,
    ),
    index("group_items_cart_idx").on(table.groupCartId),
    check(
      "group_items_quantity_check",
      sql`${table.quantity} > 0 and ${table.quantity} <= 99`,
    ),
  ],
);

export const orderConfirmations = pgTable(
  "order_confirmations",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    cartId: uuid("cart_id").references(() => carts.id),
    groupCartId: uuid("group_cart_id").references(() => groupCarts.id),
    groupRevision: integer("group_revision"),
    cartHash: text("cart_hash").notNull(),
    quoteJson: jsonb("quote_json").$type<Record<string, unknown>>().notNull(),
    totalPaise: integer("total_paise").notNull(),
    requiresHighValueAck: boolean("requires_high_value_ack").notNull(),
    exceedsBudget: boolean("exceeds_budget").notNull(),
    cartVersion: integer("cart_version").notNull(),
    profileVersion: integer("profile_version").notNull().default(1),
    addressVersion: integer("address_version").notNull().default(1),
    feeScheduleVersion: text("fee_schedule_version").notNull(),
    currency: text("currency").notNull().default("INR"),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("order_confirmations_user_idx").on(table.userId),
    check(
      "order_confirmations_owner_check",
      sql`${table.cartId} is not null or ${table.groupCartId} is not null`,
    ),
  ],
);

export const orders = pgTable(
  "orders",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    restaurantId: varchar("restaurant_id", { length: 8 })
      .notNull()
      .references(() => restaurants.id),
    confirmationId: uuid("confirmation_id")
      .notNull()
      .unique()
      .references(() => orderConfirmations.id),
    status: text("status").notNull().default("PLACED"),
    itemsSnapshot: jsonb("items_snapshot").$type<unknown[]>().notNull(),
    quoteSnapshot: jsonb("quote_snapshot").$type<Record<string, unknown>>().notNull(),
    totalPaise: integer("total_paise").notNull(),
    etaMins: integer("eta_mins").notNull(),
    currency: text("currency").notNull().default("INR"),
    placedAt: timestamp("placed_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("orders_user_placed_idx").on(table.userId, table.placedAt),
    check("orders_status_check", sql`${table.status} in ('PLACED','CANCELLED')`),
  ],
);

export const orderEvents = pgTable(
  "order_events",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    status: text("status").notNull(),
    message: text("message").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("order_events_order_seq_unique").on(table.orderId, table.seq),
    index("order_events_order_idx").on(table.orderId),
  ],
);

export const mutationReceipts = pgTable(
  "mutation_receipts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    actorId: uuid("actor_id").notNull(),
    operation: text("operation").notNull(),
    requestId: text("request_id").notNull(),
    requestDigest: text("request_digest").notNull(),
    resultJson: jsonb("result_json").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("mutation_receipts_actor_op_request_unique").on(
      table.actorId,
      table.operation,
      table.requestId,
    ),
  ],
);

export const evalIntents = pgTable("eval_intents", {
  id: integer("id").primaryKey(),
  profile: jsonb("profile").$type<Record<string, unknown>>().notNull(),
  text: text("text").notNull(),
  expect: jsonb("expect").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export const chatSessions = pgTable(
  "chat_sessions",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("chat_sessions_user_idx").on(table.userId)],
);
