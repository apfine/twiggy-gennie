import type { NextRequest } from "next/server";
import { resolveApiBase } from "@/lib/embedded-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FORWARD_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "last-event-id",
  "mcp-session-id",
  "origin",
  "x-requested-with",
];

const PASS_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "x-accel-buffering",
  "mcp-session-id",
  "www-authenticate",
  "allow",
  "access-control-allow-origin",
  "access-control-allow-headers",
  "access-control-allow-methods",
];

export async function forwardToApi(request: NextRequest, targetPath: string): Promise<Response> {
  const base = await resolveApiBase();
  const target = `${base}${targetPath}${request.nextUrl.search}`;

  const headers = new Headers();
  for (const name of FORWARD_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const method = request.method;
  const body =
    method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();

  const upstream = await fetch(target, {
    method,
    headers,
    body: body && body.byteLength > 0 ? body : undefined,
    cache: "no-store",
    redirect: "manual",
  });

  const outHeaders = new Headers();
  for (const name of PASS_RESPONSE_HEADERS) {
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
