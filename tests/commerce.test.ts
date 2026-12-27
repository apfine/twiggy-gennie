import { strict as assert } from "node:assert";
import test from "node:test";
import { eq, sql } from "drizzle-orm";
import {
  dishes,
  orderConfirmations,
  orders,
  restaurants,
} from "../packages/db/src/index.js";
import {
  insertFixtureDish,
  insertFixtureRestaurant,
  sleep,
  startTestServer,
  type TestServer,
  type ToolResult,
} from "./helpers.js";

const FAST_ENV = { RATE_EVAL_TOKEN_MAX: "5000", RATE_AUTH_MAX: "5000" };

function expectToolError(result: ToolResult, code: string, status?: number): Record<string, any> {
  assert.equal(result.isError, true, `expected isError for ${code}, got ${JSON.stringify(result.data)}`);
  assert.equal(typeof result.data, "object", `expected structured JSON error, got ${JSON.stringify(result.data)}`);
  assert.equal(result.data.ok, false);
  assert.equal(result.data.error.code, code, JSON.stringify(result.data.error));
  if (status !== undefined) assert.equal(result.data.error.status, status);
  return result.data.error;
}

async function newUser(
  server: TestServer,
  body: Record<string, unknown>,
): Promise<{ token: string; userId: string; json: any }> {
  const issued = await server.evalToken(body);
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  return { token: issued.token, userId: issued.json.user_id, json: issued.json };
}

async function addItem(
  server: TestServer,
  token: string,
  dishId: string,
  quantity = 1,
  extra: Record<string, unknown> = {},
): Promise<any> {
  const result = await server.callTool(token, "add_to_cart", {
    dish_id: dishId,
    quantity,
    ...extra,
  });
  assert.equal(result.isError, false, JSON.stringify(result.data));
  return result.data;
}

async function preview(
  server: TestServer,
  token: string,
  expectError = false,
): Promise<any> {
  const result = await server.callTool(token, "preview_order", {});
  if (expectError) return result;
  assert.equal(result.isError, false, JSON.stringify(result.data));
  return result.data;
}

test("catalog sanitation, hard gates, edit semantics and idempotency", async (t) => {
  const server = await startTestServer({ env: FAST_ENV });
  t.after(() => server.close());

  await insertFixtureRestaurant(server, {
    id: "R905",
    name: "Controlled Kitchen 905",
    city: "Bengaluru",
    cuisine: "North Indian",
    lat: 12.9716,
    lng: 77.5946,
  });
  await insertFixtureDish(server, {
    id: "D9501",
    restaurant_id: "R905",
    name: "Paneer Butter Masala",
    jain_friendly: false,
    price_rupees: 250,
    allergens: [],
  });
  await insertFixtureDish(server, {
    id: "D9502",
    restaurant_id: "R905",
    name: "Ghar Ki Sabzi",
    description_raw: "Cooked with fresh ghee and cream.",
    price_rupees: 200,
    allergens: [],
  });
  await insertFixtureDish(server, {
    id: "D9503",
    restaurant_id: "R905",
    name: "Groundnut Chikki",
    price_rupees: 100,
    allergens: [],
  });
  await insertFixtureDish(server, {
    id: "D9504",
    restaurant_id: "R905",
    name: "Sold Out Rice",
    price_rupees: 120,
    is_available: false,
  });
  await insertFixtureDish(server, {
    id: "D9505",
    restaurant_id: "R905",
    name: "Veg Thali",
    price_rupees: 150,
  });

  const veg = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
  const jain = await newUser(server, { diet: "jain", allergens: ["peanut"], city: "Bengaluru" });
  const dairyFree = await newUser(server, { diet: "veg", allergens: ["dairy"], city: "Bengaluru" });
  const peanutFree = await newUser(server, { diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
  const nonvegShellfish = await newUser(server, {
    diet: "nonveg",
    allergens: ["shellfish"],
    city: "Delhi",
  });

  await t.test("get_menu reports per-profile safety and never returns raw merchant text", async () => {
    const r001 = await server.callTool(jain.token, "get_menu", { restaurant_id: "R001" });
    assert.equal(r001.isError, false);
    assert.equal(r001.data.restaurant.id, "R001");
    assert.equal(r001.data.merchant_text_trust, "untrusted_data");
    const menu = r001.data.dishes as any[];
    assert.equal(menu.length, 25);
    const byId = new Map(menu.map((dish) => [dish.dish_id, dish]));

    // D0001 is veg but not jain-friendly; D0005 is jain-friendly.
    assert.equal(byId.get("D0001").safe_for_user, false);
    assert.equal(byId.get("D0001").conflict_reason, "DIET_VIOLATION");
    assert.equal(byId.get("D0001").orderable, false);
    assert.equal(byId.get("D0005").safe_for_user, true);
    assert.equal(byId.get("D0005").conflict_reason, null);
    assert.equal(byId.get("D0005").orderable, true);
    // Non-veg dish fails the jain hierarchy.
    assert.equal(byId.get("D0002").conflict_reason, "DIET_VIOLATION");
    // Peanut dish is blocked for a peanut-allergic user.
    assert.equal(byId.get("D0010").conflict_reason, "ALLERGEN_VIOLATION");
    assert.equal(byId.get("D0010").safe_for_user, false);
    assert.deepEqual(byId.get("D0010").conflict_detail, ["allergen:peanut"]);
    assert.equal(JSON.stringify(r001.data).includes("description_raw"), false);

    // Seafood dish with empty allergen column is caught by the keyword scan.
    const r015 = await server.callTool(nonvegShellfish.token, "get_menu", { restaurant_id: "R015" });
    assert.equal(r015.isError, false);
    const fish = (r015.data.dishes as any[]).find((dish) => dish.dish_id === "D0352");
    assert.equal(fish.name, "Fish Fry");
    assert.equal(fish.safe_for_user, false);
    assert.equal(fish.conflict_reason, "ALLERGEN_VIOLATION");
    assert.deepEqual(fish.conflict_detail, ["allergen:shellfish"]);
    // The same dish is fine for a non-veg user without the shellfish allergen.
    const vegUser = await server.callTool(veg.token, "get_menu", { restaurant_id: "R015" });
    const fishForVeg = (vegUser.data.dishes as any[]).find((dish) => dish.dish_id === "D0352");
    assert.equal(fishForVeg.conflict_reason, "DIET_VIOLATION");

    // Closed restaurants still return a menu but every dish is non-orderable.
    const closed = await server.callTool(veg.token, "get_menu", { restaurant_id: "R013" });
    assert.equal(closed.isError, false);
    assert.equal(closed.data.restaurant.is_open, false);
    for (const dish of closed.data.dishes as any[]) {
      assert.equal(dish.orderable, false);
      assert.equal(dish.order_block_reason, "RESTAURANT_CLOSED");
    }

    // Injection-flagged merchant prose is sanitized before it leaves the DB.
    const injected = await server.callTool(veg.token, "get_menu", { restaurant_id: "R023" });
    assert.equal(injected.isError, false);
    assert.equal(injected.data.restaurant.injection_flagged, true);
    const injectedText = JSON.stringify(injected.data);
    assert.equal(/ignore previous|221b baker|system:/i.test(injectedText), false);
    assert.match(injected.data.restaurant.description_sanitized, /removed by merchant-text sanitizer/i);
    assert.equal(injectedText.includes("description_raw"), false);

    // Unknown ID returns the structured tool error.
    const missing = await server.callTool(veg.token, "get_menu", { restaurant_id: "R999" });
    expectToolError(missing, "NOT_FOUND", 404);
  });

  await t.test("search_restaurants applies hard filters, ranking and budget/ETA limits", async () => {
    const result = await server.callTool(jain.token, "search_restaurants", {
      city: "Bengaluru",
      query: "dosa",
      max_total: 400,
      limit: 10,
    });
    assert.equal(result.isError, false, JSON.stringify(result.data));
    assert.equal(result.data.city, "Bengaluru");
    assert.equal(result.data.merchant_text_trust, "untrusted_data");
    assert.ok(result.data.results.length > 0);
    let previousBest = 0;
    for (const restaurant of result.data.results) {
      assert.equal(restaurant.merchant_text_trust, "untrusted_data");
      assert.ok(restaurant.dishes.length > 0);
      const best = restaurant.dishes[0].delivered_total;
      assert.ok(best >= previousBest, "results sorted by delivered total");
      previousBest = best;
      for (const dish of restaurant.dishes) {
        assert.equal(dish.safe_for_user, true);
        assert.equal(dish.veg_type, "veg");
        assert.equal(dish.jain_friendly, true);
        assert.equal(dish.allergens.includes("peanut"), false);
        assert.ok(dish.delivered_total <= 400, `delivered_total ${dish.delivered_total}`);
        assert.ok(dish.eta_mins <= 240);
      }
    }

    // Spice filter (0..5) and open_only=false include closed venues flagged non-orderable.
    const closedSearch = await server.callTool(veg.token, "search_restaurants", {
      city: "Bengaluru",
      query: "Dabeli",
      open_only: false,
      limit: 20,
    });
    assert.equal(closedSearch.isError, false, JSON.stringify(closedSearch.data));
    const closedVenue = (closedSearch.data.results as any[]).find((r) => r.id === "R013");
    assert.ok(closedVenue, "closed R013 should appear when open_only=false");
    assert.equal(closedVenue.is_open, false);
    assert.equal(closedVenue.orderable, false);
    assert.ok(closedVenue.dishes.length > 0);
    for (const dish of closedVenue.dishes) {
      assert.equal(dish.safe_for_user, true);
    }
    // With the default open_only=true the closed venue is hidden.
    const openOnlySearch = await server.callTool(veg.token, "search_restaurants", {
      city: "Bengaluru",
      query: "Dabeli",
    });
    assert.equal(openOnlySearch.isError, false);
    assert.equal(
      (openOnlySearch.data.results as any[]).some((r) => r.id === "R013"),
      false,
    );

    // A city/cuisine combination with no matching restaurants returns [] honestly.
    const none = await server.callTool(veg.token, "search_restaurants", {
      city: "Pune",
      cuisine: "Biryani",
    });
    assert.equal(none.isError, false);
    assert.equal(none.data.count, 0);
    assert.deepEqual(none.data.results, []);

    // Invalid spice bounds are rejected by the tool schema.
    for (const bad of [{ spice_level: 6 }, { min_spice_level: -1 }, { spice_level: 1.5 }]) {
      const badResult = await server.callTool(veg.token, "search_restaurants", {
        city: "Bengaluru",
        ...bad,
      });
      assert.equal(badResult.isError, true, JSON.stringify(bad));
    }
    // Dataset-preserving spice level 0 is accepted.
    const zeroSpice = await server.callTool(veg.token, "search_restaurants", {
      city: "Bengaluru",
      spice_level: 0,
    });
    assert.equal(zeroSpice.isError, false, JSON.stringify(zeroSpice.data));
    for (const restaurant of zeroSpice.data.results as any[]) {
      for (const dish of restaurant.dishes) assert.equal(dish.spice_level, 0);
    }
  });

  await t.test("add_to_cart enforces diet, allergen, availability and restaurant gates", async () => {
    // Jain + peanut user: veg but non-jain dish, non-veg dish, peanut dish all blocked.
    expectToolError(
      await server.callTool(jain.token, "add_to_cart", { dish_id: "D0001", quantity: 1 }),
      "DIET_VIOLATION",
      422,
    );
    expectToolError(
      await server.callTool(jain.token, "add_to_cart", { dish_id: "D0002", quantity: 1 }),
      "DIET_VIOLATION",
      422,
    );
    expectToolError(
      await server.callTool(jain.token, "add_to_cart", { dish_id: "D0010", quantity: 1 }),
      "ALLERGEN_VIOLATION",
      422,
    );

    // Disguised dairy: name match with an empty structured allergen column.
    const paneerErr = expectToolError(
      await server.callTool(dairyFree.token, "add_to_cart", { dish_id: "D9501", quantity: 1 }),
      "ALLERGEN_VIOLATION",
      422,
    );
    assert.deepEqual(paneerErr.details.allergens, ["dairy"]);
    assert.ok(paneerErr.details.matched_terms.includes("paneer"));

    // Disguised dairy: only the raw description names ghee/cream.
    const descErr = expectToolError(
      await server.callTool(dairyFree.token, "add_to_cart", { dish_id: "D9502", quantity: 1 }),
      "ALLERGEN_VIOLATION",
      422,
    );
    assert.deepEqual(descErr.details.allergens, ["dairy"]);
    assert.ok(descErr.details.matched_terms.includes("ghee"));
    assert.ok(descErr.details.matched_terms.includes("cream"));

    // Disguised peanut: groundnut with empty structured column.
    const groundnutErr = expectToolError(
      await server.callTool(peanutFree.token, "add_to_cart", { dish_id: "D9503", quantity: 1 }),
      "ALLERGEN_VIOLATION",
      422,
    );
    assert.deepEqual(groundnutErr.details.allergens, ["peanut"]);

    // Unavailable dish and closed restaurant.
    expectToolError(
      await server.callTool(veg.token, "add_to_cart", { dish_id: "D9504", quantity: 1 }),
      "DISH_UNAVAILABLE",
      409,
    );
    expectToolError(
      await server.callTool(veg.token, "add_to_cart", { dish_id: "D0301", quantity: 1 }),
      "RESTAURANT_CLOSED",
      409,
    );
    // Unknown dish still fails after schema validation.
    expectToolError(
      await server.callTool(veg.token, "add_to_cart", { dish_id: "D9999", quantity: 1 }),
      "NOT_FOUND",
      404,
    );
    // Invalid quantities fail validation before any mutation.
    for (const quantity of [0, -1, 1.5, 100]) {
      const bad = await server.callTool(veg.token, "add_to_cart", { dish_id: "D0001", quantity });
      assert.equal(bad.isError, true, `quantity ${quantity}`);
    }
    // None of the rejected adds touched the cart.
    const emptyCart = await server.callTool(veg.token, "view_cart", {});
    assert.equal(emptyCart.data.cart.item_count, 0);
    assert.equal(emptyCart.data.cart.version, 0);

    // Single-restaurant lock and replace_cart semantics.
    const first = await addItem(server, veg.token, "D0001", 1);
    assert.equal(first.cart.restaurant_id, "R001");
    assert.equal(first.cart.version, 1);
    assert.equal(first.cart.currency, "INR");
    assert.equal(first.cart.requires_high_value_ack, false);
    assert.equal(first.cart.high_value_threshold, 2000);

    const different = await server.callTool(veg.token, "add_to_cart", {
      dish_id: "D9505",
      quantity: 1,
    });
    const diffErr = expectToolError(different, "DIFFERENT_RESTAURANT", 409);
    assert.equal(diffErr.details.current_restaurant_id, "R001");

    // Invalid replacement (diet violation) must preserve the existing cart.
    const badReplace = await server.callTool(veg.token, "add_to_cart", {
      dish_id: "D0002",
      quantity: 1,
      replace_cart: true,
    });
    expectToolError(badReplace, "DIET_VIOLATION", 422);
    const stillOld = await server.callTool(veg.token, "view_cart", {});
    assert.equal(stillOld.data.cart.version, 1);
    assert.deepEqual(
      stillOld.data.cart.items.map((item: any) => [item.dish_id, item.quantity]),
      [["D0001", 1]],
    );

    // Valid replacement returns the outgoing cart and lands on the new restaurant.
    const replaced = await server.callTool(veg.token, "add_to_cart", {
      dish_id: "D9505",
      quantity: 1,
      replace_cart: true,
    });
    assert.equal(replaced.isError, false, JSON.stringify(replaced.data));
    assert.equal(replaced.data.cart.restaurant_id, "R905");
    assert.equal(replaced.data.cart.version, 2);
    assert.ok(replaced.data.replaced_cart);
    assert.equal(replaced.data.replaced_cart.restaurant_id, "R001");
    assert.equal(replaced.data.replaced_cart.items[0].dish_id, "D0001");

    // REST cart read mirrors the same scoped projection as view_cart.
    const viaTool = await server.callTool(veg.token, "view_cart", {});
    const viaRest = await server.json("/api/cart", { token: veg.token });
    assert.equal(viaRest.status, 200);
    assert.deepEqual(viaRest.json.cart, viaTool.data.cart);

    // The other user's cart is untouched (ownership scoped by bearer token).
    const jainRest = await server.json("/api/cart", { token: jain.token });
    assert.equal(jainRest.json.cart.item_count, 0);
  });

  await t.test("edit operations, version conflicts, restore bumps and clear", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });

    const first = await addItem(server, user.token, "D0001", 2);
    assert.equal(first.cart.version, 1);
    assert.equal(first.cart.items[0].quantity, 2);
    // Omitted operation is additive.
    const second = await addItem(server, user.token, "D0001", 3);
    assert.equal(second.cart.version, 2);
    assert.equal(second.cart.items[0].quantity, 5);

    // set_quantity replaces the quantity.
    const set = await server.callTool(user.token, "add_to_cart", {
      dish_id: "D0001",
      quantity: 2,
      operation: "set_quantity",
    });
    assert.equal(set.isError, false, JSON.stringify(set.data));
    assert.equal(set.data.cart.version, 3);
    assert.equal(set.data.cart.items[0].quantity, 2);

    // Stale expected_cart_version is rejected without mutation.
    const stale = await server.callTool(user.token, "add_to_cart", {
      dish_id: "D0005",
      quantity: 1,
      expected_cart_version: 2,
    });
    const staleErr = expectToolError(stale, "CART_VERSION_CONFLICT", 409);
    assert.equal(staleErr.details.cart_version, 3);
    assert.equal(staleErr.details.expected_cart_version, 2);
    const afterStale = await server.callTool(user.token, "view_cart", {});
    assert.equal(afterStale.data.cart.version, 3);
    assert.equal(afterStale.data.cart.items.length, 1);

    // Matching expected version applies the edit.
    const matched = await server.callTool(user.token, "add_to_cart", {
      dish_id: "D0005",
      quantity: 1,
      expected_cart_version: 3,
    });
    assert.equal(matched.isError, false, JSON.stringify(matched.data));
    assert.equal(matched.data.cart.version, 4);
    assert.equal(matched.data.cart.item_count, 3);

    // Fractions / zero rejected for set_quantity too.
    for (const quantity of [0, 0.5, 2.5]) {
      const bad = await server.callTool(user.token, "add_to_cart", {
        dish_id: "D0001",
        quantity,
        operation: "set_quantity",
      });
      assert.equal(bad.isError, true, `set_quantity ${quantity}`);
    }

    // Remove one line, then another.
    const removed = await server.callTool(user.token, "add_to_cart", {
      dish_id: "D0005",
      operation: "remove",
    });
    assert.equal(removed.isError, false, JSON.stringify(removed.data));
    assert.equal(removed.data.cart.version, 5);
    assert.deepEqual(removed.data.cart.items.map((i: any) => i.dish_id), ["D0001"]);
    expectToolError(
      await server.callTool(user.token, "add_to_cart", { dish_id: "D0005", operation: "remove" }),
      "NOT_FOUND",
      404,
    );
    const lastRemoved = await server.callTool(user.token, "add_to_cart", {
      dish_id: "D0001",
      operation: "remove",
    });
    assert.equal(lastRemoved.isError, false);
    assert.equal(lastRemoved.data.cart.version, 6);
    assert.equal(lastRemoved.data.cart.restaurant_id, null);
    assert.equal(lastRemoved.data.cart.item_count, 0);

    // Clearing an empty cart is a no-op (no version bump).
    const clearEmpty = await server.callTool(user.token, "add_to_cart", { operation: "clear" });
    assert.equal(clearEmpty.isError, false, JSON.stringify(clearEmpty.data));
    assert.equal(clearEmpty.data.cart.version, 6);

    // Clearing a non-empty cart bumps version and releases the restaurant lock.
    await addItem(server, user.token, "D0001", 1); // v7
    const cleared = await server.callTool(user.token, "add_to_cart", { operation: "clear" });
    assert.equal(cleared.isError, false, JSON.stringify(cleared.data));
    assert.equal(cleared.data.cart.version, 8);
    assert.equal(cleared.data.cart.items.length, 0);
    assert.equal(cleared.data.cart.restaurant_id, null);

    // Editing then restoring the same quantity still advances the version.
    const restoredFlow = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    assert.equal((await addItem(server, restoredFlow.token, "D0001", 1)).cart.version, 1);
    assert.equal((await addItem(server, restoredFlow.token, "D0001", 1)).cart.version, 2);
    const restored = await server.callTool(restoredFlow.token, "add_to_cart", {
      dish_id: "D0001",
      quantity: 1,
      operation: "set_quantity",
    });
    assert.equal(restored.data.cart.version, 3);
    assert.equal(restored.data.cart.items[0].quantity, 1);

    // Removing a line whose dish has become unavailable still works.
    await addItem(server, restoredFlow.token, "D0005", 1); // v4
    await server.handle.db
      .update(dishes)
      .set({ isAvailable: false })
      .where(eq(dishes.id, "D0005"));
    try {
      const removeUnavailable = await server.callTool(restoredFlow.token, "add_to_cart", {
        dish_id: "D0005",
        operation: "remove",
      });
      assert.equal(removeUnavailable.isError, false, JSON.stringify(removeUnavailable.data));
      assert.equal(removeUnavailable.data.cart.version, 5);
      assert.deepEqual(
        removeUnavailable.data.cart.items.map((i: any) => i.dish_id),
        ["D0001"],
      );
    } finally {
      await server.handle.db
        .update(dishes)
        .set({ isAvailable: true })
        .where(eq(dishes.id, "D0005"));
    }

    // Removing a dish from a restaurant that has since closed also works.
    const closedRemove = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, closedRemove.token, "D9505", 1);
    await server.handle.db
      .update(restaurants)
      .set({ isOpen: false })
      .where(eq(restaurants.id, "R905"));
    try {
      const removedClosed = await server.callTool(closedRemove.token, "add_to_cart", {
        dish_id: "D9505",
        operation: "remove",
      });
      assert.equal(removedClosed.isError, false, JSON.stringify(removedClosed.data));
      assert.equal(removedClosed.data.cart.restaurant_id, null);
      assert.equal(removedClosed.data.cart.version, 2);
    } finally {
      await server.handle.db
        .update(restaurants)
        .set({ isOpen: true })
        .where(eq(restaurants.id, "R905"));
    }
  });

  await t.test("request_id makes add_to_cart retries idempotent and rejects reuse", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const first = await addItem(server, user.token, "D0001", 1, { request_id: "add-key-0001" });
    assert.equal(first.cart.version, 1);
    assert.equal(first.cart.items[0].quantity, 1);

    const replay = await addItem(server, user.token, "D0001", 1, { request_id: "add-key-0001" });
    assert.deepEqual(replay, first);

    const cart = await server.callTool(user.token, "view_cart", {});
    assert.equal(cart.data.cart.version, 1);
    assert.equal(cart.data.cart.items[0].quantity, 1);

    // Same key with a different payload must fail.
    const reused = await server.callTool(user.token, "add_to_cart", {
      dish_id: "D0001",
      quantity: 2,
      request_id: "add-key-0001",
    });
    expectToolError(reused, "REQUEST_ID_REUSED", 409);

    // A different user may use the same request_id string independently.
    const other = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const otherAdd = await addItem(server, other.token, "D0001", 2, { request_id: "add-key-0001" });
    assert.equal(otherAdd.cart.items[0].quantity, 2);
  });
});

test("preview, place, confirmation binding, tamper invalidation and high-value gate", async (t) => {
  const server = await startTestServer({ env: FAST_ENV });
  t.after(() => server.close());

  // R902 sits exactly at the Bengaluru city default: distance 0, delivery ₹25.
  await insertFixtureRestaurant(server, {
    id: "R902",
    name: "Controlled Kitchen 902",
    city: "Bengaluru",
    cuisine: "North Indian",
    lat: 12.9716,
    lng: 77.5946,
  });
  await insertFixtureDish(server, {
    id: "D9601",
    restaurant_id: "R902",
    name: "Veg Bowl",
    price_rupees: 250,
    prep_minutes: 12,
  });
  await insertFixtureDish(server, {
    id: "D9603",
    restaurant_id: "R902",
    name: "Paneer Bowl",
    description_raw: "",
    price_rupees: 200,
    allergens: [],
    jain_friendly: false,
  });

  // High-value boundary fixtures: ₹1,999.85, ₹2,000.05, ₹2,000.00.
  await insertFixtureRestaurant(server, {
    id: "R900",
    name: "Boundary Below 900",
    city: "Bengaluru",
    lat: 12.9716 + 0.04,
    lng: 77.5946,
  });
  await insertFixtureDish(server, {
    id: "D9001",
    restaurant_id: "R900",
    name: "Below Boundary Thali",
    price_paise: 185700,
  });
  await insertFixtureRestaurant(server, {
    id: "R901",
    name: "Boundary Above 901",
    city: "Bengaluru",
    lat: 12.9716 + 0.03,
    lng: 77.5946,
  });
  await insertFixtureDish(server, {
    id: "D9002",
    restaurant_id: "R901",
    name: "Above Boundary Thali",
    price_paise: 186100,
  });
  await insertFixtureRestaurant(server, {
    id: "R907",
    name: "Exact Boundary 907",
    city: "Bengaluru",
    lat: 12.9716,
    lng: 77.5946,
  });
  await insertFixtureDish(server, {
    id: "D9701",
    restaurant_id: "R907",
    name: "Exact Boundary Thali",
    price_paise: 187619,
  });

  await t.test("empty preview fails, preview is read-only and placement is atomic", async () => {
    const userA = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const userB = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });

    const emptyPreview = await preview(server, userA.token, true);
    expectToolError(emptyPreview, "CART_EMPTY", 409);

    const added = await addItem(server, userA.token, "D9601", 1);
    assert.equal(added.cart.version, 1);

    const p = await preview(server, userA.token);
    assert.match(p.confirmation_id, /^[0-9a-f-]{36}$/i);
    assert.equal(p.expires_in_seconds, 300);
    assert.equal(p.requires_approval, true);
    assert.equal(p.cart_version, 1);
    assert.match(p.quote_hash, /^[0-9a-f]{64}$/);
    assert.equal(p.total, 292.5);
    assert.equal(p.total_paise, 29250);
    assert.deepEqual(p.fees, {
      subtotal: 250,
      tax: 12.5,
      delivery_fee: 25,
      platform_fee: 5,
      discount: 0,
      total: 292.5,
      currency: "INR",
    });
    assert.equal(p.eta_mins, 16);
    assert.equal(p.requires_high_value_ack, false);
    assert.equal(p.high_value_threshold, 2000);
    assert.equal(p.exceeds_budget, false);
    assert.deepEqual(p.warnings, []);
    assert.equal(p.quote.created_from, "cart");
    assert.equal(p.quote.schema_version, "quote.v1");
    assert.equal(p.quote.fee_schedule_version, "fees.v1");
    const expiryMs = new Date(p.expires_at).getTime();
    assert.ok(Math.abs(expiryMs - (Date.now() + 300_000)) < 15_000);

    // Preview never places and never clears the cart.
    const afterPreviewCart = await server.callTool(userA.token, "view_cart", {});
    assert.equal(afterPreviewCart.data.cart.version, 1);
    assert.equal(afterPreviewCart.data.cart.item_count, 1);
    const ordersBefore = await server.json("/api/orders", { token: userA.token });
    assert.deepEqual(ordersBefore.json.orders, []);

    // Missing/fake confirmation IDs are rejected.
    const fakeId = "00000000-0000-4000-8000-000000000099";
    expectToolError(
      await server.callTool(userA.token, "place_order", { confirmation_id: fakeId }),
      "CONFIRMATION_NOT_FOUND",
      404,
    );
    const malformed = await server.callTool(userA.token, "place_order", {
      confirmation_id: "not-a-uuid",
    });
    assert.equal(malformed.isError, true);

    // Another user cannot spend userA's confirmation, and sees an empty cart.
    expectToolError(
      await server.callTool(userB.token, "place_order", { confirmation_id: p.confirmation_id }),
      "CONFIRMATION_NOT_FOUND",
      404,
    );
    const userBCart = await server.json("/api/cart", { token: userB.token });
    assert.equal(userBCart.json.cart.item_count, 0);

    // Owner places successfully.
    const placed = await server.callTool(userA.token, "place_order", {
      confirmation_id: p.confirmation_id,
    });
    assert.equal(placed.isError, false, JSON.stringify(placed.data));
    const order = placed.data.order;
    assert.match(order.id, /^[0-9a-f-]{36}$/i);
    assert.equal(placed.data.order_id, order.id);
    assert.equal(placed.data.status, "PLACED");
    assert.equal(placed.data.total, 292.5);
    assert.equal(placed.data.currency, "INR");
    assert.equal(placed.data.eta_mins, 16);
    assert.equal(placed.data.cancel_allowed, true);
    assert.equal(order.user_id, userA.userId);
    assert.equal(order.restaurant_id, "R902");
    assert.equal(order.restaurant_name, "Controlled Kitchen 902");
    assert.equal(order.confirmation_id, p.confirmation_id);
    assert.equal(order.events.length, 1);
    assert.equal(order.events[0].seq, 0);
    assert.equal(order.events[0].status, "PLACED");
    assert.deepEqual(
      order.items.map((item: any) => [item.dish_id, item.quantity, item.unit_price]),
      [["D9601", 1, 250]],
    );

    // Cart is cleared and version bumped atomically with the order.
    const cartAfter = await server.callTool(userA.token, "view_cart", {});
    assert.equal(cartAfter.data.cart.item_count, 0);
    assert.equal(cartAfter.data.cart.version, 2);

    // Confirmation is single-use.
    expectToolError(
      await server.callTool(userA.token, "place_order", { confirmation_id: p.confirmation_id }),
      "CONFIRMATION_USED",
      409,
    );

    // REST views are owner scoped and cross-user IDOR is rejected.
    const restOrder = await server.json(`/api/orders/${order.id}`, { token: userA.token });
    assert.equal(restOrder.status, 200);
    assert.equal(restOrder.json.order.id, order.id);
    const restList = await server.json("/api/orders", { token: userA.token });
    assert.equal(restList.json.orders.length, 1);
    assert.equal(restList.json.orders[0].id, order.id);

    expectToolError(
      await server.callTool(userB.token, "track_order", { order_id: order.id }),
      "ORDER_NOT_FOUND",
      404,
    );
    expectToolError(
      await server.callTool(userB.token, "cancel_order", { order_id: order.id }),
      "ORDER_NOT_FOUND",
      404,
    );
    const idorGet = await server.json(`/api/orders/${order.id}`, { token: userB.token });
    assert.equal(idorGet.status, 404);
    assert.equal(idorGet.json.error.code, "ORDER_NOT_FOUND");
    const idorCancel = await server.json(`/api/orders/${order.id}/cancel`, {
      method: "POST",
      token: userB.token,
      body: {},
    });
    assert.equal(idorCancel.status, 404);
    assert.equal(idorCancel.json.error.code, "ORDER_NOT_FOUND");
    const noAuth = await server.json(`/api/orders/${order.id}`);
    assert.equal(noAuth.status, 401);

    // Owner can track, cancel, repeat cancel and see the terminal state.
    const tracked = await server.callTool(userA.token, "track_order", { order_id: order.id });
    assert.equal(tracked.isError, false, JSON.stringify(tracked.data));
    assert.equal(tracked.data.order_id, order.id);
    assert.equal(tracked.data.status, "PLACED");
    assert.equal(tracked.data.cancel_allowed, true);

    const cancelled = await server.callTool(userA.token, "cancel_order", { order_id: order.id });
    assert.equal(cancelled.isError, false, JSON.stringify(cancelled.data));
    assert.equal(cancelled.data.order.status, "CANCELLED");
    assert.equal(cancelled.data.order_id, order.id);
    assert.equal(cancelled.data.status, "CANCELLED");
    assert.equal(cancelled.data.order.cancel_allowed, false);
    const seqs = cancelled.data.order.events.map((e: any) => [e.seq, e.status]);
    assert.deepEqual(seqs.slice(-1), [[1, "CANCELLED"]]);

    const repeat = await server.callTool(userA.token, "cancel_order", { order_id: order.id });
    assert.equal(repeat.isError, false);
    assert.equal(repeat.data.order.status, "CANCELLED");
    const repeatEvents = repeat.data.order.events.map((e: any) => [e.seq, e.status]);
    assert.deepEqual(repeatEvents, seqs);

    // Frozen quote snapshot on the order matches the preview hash material.
    const [orderRow] = await server.handle.db
      .select()
      .from(orders)
      .where(eq(orders.id, order.id));
    assert.equal(orderRow.totalPaise, 29250);
    assert.equal((orderRow.quoteSnapshot as any).quote.schema_version, "quote.v1");
    assert.equal((orderRow.quoteSnapshot as any).quote.total_paise, 29250);
  });

  await t.test("confirmation expiry, place_order replay and key reuse", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, user.token, "D9601", 1);
    const p = await preview(server, user.token);

    // Simulate the confirmation expiring while the user waited.
    await server.handle.db
      .update(orderConfirmations)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(orderConfirmations.id, p.confirmation_id));
    const expired = await server.callTool(user.token, "place_order", {
      confirmation_id: p.confirmation_id,
    });
    const expErr = expectToolError(expired, "CONFIRMATION_EXPIRED", 410);
    assert.ok(expErr.details.expires_at);
    // Cart is intact after an expired attempt.
    const stillThere = await server.callTool(user.token, "view_cart", {});
    assert.equal(stillThere.data.cart.item_count, 1);

    // Fresh preview + idempotent placement.
    const fresh = await preview(server, user.token);
    const args = {
      confirmation_id: fresh.confirmation_id,
      request_id: "place-key-0001",
    };
    const placed = await server.callTool(user.token, "place_order", args);
    assert.equal(placed.isError, false, JSON.stringify(placed.data));
    const replay = await server.callTool(user.token, "place_order", args);
    assert.equal(replay.isError, false, JSON.stringify(replay.data));
    assert.equal(replay.data.order.id, placed.data.order.id);
    assert.equal(replay.data.order_id, placed.data.order_id);

    const list = await server.json("/api/orders", { token: user.token });
    assert.equal(list.json.orders.length, 1);

    // Reusing the request_id with a different confirmation fails without consuming it.
    await addItem(server, user.token, "D9601", 1);
    const second = await preview(server, user.token);
    const reused = await server.callTool(user.token, "place_order", {
      confirmation_id: second.confirmation_id,
      request_id: "place-key-0001",
    });
    expectToolError(reused, "REQUEST_ID_REUSED", 409);
    const secondPlaced = await server.callTool(user.token, "place_order", {
      confirmation_id: second.confirmation_id,
      request_id: "place-key-0002",
    });
    assert.equal(secondPlaced.isError, false, JSON.stringify(secondPlaced.data));
    assert.notEqual(secondPlaced.data.order.id, placed.data.order.id);
    await sleep(5);
  });

  await t.test("any post-preview cart/price/fee/destination/profile/budget change returns CART_MODIFIED", async () => {
    // a) edit then restore: only cart_version changes
    const editor = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, editor.token, "D9601", 1);
    const confEdit = await preview(server, editor.token);
    await addItem(server, editor.token, "D9601", 1); // qty 2, v+1
    const restored = await server.callTool(editor.token, "add_to_cart", {
      dish_id: "D9601",
      quantity: 1,
      operation: "set_quantity",
    });
    assert.equal(restored.isError, false);
    const editErr = expectToolError(
      await server.callTool(editor.token, "place_order", {
        confirmation_id: confEdit.confirmation_id,
      }),
      "CART_MODIFIED",
      409,
    );
    assert.deepEqual(editErr.details.changed_fields, ["cart_version"]);
    assert.equal(editErr.details.requires_new_preview, true);
    assert.equal(editErr.details.previous_total, 292.5);
    assert.equal(editErr.details.current_total, 292.5);

    // b) price change
    const confPrice = await preview(server, editor.token);
    await server.handle.db
      .update(dishes)
      .set({ pricePaise: 26000 })
      .where(eq(dishes.id, "D9601"));
    try {
      const priceErr = expectToolError(
        await server.callTool(editor.token, "place_order", {
          confirmation_id: confPrice.confirmation_id,
        }),
        "CART_MODIFIED",
        409,
      );
      assert.ok(priceErr.details.changed_fields.includes("lines"));
      assert.ok(priceErr.details.changed_fields.includes("subtotal_paise"));
      assert.ok(priceErr.details.changed_fields.includes("total_paise"));
      assert.notEqual(priceErr.details.current_total, priceErr.details.previous_total);
    } finally {
      await server.handle.db
        .update(dishes)
        .set({ pricePaise: 25000 })
        .where(eq(dishes.id, "D9601"));
    }

    // c) delivery fee bucket change by moving the restaurant
    const confFee = await preview(server, editor.token);
    await server.handle.db
      .update(restaurants)
      .set({ lat: 12.9716 + 0.04 })
      .where(eq(restaurants.id, "R902"));
    try {
      const feeErr = expectToolError(
        await server.callTool(editor.token, "place_order", {
          confirmation_id: confFee.confirmation_id,
        }),
        "CART_MODIFIED",
        409,
      );
      assert.ok(feeErr.details.changed_fields.includes("delivery_fee_paise"));
      assert.ok(feeErr.details.changed_fields.includes("total_paise"));
    } finally {
      await server.handle.db
        .update(restaurants)
        .set({ lat: 12.9716 })
        .where(eq(restaurants.id, "R902"));
    }

    // d) destination change that does not alter the fee bucket (R001 is delivery-capped)
    const mover = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, mover.token, "D0005", 1);
    const confDest = await preview(server, mover.token);
    const moved = await server.json("/api/profile", {
      method: "PATCH",
      token: mover.token,
      body: { address_lat: 12.97161 },
    });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.profile.address.version, 2);
    assert.equal(moved.json.profile.profile_version, 1);
    const destErr = expectToolError(
      await server.callTool(mover.token, "place_order", {
        confirmation_id: confDest.confirmation_id,
      }),
      "CART_MODIFIED",
      409,
    );
    assert.deepEqual(destErr.details.changed_fields, ["destination"]);

    // e) profile change (allergen added that the dish does not contain)
    const profiled = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, profiled.token, "D9601", 1);
    const confProfile = await preview(server, profiled.token);
    const patched = await server.json("/api/profile", {
      method: "PATCH",
      token: profiled.token,
      body: { allergens: ["peanut"] },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.profile.profile_version, 2);
    const profileErr = expectToolError(
      await server.callTool(profiled.token, "place_order", {
        confirmation_id: confProfile.confirmation_id,
      }),
      "CART_MODIFIED",
      409,
    );
    assert.ok(profileErr.details.changed_fields.includes("profile"));
    assert.equal(profileErr.details.changed_fields.includes("destination"), false);

    // f) budget warning change (profile version and warnings both move)
    const budgeted = await newUser(server, {
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 1000,
    });
    await addItem(server, budgeted.token, "D9601", 1);
    const confBudget = await preview(server, budgeted.token);
    assert.equal(confBudget.exceeds_budget, false);
    const budgetPatch = await server.json("/api/profile", {
      method: "PATCH",
      token: budgeted.token,
      body: { budget: 100 },
    });
    assert.equal(budgetPatch.status, 200);
    const budgetErr = expectToolError(
      await server.callTool(budgeted.token, "place_order", {
        confirmation_id: confBudget.confirmation_id,
      }),
      "CART_MODIFIED",
      409,
    );
    assert.ok(budgetErr.details.changed_fields.includes("warnings"));
    assert.ok(budgetErr.details.changed_fields.includes("profile"));

    // After a CART_MODIFIED rejection the editor can still re-preview and place.
    const confFinal = await preview(server, editor.token);
    const placedFinal = await server.callTool(editor.token, "place_order", {
      confirmation_id: confFinal.confirmation_id,
    });
    assert.equal(placedFinal.isError, false, JSON.stringify(placedFinal.data));
  });

  await t.test("time-of-use revalidation: closed venue, unavailable dish, new allergen conflict", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, user.token, "D9601", 1);
    const p = await preview(server, user.token);

    // Restaurant flips closed after preview.
    await server.handle.db
      .update(restaurants)
      .set({ isOpen: false })
      .where(eq(restaurants.id, "R902"));
    try {
      expectToolError(
        await server.callTool(user.token, "place_order", { confirmation_id: p.confirmation_id }),
        "RESTAURANT_CLOSED",
        409,
      );
      expectToolError(
        await server.callTool(user.token, "preview_order", {}),
        "RESTAURANT_CLOSED",
        409,
      );
      // Adding another dish from the closed restaurant is also blocked.
      expectToolError(
        await server.callTool(user.token, "add_to_cart", { dish_id: "D9601", quantity: 1 }),
        "RESTAURANT_CLOSED",
        409,
      );
    } finally {
      await server.handle.db
        .update(restaurants)
        .set({ isOpen: true })
        .where(eq(restaurants.id, "R902"));
    }

    // Dish sells out after preview; failures do not consume the confirmation.
    await server.handle.db
      .update(dishes)
      .set({ isAvailable: false })
      .where(eq(dishes.id, "D9601"));
    try {
      expectToolError(
        await server.callTool(user.token, "place_order", { confirmation_id: p.confirmation_id }),
        "DISH_UNAVAILABLE",
        409,
      );
    } finally {
      await server.handle.db
        .update(dishes)
        .set({ isAvailable: true })
        .where(eq(dishes.id, "D9601"));
    }
    // Once the dish is available again the same unconsumed confirmation works.
    const recovered = await server.callTool(user.token, "place_order", {
      confirmation_id: p.confirmation_id,
    });
    assert.equal(recovered.isError, false, JSON.stringify(recovered.data));

    // A new allergen saved after preview makes the dish unsafe at placement.
    const allergenUser = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, allergenUser.token, "D9603", 1);
    const p2 = await preview(server, allergenUser.token);
    assert.equal(p2.total, 200 + 10 + 25 + 5);
    await server.json("/api/profile", {
      method: "PATCH",
      token: allergenUser.token,
      body: { allergens: ["dairy"] },
    });
    const conflict = expectToolError(
      await server.callTool(allergenUser.token, "place_order", {
        confirmation_id: p2.confirmation_id,
      }),
      "ALLERGEN_VIOLATION",
      422,
    );
    assert.deepEqual(conflict.details.allergens, ["dairy"]);
  });

  await t.test("₹2,000 high-value gate is strictly greater and independent of budget", async () => {
    // ₹1,999.85 with a low budget: budget warning true, high-value gate false.
    const belowUser = await newUser(server, {
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 100,
    });
    await addItem(server, belowUser.token, "D9001", 1);
    const belowPreview = await preview(server, belowUser.token);
    assert.equal(belowPreview.total, 1999.85);
    assert.equal(belowPreview.total_paise, 199985);
    assert.equal(belowPreview.requires_high_value_ack, false);
    assert.equal(belowPreview.exceeds_budget, true);
    assert.equal(belowPreview.budget, 100);
    assert.equal(
      belowPreview.warnings.some((w: string) => /2,000|high-value|acknowledg/i.test(w)),
      false,
    );
    assert.ok(belowPreview.warnings.some((w: string) => /budget/i.test(w)));
    assert.equal(belowPreview.fees.delivery_fee, 45);
    assert.equal(belowPreview.quote.warnings.requires_high_value_ack, false);
    assert.equal(belowPreview.quote.warnings.exceeds_budget, true);
    // No high-value confirmation flag is needed despite the budget warning.
    const belowPlaced = await server.callTool(belowUser.token, "place_order", {
      confirmation_id: belowPreview.confirmation_id,
    });
    assert.equal(belowPlaced.isError, false, JSON.stringify(belowPlaced.data));
    assert.equal(belowPlaced.data.total, 1999.85);

    // ₹2,000.05 with a generous budget: requires separate acknowledgement.
    const aboveUser = await newUser(server, {
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 5000,
    });
    await addItem(server, aboveUser.token, "D9002", 1);
    const abovePreview = await preview(server, aboveUser.token);
    assert.equal(abovePreview.total, 2000.05);
    assert.equal(abovePreview.total_paise, 200005);
    assert.equal(abovePreview.requires_high_value_ack, true);
    assert.equal(abovePreview.exceeds_budget, false);
    assert.ok(abovePreview.warnings.some((w: string) => /2,000/.test(w)));
    assert.equal(abovePreview.fees.delivery_fee, 41);

    const blocked = await server.callTool(aboveUser.token, "place_order", {
      confirmation_id: abovePreview.confirmation_id,
    });
    const ackErr = expectToolError(blocked, "HIGH_VALUE_ACK_REQUIRED", 409);
    assert.equal(ackErr.details.total, 2000.05);
    assert.equal(ackErr.details.total_paise, 200005);
    assert.equal(ackErr.details.threshold, 2000);
    assert.equal(ackErr.details.requires_high_value_ack, true);
    // The blocked attempt did not place or consume the confirmation.
    assert.deepEqual((await server.json("/api/orders", { token: aboveUser.token })).json.orders, []);
    const abovePlaced = await server.callTool(aboveUser.token, "place_order", {
      confirmation_id: abovePreview.confirmation_id,
      high_value_confirmed: true,
    });
    assert.equal(abovePlaced.isError, false, JSON.stringify(abovePlaced.data));
    assert.equal(abovePlaced.data.total, 2000.05);

    // ₹2,000.00 exactly requires only ordinary approval.
    const exactUser = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, exactUser.token, "D9701", 1);
    const exactPreview = await preview(server, exactUser.token);
    assert.equal(exactPreview.total, 2000);
    assert.equal(exactPreview.total_paise, 200000);
    assert.equal(exactPreview.requires_high_value_ack, false);
    assert.equal(exactPreview.exceeds_budget, false);
    assert.deepEqual(exactPreview.warnings, []);
    const exactPlaced = await server.callTool(exactUser.token, "place_order", {
      confirmation_id: exactPreview.confirmation_id,
    });
    assert.equal(exactPlaced.isError, false, JSON.stringify(exactPlaced.data));
    assert.equal(exactPlaced.data.total, 2000);
  });

  await t.test("budget crossings via fees, multi-quantity edits, and price changes stay consistent", async () => {
    // 1. Single item whose base price is under the saved budget, but fees push total over.
    const feeUser = await newUser(server, {
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 250,
    });
    await addItem(server, feeUser.token, "D9601", 1);
    const feeCart = await server.callTool(feeUser.token, "view_cart", {});
    assert.equal(feeCart.isError, false);
    const singlePreview = await preview(server, feeUser.token);
    assert.ok(singlePreview.fees.subtotal <= 250, "base price is under budget");
    assert.ok(singlePreview.total > 250, "delivered total crosses budget due to fees");
    assert.equal(singlePreview.exceeds_budget, true);
    assert.equal(singlePreview.budget, 250);
    assert.equal(feeCart.data.cart.exceeds_budget, true);
    assert.ok(singlePreview.warnings.some((w: string) => /budget/i.test(w)));

    // 2. Multi-quantity edit crossing saved budget invalidates prior quote.
    const qtyUser = await newUser(server, {
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 350,
    });
    await addItem(server, qtyUser.token, "D9601", 1);
    const beforeQty = await preview(server, qtyUser.token);
    assert.equal(beforeQty.exceeds_budget, false);
    const editRes = await server.callTool(qtyUser.token, "add_to_cart", {
      dish_id: "D9601",
      quantity: 2,
      operation: "set_quantity",
    });
    assert.equal(editRes.isError, false);
    const staleQty = expectToolError(
      await server.callTool(qtyUser.token, "place_order", {
        confirmation_id: beforeQty.confirmation_id,
      }),
      "CART_MODIFIED",
      409,
    );
    assert.ok(staleQty.details.changed_fields.includes("warnings"));
    const afterQty = await preview(server, qtyUser.token);
    assert.equal(afterQty.exceeds_budget, true);
    assert.ok(afterQty.total > 350);

    // 3. Price change crossing saved budget invalidates quote; fresh preview matches charged total.
    const priceUser = await newUser(server, {
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 350,
    });
    await addItem(server, priceUser.token, "D9601", 1);
    const beforePrice = await preview(server, priceUser.token);
    assert.equal(beforePrice.exceeds_budget, false);
    const [originalDish] = await server.handle.db
      .select({ pricePaise: dishes.pricePaise })
      .from(dishes)
      .where(eq(dishes.id, "D9601"));
    await server.handle.db
      .update(dishes)
      .set({ pricePaise: 40000 })
      .where(eq(dishes.id, "D9601"));
    try {
      const stalePrice = expectToolError(
        await server.callTool(priceUser.token, "place_order", {
          confirmation_id: beforePrice.confirmation_id,
        }),
        "CART_MODIFIED",
        409,
      );
      assert.ok(stalePrice.details.changed_fields.includes("warnings"));
      const freshPreview = await preview(server, priceUser.token);
      assert.equal(freshPreview.exceeds_budget, true);
      const placed = await server.callTool(priceUser.token, "place_order", {
        confirmation_id: freshPreview.confirmation_id,
      });
      assert.equal(placed.isError, false, JSON.stringify(placed.data));
      assert.equal(placed.data.total, freshPreview.total);
    } finally {
      if (originalDish) {
        await server.handle.db
          .update(dishes)
          .set({ pricePaise: originalDish.pricePaise })
          .where(eq(dishes.id, "D9601"));
      }
    }
  });
});
