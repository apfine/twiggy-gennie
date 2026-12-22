import { startTestServer } from "../tests/helpers.js";

async function main() {
  const server = await startTestServer({
    env: { RATE_EVAL_TOKEN_MAX: "5000", RATE_AUTH_MAX: "5000", CHAT_ENGINE: "rule_based" },
  });
  try {
    for (const [label, profile, args] of [
      ["bengaluru veg peanut spicy<300 eta30 spice4", { diet: "veg", allergens: ["peanut"], city: "Bengaluru" }, { max_total: 300, max_eta: 30, min_spice_level: 4, limit: 10 }],
      ["bengaluru veg<300 eta30 spice3", { diet: "veg", allergens: ["peanut"], city: "Bengaluru" }, { max_total: 300, max_eta: 30, min_spice_level: 3, limit: 10 }],
      ["bengaluru veg<300 eta30 any", { diet: "veg", allergens: ["peanut"], city: "Bengaluru" }, { max_total: 300, max_eta: 30, limit: 10 }],
      ["bengaluru veg<300 spice4", { diet: "veg", allergens: ["peanut"], city: "Bengaluru" }, { max_total: 300, min_spice_level: 4, limit: 10 }],
      ["bengaluru veg eta30 spice4", { diet: "veg", allergens: ["peanut"], city: "Bengaluru" }, { max_eta: 30, min_spice_level: 4, limit: 10 }],
    ] as Array<[string, any, any]>) {
      const ev = await server.evalToken(profile);
      const res = await server.callTool(ev.token, "search_restaurants", args);
      const results = (res.data.results ?? []) as any[];
      console.log(label, "count", res.data.count, "excluded", res.data.excluded_unsafe_dishes);
      for (const r of results.slice(0, 5)) {
        console.log("  ", r.id, r.name, r.distance_km, r.eta_mins, r.dishes.slice(0, 3).map((d: any) => `${d.id}:${d.name}:${d.price}:sp${d.spice_level}:eta${d.eta_mins}:tot${d.delivered_total}`).join(" | "));
      }
    }
    // Pune paneer search
    const evP = await server.evalToken({ diet: "veg", allergens: [], city: "Pune", budget: 400 });
    for (const args of [
      { query: "paneer", limit: 20 },
      { query: "paneer", cuisine: "North Indian", limit: 20 },
      { query: "paneer", cuisine: "Chinese", limit: 20 },
      { query: "biryani", limit: 20 },
      { query: "chicken", limit: 20 },
    ]) {
      const res = await server.callTool(evP.token, "search_restaurants", args);
      const results = (res.data.results ?? []) as any[];
      console.log("PUNE", JSON.stringify(args), "count", res.data.count, "matching", res.data.matching_dishes);
      for (const r of results.slice(0, 6)) {
        console.log("  ", r.id, r.name, r.cuisine, r.distance_km, r.dishes.slice(0, 4).map((d: any) => `${d.id}:${d.name}:${d.price}:tot${d.delivered_total}`).join(" | "));
      }
    }
  } finally {
    await server.close();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
