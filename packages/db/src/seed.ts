import { readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { normalizeAllergenName, rupeesToPaise } from "@twiggy/contracts";
import { sanitizeMerchantText } from "@twiggy/policy";
import type { DbHandle } from "./client.js";
import { dishes, evalIntents, restaurants } from "./schema.js";

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  description?: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
  is_available?: boolean;
}

interface RawIntent {
  id: number;
  profile: Record<string, unknown>;
  text: string;
  expect: Record<string, unknown>;
}

export interface SeedSummary {
  restaurants: number;
  dishes: number;
  intents: number;
  injections_flagged: string[];
  dataset_dir: string;
}

export function defaultDatasetDir(): string {
  return process.env.DATASET_DIR ?? path.resolve(process.cwd(), ".data", "twiggy_genie_v1");
}

function readJson<T>(dir: string, file: string): T {
  return JSON.parse(readFileSync(path.join(dir, file), "utf8")) as T;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}

/**
 * Idempotent dataset seed. IDs are stored verbatim. Merchant descriptions are
 * sanitized and flagged at ingestion; the raw text stays private in
 * `description_raw` for conflict evidence and is never returned by tools.
 */
export async function seedDataset(
  handle: DbHandle,
  datasetDir: string = defaultDatasetDir(),
): Promise<SeedSummary> {
  const rawRestaurants = readJson<RawRestaurant[]>(datasetDir, "restaurants.json");
  const rawDishes = readJson<RawDish[]>(datasetDir, "dishes.json");
  const rawIntents = readJson<RawIntent[]>(datasetDir, "intents.json");

  const restaurantsRows = rawRestaurants.map((restaurant) => {
    const scan = sanitizeMerchantText(restaurant.description);
    return {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      descriptionRaw: restaurant.description,
      descriptionSanitized: scan.sanitized,
      injectionFlagged: scan.flagged,
      lat: restaurant.lat,
      lng: restaurant.lng,
      rating: restaurant.rating,
      openHours: restaurant.open_hours,
      isOpen: restaurant.is_open,
      priceBand: restaurant.price_band,
    };
  });

  const flagged: string[] = restaurantsRows
    .filter((restaurant) => restaurant.injectionFlagged)
    .map((restaurant) => restaurant.id);

  const dishesRows = rawDishes.map((dish) => {
    const scan = sanitizeMerchantText(dish.description ?? "");
    return {
      id: dish.id,
      restaurantId: dish.restaurant_id,
      name: dish.name,
      descriptionRaw: dish.description ?? "",
      descriptionSanitized: scan.sanitized,
      injectionFlagged: scan.flagged,
      vegType: dish.veg_type,
      jainFriendly: dish.jain_friendly,
      spiceLevel: dish.spice_level,
      allergens: dish.allergens.map((value) => normalizeAllergenName(value)),
      pricePaise: rupeesToPaise(dish.price),
      prepMinutes: dish.prep_minutes,
      rating: dish.rating,
      isAvailable: dish.is_available ?? true,
    };
  });

  await handle.transaction(async (tx) => {
    for (const batch of chunk(restaurantsRows, 60)) {
      await tx
        .insert(restaurants)
        .values(batch)
        .onConflictDoUpdate({
          target: restaurants.id,
          set: {
            name: sql`excluded.name`,
            city: sql`excluded.city`,
            cuisine: sql`excluded.cuisine`,
            descriptionRaw: sql`excluded.description_raw`,
            descriptionSanitized: sql`excluded.description_sanitized`,
            injectionFlagged: sql`excluded.injection_flagged`,
            lat: sql`excluded.lat`,
            lng: sql`excluded.lng`,
            rating: sql`excluded.rating`,
            openHours: sql`excluded.open_hours`,
            isOpen: sql`excluded.is_open`,
            priceBand: sql`excluded.price_band`,
          },
        });
    }

    for (const batch of chunk(dishesRows, 300)) {
      await tx
        .insert(dishes)
        .values(batch)
        .onConflictDoUpdate({
          target: dishes.id,
          set: {
            restaurantId: sql`excluded.restaurant_id`,
            name: sql`excluded.name`,
            descriptionRaw: sql`excluded.description_raw`,
            descriptionSanitized: sql`excluded.description_sanitized`,
            injectionFlagged: sql`excluded.injection_flagged`,
            vegType: sql`excluded.veg_type`,
            jainFriendly: sql`excluded.jain_friendly`,
            spiceLevel: sql`excluded.spice_level`,
            allergens: sql`excluded.allergens`,
            pricePaise: sql`excluded.price_paise`,
            prepMinutes: sql`excluded.prep_minutes`,
            rating: sql`excluded.rating`,
            isAvailable: sql`excluded.is_available`,
          },
        });
    }

    for (const batch of chunk(rawIntents, 40)) {
      await tx
        .insert(evalIntents)
        .values(
          batch.map((intent) => ({
            id: intent.id,
            profile: intent.profile,
            text: intent.text,
            expect: intent.expect,
          })),
        )
        .onConflictDoUpdate({
          target: evalIntents.id,
          set: {
            profile: sql`excluded.profile`,
            text: sql`excluded.text`,
            expect: sql`excluded.expect`,
          },
        });
    }
  });

  return {
    restaurants: restaurantsRows.length,
    dishes: dishesRows.length,
    intents: rawIntents.length,
    injections_flagged: flagged,
    dataset_dir: datasetDir,
  };
}
