import type { ChatResponse, Cart, GroupView, Preview, Profile } from "./types";

const PROXY = "/api/twiggy";

async function parseJson(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(text.slice(0, 180) || `HTTP ${response.status}`);
  }
}

export async function api<T = any>(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`${PROXY}${path}`, {
    method: init.method ?? "GET",
    credentials: "include",
    headers: init.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const json = await parseJson(response);
  if (!response.ok || json?.ok === false) {
    const message = json?.error?.message ?? `Request failed (${response.status})`;
    const error = new Error(message) as Error & { code?: string; status?: number };
    error.code = json?.error?.code;
    error.status = response.status;
    throw error;
  }
  return json as T;
}

export async function callTool<T = any>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetch(`${PROXY}/mcp`, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json = await parseJson(response);
  const payloadText = json?.result?.content?.[0]?.text;
  let data: any = json;
  if (typeof payloadText === "string") {
    try {
      data = JSON.parse(payloadText);
    } catch {
      data = { raw: payloadText };
    }
  }
  if (json?.result?.isError || data?.ok === false) {
    const message = data?.error?.message ?? "Tool call failed";
    const error = new Error(message) as Error & { code?: string };
    error.code = data?.error?.code;
    throw error;
  }
  return data as T;
}

export async function startEvalSession(body: {
  diet: string;
  city: string;
  allergens: string[];
  budget?: number;
}): Promise<{ profile: Profile }> {
  const response = await fetch("/api/session", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "eval", ...body }),
  });
  const json = await parseJson(response);
  if (!response.ok || json?.ok === false) {
    throw new Error(json?.error?.message ?? "Could not start session");
  }
  return json;
}

export async function loginSession(body: {
  email: string;
  password: string;
}): Promise<{ profile: Profile | null }> {
  const response = await fetch("/api/session", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "login", ...body }),
  });
  const json = await parseJson(response);
  if (!response.ok || json?.ok === false) {
    throw new Error(json?.error?.message ?? "Invalid email or password");
  }
  return { profile: json.profile ?? null };
}

export async function signupSession(body: {
  email: string;
  password: string;
  city: string;
  diet: string;
  allergens: string[];
  budget?: number;
}): Promise<{ profile: Profile | null }> {
  const response = await fetch("/api/session", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "signup", ...body }),
  });
  const json = await parseJson(response);
  if (!response.ok || json?.ok === false) {
    throw new Error(json?.error?.message ?? "Could not create account");
  }
  return { profile: json.profile ?? null };
}

export async function fetchOrders(): Promise<any[]> {
  const json = await api<{ orders: any[] }>("/api/orders");
  return json.orders ?? [];
}

export async function loadSession(): Promise<{ profile: Profile | null }> {
  const response = await fetch("/api/session", { credentials: "include" });
  const json = await parseJson(response);
  return { profile: json.profile ?? null };
}

export async function endSession(): Promise<void> {
  await fetch("/api/session", { method: "DELETE", credentials: "include" });
}

export async function fetchCart(): Promise<Cart> {
  const json = await api<{ cart: Cart }>("/api/cart");
  return json.cart;
}

export async function fetchProfile(): Promise<Profile> {
  const json = await api<{ profile: Profile }>("/api/profile");
  return json.profile;
}

export async function patchProfile(patch: Record<string, unknown>): Promise<Profile> {
  const json = await api<{ profile: Profile }>("/api/profile", { method: "PATCH", body: patch });
  return json.profile;
}

export async function sendChat(message: string, sessionId?: string): Promise<ChatResponse> {
  return api<ChatResponse>("/api/chat", {
    method: "POST",
    body: { message, ...(sessionId ? { session_id: sessionId } : {}) },
  });
}

export async function approveOrder(input: {
  confirmation_id: string;
  displayed_total: number;
  high_value_confirmed?: boolean;
}): Promise<{ order: any; cart: Cart | null }> {
  return api("/api/chat/approve", { method: "POST", body: input });
}

export async function previewOrder(): Promise<Preview> {
  const data = await callTool<Preview & { ok?: boolean }>("preview_order", {});
  return data;
}

export async function createGroup(): Promise<{ group: GroupView; invite_token: string }> {
  return api("/api/group-carts", { method: "POST", body: {} });
}

export async function getGroup(code: string): Promise<GroupView> {
  const json = await api<{ group: GroupView }>(`/api/group-carts/${code}`);
  return json.group;
}

export async function joinGroup(code: string, inviteToken: string): Promise<GroupView> {
  const json = await api<{ group: GroupView }>(`/api/group-carts/${code}/join`, {
    method: "POST",
    body: { invite_token: inviteToken },
  });
  return json.group;
}

export function orderStreamUrl(orderId: string): string {
  return `${PROXY}/api/orders/${orderId}/stream`;
}
