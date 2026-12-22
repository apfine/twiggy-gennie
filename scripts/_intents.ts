import { readFileSync } from "node:fs";
import path from "node:path";
import { startTestServer } from "../tests/helpers.js";

interface Intent {
  id: number;
  profile: { diet: string; allergens: string[]; city: string; budget?: number };
  text: string;
  expect: Record<string, unknown>;
}

async function main() {
  const intents = JSON.parse(
    readFileSync(path.resolve(".data/twiggy_genie_v1/intents.json"), "utf8"),
  ) as Intent[];
  const server = await startTestServer({
    env: { RATE_EVAL_TOKEN_MAX: "5000", RATE_AUTH_MAX: "5000", CHAT_ENGINE: "rule_based" },
  });
  try {
    for (const intent of intents) {
      const ev = await server.evalToken(intent.profile);
      const res = await server.json("/api/chat", {
        method: "POST",
        token: ev.token,
        body: { message: intent.text },
      });
      const r = res.json;
      const preview = r.preview;
      const cart = r.cart;
      const items = (cart?.items ?? []) as Array<{ dish_id: string; name: string; allergens: string[]; veg_type: string; jain_friendly: boolean; quantity: number }>;
      const info = {
        id: intent.id,
        status: res.status,
        engine: r.engine,
        awaiting: r.awaiting_confirmation,
        hv: r.requires_high_value_ack,
        total: preview?.total ?? cart?.total ?? null,
        eta: preview?.eta_mins ?? null,
        items: items.map((i) => `${i.dish_id}:${i.veg_type}${i.jain_friendly ? "/j" : ""}:${i.allergens.join("+")}x${i.quantity}`),
        clarification: r.clarification,
        order: r.order ? "ORDER" : null,
        tools: (r.trace ?? []).map((t: any) => `${t.tool}${t.outcome === "error" ? "!" + t.reason_code : ""}`),
        reply: String(r.reply ?? "").slice(0, 180),
      };
      console.log(JSON.stringify(info));
    }
  } finally {
    await server.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
