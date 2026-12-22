import { strict as assert } from "node:assert";
import test from "node:test";
import { eq, sql } from "drizzle-orm";
import {
  dishes,
  groupInvites,
  orders,
  orderConfirmations,
} from "../packages/db/src/index.js";
import {
  insertFixtureDish,
  insertFixtureRestaurant,
  sleep,
  startTestServer,
  type TestServer,
  type ToolResult,
} from "./helpers.js";
import { sha256Hex } from "@twiggy/policy";

const FAST_ENV = { RATE_EVAL_TOKEN_MAX: "5000", RATE_AUTH_MAX: "5000" };

function expectToolError(result: ToolResult, code: string, status?: number): Record<string, any> {
  assert.equal(result.isError, true, `expected isError for ${code}, got ${JSON.stringify(result.data)}`);
  assert.equal(typeof result.data, "object", `expected structured JSON error, got ${JSON.stringify(result.data)}`);
  assert.equal(result.data.ok, false);
  assert.equal(result.data.error.code, code, JSON.stringify(result.data.error));
  if (status !== undefined) assert.equal(result.data.error.status, status);
  return result.data.error;
}

function expectRestError(json: any, code: string, status?: number): Record<string, any> {
  assert.equal(json.ok, false, `expected ok=false for ${code}, got ${JSON.stringify(json)}`);
  assert.equal(typeof json.error, "object", `expected structured JSON error, got ${JSON.stringify(json.error)}`);
  assert.equal(json.error.code, code, JSON.stringify(json.error));
  if (status !== undefined) assert.equal(json.error.status, status);
  return json.error;
}

async function newUser(
  server: TestServer,
  body: Record<string, unknown>,
): Promise<{ token: string; userId: string; json: any }> {
  const issued = await server.evalToken(body);
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  return { token: issued.token, userId: issued.json.user_id, json: issued.json };
}

async function scalar(
  server: TestServer,
  query: ReturnType<typeof sql>,
): Promise<number> {
  const result = (await server.handle.db.execute(query)) as unknown as {
    rows?: Array<Record<string, unknown>>;
  };
  const row = result.rows?.[0] ?? {};
  return Number(Object.values(row)[0] ?? 0);
}

async function inviteRows(
  server: TestServer,
  code: string,
): Promise<Array<{ revoked_at: string | null; expires_at: string }>> {
  const result = await server.handle.db.execute(sql`
    select gi.revoked_at, gi.expires_at from group_invites gi
    join group_carts gc on gc.id = gi.group_cart_id
    where gc.code = ${code}
  `);
  return (result as unknown as { rows?: Array<{ revoked_at: string | null; expires_at: string }> }).rows ?? [];
}

test("group carts: create, invite, join, items, lock, preview, place", async (t) => {
  const server = await startTestServer({ env: FAST_ENV });
  t.after(() => server.close());

  // R950: distance-0 Bengaluru kitchen
  await insertFixtureRestaurant(server, {
    id: "R950",
    name: "Group Test Kitchen 950",
    city: "Bengaluru",
    cuisine: "North Indian",
    lat: 12.9716,
    lng: 77.5946,
  });
  // D9501: ₹300, veg, jain-friendly, no allergens
  await insertFixtureDish(server, {
    id: "D9501",
    restaurant_id: "R950",
    name: "Jain Dal",
    price_rupees: 300,
    allergens: [],
    jain_friendly: true,
  });
  // D9502: ₹250, veg, not jain-friendly, no allergens
  await insertFixtureDish(server, {
    id: "D9502",
    restaurant_id: "R950",
    name: "Veg Pulao",
    price_rupees: 250,
    allergens: [],
    jain_friendly: false,
  });
  // D9503: ₹200, nonveg, no allergens
  await insertFixtureDish(server, {
    id: "D9503",
    restaurant_id: "R950",
    name: "Chicken Curry",
    price_rupees: 200,
    veg_type: "nonveg",
  });
  // D9504: ₹150, veg, no allergens
  await insertFixtureDish(server, {
    id: "D9504",
    restaurant_id: "R950",
    name: "Plain Rice",
    price_rupees: 150,
    allergens: [],
  });
  // D9505: ₹1900, veg, no allergens (for high-value tests)
  await insertFixtureDish(server, {
    id: "D9505",
    restaurant_id: "R950",
    name: "Premium Thali",
    price_rupees: 1900,
    allergens: [],
  });
  // D9506: ₹1876.19, exact boundary dish
  await insertFixtureDish(server, {
    id: "D9506",
    restaurant_id: "R950",
    name: "Exact Boundary Thali",
    price_paise: 187619,
    allergens: [],
  });

  /* ======================== SUBTEST A ======================== */
  await t.test("A1: create group, join via invite, add items, lock, preview, place", async () => {
    const host = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru", name: "Group Host A" });
    const guest = await newUser(server, { diet: "jain", allergens: ["peanut"], city: "Bengaluru" });
    const outsider = await newUser(server, { diet: "veg", allergens: [], city: "Delhi" });

    // Host creates group with restaurant
    const created = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R950" },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(created.json.ok, true);
    const code = created.json.group.code;
    const inviteToken = created.json.invite_token;
    assert.match(code, /^[A-Z0-9]{4,12}$/);
    assert.match(inviteToken, /^grp_/);

    // Host can read group
    const hostView = await server.json(`/api/group-carts/${code}`, { token: host.token });
    assert.equal(hostView.status, 200);
    assert.equal(hostView.json.group.is_host, true);
    assert.equal(hostView.json.group.status, "OPEN");
    assert.equal(hostView.json.group.member_count, 1);
    assert.equal(hostView.json.group.diet_policy, "veg");
    assert.deepEqual(hostView.json.group.merged_allergens, []);
    assert.equal(hostView.json.group.members[0].is_you, true);
    assert.equal(hostView.json.group.members[0].user_id, host.userId);
    assert.equal(hostView.json.group.can_edit, true);
    assert.equal(hostView.json.group.can_lock, true);
    assert.equal(hostView.json.group.can_preview, false);
    assert.equal(hostView.json.group.version, 0);
    assert.equal(hostView.json.group.membership_revision, 1);

    // Guest joins via invite token
    const joined = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest.token,
      body: { code, invite_token: inviteToken },
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.json));
    assert.equal(joined.json.ok, true);
    assert.equal(joined.json.group.member_count, 2);
    // Merged policy: strictest(veg, jain) = jain, allergens ["peanut"]
    assert.equal(joined.json.group.diet_policy, "jain");
    assert.deepEqual(joined.json.group.merged_allergens, ["peanut"]);
    // Guest sees own user_id but not host's (host sees both)
    const guestView = await server.json(`/api/group-carts/${code}`, { token: guest.token });
    const guestMember = guestView.json.group.members.find((m: any) => m.is_you);
    assert.equal(guestMember.user_id, guest.userId);
    const hostMemberInGuestView = guestView.json.group.members.find((m: any) => m.role === "host");
    assert.ok(!hostMemberInGuestView.user_id, "guest should not see host user_id");

    // Host adds D9501 (jain-safe) qty 1
    const hostAdd1 = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    assert.equal(hostAdd1.status, 200);
    assert.equal(hostAdd1.json.group.items.length, 1);
    assert.equal(hostAdd1.json.group.subtotal, 300);

    // Guest adds D9501 (aggregate with host) qty 1
    const guestAdd1 = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: guest.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    assert.equal(guestAdd1.status, 200);
    assert.equal(guestAdd1.json.group.items.length, 2);
    assert.equal(guestAdd1.json.group.subtotal, 600);
    const guestItem = guestAdd1.json.group.items.find((item: { mine: boolean }) => item.mine);
    assert.ok(guestItem);
    assert.equal(guestItem.contributor_label, "You");
    assert.equal(guestItem.quantity, 1);
    const hostItem = guestAdd1.json.group.items.find((item: { contributor_label: string }) => item.contributor_label === "Host");
    assert.ok(hostItem);
    assert.equal(hostItem.quantity, 1);

    // Guest tries D9502 (not jain-friendly) → DIET_VIOLATION
    const badDiet = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: guest.token,
      body: { dish_id: "D9502", quantity: 1 },
    });
    assert.equal(badDiet.status, 422);
    expectRestError(badDiet.json, "DIET_VIOLATION", 422);
    // Cart unchanged
    const afterBadDiet = await server.json(`/api/group-carts/${code}`, { token: guest.token });
    assert.equal(afterBadDiet.json.group.subtotal, 600);

    // Host tries D9503 (nonveg) → DIET_VIOLATION (policy is jain)
    const badDiet2 = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9503", quantity: 1 },
    });
    expectRestError(badDiet2.json, "DIET_VIOLATION", 422);

    // Host adds D9504 (safe) qty 1
    const hostAdd4 = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9504", quantity: 1 },
    });
    assert.equal(hostAdd4.status, 200);
    assert.equal(hostAdd4.json.group.subtotal, 750);
    // Expected: D9501×2 (600) + D9504×1 (150) = 750
    // Tax: round(75000/20)=3750 paise = ₹37.50
    // Delivery: ₹25, Platform: ₹5
    // Total: 750 + 37.5 + 25 + 5 = 817.5
    assert.equal(hostAdd4.json.group.total, 817.5);
    assert.equal(hostAdd4.json.group.tax, 37.5);
    assert.equal(hostAdd4.json.group.delivery_fee, 25);
    assert.equal(hostAdd4.json.group.platform_fee, 5);
    assert.equal(hostAdd4.json.group.eta_mins, 16); // max prep 12 + travel 4

    // Host locks the group
    const locked = await server.json(`/api/group-carts/${code}/lock`, {
      method: "POST",
      token: host.token,
    });
    assert.equal(locked.status, 200);
    assert.equal(locked.json.group.status, "LOCKED");
    assert.equal(locked.json.group.can_edit, false);
    assert.equal(locked.json.group.can_lock, false);
    assert.equal(locked.json.group.can_preview, true);
    assert.equal(locked.json.group.version, 5); // initial 0 + join + 3 items + lock

    // Preview (host only)
    const preview = await server.json(`/api/group-carts/${code}/preview`, {
      method: "POST",
      token: host.token,
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    assert.equal(preview.json.ok, true);
    const confirmationId = preview.json.confirmation_id;
    assert.match(confirmationId, /^[0-9a-f-]{36}$/i);
    assert.equal(preview.json.expires_in_seconds, 300);
    assert.equal(preview.json.total, 817.5);
    assert.equal(preview.json.total_paise, 81750);
    assert.equal(preview.json.requires_high_value_ack, false);
    assert.equal(preview.json.exceeds_budget, false);
    assert.deepEqual(preview.json.warnings, []);
    assert.equal(preview.json.group_version, 5);
    assert.equal(preview.json.group_revision, 2); // create starts at 1, one join bumps it
    assert.match(preview.json.quote_hash, /^[0-9a-f]{64}$/);
    // Quote shape
    assert.equal(preview.json.quote.schema_version, "quote.v1");
    assert.equal(preview.json.quote.created_from, "group_cart");
    assert.equal(preview.json.quote.group_revision, 2);
    assert.equal(preview.json.quote.profile.diet, "jain");
    assert.deepEqual(preview.json.quote.profile.allergens, ["peanut"]);
    assert.equal(preview.json.quote.profile.profile_version, 1);

    // Guest cannot preview
    const guestPreview = await server.json(`/api/group-carts/${code}/preview`, {
      method: "POST",
      token: guest.token,
    });
    expectRestError(guestPreview.json, "FORBIDDEN", 403);

    // Place order (host)
    const placed = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: confirmationId },
    });
    assert.equal(placed.status, 200, JSON.stringify(placed.json));
    assert.equal(placed.json.ok, true);
    const orderId = placed.json.order.id;
    assert.match(orderId, /^[0-9a-f-]{36}$/i);
    assert.equal(placed.json.order.user_id, host.userId);
    assert.equal(placed.json.order.restaurant_id, "R950");
    assert.equal(placed.json.order.restaurant_name, "Group Test Kitchen 950");
    assert.equal(placed.json.order.total, 817.5);
    assert.equal(placed.json.order.status, "PLACED");
    assert.equal(placed.json.order.confirmation_id, confirmationId);
    assert.equal(placed.json.order.events.length, 1);
    assert.equal(placed.json.order.events[0].seq, 0);
    assert.equal(placed.json.order.events[0].status, "PLACED");
    assert.deepEqual(
      placed.json.order.items.map((i: any) => [i.dish_id, i.quantity, i.unit_price]),
      [["D9501", 2, 300], ["D9504", 1, 150]],
    );

    // Group status CLOSED
    const closedGroup = await server.json(`/api/group-carts/${code}`, { token: host.token });
    assert.equal(closedGroup.json.group.status, "CLOSED");
    assert.equal(closedGroup.json.group.last_order_id, orderId);
    assert.equal(closedGroup.json.group.can_edit, false);
    assert.equal(closedGroup.json.group.can_lock, false);
    assert.equal(closedGroup.json.group.can_reopen, false);
    assert.equal(closedGroup.json.group.can_preview, false);

    // Guest sees group as CLOSED but no last_order_id
    const guestClosed = await server.json(`/api/group-carts/${code}`, { token: guest.token });
    assert.equal(guestClosed.json.group.status, "CLOSED");
    assert.equal(guestClosed.json.group.last_order_id, null);
    assert.equal(guestClosed.json.group.can_preview, false);

    // Host /api/orders has the order
    const hostOrders = await server.json("/api/orders", { token: host.token });
    assert.equal(hostOrders.json.orders.length, 1);
    assert.equal(hostOrders.json.orders[0].id, orderId);
    assert.equal(hostOrders.json.orders[0].total, 817.5);

    // Guest /api/orders has 0
    const guestOrders = await server.json("/api/orders", { token: guest.token });
    assert.equal(guestOrders.json.orders.length, 0);

    // Idempotent replay
    const replay = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: confirmationId, request_id: "group-place-req-1" },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.order.id, orderId);

    // Reuse confirmation without request_id → CONFIRMATION_USED
    const reuse = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: confirmationId },
    });
    expectRestError(reuse.json, "CONFIRMATION_USED", 409);
  });

  /* ======================== A2: invite expiry / revocation ======================== */
  await t.test("A2: invite rotate, expiry, revocation, join while LOCKED", async () => {
    const host = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru", name: "Host A2" });
    const guest1 = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const guest2 = await newUser(server, { diet: "veg", allergens: ["dairy"], city: "Bengaluru" });
    const outsider = await newUser(server, { diet: "nonveg", allergens: [], city: "Mumbai" });

    const created = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R950" },
    });
    const code = created.json.group.code;
    const tokenA = created.json.invite_token;

    // Rotate invite → tokenA revoked, tokenB issued
    const rotated1 = await server.json(`/api/group-carts/${code}/invites`, {
      method: "POST",
      token: host.token,
    });
    const tokenB = rotated1.json.invite_token;
    assert.notEqual(tokenA, tokenB);

    // Guest1 tries to join with revoked tokenA → INVITE_REVOKED
    const joinRevoked = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest1.token,
      body: { code, invite_token: tokenA },
    });
    expectRestError(joinRevoked.json, "INVITE_REVOKED", 410);

    // Invalid token format → INVITE_INVALID
    const joinInvalid = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest1.token,
      body: { code, invite_token: "grp_" + "x".repeat(32) },
    });
    expectRestError(joinInvalid.json, "INVITE_INVALID", 404);

    // Update tokenB expiry to past via SQL
    await server.handle.db.execute(sql`
      update group_invites set expires_at = now() - interval '1 minute'
      where token_hash = ${sha256Hex(tokenB)}
    `);

    // Guest1 tries with expired tokenB → INVITE_EXPIRED
    const joinExpired = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest1.token,
      body: { code, invite_token: tokenB },
    });
    expectRestError(joinExpired.json, "INVITE_EXPIRED", 410);

    // Rotate again → tokenC
    const rotated2 = await server.json(`/api/group-carts/${code}/invites`, {
      method: "POST",
      token: host.token,
    });
    const tokenC = rotated2.json.invite_token;

    // Guest1 joins with tokenC → success
    const joinC = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest1.token,
      body: { code, invite_token: tokenC },
    });
    assert.equal(joinC.status, 200);
    assert.equal(joinC.json.group.member_count, 2);

    // Guest2 joins with tokenC (still valid)
    const guest2Join = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest2.token,
      body: { code, invite_token: tokenC },
    });
    assert.equal(guest2Join.status, 200);
    assert.equal(guest2Join.json.group.member_count, 3);
    assert.deepEqual(guest2Join.json.group.merged_allergens.sort(), ["dairy"].sort());

    // Lock the group
    await server.json(`/api/group-carts/${code}/lock`, {
      method: "POST",
      token: host.token,
    });

    // Outsider tries to join with valid tokenC while LOCKED → GROUP_LOCKED
    const joinLocked = await server.json("/api/group-carts/join", {
      method: "POST",
      token: outsider.token,
      body: { code, invite_token: tokenC },
    });
    expectRestError(joinLocked.json, "GROUP_LOCKED", 409);

    // Host revokes all invites
    await server.json(`/api/group-carts/${code}/invites`, {
      method: "DELETE",
      token: host.token,
    });

    // Guest2 tries to join with tokenC (now revoked) → INVITE_REVOKED
    const joinAfterRevoke = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest2.token,
      body: { code, invite_token: tokenC },
    });
    expectRestError(joinAfterRevoke.json, "INVITE_REVOKED", 410);

    // Rotate again → tokenD (new valid invite)
    const rotated3 = await server.json(`/api/group-carts/${code}/invites`, {
      method: "POST",
      token: host.token,
    });
    const tokenD = rotated3.json.invite_token;

    // New outsider joins with tokenD
    const newGuest = await newUser(server, { diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const newJoin = await server.json("/api/group-carts/join", {
      method: "POST",
      token: newGuest.token,
      body: { code, invite_token: tokenD },
    });
    assert.equal(newJoin.status, 200);
    assert.equal(newJoin.json.group.member_count, 4);
    assert.deepEqual(newJoin.json.group.merged_allergens.sort(), ["dairy", "peanut"].sort());
  });

  /* ======================== A3: member revocation ======================== */
  await t.test("A3: revoke member removes their items, updates policy, prevents rejoin", async () => {
    const host = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru", name: "Host A3" });
    const guestA = await newUser(server, { diet: "jain", allergens: ["peanut"], city: "Bengaluru" });
    const guestB = await newUser(server, { diet: "veg", allergens: ["dairy"], city: "Bengaluru" });

    const created = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R950" },
    });
    const code = created.json.group.code;
    const inviteToken = created.json.invite_token;

    // Both guests join
    await server.json("/api/group-carts/join", {
      method: "POST",
      token: guestA.token,
      body: { code, invite_token: inviteToken },
    });
    await server.json("/api/group-carts/join", {
      method: "POST",
      token: guestB.token,
      body: { code, invite_token: inviteToken },
    });

    // Host adds D9501, guestA adds D9501, guestB adds D9504
    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: guestA.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: guestB.token,
      body: { dish_id: "D9504", quantity: 1 },
    });

    const beforeRevoke = await server.json(`/api/group-carts/${code}`, { token: host.token });
    assert.equal(beforeRevoke.json.group.subtotal, 750); // 600 + 150
    assert.deepEqual(beforeRevoke.json.group.merged_allergens.sort(), ["dairy", "peanut"].sort());
    assert.equal(beforeRevoke.json.group.diet_policy, "jain");
    assert.equal(beforeRevoke.json.group.membership_revision, 3);

    // Host revokes guestA
    const revoked = await server.json(`/api/group-carts/${code}/members/${guestA.userId}`, {
      method: "DELETE",
      token: host.token,
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.group.member_count, 2);
    assert.equal(revoked.json.group.membership_revision, 4);
    // guestA's D9501 removed, only host's D9501 (1×) + guestB's D9504 (1×) remain
    assert.equal(revoked.json.group.subtotal, 450);
    // Policy now strictest(veg, veg) = veg, allergens ["dairy"]
    assert.equal(revoked.json.group.diet_policy, "veg");
    assert.deepEqual(revoked.json.group.merged_allergens, ["dairy"]);

    // GuestA can no longer access group
    const guestAAccess = await server.json(`/api/group-carts/${code}`, { token: guestA.token });
    expectRestError(guestAAccess.json, "GROUP_ACCESS_DENIED", 403);

    // GuestA cannot add items
    const guestAAdd = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: guestA.token,
      body: { dish_id: "D9504", quantity: 1 },
    });
    expectRestError(guestAAdd.json, "GROUP_ACCESS_DENIED", 403);

    // GuestA cannot rejoin with new invite
    const rotated = await server.json(`/api/group-carts/${code}/invites`, {
      method: "POST",
      token: host.token,
    });
    const newToken = rotated.json.invite_token;
    const guestARejoin = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guestA.token,
      body: { code, invite_token: newToken },
    });
    expectRestError(guestARejoin.json, "GROUP_ACCESS_DENIED", 403);

    // Host cannot revoke themselves
    const selfRevoke = await server.json(`/api/group-carts/${code}/members/${host.userId}`, {
      method: "DELETE",
      token: host.token,
    });
    expectRestError(selfRevoke.json, "FORBIDDEN", 403);

    // GuestB cannot revoke host
    const guestBRevokeHost = await server.json(`/api/group-carts/${code}/members/${host.userId}`, {
      method: "DELETE",
      token: guestB.token,
    });
    expectRestError(guestBRevokeHost.json, "GROUP_ACCESS_DENIED", 403);

    // Host revokes non-existent user
    const fakeRevoke = await server.json(`/api/group-carts/${code}/members/00000000-0000-4000-8000-000000000000`, {
      method: "DELETE",
      token: host.token,
    });
    expectRestError(fakeRevoke.json, "NOT_FOUND", 404);
  });
});

/* ======================== SUBTEST B: High-value gate & budget ======================== */
test("group carts: high-value boundary, budget warnings, host vs guest view", async (t) => {
  const server = await startTestServer({ env: FAST_ENV });
  t.after(() => server.close());

  await insertFixtureRestaurant(server, {
    id: "R951",
    name: "HV Boundary Kitchen",
    city: "Bengaluru",
    lat: 12.9716,
    lng: 77.5946,
  });
  await insertFixtureDish(server, {
    id: "D9511",
    restaurant_id: "R951",
    name: "Premium Dish",
    price_rupees: 1900, // D9505 same price
    allergens: [],
  });
  await insertFixtureRestaurant(server, {
    id: "R950",
    name: "Group Test Kitchen 950",
    city: "Bengaluru",
    lat: 12.9716,
    lng: 77.5946,
  });
  await insertFixtureDish(server, {
    id: "D9506",
    restaurant_id: "R950",
    name: "Exact Boundary Thali",
    price_paise: 187619,
    allergens: [],
  });

  await t.test("B1: total > 2000 requires high_value_confirmed, budget warning shown to host", async () => {
    const host = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru", budget: 1500, name: "Host HV" });
    const guest = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });

    const created = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R951" },
    });
    const code = created.json.group.code;
    const inviteToken = created.json.invite_token;

    await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest.token,
      body: { code, invite_token: inviteToken },
    });

    // Host adds D9511 (₹1900) qty 1
    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9511", quantity: 1 },
    });

    // Subtotal 1900, tax 95, delivery 25, platform 5 = 2025
    const hostView = await server.json(`/api/group-carts/${code}`, { token: host.token });
    assert.equal(hostView.json.group.subtotal, 1900);
    assert.equal(hostView.json.group.tax, 95);
    assert.equal(hostView.json.group.delivery_fee, 25);
    assert.equal(hostView.json.group.platform_fee, 5);
    assert.equal(hostView.json.group.total, 2025);
    assert.equal(hostView.json.group.requires_high_value_ack, true);
    assert.equal(hostView.json.group.budget, 1500);
    assert.equal(hostView.json.group.exceeds_budget, true);
    assert.equal(hostView.json.group.checkout_blocked, false);
    assert.ok(hostView.json.group.warnings.some((w: string) => /2,000|2,025/i.test(w)));
    assert.ok(hostView.json.group.warnings.some((w: string) => /1,500|525/i.test(w)));

    // Guest view: no budget, exceeds_budget false, but requires_high_value_ack true
    const guestView = await server.json(`/api/group-carts/${code}`, { token: guest.token });
    assert.equal(guestView.json.group.total, 2025);
    assert.equal(guestView.json.group.budget, null);
    assert.equal(guestView.json.group.exceeds_budget, false);
    assert.equal(guestView.json.group.requires_high_value_ack, true);

    // Lock
    await server.json(`/api/group-carts/${code}/lock`, { method: "POST", token: host.token });

    // Preview
    const preview = await server.json(`/api/group-carts/${code}/preview`, {
      method: "POST",
      token: host.token,
    });
    assert.equal(preview.json.total, 2025);
    assert.equal(preview.json.total_paise, 202500);
    assert.equal(preview.json.requires_high_value_ack, true);
    assert.equal(preview.json.exceeds_budget, true);
    assert.equal(preview.json.budget, 1500);
    assert.equal(preview.json.high_value_threshold, 2000);
    assert.equal(preview.json.warnings.length, 2);
    assert.ok(preview.json.warnings[0].match(/₹?2,000/) && preview.json.warnings[0].match(/2,025/));
    assert.ok(preview.json.warnings[1].match(/1,500/) && preview.json.warnings[1].match(/525/));
    assert.equal(preview.json.quote.warnings.exceeds_budget, true);
    assert.equal(preview.json.quote.warnings.budget, 1500);
    assert.equal(preview.json.quote.warnings.requires_high_value_ack, true);
    assert.equal(preview.json.quote.profile.diet, "veg");
    assert.deepEqual(preview.json.quote.profile.allergens, []);
    assert.equal(preview.json.quote.destination.lat, 12.9716);
    assert.equal(preview.json.quote.destination.lng, 77.5946);
    assert.equal(preview.json.quote.cart_version, preview.json.group_version);

    const confId = preview.json.confirmation_id;

    // Place WITHOUT high_value_confirmed → HIGH_VALUE_ACK_REQUIRED
    const noAck = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: confId },
    });
    expectRestError(noAck.json, "HIGH_VALUE_ACK_REQUIRED", 409);
    assert.equal(noAck.json.error.details.total, 2025);
    assert.equal(noAck.json.error.details.total_paise, 202500);
    assert.equal(noAck.json.error.details.threshold, 2000);
    assert.equal(noAck.json.error.details.requires_high_value_ack, true);

    // Check order list still empty
    const ordersBefore = await server.json("/api/orders", { token: host.token });
    assert.equal(ordersBefore.json.orders.length, 0);

    // Place with high_value_confirmed: false → still blocked
    const falseAck = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: confId, high_value_confirmed: false },
    });
    expectRestError(falseAck.json, "HIGH_VALUE_ACK_REQUIRED", 409);

    // Place with high_value_confirmed: true → success
    const placed = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: confId, high_value_confirmed: true },
    });
    assert.equal(placed.status, 200, JSON.stringify(placed.json));
    assert.equal(placed.json.order.total, 2025);
    assert.deepEqual(
      placed.json.order.items.map((i: any) => [i.dish_id, i.quantity, i.unit_price, i.line_total]),
      [["D9511", 1, 1900, 1900]],
    );
    assert.equal(placed.json.group.status, "CLOSED");
    assert.equal(placed.json.group.last_order_id, placed.json.order.id);

    // Host orders list has 1
    const hostOrders = await server.json("/api/orders", { token: host.token });
    assert.equal(hostOrders.json.orders.length, 1);
    assert.equal(hostOrders.json.orders[0].total, 2025);

    // Guest orders list empty
    const guestOrders = await server.json("/api/orders", { token: guest.token });
    assert.equal(guestOrders.json.orders.length, 0);
  });

  await t.test("B2: strict > ₹2000 boundary (₹2000 exactly is ordinary)", async () => {
    const host = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru", name: "Host Boundary" });
    // D9506 is ₹1876.19 + tax 93.81 + delivery 25 + platform 5 = ₹2000 exactly
    const created = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R950" },
    });
    const code = created.json.group.code;

    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9506", quantity: 1 },
    });

    const view = await server.json(`/api/group-carts/${code}`, { token: host.token });
    assert.equal(view.json.group.total, 2000);
    assert.equal(view.json.group.total_paise, 200000);
    assert.equal(view.json.group.requires_high_value_ack, false);
    assert.equal(view.json.group.warnings.length, 0);

    await server.json(`/api/group-carts/${code}/lock`, { method: "POST", token: host.token });
    const preview = await server.json(`/api/group-carts/${code}/preview`, {
      method: "POST",
      token: host.token,
    });
    assert.equal(preview.json.total, 2000);
    assert.equal(preview.json.total_paise, 200000);
    assert.equal(preview.json.requires_high_value_ack, false);
    assert.equal(preview.json.warnings.length, 0);

    const placed = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: preview.json.confirmation_id },
    });
    assert.equal(placed.status, 200);
    assert.equal(placed.json.order.total, 2000);
  });
});

/* ======================== SUBTEST C: Profile/membership invalidation, edge cases ======================== */
test("group carts: profile changes, revocation, preview requires lock, idempotency", async (t) => {
  const server = await startTestServer({ env: FAST_ENV });
  t.after(() => server.close());

  // R950: distance-0 Bengaluru kitchen (needed for this test suite)
  await insertFixtureRestaurant(server, {
    id: "R950",
    name: "Group Test Kitchen 950",
    city: "Bengaluru",
    cuisine: "North Indian",
    lat: 12.9716,
    lng: 77.5946,
  });
  await insertFixtureDish(server, {
    id: "D9501",
    restaurant_id: "R950",
    name: "Jain Dal",
    price_rupees: 300,
    allergens: [],
    jain_friendly: true,
  });
  await insertFixtureDish(server, {
    id: "D9502",
    restaurant_id: "R950",
    name: "Veg Pulao",
    price_rupees: 250,
    allergens: [],
    jain_friendly: false,
  });
  await insertFixtureDish(server, {
    id: "D9504",
    restaurant_id: "R950",
    name: "Plain Rice",
    price_rupees: 150,
    allergens: [],
  });

  await t.test("C1: profile/membership changes invalidate preview, budget default, preview requires LOCK", async () => {
    const host = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru", budget: 500, name: "Host C" });
    const guestA = await newUser(server, { diet: "jain", allergens: ["peanut"], city: "Bengaluru" });
    const guestB = await newUser(server, { diet: "veg", allergens: ["dairy"], city: "Bengaluru" });

    // Invalid restaurant → NOT_FOUND
    const badRest = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R999" },
    });
    expectRestError(badRest.json, "NOT_FOUND", 404);

    // Invalid body → VALIDATION_ERROR
    const badBody = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R95" },
    });
    expectRestError(badBody.json, "VALIDATION_ERROR", 400);

    const created = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R950" },
    });
    const code = created.json.group.code;
    const inviteToken = created.json.invite_token;

    // Both guests join
    await server.json("/api/group-carts/join", {
      method: "POST",
      token: guestA.token,
      body: { code, invite_token: inviteToken },
    });
    await server.json("/api/group-carts/join", {
      method: "POST",
      token: guestB.token,
      body: { code, invite_token: inviteToken },
    });

    // Host adds D9501 (jain safe, no peanut/dairy) ×1
    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    // guestA adds D9501 ×1
    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: guestA.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    // guestB adds D9504 ×1
    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: guestB.token,
      body: { dish_id: "D9504", quantity: 1 },
    });

    const beforeRevoke = await server.json(`/api/group-carts/${code}`, { token: host.token });
    // D9501×2 = 600, D9504×1 = 150 → subtotal 750
    // tax 37.5, delivery 25, platform 5 = 817.5
    // host budget 500 → exceeds by 317.5
    assert.equal(beforeRevoke.json.group.total, 817.5);
    assert.ok(beforeRevoke.json.group.exceeds_budget);
    assert.ok(beforeRevoke.json.group.warnings.some((w: string) => /500/.test(w) && /317/.test(w)));

    // Guest view shows user_id only for the caller. Hosts see every member id.
    const guestBView = await server.json(`/api/group-carts/${code}`, { token: guestB.token });
    assert.equal(guestBView.json.group.members.length, 3);
    for (const m of guestBView.json.group.members) {
      if (m.is_you) {
        assert.ok(m.user_id, "guest sees their own user_id");
      } else {
        assert.ok(!m.user_id, "guest does not see other members' user_ids");
      }
    }

    // Preview while OPEN → GROUP_LOCKED
    const previewOpen = await server.json(`/api/group-carts/${code}/preview`, {
      method: "POST",
      token: host.token,
    });
    expectRestError(previewOpen.json, "GROUP_LOCKED", 409);
    assert.equal(previewOpen.json.error.details.status, "OPEN");

    // Host revokes guestA
    const revoked = await server.json(`/api/group-carts/${code}/members/${guestA.userId}`, {
      method: "DELETE",
      token: host.token,
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.group.member_count, 2);
    // guestA's D9501 removed: host D9501×1 + guestB D9504×1 = subtotal 450
    // tax 22.5, delivery 25, platform 5 = 502.5
    // host budget 500 → exceeds by 2.5
    assert.equal(revoked.json.group.subtotal, 450);
    assert.equal(revoked.json.group.total, 502.5);
    assert.ok(revoked.json.group.exceeds_budget);
    assert.ok(revoked.json.group.warnings.some((w: string) => /500/.test(w) && /2\.50/.test(w)));
    // Policy: strictest(veg, veg) = veg, allergens ["dairy"]
    assert.equal(revoked.json.group.diet_policy, "veg");
    assert.deepEqual(revoked.json.group.merged_allergens, ["dairy"]);
    assert.equal(revoked.json.group.membership_revision, 4);

    // Revoked guestA cannot access
    const guestAAccess = await server.json(`/api/group-carts/${code}`, { token: guestA.token });
    expectRestError(guestAAccess.json, "GROUP_ACCESS_DENIED", 403);

    // Revoked guestA cannot add items
    const guestAAdd = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: guestA.token,
      body: { dish_id: "D9504", quantity: 1 },
    });
    expectRestError(guestAAdd.json, "GROUP_ACCESS_DENIED", 403);

    // Rotate invite (still OPEN)
    await server.json(`/api/group-carts/${code}/invites`, {
      method: "POST",
      token: host.token,
    });
    // Revoked guest tries to rejoin with new token → GROUP_ACCESS_DENIED
    const newToken = (await server.json(`/api/group-carts/${code}/invites`, {
      method: "POST",
      token: host.token,
    })).json.invite_token;
    const guestARejoin = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guestA.token,
      body: { code, invite_token: newToken },
    });
    expectRestError(guestARejoin.json, "GROUP_ACCESS_DENIED", 403);

    // Lock the group
    const locked = await server.json(`/api/group-carts/${code}/lock`, {
      method: "POST",
      token: host.token,
    });
    assert.equal(locked.json.group.status, "LOCKED");
    assert.equal(locked.json.group.version, 7); // track versions

    // Preview C1
    const preview1 = await server.json(`/api/group-carts/${code}/preview`, {
      method: "POST",
      token: host.token,
    });
    assert.equal(preview1.json.total, 502.5);
    assert.equal(preview1.json.exceeds_budget, true);
    assert.equal(preview1.json.budget, 500);
    assert.equal(preview1.json.warnings.length, 1);
    assert.ok(preview1.json.warnings[0].match(/500/) && preview1.json.warnings[0].match(/2\.50/));
    const conf1 = preview1.json.confirmation_id;
    const groupVersion1 = preview1.json.group_version;
    const groupRevision1 = preview1.json.group_revision;

    // GuestB patches profile: remove allergen
    const patch = await server.json("/api/profile", {
      method: "PATCH",
      token: guestB.token,
      body: { allergens: [] },
    });
    assert.equal(patch.status, 200);
    assert.deepEqual(patch.json.profile.allergens, []);

    // Group view shows merged_allergens now []
    const groupAfterPatch = await server.json(`/api/group-carts/${code}`, { token: host.token });
    assert.deepEqual(groupAfterPatch.json.group.merged_allergens, []);

    // Place with conf1 → CART_MODIFIED (profile changed)
    const place1 = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: conf1 },
    });
    expectRestError(place1.json, "CART_MODIFIED", 409);
    assert.ok(place1.json.error.details.changed_fields.includes("profile"));
    assert.ok(!place1.json.error.details.changed_fields.includes("cart_version"));
    assert.ok(!place1.json.error.details.changed_fields.includes("lines"));
    assert.ok(!place1.json.error.details.changed_fields.includes("group_revision"));
    assert.equal(place1.json.error.details.requires_new_preview, true);
    assert.equal(place1.json.error.details.previous_total, 502.5);
    assert.equal(place1.json.error.details.current_total, 502.5);

    // Confirmation not consumed (verify by trying again after restoring? skip - we verify via host address change below)

    // Preview C2 (after guestB profile change)
    const preview2 = await server.json(`/api/group-carts/${code}/preview`, {
      method: "POST",
      token: host.token,
    });
    assert.equal(preview2.json.group_version, groupVersion1);
    assert.equal(preview2.json.group_revision, groupRevision1);
    const conf2 = preview2.json.confirmation_id;

    // Host patches address (distance change)
    const addrPatch = await server.json("/api/profile", {
      method: "PATCH",
      token: host.token,
      body: { address_lat: 12.9716 + 0.03, address_lng: 77.5946 },
    });
    assert.equal(addrPatch.status, 200);
    assert.equal(addrPatch.json.profile.address.version, 2);

    // Place with conf2 → CART_MODIFIED (destination changed)
    const place2 = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: conf2 },
    });
    expectRestError(place2.json, "CART_MODIFIED", 409);
    assert.ok(place2.json.error.details.changed_fields.includes("destination"));
    assert.ok(place2.json.error.details.changed_fields.includes("total_paise"));
    assert.ok(place2.json.error.details.changed_fields.includes("delivery_fee_paise"));
    assert.ok(!place2.json.error.details.changed_fields.includes("profile"));
    // Distance 0.03 deg ≈ 3.336 km → ceil 4 → delivery 2500 + 400*4 = 4100 paise = ₹41
    // New total: 45000 + 2250 + 4100 + 500 = 51850 paise = ₹518.50
    assert.equal(place2.json.error.details.current_total, 518.5);
    assert.equal(place2.json.error.details.previous_total, 502.5);

    // Preview C3
    const preview3 = await server.json(`/api/group-carts/${code}/preview`, {
      method: "POST",
      token: host.token,
    });
    assert.equal(preview3.json.total, 518.5);
    const conf3 = preview3.json.confirmation_id;

    // GuestB tries to place → GROUP_ACCESS_DENIED
    const guestBPlace = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: guestB.token,
      body: { confirmation_id: conf3 },
    });
    expectRestError(guestBPlace.json, "GROUP_ACCESS_DENIED", 403);

    // Host places with request_id
    const placed = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: conf3, request_id: "group-place-req-1" },
    });
    assert.equal(placed.status, 200);
    assert.equal(placed.json.order.total, 518.5);
    assert.equal(placed.json.group.status, "CLOSED");
    const orderId = placed.json.order.id;

    // Replay same request_id → same order (idempotent)
    const replay = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: conf3, request_id: "group-place-req-1" },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.order.id, orderId);

    // Reuse same request_id with different confirmation → REQUEST_ID_REUSED
    const fakeConf = "00000000-0000-4000-8000-000000000001";
    const reusedKey = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: fakeConf, request_id: "group-place-req-1" },
    });
    expectRestError(reusedKey.json, "REQUEST_ID_REUSED", 409);

    // Place without request_id → CONFIRMATION_USED
    const usedConf = await server.json(`/api/group-carts/${code}/place`, {
      method: "POST",
      token: host.token,
      body: { confirmation_id: conf3 },
    });
    expectRestError(usedConf.json, "CONFIRMATION_USED", 409);

    // GuestB GET group: CLOSED, last_order_id null, all can_* false
    const guestBClosed = await server.json(`/api/group-carts/${code}`, { token: guestB.token });
    assert.equal(guestBClosed.json.group.status, "CLOSED");
    assert.equal(guestBClosed.json.group.last_order_id, null);
    assert.equal(guestBClosed.json.group.can_edit, false);
    assert.equal(guestBClosed.json.group.can_lock, false);
    assert.equal(guestBClosed.json.group.can_reopen, false);
    assert.equal(guestBClosed.json.group.can_preview, false);

    // Host group: last_order_id present
    const hostClosed = await server.json(`/api/group-carts/${code}`, { token: host.token });
    assert.equal(hostClosed.json.group.last_order_id, orderId);

    // Host cancels via group route (guest first → FORBIDDEN)
    const guestCancel = await server.json(`/api/group-carts/${code}/cancel`, {
      method: "POST",
      token: guestB.token,
      body: { request_id: "group-cancel-req-1" },
    });
    expectRestError(guestCancel.json, "FORBIDDEN", 403);

    const hostCancel = await server.json(`/api/group-carts/${code}/cancel`, {
      method: "POST",
      token: host.token,
      body: { request_id: "group-cancel-req-1" },
    });
    assert.equal(hostCancel.status, 200);
    assert.equal(hostCancel.json.order.status, "CANCELLED");
    assert.equal(hostCancel.json.already_cancelled, false);
    assert.equal(hostCancel.json.order.events.length, 2);
    assert.deepEqual(
      hostCancel.json.order.events.map((e: any) => [e.seq, e.status]),
      [[0, "PLACED"], [1, "CANCELLED"]],
    );

    // Replay same request_id → identical result, already_cancelled false
    const cancelReplay = await server.json(`/api/group-carts/${code}/cancel`, {
      method: "POST",
      token: host.token,
      body: { request_id: "group-cancel-req-1" },
    });
    assert.equal(cancelReplay.status, 200);
    assert.equal(cancelReplay.json.order.id, orderId);
    assert.equal(cancelReplay.json.already_cancelled, false);

    // Cancel without request_id → already_cancelled true
    const cancelNoId = await server.json(`/api/group-carts/${code}/cancel`, {
      method: "POST",
      token: host.token,
      body: {},
    });
    assert.equal(cancelNoId.status, 200);
    assert.equal(cancelNoId.json.already_cancelled, true);

    // GuestB /api/orders empty
    const guestBOrders = await server.json("/api/orders", { token: guestB.token });
    assert.equal(guestBOrders.json.orders.length, 0);

    // Host /api/orders has cancelled order
    const hostOrders = await server.json("/api/orders", { token: host.token });
    assert.equal(hostOrders.json.orders.length, 1);
    assert.equal(hostOrders.json.orders[0].status, "CANCELLED");

    // GuestB track order → ORDER_NOT_FOUND
    const guestTrack = await server.json(`/api/orders/${orderId}`, { token: guestB.token });
    assert.equal(guestTrack.status, 404);
    assert.equal(guestTrack.json.error.code, "ORDER_NOT_FOUND");

    // Host reopen after CLOSED → GROUP_LOCKED
    const reopen = await server.json(`/api/group-carts/${code}/reopen`, {
      method: "POST",
      token: host.token,
    });
    expectRestError(reopen.json, "GROUP_LOCKED", 409);

    // All invites revoked on place → verify
    const inviteCheck = await inviteRows(server, code);
    const activeInvites = inviteCheck.filter((i) => i.revoked_at === null);
    assert.equal(activeInvites.length, 0);
  });

  await t.test("C2: group cart invalid operations", async () => {
    const host = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru", name: "Host C2" });
    const guest = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });

    const created = await server.json("/api/group-carts", {
      method: "POST",
      token: host.token,
      body: { restaurant_id: "R950" },
    });
    const code = created.json.group.code;
    const inviteToken = created.json.invite_token;

    await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest.token,
      body: { code, invite_token: inviteToken },
    });

    // Lock then try to add items → GROUP_LOCKED
    await server.json(`/api/group-carts/${code}/lock`, { method: "POST", token: host.token });
    const addLocked = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    expectRestError(addLocked.json, "GROUP_LOCKED", 409);

    // Remove item from locked → GROUP_LOCKED
    await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    const removeLocked = await server.json(`/api/group-carts/${code}/items/D9501`, {
      method: "DELETE",
      token: host.token,
    });
    expectRestError(removeLocked.json, "GROUP_LOCKED", 409);

    // Reopen → can edit again
    await server.json(`/api/group-carts/${code}/reopen`, { method: "POST", token: host.token });
    const addReopened = await server.json(`/api/group-carts/${code}/items`, {
      method: "POST",
      token: host.token,
      body: { dish_id: "D9501", quantity: 1 },
    });
    assert.equal(addReopened.status, 200);

    // Guest tries to lock → FORBIDDEN
    const guestLock = await server.json(`/api/group-carts/${code}/lock`, {
      method: "POST",
      token: guest.token,
    });
    expectRestError(guestLock.json, "FORBIDDEN", 403);

    // Host locks again
    await server.json(`/api/group-carts/${code}/lock`, { method: "POST", token: host.token });

    // Guest tries to reopen → GROUP_ACCESS_DENIED
    const guestReopen = await server.json(`/api/group-carts/${code}/reopen`, {
      method: "POST",
      token: guest.token,
    });
    expectRestError(guestReopen.json, "GROUP_ACCESS_DENIED", 403);

    // Join with wrong case code (normalizeCode handles)
    const upperJoin = await server.json("/api/group-carts/join", {
      method: "POST",
      token: guest.token,
      body: { code: code.toLowerCase(), invite_token: inviteToken },
    });
    // Already member → returns group
    assert.equal(upperJoin.status, 200);
  });
});