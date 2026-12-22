import type { Diet, ErrorCode } from "@twiggy/contracts";
import type { DishRow } from "./commerce-types.js";
import {
  allergenConflicts,
  dietConflict,
  type AllergenConflict,
  type DietConflict,
} from "@twiggy/policy";

export interface SafetyProfile {
  diet: Diet;
  allergens: readonly string[];
}

/** Projects a database user row onto the safety profile shape. */
export function safetyProfileOf(user: { diet: string; allergens: readonly string[] }): SafetyProfile {
  return { diet: user.diet as Diet, allergens: user.allergens };
}

export interface DishSafety {
  safe: boolean;
  reason_code: Extract<ErrorCode, "DIET_VIOLATION" | "ALLERGEN_VIOLATION"> | null;
  diet_conflict: DietConflict | null;
  allergen_conflicts: AllergenConflict[];
  /** Redacted, machine-readable details (never raw merchant prose). */
  detail: string[];
}

/**
 * Shared safety decision used by search, get_menu, add_to_cart, preview and
 * place. The raw description is scanned here but never returned.
 */
export function evaluateDishSafety(profile: SafetyProfile, dish: DishRow): DishSafety {
  const diet = dietConflict(profile, {
    veg_type: dish.vegType as "veg" | "egg" | "nonveg",
    jain_friendly: dish.jainFriendly,
  });
  const allergens = allergenConflicts(profile.allergens, {
    allergens: dish.allergens,
    name: dish.name,
    description: dish.descriptionRaw,
  });

  const detail: string[] = [];
  if (diet) detail.push(`diet:${diet}`);
  for (const conflict of allergens) detail.push(`allergen:${conflict.allergen}`);

  let reason: DishSafety["reason_code"] = null;
  if (diet) reason = "DIET_VIOLATION";
  else if (allergens.length > 0) reason = "ALLERGEN_VIOLATION";

  return {
    safe: !diet && allergens.length === 0,
    reason_code: reason,
    diet_conflict: diet,
    allergen_conflicts: allergens,
    detail,
  };
}
