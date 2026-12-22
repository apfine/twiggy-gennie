import { randomBytes } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  AppError,
  CONFIRMATION_TTL_SECONDS,
  CURRENCY,
  HIGH_VALUE_THRESHOLD_PAISE,
  MAX_QUANTITY,
  formatInr,
  paiseToRupees,
  type CartLineView,
  type OrderStatus,
  type OrderView,
  type QuoteView,
} from "@twiggy/contracts";
import type { DbHandle, Database } from "@twiggy/db";
import {
  dishes,
  groupCarts,
  groupInvites,
  groupItems,
  groupMembers,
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
  hashQuote,
  haversineKm,
  mergeAllergens,
  sha256Hex,
  strictestDiet,
  travelMinutes,
  type CanonicalQuote,
} from "@twiggy/policy";
import { updatePreferencesFromOrder, type UserRow } from "./auth.js";
import { dbNow, diffQuotes } from "./commerce.js";
import type { DishRow, RestaurantRow } from "./commerce-types.js";
import { withIdempotency } from "./idempotency.js";
import { evaluateDishSafety } from "./safety.js";

type GroupRow = typeof groupCarts.$inferSelect;
type GroupMemberRow = typeof groupMembers.$inferSelect;
type GroupItemRow = typeof groupItems.$inferSelect;
type GroupInviteRow = typeof groupInvites.$inferSelect;

interface GroupBundle {
  group: GroupRow;
  members: Array<{ member: GroupMemberRow; user: UserRow }>;
  items: Array<{ item: GroupItemRow; dish: DishRow }>;
  restaurant: RestaurantRow | null;
  policy: { diet: "veg" | "jain" | "eggetarian" | "nonveg"; allergens: string[] };
}

const GROUP_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const INVITE_TTL_MS = 24 * 3600_000;

function generateGroupCode(): string {
  const bytes = randomBytes(6);
  let code = "";
  for (let index = 0; index < 6; index += 1) {
    code += GROUP_CODE_ALPHABET[bytes[index] % GROUP_CODE_ALPHABET.length];
  }
  return code;
}

function generateInviteToken(): string {
  return `grp_${randomBytes(24).toString("base64url")}`;
}

async function loadBundle(
  tx: Database,
  code: string,
  forUpdate: boolean,
): Promise<GroupBundle | null> {
  const query = tx.select().from(groupCarts).where(eq(groupCarts.code, code)).limit(1);
  const [group] = forUpdate ? await query.for("update") : await query;
  if (!group) return null;

  const members = await tx
    .select({ member: groupMembers, user: users })
    .from(groupMembers)
    .innerJoin(users, eq(groupMembers.userId, users.id))
    .where(and(eq(groupMembers.groupCartId, group.id), isNull(groupMembers.revokedAt)));

  const items = await tx
    .select({ item: groupItems, dish: dishes })
    .from(groupItems)
    .innerJoin(dishes, eq(groupItems.dishId, dishes.id))
    .where(eq(groupItems.groupCartId, group.id))
    .orderBy(asc(groupItems.dishId), asc(groupItems.contributorId));

  let restaurant: RestaurantRow | null = null;
  if (group.restaurantId) {
    const [row] = await tx
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, group.restaurantId))
      .limit(1);
    restaurant = row ?? null;
  }

  const policy =
    members.length > 0
      ? {
          diet: strictestDiet(members.map((entry) => entry.user.diet as "veg" | "jain" | "eggetarian" | "nonveg")),
          allergens: mergeAllergens(members.map((entry) => entry.user.allergens)),
        }
      : {
          diet: group.dietPolicy as "veg" | "jain" | "eggetarian" | "nonveg",
          allergens: group.mergedAllergens,
        };

  return { group, members, items, restaurant, policy };
}

function requireMember(bundle: GroupBundle, userId: string): { member: GroupMemberRow; user: UserRow } {
  const entry = bundle.members.find((candidate) => candidate.member.userId === userId);
  if (!entry) {
    throw new AppError("GROUP_ACCESS_DENIED", "You are not a member of this group cart.", 403);
  }
  return entry;
}

function requireHost(
  bundle: GroupBundle,
  userId: string,
  code: "GROUP_ACCESS_DENIED" | "FORBIDDEN" = "GROUP_ACCESS_DENIED",
): { member: GroupMemberRow; user: UserRow } {
  const entry = requireMember(bundle, userId);
  if (entry.member.role !== "host") {
    throw new AppError(code, "Only the group host can do that.", 403);
  }
  return entry;
}

/**
 * A lock freezes membership for invite links that already existed.
 * Rotating the invite while locked is the host explicitly admitting
 * someone new; that join still bumps membership revision.
 */
function inviteAdmitsNewMember(group: GroupRow, invite: GroupInviteRow): boolean {
  if (group.status === "OPEN") return true;
  if (group.status !== "LOCKED" || !group.lockedAt) return false;
  return invite.createdAt.getTime() >= group.lockedAt.getTime();
}

interface GroupConflict {
  dish_id: string;
  name: string;
  reason: string;
  detail: string[];
}

function groupItemBlockReason(
  group: GroupRow,
  restaurant: RestaurantRow | null,
  dish: DishRow,
  policy: GroupBundle["policy"],
): string | null {
  if (!restaurant || !restaurant.isOpen) return "RESTAURANT_CLOSED";
  if (!dish.isAvailable) return "DISH_UNAVAILABLE";
  const safety = evaluateDishSafety(policy, dish);
  return safety.reason_code;
}

function collectConflicts(bundle: GroupBundle): GroupConflict[] {
  const seen = new Set<string>();
  const conflicts: GroupConflict[] = [];
  for (const { dish } of bundle.items) {
    if (seen.has(dish.id)) continue;
    const reason = groupItemBlockReason(bundle.group, bundle.restaurant, dish, bundle.policy);
    if (!reason) continue;
    seen.add(dish.id);
    const safety = evaluateDishSafety(bundle.policy, dish);
    conflicts.push({
      dish_id: dish.id,
      name: dish.name,
      reason,
      detail: safety.detail,
    });
  }
  return conflicts.sort((a, b) => (a.dish_id < b.dish_id ? -1 : a.dish_id > b.dish_id ? 1 : 0));
}

interface AggregatedLine {
  dish_id: string;
  quantity: number;
  dish: DishRow;
}

function aggregateLines(bundle: GroupBundle): AggregatedLine[] {
  const byDish = new Map<string, AggregatedLine>();
  for (const { item, dish } of bundle.items) {
    const existing = byDish.get(dish.id);
    if (existing) existing.quantity += item.quantity;
    else byDish.set(dish.id, { dish_id: dish.id, quantity: item.quantity, dish });
  }
  return [...byDish.values()].sort((a, b) => (a.dish_id < b.dish_id ? -1 : a.dish_id > b.dish_id ? 1 : 0));
}

function hostEntry(bundle: GroupBundle): { member: GroupMemberRow; user: UserRow } {
  const host = bundle.members.find((entry) => entry.member.role === "host");
  if (!host) throw new AppError("GROUP_ACCESS_DENIED", "Group host is not available.", 403);
  return host;
}

function groupTotals(bundle: GroupBundle): {
  subtotalPaise: number;
  fees: ReturnType<typeof computeFees>;
  eta: number;
  lines: AggregatedLine[];
} {
  const lines = aggregateLines(bundle);
  if (lines.length === 0 || !bundle.restaurant) {
    const fees = computeFees(0, 0);
    return {
      subtotalPaise: 0,
      fees: { ...fees, delivery_fee_paise: 0, platform_fee_paise: 0, tax_paise: 0 },
      eta: 0,
      lines,
    };
  }
  const host = hostEntry(bundle).user;
  const distance = haversineKm(
    { lat: host.addressLat, lng: host.addressLng },
    { lat: bundle.restaurant.lat, lng: bundle.restaurant.lng },
  );
  const subtotalPaise = lines.reduce((sum, line) => sum + line.dish.pricePaise * line.quantity, 0);
  const fees = computeFees(subtotalPaise, distance);
  const maxPrep = Math.max(...lines.map((line) => line.dish.prepMinutes));
  return { subtotalPaise, fees, eta: maxPrep + travelMinutes(distance), lines };
}

export interface GroupView {
  code: string;
  status: "OPEN" | "LOCKED" | "CLOSED";
  version: number;
  membership_revision: number;
  is_host: boolean;
  diet_policy: string;
  merged_allergens: string[];
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    is_open: boolean;
    description_sanitized: string;
    merchant_text_trust: "untrusted_data";
  } | null;
  members: Array<{ role: string; is_you: boolean; joined_at: string; user_id?: string }>;
  member_count: number;
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
    veg_type: string;
    jain_friendly: boolean;
    allergens: string[];
    mine: boolean;
    contributor_label: "You" | "Host" | "Guest";
    conflict_reason: string | null;
    conflict_detail: string[];
  }>;
  conflicts: GroupConflict[];
  subtotal: number;
  tax: number;
  delivery_fee: number;
  platform_fee: number;
  discount: number;
  total: number;
  currency: typeof CURRENCY;
  eta_mins: number;
  requires_high_value_ack: boolean;
  high_value_threshold: number;
  budget: number | null;
  exceeds_budget: boolean;
  checkout_blocked: boolean;
  can_edit: boolean;
  can_lock: boolean;
  can_reopen: boolean;
  can_preview: boolean;
  last_order_id: string | null;
  total_paise: number;
  warnings: string[];
  merchant_text_trust: "untrusted_data";
}

function buildGroupView(bundle: GroupBundle, viewer: UserRow): GroupView {
  const { group, policy, restaurant, members } = bundle;
  const isHost = members.some(
    (entry) => entry.user.id === viewer.id && entry.member.role === "host",
  );
  const host = hostEntry(bundle).user;
  const totals = groupTotals(bundle);
  const conflicts = collectConflicts(bundle);

  const items = bundle.items.map(({ item, dish }) => {
    const reason = groupItemBlockReason(group, restaurant, dish, policy);
    const safety = evaluateDishSafety(policy, dish);
    const isMine = item.contributorId === viewer.id;
    return {
      dish_id: dish.id,
      name: dish.name,
      quantity: item.quantity,
      unit_price: paiseToRupees(dish.pricePaise),
      line_total: paiseToRupees(dish.pricePaise * item.quantity),
      veg_type: dish.vegType,
      jain_friendly: dish.jainFriendly,
      allergens: dish.allergens,
      mine: isMine,
      contributor_label: isMine
        ? ("You" as const)
        : item.contributorId === host.id
          ? ("Host" as const)
          : ("Guest" as const),
      conflict_reason: reason,
      conflict_detail: safety.detail,
    };
  });

  const hostBudget = host.defaultBudgetPaise;
  const exceedsBudget =
    isHost && hostBudget !== null && totals.lines.length > 0 && totals.fees.total_paise > hostBudget;
  const checkoutBlocked =
    conflicts.length > 0 || items.length === 0 || !restaurant || !restaurant.isOpen;

  return {
    code: group.code,
    status: group.status as GroupView["status"],
    version: group.version,
    membership_revision: group.membershipRevision,
    is_host: isHost,
    diet_policy: policy.diet,
    merged_allergens: policy.allergens,
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: restaurant.name,
          city: restaurant.city,
          cuisine: restaurant.cuisine,
          is_open: restaurant.isOpen,
          description_sanitized: restaurant.descriptionSanitized,
          merchant_text_trust: "untrusted_data",
        }
      : null,
    members: members
      .map((entry) => {
        const isYou = entry.user.id === viewer.id;
        const showId = isHost || isYou;
        return {
          role: entry.member.role,
          is_you: isYou,
          joined_at: entry.member.joinedAt.toISOString(),
          ...(showId ? { user_id: entry.user.id } : {}),
        };
      })
      .sort((a, b) => (a.role === "host" ? -1 : b.role === "host" ? 1 : 0)),
    member_count: members.length,
    items,
    conflicts,
    subtotal: paiseToRupees(totals.fees.subtotal_paise),
    tax: paiseToRupees(totals.fees.tax_paise),
    delivery_fee: paiseToRupees(totals.fees.delivery_fee_paise),
    platform_fee: paiseToRupees(totals.fees.platform_fee_paise),
    discount: paiseToRupees(totals.fees.discount_paise),
    total: paiseToRupees(totals.fees.total_paise),
    currency: CURRENCY,
    eta_mins: totals.eta,
    requires_high_value_ack: totals.fees.total_paise > HIGH_VALUE_THRESHOLD_PAISE,
    high_value_threshold: paiseToRupees(HIGH_VALUE_THRESHOLD_PAISE),
    budget: isHost && hostBudget !== null ? paiseToRupees(hostBudget) : null,
    exceeds_budget: exceedsBudget,
    checkout_blocked: checkoutBlocked,
    can_edit: group.status === "OPEN",
    can_lock: isHost && group.status === "OPEN",
    can_reopen: isHost && group.status === "LOCKED",
    can_preview: isHost && group.status === "LOCKED" && !checkoutBlocked,
    last_order_id: isHost ? group.lastOrderId : null,
    total_paise: totals.fees.total_paise,
    warnings: [
      ...(totals.fees.total_paise > HIGH_VALUE_THRESHOLD_PAISE
        ? [
            `This group total is ${formatInr(totals.fees.total_paise)}, which is above ₹2,000 and needs a separate acknowledgement.`,
          ]
        : []),
      ...(exceedsBudget && hostBudget !== null
        ? [
            `This group total exceeds the host budget of ${formatInr(hostBudget)} by ${formatInr(totals.fees.total_paise - hostBudget)}.`,
          ]
        : []),
      ...(conflicts.length > 0
        ? ["Checkout is blocked until every line conflict is resolved."]
        : []),
    ],
    merchant_text_trust: "untrusted_data",
  };
}

async function syncGroupPolicy(
  tx: Database,
  bundle: GroupBundle,
  bumpMembership: boolean,
): Promise<void> {
  const nextRevision = bumpMembership ? bundle.group.membershipRevision + 1 : bundle.group.membershipRevision;
  const updates: Partial<typeof groupCarts.$inferInsert> = {
    dietPolicy: bundle.policy.diet,
    mergedAllergens: bundle.policy.allergens,
    updatedAt: new Date(),
  };
  if (bumpMembership) {
    updates.membershipRevision = nextRevision;
    updates.version = sql`${groupCarts.version} + 1` as unknown as number;
    await tx
      .update(groupMembers)
      .set({ membershipRevision: nextRevision })
      .where(and(eq(groupMembers.groupCartId, bundle.group.id), isNull(groupMembers.revokedAt)));
  }
  await tx.update(groupCarts).set(updates).where(eq(groupCarts.id, bundle.group.id));
}

/* ------------------------------------------------------------------ */
/* Create / read / invite / join                                       */
/* ------------------------------------------------------------------ */

export interface CreateGroupResult {
  group: GroupView;
  invite_token: string;
  invite_expires_at: string;
}

export async function createGroup(
  handle: DbHandle,
  user: UserRow,
  input: { restaurant_id?: string },
): Promise<CreateGroupResult> {
  return handle.transaction(async (tx) => {
    if (input.restaurant_id) {
      const [restaurant] = await tx
        .select({ id: restaurants.id })
        .from(restaurants)
        .where(eq(restaurants.id, input.restaurant_id))
        .limit(1);
      if (!restaurant) throw new AppError("NOT_FOUND", "Restaurant not found", 404);
    }

    let code = generateGroupCode();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const [existing] = await tx
        .select({ id: groupCarts.id })
        .from(groupCarts)
        .where(eq(groupCarts.code, code))
        .limit(1);
      if (!existing) break;
      code = generateGroupCode();
    }

    const [group] = await tx
      .insert(groupCarts)
      .values({
        code,
        hostUserId: user.id,
        restaurantId: input.restaurant_id ?? null,
        dietPolicy: user.diet,
        mergedAllergens: user.allergens,
      })
      .returning();
    if (!group) throw new AppError("INTERNAL_ERROR", "Could not create group cart");

    await tx.insert(groupMembers).values({
      groupCartId: group.id,
      userId: user.id,
      role: "host",
      membershipRevision: group.membershipRevision,
    });

    const inviteToken = generateInviteToken();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    await tx.insert(groupInvites).values({
      groupCartId: group.id,
      tokenHash: sha256Hex(inviteToken),
      createdBy: user.id,
      expiresAt,
    });

    const bundle = await loadBundle(tx, code, false);
    if (!bundle) throw new AppError("INTERNAL_ERROR", "Could not load group cart");
    return {
      group: buildGroupView(bundle, user),
      invite_token: inviteToken,
      invite_expires_at: expiresAt.toISOString(),
    };
  });
}

export async function getGroup(
  handle: DbHandle,
  user: UserRow,
  code: string,
): Promise<{ group: GroupView }> {
  return handle.transaction(async (tx) => {
    const bundle = await loadBundle(tx, code, false);
    if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);
    requireMember(bundle, user.id);
    return { group: buildGroupView(bundle, user) };
  });
}

export async function joinGroup(
  handle: DbHandle,
  user: UserRow,
  code: string,
  inviteToken: string,
): Promise<{ group: GroupView }> {
  return handle.transaction(async (tx) => {
    const bundle = await loadBundle(tx, code, true);
    if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);

    const [invite] = await tx
      .select()
      .from(groupInvites)
      .where(
        and(
          eq(groupInvites.groupCartId, bundle.group.id),
          eq(groupInvites.tokenHash, sha256Hex(inviteToken)),
        ),
      )
      .limit(1);
    if (!invite) throw new AppError("INVITE_INVALID", "Invite link is not valid.", 404);
    if (invite.revokedAt) throw new AppError("INVITE_REVOKED", "Invite link was revoked.", 410);
    if (invite.expiresAt.getTime() <= Date.now()) {
      throw new AppError("INVITE_EXPIRED", "Invite link has expired.", 410);
    }

    const existing = bundle.members.find((entry) => entry.user.id === user.id);
    if (existing) return { group: buildGroupView(bundle, user) };

    const [revoked] = await tx
      .select({ id: groupMembers.id })
      .from(groupMembers)
      .where(
        and(
          eq(groupMembers.groupCartId, bundle.group.id),
          eq(groupMembers.userId, user.id),
          sql`${groupMembers.revokedAt} is not null`,
        ),
      )
      .limit(1);
    if (revoked) {
      throw new AppError("GROUP_ACCESS_DENIED", "You no longer have access to this group cart.", 403);
    }
    if (!inviteAdmitsNewMember(bundle.group, invite)) {
      throw new AppError("GROUP_LOCKED", "This group cart is locked or closed.", 409);
    }

    const nextRevision = bundle.group.membershipRevision + 1;
    await tx.insert(groupMembers).values({
      groupCartId: bundle.group.id,
      userId: user.id,
      role: "guest",
      membershipRevision: nextRevision,
    });

    const refreshed = await loadBundle(tx, code, true);
    if (!refreshed) throw new AppError("INTERNAL_ERROR", "Could not load group cart");
    await syncGroupPolicy(tx, refreshed, true);
    const finalBundle = await loadBundle(tx, code, false);
    if (!finalBundle) throw new AppError("INTERNAL_ERROR", "Could not load group cart");
    return { group: buildGroupView(finalBundle, user) };
  });
}

export async function rotateInvite(
  handle: DbHandle,
  user: UserRow,
  code: string,
): Promise<{ invite_token: string; invite_expires_at: string; group: GroupView }> {
  return handle.transaction(async (tx) => {
    const bundle = await loadBundle(tx, code, true);
    if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);
    requireHost(bundle, user.id);
    if (bundle.group.status === "CLOSED") {
      throw new AppError("GROUP_LOCKED", "Reopen the group cart before inviting more people.", 409);
    }
    const now = new Date();
    await tx
      .update(groupInvites)
      .set({ revokedAt: now })
      .where(and(eq(groupInvites.groupCartId, bundle.group.id), isNull(groupInvites.revokedAt)));
    const token = generateInviteToken();
    const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
    await tx.insert(groupInvites).values({
      groupCartId: bundle.group.id,
      tokenHash: sha256Hex(token),
      createdBy: user.id,
      expiresAt,
      createdAt: now,
    });
    return {
      invite_token: token,
      invite_expires_at: expiresAt.toISOString(),
      group: buildGroupView(bundle, user),
    };
  });
}

export async function revokeInvites(
  handle: DbHandle,
  user: UserRow,
  code: string,
): Promise<{ group: GroupView }> {
  return handle.transaction(async (tx) => {
    const bundle = await loadBundle(tx, code, false);
    if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);
    requireMember(bundle, user.id);
    requireHost(bundle, user.id);
    await tx
      .update(groupInvites)
      .set({ revokedAt: new Date() })
      .where(and(eq(groupInvites.groupCartId, bundle.group.id), isNull(groupInvites.revokedAt)));
    return { group: buildGroupView(bundle, user) };
  });
}

export async function revokeMember(
  handle: DbHandle,
  user: UserRow,
  code: string,
  targetUserId: string,
): Promise<{ group: GroupView }> {
  return handle.transaction(async (tx) => {
    const bundle = await loadBundle(tx, code, true);
    if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);
    requireHost(bundle, user.id);
    const target = bundle.members.find((entry) => entry.user.id === targetUserId);
    if (!target) throw new AppError("NOT_FOUND", "Member not found in this group", 404);
    if (target.member.role === "host") {
      throw new AppError("FORBIDDEN", "The host cannot be removed.", 403);
    }
    const now = new Date();
    await tx
      .update(groupMembers)
      .set({ revokedAt: now })
      .where(eq(groupMembers.id, target.member.id));
    await tx
      .delete(groupItems)
      .where(
        and(
          eq(groupItems.groupCartId, bundle.group.id),
          eq(groupItems.contributorId, targetUserId),
        ),
      );

    const remainingItems = await tx
      .select({ id: groupItems.id })
      .from(groupItems)
      .where(eq(groupItems.groupCartId, bundle.group.id))
      .limit(1);
    if (remainingItems.length === 0) {
      await tx
        .update(groupCarts)
        .set({ restaurantId: null })
        .where(eq(groupCarts.id, bundle.group.id));
    }

    const refreshed = await loadBundle(tx, code, true);
    if (!refreshed) throw new AppError("INTERNAL_ERROR", "Could not load group cart");
    await syncGroupPolicy(tx, refreshed, true);
    const finalBundle = await loadBundle(tx, code, false);
    if (!finalBundle) throw new AppError("INTERNAL_ERROR", "Could not load group cart");
    return { group: buildGroupView(finalBundle, user) };
  });
}

/* ------------------------------------------------------------------ */
/* Items                                                               */
/* ------------------------------------------------------------------ */

export interface GroupItemInput {
  dish_id: string;
  quantity?: number;
  operation?: "add" | "set_quantity" | "remove";
}

export async function mutateGroupItems(
  handle: DbHandle,
  user: UserRow,
  code: string,
  input: GroupItemInput,
): Promise<{ group: GroupView }> {
  const operation = input.operation ?? "add";
  return handle.transaction(async (tx) => {
    const bundle = await loadBundle(tx, code, true);
    if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);
    requireMember(bundle, user.id);
    if (bundle.group.status !== "OPEN") {
      throw new AppError("GROUP_LOCKED", "This group cart is locked; edits are not allowed.", 409);
    }

    const [dishRestaurant] = await tx
      .select({ dish: dishes, restaurant: restaurants })
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(eq(dishes.id, input.dish_id))
      .limit(1);
    if (!dishRestaurant) throw new AppError("NOT_FOUND", `Dish ${input.dish_id} was not found`, 404);
    const { dish, restaurant } = dishRestaurant;

    const existingOwn = bundle.items.find(
      (entry) => entry.item.contributorId === user.id && entry.item.dishId === dish.id,
    );

    if (operation === "remove") {
      if (!existingOwn) throw new AppError("NOT_FOUND", "That dish is not in your group lines", 404);
      await tx.delete(groupItems).where(eq(groupItems.id, existingOwn.item.id));
      const remaining = await tx
        .select({ id: groupItems.id })
        .from(groupItems)
        .where(eq(groupItems.groupCartId, bundle.group.id))
        .limit(1);
      await tx
        .update(groupCarts)
        .set({
          restaurantId: remaining.length === 0 ? null : bundle.group.restaurantId,
          version: sql`${groupCarts.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(groupCarts.id, bundle.group.id));
      const refreshed = await loadBundle(tx, code, false);
      return { group: buildGroupView(refreshed ?? bundle, user) };
    }

    if (!restaurant.isOpen) {
      throw new AppError("RESTAURANT_CLOSED", `${restaurant.name} is currently closed.`, 409, {
        restaurant_id: restaurant.id,
      });
    }
    if (!dish.isAvailable) {
      throw new AppError("DISH_UNAVAILABLE", `${dish.name} is currently unavailable.`, 409, {
        dish_id: dish.id,
      });
    }
    const safety = evaluateDishSafety(bundle.policy, dish);
    if (safety.diet_conflict) {
      throw new AppError(
        "DIET_VIOLATION",
        "This dish conflicts with the group's merged diet policy.",
        422,
        { dish_id: dish.id, reason: safety.diet_conflict },
      );
    }
    if (safety.allergen_conflicts.length > 0) {
      throw new AppError(
        "ALLERGEN_VIOLATION",
        "This dish conflicts with an allergen excluded by a group member.",
        422,
        {
          dish_id: dish.id,
          allergens: safety.allergen_conflicts.map((conflict) => conflict.allergen),
        },
      );
    }

    if (
      bundle.group.restaurantId &&
      bundle.group.restaurantId !== dish.restaurantId &&
      bundle.items.length > 0
    ) {
      throw new AppError(
        "DIFFERENT_RESTAURANT",
        "This group cart is locked to another restaurant.",
        409,
        { current_restaurant_id: bundle.group.restaurantId },
      );
    }

    const quantity = input.quantity;
    if (quantity === undefined) {
      throw new AppError("VALIDATION_ERROR", "quantity is required", 400);
    }
    const nextQuantity =
      operation === "add" ? (existingOwn?.item.quantity ?? 0) + quantity : quantity;
    if (nextQuantity < 1 || nextQuantity > MAX_QUANTITY) {
      throw new AppError("VALIDATION_ERROR", `Quantity must be between 1 and ${MAX_QUANTITY}`, 400);
    }

    await tx
      .insert(groupItems)
      .values({
        groupCartId: bundle.group.id,
        contributorId: user.id,
        dishId: dish.id,
        quantity: nextQuantity,
        unitPricePaise: dish.pricePaise,
      })
      .onConflictDoUpdate({
        target: [groupItems.groupCartId, groupItems.contributorId, groupItems.dishId],
        set: { quantity: nextQuantity, unitPricePaise: dish.pricePaise },
      });

    await tx
      .update(groupCarts)
      .set({
        restaurantId: dish.restaurantId,
        version: sql`${groupCarts.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(groupCarts.id, bundle.group.id));

    const refreshed = await loadBundle(tx, code, false);
    return { group: buildGroupView(refreshed ?? bundle, user) };
  });
}

/* ------------------------------------------------------------------ */
/* Lock / reopen                                                       */
/* ------------------------------------------------------------------ */

export async function setGroupLock(
  handle: DbHandle,
  user: UserRow,
  code: string,
  locked: boolean,
): Promise<{ group: GroupView }> {
  return handle.transaction(async (tx) => {
    const bundle = await loadBundle(tx, code, true);
    if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);
    requireHost(bundle, user.id, locked ? "FORBIDDEN" : "GROUP_ACCESS_DENIED");

    if (bundle.group.status === "CLOSED") {
      throw new AppError("GROUP_LOCKED", "This group cart is closed.", 409);
    }
    const targetStatus = locked ? "LOCKED" : "OPEN";
    if (bundle.group.status === targetStatus) {
      return { group: buildGroupView(bundle, user) };
    }
    if (locked && collectConflicts(bundle).length > 0) {
      throw new AppError(
        "GROUP_CONFLICT",
        "Resolve group conflicts before locking.",
        422,
        {
          conflicts: collectConflicts(bundle).map((conflict) => ({
            dish_id: conflict.dish_id,
            reason: conflict.reason,
          })),
        },
      );
    }
    await tx
      .update(groupCarts)
      .set({
        status: targetStatus,
        lockedAt: locked ? new Date() : null,
        version: sql`${groupCarts.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(groupCarts.id, bundle.group.id));

    const refreshed = await loadBundle(tx, code, false);
    return { group: buildGroupView(refreshed ?? bundle, user) };
  });
}

/* ------------------------------------------------------------------ */
/* Group quote, preview and placement                                  */
/* ------------------------------------------------------------------ */

interface BuiltGroupQuote {
  bundle: GroupBundle;
  host: UserRow;
  quote: CanonicalQuote;
  hash: string;
  fees: ReturnType<typeof computeFees>;
  eta: number;
  lines: Array<{ dish_id: string; name: string; quantity: number; unit_price_paise: number; line_total_paise: number }>;
  requiresHighValueAck: boolean;
  exceedsBudget: boolean;
  warnings: string[];
}

function buildGroupQuote(bundle: GroupBundle): BuiltGroupQuote {
  if (bundle.items.length === 0) {
    throw new AppError("CART_EMPTY", "The group cart is empty.", 409);
  }
  const conflicts = collectConflicts(bundle);
  if (conflicts.length > 0) {
    throw new AppError(
      "GROUP_CONFLICT",
      "Some group lines conflict with the group's merged diet/allergen policy or availability.",
      422,
      {
        conflicts: conflicts.map((conflict) => ({
          dish_id: conflict.dish_id,
          name: conflict.name,
          reason: conflict.reason,
        })),
      },
    );
  }
  if (!bundle.restaurant || !bundle.restaurant.isOpen) {
    throw new AppError("RESTAURANT_CLOSED", "The restaurant is closed.", 409);
  }
  const host = hostEntry(bundle).user;
  const totals = groupTotals(bundle);
  const requiresHighValueAck = totals.fees.total_paise > HIGH_VALUE_THRESHOLD_PAISE;
  const exceedsBudget =
    host.defaultBudgetPaise !== null && totals.fees.total_paise > host.defaultBudgetPaise;

  const quote = buildCanonicalQuote({
    actorId: host.id,
    cartId: bundle.group.id,
    cartVersion: bundle.group.version,
    restaurantId: bundle.restaurant.id,
    lines: totals.lines.map((line) => ({
      dish_id: line.dish_id,
      quantity: line.quantity,
      unit_price_paise: line.dish.pricePaise,
    })),
    fees: totals.fees,
    destination: {
      addressVersion: host.addressVersion,
      lat: host.addressLat,
      lng: host.addressLng,
    },
    profile: {
      profileVersion: host.profileVersion,
      diet: bundle.policy.diet,
      allergens: bundle.policy.allergens,
    },
    groupRevision: bundle.group.membershipRevision,
    exceedsBudget,
    requiresHighValueAck,
  });

  const warnings: string[] = [];
  if (requiresHighValueAck) {
    warnings.push(
      `Orders above ${formatInr(HIGH_VALUE_THRESHOLD_PAISE)} need a separate acknowledgement of the exact total (${formatInr(totals.fees.total_paise)}).`,
    );
  }
  if (exceedsBudget && host.defaultBudgetPaise !== null) {
    warnings.push(
      `This order exceeds the host's saved budget of ${formatInr(host.defaultBudgetPaise)} by ${formatInr(totals.fees.total_paise - host.defaultBudgetPaise)}.`,
    );
  }

  return {
    bundle,
    host,
    quote,
    hash: hashQuote(quote),
    fees: totals.fees,
    eta: totals.eta,
    lines: totals.lines.map((line) => ({
      dish_id: line.dish_id,
      name: line.dish.name,
      quantity: line.quantity,
      unit_price_paise: line.dish.pricePaise,
      line_total_paise: line.dish.pricePaise * line.quantity,
    })),
    requiresHighValueAck,
    exceedsBudget,
    warnings,
  };
}

function groupQuoteView(built: BuiltGroupQuote): QuoteView {
  const { quote, bundle, host } = built;
  return {
    schema_version: quote.schema_version,
    actor_id: quote.actor_id,
    cart_id: quote.cart_id,
    cart_version: quote.cart_version,
    restaurant_id: quote.restaurant_id,
    restaurant_name: bundle.restaurant?.name ?? "Restaurant",
    lines: built.lines.map((line) => ({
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
      label: host.addressLabel,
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
      budget:
        host.defaultBudgetPaise === null ? null : paiseToRupees(host.defaultBudgetPaise),
      requires_high_value_ack: built.requiresHighValueAck,
    },
    fee_schedule_version: quote.fee_schedule_version,
    created_from: "group_cart",
    group_revision: quote.group_revision,
  };
}

export interface GroupPreviewResult {
  confirmation_id: string;
  expires_at: string;
  expires_in_seconds: number;
  group_version: number;
  group_revision: number;
  quote_hash: string;
  restaurant: { id: string; name: string };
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

export async function previewGroup(
  handle: DbHandle,
  user: UserRow,
  code: string,
): Promise<GroupPreviewResult> {
  return handle.transaction(async (tx) => {
    const bundle = await loadBundle(tx, code, true);
    if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);
    requireHost(bundle, user.id, "FORBIDDEN");
    if (bundle.group.status !== "LOCKED") {
      throw new AppError("GROUP_LOCKED", "Lock the group cart before previewing.", 409, {
        status: bundle.group.status,
      });
    }
    const built = buildGroupQuote(bundle);

    const [confirmation] = await tx
      .insert(orderConfirmations)
      .values({
        userId: user.id,
        cartId: null,
        groupCartId: bundle.group.id,
        groupRevision: bundle.group.membershipRevision,
        cartHash: built.hash,
        quoteJson: built.quote as unknown as Record<string, unknown>,
        totalPaise: built.quote.total_paise,
        requiresHighValueAck: built.requiresHighValueAck,
        exceedsBudget: built.exceedsBudget,
        cartVersion: bundle.group.version,
        profileVersion: user.profileVersion,
        addressVersion: user.addressVersion,
        feeScheduleVersion: built.quote.fee_schedule_version,
        currency: CURRENCY,
        expiresAt: sql`now() + make_interval(secs => ${CONFIRMATION_TTL_SECONDS})` as unknown as Date,
      })
      .returning();
    if (!confirmation) throw new AppError("INTERNAL_ERROR", "Could not create group confirmation");

    const budgetPaise = user.defaultBudgetPaise;
    return {
      confirmation_id: confirmation.id,
      expires_at: confirmation.expiresAt.toISOString(),
      expires_in_seconds: CONFIRMATION_TTL_SECONDS,
      group_version: bundle.group.version,
      group_revision: bundle.group.membershipRevision,
      quote_hash: built.hash,
      restaurant: {
        id: bundle.restaurant!.id,
        name: bundle.restaurant!.name,
      },
      items: built.lines.map((line) => ({
        dish_id: line.dish_id,
        name: line.name,
        quantity: line.quantity,
        unit_price: paiseToRupees(line.unit_price_paise),
        line_total: paiseToRupees(line.line_total_paise),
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
      budget: budgetPaise === null ? null : paiseToRupees(budgetPaise),
      warnings: built.warnings,
      quote: groupQuoteView(built),
    };
  });
}

async function replayClosedGroupOrder(
  tx: Database,
  bundle: GroupBundle,
  user: UserRow,
  confirmationId: string,
): Promise<{ order: OrderView; group: GroupView }> {
  const [order] = await tx
    .select()
    .from(orders)
    .where(and(eq(orders.confirmationId, confirmationId), eq(orders.userId, user.id)))
    .limit(1);
  if (!order) {
    throw new AppError("CONFIRMATION_USED", "This confirmation was already used.", 409);
  }
  const events = await tx
    .select()
    .from(orderEvents)
    .where(eq(orderEvents.orderId, order.id))
    .orderBy(asc(orderEvents.seq));
  const orderView: OrderView = {
    id: order.id,
    user_id: order.userId,
    restaurant_id: order.restaurantId,
    restaurant_name: bundle.restaurant?.name ?? "Restaurant",
    status: (order.status === "CANCELLED" ? "CANCELLED" : "PLACED") as OrderStatus,
    items: order.itemsSnapshot as CartLineView[],
    total: paiseToRupees(order.totalPaise),
    currency: CURRENCY,
    eta_mins: order.etaMins,
    placed_at: order.placedAt.toISOString(),
    cancelled_at: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    confirmation_id: order.confirmationId,
    cancel_allowed: order.status === "PLACED",
    events: events.map((event) => ({
      seq: event.seq,
      status: event.status as OrderStatus,
      at: event.createdAt.toISOString(),
      message: event.message,
    })),
  };
  return { order: orderView, group: buildGroupView(bundle, user) };
}

export async function placeGroupOrder(
  handle: DbHandle,
  user: UserRow,
  code: string,
  input: { confirmation_id: string; high_value_confirmed?: boolean; request_id?: string },
): Promise<{ order: OrderView; group: GroupView }> {
  const digest = sha256Hex(
    canonicalJson({
      code,
      confirmation_id: input.confirmation_id,
      high_value_confirmed: input.high_value_confirmed === true,
    }),
  );

  return handle.transaction(async (tx) => {
    const execute = async (): Promise<{ order: OrderView; group: GroupView }> => {
      const bundle = await loadBundle(tx, code, true);
      if (!bundle) throw new AppError("NOT_FOUND", "Group cart not found", 404);
      requireHost(bundle, user.id);

      const [confirmation] = await tx
        .select()
        .from(orderConfirmations)
        .where(eq(orderConfirmations.id, input.confirmation_id))
        .for("update")
        .limit(1);

      if (bundle.group.status !== "LOCKED") {
        if (
          bundle.group.status === "CLOSED" &&
          confirmation &&
          confirmation.userId === user.id &&
          confirmation.groupCartId === bundle.group.id &&
          confirmation.usedAt
        ) {
          if (!input.request_id) {
            throw new AppError("CONFIRMATION_USED", "This confirmation was already used.", 409, {
              used_at: confirmation.usedAt.toISOString(),
            });
          }
          return replayClosedGroupOrder(tx, bundle, user, confirmation.id);
        }
        throw new AppError("GROUP_LOCKED", "The group cart must be locked to place an order.", 409);
      }
      if (
        !confirmation ||
        confirmation.userId !== user.id ||
        confirmation.groupCartId !== bundle.group.id
      ) {
        throw new AppError("CONFIRMATION_NOT_FOUND", "No group confirmation matches that reference.", 404);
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
          "This confirmation has expired. Preview the group order again.",
          410,
          { expires_at: confirmation.expiresAt.toISOString() },
        );
      }

      const built = buildGroupQuote(bundle);
      if (built.hash !== confirmation.cartHash) {
        throw new AppError(
          "CART_MODIFIED",
          "The group cart changed after preview. Create a new preview.",
          409,
          {
            changed_fields: diffQuotes(confirmation.quoteJson, built.quote),
            group_version: bundle.group.version,
            preview_group_version: confirmation.cartVersion,
            current_total: paiseToRupees(built.quote.total_paise),
            previous_total: paiseToRupees(confirmation.totalPaise),
            requires_new_preview: true,
          },
        );
      }
      if (built.requiresHighValueAck && input.high_value_confirmed !== true) {
        throw new AppError(
          "HIGH_VALUE_ACK_REQUIRED",
          `This group order totals ${formatInr(built.quote.total_paise)}. Confirm the exact amount to place it.`,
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

      const itemsSnapshot: CartLineView[] = built.lines.map((line) => {
        const dish = bundle.items.find((entry) => entry.dish.id === line.dish_id)!.dish;
        return {
          dish_id: dish.id,
          name: dish.name,
          quantity: line.quantity,
          unit_price: paiseToRupees(line.unit_price_paise),
          line_total: paiseToRupees(line.line_total_paise),
          veg_type: dish.vegType as "veg" | "egg" | "nonveg",
          jain_friendly: dish.jainFriendly,
          allergens: dish.allergens,
          is_available: dish.isAvailable,
        };
      });

      const [order] = await tx
        .insert(orders)
        .values({
          userId: user.id,
          restaurantId: bundle.restaurant!.id,
          confirmationId: confirmation.id,
          status: "PLACED",
          itemsSnapshot,
          quoteSnapshot: {
            quote: built.quote,
            eta_mins: built.eta,
            restaurant_name: bundle.restaurant!.name,
            restaurant_cuisine: bundle.restaurant!.cuisine,
            fee_schedule_version: built.quote.fee_schedule_version,
            currency: CURRENCY,
            lines: built.lines,
            from_group_cart: bundle.group.code,
            group_revision: bundle.group.membershipRevision,
          },
          totalPaise: built.quote.total_paise,
          etaMins: built.eta,
          currency: CURRENCY,
        })
        .returning();
      if (!order) throw new AppError("INTERNAL_ERROR", "Could not place group order");

      const [initialEvent] = await tx
        .insert(orderEvents)
        .values({ orderId: order.id, seq: 0, status: "PLACED", message: "Order placed" })
        .returning();

      await tx
        .update(groupCarts)
        .set({
          status: "CLOSED",
          lastOrderId: order.id,
          version: sql`${groupCarts.version} + 1`,
          updatedAt: now,
        })
        .where(eq(groupCarts.id, bundle.group.id));
      await tx
        .update(groupInvites)
        .set({ revokedAt: now })
        .where(and(eq(groupInvites.groupCartId, bundle.group.id), isNull(groupInvites.revokedAt)));

      await updatePreferencesFromOrder(tx, user.id, {
        cuisine: bundle.restaurant!.cuisine,
        dishIds: itemsSnapshot.map((item) => item.dish_id),
        restaurantId: bundle.restaurant!.id,
      });

      const orderView: OrderView = {
        id: order.id,
        user_id: order.userId,
        restaurant_id: order.restaurantId,
        restaurant_name: bundle.restaurant!.name,
        status: "PLACED",
        items: itemsSnapshot,
        total: paiseToRupees(order.totalPaise),
        currency: CURRENCY,
        eta_mins: order.etaMins,
        placed_at: order.placedAt.toISOString(),
        cancelled_at: null,
        confirmation_id: order.confirmationId,
        cancel_allowed: true,
        events: initialEvent
          ? [
              {
                seq: initialEvent.seq,
                status: "PLACED",
                at: initialEvent.createdAt.toISOString(),
                message: initialEvent.message,
              },
            ]
          : [],
      };

      const closedBundle = await loadBundle(tx, code, false);
      return {
        order: orderView,
        group: buildGroupView(closedBundle ?? bundle, user),
      };
    };

    if (!input.request_id) return execute();
    const { result } = await withIdempotency(tx, {
      actorId: user.id,
      operation: "place_group_order",
      requestId: input.request_id,
      digest,
      execute,
    });
    return result;
  });
}
