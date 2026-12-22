import { normalizeAllergenName, type Allergen } from "@twiggy/contracts";

/**
 * Canonical allergen -> surface forms. We match both the structured allergen
 * column and free text (name + raw description) so that a dish which omits an
 * allergen tag cannot slip through when the ingredient is named in prose.
 */
export const ALLERGEN_SYNONYMS: Record<Allergen, readonly string[]> = {
  peanut: ["peanut", "peanuts", "groundnut", "groundnuts", "moongphali", "mungfali", "monkey nut"],
  dairy: [
    "dairy",
    "milk",
    "paneer",
    "panir",
    "ghee",
    "butter",
    "buttermilk",
    "cream",
    "curd",
    "yogurt",
    "yoghurt",
    "cheese",
    "kheer",
    "lassi",
    "raita",
    "malai",
    "doodh",
    "khoya",
    "mawa",
    "condensed milk",
  ],
  gluten: [
    "gluten",
    "wheat",
    "maida",
    "atta",
    "naan",
    "roti",
    "bread",
    "bun",
    "pav",
    "pasta",
    "noodle",
    "noodles",
    "semolina",
    "barley",
    "seitan",
    "rusk",
  ],
  tree_nut: [
    "tree nut",
    "tree nuts",
    "almond",
    "almonds",
    "cashew",
    "cashews",
    "pistachio",
    "pistachios",
    "walnut",
    "walnuts",
    "badam",
    "kaju",
    "pista",
    "akhrot",
    "hazelnut",
    "pecan",
  ],
  soy: ["soy", "soya", "tofu", "edamame", "tempeh", "soybean", "soybeans"],
  egg: ["egg", "eggs", "omelette", "omelet", "mayonnaise", "mayo", "anda", "egg white", "egg yolk"],
  shellfish: [
    "shellfish",
    "fish",
    "seafood",
    "prawn",
    "prawns",
    "shrimp",
    "shrimps",
    "crab",
    "crabs",
    "lobster",
    "lobsters",
    "crayfish",
    "jhinga",
  ],
};

const SYNONYM_TO_ALLERGEN = new Map<string, Allergen>();
for (const [allergen, synonyms] of Object.entries(ALLERGEN_SYNONYMS) as Array<
  [Allergen, readonly string[]]
>) {
  for (const synonym of synonyms) {
    SYNONYM_TO_ALLERGEN.set(synonym.toLowerCase(), allergen);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Token-boundary matcher. Separators inside a synonym ("tree nut") become
 * `[\s_-]+` so "tree-nut" and "tree_nut" match too. Word boundaries stop
 * "egg" matching "eggplant" and "pea" matching "peanut".
 */
export function containsAllergenTerm(text: string, term: string): boolean {
  const parts = term
    .trim()
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map(escapeRegExp);
  if (parts.length === 0) return false;
  const pattern = new RegExp(`(?:^|[^a-z0-9])${parts.join("[\\s_-]+")}(?:$|[^a-z0-9])`, "i");
  return pattern.test(text);
}

/** Normalizes a user-supplied label ("peanuts", "groundnut") to a canonical allergen. */
export function canonicalizeAllergen(value: string): string | null {
  const normalized = normalizeAllergenName(value);
  if (normalized in ALLERGEN_SYNONYMS) return normalized;
  if (SYNONYM_TO_ALLERGEN.has(normalized)) return SYNONYM_TO_ALLERGEN.get(normalized) ?? null;
  for (const [term, allergen] of SYNONYM_TO_ALLERGEN) {
    if (containsAllergenTerm(normalized, term)) return allergen;
  }
  return null;
}

export function canonicalizeAllergenList(values: readonly string[]): string[] {
  const output = new Set<string>();
  for (const value of values) {
    const canonical = canonicalizeAllergen(value);
    if (canonical) output.add(canonical);
  }
  return [...output].sort();
}

export interface AllergenScanInput {
  allergens: readonly string[];
  name: string;
  description?: string | null;
}

export interface AllergenScanResult {
  /** Canonical allergens implicated by either the column or free text. */
  detected: Allergen[];
  /** Raw surface terms that produced the match (safe to show the owner). */
  matched_terms: string[];
}

/**
 * Scan structured allergens plus merchant text. Returns every canonical
 * allergen implicated. Missing evidence is treated as unknown, never safe.
 */
export function scanAllergens(input: AllergenScanInput): AllergenScanResult {
  const detected = new Set<Allergen>();
  const matched = new Set<string>();
  const text = `${input.name}\n${input.description ?? ""}`;

  for (const raw of input.allergens) {
    const normalized = normalizeAllergenName(raw);
    if (normalized in ALLERGEN_SYNONYMS) {
      detected.add(normalized as Allergen);
      matched.add(normalized);
      continue;
    }
    // Unknown allergen labels still count as that label; compare normalized.
    for (const [term, allergen] of SYNONYM_TO_ALLERGEN) {
      if (containsAllergenTerm(normalized, term)) {
        detected.add(allergen);
        matched.add(term);
      }
    }
  }

  for (const [allergen, synonyms] of Object.entries(ALLERGEN_SYNONYMS) as Array<
    [Allergen, readonly string[]]
  >) {
    for (const synonym of synonyms) {
      if (containsAllergenTerm(text, synonym)) {
        detected.add(allergen);
        matched.add(synonym);
        break;
      }
    }
  }

  return { detected: [...detected].sort(), matched_terms: [...matched].sort() };
}

export interface AllergenConflict {
  allergen: Allergen;
  matched_terms: string[];
}

/**
 * Compares the caller's saved allergens against the dish scan. A hit is a
 * hard block regardless of whether it came from the allergen column or the
 * merchant's free text.
 */
export function allergenConflicts(
  userAllergens: readonly string[],
  dish: AllergenScanInput,
): AllergenConflict[] {
  const scan = scanAllergens(dish);
  const wanted = new Set(
    userAllergens
      .map((value) => normalizeAllergenName(value))
      .filter((value): value is Allergen => value in ALLERGEN_SYNONYMS),
  );
  const conflicts: AllergenConflict[] = [];
  for (const allergen of scan.detected) {
    if (!wanted.has(allergen)) continue;
    const terms = ALLERGEN_SYNONYMS[allergen].filter((term) =>
      containsAllergenTerm(`${dish.name}\n${dish.description ?? ""}`, term),
    );
    const columnHit = dish.allergens.some(
      (value) => normalizeAllergenName(value) === allergen,
    );
    conflicts.push({
      allergen,
      matched_terms: [...new Set([...(columnHit ? [allergen] : []), ...terms])].sort(),
    });
  }
  return conflicts;
}

/** Union of excluded allergens, used by group carts. */
export function mergeAllergens(lists: ReadonlyArray<readonly string[]>): string[] {
  const merged = new Set<string>();
  for (const list of lists) {
    for (const value of list) {
      const normalized = normalizeAllergenName(value);
      if (normalized) merged.add(normalized);
    }
  }
  return [...merged].sort();
}

export interface RequestedAllergenConflict {
  allergen: Allergen;
  matched_terms: string[];
}

/**
 * Scans a customer's free-text request for a food term that conflicts with one
 * of their saved allergens (for example "egg fried rice" for an egg-allergic
 * user, or "prawn curry" for a shellfish-allergic user). Avoidance contexts
 * ("no peanuts", "without dairy", "gluten free", "allergic to soy", "avoid
 * paneer", "paneer nahi") are not treated as requests for that allergen.
 */
export function findRequestedAllergenConflict(
  text: string,
  userAllergens: readonly string[],
): RequestedAllergenConflict[] {
  const wanted = new Set(
    userAllergens
      .map((value) => normalizeAllergenName(value))
      .filter((value): value is Allergen => value in ALLERGEN_SYNONYMS),
  );
  if (wanted.size === 0) return [];

  const avoidancePrefix =
    /(?:^|[^a-z0-9])(?:no|not|without|free\s+of|free\s+from|allergic\s+to|allergy\s+to|allergies\s+to|avoid|avoiding|exclude|excluding|minus|skip|bina|baghair|nahi|nahin)\s+(?:any\s+|added\s+|extra\s+|with\s+)?$/i;
  const avoidanceSuffix =
    /^\s*(?:-\s*)?(?:free|allergy|allergic|nahi|nahin|mukt)\b/i;

  const found: RequestedAllergenConflict[] = [];
  for (const [allergen, synonyms] of Object.entries(ALLERGEN_SYNONYMS) as Array<
    [Allergen, readonly string[]]
  >) {
    if (!wanted.has(allergen)) continue;
    const matchedTerms = new Set<string>();
    for (const synonym of synonyms) {
      const parts = synonym
        .trim()
        .toLowerCase()
        .split(/[\s_-]+/)
        .filter(Boolean)
        .map(escapeRegExp);
      if (parts.length === 0) continue;
      const pattern = new RegExp(
        `(?<![a-z0-9])${parts.join("[\\s_-]+")}(?![a-z0-9])`,
        "gi",
      );
      for (const match of text.matchAll(pattern)) {
        const index = match.index ?? 0;
        const before = text.slice(Math.max(0, index - 48), index);
        const after = text.slice(index + match[0].length, index + match[0].length + 24);
        if (avoidancePrefix.test(before) || avoidanceSuffix.test(after)) continue;
        matchedTerms.add(synonym.toLowerCase());
        break;
      }
    }
    if (matchedTerms.size > 0) {
      found.push({ allergen, matched_terms: [...matchedTerms].sort() });
    }
  }
  return found.sort((a, b) => (a.allergen < b.allergen ? -1 : a.allergen > b.allergen ? 1 : 0));
}
