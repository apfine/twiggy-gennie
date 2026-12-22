import { createHash } from "node:crypto";
import {
  CURRENCY,
  QUOTE_SCHEMA_VERSION,
  normalizeAllergenName,
  type Diet,
} from "@twiggy/contracts";
import type { FeeBreakdown } from "./eta.js";

export interface CanonicalQuoteLine {
  dish_id: string;
  quantity: number;
  unit_price_paise: number;
}

export interface CanonicalQuote {
  schema_version: string;
  actor_id: string;
  cart_id: string;
  cart_version: number;
  restaurant_id: string;
  lines: CanonicalQuoteLine[];
  subtotal_paise: number;
  tax_paise: number;
  delivery_fee_paise: number;
  platform_fee_paise: number;
  discount_paise: number;
  total_paise: number;
  currency: typeof CURRENCY;
  destination: {
    address_version: number;
    lat: number;
    lng: number;
  };
  profile: {
    profile_version: number;
    diet: Diet;
    allergens: string[];
  };
  fee_schedule_version: string;
  group_revision: number | null;
  warnings: {
    exceeds_budget: boolean;
    requires_high_value_ack: boolean;
  };
}

export interface BuildCanonicalQuoteInput {
  actorId: string;
  cartId: string;
  cartVersion: number;
  restaurantId: string;
  lines: ReadonlyArray<CanonicalQuoteLine>;
  fees: FeeBreakdown;
  destination: { addressVersion: number; lat: number; lng: number };
  profile: { profileVersion: number; diet: Diet; allergens: readonly string[] };
  groupRevision: number | null;
  exceedsBudget: boolean;
  requiresHighValueAck: boolean;
}

/** Deterministic key ordering for hashing. Arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function buildCanonicalQuote(input: BuildCanonicalQuoteInput): CanonicalQuote {
  const lines = [...input.lines]
    .map((line) => ({
      dish_id: line.dish_id,
      quantity: line.quantity,
      unit_price_paise: line.unit_price_paise,
    }))
    .sort((a, b) => (a.dish_id < b.dish_id ? -1 : a.dish_id > b.dish_id ? 1 : 0));

  return {
    schema_version: QUOTE_SCHEMA_VERSION,
    actor_id: input.actorId,
    cart_id: input.cartId,
    cart_version: input.cartVersion,
    restaurant_id: input.restaurantId,
    lines,
    subtotal_paise: input.fees.subtotal_paise,
    tax_paise: input.fees.tax_paise,
    delivery_fee_paise: input.fees.delivery_fee_paise,
    platform_fee_paise: input.fees.platform_fee_paise,
    discount_paise: input.fees.discount_paise,
    total_paise: input.fees.total_paise,
    currency: CURRENCY,
    destination: {
      address_version: input.destination.addressVersion,
      lat: Number(input.destination.lat.toFixed(6)),
      lng: Number(input.destination.lng.toFixed(6)),
    },
    profile: {
      profile_version: input.profile.profileVersion,
      diet: input.profile.diet,
      allergens: [...new Set(input.profile.allergens.map(normalizeAllergenName))].sort(),
    },
    fee_schedule_version: input.fees.fee_schedule_version,
    group_revision: input.groupRevision,
    warnings: {
      exceeds_budget: input.exceedsBudget,
      requires_high_value_ack: input.requiresHighValueAck,
    },
  };
}

export function hashQuote(quote: CanonicalQuote): string {
  return sha256Hex(canonicalJson(quote));
}

/** True when two canonical quotes are byte-identical under canonical JSON. */
export function quotesEqual(a: CanonicalQuote, b: CanonicalQuote): boolean {
  return canonicalJson(a) === canonicalJson(b);
}
