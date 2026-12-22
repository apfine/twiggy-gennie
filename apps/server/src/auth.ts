import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  AppError,
  CITY_COORDS,
  EVAL_TOKEN_TTL_HOURS,
  paiseToRupees,
  rupeesToPaise,
  type City,
  type Diet,
  type EvalTokenRequest,
  type LoginRequest,
  type ProfilePatch,
  type SignupRequest,
} from "@twiggy/contracts";
import type { DbHandle, Database } from "@twiggy/db";
import { users } from "@twiggy/db";
import { canonicalizeAllergenList } from "@twiggy/policy";
import type { AppConfig } from "./config.js";

export type UserRow = typeof users.$inferSelect;

export function hashApiToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateApiToken(): string {
  return `tg_${randomBytes(32).toString("base64url")}`;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  try {
    const derived = scryptSync(password, Buffer.from(saltHex, "hex"), 64);
    const expected = Buffer.from(hashHex, "hex");
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export interface PublicProfile {
  id: string;
  email: string | null;
  city: City;
  diet: Diet;
  allergens: string[];
  budget: number | null;
  address: {
    label: string;
    lat: number;
    lng: number;
    version: number;
  };
  preferences: Record<string, unknown>;
  profile_version: number;
  is_eval_user: boolean;
  created_at: string;
}

export function profileFromUser(user: UserRow): PublicProfile {
  return {
    id: user.id,
    email: user.email,
    city: user.city as City,
    diet: user.diet as Diet,
    allergens: user.allergens,
    budget: user.defaultBudgetPaise === null ? null : paiseToRupees(user.defaultBudgetPaise),
    address: {
      label: user.addressLabel,
      lat: user.addressLat,
      lng: user.addressLng,
      version: user.addressVersion,
    },
    preferences: user.preferences ?? {},
    profile_version: user.profileVersion,
    is_eval_user: user.isEvalUser,
    created_at: user.createdAt.toISOString(),
  };
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function signup(
  handle: DbHandle,
  config: AppConfig,
  input: SignupRequest,
): Promise<{ token: string; profile: PublicProfile }> {
  const email = normalizeEmail(input.email);
  const token = generateApiToken();
  const coords = CITY_COORDS[input.city];
  const tokenExpires = new Date(Date.now() + config.tokenTtlHours * 3600_000);

  try {
    const [created] = await handle.db
      .insert(users)
      .values({
        email,
        passwordHash: hashPassword(input.password),
        apiTokenHash: hashApiToken(token),
        city: input.city,
        addressLabel: `${input.city} (profile default)`,
        addressLat: coords.lat,
        addressLng: coords.lng,
        diet: input.diet,
        allergens: canonicalizeAllergenList(input.allergens),
        defaultBudgetPaise: input.budget === undefined ? null : rupeesToPaise(input.budget),
        isEvalUser: false,
        tokenExpiresAt: tokenExpires,
      })
      .returning();
    if (!created) throw new AppError("INTERNAL_ERROR", "Could not create account");
    return { token, profile: profileFromUser(created) };
  } catch (error) {
    if (error instanceof AppError) throw error;
    const cause = (error as { cause?: { code?: string; message?: string; detail?: string } })?.cause;
    const pgCode = cause?.code ?? (error as { code?: string })?.code;
    const message = [
      error instanceof Error ? error.message : "",
      cause?.message ?? "",
      cause?.detail ?? "",
    ].join(" ");
    if (pgCode === "23505" || /duplicate key|unique/i.test(message)) {
      throw new AppError("VALIDATION_ERROR", "An account with this email already exists", 409);
    }
    throw error;
  }
}

export async function login(
  handle: DbHandle,
  config: AppConfig,
  input: LoginRequest,
): Promise<{ token: string; profile: PublicProfile }> {
  const email = normalizeEmail(input.email);
  const [user] = await handle.db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!user || !verifyPassword(input.password, user.passwordHash)) {
    throw new AppError("INVALID_TOKEN", "Invalid email or password", 401);
  }
  const token = generateApiToken();
  const tokenExpires = new Date(Date.now() + config.tokenTtlHours * 3600_000);
  const [updated] = await handle.db
    .update(users)
    .set({ apiTokenHash: hashApiToken(token), tokenExpiresAt: tokenExpires })
    .where(eq(users.id, user.id))
    .returning();
  if (!updated) throw new AppError("INTERNAL_ERROR", "Could not issue session");
  return { token, profile: profileFromUser(updated) };
}

export async function issueEvalToken(
  handle: DbHandle,
  config: AppConfig,
  input: EvalTokenRequest,
): Promise<{ token: string; user_id: string; expires_at: string; profile: PublicProfile }> {
  const token = generateApiToken();
  const coords = CITY_COORDS[input.city];
  const ttlHours = config.evalTokenTtlHours || EVAL_TOKEN_TTL_HOURS;
  const expiresAt = new Date(Date.now() + ttlHours * 3600_000);
  const [created] = await handle.db
    .insert(users)
    .values({
      email: null,
      passwordHash: null,
      apiTokenHash: hashApiToken(token),
      city: input.city,
      addressLabel:
        (input.name ?? "Eval user") + ` · ${input.city}` + " (isolated)",
      addressLat: coords.lat,
      addressLng: coords.lng,
      diet: input.diet,
      allergens: canonicalizeAllergenList(input.allergens),
      defaultBudgetPaise: input.budget === undefined ? null : rupeesToPaise(input.budget),
      isEvalUser: true,
      tokenExpiresAt: expiresAt,
    })
    .returning();
  if (!created) throw new AppError("INTERNAL_ERROR", "Could not provision eval user");
  return {
    token,
    user_id: created.id,
    expires_at: expiresAt.toISOString(),
    profile: profileFromUser(created),
  };
}

export async function resolveUser(handle: DbHandle, rawToken: string): Promise<UserRow> {
  if (!rawToken || !rawToken.startsWith("tg_") || rawToken.length < 24) {
    throw new AppError("INVALID_TOKEN", "Invalid bearer token", 401);
  }
  const [user] = await handle.db
    .select()
    .from(users)
    .where(eq(users.apiTokenHash, hashApiToken(rawToken)))
    .limit(1);
  if (!user) throw new AppError("INVALID_TOKEN", "Invalid or revoked bearer token", 401);
  if (user.tokenExpiresAt && user.tokenExpiresAt.getTime() <= Date.now()) {
    throw new AppError("INVALID_TOKEN", "Bearer token has expired", 401);
  }
  return user;
}

export async function patchProfile(
  handle: DbHandle,
  userId: string,
  patch: ProfilePatch,
): Promise<PublicProfile> {
  return handle.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1);
    if (!current) throw new AppError("NOT_FOUND", "User not found", 404);

    const updates: Partial<typeof users.$inferInsert> = {};
    let profileChanged = false;
    let addressChanged = false;
    const coords = patch.city ? CITY_COORDS[patch.city] : null;

    if (patch.diet !== undefined && patch.diet !== current.diet) {
      updates.diet = patch.diet;
      profileChanged = true;
    }
    if (patch.allergens !== undefined) {
      const next = canonicalizeAllergenList(patch.allergens);
      const previous = [...current.allergens].sort();
      if (JSON.stringify(next) !== JSON.stringify(previous)) {
        updates.allergens = next;
        profileChanged = true;
      }
    }
    if (patch.budget !== undefined) {
      const next = patch.budget === null ? null : rupeesToPaise(patch.budget);
      if (next !== current.defaultBudgetPaise) {
        updates.defaultBudgetPaise = next;
        profileChanged = true;
      }
    }
    if (patch.city !== undefined && patch.city !== current.city) {
      updates.city = patch.city;
      if (coords && patch.address_lat === undefined && patch.address_lng === undefined) {
        updates.addressLat = coords.lat;
        updates.addressLng = coords.lng;
        updates.addressLabel = `${patch.city} (profile default)`;
      }
      addressChanged = true;
    }
    if (patch.address_lat !== undefined && patch.address_lat !== current.addressLat) {
      updates.addressLat = patch.address_lat;
      addressChanged = true;
    }
    if (patch.address_lng !== undefined && patch.address_lng !== current.addressLng) {
      updates.addressLng = patch.address_lng;
      addressChanged = true;
    }
    if (patch.address_label !== undefined && patch.address_label !== current.addressLabel) {
      updates.addressLabel = patch.address_label;
      addressChanged = true;
    }
    if (Object.keys(updates).length === 0) return profileFromUser(current);
    if (profileChanged) updates.profileVersion = current.profileVersion + 1;
    if (addressChanged) updates.addressVersion = current.addressVersion + 1;

    const [updated] = await tx
      .update(users)
      .set(updates)
      .where(eq(users.id, userId))
      .returning();
    if (!updated) throw new AppError("INTERNAL_ERROR", "Could not update profile");
    return profileFromUser(updated);
  });
}

/** G2 preference memory, derived only from the user's own placed orders. */
export async function updatePreferencesFromOrder(
  tx: Database,
  userId: string,
  details: { cuisine: string; dishIds: string[]; restaurantId: string },
): Promise<void> {
  const [row] = await tx
    .select({ preferences: users.preferences })
    .from(users)
    .where(eq(users.id, userId))
    .for("update")
    .limit(1);
  if (!row) return;
  const previous = row.preferences ?? {};
  const previousCount =
    typeof previous.orders_count === "number" ? previous.orders_count : 0;
  const preferences = {
    ...previous,
    favorite_cuisine: details.cuisine,
    favorite_dish_id: details.dishIds[0] ?? null,
    last_restaurant_id: details.restaurantId,
    orders_count: previousCount + 1,
    last_order_at: new Date().toISOString(),
  };
  await tx.update(users).set({ preferences }).where(eq(users.id, userId));
}
