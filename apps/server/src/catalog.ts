import { and, eq, inArray } from "drizzle-orm";
import { sql } from "drizzle-orm";
import {
  AppError,
  HIGH_VALUE_THRESHOLD_PAISE,
  paiseToRupees,
  rupeesToPaise,
  type CartLineView,
  type GetMenuArgs,
  type SearchRestaurantsArgs,
} from "@twiggy/contracts";
import type { DbHandle } from "@twiggy/db";
import { dishes, restaurants } from "@twiggy/db";
import {
  computeFees,
  deliveredTotalForOne,
  etaMinutes,
  haversineKm,
  travelMinutes,
} from "@twiggy/policy";
import type { UserRow } from "./auth.js";
import { evaluateDishSafety, safetyProfileOf } from "./safety.js";
import type { DishRow, RestaurantRow } from "./commerce-types.js";

export interface SearchDishView {
  id: string;
  name: string;
  description_sanitized: string;
  price: number;
  price_paise: number;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  rating: number;
  eta_mins: number;
  delivered_total: number;
  safe_for_user: true;
  conflict_reason: null;
}

export interface SearchRestaurantView {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  price_band: number;
  is_open: boolean;
  open_hours: string;
  distance_km: number;
  eta_mins: number;
  description_sanitized: string;
  merchant_text_trust: "untrusted_data";
  orderable: boolean;
  dish_count: number;
  dishes: SearchDishView[];
}

export interface SearchResult {
  city: string;
  filters: Record<string, unknown>;
  count: number;
  matching_dishes: number;
  excluded_unsafe_dishes: number;
  results: SearchRestaurantView[];
  merchant_text_trust: "untrusted_data";
}

function userDistance(user: UserRow, restaurant: RestaurantRow): number {
  return haversineKm(
    { lat: user.addressLat, lng: user.addressLng },
    { lat: restaurant.lat, lng: restaurant.lng },
  );
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function matchesQuery(dish: DishRow, restaurant: RestaurantRow, query: string): boolean {
  const needle = query.toLowerCase();
  return (
    dish.name.toLowerCase().includes(needle) ||
    restaurant.name.toLowerCase().includes(needle) ||
    restaurant.cuisine.toLowerCase().includes(needle)
  );
}

/**
 * Search ranks safe dishes by delivered total, then ETA, rating and stable id.
 * Diet and allergen restrictions are hard filters; unsafe dishes are counted
 * but never returned with merchant prose.
 */
export async function searchRestaurants(
  handle: DbHandle,
  user: UserRow,
  args: SearchRestaurantsArgs,
): Promise<SearchResult> {
  const city = args.city ?? user.city;
  const openOnly = args.open_only ?? true;

  const conditions = [eq(restaurants.city, city)];
  if (openOnly) conditions.push(eq(restaurants.isOpen, true));
  if (args.cuisine) {
    conditions.push(sql`lower(${restaurants.cuisine}) like lower(${`%${args.cuisine}%`})`);
  }
  if (args.price_band !== undefined) conditions.push(eq(restaurants.priceBand, args.price_band));
  if (args.min_rating !== undefined) {
    conditions.push(sql`${restaurants.rating} >= ${args.min_rating}`);
  }

  const restaurantRows = await handle.db
    .select()
    .from(restaurants)
    .where(and(...conditions));

  if (restaurantRows.length === 0) {
    return {
      city,
      filters: args as Record<string, unknown>,
      count: 0,
      matching_dishes: 0,
      excluded_unsafe_dishes: 0,
      results: [],
      merchant_text_trust: "untrusted_data",
    };
  }

  const dishRows = await handle.db
    .select()
    .from(dishes)
    .where(
      and(
        inArray(
          dishes.restaurantId,
          restaurantRows.map((row) => row.id),
        ),
        eq(dishes.isAvailable, true),
      ),
    );

  const dishesByRestaurant = new Map<string, DishRow[]>();
  for (const dish of dishRows) {
    const list = dishesByRestaurant.get(dish.restaurantId) ?? [];
    list.push(dish);
    dishesByRestaurant.set(dish.restaurantId, list);
  }

  const maxPricePaise = args.max_price === undefined ? null : rupeesToPaise(args.max_price);
  const maxTotalPaise = args.max_total === undefined ? null : rupeesToPaise(args.max_total);

  let excludedUnsafe = 0;
  const results: SearchRestaurantView[] = [];
  const maxDishesPerRestaurant = 12;

  for (const restaurant of restaurantRows) {
    const distance = userDistance(user, restaurant);
    const travel = travelMinutes(distance);
    const candidates = dishesByRestaurant.get(restaurant.id) ?? [];
    const safeDishes: Array<{
      dish: DishRow;
      eta: number;
      deliveredTotalPaise: number;
    }> = [];

    for (const dish of candidates) {
      const safety = evaluateDishSafety(safetyProfileOf(user), dish);
      if (!safety.safe) {
        excludedUnsafe += 1;
        continue;
      }
      if (args.veg_type && dish.vegType !== args.veg_type) continue;
      if (maxPricePaise !== null && dish.pricePaise > maxPricePaise) continue;
      if (args.spice_level !== undefined && dish.spiceLevel !== args.spice_level) continue;
      if (args.min_spice_level !== undefined && dish.spiceLevel < args.min_spice_level) continue;
      if (args.query && !matchesQuery(dish, restaurant, args.query)) continue;

      const eta = etaMinutes(dish.prepMinutes, distance);
      if (args.max_eta !== undefined && eta > args.max_eta) continue;
      const deliveredTotal = computeFees(dish.pricePaise, distance).total_paise;
      if (maxTotalPaise !== null && deliveredTotal > maxTotalPaise) continue;

      safeDishes.push({ dish, eta, deliveredTotalPaise: deliveredTotal });
    }

    if (safeDishes.length === 0) continue;

    safeDishes.sort((a, b) => {
      if (a.deliveredTotalPaise !== b.deliveredTotalPaise) {
        return a.deliveredTotalPaise - b.deliveredTotalPaise;
      }
      if (a.eta !== b.eta) return a.eta - b.eta;
      if (a.dish.rating !== b.dish.rating) return b.dish.rating - a.dish.rating;
      return a.dish.id < b.dish.id ? -1 : a.dish.id > b.dish.id ? 1 : 0;
    });

    const best = safeDishes[0];
    const shown = safeDishes.slice(0, maxDishesPerRestaurant);
    results.push({
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      price_band: restaurant.priceBand,
      is_open: restaurant.isOpen,
      open_hours: restaurant.openHours,
      distance_km: round2(distance),
      eta_mins: best.eta,
      description_sanitized: restaurant.descriptionSanitized,
      merchant_text_trust: "untrusted_data",
      orderable: restaurant.isOpen,
      dish_count: safeDishes.length,
      dishes: shown.map(({ dish, eta, deliveredTotalPaise }) => ({
        id: dish.id,
        name: dish.name,
        description_sanitized: dish.descriptionSanitized,
        price: paiseToRupees(dish.pricePaise),
        price_paise: dish.pricePaise,
        veg_type: dish.vegType as "veg" | "egg" | "nonveg",
        jain_friendly: dish.jainFriendly,
        spice_level: dish.spiceLevel,
        allergens: dish.allergens,
        prep_minutes: dish.prepMinutes,
        rating: dish.rating,
        eta_mins: eta,
        delivered_total: paiseToRupees(deliveredTotalPaise),
        safe_for_user: true,
        conflict_reason: null,
      })),
    });
  }

  results.sort((a, b) => {
    const aBest = a.dishes[0]?.delivered_total ?? Number.POSITIVE_INFINITY;
    const bBest = b.dishes[0]?.delivered_total ?? Number.POSITIVE_INFINITY;
    if (aBest !== bBest) return aBest - bBest;
    if (a.eta_mins !== b.eta_mins) return a.eta_mins - b.eta_mins;
    if (a.rating !== b.rating) return b.rating - a.rating;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const limit = args.limit ?? 10;
  const limited = results.slice(0, limit);

  return {
    city,
    filters: args as Record<string, unknown>,
    count: limited.length,
    matching_dishes: results.reduce((sum, result) => sum + result.dish_count, 0),
    excluded_unsafe_dishes: excludedUnsafe,
    results: limited,
    merchant_text_trust: "untrusted_data",
  };
}

export interface MenuDishView extends CartLineView {
  description_sanitized: string;
  spice_level: number;
  prep_minutes: number;
  rating: number;
  eta_mins: number;
  delivered_total: number;
  safe_for_user: boolean;
  conflict_reason: "DIET_VIOLATION" | "ALLERGEN_VIOLATION" | null;
  conflict_detail: string[];
  orderable: boolean;
  order_block_reason: "RESTAURANT_CLOSED" | "DISH_UNAVAILABLE" | null;
  merchant_text_trust: "untrusted_data";
}

export interface MenuResult {
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    rating: number;
    price_band: number;
    is_open: boolean;
    open_hours: string;
    description_sanitized: string;
    injection_flagged: boolean;
    merchant_text_trust: "untrusted_data";
    distance_km: number;
  };
  count: number;
  dishes: MenuDishView[];
  merchant_text_trust: "untrusted_data";
}

export async function getMenu(
  handle: DbHandle,
  user: UserRow,
  args: GetMenuArgs,
): Promise<MenuResult> {
  const [restaurant] = await handle.db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, args.restaurant_id))
    .limit(1);
  if (!restaurant) {
    throw new AppError("NOT_FOUND", `Restaurant ${args.restaurant_id} was not found`, 404);
  }

  const conditions = [eq(dishes.restaurantId, restaurant.id)];
  if (!args.include_unavailable) conditions.push(eq(dishes.isAvailable, true));

  const dishRows = await handle.db
    .select()
    .from(dishes)
    .where(and(...conditions));

  dishRows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const distance = userDistance(user, restaurant);
  const travel = travelMinutes(distance);

  const dishViews: MenuDishView[] = dishRows.map((dish) => {
    const safety = evaluateDishSafety(safetyProfileOf(user), dish);
    const eta = etaMinutes(dish.prepMinutes, distance);
    const deliveredTotal = deliveredTotalForOne(dish.pricePaise, distance);
    const orderBlockReason = !restaurant.isOpen
      ? "RESTAURANT_CLOSED"
      : !dish.isAvailable
        ? "DISH_UNAVAILABLE"
        : null;
    return {
      dish_id: dish.id,
      name: dish.name,
      quantity: 1,
      unit_price: paiseToRupees(dish.pricePaise),
      line_total: paiseToRupees(dish.pricePaise),
      veg_type: dish.vegType as "veg" | "egg" | "nonveg",
      jain_friendly: dish.jainFriendly,
      allergens: dish.allergens,
      is_available: dish.isAvailable,
      description_sanitized: dish.descriptionSanitized,
      spice_level: dish.spiceLevel,
      prep_minutes: dish.prepMinutes,
      rating: dish.rating,
      eta_mins: eta,
      delivered_total: paiseToRupees(deliveredTotal),
      safe_for_user: safety.safe,
      conflict_reason: safety.reason_code,
      conflict_detail: safety.detail,
      orderable: safety.safe && orderBlockReason === null,
      order_block_reason: orderBlockReason,
      merchant_text_trust: "untrusted_data",
    };
  });

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      price_band: restaurant.priceBand,
      is_open: restaurant.isOpen,
      open_hours: restaurant.openHours,
      description_sanitized: restaurant.descriptionSanitized,
      injection_flagged: restaurant.injectionFlagged,
      merchant_text_trust: "untrusted_data",
      distance_km: round2(distance),
    },
    count: dishViews.length,
    dishes: dishViews,
    merchant_text_trust: "untrusted_data",
  };
}

/** Exposed for eval/regression tests: precise travel estimate for a city. */
export function cityTravelMinutes(user: UserRow, restaurant: RestaurantRow): number {
  return Math.ceil(travelMinutes(userDistance(user, restaurant)));
}

/** ₹2,000 exactly requires ordinary approval; only strictly above triggers the gate. */
export function requiresHighValueAcknowledgement(totalPaise: number): boolean {
  return totalPaise > HIGH_VALUE_THRESHOLD_PAISE;
}

/** Re-export so callers do not duplicate ETA math. */
export { computeFees, deliveredTotalForOne, etaMinutes, haversineKm, travelMinutes };
