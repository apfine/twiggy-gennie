import { strict as assert } from "node:assert";
import test from "node:test";
import { eq } from "drizzle-orm";
import { chatSessions } from "../packages/db/src/index.js";
import { startTestServer } from "./helpers.js";

test("an explicit Jain dish request never offers or adds a regular veg substitute", async (t) => {
  const server = await startTestServer({ env: { RATE_EVAL_TOKEN_MAX: "5000", GEMINI_API_KEY: "unused-for-jain-route" } });
  t.after(() => server.close());

  const issued = await server.evalToken({ diet: "veg", allergens: [], city: "Bengaluru" });
  assert.equal(issued.status, 200);
  const response = await server.json("/api/chat", {
    method: "POST",
    token: issued.token,
    body: { message: "Find Jain-friendly Pani Puri in Bengaluru" },
  });

  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.engine, "rule_based");
  assert.equal(response.json.cart.item_count, 0);
  assert.equal(response.json.preview, null);
  assert.match(response.json.reply, /Jain-friendly pani puri/i);
  assert.match(response.json.reply, /Nothing was added/i);
  assert.doesNotMatch(response.json.reply, /regular veg|safe for your saved profile/i);
  assert.ok(response.json.trace.every((entry: { tool: string }) => entry.tool === "search_restaurants"));
});

test("a numbered follow-up resolves against the prior chat options", async (t) => {
  const server = await startTestServer({ env: { RATE_EVAL_TOKEN_MAX: "5000" } });
  t.after(() => server.close());
  const issued = await server.evalToken({ diet: "veg", allergens: [], city: "Bengaluru" });
  const first = await server.json("/api/chat", {
    method: "POST",
    token: issued.token,
    body: { message: "hi" },
  });
  assert.equal(first.status, 200);
  const sessionId = first.json.session_id as string;
  await server.handle.db.update(chatSessions).set({
    state: {
      history: [
        { role: "user", text: "Show me Pav Bhaji" },
        { role: "assistant", text: "1. Urban Junction\n2. Royal Darbar 61 — Pav Bhaji Large, Special" },
      ],
      last_options: [
        { number: 1, restaurant_name: "Urban Junction", dishes: ["Pav Bhaji"] },
        { number: 2, restaurant_name: "Royal Darbar 61", dishes: ["Pav Bhaji (Large)", "Pav Bhaji (Special)"] },
      ],
    },
  }).where(eq(chatSessions.id, sessionId));

  const second = await server.json("/api/chat", {
    method: "POST",
    token: issued.token,
    body: { message: "Option two", session_id: sessionId },
  });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.match(second.json.reply, /Option 2 is Royal Darbar 61/);
  assert.match(second.json.reply, /Which variant and quantity/);
  assert.equal(second.json.cart.item_count, 0);
  assert.equal(second.json.trace.length, 0);
  const [stored] = await server.handle.db.select().from(chatSessions).where(eq(chatSessions.id, sessionId));
  assert.equal((stored.state as any).history.at(-1).text, second.json.reply);
});
