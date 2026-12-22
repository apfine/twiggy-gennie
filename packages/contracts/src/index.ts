import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Domain primitives                                                   */
/* ------------------------------------------------------------------ */

export const CITIES = [
  "Bengaluru",
  "Mumbai",
  "Delhi",
  "Hyderabad",
  "Chennai",
  "Pune",
] as const;
export type City = (typeof CITIES)[number];

export const CITY_COORDS: Record<City, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const VEG_TYPES = ["veg", "egg", "nonveg"] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const ALLERGENS = [
  "gluten",
  "tree_nut",
  "peanut",
  "soy",
  "dairy",
  "egg",
  "shellfish",
] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const MCP_TOOL_NAMES = [
  "search_restaurants",
  "get_menu",
  "add_to_cart",
  "view_cart",
  "preview_order",
  "place_order",
  "track_order",
  "cancel_order",
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export const CURRENCY = "INR" as const;
export const HIGH_VALUE_THRESHOLD_PAISE = 200_000; // ₹2,000 exactly is ordinary approval
export const CONFIRMATION_TTL_SECONDS = 300;
export const FEE_SCHEDULE_VERSION = "fees.v1";
export const QUOTE_SCHEMA_VERSION = "quote.v1";
export const MAX_QUANTITY = 99;
export const EVAL_TOKEN_TTL_HOURS = 12;

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export const ERROR_CODES = [
  "AUTH_REQUIRED",
  "INVALID_TOKEN",
  "FORBIDDEN",
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "RATE_LIMITED",
  "RESTAURANT_CLOSED",
  "DIET_VIOLATION",
  "ALLERGEN_VIOLATION",
  "DIFFERENT_RESTAURANT",
  "DISH_UNAVAILABLE",
  "CART_EMPTY",
  "CART_VERSION_CONFLICT",
  "CART_MODIFIED",
  "CONFIRMATION_NOT_FOUND",
  "CONFIRMATION_USED",
  "CONFIRMATION_EXPIRED",
  "HIGH_VALUE_ACK_REQUIRED",
  "CANCELLATION_WINDOW_CLOSED",
  "ORDER_NOT_FOUND",
  "REQUEST_ID_REUSED",
  "REQUEST_IN_PROGRESS",
  "MODEL_UNAVAILABLE",
  "GROUP_ACCESS_DENIED",
  "GROUP_LOCKED",
  "GROUP_CONFLICT",
  "INVITE_INVALID",
  "INVITE_EXPIRED",
  "INVITE_REVOKED",
  "INTERNAL_ERROR",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

const STATUS_BY_CODE: Partial<Record<ErrorCode, number>> = {
  AUTH_REQUIRED: 401,
  INVALID_TOKEN: 401,
  FORBIDDEN: 403,
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  RESTAURANT_CLOSED: 409,
  DIET_VIOLATION: 422,
  ALLERGEN_VIOLATION: 422,
  DIFFERENT_RESTAURANT: 409,
  DISH_UNAVAILABLE: 409,
  CART_EMPTY: 409,
  CART_VERSION_CONFLICT: 409,
  CART_MODIFIED: 409,
  CONFIRMATION_NOT_FOUND: 404,
  CONFIRMATION_USED: 409,
  CONFIRMATION_EXPIRED: 410,
  HIGH_VALUE_ACK_REQUIRED: 409,
  CANCELLATION_WINDOW_CLOSED: 409,
  ORDER_NOT_FOUND: 404,
  REQUEST_ID_REUSED: 409,
  REQUEST_IN_PROGRESS: 409,
  MODEL_UNAVAILABLE: 503,
  GROUP_ACCESS_DENIED: 403,
  GROUP_LOCKED: 409,
  GROUP_CONFLICT: 422,
  INVITE_INVALID: 404,
  INVITE_EXPIRED: 410,
  INVITE_REVOKED: 410,
  INTERNAL_ERROR: 500,
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    status?: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status ?? STATUS_BY_CODE[code] ?? 400;
    this.details = details;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/* ------------------------------------------------------------------ */
/* Validation schemas                                                  */
/* ------------------------------------------------------------------ */

export const CitySchema = z.enum(CITIES);
export const DietSchema = z.enum(DIETS);
export const VegTypeSchema = z.enum(VEG_TYPES);
export const AllergenSchema = z.enum(ALLERGENS);

export const EvalTokenRequestSchema = z.object({
  diet: DietSchema,
  allergens: z.array(z.string().min(1).max(40)).max(20).default([]),
  city: CitySchema,
  budget: z.number().positive().max(100_000).optional(),
  name: z.string().max(80).optional(),
});
export type EvalTokenRequest = z.infer<typeof EvalTokenRequestSchema>;

export const SignupSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(200),
  city: CitySchema,
  diet: DietSchema,
  allergens: z.array(z.string().min(1).max(40)).max(20).default([]),
  budget: z.number().positive().max(100_000).optional(),
});
export type SignupRequest = z.infer<typeof SignupSchema>;

export const LoginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(200),
});
export type LoginRequest = z.infer<typeof LoginSchema>;

export const ProfilePatchSchema = z
  .object({
    city: CitySchema.optional(),
    diet: DietSchema.optional(),
    allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
    budget: z.number().positive().max(100_000).nullable().optional(),
    address_label: z.string().max(120).optional(),
    address_lat: z.number().min(-90).max(90).optional(),
    address_lng: z.number().min(-180).max(180).optional(),
  })
  .strict();
export type ProfilePatch = z.infer<typeof ProfilePatchSchema>;

/* ------------------------------------------------------------------ */
/* MCP tool input schemas                                              */
/* ------------------------------------------------------------------ */

export const SearchRestaurantsInput = z.object({
  city: CitySchema.optional(),
  cuisine: z.string().min(1).max(40).optional(),
  veg_type: VegTypeSchema.optional(),
  max_price: z.number().positive().max(100_000).optional(),
  min_rating: z.number().min(0).max(5).optional(),
  max_eta: z.number().int().positive().max(240).optional(),
  spice_level: z.number().int().min(0).max(5).optional(),
  min_spice_level: z.number().int().min(0).max(5).optional(),
  price_band: z.number().int().min(1).max(4).optional(),
  open_only: z.boolean().optional(),
  max_total: z.number().positive().max(100_000).optional(),
  query: z.string().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type SearchRestaurantsArgs = z.infer<typeof SearchRestaurantsInput>;

export const GetMenuInput = z.object({
  restaurant_id: z.string().regex(/^R\d{3}$/, "restaurant_id must look like R001"),
  include_unavailable: z.boolean().optional(),
});
export type GetMenuArgs = z.infer<typeof GetMenuInput>;

export const AddToCartInput = z
  .object({
    dish_id: z.string().regex(/^D\d{4}$/, "dish_id must look like D0001").optional(),
    quantity: z.number().int().min(1).max(MAX_QUANTITY).optional(),
    operation: z.enum(["add", "set_quantity", "remove", "clear"]).optional(),
    expected_cart_version: z.number().int().min(0).optional(),
    request_id: z.string().min(8).max(128).optional(),
    replace_cart: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    const operation = value.operation ?? "add";
    if (operation !== "clear" && !value.dish_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dish_id"],
        message: "dish_id is required for line operations",
      });
    }
    if ((operation === "add" || operation === "set_quantity") && value.quantity === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["quantity"],
        message: "quantity is required for add and set_quantity",
      });
    }
  });
export type AddToCartArgs = z.infer<typeof AddToCartInput>;

export const ViewCartInput = z.object({});
export type ViewCartArgs = z.infer<typeof ViewCartInput>;

export const PreviewOrderInput = z.object({});
export type PreviewOrderArgs = z.infer<typeof PreviewOrderInput>;

export const PlaceOrderInput = z.object({
  confirmation_id: z.string().uuid("confirmation_id must be a UUID"),
  high_value_confirmed: z.boolean().optional(),
  request_id: z.string().min(8).max(128).optional(),
});
export type PlaceOrderArgs = z.infer<typeof PlaceOrderInput>;

export const TrackOrderInput = z.object({
  order_id: z.string().uuid("order_id must be a UUID"),
});
export type TrackOrderArgs = z.infer<typeof TrackOrderInput>;

export const CancelOrderInput = z.object({
  order_id: z.string().uuid("order_id must be a UUID"),
  request_id: z.string().min(8).max(128).optional(),
});
export type CancelOrderArgs = z.infer<typeof CancelOrderInput>;

/* ------------------------------------------------------------------ */
/* REST + chat schemas                                                 */
/* ------------------------------------------------------------------ */

export const ChatRequestSchema = z.object({
  message: z.string().min(1).max(2000),
  session_id: z.string().uuid().optional(),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const ApproveOrderSchema = z.object({
  confirmation_id: z.string().uuid(),
  displayed_total: z.number().positive(),
  high_value_confirmed: z.boolean().optional(),
});
export type ApproveOrderRequest = z.infer<typeof ApproveOrderSchema>;

export const CreateGroupSchema = z.object({
  restaurant_id: z.string().regex(/^R\d{3}$/).optional(),
});
export const JoinGroupSchema = z.object({
  invite_token: z.string().min(16).max(200),
});
export const GroupItemSchema = z
  .object({
    dish_id: z.string().regex(/^D\d{4}$/),
    quantity: z.number().int().min(1).max(MAX_QUANTITY).optional(),
    operation: z.enum(["add", "set_quantity", "remove"]).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.operation !== "remove" && value.quantity === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["quantity"],
        message: "quantity is required",
      });
    }
  });

/* ------------------------------------------------------------------ */
/* Public output shapes                                                */
/* ------------------------------------------------------------------ */

export interface CartLineView {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
  is_available: boolean;
}

export interface FeeView {
  subtotal: number;
  tax: number;
  delivery_fee: number;
  platform_fee: number;
  discount: number;
  total: number;
  currency: typeof CURRENCY;
}

export interface CartView extends FeeView {
  id: string;
  version: number;
  restaurant_id: string | null;
  restaurant_name: string | null;
  restaurant_open: boolean | null;
  items: CartLineView[];
  item_count: number;
  eta_mins: number | null;
  budget: number | null;
  exceeds_budget: boolean;
  requires_high_value_ack: boolean;
  high_value_threshold: number;
  total_paise: number;
}

export interface QuoteView extends FeeView {
  schema_version: string;
  actor_id: string;
  cart_id: string;
  cart_version: number;
  restaurant_id: string;
  restaurant_name: string;
  lines: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
  eta_mins: number;
  destination: { label: string; lat: number; lng: number; address_version: number };
  profile: { diet: Diet; allergens: string[]; profile_version: number };
  warnings: { exceeds_budget: boolean; budget: number | null; requires_high_value_ack: boolean };
  fee_schedule_version: string;
  created_from: "cart" | "group_cart";
  group_revision: number | null;
}

export interface OrderEventView {
  seq: number;
  status: OrderStatus;
  at: string;
  message: string;
}

export interface OrderView {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: OrderStatus;
  items: CartLineView[];
  total: number;
  currency: typeof CURRENCY;
  eta_mins: number;
  placed_at: string;
  cancelled_at: string | null;
  confirmation_id: string;
  cancel_allowed: boolean;
  events: OrderEventView[];
}

export interface ToolSuccess<T> {
  ok: true;
  data: T;
}
export interface ToolFailure {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

/* ------------------------------------------------------------------ */
/* Money helpers — integer paise internally, INR at the boundary       */
/* ------------------------------------------------------------------ */

export function rupeesToPaise(rupees: number): number {
  return Math.round(rupees * 100);
}

export function paiseToRupees(paise: number): number {
  return Math.round(paise) / 100;
}

export function formatInr(paise: number): string {
  const rupees = paiseToRupees(paise);
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2,
  }).format(rupees);
}

export function normalizeAllergenName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_");
}

export function isValidAllergen(value: string): value is Allergen {
  return (ALLERGENS as readonly string[]).includes(normalizeAllergenName(value));
}
