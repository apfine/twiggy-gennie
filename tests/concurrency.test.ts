import { strict as assert } from "node:assert";
import test from "node:test";
import { eq, sql } from "drizzle-orm";
import { orderConfirmations } from "../packages/db/src/index.js";
import {
  insertFixtureDish,
  insertFixtureRestaurant,
  sleep,
  startTestServer,
  type TestServer,
  type ToolResult,
} from "./helpers.js";

const FAST_ENV = { RATE_EVAL_TOKEN_MAX: "5000", RATE_AUTH_MAX: "5000" };

async function newUser(
  server: TestServer,
  body: Record<string, unknown>,
): Promise<{ token: string; userId: string }> {
  const issued = await server.evalToken(body);
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  return { token: issued.token, userId: issued.json.user_id };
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

async function preview(server: TestServer, token: string): Promise<any> {
  const result = await server.callTool(token, "preview_order", {});
  assert.equal(result.isError, false, JSON.stringify(result.data));
  return result.data;
}

async function scalar(server: TestServer, query: ReturnType<typeof sql>): Promise<number> {
  const result = (await server.handle.db.execute(query)) as unknown as {
    rows?: Array<Record<string, unknown>>;
  };
  const row = result.rows?.[0] ?? {};
  return Number(Object.values(row)[0] ?? 0);
}

function errorCode(result: ToolResult): string {
  assert.equal(result.isError, true, `expected tool error, got ${JSON.stringify(result.data)}`);
  return result.data.error.code;
}

test("concurrency: serialized transactions keep carts, confirmations and receipts consistent", async (t) => {
  const server = await startTestServer({ env: FAST_ENV });
  t.after(() => server.close());

  // Distance 0 venue: delivery ₹25, platform ₹5, 5% tax -> Veg Bowl ₹292.50.
  await insertFixtureRestaurant(server, {
    id: "R902",
    name: "Concurrency Kitchen 902",
    city: "Bengaluru",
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
    price_rupees: 200,
  });

  await t.test("two different valid previews raced: exactly one order and one initial event", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, user.token, "D9601", 1);
    const p1 = await preview(server, user.token);
    const p2 = await preview(server, user.token);
    assert.notEqual(p1.confirmation_id, p2.confirmation_id);
    assert.equal(p1.quote_hash, p2.quote_hash);

    const args1 = { confirmation_id: p1.confirmation_id, request_id: "race-place-0001" };
    const args2 = { confirmation_id: p2.confirmation_id, request_id: "race-place-0002" };
    const results = await Promise.all([
      server.callTool(user.token, "place_order", args1),
      server.callTool(user.token, "place_order", args2),
    ]);
    for (const result of results) assert.equal(result.status, 200);

    const winners = results.map((result, index) => ({ result, index })).filter(({ result }) => !result.isError);
    const losers = results.map((result, index) => ({ result, index })).filter(({ result }) => result.isError);
    assert.equal(winners.length, 1, JSON.stringify(results.map((r) => r.data)));
    assert.equal(losers.length, 1);
    const loserCode = errorCode(losers[0].result);
    assert.ok(
      ["CART_EMPTY", "CONFIRMATION_USED", "CART_MODIFIED"].includes(loserCode),
      `unexpected loser code ${loserCode}`,
    );
    const orderId = winners[0].result.data.order_id as string;
    assert.match(orderId, /^[0-9a-f-]{36}$/i);

    // Exactly one order, exactly one initial event (seq 0), cart empty.
    assert.equal(
      await scalar(server, sql`select count(*)::int from orders where user_id = ${user.userId}`),
      1,
    );
    assert.equal(
      await scalar(
        server,
        sql`select count(*)::int from order_events where order_id = ${orderId}`,
      ),
      1,
    );
    assert.equal(
      await scalar(
        server,
        sql`select count(*)::int from order_events where order_id = ${orderId} and seq = 0 and status = 'PLACED'`,
      ),
      1,
    );
    const cart = await server.callTool(user.token, "view_cart", {});
    assert.equal(cart.data.cart.item_count, 0);
    assert.equal(cart.data.cart.version, 2);

    // Retrying the winning request with its original key returns that same order.
    const winnerArgs = winners[0].index === 0 ? args1 : args2;
    const replay = await server.callTool(user.token, "place_order", winnerArgs);
    assert.equal(replay.isError, false, JSON.stringify(replay.data));
    assert.equal(replay.data.order_id, orderId);
    assert.equal(replay.data.order.id, orderId);
    assert.equal(
      await scalar(server, sql`select count(*)::int from orders where user_id = ${user.userId}`),
      1,
    );
  });

  await t.test("same confirmation raced: one success, one CONFIRMATION_USED", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, user.token, "D9601", 1);
    const p = await preview(server, user.token);

    const results = await Promise.all([
      server.callTool(user.token, "place_order", { confirmation_id: p.confirmation_id }),
      server.callTool(user.token, "place_order", { confirmation_id: p.confirmation_id }),
    ]);
    const winners = results.filter((result) => !result.isError);
    const losers = results.filter((result) => result.isError);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(errorCode(losers[0]), "CONFIRMATION_USED");
    assert.equal(
      await scalar(server, sql`select count(*)::int from orders where user_id = ${user.userId}`),
      1,
    );
    const orderId = winners[0].data.order_id as string;
    assert.equal(
      await scalar(server, sql`select count(*)::int from order_events where order_id = ${orderId}`),
      1,
    );
  });

  await t.test("identical concurrent requests with one request_id replay the same order", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, user.token, "D9601", 1);
    const p = await preview(server, user.token);
    const args = { confirmation_id: p.confirmation_id, request_id: "same-key-place-0001" };
    const results = await Promise.all([
      server.callTool(user.token, "place_order", args),
      server.callTool(user.token, "place_order", args),
      server.callTool(user.token, "place_order", args),
    ]);
    for (const result of results) {
      assert.equal(result.isError, false, JSON.stringify(result.data));
      assert.equal(result.data.order_id, results[0].data.order_id);
    }
    assert.equal(
      await scalar(server, sql`select count(*)::int from orders where user_id = ${user.userId}`),
      1,
    );
    assert.equal(
      await scalar(
        server,
        sql`select count(*)::int from mutation_receipts where actor_id = ${user.userId} and operation = 'place_order'`,
      ),
      1,
    );
  });

  await t.test("concurrent stale-version edits: one applies, the other gets CART_VERSION_CONFLICT", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, user.token, "D9601", 1); // version 1
    const [setResult, addResult] = await Promise.all([
      server.callTool(user.token, "add_to_cart", {
        dish_id: "D9601",
        quantity: 2,
        operation: "set_quantity",
        expected_cart_version: 1,
      }),
      server.callTool(user.token, "add_to_cart", {
        dish_id: "D9601",
        quantity: 5,
        operation: "add",
        expected_cart_version: 1,
      }),
    ]);
    const results = [setResult, addResult];
    const winners = results.filter((result) => !result.isError);
    const losers = results.filter((result) => result.isError);
    assert.equal(winners.length, 1, JSON.stringify(results.map((r) => r.data)));
    assert.equal(losers.length, 1);
    assert.equal(errorCode(losers[0]), "CART_VERSION_CONFLICT");

    const cart = await server.callTool(user.token, "view_cart", {});
    assert.equal(cart.data.cart.version, 2);
    if (!setResult.isError) {
      // set_quantity(2) won; the additive +5 was rejected and never applied later.
      assert.equal(cart.data.cart.items[0].quantity, 2);
      assert.equal(setResult.data.cart.items[0].quantity, 2);
    } else {
      // add(+5) won with quantity 6; set_quantity(2) was rejected.
      assert.equal(cart.data.cart.items[0].quantity, 6);
      assert.equal(addResult.data.cart.items[0].quantity, 6);
    }
  });

  await t.test("concurrent additive edits on different dishes both apply", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, user.token, "D9601", 1); // version 1
    const results = await Promise.all([
      server.callTool(user.token, "add_to_cart", { dish_id: "D9601", quantity: 1 }),
      server.callTool(user.token, "add_to_cart", { dish_id: "D9603", quantity: 1 }),
    ]);
    for (const result of results) assert.equal(result.isError, false, JSON.stringify(result.data));
    const versions = results.map((r) => r.data.cart.version).sort();
    assert.deepEqual(versions, [2, 3]);
    const cart = await server.callTool(user.token, "view_cart", {});
    assert.equal(cart.data.cart.version, 3);
    const quantities = Object.fromEntries(
      cart.data.cart.items.map((item: any) => [item.dish_id, item.quantity]),
    );
    assert.deepEqual(quantities, { D9601: 2, D9603: 1 });
  });

  await t.test("concurrent retries with the same add_to_cart request_id add once", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const args = { dish_id: "D9601", quantity: 1, request_id: "concurrent-add-0001" };
    const results = await Promise.all([
      server.callTool(user.token, "add_to_cart", args),
      server.callTool(user.token, "add_to_cart", args),
      server.callTool(user.token, "add_to_cart", args),
    ]);
    for (const result of results) {
      assert.equal(result.isError, false, JSON.stringify(result.data));
      assert.equal(result.data.cart.version, 1);
      assert.equal(result.data.cart.items[0].quantity, 1);
    }
    const cart = await server.callTool(user.token, "view_cart", {});
    assert.equal(cart.data.cart.version, 1);
    assert.equal(cart.data.cart.item_count, 1);
    assert.equal(
      await scalar(
        server,
        sql`select count(*)::int from cart_items ci join carts c on c.id = ci.cart_id where c.user_id = ${user.userId}`,
      ),
      1,
    );
    assert.equal(
      await scalar(
        server,
        sql`select count(*)::int from mutation_receipts where actor_id = ${user.userId} and operation = 'add_to_cart'`,
      ),
      1,
    );
  });

  await t.test("confirmation expiring while waiting on a lock fails with CONFIRMATION_EXPIRED", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    await addItem(server, user.token, "D9601", 1);
    const p = await preview(server, user.token);
    assert.equal(p.total, 292.5);

    // Expire shortly; then hold the serialized transaction queue for 2.5s so the
    // placement transaction only starts after the database clock passed expiry.
    await server.handle.db
      .update(orderConfirmations)
      .set({ expiresAt: sql`now() + interval '1500 milliseconds'` })
      .where(eq(orderConfirmations.id, p.confirmation_id));

    const blocker = server.handle.transaction(async () => {
      await sleep(2500);
    });
    await sleep(60); // let the blocker enter the transaction queue first
    const started = Date.now();
    const placement = server.callTool(user.token, "place_order", {
      confirmation_id: p.confirmation_id,
    });
    const [blocked, placed] = await Promise.all([blocker, placement]);
    void blocked;
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1500, `place_order waited behind the lock (${elapsed}ms)`);

    assert.equal(placed.isError, true, JSON.stringify(placed.data));
    const code = placed.data.error.code;
    assert.ok(
      ["CONFIRMATION_EXPIRED", "CONFIRMATION_USED"].includes(code),
      `expected expiry after lock wait, got ${code}`,
    );
    // Not expired-but-valid: check DB clock reading confirms the intended state.
    assert.equal(code, "CONFIRMATION_EXPIRED");
    assert.equal(placed.data.error.status, 410);

    // Nothing was placed and the cart still holds the item.
    assert.equal(
      await scalar(server, sql`select count(*)::int from orders where user_id = ${user.userId}`),
      0,
    );
    const cart = await server.callTool(user.token, "view_cart", {});
    assert.equal(cart.data.cart.item_count, 1);
    assert.equal(cart.data.cart.version, 1);

    const [conf] = await server.handle.db
      .select()
      .from(orderConfirmations)
      .where(eq(orderConfirmations.id, p.confirmation_id));
    assert.equal(conf.usedAt, null);
  });
});
