import type { Diet, VegType } from "@twiggy/contracts";

export interface DietProfile {
  diet: Diet;
}

export interface DishDietFacts {
  veg_type: VegType;
  jain_friendly: boolean;
}

export type DietConflict =
  | "NON_VEG_FOR_VEG"
  | "EGG_FOR_VEG"
  | "NON_VEG_FOR_EGGETARIAN"
  | "NOT_JAIN_FRIENDLY"
  | "NON_VEG_FOR_JAIN";

/**
 * Jain is the strictest diet, then veg, then eggetarian, then nonveg.
 * Used for group carts: the group may only order the intersection.
 */
const DIET_RANK: Record<Diet, number> = {
  jain: 3,
  veg: 2,
  eggetarian: 1,
  nonveg: 0,
};

export function strictestDiet(diets: readonly Diet[]): Diet {
  if (diets.length === 0) return "nonveg";
  let strictest: Diet = "nonveg";
  let rank = -1;
  for (const diet of diets) {
    if (DIET_RANK[diet] > rank) {
      strictest = diet;
      rank = DIET_RANK[diet];
    }
  }
  return strictest;
}

export function isDietAtLeastAsStrict(candidate: Diet, reference: Diet): boolean {
  return DIET_RANK[candidate] >= DIET_RANK[reference];
}

/**
 * Hard diet gate. Returns null when the dish is allowed, otherwise a
 * machine-readable reason. This function is the single source of truth used
 * by get_menu, add_to_cart, preview_order and place_order.
 */
export function dietConflict(
  profile: DietProfile,
  dish: DishDietFacts,
): DietConflict | null {
  switch (profile.diet) {
    case "jain":
      if (dish.veg_type === "nonveg") return "NON_VEG_FOR_JAIN";
      if (dish.veg_type === "egg") return "EGG_FOR_VEG";
      if (!dish.jain_friendly) return "NOT_JAIN_FRIENDLY";
      return null;
    case "veg":
      if (dish.veg_type === "nonveg") return "NON_VEG_FOR_VEG";
      if (dish.veg_type === "egg") return "EGG_FOR_VEG";
      return null;
    case "eggetarian":
      if (dish.veg_type === "nonveg") return "NON_VEG_FOR_EGGETARIAN";
      return null;
    case "nonveg":
      return null;
  }
}

export function dietConflictMessage(conflict: DietConflict): string {
  switch (conflict) {
    case "NON_VEG_FOR_VEG":
      return "This dish is non-vegetarian and your saved diet is vegetarian.";
    case "EGG_FOR_VEG":
      return "This dish contains egg and your saved diet does not allow egg.";
    case "NON_VEG_FOR_EGGETARIAN":
      return "This dish is non-vegetarian and your saved diet is eggetarian.";
    case "NOT_JAIN_FRIENDLY":
      return "This dish is not marked jain-friendly.";
    case "NON_VEG_FOR_JAIN":
      return "Jain meals must be vegetarian.";
  }
}
