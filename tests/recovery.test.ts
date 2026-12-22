import { strict as assert } from "node:assert";
import test from "node:test";
import { eq, sql } from "drizzle-orm";
import { orders } from "../packages/db/src/index.js";
import {
  insertFixtureDish,
  insertFixtureRestaurant,
  openSse,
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
): Promise<any> {
  const result = await server.callTool(token, "add_to_cart", {
    dish_id: dishId,
    quantity,
  });
  assert.equal(result.isError, false, JSON.stringify(result.data));
  return result.data;
}

async function preview(server: TestServer, token: string): Promise<any> {
  const result = await server.callTool(token, "preview_order", {});
  assert.equal(result.isError, false, JSON.stringify(result.data));
  return result.data;
}

async function placeSimpleOrder(
  server: TestServer,
  token: string,
  dishId = "D9601",
): Promise<{ orderId: string; placed: any }> {
  await addItem(server, token, dishId, 1);
  const p = await preview(server, token);
  const placed = await server.callTool(token, "place_order", {
    confirmation_id: p.confirmation_id,
  });
  assert.equal(placed.isError, false, JSON.stringify(placed.data));
  return { orderId: placed.data.order_id, placed: placed.data };
}

async function setPlacedSecondsAgo(
  server: TestServer,
  orderId: string,
  seconds: number,
): Promise<void> {
  await server.handle.db
    .update(orders)
    .set({ placedAt: new Date(Date.now() - seconds * 1000) })
    .where(eq(orders.id, orderId));
}

async function orderEventRows(
  server: TestServer,
  orderId: string,
): Promise<Array<{ seq: number; status: string }>> {
  const result = (await server.handle.db.execute(sql`
    select seq, status from order_events where order_id = ${orderId} order by seq
  `)) as unknown as { rows?: Array<{ seq: number; status: string }> };
  return (result.rows ?? []).map((row) => ({ seq: Number(row.seq), status: String(row.status) }));
}

function expectToolError(result: ToolResult, code: string, status?: number): Record<string, any> {
  assert.equal(result.isError, true, `expected error ${code}, got ${JSON.stringify(result.data)}`);
  assert.equal(typeof result.data, "object", JSON.stringify(result.data));
  assert.equal(result.data.ok, false);
  assert.equal(result.data.error.code, code, JSON.stringify(result.data.error));
  if (status !== undefined) assert.equal(result.data.error.status, status);
  return result.data.error;
}

async function chat(
  server: TestServer,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: any }> {
  const response = await server.json("/api/chat", {
    method: "POST",
    token,
    body,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, true, JSON.stringify(response.json));
  return response;
}

test("SSE replay, cancellation windows, restart and rule-planner chat flows", async (t) => {
  const server = await startTestServer({ env: FAST_ENV });
  t.after(() => server.close());

  // Distance-0 kitchen for deterministic chat/cart totals: Veg Bowl ₹292.50,
  // Paneer Bowl (2×) = ₹450.00. R901 is a single-dish high-value venue.
  await insertFixtureRestaurant(server, {
    id: "R902",
    name: "Recovery Kitchen 902",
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
  await insertFixtureRestaurant(server, {
    id: "R901",
    name: "Royal Feast 901",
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

  await t.test("SSE streams snapshot + deduplicated order events, resumes, and terminates", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const other = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const { orderId } = await placeSimpleOrder(server, user.token);
    const streamUrl = `${server.base}/api/orders/${orderId}/stream`;

    // Auth and ownership failures are HTTP JSON responses before stream headers.
    const noAuth = await openSse(streamUrl, "");
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.contentType ?? "", /application\/json/);
    const idor = await openSse(streamUrl, other.token);
    assert.equal(idor.status, 404);
    assert.match(idor.contentType ?? "", /application\/json/);

    // First stream: snapshot, then the initial event (seq 0), no duplicates.
    const sse = await openSse(streamUrl, user.token);
    assert.equal(sse.status, 200);
    assert.match(sse.contentType ?? "", /text\/event-stream/);
    await sse.waitFor((events) => events.some((e) => e.event === "order" && e.data.event.seq === 0));
    const snapshot = sse.events.find((e) => e.event === "snapshot");
    assert.ok(snapshot);
    assert.equal(snapshot.data.resumed_from_seq, -1);
    assert.equal(snapshot.data.order.id, orderId);
    assert.equal(snapshot.data.order.status, "PLACED");
    const seq0Events = sse.events.filter((e) => e.event === "order");
    assert.deepEqual(seq0Events.map((e) => e.data.event.seq), [0]);

    // 40s elapsed: ACCEPTED is appended exactly once.
    await setPlacedSecondsAgo(server, orderId, 40);
    await sse.waitFor((events) =>
      events.some((e) => e.event === "order" && e.data.event.seq === 1),
    );
    const accepted = sse.events.find((e) => e.event === "order" && e.data.event.seq === 1);
    assert.ok(accepted);
    assert.equal(accepted.data.event.status, "ACCEPTED");
    assert.equal(accepted.data.order.status, "ACCEPTED");

    // Jump to 310s: both missing stages are reconstructed in seq order.
    await setPlacedSecondsAgo(server, orderId, 310);
    await sse.waitFor((events) =>
      events.some((e) => e.event === "order" && e.data.event.seq === 3),
    );
    const seqsAt310 = sse.events
      .filter((e) => e.event === "order")
      .map((e) => [e.data.event.seq, e.data.event.status]);
    assert.deepEqual(seqsAt310, [
      [0, "PLACED"],
      [1, "ACCEPTED"],
      [2, "PREPARING"],
      [3, "OUT_FOR_DELIVERY"],
    ]);

    // Resume with Last-Event-ID: snapshot always arrives, then only missed events.
    const resumed = await openSse(streamUrl, user.token, { lastEventId: 1 });
    await resumed.waitFor((events) =>
      events.some((e) => e.event === "order" && e.data.event.seq === 3),
    );
    const resumedSnapshot = resumed.events.find((e) => e.event === "snapshot");
    assert.ok(resumedSnapshot);
    assert.equal(resumedSnapshot.data.resumed_from_seq, 1);
    assert.deepEqual(
      resumed.events.filter((e) => e.event === "order").map((e) => e.data.event.seq),
      [2, 3],
    );

    // 610s elapsed: DELIVERED event, then done, then the server closes the stream.
    await setPlacedSecondsAgo(server, orderId, 610);
    await resumed.waitFor((events) => events.some((e) => e.event === "done"));
    const terminalSeqs = resumed.events
      .filter((e) => e.event === "order")
      .map((e) => [e.data.event.seq, e.data.event.status]);
    assert.deepEqual(terminalSeqs, [
      [2, "PREPARING"],
      [3, "OUT_FOR_DELIVERY"],
      [4, "DELIVERED"],
    ]);
    const done = resumed.events.find((e) => e.event === "done");
    assert.ok(done);
    assert.equal(done.data.order.status, "DELIVERED");
    for (let i = 0; i < 40 && !resumed.closed; i += 1) await sleep(25);
    assert.equal(resumed.closed, true);

    // The original stream also terminated cleanly, with no duplicate sequences.
    await sse.waitFor((events) => events.some((e) => e.event === "done"));
    const allSeqs = sse.events.filter((e) => e.event === "order").map((e) => e.data.event.seq);
    assert.deepEqual(allSeqs, [0, 1, 2, 3, 4]);

    // Post-terminal reconnect via query parameter resumes from seq 4 and ends at once.
    const queryResume = await openSse(`${streamUrl}?last_event_id=4`, user.token);
    await queryResume.waitFor((events) => events.some((e) => e.event === "done"));
    const querySnapshot = queryResume.events.find((e) => e.event === "snapshot");
    assert.ok(querySnapshot);
    assert.equal(querySnapshot.data.resumed_from_seq, 4);
    assert.deepEqual(queryResume.events.filter((e) => e.event === "order"), []);
    for (let i = 0; i < 40 && !queryResume.closed; i += 1) await sleep(25);
    assert.equal(queryResume.closed, true);

    // Reconnect without a cursor after delivery replays once each and closes.
    const replayAll = await openSse(streamUrl, user.token);
    await replayAll.waitFor((events) => events.some((e) => e.event === "done"));
    assert.deepEqual(
      replayAll.events.filter((e) => e.event === "order").map((e) => e.data.event.seq),
      [0, 1, 2, 3, 4],
    );
    for (let i = 0; i < 40 && !replayAll.closed; i += 1) await sleep(25);
    assert.equal(replayAll.closed, true);

    // Database has exactly one row per stage sequence.
    const rows = await orderEventRows(server, orderId);
    assert.deepEqual(rows, [
      { seq: 0, status: "PLACED" },
      { seq: 1, status: "ACCEPTED" },
      { seq: 2, status: "PREPARING" },
      { seq: 3, status: "OUT_FOR_DELIVERY" },
      { seq: 4, status: "DELIVERED" },
    ]);
  });

  await t.test("cancellation window boundaries, idempotent repeat and no post-cancel progression", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });

    // 29s (PLACED): cancel succeeds.
    const early = await placeSimpleOrder(server, user.token);
    await setPlacedSecondsAgo(server, early.orderId, 29);
    const cancelEarly = await server.callTool(user.token, "cancel_order", {
      order_id: early.orderId,
    });
    assert.equal(cancelEarly.isError, false, JSON.stringify(cancelEarly.data));
    assert.equal(cancelEarly.data.order.status, "CANCELLED");
    assert.equal(cancelEarly.data.order_id, early.orderId);
    assert.equal(cancelEarly.data.status, "CANCELLED");
    assert.equal(cancelEarly.data.order.cancel_allowed, false);
    assert.deepEqual(
      cancelEarly.data.order.events.map((e: any) => [e.seq, e.status]),
      [
        [0, "PLACED"],
        [1, "CANCELLED"],
      ],
    );

    // CANCELLED never progresses even when the timestamp is far past delivery.
    await setPlacedSecondsAgo(server, early.orderId, 700);
    const trackCancelled = await server.callTool(user.token, "track_order", {
      order_id: early.orderId,
    });
    assert.equal(trackCancelled.isError, false);
    assert.equal(trackCancelled.data.status, "CANCELLED");
    assert.equal(trackCancelled.data.order.cancel_allowed, false);
    assert.deepEqual(
      trackCancelled.data.order.events.map((e: any) => [e.seq, e.status]),
      [
        [0, "PLACED"],
        [1, "CANCELLED"],
      ],
    );
    const repeat = await server.callTool(user.token, "cancel_order", {
      order_id: early.orderId,
    });
    assert.equal(repeat.isError, false);
    assert.equal(repeat.data.already_cancelled, true);
    assert.equal(repeat.data.order.status, "CANCELLED");
    assert.equal((await orderEventRows(server, early.orderId)).length, 2);

    // 31s (ACCEPTED): still cancellable; pre-stages are recorded before CANCELLED.
    const acceptedOrder = await placeSimpleOrder(server, user.token);
    await setPlacedSecondsAgo(server, acceptedOrder.orderId, 31);
    const trackAccepted = await server.callTool(user.token, "track_order", {
      order_id: acceptedOrder.orderId,
    });
    assert.equal(trackAccepted.data.status, "ACCEPTED");
    assert.equal(trackAccepted.data.cancel_allowed, true);
    const cancelAccepted = await server.callTool(user.token, "cancel_order", {
      order_id: acceptedOrder.orderId,
    });
    assert.equal(cancelAccepted.isError, false, JSON.stringify(cancelAccepted.data));
    assert.equal(cancelAccepted.data.order.status, "CANCELLED");
    assert.deepEqual(
      cancelAccepted.data.order.events.map((e: any) => [e.seq, e.status]),
      [
        [0, "PLACED"],
        [1, "ACCEPTED"],
        [2, "CANCELLED"],
      ],
    );
    const repeatAccepted = await server.callTool(user.token, "cancel_order", {
      order_id: acceptedOrder.orderId,
    });
    assert.equal(repeatAccepted.data.already_cancelled, true);
    assert.equal(repeatAccepted.data.order.status, "CANCELLED");

    // 119s (ACCEPTED): still cancellable, without a prior track call.
    const lateAccepted = await placeSimpleOrder(server, user.token);
    await setPlacedSecondsAgo(server, lateAccepted.orderId, 119);
    const cancel119 = await server.callTool(user.token, "cancel_order", {
      order_id: lateAccepted.orderId,
    });
    assert.equal(cancel119.isError, false, JSON.stringify(cancel119.data));
    assert.equal(cancel119.data.order.status, "CANCELLED");
    assert.deepEqual(
      cancel119.data.order.events.map((e: any) => [e.seq, e.status]),
      [
        [0, "PLACED"],
        [1, "ACCEPTED"],
        [2, "CANCELLED"],
      ],
    );

    // 120.2s (PREPARING) and later: window closed, order stays live and progresses.
    const preparing = await placeSimpleOrder(server, user.token);
    await setPlacedSecondsAgo(server, preparing.orderId, 120.2);
    const trackPreparing = await server.callTool(user.token, "track_order", {
      order_id: preparing.orderId,
    });
    assert.equal(trackPreparing.data.status, "PREPARING");
    assert.equal(trackPreparing.data.cancel_allowed, false);
    const closedPreparing = await server.callTool(user.token, "cancel_order", {
      order_id: preparing.orderId,
    });
    const prepErr = expectToolError(closedPreparing, "CANCELLATION_WINDOW_CLOSED", 409);
    assert.equal(prepErr.details.status, "PREPARING");
    assert.equal(prepErr.details.cancel_allowed, false);

    await setPlacedSecondsAgo(server, preparing.orderId, 300.5);
    const closedOut = await server.callTool(user.token, "cancel_order", {
      order_id: preparing.orderId,
    });
    const outErr = expectToolError(closedOut, "CANCELLATION_WINDOW_CLOSED", 409);
    assert.equal(outErr.details.status, "OUT_FOR_DELIVERY");

    await setPlacedSecondsAgo(server, preparing.orderId, 600.5);
    const closedDelivered = await server.callTool(user.token, "cancel_order", {
      order_id: preparing.orderId,
    });
    const deliveredErr = expectToolError(closedDelivered, "CANCELLATION_WINDOW_CLOSED", 409);
    assert.equal(deliveredErr.details.status, "DELIVERED");
    const stillDelivered = await server.callTool(user.token, "track_order", {
      order_id: preparing.orderId,
    });
    assert.equal(stillDelivered.data.status, "DELIVERED");
    assert.equal(stillDelivered.data.order.cancel_allowed, false);
    assert.deepEqual(
      stillDelivered.data.order.events.map((e: any) => [e.seq, e.status]),
      [
        [0, "PLACED"],
        [1, "ACCEPTED"],
        [2, "PREPARING"],
        [3, "OUT_FOR_DELIVERY"],
        [4, "DELIVERED"],
      ],
    );
  });

  await t.test("restart resilience: a new HTTP process on the same DB reconstructs state", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const other = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const { orderId } = await placeSimpleOrder(server, user.token);

    // Open a stream on the old process so it is in-flight when we restart.
    const oldStream = await openSse(`${server.base}/api/orders/${orderId}/stream`, user.token);
    await oldStream.waitFor((events) => events.some((e) => e.event === "order"));
    oldStream.close();

    // Restart the HTTP listener on the same handle/config (DB state survives).
    const newBase = await server.restartHttp();
    assert.notEqual(newBase, "");
    await sleep(50);

    // 130s elapsed -> ACCEPTED and PREPARING are reconstructed on first track.
    await setPlacedSecondsAgo(server, orderId, 130);
    const tracked = await server.callTool(user.token, "track_order", { order_id: orderId });
    assert.equal(tracked.isError, false, JSON.stringify(tracked.data));
    assert.equal(tracked.data.status, "PREPARING");
    assert.deepEqual(
      tracked.data.order.events.map((e: any) => [e.seq, e.status]),
      [
        [0, "PLACED"],
        [1, "ACCEPTED"],
        [2, "PREPARING"],
      ],
    );
    // Repeated tracking inserts nothing new (unique order_id, seq).
    const trackedAgain = await server.callTool(user.token, "track_order", { order_id: orderId });
    assert.equal(trackedAgain.data.order.events.length, 3);
    assert.equal((await orderEventRows(server, orderId)).length, 3);

    // SSE on the restarted process resumes from Last-Event-ID=1 without duplicates.
    const resumed = await openSse(`${newBase}/api/orders/${orderId}/stream`, user.token, {
      lastEventId: 1,
    });
    await resumed.waitFor((events) =>
      events.some((e) => e.event === "order" && e.data.event.seq === 2),
    );
    const restartedSnapshot = resumed.events.find((e) => e.event === "snapshot");
    assert.ok(restartedSnapshot);
    assert.equal(restartedSnapshot.data.resumed_from_seq, 1);
    assert.deepEqual(
      resumed.events.filter((e) => e.event === "order").map((e) => e.data.event.seq),
      [2],
    );

    // Progressing after restart emits seq 3 once.
    await setPlacedSecondsAgo(server, orderId, 310);
    await resumed.waitFor((events) =>
      events.some((e) => e.event === "order" && e.data.event.seq === 3),
    );
    assert.deepEqual(
      resumed.events.filter((e) => e.event === "order").map((e) => e.data.event.seq),
      [2, 3],
    );

    // Ownership still enforced after restart.
    const idor = await openSse(`${newBase}/api/orders/${orderId}/stream`, other.token);
    assert.equal(idor.status, 404);
    resumed.close();
  });

  await t.test("rule planner: ambiguous asks once, conversational edits refresh preview, approval is explicit", async () => {
    const hinglishUser = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });

    // Ambiguous request: no tools, one question.
    const ambiguous = await chat(server, hinglishUser.token, { message: "I'm hungry" });
    assert.equal(ambiguous.json.engine, "rule_based");
    assert.equal(ambiguous.json.degraded, false);
    assert.equal(ambiguous.json.clarification, true);
    assert.equal(ambiguous.json.awaiting_confirmation, false);
    assert.equal(ambiguous.json.trace.length, 0);
    assert.match(ambiguous.json.reply, /\?/);
    assert.match(ambiguous.json.session_id, /^[0-9a-f-]{36}$/i);
    const sessionId = ambiguous.json.session_id as string;

    // Session ownership: another user cannot reuse this session id.
    const intruder = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const stolen = await server.json("/api/chat", {
      method: "POST",
      token: intruder.token,
      body: { message: "mujhe ek plate paneer chahiye", session_id: sessionId },
    });
    assert.equal(stolen.status, 404);
    assert.equal(stolen.json.error.code, "NOT_FOUND");

    // Hinglish actionable request: search -> add -> preview only, never place.
    const first = await chat(server, hinglishUser.token, {
      session_id: sessionId,
      message: "mujhe ek plate paneer chahiye",
    });
    assert.equal(first.json.engine, "rule_based");
    assert.equal(first.json.clarification, false);
    assert.equal(first.json.awaiting_confirmation, true);
    assert.equal(first.json.requires_high_value_ack, false);
    assert.equal(first.json.pending_total, 240);
    assert.equal(first.json.order, null);
    assert.equal(first.json.preview.total, 240);
    assert.equal(first.json.pending_confirmation_id, first.json.preview.confirmation_id);
    assert.ok(first.json.pending_expires_at);
    assert.deepEqual(
      first.json.trace.map((entry: any) => entry.tool),
      ["search_restaurants", "add_to_cart", "preview_order"],
    );
    for (const entry of first.json.trace) {
      assert.equal(entry.outcome, "ok");
      assert.equal(typeof entry.duration_ms, "number");
      assert.equal(typeof entry.step, "number");
      assert.equal(entry.args.token, undefined);
    }
    assert.match(first.json.reply, /^Theek hai!/);
    assert.match(first.json.reply, /240\.00/);
    assert.match(first.json.reply, /Reply "yes"/);
    assert.equal(first.json.cart.items[0].dish_id, "D9603");
    assert.equal(first.json.cart.items[0].quantity, 1);
    const conf1 = first.json.pending_confirmation_id;

    // Explicit approval is still pending: no order exists yet.
    assert.equal(
      (await server.json("/api/orders", { token: hinglishUser.token })).json.orders.length,
      0,
    );

    // Hinglish correction updates quantity and refreshes the confirmation.
    const corrected = await chat(server, hinglishUser.token, {
      session_id: sessionId,
      message: "do nahi, ek kar do",
    });
    assert.equal(corrected.json.awaiting_confirmation, true);
    assert.equal(corrected.json.order, null);
    assert.equal(corrected.json.pending_total, 240);
    assert.notEqual(corrected.json.pending_confirmation_id, conf1);
    assert.match(corrected.json.reply, /^Theek hai! Updated to 1\./);
    const editTrace = corrected.json.trace.find((entry: any) => entry.tool === "add_to_cart");
    assert.equal(editTrace.args.operation, "set_quantity");
    assert.equal(editTrace.args.dish_id, "D9603");
    assert.equal(editTrace.args.quantity, 1);
    assert.equal(
      corrected.json.trace[corrected.json.trace.length - 1].tool,
      "preview_order",
    );
    assert.equal(
      (await server.json("/api/orders", { token: hinglishUser.token })).json.orders.length,
      0,
    );

    // "haan" approves the pending quote and places exactly one order.
    const placed = await chat(server, hinglishUser.token, {
      session_id: sessionId,
      message: "haan",
    });
    assert.equal(placed.json.order.status, "PLACED");
    assert.equal(placed.json.order.total, 240);
    assert.equal(placed.json.awaiting_confirmation, false);
    assert.equal(placed.json.pending_confirmation_id, null);
    assert.equal(placed.json.cart.item_count, 0);
    assert.ok(placed.json.trace.some((entry: any) => entry.tool === "place_order"));
    assert.match(placed.json.reply, /Order placed/);
    assert.equal(
      (await server.json("/api/orders", { token: hinglishUser.token })).json.orders.length,
      1,
    );

    // English quantity edit via "make it two" refreshes preview total to ₹450.
    const englishUser = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const start = await chat(server, englishUser.token, {
      message: "mujhe ek plate paneer chahiye",
    });
    const session2 = start.json.session_id as string;
    const two = await chat(server, englishUser.token, {
      session_id: session2,
      message: "make it two",
    });
    assert.equal(two.json.awaiting_confirmation, true);
    assert.equal(two.json.pending_total, 450);
    assert.equal(two.json.preview.total, 450);
    assert.match(two.json.reply, /Updated to 2\./);
    assert.match(two.json.reply, /450\.00/);
    const twoTrace = two.json.trace.find((entry: any) => entry.tool === "add_to_cart");
    assert.equal(twoTrace.args.operation, "set_quantity");
    assert.equal(twoTrace.args.quantity, 2);
    const placedTwo = await chat(server, englishUser.token, {
      session_id: session2,
      message: "yes",
    });
    assert.equal(placedTwo.json.order.total, 450);
    assert.equal(placedTwo.json.order.items[0].quantity, 2);

    // Declining clears pending approval and keeps the cart untouched.
    const decliner = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const pending = await chat(server, decliner.token, {
      message: "mujhe ek plate paneer chahiye",
    });
    const declined = await chat(server, decliner.token, {
      session_id: pending.json.session_id,
      message: "no",
    });
    assert.equal(declined.json.awaiting_confirmation, false);
    assert.equal(declined.json.order, null);
    assert.equal(declined.json.cart.item_count, 1);
    assert.match(declined.json.reply, /won't place it/);
    assert.equal(
      (await server.json("/api/orders", { token: decliner.token })).json.orders.length,
      0,
    );
  });

  await t.test("rule planner: high-value total needs exact-total confirmation, not just 'yes'", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const previewResponse = await chat(server, user.token, {
      message: "order from Royal Feast 901",
    });
    assert.equal(previewResponse.json.awaiting_confirmation, true);
    assert.equal(previewResponse.json.requires_high_value_ack, true);
    assert.equal(previewResponse.json.pending_total, 2000.05);
    assert.equal(previewResponse.json.preview.total, 2000.05);
    assert.equal(previewResponse.json.preview.requires_high_value_ack, true);
    assert.match(previewResponse.json.reply, /2,000\.05/);
    assert.match(previewResponse.json.reply, /confirm 2000\.05/);
    const sessionId = previewResponse.json.session_id as string;
    const confirmationId = previewResponse.json.pending_confirmation_id as string;

    // "yes" is not enough above ₹2,000.
    const yes = await chat(server, user.token, { session_id: sessionId, message: "yes" });
    assert.equal(yes.json.order, null);
    assert.equal(yes.json.awaiting_confirmation, true);
    assert.equal(yes.json.requires_high_value_ack, true);
    assert.equal(yes.json.pending_confirmation_id, confirmationId);
    assert.match(yes.json.reply, /exact amount|confirm 2000\.05/);
    assert.equal(
      yes.json.trace.some((entry: any) => entry.tool === "place_order"),
      false,
    );
    assert.equal(
      (await server.json("/api/orders", { token: user.token })).json.orders.length,
      0,
    );

    // A wrong amount still does not place.
    const wrongAmount = await chat(server, user.token, {
      session_id: sessionId,
      message: "confirm 2000",
    });
    assert.equal(wrongAmount.json.order, null);
    assert.equal(wrongAmount.json.awaiting_confirmation, true);
    assert.equal(
      (await server.json("/api/orders", { token: user.token })).json.orders.length,
      0,
    );

    // Confirming the exact total places with high_value_confirmed=true.
    const confirmed = await chat(server, user.token, {
      session_id: sessionId,
      message: "confirm 2000.05",
    });
    assert.equal(confirmed.json.order.status, "PLACED");
    assert.equal(confirmed.json.order.total, 2000.05);
    assert.equal(confirmed.json.awaiting_confirmation, false);
    assert.ok(confirmed.json.trace.some((entry: any) => entry.tool === "place_order"));
    assert.match(confirmed.json.reply, /Order placed/);
    assert.equal(
      (await server.json("/api/orders", { token: user.token })).json.orders.length,
      1,
    );
  });

  await t.test("POST /api/chat/approve binds displayed total, ownership and high-value ack", async () => {
    const user = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const other = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const chatStart = await chat(server, user.token, {
      message: "mujhe ek plate paneer chahiye",
    });
    const sessionId = chatStart.json.session_id as string;
    const confirmationId = chatStart.json.pending_confirmation_id as string;
    assert.equal(chatStart.json.pending_total, 240);

    // Displayed total mismatch aborts without placing or consuming.
    const wrongTotal = await server.json("/api/chat/approve", {
      method: "POST",
      token: user.token,
      body: { confirmation_id: confirmationId, displayed_total: 241 },
    });
    assert.equal(wrongTotal.status, 409);
    assert.equal(wrongTotal.json.error.code, "CART_MODIFIED");
    assert.equal(wrongTotal.json.error.details.displayed_total, 241);
    assert.equal(wrongTotal.json.error.details.quoted_total, 240);
    assert.equal(wrongTotal.json.error.details.requires_new_preview, true);
    assert.equal(
      (await server.json("/api/orders", { token: user.token })).json.orders.length,
      0,
    );

    // Another account and a fake UUID cannot approve this confirmation.
    const foreign = await server.json("/api/chat/approve", {
      method: "POST",
      token: other.token,
      body: { confirmation_id: confirmationId, displayed_total: 240 },
    });
    assert.equal(foreign.status, 404);
    assert.equal(foreign.json.error.code, "CONFIRMATION_NOT_FOUND");
    const fake = await server.json("/api/chat/approve", {
      method: "POST",
      token: user.token,
      body: {
        confirmation_id: "00000000-0000-4000-8000-000000000099",
        displayed_total: 240,
      },
    });
    assert.equal(fake.status, 404);
    assert.equal(fake.json.error.code, "CONFIRMATION_NOT_FOUND");

    // Exact displayed total approves and places through the real MCP client.
    const approved = await server.json("/api/chat/approve", {
      method: "POST",
      token: user.token,
      body: { confirmation_id: confirmationId, displayed_total: 240 },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.ok, true);
    assert.equal(approved.json.order.status, "PLACED");
    assert.equal(approved.json.order.total, 240);
    assert.equal(approved.json.cart.item_count, 0);
    assert.ok(approved.json.trace.some((entry: any) => entry.tool === "place_order"));

    // Replay fails as CONFIRMATION_USED.
    const replay = await server.json("/api/chat/approve", {
      method: "POST",
      token: user.token,
      body: { confirmation_id: confirmationId, displayed_total: 240 },
    });
    assert.equal(replay.status, 409);
    assert.equal(replay.json.error.code, "CONFIRMATION_USED");

    // Pending approval was cleared from the chat session; "yes" places nothing new.
    const after = await chat(server, user.token, { session_id: sessionId, message: "yes" });
    assert.equal(after.json.order, null);
    assert.equal(
      (await server.json("/api/orders", { token: user.token })).json.orders.length,
      1,
    );

    // High-value approval requires high_value_confirmed: true as well.
    const hvUser = await newUser(server, { diet: "veg", allergens: [], city: "Bengaluru" });
    const hvChat = await chat(server, hvUser.token, { message: "order from Royal Feast 901" });
    const hvConfirmation = hvChat.json.pending_confirmation_id as string;
    assert.equal(hvChat.json.pending_total, 2000.05);
    assert.equal(hvChat.json.requires_high_value_ack, true);

    const hvMissing = await server.json("/api/chat/approve", {
      method: "POST",
      token: hvUser.token,
      body: { confirmation_id: hvConfirmation, displayed_total: 2000.05 },
    });
    assert.equal(hvMissing.status, 409);
    assert.equal(hvMissing.json.error.code, "HIGH_VALUE_ACK_REQUIRED");
    assert.equal(hvMissing.json.error.details.total_paise, 200005);
    assert.equal(
      (await server.json("/api/orders", { token: hvUser.token })).json.orders.length,
      0,
    );

    const hvApproved = await server.json("/api/chat/approve", {
      method: "POST",
      token: hvUser.token,
      body: {
        confirmation_id: hvConfirmation,
        displayed_total: 2000.05,
        high_value_confirmed: true,
      },
    });
    assert.equal(hvApproved.status, 200, JSON.stringify(hvApproved.json));
    assert.equal(hvApproved.json.order.status, "PLACED");
    assert.equal(hvApproved.json.order.total, 2000.05);
    assert.equal(
      (await server.json("/api/orders", { token: hvUser.token })).json.orders.length,
      1,
    );
  });
});
