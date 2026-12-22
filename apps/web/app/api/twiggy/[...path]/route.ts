import { cookies } from "next/headers";
import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const API_BASE = process.env.API_BASE_URL ?? "http://127.0.0.1:8787";
const COOKIE = "tg_token";

async function proxy(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const search = request.nextUrl.search;
  const target = `${API_BASE}/${path.join("/")}${search}`;
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;

  const headers = new Headers();
  const accept = request.headers.get("accept");
  const contentType = request.headers.get("content-type");
  const lastEventId = request.headers.get("last-event-id");
  if (accept) headers.set("Accept", accept);
  if (contentType) headers.set("Content-Type", contentType);
  if (lastEventId) headers.set("Last-Event-ID", lastEventId);
  if (token) headers.set("Authorization", `Bearer ${token}`);

  const method = request.method;
  const body =
    method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method,
      headers,
      body: body && body.byteLength > 0 ? body : undefined,
      cache: "no-store",
      redirect: "manual",
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : "fetch failed";
    return Response.json(
      {
        ok: false,
        error: {
          code: "MODEL_UNAVAILABLE",
          message: `Twiggy API is not reachable at ${API_BASE}. Start it with npm run dev:server.`,
          details: { cause },
        },
      },
      { status: 503 },
    );
  }

  const outHeaders = new Headers();
  const pass = ["content-type", "cache-control", "x-accel-buffering", "mcp-session-id", "www-authenticate"];
  for (const name of pass) {
    const value = upstream.headers.get(name);
    if (value) outHeaders.set(name, value);
  }
  if ((upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
    outHeaders.set("Cache-Control", "no-cache, no-transform");
    outHeaders.set("Connection", "keep-alive");
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}

export const GET = proxy;
export const POST = proxy;
export const PATCH = proxy;
export const PUT = proxy;
export const DELETE = proxy;
