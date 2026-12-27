import { cookies } from "next/headers";
import { NextRequest, NextResponse } from "next/server";
import { resolveApiBase } from "@/lib/embedded-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const COOKIE = "tg_token";

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 12,
  };
}

async function setToken(token: string) {
  const jar = await cookies();
  jar.set(COOKIE, token, cookieOptions());
}

export async function GET() {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (!token) {
    return NextResponse.json({ ok: true, profile: null });
  }
  let response: Response;
  let apiBase = "embedded";
  try {
    apiBase = await resolveApiBase();
    response = await fetch(`${apiBase}/api/profile`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
  } catch {
    return NextResponse.json({ ok: true, profile: null });
  }
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    return NextResponse.json({ ok: true, profile: null });
  }
  return NextResponse.json({ ok: true, profile: json.profile });
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const kind = String(body.kind ?? "eval");

  if (kind === "bearer" && typeof body.token === "string") {
    await setToken(body.token);
    return NextResponse.json({ ok: true });
  }

  const path =
    kind === "login" ? "/api/auth/login" : kind === "signup" ? "/api/auth/signup" : "/api/eval/token";
  const payload =
    kind === "login"
      ? { email: body.email, password: body.password }
      : kind === "signup"
        ? {
            email: body.email,
            password: body.password,
            city: body.city,
            diet: body.diet,
            allergens: body.allergens ?? [],
            budget: body.budget,
          }
        : {
            diet: body.diet ?? "veg",
            city: body.city ?? "Bengaluru",
            allergens: body.allergens ?? [],
            ...(typeof body.budget === "number" ? { budget: body.budget } : {}),
          };

  let response: Response;
  let apiBase = "embedded";
  try {
    apiBase = await resolveApiBase();
    response = await fetch(`${apiBase}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : "fetch failed";
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "MODEL_UNAVAILABLE",
          message: `Twiggy API is not reachable at ${apiBase}. Start it with npm run dev:server.`,
          details: { cause },
        },
      },
      { status: 503 },
    );
  }
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.token) {
    return NextResponse.json(json, { status: response.status || 400 });
  }
  await setToken(json.token);
  return NextResponse.json({ ok: true, profile: json.profile ?? null });
}

export async function DELETE() {
  const jar = await cookies();
  jar.delete(COOKIE);
  return NextResponse.json({ ok: true });
}
