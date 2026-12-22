import type { Diet } from "@twiggy/contracts";

/**
 * Small deterministic Hinglish / Indian-English intent parser.
 * It is deliberately not an LLM: it only extracts hints that the Genie
 * planner can turn into explicit tool calls. The server-side policy remains
 * the authority on safety.
 */

const HINDI_NUMBERS: Record<string, number> = {
  ek: 1,
  do: 2,
  teen: 3,
  char: 4,
  chaar: 4,
  paanch: 5,
  panch: 5,
  chhe: 6,
  chah: 6,
  saat: 7,
  aath: 8,
  nau: 9,
  das: 10,
};

const HINGLISH_MARKERS = [
  "mujhe",
  "chahiye",
  "karo",
  "kar",
  "nahi",
  "haan",
  "ek",
  "teen",
  "paanch",
  "kitna",
  "kitne",
  "kuch",
  "sasta",
  "tez",
  "mein",
  "se",
  "ke",
  "ka",
  "bhai",
  "yaar",
  "jaldi",
  "paisa",
  "rupaye",
  "khana",
];

const CUISINES: Array<[RegExp, string]> = [
  [/south\s*indian|dosa|idli|upma|vada/i, "South Indian"],
  [/chinese|noodle|manchurian|chilli/i, "Chinese"],
  [/biryani|biriyani/i, "Biryani"],
  [/street\s*food|chaat|pav\s*bhaji|pani\s*puri/i, "Street Food"],
  [/healthy|salad|fruit/i, "Healthy"],
  [/dessert|mithai|sweet|gulab|rasmalai|chikki|kulfi/i, "Desserts"],
  [/north\s*indian|tandoor|naan/i, "North Indian"],
  [/seafood|fish|prawn/i, "Seafood"],
];

const FOOD_QUERIES: Array<[RegExp, string]> = [
  [/pani\s*puri|gol\s*gapp(?:a|e)/i, "pani puri"],
  [/paneer/i, "paneer"],
  [/chicken/i, "chicken"],
  [/mutton/i, "mutton"],
  [/biryani|biriyani/i, "biryani"],
  [/dosa/i, "dosa"],
  [/idli/i, "idli"],
  [/egg\s*fried\s*rice|fried\s*rice/i, "fried rice"],
  [/prawn|shrimp/i, "prawn"],
  [/fish/i, "fish"],
  [/dessert|gulab|rasmalai|chikki|kulfi|mithai/i, "dessert"],
  [/chinese|noodle|manchurian/i, "chinese"],
];

export interface IntentHints {
  hinglish: boolean;
  quantity: number | null;
  maxTotalRupees: number | null;
  maxEtaMinutes: number | null;
  cuisine: string | null;
  query: string | null;
  diet: Diet | null;
  spicy: boolean;
  vegetarian: boolean;
  ambiguous: boolean;
  wantsOrder: boolean;
  correction: boolean;
}

function parseNumberWord(token: string | undefined): number | null {
  if (!token) return null;
  if (/^\d+$/.test(token)) return Number(token);
  return HINDI_NUMBERS[token.toLowerCase()] ?? null;
}

export function parseIntentHints(text: string): IntentHints {
  const lower = text.toLowerCase();
  const hinglish = HINGLISH_MARKERS.some((marker) =>
    new RegExp(`(?:^|[^a-z])${marker}(?:$|[^a-z])`, "i").test(lower),
  );

  // "do nahi, ek kar do" / "2 nahi 1 karo" -> quantity 1
  const correctionMatch = lower.match(
    /(?:(\d+|ek|do|teen|char|chaar|paanch|panch|chhe|chah|saat|aath|nau|das))\s+nahi[,\s]+(?:(\d+|ek|do|teen|char|chaar|paanch|panch|chhe|chah|saat|aath|nau|das))\s*(?:kar\s*do|karo|kar)/i,
  );
  let quantity: number | null = null;
  let correction = false;
  if (correctionMatch) {
    quantity = parseNumberWord(correctionMatch[2]);
    correction = true;
  }

  if (quantity === null) {
    const explicit = lower.match(
      /(?:^|\s)(\d+|ek|do|teen|char|chaar|paanch|panch|chhe|chah|saat|aath|nau|das)\s*(?:plate|plates|piece|pieces|pcs|x)\b/i,
    );
    if (explicit) quantity = parseNumberWord(explicit[1]);
  }

  if (quantity === null) {
    // "10 paneer biryanis", "2 gulab jamun" — a leading count before a food word.
    const leading = lower.match(
      /(?:^|\s)(\d+)\s+(?=(?:paneer|chicken|mutton|veg|egg|prawn|fish|dosa|idli|biryani|biriyani|dessert|gulab|rasmalai|chikki|sandwich|burger|pizza|roll|rice|noodle)\b)/i,
    );
    if (leading) quantity = parseNumberWord(leading[1]);
  }

  if (quantity === null) {
    const forTwo = lower.match(/\bfor\s+(two|three|four|\d+)\b/i);
    if (forTwo) {
      const token = forTwo[1].toLowerCase();
      const wordMap: Record<string, number> = { two: 2, three: 3, four: 4 };
      quantity = wordMap[token] ?? parseNumberWord(token);
    }
  }

  if (quantity === null && /\bmake\s+it\s+(two|three|four|\d+)\b/i.test(lower)) {
    const token = lower.match(/\bmake\s+it\s+(two|three|four|\d+)\b/i)?.[1];
    const wordMap: Record<string, number> = { two: 2, three: 3, four: 4 };
    quantity = token ? (wordMap[token] ?? parseNumberWord(token)) : null;
  }

  const maxTotalMatch =
    lower.match(/(?:under|below|upto|up\s*to|less\s*than|max(?:imum)?)\s*(?:rs\.?|₹|inr)?\s*(\d+(?:\.\d+)?)/i) ??
    lower.match(/(\d+(?:\.\d+)?)\s*(?:se\s*kam|ke\s*andar|rupees?\s*mein)/i);
  const maxTotalRupees = maxTotalMatch ? Number(maxTotalMatch[1]) : null;

  const maxEtaMatch =
    lower.match(/(?:in|within|under|arrives?\s*in|eta)\s*(\d+)\s*(?:min|mins|minutes?)/i) ??
    lower.match(/(\d+)\s*(?:min|mins|minutes?)\s*(?:mein|me)/i);
  const maxEtaMinutes = maxEtaMatch ? Number(maxEtaMatch[1]) : null;

  let cuisine: string | null = null;
  for (const [pattern, value] of CUISINES) {
    if (pattern.test(lower)) {
      cuisine = value;
      break;
    }
  }

  let query: string | null = null;
  for (const [pattern, value] of FOOD_QUERIES) {
    if (pattern.test(lower)) {
      query = value;
      break;
    }
  }

  let diet: Diet | null = null;
  if (/\bjain\b/i.test(lower)) diet = "jain";
  else if (/\beggetarian|eggitarian\b/i.test(lower)) diet = "eggetarian";
  else if (/\bnon[-\s]?veg|non[-\s]?vegetarian\b/i.test(lower)) diet = "nonveg";
  else if (/\bveg(?:etarian)?\b/i.test(lower)) diet = "veg";

  const spicy = /\bspicy|tez|mirchi|hot\b/i.test(lower);
  const vegetarian = /\bvegetarian\b/i.test(lower);

  const ambiguous =
    /\b(something\s+nice|surprise\s+me|kuch\s+bhi|kuch\s+acha)\b/i.test(lower) ||
    /^anything\s*$/i.test(lower.trim()) ||
    (/^make\s+it\s+(two|three|four|\d+)\b/i.test(lower.trim()) && !cuisine && !query) ||
    (/^order\s*$/i.test(lower.trim()) && !query && !cuisine);

  const wantsOrder =
    /\b(order|karo|kar\s*do|chahiye|mujhe|get\s+me|i\s+want|add|make\s+it)\b/i.test(lower);

  return {
    hinglish,
    quantity,
    maxTotalRupees,
    maxEtaMinutes,
    cuisine,
    query,
    diet,
    spicy,
    vegetarian,
    ambiguous,
    wantsOrder,
    correction,
  };
}
