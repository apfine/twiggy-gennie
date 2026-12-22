export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export type City = "Bengaluru" | "Mumbai" | "Delhi" | "Hyderabad" | "Chennai" | "Pune";
export type OrderStatus =
  | "PLACED"
  | "ACCEPTED"
  | "PREPARING"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";

export interface Profile {
  id: string;
  email: string | null;
  city: City;
  diet: Diet;
  allergens: string[];
  budget: number | null;
  address: { label: string; lat: number; lng: number; version: number };
  profile_version: number;
  is_eval_user: boolean;
}

export interface CartLine {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: string;
  jain_friendly: boolean;
  allergens: string[];
  is_available: boolean;
}

export interface Cart {
  id: string;
  version: number;
  restaurant_id: string | null;
  restaurant_name: string | null;
  restaurant_open: boolean | null;
  items: CartLine[];
  item_count: number;
  subtotal: number;
  tax: number;
  delivery_fee: number;
  platform_fee: number;
  discount: number;
  total: number;
  currency: string;
  eta_mins: number | null;
  budget: number | null;
  exceeds_budget: boolean;
  requires_high_value_ack: boolean;
  high_value_threshold: number;
  total_paise: number;
}

export interface TraceEntry {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  duration_ms: number;
  outcome: "ok" | "error";
  result_count: number;
  reason_code?: string;
}

export interface OrderEvent {
  seq: number;
  status: OrderStatus;
  at: string;
  message: string;
}

export interface Order {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: OrderStatus;
  items: CartLine[];
  total: number;
  currency: string;
  eta_mins: number;
  placed_at: string;
  cancelled_at: string | null;
  confirmation_id: string;
  cancel_allowed: boolean;
  events: OrderEvent[];
}

export interface Preview {
  confirmation_id: string;
  expires_at: string;
  total: number;
  total_paise: number;
  eta_mins: number;
  requires_high_value_ack: boolean;
  exceeds_budget: boolean;
  budget: number | null;
  warnings: string[];
  restaurant: { id: string; name: string; is_open: boolean };
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
  fees: {
    subtotal: number;
    tax: number;
    delivery_fee: number;
    platform_fee: number;
    discount: number;
    total: number;
  };
}

export interface ChatResponse {
  ok?: boolean;
  session_id: string;
  reply: string;
  engine: string;
  degraded: boolean;
  degraded_reason?: string | null;
  trace: TraceEntry[];
  cart: Cart | null;
  preview: Preview | null;
  order: Order | null;
  awaiting_confirmation: boolean;
  requires_high_value_ack: boolean;
  pending_total: number | null;
  pending_confirmation_id: string | null;
  pending_expires_at: string | null;
  pending_replace: { dish_name: string; restaurant_name: string } | null;
  clarification: boolean;
}

export interface SearchDish {
  id: string;
  name: string;
  price: number;
  eta_mins: number;
  delivered_total: number;
  veg_type: string;
  jain_friendly: boolean;
  allergens: string[];
  spice_level: number;
  description_sanitized: string;
}

export interface SearchRestaurant {
  id: string;
  name: string;
  cuisine: string;
  rating: number;
  is_open: boolean;
  eta_mins: number;
  description_sanitized: string;
  dishes: SearchDish[];
}

export interface GroupView {
  code: string;
  status: "OPEN" | "LOCKED" | "CLOSED";
  version: number;
  is_host: boolean;
  diet_policy: Diet;
  merged_allergens: string[];
  restaurant: { id: string; name: string; is_open: boolean } | null;
  members: Array<{ role: string; is_you: boolean; joined_at: string; user_id?: string }>;
  member_count: number;
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
    mine: boolean;
    contributor_label: string;
    conflict_reason: string | null;
  }>;
  conflicts: Array<{ dish_id: string; name: string; reason: string }>;
  total: number;
  eta_mins: number;
  checkout_blocked: boolean;
  can_edit: boolean;
  can_lock: boolean;
  can_reopen: boolean;
  can_preview: boolean;
  last_order_id: string | null;
  invite_token?: string;
}

export interface ApiError {
  ok: false;
  error: { code: string; message: string; details?: Record<string, unknown> };
}
