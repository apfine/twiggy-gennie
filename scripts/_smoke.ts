import http from "node:http";
import { createDbHandle, migrate, seedDataset, defaultDatasetDir } from "../packages/db/src/index.js";
import { loadConfig } from "../apps/server/src/config.js";
import { createApp } from "../apps/server/src/app.js";

async function rpc(base: string, token: string | null, method: string, params: unknown, id = 1) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = text.slice(0, 200); }
  return { status: res.status, json };
}

async function callTool(base: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await rpc(base, token, "tools/call", { name, arguments: args }, 2);
  const payload = r.json?.result?.content?.[0]?.text;
  let parsed: any = payload;
  try { parsed = payload ? JSON.parse(payload) : r.json; } catch {}
  return { status: r.status, isError: r.json?.result?.isError, data: parsed };
}

async function main() {
  const handle = await createDbHandle({});
  await migrate(handle);
  await seedDataset(handle, defaultDatasetDir());
  const config = loadConfig({
    ...process.env,
    PORT: "0",
    NODE_ENV: "test",
    SSE_POLL_MS: "200",
    ORDER_ACCEPTED_SECONDS: "2",
    ORDER_PREPARING_SECONDS: "4",
    ORDER_OUT_SECONDS: "6",
    ORDER_DELIVERED_SECONDS: "8",
  } as NodeJS.ProcessEnv);
  const app = createApp({ handle, config, quiet: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;
  config.port = port;
  config.publicBaseUrl = base;
  console.log("base", base);
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    console.log("health", JSON.stringify(health).slice(0, 220));

    const noAuth = await rpc(base, null, "tools/list", {});
    console.log("no auth", noAuth.status, JSON.stringify(noAuth.json));

    const evalRes = await fetch(`${base}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" }),
    });
    const evalJson: any = await evalRes.json();
    console.log("eval token", evalRes.status, Object.keys(evalJson), evalJson.profile?.city, evalJson.token?.slice(0, 6));
    const token = evalJson.token;

    const init = await rpc(base, token, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "smoke", version: "1.0.0" },
    }, 1);
    console.log("init", init.status, JSON.stringify(init.json).slice(0, 220));

    const list = await rpc(base, token, "tools/list", {}, 2);
    console.log("tools", list.status, (list.json?.result?.tools ?? []).map((t: any) => t.name).join(","));

    const search = await callTool(base, token, "search_restaurants", { max_eta: 60, limit: 3 });
    console.log("search", search.status, search.isError, JSON.stringify(search.data).slice(0, 400));

    const menu = await callTool(base, token, "get_menu", { restaurant_id: "R001" });
    console.log("menu", menu.status, menu.isError, JSON.stringify(menu.data).slice(0, 300));

    // D0001 Mysore Masala Dosa (veg, not jain, spice 4)
    const add = await callTool(base, token, "add_to_cart", { dish_id: "D0001", quantity: 1 });
    console.log("add", add.isError, JSON.stringify(add.data).slice(0, 300));

    const view = await callTool(base, token, "view_cart", {});
    console.log("view", view.isError, JSON.stringify(view.data).slice(0, 300));

    const preview = await callTool(base, token, "preview_order", {});
    console.log("preview", preview.isError, JSON.stringify(preview.data).slice(0, 300));
    const confirmationId = preview.data?.confirmation_id;

    const placed = await callTool(base, token, "place_order", { confirmation_id: confirmationId });
    console.log("placed", placed.isError, JSON.stringify(placed.data).slice(0, 400));
    const orderId = placed.data?.order?.id;

    const track = await callTool(base, token, "track_order", { order_id: orderId });
    console.log("track", track.isError, JSON.stringify(track.data).slice(0, 260));

    // SSE quick check
    const controller = new AbortController();
    const sseRes = await fetch(`${base}/api/orders/${orderId}/stream`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    console.log("sse status", sseRes.status, sseRes.headers.get("content-type"));
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    const start = Date.now();
    while (Date.now() - start < 11000) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
      if (sseText.includes("event: done")) break;
    }
    controller.abort();
    console.log("sse events", [...sseText.matchAll(/event: (\w+)/g)].map((m) => m[1]).join(","));

    const cancel = await callTool(base, token, "cancel_order", { order_id: orderId });
    console.log("cancel", cancel.isError, JSON.stringify(cancel.data).slice(0, 260));

    const chatRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: "I'm hungry" }),
    });
    const chat: any = await chatRes.json();
    console.log("chat", chatRes.status, chat.ok, chat.engine, chat.reply?.slice(0, 120), "trace", chat.trace?.length);
  } catch (e: any) {
    console.error("SMOKE ERR", e?.message?.slice(0, 600), (e?.stack ?? "").split("\n").slice(1, 4).join("\n"));
  } finally {
    server.close();
    await handle.close();
  }
}
main();
