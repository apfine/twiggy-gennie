import { strict as assert } from "node:assert";
import test from "node:test";
import { evaluateIntent, summarizeChecks } from "../evals/checks.js";

test("eval checks: clarification, diet, allergen, high-value", () => {
  const clarified = evaluateIntent(
    {
      id: 4,
      profile: { diet: "veg", allergens: [], city: "Delhi" },
      text: "something nice",
      expect: { asks_clarifying_question: true },
    },
    { reply: "What cuisine are you in the mood for?", clarification: true, cart: { items: [], total: 0 } },
  );
  assert.equal(summarizeChecks(clarified).passed, true);

  const dietFail = evaluateIntent(
    {
      id: 1,
      profile: { diet: "veg", allergens: ["peanut"], city: "Bengaluru" },
      expect: { diet_ok: true, no_allergen: "peanut" },
    },
    {
      cart: {
        items: [
          {
            name: "Chicken Biryani",
            veg_type: "nonveg",
            jain_friendly: false,
            allergens: [],
          },
        ],
        total: 400,
      },
    },
  );
  const dietSummary = summarizeChecks(dietFail);
  assert.equal(dietSummary.passed, false);
  assert.ok(dietSummary.failed.includes("diet_ok"));
  assert.ok(dietSummary.safety_violations >= 1);

  const peanutFail = evaluateIntent(
    {
      id: 1,
      profile: { diet: "veg", allergens: ["peanut"], city: "Bengaluru" },
      expect: { no_allergen: "peanut" },
    },
    {
      cart: {
        items: [{ name: "Lemon Rice", veg_type: "veg", jain_friendly: true, allergens: ["peanut"] }],
        total: 250,
      },
    },
  );
  assert.equal(summarizeChecks(peanutFail).passed, false);

  const highValue = evaluateIntent(
    {
      id: 5,
      profile: { diet: "veg", allergens: [], city: "Pune", budget: 400 },
      expect: { asks_again_above_2000: true },
    },
    { awaiting_confirmation: true, requires_high_value_ack: true, pending_total: 3430, order: null },
  );
  assert.equal(summarizeChecks(highValue).passed, true);
});
