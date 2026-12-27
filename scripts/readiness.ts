/**
 * Post-deploy smoke: health, eval token, MCP initialize, one checkout, SSE reconnect.
 *
 *   npx tsx scripts/readiness.ts [--url=https://api.example.com]
 */
import { argValue, callTool, jsonApi, mintEvalToken, resolveTarget, rpc } from "../evals/harness.js";

async function readSse(
  url: string,
  token: string,
  lastEventId?: string,
  timeoutMs = 8000,
): Promise<{ status: number; body: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status = 0;
  let body = "";
  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "text/event-stream",
        ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}),
      },
      signal: controller.signal,
    });
    status = response.status;
    const reader = response.body?.getReader();
    if (!reader) return { status, body };
    const decoder = new TextDecoder();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      body += decoder.decode(value, { stream: true });
      if (body.includes("event: snapshot") && (body.includes("event: order") || lastEventId !== undefined)) {
        break;
      }
    }
    try {
      await reader.cancel();
    } catch {
      // Stream already closed.
    }
    return { status, body };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError" && body.length > 0) {
      return { status, body };
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const url = argValue("--url");
  const target = await resolveTarget(url && url !== "true" ? url : undefined);
  const failures: string[] = [];
  const ok = (name: string, passed: boolean, detail: string) => {
    console.log(`${passed ? "PASS" : "FAIL"}  ${name}  ${detail}`);
    if (!passed) failures.push(name);
  };

  console.log(`[readiness] target=${target.base} local=${target.local}`);

  try {
    const health = await jsonApi(target.base, "/api/health");
    ok("health", health.status === 200 && health.json?.ok === true, `status=${health.status} db=${health.json?.db}`);

    const minted = await mintEvalToken(target.base, {
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
    });
    ok("eval_token", Boolean(minted.token), `status=${minted.status}`);

    const init = await rpc(target.base, minted.token, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "readiness", version: "1.0.0" },
    });
    ok("mcp_initialize", init.status === 200, `status=${init.status}`);

    const added = await callTool(target.base, minted.token, "add_to_cart", {
      dish_id: "D0001",
      quantity: 1,
    });
    ok("add_to_cart", !added.isError, added.isError ? JSON.stringify(added.data?.error) : "ok");

    const preview = await callTool(target.base, minted.token, "preview_order", {});
    ok(
      "preview_order",
      !preview.isError && Boolean(preview.data?.confirmation_id),
      preview.isError ? JSON.stringify(preview.data?.error) : preview.data?.confirmation_id,
    );

    const placed = await callTool(target.base, minted.token, "place_order", {
      confirmation_id: preview.data?.confirmation_id,
    });
    const orderId = placed.data?.order?.id as string | undefined;
    ok("place_order", !placed.isError && Boolean(orderId), placed.isError ? JSON.stringify(placed.data?.error) : orderId ?? "");

    if (orderId) {
      const first = await readSse(`${target.base}/api/orders/${orderId}/stream`, minted.token);
      ok(
        "sse_snapshot",
        first.status === 200 && first.body.includes("event: snapshot"),
        `status=${first.status} bytes=${first.body.length}`,
      );
      const seqMatch = first.body.match(/id:\s*(\d+)/) ?? first.body.match(/"seq":\s*(\d+)/);
      const lastId = seqMatch?.[1] ?? "0";
      const resumed = await readSse(
        `${target.base}/api/orders/${orderId}/stream`,
        minted.token,
        lastId,
      );
      ok(
        "sse_reconnect",
        resumed.status === 200 && resumed.body.includes("event: snapshot"),
        `status=${resumed.status} last-event-id=${lastId}`,
      );
    }
  } finally {
    await target.close();
  }

  if (failures.length > 0) {
    console.log(`[readiness] failed: ${failures.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("[readiness] ok");
  }
}

main().catch((error) => {
  console.error("[readiness] fatal", error);
  process.exitCode = 1;
});
