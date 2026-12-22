import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  AppError,
  CONFIRMATION_TTL_SECONDS,
  CURRENCY,
  HIGH_VALUE_THRESHOLD_PAISE,
  MAX_QUANTITY,
  formatInr,
  paiseToRupees,
  type AddToCartArgs,
  type CancelOrderArgs,
  type CartLineView,
  type CartView,
  type OrderEventView,
  type OrderStatus,
  type OrderView,
  type PlaceOrderArgs,
  type QuoteView,
} from "@twiggy/contracts";
import type { DbHandle, Database } from "@twiggy/db";
import {
  cartItems,
  carts,
  dishes,
  orderConfirmations,
  orderEvents,
  orders,
  restaurants,
  users,
} from "@twiggy/db";
import {
  buildCanonicalQuote,
  canonicalJson,
  computeFees,
  etaMinutes,
  haversineKm,
  hashQuote,
  sha256Hex,
  travelMinutes,
  type CanonicalQuote,
} from "@twiggy/policy";
import { updatePreferencesFromOrder, type UserRow } from "./auth.js";
import type { AppConfig } from "./config.js";
import type { DishRow, RestaurantRow } from "./commerce-types.js";
import { withIdempotency } from "./idempotency.js";
import { evaluateDishSafety, type SafetyProfile } from "./safety.js";

type CartRow = typeof carts.$inferSelect;
type CartItemRow = typeof cartItems.$inferSelect;
type ConfirmationRow = typeof orderConfirmations.$inferSelect;
type OrderRow = typeof orders.$inferSelect;
type OrderEventRow = typeof orderEvents.$inferSelect;

interface CartRowJoined {
  item: CartItemRow;
  dish: DishRow;
  restaurant: RestaurantRow;
}

export interface AddToCartResult {
  cart: CartView;
  replaced_cart?: CartView;
}

export interface PreviewResult {
  confirmation_id: string;
  expires_at: string;
  expires_in_seconds: number;
  cart_version: number;
  quote_hash: string;
  restaurant: { id: string; name: string; is_open: boolean };
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
    veg_type: "veg" | "egg" | "nonveg";
    jain_friendly: boolean;
    allergens: string[];
  }>;
  fees: {
    subtotal: number;
    tax: number;
    delivery_fee: number;
    platform_fee: number;
    discount: number;
    total: number;
    currency: typeof CURRENCY;
  };
  total: number;
  total_paise: number;
  currency: typeof CURRENCY;
  eta_mins: number;
  requires_high_value_ack: boolean;
  high_value_threshold: number;
  exceeds_budget: boolean;
  budget: number | null;
  warnings: string[];
  quote: QuoteView;
}

export interface TrackResult {
  order: OrderView;
}

export interface CancelResult {
  order: OrderView;
  already_cancelled: boolean;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export async function dbNow(tx: Database): Promise<Date> {
  const result = (await tx.execute(sql`select now() as now`)) as unknown as {
    rows?: Array<{ now: Date | string }>;
  };
  const value = result.rows?.[0]?.now;
  return value ? new Date(value) : new Date();
}

function emptyFees(): ReturnType<typeof computeFees> {
  return {
    subtotal_paise: 0,
    tax_paise: 0,
    delivery_fee_paise: 0,
    platform_fee_paise: 0,
    discount_paise: 0,
    total_paise: 0,
    fee_schedule_version: computeFees(0, 0).fee_schedule_version,
  };
}

async function lockOrCreateCart(tx: Database, userId: string): Promise<CartRow> {
  await tx.insert(carts).values({ userId }).onConflictDoNothing();
  const [cart] = await tx
    .select()
    .from(carts)
    .where(eq(carts.userId, userId))
    .for("update")
    .limit(1);
  if (!cart) throw new AppError("INTERNAL_ERROR", "Could not open cart");
  return cart;
}

async function loadCartRows(tx: Database, cartId: string): Promise<CartRowJoined[]> {
  const rows = await tx
    .select({ item: cartItems, dish: dishes, restaurant: restaurants })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(eq(cartItems.cartId, cartId))
    .orderBy(asc(cartItems.dishId));
  return rows;
}

function toCartLine(item: CartItemRow, dish: DishRow): CartLineView {
  return {
    dish_id: dish.id,
    name: dish.name,
    quantity: item.quantity,
    unit_price: paiseToRupees(item.unitPricePaise),
    line_total: paiseToRupees(item.unitPricePaise * item.quantity),
    veg_type: dish.vegType as "veg" | "egg" | "nonveg",
    jain_friendly: dish.jainFriendly,
    allergens: dish.allergens,
    is_available: dish.isAvailable,
  };
}

export function buildCartView(
  user: UserRow,
  cart: CartRow,
  rows: CartRowJoined[],
): CartView {
  const restaurant = rows[0]?.restaurant ?? null;
  const items = rows.map((row) => toCartLine(row.item, row.dish));
  const subtotalPaise = rows.reduce(
    (sum, row) => sum + row.item.unitPricePaise * row.item.quantity,
    0,
  );
  const distance = restaurant
    ? haversineKm(
        { lat: user.addressLat, lng: user.addressLng },
        { lat: restaurant.lat, lng: restaurant.lng },
      )
    : 0;
  const fees = items.length > 0 ? computeFees(subtotalPaise, distance) : emptyFees();
  const eta =
    items.length > 0 && restaurant
      ? Math.max(...rows.map((row) => row.dish.prepMinutes)) + travelMinutes(distance)
      : null;
  const budgetPaise = user.defaultBudgetPaise;
  const exceedsBudget = budgetPaise !== null && fees.total_paise > budgetPaise;

  return {
    id: cart.id,
    version: cart.version,
    restaurant_id: restaurant?.id ?? null,
    restaurant_name: restaurant?.name ?? null,
    restaurant_open: restaurant ? restaurant.isOpen : null,
    items,
    item_count: items.reduce((sum, item) => sum + item.quantity, 0),
    subtotal: paiseToRupees(fees.subtotal_paise),
    tax: paiseToRupees(fees.tax_paise),
    delivery_fee: paiseToRupees(fees.delivery_fee_paise),
    platform_fee: paiseToRupees(fees.platform_fee_paise),
    discount: paiseToRupees(fees.discount_paise),
    total: paiseToRupees(fees.total_paise),
    currency: CURRENCY,
    eta_mins: eta,
    budget: budgetPaise === null ? null : paiseToRupees(budgetPaise),
    exceeds_budget: exceedsBudget,
    requires_high_value_ack: fees.total_paise > HIGH_VALUE_THRESHOLD_PAISE,
    high_value_threshold: paiseToRupees(HIGH_VALUE_THRESHOLD_PAISE),
    total_paise: fees.total_paise,
  };
}

export function emptyCartView(user: UserRow, cart: CartRow): CartView {
  return buildCartView(user, cart, []);
}

/* ------------------------------------------------------------------ */
/* view_cart                                                           */
/* ------------------------------------------------------------------ */

export async function viewCart(
  handle: DbHandle,
  user: UserRow,
): Promise<{ cart: CartView }> {
  return handle.transaction(async (tx) => {
    const cart = await lockOrCreateCart(tx, user.id);
    const rows = await loadCartRows(tx, cart.id);
    return { cart: buildCartView(user, cart, rows) };
  });
}

/* ------------------------------------------------------------------ */
/* add_to_cart                                                         */
/* ------------------------------------------------------------------ */

function rejectDishForProfile(user: UserRow, dish: DishRow): void {
  const safety = evaluateDishSafety(
    { diet: user.diet as SafetyProfile["diet"], allergens: user.allergens },
    dish,
  );
  if (safety.diet_conflict) {
    throw new AppError(
      "DIET_VIOLATION",
      "This dish conflicts with your saved diet.",
      422,
      { dish_id: dish.id, reason: safety.diet_conflict },
    );
  }
  if (safety.allergen_conflicts.length > 0) {
    throw new AppError(
      "ALLERGEN_VIOLATION",
      "This dish contains an allergen excluded by your saved profile.",
      422,
      {
        dish_id: dish.id,
        allergens: safety.allergen_conflicts.map((conflict) => conflict.allergen),
        matched_terms: safety.allergen_conflicts.flatMap((conflict) => conflict.matched_terms),
      },
    );
  }
}

export async function addToCart(
  handle: DbHandle,
  user: UserRow,
  args: AddToCartArgs,
): Promise<AddToCartResult> {
  const operation = args.operation ?? "add";
  const digest = digestOf({
    dish_id: args.dish_id ?? null,
    quantity: args.quantity ?? null,
    operation,
    expected_cart_version: args.expected_cart_version ?? null,
    replace_cart: args.replace_cart ?? false,
  });

  return handle.transaction(async (tx) => {
    const execute = async (): Promise<AddToCartResult> => {
      const cart = await lockOrCreateCart(tx, user.id);
      const rows = await loadCartRows(tx, cart.id);

      if (
        args.expected_cart_version !== undefined &&
        args.expected_cart_version !== cart.version
      ) {
        throw new AppError(
          "CART_VERSION_CONFLICT",
          "The cart changed since you last viewed it. Refresh and retry.",
          409,
          {
            cart_version: cart.version,
            expected_cart_version: args.expected_cart_version,
          },
        );
      }

      if (operation === "clear") {
        if (rows.length === 0) {
          return { cart: buildCartView(user, cart, rows) };
        }
        await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
        const [updated] = await tx
          .update(carts)
          .set({
            restaurantId: null,
            version: sql`${carts.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(carts.id, cart.id))
          .returning();
        return { cart: buildCartView(user, updated ?? cart, []) };
      }

      const dishId = args.dish_id;
      if (!dishId) {
        throw new AppError("VALIDATION_ERROR", "dish_id is required for this operation", 400);
      }
      const existingRow = rows.find((row) => row.dish.id === dishId) ?? null;

      if (operation === "remove") {
        if (!existingRow) {
          throw new AppError("NOT_FOUND", "That dish is not in your cart", 404, {
            dish_id: dishId,
          });
        }
        await tx
          .delete(cartItems)
          .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId)));
        const remaining = rows.filter((row) => row.dish.id !== dishId);
        const [updated] = await tx
          .update(carts)
          .set({
            restaurantId: remaining.length > 0 ? cart.restaurantId : null,
            version: sql`${carts.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(carts.id, cart.id))
          .returning();
        return {
          cart: buildCartView(user, updated ?? cart, remaining),
        };
      }

      const [dishRestaurant] = await tx
        .select({ dish: dishes, restaurant: restaurants })
        .from(dishes)
        .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
        .where(eq(dishes.id, dishId))
        .limit(1);
      if (!dishRestaurant) {
        throw new AppError("NOT_FOUND", `Dish ${dishId} was not found`, 404);
      }
      const { dish, restaurant } = dishRestaurant;

      // Hard gates — all checks run before any cart mutation.
      if (!restaurant.isOpen) {
        throw new AppError(
          "RESTAURANT_CLOSED",
          `${restaurant.name} is currently closed and cannot accept orders.`,
          409,
          { restaurant_id: restaurant.id, dish_id: dish.id },
        );
      }
      if (!dish.isAvailable) {
        throw new AppError("DISH_UNAVAILABLE", `${dish.name} is currently unavailable.`, 409, {
          dish_id: dish.id,
        });
      }
      rejectDishForProfile(user, dish);

      let replacedCart: CartView | undefined;
      let baseQuantity = existingRow?.item.quantity ?? 0;
      if (
        cart.restaurantId &&
        rows.length > 0 &&
        cart.restaurantId !== dish.restaurantId
      ) {
        if (args.replace_cart !== true) {
          throw new AppError(
            "DIFFERENT_RESTAURANT",
            "Your cart contains items from another restaurant. Ask to replace the cart first.",
            409,
            {
              current_restaurant_id: cart.restaurantId,
              cart_version: cart.version,
            },
          );
        }
        replacedCart = buildCartView(user, cart, rows);
        await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
        baseQuantity = 0;
      }

      const quantity = args.quantity;
      if (quantity === undefined) {
        throw new AppError("VALIDATION_ERROR", "quantity is required for this operation", 400);
      }
      const nextQuantity = operation === "add" ? baseQuantity + quantity : quantity;
      if (nextQuantity < 1 || nextQuantity > MAX_QUANTITY) {
        throw new AppError(
          "VALIDATION_ERROR",
          `Quantity must be between 1 and ${MAX_QUANTITY}.`,
          400,
          { quantity: nextQuantity, max_quantity: MAX_QUANTITY },
        );
      }

      await tx
        .insert(cartItems)
        .values({
          cartId: cart.id,
          dishId: dish.id,
          quantity: nextQuantity,
          unitPricePaise: dish.pricePaise,
        })
        .onConflictDoUpdate({
          target: [cartItems.cartId, cartItems.dishId],
          set: { quantity: nextQuantity, unitPricePaise: dish.pricePaise },
        });

      const [updatedCart] = await tx
        .update(carts)
        .set({
          restaurantId: dish.restaurantId,
          version: sql`${carts.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(carts.id, cart.id))
        .returning();

      const updatedRows = await loadCartRows(tx, cart.id);
      const result: AddToCartResult = {
        cart: buildCartView(user, updatedCart ?? cart, updatedRows),
      };
      if (replacedCart) result.replaced_cart = replacedCart;
      return result;
    };

    if (!args.request_id) return execute();
    const { result } = await withIdempotency(tx, {
      actorId: user.id,
      operation: "add_to_cart",
      requestId: args.request_id,
      digest,
      execute,
    });
    return result;
  });
}

/* ------------------------------------------------------------------ */
/* Quote construction (shared by preview and place)                    */
/* ------------------------------------------------------------------ */

interface QuoteLineDetail {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price_paise: number;
  line_total_paise: number;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  allergens: string[];
  description_sanitized: string;
}

interface BuiltQuote {
  restaurant: RestaurantRow;
  quote: CanonicalQuote;
  hash: string;
  eta: number;
  lines: QuoteLineDetail[];
  requiresHighValueAck: boolean;
  exceedsBudget: boolean;
  budgetPaise: number | null;
  warnings: string[];
}

function buildQuoteForCart(
  user: UserRow,
  cart: CartRow,
  rows: CartRowJoined[],
): BuiltQuote {
  if (rows.length === 0) {
    throw new AppError("CART_EMPTY", "Your cart is empty.", 409);
  }
  const restaurant = rows[0].restaurant;
  if (rows.some((row) => row.restaurant.id !== restaurant.id)) {
    throw new AppError(
      "CART_MODIFIED",
      "Cart contains items from more than one restaurant. Create a new preview.",
      409,
      { changed_fields: ["restaurant_id"], requires_new_preview: true },
    );
  }
  if (!restaurant.isOpen) {
    throw new AppError(
      "RESTAURANT_CLOSED",
      `${restaurant.name} is currently closed and cannot accept orders.`,
      409,
      { restaurant_id: restaurant.id },
    );
  }

  const distance = haversineKm(
    { lat: user.addressLat, lng: user.addressLng },
    { lat: restaurant.lat, lng: restaurant.lng },
  );

  const lines: QuoteLineDetail[] = [];
  let subtotalPaise = 0;
  let maxPrep = 0;

  for (const row of rows) {
    const { dish } = row;
    if (!dish.isAvailable) {
      throw new AppError("DISH_UNAVAILABLE", `${dish.name} is currently unavailable.`, 409, {
        dish_id: dish.id,
        cart_version: cart.version,
      });
    }
    rejectDishForProfile(user, dish);
    const lineTotal = dish.pricePaise * row.item.quantity;
    subtotalPaise += lineTotal;
    maxPrep = Math.max(maxPrep, dish.prepMinutes);
    lines.push({
      dish_id: dish.id,
      name: dish.name,
      quantity: row.item.quantity,
      unit_price_paise: dish.pricePaise,
      line_total_paise: lineTotal,
      veg_type: dish.vegType as "veg" | "egg" | "nonveg",
      jain_friendly: dish.jainFriendly,
      allergens: dish.allergens,
      description_sanitized: dish.descriptionSanitized,
    });
  }

  const fees = computeFees(subtotalPaise, distance);
  const eta = maxPrep + travelMinutes(distance);
  const requiresHighValueAck = fees.total_paise > HIGH_VALUE_THRESHOLD_PAISE;
  const budgetPaise = user.defaultBudgetPaise;
  const exceedsBudget = budgetPaise !== null && fees.total_paise > budgetPaise;

  const quote = buildCanonicalQuote({
    actorId: user.id,
    cartId: cart.id,
    cartVersion: cart.version,
    restaurantId: restaurant.id,
    lines: lines.map((line) => ({
      dish_id: line.dish_id,
      quantity: line.quantity,
      unit_price_paise: line.unit_price_paise,
    })),
    fees,
    destination: {
      addressVersion: user.addressVersion,
      lat: user.addressLat,
      lng: user.addressLng,
    },
    profile: {
      profileVersion: user.profileVersion,
      diet: user.diet as "veg" | "jain" | "eggetarian" | "nonveg",
      allergens: user.allergens,
    },
    groupRevision: null,
    exceedsBudget,
    requiresHighValueAck,
  });

  const warnings: string[] = [];
  if (requiresHighValueAck) {
    warnings.push(
      `Orders above ${formatInr(HIGH_VALUE_THRESHOLD_PAISE)} need a separate acknowledgement of the exact total (${formatInr(fees.total_paise)}).`,
    );
  }
  if (exceedsBudget && budgetPaise !== null) {
    warnings.push(
      `This order exceeds your saved budget of ${formatInr(budgetPaise)} by ${formatInr(fees.total_paise - budgetPaise)}.`,
    );
  }

  return {
    restaurant,
    quote,
    hash: hashQuote(quote),
    eta,
    lines,
    requiresHighValueAck,
    exceedsBudget,
    budgetPaise,
    warnings,
  };
}

function toQuoteView(
  user: UserRow,
  cart: CartRow,
  built: BuiltQuote,
  createdFrom: "cart" | "group_cart",
  groupRevision: number | null,
): QuoteView {
  const { quote, lines } = built;
  return {
    schema_version: quote.schema_version,
    actor_id: quote.actor_id,
    cart_id: quote.cart_id,
    cart_version: quote.cart_version,
    restaurant_id: quote.restaurant_id,
    restaurant_name: built.restaurant.name,
    lines: [...lines]
      .sort((a, b) => (a.dish_id < b.dish_id ? -1 : a.dish_id > b.dish_id ? 1 : 0))
      .map((line) => ({
        dish_id: line.dish_id,
        name: line.name,
        quantity: line.quantity,
        unit_price: paiseToRupees(line.unit_price_paise),
        line_total: paiseToRupees(line.line_total_paise),
      })),
    subtotal: paiseToRupees(quote.subtotal_paise),
    tax: paiseToRupees(quote.tax_paise),
    delivery_fee: paiseToRupees(quote.delivery_fee_paise),
    platform_fee: paiseToRupees(quote.platform_fee_paise),
    discount: paiseToRupees(quote.discount_paise),
    total: paiseToRupees(quote.total_paise),
    currency: CURRENCY,
    eta_mins: built.eta,
    destination: {
      label: user.addressLabel,
      lat: quote.destination.lat,
      lng: quote.destination.lng,
      address_version: quote.destination.address_version,
    },
    profile: {
      diet: quote.profile.diet,
      allergens: quote.profile.allergens,
      profile_version: quote.profile.profile_version,
    },
    warnings: {
      exceeds_budget: built.exceedsBudget,
      budget: built.budgetPaise === null ? null : paiseToRupees(built.budgetPaise),
      requires_high_value_ack: built.requiresHighValueAck,
    },
    fee_schedule_version: quote.fee_schedule_version,
    created_from: createdFrom,
    group_revision: groupRevision,
  };
}

/* ------------------------------------------------------------------ */
/* preview_order                                                       */
/* ------------------------------------------------------------------ */

export async function previewOrder(
  handle: DbHandle,
  user: UserRow,
): Promise<PreviewResult> {
  return handle.transaction(async (tx) => {
    const cart = await lockOrCreateCart(tx, user.id);
    const [lockedUser] = await tx
      .select()
      .from(users)
      .where(eq(users.id, user.id))
      .for("update")
      .limit(1);
    const effectiveUser = lockedUser ?? user;
    const rows = await loadCartRows(tx, cart.id);
    const built = buildQuoteForCart(effectiveUser, cart, rows);

    const [confirmation] = await tx
      .insert(orderConfirmations)
      .values({
        userId: effectiveUser.id,
        cartId: cart.id,
        cartHash: built.hash,
        quoteJson: built.quote as unknown as Record<string, unknown>,
        totalPaise: built.quote.total_paise,
        requiresHighValueAck: built.requiresHighValueAck,
        exceedsBudget: built.exceedsBudget,
        cartVersion: cart.version,
        profileVersion: effectiveUser.profileVersion,
        addressVersion: effectiveUser.addressVersion,
        feeScheduleVersion: built.quote.fee_schedule_version,
        currency: CURRENCY,
        expiresAt: sql`now() + make_interval(secs => ${CONFIRMATION_TTL_SECONDS})` as unknown as Date,
      })
      .returning();
    if (!confirmation) throw new AppError("INTERNAL_ERROR", "Could not create confirmation");

    return {
      confirmation_id: confirmation.id,
      expires_at: confirmation.expiresAt.toISOString(),
      expires_in_seconds: CONFIRMATION_TTL_SECONDS,
      cart_version: cart.version,
      quote_hash: built.hash,
      restaurant: {
        id: built.restaurant.id,
        name: built.restaurant.name,
        is_open: built.restaurant.isOpen,
      },
      items: built.lines.map((line) => ({
        dish_id: line.dish_id,
        name: line.name,
        quantity: line.quantity,
        unit_price: paiseToRupees(line.unit_price_paise),
        line_total: paiseToRupees(line.line_total_paise),
        veg_type: line.veg_type,
        jain_friendly: line.jain_friendly,
        allergens: line.allergens,
      })),
      fees: {
        subtotal: paiseToRupees(built.quote.subtotal_paise),
        tax: paiseToRupees(built.quote.tax_paise),
        delivery_fee: paiseToRupees(built.quote.delivery_fee_paise),
        platform_fee: paiseToRupees(built.quote.platform_fee_paise),
        discount: paiseToRupees(built.quote.discount_paise),
        total: paiseToRupees(built.quote.total_paise),
        currency: CURRENCY,
      },
      total: paiseToRupees(built.quote.total_paise),
      total_paise: built.quote.total_paise,
      currency: CURRENCY,
      eta_mins: built.eta,
      requires_high_value_ack: built.requiresHighValueAck,
      high_value_threshold: paiseToRupees(HIGH_VALUE_THRESHOLD_PAISE),
      exceeds_budget: built.exceedsBudget,
      budget: built.budgetPaise === null ? null : paiseToRupees(built.budgetPaise),
      warnings: built.warnings,
      quote: toQuoteView(effectiveUser, cart, built, "cart", null),
    };
  });
}

/* ------------------------------------------------------------------ */
/* place_order                                                         */
/* ------------------------------------------------------------------ */

export function diffQuotes(previous: unknown, current: CanonicalQuote): string[] {
  const old = (previous ?? {}) as Record<string, unknown>;
  const fields: Array<keyof CanonicalQuote> = [
    "schema_version",
    "actor_id",
    "cart_id",
    "cart_version",
    "restaurant_id",
    "lines",
    "subtotal_paise",
    "tax_paise",
    "delivery_fee_paise",
    "platform_fee_paise",
    "discount_paise",
    "total_paise",
    "currency",
    "destination",
    "profile",
    "fee_schedule_version",
    "group_revision",
    "warnings",
  ];
  return fields.filter((field) => {
    if (!(field in old)) return true;
    return canonicalJson(old[field]) !== canonicalJson(current[field]);
  });
}

function snapshotFromBuilt(built: BuiltQuote): Record<string, unknown> {
  return {
    quote: built.quote,
    eta_mins: built.eta,
    restaurant_name: built.restaurant.name,
    restaurant_cuisine: built.restaurant.cuisine,
    fee_schedule_version: built.quote.fee_schedule_version,
    currency: CURRENCY,
    lines: built.lines,
    placed_currency: CURRENCY,
  };
}

function itemsSnapshotFromBuilt(built: BuiltQuote): CartLineView[] {
  return built.lines.map((line) => ({
    dish_id: line.dish_id,
    name: line.name,
    quantity: line.quantity,
    unit_price: paiseToRupees(line.unit_price_paise),
    line_total: paiseToRupees(line.line_total_paise),
    veg_type: line.veg_type,
    jain_friendly: line.jain_friendly,
    allergens: line.allergens,
    is_available: true,
  }));
}

export async function placeOrder(
  handle: DbHandle,
  user: UserRow,
  args: PlaceOrderArgs,
): Promise<OrderView> {
  const digest = digestOf({
    confirmation_id: args.confirmation_id,
    high_value_confirmed: args.high_value_confirmed === true,
  });

  return handle.transaction(async (tx) => {
    const execute = async (): Promise<OrderView> => {
      // Lock order: cart -> profile/address -> confirmation -> restaurant -> dishes.
      const cart = await lockOrCreateCart(tx, user.id);
      const [lockedUserRow] = await tx
        .select()
        .from(users)
        .where(eq(users.id, user.id))
        .for("update")
        .limit(1);
      if (!lockedUserRow) throw new AppError("NOT_FOUND", "User not found", 404);
      const lockedUser = lockedUserRow;

      const [confirmation] = await tx
        .select()
        .from(orderConfirmations)
        .where(eq(orderConfirmations.id, args.confirmation_id))
        .for("update")
        .limit(1);

      if (!confirmation || confirmation.userId !== lockedUser.id) {
        throw new AppError(
          "CONFIRMATION_NOT_FOUND",
          "No confirmation matches that reference for this account.",
          404,
        );
      }
      if (confirmation.usedAt !== null) {
        throw new AppError("CONFIRMATION_USED", "This confirmation was already used.", 409, {
          used_at: confirmation.usedAt.toISOString(),
        });
      }
      const now = await dbNow(tx);
      if (confirmation.expiresAt.getTime() <= now.getTime()) {
        throw new AppError(
          "CONFIRMATION_EXPIRED",
          "This confirmation has expired. Please preview the order again.",
          410,
          { expires_at: confirmation.expiresAt.toISOString() },
        );
      }
      if (confirmation.cartId !== cart.id) {
        throw new AppError(
          "CONFIRMATION_NOT_FOUND",
          "This confirmation does not belong to your active cart.",
          404,
        );
      }
      if (!cart.restaurantId) {
        throw new AppError("CART_EMPTY", "Your cart is empty.", 409);
      }

      const [restaurant] = await tx
        .select()
        .from(restaurants)
        .where(eq(restaurants.id, cart.restaurantId))
        .for("update")
        .limit(1);
      if (!restaurant) throw new AppError("NOT_FOUND", "Restaurant not found", 404);

      const preRows = await loadCartRows(tx, cart.id);
      if (preRows.length === 0) {
        throw new AppError("CART_EMPTY", "Your cart is empty.", 409);
      }
      const dishIds = [...new Set(preRows.map((row) => row.dish.id))].sort();
      // Lock dishes in stable ID order under the cart/restaurant locks.
      await tx
        .select({ id: dishes.id })
        .from(dishes)
        .where(inArray(dishes.id, dishIds))
        .orderBy(asc(dishes.id))
        .for("update");

      const rows = await loadCartRows(tx, cart.id);
      const built = buildQuoteForCart(lockedUser, cart, rows);

      if (built.hash !== confirmation.cartHash) {
        const changed = diffQuotes(confirmation.quoteJson, built.quote);
        throw new AppError(
          "CART_MODIFIED",
          "The cart changed after this preview. Create a new preview.",
          409,
          {
            changed_fields: changed.length > 0 ? changed : ["quote_hash"],
            cart_version: cart.version,
            preview_cart_version: confirmation.cartVersion,
            current_total: paiseToRupees(built.quote.total_paise),
            previous_total: paiseToRupees(confirmation.totalPaise),
            requires_new_preview: true,
          },
        );
      }

      if (built.requiresHighValueAck && args.high_value_confirmed !== true) {
        throw new AppError(
          "HIGH_VALUE_ACK_REQUIRED",
          `This order totals ${formatInr(built.quote.total_paise)}. Confirm the exact amount to place it.`,
          409,
          {
            total: paiseToRupees(built.quote.total_paise),
            total_paise: built.quote.total_paise,
            threshold: paiseToRupees(HIGH_VALUE_THRESHOLD_PAISE),
            requires_high_value_ack: true,
          },
        );
      }

      const consumed = await tx
        .update(orderConfirmations)
        .set({ usedAt: now })
        .where(
          and(
            eq(orderConfirmations.id, confirmation.id),
            sql`${orderConfirmations.usedAt} is null`,
          ),
        )
        .returning({ id: orderConfirmations.id });
      if (consumed.length !== 1) {
        throw new AppError("CONFIRMATION_USED", "This confirmation was already used.", 409);
      }

      const itemsSnapshot = itemsSnapshotFromBuilt(built);
      const [order] = await tx
        .insert(orders)
        .values({
          userId: lockedUser.id,
          restaurantId: restaurant.id,
          confirmationId: confirmation.id,
          status: "PLACED",
          itemsSnapshot,
          quoteSnapshot: snapshotFromBuilt(built),
          totalPaise: built.quote.total_paise,
          etaMins: built.eta,
          currency: CURRENCY,
        })
        .returning();
      if (!order) throw new AppError("INTERNAL_ERROR", "Could not place order");

      const [initialEvent] = await tx
        .insert(orderEvents)
        .values({
          orderId: order.id,
          seq: 0,
          status: "PLACED",
          message: "Order placed",
        })
        .returning();

      await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
      await tx
        .update(carts)
        .set({
          restaurantId: null,
          version: sql`${carts.version} + 1`,
          updatedAt: now,
        })
        .where(eq(carts.id, cart.id));

      await updatePreferencesFromOrder(tx, lockedUser.id, {
        cuisine: restaurant.cuisine,
        dishIds: itemsSnapshot.map((item) => item.dish_id),
        restaurantId: restaurant.id,
      });

      const events: OrderEventView[] = initialEvent
        ? [
            {
              seq: initialEvent.seq,
              status: initialEvent.status as OrderStatus,
              at: initialEvent.createdAt.toISOString(),
              message: initialEvent.message,
            },
          ]
        : [];

      return {
        id: order.id,
        user_id: order.userId,
        restaurant_id: order.restaurantId,
        restaurant_name: restaurant.name,
        status: "PLACED",
        items: itemsSnapshot,
        total: paiseToRupees(order.totalPaise),
        currency: CURRENCY,
        eta_mins: order.etaMins,
        placed_at: order.placedAt.toISOString(),
        cancelled_at: null,
        confirmation_id: order.confirmationId,
        cancel_allowed: true,
        events,
      };
    };

    if (!args.request_id) return execute();
    const { result } = await withIdempotency(tx, {
      actorId: user.id,
      operation: "place_order",
      requestId: args.request_id,
      digest,
      execute,
    });
    return result;
  });
}

/* ------------------------------------------------------------------ */
/* Timestamp-driven simulator, track_order, cancel_order               */
/* ------------------------------------------------------------------ */

interface StageDefinition {
  seq: number;
  status: OrderStatus;
  thresholdSeconds: number;
  message: string;
}

export function stageDefinitions(config: AppConfig): StageDefinition[] {
  return [
    { seq: 0, status: "PLACED", thresholdSeconds: 0, message: "Order placed" },
    {
      seq: 1,
      status: "ACCEPTED",
      thresholdSeconds: config.orderStages.accepted,
      message: "Restaurant accepted your order",
    },
    {
      seq: 2,
      status: "PREPARING",
      thresholdSeconds: config.orderStages.preparing,
      message: "Kitchen is preparing your order",
    },
    {
      seq: 3,
      status: "OUT_FOR_DELIVERY",
      thresholdSeconds: config.orderStages.outForDelivery,
      message: "Rider picked up your order",
    },
    {
      seq: 4,
      status: "DELIVERED",
      thresholdSeconds: config.orderStages.delivered,
      message: "Order delivered",
    },
  ];
}

export function elapsedSeconds(order: Pick<OrderRow, "placedAt">, now: Date): number {
  return Math.max(0, (now.getTime() - order.placedAt.getTime()) / 1000);
}

export function statusFromElapsed(
  config: AppConfig,
  elapsed: number,
): { status: OrderStatus; seq: number } {
  const stages = stageDefinitions(config);
  let current = stages[0];
  for (const stage of stages) {
    if (elapsed >= stage.thresholdSeconds) current = stage;
  }
  return { status: current.status, seq: current.seq };
}

function mapEvent(event: OrderEventRow): OrderEventView {
  return {
    seq: event.seq,
    status: event.status as OrderStatus,
    at: event.createdAt.toISOString(),
    message: event.message,
  };
}

async function insertReachedStages(
  tx: Database,
  order: OrderRow,
  config: AppConfig,
  now: Date,
): Promise<void> {
  const elapsed = elapsedSeconds(order, now);
  const reached = stageDefinitions(config).filter(
    (stage) => stage.seq > 0 && elapsed >= stage.thresholdSeconds,
  );
  if (reached.length === 0) return;
  await tx
    .insert(orderEvents)
    .values(
      reached.map((stage) => ({
        orderId: order.id,
        seq: stage.seq,
        status: stage.status,
        message: stage.message,
      })),
    )
    .onConflictDoNothing();
}

function buildOrderView(
  order: OrderRow,
  restaurantName: string,
  events: OrderEventRow[],
  config: AppConfig,
  now: Date,
): OrderView {
  const status: OrderStatus =
    order.status === "CANCELLED"
      ? "CANCELLED"
      : statusFromElapsed(config, elapsedSeconds(order, now)).status;
  return {
    id: order.id,
    user_id: order.userId,
    restaurant_id: order.restaurantId,
    restaurant_name: restaurantName,
    status,
    items: order.itemsSnapshot as unknown as CartLineView[],
    total: paiseToRupees(order.totalPaise),
    currency: CURRENCY,
    eta_mins: order.etaMins,
    placed_at: order.placedAt.toISOString(),
    cancelled_at: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    confirmation_id: order.confirmationId,
    cancel_allowed: status === "PLACED" || status === "ACCEPTED",
    events: events.map(mapEvent),
  };
}

export async function trackOrder(
  handle: DbHandle,
  config: AppConfig,
  userId: string,
  orderId: string,
): Promise<TrackResult> {
  return handle.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .limit(1);
    if (!order) {
      throw new AppError("ORDER_NOT_FOUND", "Order not found", 404);
    }
    const [restaurant] = await tx
      .select({ name: restaurants.name })
      .from(restaurants)
      .where(eq(restaurants.id, order.restaurantId))
      .limit(1);
    const now = await dbNow(tx);
    if (order.status !== "CANCELLED") {
      await insertReachedStages(tx, order, config, now);
    }
    const events = await tx
      .select()
      .from(orderEvents)
      .where(eq(orderEvents.orderId, order.id))
      .orderBy(asc(orderEvents.seq));
    return {
      order: buildOrderView(order, restaurant?.name ?? "Restaurant", events, config, now),
    };
  });
}

export async function cancelOrder(
  handle: DbHandle,
  config: AppConfig,
  user: UserRow,
  args: CancelOrderArgs,
): Promise<CancelResult> {
  const digest = digestOf({ order_id: args.order_id });

  return handle.transaction(async (tx) => {
    const execute = async (): Promise<CancelResult> => {
      const [order] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, args.order_id), eq(orders.userId, user.id)))
        .for("update")
        .limit(1);
      if (!order) {
        throw new AppError("ORDER_NOT_FOUND", "Order not found", 404);
      }
      const [restaurant] = await tx
        .select({ name: restaurants.name })
        .from(restaurants)
        .where(eq(restaurants.id, order.restaurantId))
        .limit(1);
      const restaurantName = restaurant?.name ?? "Restaurant";
      const now = await dbNow(tx);

      if (order.status === "CANCELLED") {
        const events = await tx
          .select()
          .from(orderEvents)
          .where(eq(orderEvents.orderId, order.id))
          .orderBy(asc(orderEvents.seq));
        return {
          order: buildOrderView(order, restaurantName, events, config, now),
          already_cancelled: true,
        };
      }

      const elapsed = elapsedSeconds(order, now);
      const current = statusFromElapsed(config, elapsed);
      if (current.status !== "PLACED" && current.status !== "ACCEPTED") {
        throw new AppError(
          "CANCELLATION_WINDOW_CLOSED",
          "The restaurant has already started preparing this order, so it can no longer be cancelled.",
          409,
          { status: current.status, cancel_allowed: false },
        );
      }

      // Record any reached pre-preparation stages first (e.g. ACCEPTED).
      await insertReachedStages(tx, order, config, now);
      const maxRows = (await tx.execute(
        sql`select coalesce(max(seq), 0)::int as max_seq from order_events where order_id = ${order.id}`,
      )) as unknown as { rows?: Array<{ max_seq: number }> };
      const nextSeq = Number(maxRows.rows?.[0]?.max_seq ?? 0) + 1;
      await tx.insert(orderEvents).values({
        orderId: order.id,
        seq: nextSeq,
        status: "CANCELLED",
        message: "Order cancelled",
      });
      const [updated] = await tx
        .update(orders)
        .set({ status: "CANCELLED", cancelledAt: now })
        .where(eq(orders.id, order.id))
        .returning();
      const events = await tx
        .select()
        .from(orderEvents)
        .where(eq(orderEvents.orderId, order.id))
        .orderBy(asc(orderEvents.seq));
      return {
        order: buildOrderView(
          updated ?? { ...order, status: "CANCELLED", cancelledAt: now },
          restaurantName,
          events,
          config,
          now,
        ),
        already_cancelled: false,
      };
    };

    if (!args.request_id) return execute();
    const { result } = await withIdempotency(tx, {
      actorId: user.id,
      operation: "cancel_order",
      requestId: args.request_id,
      digest,
      execute,
    });
    return result;
  });
}

/* ------------------------------------------------------------------ */
/* Helpers reused by REST/eval                                         */
/* ------------------------------------------------------------------ */

export async function loadCartForUser(
  tx: Database,
  userId: string,
): Promise<{ cart: CartRow; rows: CartRowJoined[] }> {
  const cart = await lockOrCreateCart(tx, userId);
  const rows = await loadCartRows(tx, cart.id);
  return { cart, rows };
}

export { computeFees, etaMinutes };
