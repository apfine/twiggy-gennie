import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import { desc, eq } from "drizzle-orm";
import { z, ZodError } from "zod";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  AppError,
  ApproveOrderSchema,
  ChatRequestSchema,
  CreateGroupSchema,
  CURRENCY,
  EvalTokenRequestSchema,
  GroupItemSchema,
  JoinGroupSchema,
  LoginSchema,
  ProfilePatchSchema,
  SignupSchema,
  paiseToRupees,
  type ErrorCode,
  type OrderView,
} from "@twiggy/contracts";
import {
  getTableCounts,
  orders as ordersTable,
  restaurants,
  type DbHandle,
} from "@twiggy/db";
import {
  issueEvalToken,
  login,
  patchProfile,
  profileFromUser,
  resolveUser,
  signup,
  type UserRow,
} from "./auth.js";
import type { AppConfig } from "./config.js";
import {
  cancelOrder,
  dbNow,
  elapsedSeconds,
  statusFromElapsed,
  trackOrder,
  viewCart,
} from "./commerce.js";
import { approveChatOrder, handleChat } from "./chat.js";
import {
  createGroup,
  getGroup,
  joinGroup,
  mutateGroupItems,
  placeGroupOrder,
  previewGroup,
  revokeInvites,
  revokeMember,
  rotateInvite,
  setGroupLock,
} from "./group.js";
import { buildMcpServer } from "./mcp/server.js";

export interface CreateAppOptions {
  handle: DbHandle;
  config: AppConfig;
  /** Suppress per-request access logs (tests, compliance runs). */
  quiet?: boolean;
}

type AuthedLocals = { user: UserRow; token: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const JoinGroupWithCodeSchema = JoinGroupSchema.extend({
  code: z.string().min(4).max(12),
});

const PlaceGroupOrderSchema = z.object({
  confirmation_id: z.string().uuid(),
  high_value_confirmed: z.boolean().optional(),
  request_id: z.string().min(8).max(128).optional(),
});

const CancelGroupOrderSchema = z.object({
  order_id: z.string().uuid().optional(),
  request_id: z.string().min(8).max(128).optional(),
});

const CancelRestOrderSchema = z.object({
  request_id: z.string().min(8).max(128).optional(),
});

function wrap(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isHostAllowed(hostHeader: string | undefined, config: AppConfig): boolean {
  const hostname = hostnameOf(hostHeader);
  if (!hostname) return false;
  const bare = hostname.replace(/^\[|\]$/g, "");
  return config.allowedHosts.some((allowed) => {
    const normalized = allowed.toLowerCase().replace(/^\[|\]$/g, "");
    return normalized === bare;
  });
}

function makeRateLimiter(limit: number, windowMs: number, label: string): RequestHandler {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let lastSweep = Date.now();
  return (req, _res, next) => {
    const now = Date.now();
    if (now - lastSweep > windowMs) {
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(key);
      }
      lastSweep = now;
    }
    const key = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    if (bucket.count >= limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      next(
        new AppError("RATE_LIMITED", `Too many ${label} requests. Retry shortly.`, 429, {
          retry_after_seconds: retryAfter,
        }),
      );
      return;
    }
    bucket.count += 1;
    next();
  };
}

function bearerFromRequest(req: Request): string {
  const header = req.headers.authorization;
  if (!header || !/^Bearer\s+/i.test(header)) {
    throw new AppError("AUTH_REQUIRED", "Authorization: Bearer <token> is required", 401);
  }
  const token = header.replace(/^Bearer\s+/i, "").trim();
  if (!token) {
    throw new AppError("AUTH_REQUIRED", "Authorization: Bearer <token> is required", 401);
  }
  return token;
}

function rpcError(id: unknown, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: "2.0" as const,
    error: { code, message, ...(data === undefined ? {} : { data }) },
    id: id ?? null,
  };
}

function uuidParam(value: string | undefined, code: ErrorCode, label: string): string {
  if (!value || !UUID_RE.test(value)) {
    throw new AppError(code, `${label} must be a valid UUID`, 404);
  }
  return value;
}

function normalizeCode(value: string | undefined): string {
  const code = (value ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{4,12}$/.test(code)) {
    throw new AppError("NOT_FOUND", "Group cart not found", 404);
  }
  return code;
}

export function createApp(options: CreateAppOptions): express.Express {
  const { handle, config } = options;
  const quiet = options.quiet ?? false;
  const app = express();
  app.disable("x-powered-by");
  app.set("etag", false);

  /* ---------------------------------------------------------------- */
  /* Access log: method, path, status, latency only (no bodies/tokens) */
  /* ---------------------------------------------------------------- */
  if (!quiet) {
    app.use((req, res, next) => {
      const started = process.hrtime.bigint();
      res.on("finish", () => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        // Never log query strings, headers, bodies or tokens.
        console.log(
          `[http] ${req.method} ${req.path} ${res.statusCode} ${ms.toFixed(1)}ms`,
        );
      });
      next();
    });
  }

  /* ---------------------------------------------------------------- */
  /* Host / Origin validation and CORS                                 */
  /* ---------------------------------------------------------------- */
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    const isApiSurface = req.path === "/mcp" || req.path.startsWith("/api/");
    if (isApiSurface && !isHostAllowed(req.headers.host, config)) {
      next(new AppError("FORBIDDEN", "Host is not allowed", 403));
      return;
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : null;
    if (isApiSurface && origin) {
      if (!config.allowedOrigins.includes(origin)) {
        next(new AppError("FORBIDDEN", "Origin is not allowed", 403));
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Accept, Last-Event-ID, Mcp-Session-Id, MCP-Protocol-Version",
      );
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
      res.setHeader("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: "256kb", type: ["application/json", "application/*+json"] }));

  /* ---------------------------------------------------------------- */
  /* Helpers                                                           */
  /* ---------------------------------------------------------------- */
  const requireAuth: RequestHandler = wrap(async (req, res, next) => {
    const token = bearerFromRequest(req);
    const user = await resolveUser(handle, token);
    (res.locals as AuthedLocals).user = user;
    (res.locals as AuthedLocals).token = token;
    next();
  });

  const authed = (res: Response): AuthedLocals => res.locals as unknown as AuthedLocals;

  const evalLimiter = makeRateLimiter(
    config.rateLimit.evalTokenMax,
    config.rateLimit.windowMs,
    "eval token",
  );
  const authLimiter = makeRateLimiter(
    config.rateLimit.authMax,
    config.rateLimit.windowMs,
    "authentication",
  );

  /* ---------------------------------------------------------------- */
  /* Health                                                            */
  /* ---------------------------------------------------------------- */
  app.get(
    "/api/health",
    wrap(async (_req, res) => {
      const counts = await getTableCounts(handle);
      res.json({
        ok: true,
        status: "ok",
        db: handle.kind,
        counts,
        models: {
          agent_model: config.agentModel,
          judge_model: config.judgeModel,
          gemini_configured: Boolean(config.geminiApiKey),
        },
        order_stages_seconds: config.orderStages,
        time: new Date().toISOString(),
      });
    }),
  );

  /* ---------------------------------------------------------------- */
  /* Eval token + auth + profile                                       */
  /* ---------------------------------------------------------------- */
  app.post(
    "/api/eval/token",
    evalLimiter,
    wrap(async (req, res) => {
      const input = EvalTokenRequestSchema.parse(req.body ?? {});
      const issued = await issueEvalToken(handle, config, input);
      res.json({ ok: true, ...issued });
    }),
  );

  app.post(
    "/api/auth/signup",
    authLimiter,
    wrap(async (req, res) => {
      const input = SignupSchema.parse(req.body ?? {});
      const result = await signup(handle, config, input);
      res.json({ ok: true, token: result.token, profile: result.profile });
    }),
  );

  app.post(
    "/api/auth/login",
    authLimiter,
    wrap(async (req, res) => {
      const input = LoginSchema.parse(req.body ?? {});
      const result = await login(handle, config, input);
      res.json({ ok: true, token: result.token, profile: result.profile });
    }),
  );

  app.get(
    "/api/profile",
    requireAuth,
    wrap(async (_req, res) => {
      const { user } = authed(res);
      res.json({ ok: true, profile: profileFromUser(user) });
    }),
  );

  app.patch(
    "/api/profile",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const patch = ProfilePatchSchema.parse(req.body ?? {});
      const profile = await patchProfile(handle, user.id, patch);
      res.json({ ok: true, profile });
    }),
  );

  /* ---------------------------------------------------------------- */
  /* Cart read (same scoped projection as view_cart)                   */
  /* ---------------------------------------------------------------- */
  app.get(
    "/api/cart",
    requireAuth,
    wrap(async (_req, res) => {
      const { user } = authed(res);
      const result = await viewCart(handle, user);
      res.json({ ok: true, cart: result.cart });
    }),
  );

  /* ---------------------------------------------------------------- */
  /* Orders REST + SSE simulator stream                                */
  /* ---------------------------------------------------------------- */
  app.get(
    "/api/orders",
    requireAuth,
    wrap(async (_req, res) => {
      const { user } = authed(res);
      const rows = await handle.db
        .select({ order: ordersTable, restaurantName: restaurants.name })
        .from(ordersTable)
        .leftJoin(restaurants, eq(ordersTable.restaurantId, restaurants.id))
        .where(eq(ordersTable.userId, user.id))
        .orderBy(desc(ordersTable.placedAt))
        .limit(30);
      const now = await dbNow(handle.db);
      const list = rows.map(({ order, restaurantName }) => {
        const status =
          order.status === "CANCELLED"
            ? ("CANCELLED" as const)
            : statusFromElapsed(config, elapsedSeconds(order, now)).status;
        return {
          id: order.id,
          restaurant_id: order.restaurantId,
          restaurant_name: restaurantName ?? "Restaurant",
          status,
          total: paiseToRupees(order.totalPaise),
          currency: CURRENCY,
          eta_mins: order.etaMins,
          placed_at: order.placedAt.toISOString(),
          cancelled_at: order.cancelledAt ? order.cancelledAt.toISOString() : null,
          cancel_allowed: status === "PLACED" || status === "ACCEPTED",
        };
      });
      res.json({ ok: true, orders: list });
    }),
  );

  app.get(
    "/api/orders/:orderId",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const orderId = uuidParam(req.params.orderId, "ORDER_NOT_FOUND", "order_id");
      const result = await trackOrder(handle, config, user.id, orderId);
      res.json({ ok: true, order: result.order });
    }),
  );

  app.post(
    "/api/orders/:orderId/cancel",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const orderId = uuidParam(req.params.orderId, "ORDER_NOT_FOUND", "order_id");
      const body = CancelRestOrderSchema.parse(req.body ?? {});
      const result = await cancelOrder(handle, config, user, {
        order_id: orderId,
        request_id: body.request_id,
      });
      res.json({ ok: true, ...result });
    }),
  );

  app.get(
    "/api/orders/:orderId/stream",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const orderId = uuidParam(req.params.orderId, "ORDER_NOT_FOUND", "order_id");

      // Ownership is checked before any stream headers are written.
      const initial = await trackOrder(handle, config, user.id, orderId);

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      if (typeof res.flushHeaders === "function") res.flushHeaders();

      const headerLastId = req.headers["last-event-id"];
      const queryLastId = req.query.last_event_id;
      const rawLastId = Array.isArray(headerLastId)
        ? headerLastId[0]
        : (headerLastId ?? (Array.isArray(queryLastId) ? queryLastId[0] : queryLastId));
      const parsedLastId = typeof rawLastId === "string" ? Number(rawLastId) : NaN;
      let lastSentSeq = Number.isFinite(parsedLastId) && parsedLastId >= 0 ? parsedLastId : -1;
      let lastOrder: OrderView = initial.order;
      let closed = false;
      let polling = false;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

      const write = (chunk: string) => {
        if (closed) return;
        try {
          res.write(chunk);
        } catch {
          // Stream closed between checks.
        }
      };
      const send = (event: string, data: unknown) => {
        write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (pollTimer) clearInterval(pollTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (!res.writableEnded) res.end();
      };

      const terminal = (status: OrderView["status"]) =>
        status === "DELIVERED" || status === "CANCELLED";

      const emitNewEvents = (order: OrderView) => {
        const fresh = order.events
          .filter((event) => event.seq > lastSentSeq)
          .sort((a, b) => a.seq - b.seq);
        for (const event of fresh) {
          lastSentSeq = event.seq;
          send("order", { order, event });
        }
        return fresh.length;
      };

      // Snapshot first (always full state), then replay only events the
      // client missed when reconnecting with Last-Event-ID.
      send("snapshot", { order: lastOrder, resumed_from_seq: lastSentSeq });
      emitNewEvents(lastOrder);
      if (terminal(lastOrder.status)) {
        send("done", { order: lastOrder });
        cleanup();
        return;
      }

      const poll = async () => {
        if (closed || polling) return;
        polling = true;
        try {
          const result = await trackOrder(handle, config, user.id, orderId);
          lastOrder = result.order;
          emitNewEvents(lastOrder);
          if (terminal(lastOrder.status)) {
            send("done", { order: lastOrder });
            cleanup();
          }
        } catch (error) {
          if (error instanceof AppError && error.code === "ORDER_NOT_FOUND") {
            send("error", { code: error.code, message: error.message });
            cleanup();
          }
          // Transient database errors: keep the stream alive and retry.
        } finally {
          polling = false;
        }
      };

      pollTimer = setInterval(() => {
        void poll();
      }, Math.max(250, config.ssePollMs));
      heartbeatTimer = setInterval(() => {
        write(`: keep-alive ${Date.now()}\n\n`);
      }, Math.max(1000, config.sseHeartbeatMs));
      req.on("close", cleanup);
      res.on("close", cleanup);
    }),
  );

  /* ---------------------------------------------------------------- */
  /* Group carts REST (membership, invites, items, lock, order)        */
  /* ---------------------------------------------------------------- */
  app.post(
    "/api/group-carts",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const input = CreateGroupSchema.parse(req.body ?? {});
      const result = await createGroup(handle, user, input);
      res.json({ ok: true, ...result });
    }),
  );

  app.post(
    "/api/group-carts/join",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const body = JoinGroupWithCodeSchema.parse(req.body ?? {});
      const result = await joinGroup(handle, user, normalizeCode(body.code), body.invite_token);
      res.json({ ok: true, ...result });
    }),
  );

  app.get(
    "/api/group-carts/:code",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const result = await getGroup(handle, user, normalizeCode(req.params.code));
      res.json({ ok: true, ...result });
    }),
  );

  const joinByPathHandler = wrap(async (req, res) => {
    const { user } = authed(res);
    const body = JoinGroupSchema.parse(req.body ?? {});
    const result = await joinGroup(
      handle,
      user,
      normalizeCode(req.params.code),
      body.invite_token,
    );
    res.json({ ok: true, ...result });
  });
  app.post("/api/group-carts/:code", requireAuth, joinByPathHandler);
  app.post("/api/group-carts/:code/join", requireAuth, joinByPathHandler);

  app.post(
    "/api/group-carts/:code/invites",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const result = await rotateInvite(handle, user, normalizeCode(req.params.code));
      res.json({ ok: true, ...result });
    }),
  );

  app.delete(
    "/api/group-carts/:code/invites",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const result = await revokeInvites(handle, user, normalizeCode(req.params.code));
      res.json({ ok: true, ...result });
    }),
  );

  app.delete(
    "/api/group-carts/:code/members/:userId",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const targetId = uuidParam(req.params.userId, "NOT_FOUND", "user_id");
      const result = await revokeMember(handle, user, normalizeCode(req.params.code), targetId);
      res.json({ ok: true, ...result });
    }),
  );

  const groupItemHandler = wrap(async (req, res) => {
    const { user } = authed(res);
    const body = GroupItemSchema.parse(req.body ?? {});
    const result = await mutateGroupItems(handle, user, normalizeCode(req.params.code), body);
    res.json({ ok: true, ...result });
  });
  app.post("/api/group-carts/:code/items", requireAuth, groupItemHandler);
  app.patch("/api/group-carts/:code/items", requireAuth, groupItemHandler);

  app.delete(
    "/api/group-carts/:code/items/:dishId",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const dishId = req.params.dishId ?? "";
      if (!/^D\d{4}$/.test(dishId)) {
        throw new AppError("VALIDATION_ERROR", "dish_id must look like D0001", 400);
      }
      const result = await mutateGroupItems(handle, user, normalizeCode(req.params.code), {
        dish_id: dishId,
        operation: "remove",
      });
      res.json({ ok: true, ...result });
    }),
  );

  app.post(
    "/api/group-carts/:code/lock",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const result = await setGroupLock(handle, user, normalizeCode(req.params.code), true);
      res.json({ ok: true, ...result });
    }),
  );

  app.post(
    "/api/group-carts/:code/reopen",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const result = await setGroupLock(handle, user, normalizeCode(req.params.code), false);
      res.json({ ok: true, ...result });
    }),
  );

  app.post(
    "/api/group-carts/:code/preview",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const result = await previewGroup(handle, user, normalizeCode(req.params.code));
      res.json({ ok: true, ...result });
    }),
  );

  app.post(
    "/api/group-carts/:code/place",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const body = PlaceGroupOrderSchema.parse(req.body ?? {});
      const result = await placeGroupOrder(handle, user, normalizeCode(req.params.code), body);
      res.json({ ok: true, ...result });
    }),
  );

  app.post(
    "/api/group-carts/:code/cancel",
    requireAuth,
    wrap(async (req, res) => {
      const { user } = authed(res);
      const code = normalizeCode(req.params.code);
      const body = CancelGroupOrderSchema.parse(req.body ?? {});
      const view = await getGroup(handle, user, code);
      if (!view.group.is_host) {
        throw new AppError("FORBIDDEN", "Only the host can cancel the group order.", 403);
      }
      const orderId = body.order_id ?? view.group.last_order_id ?? undefined;
      if (!orderId) {
        throw new AppError("ORDER_NOT_FOUND", "This group has no placed order to cancel.", 404);
      }
      const result = await cancelOrder(handle, config, user, {
        order_id: orderId,
        request_id: body.request_id,
      });
      res.json({ ok: true, ...result });
    }),
  );

  /* ---------------------------------------------------------------- */
  /* Genie chat (uses a real MCP client against this server's /mcp)    */
  /* ---------------------------------------------------------------- */
  app.post(
    "/api/chat",
    requireAuth,
    wrap(async (req, res) => {
      const { user, token } = authed(res);
      const input = ChatRequestSchema.parse(req.body ?? {});
      const result = await handleChat(handle, config, user, token, input);
      res.json({ ok: true, ...result });
    }),
  );

  app.post(
    "/api/chat/approve",
    requireAuth,
    wrap(async (req, res) => {
      const { user, token } = authed(res);
      const input = ApproveOrderSchema.parse(req.body ?? {});
      const result = await approveChatOrder(handle, config, user, token, input);
      res.json({ ok: true, ...result });
    }),
  );

  /* ---------------------------------------------------------------- */
  /* Stateless Streamable HTTP MCP endpoint                            */
  /* ---------------------------------------------------------------- */
  app.post(
    "/mcp",
    wrap(async (req, res) => {
      let user: UserRow;
      let token: string;
      try {
        token = bearerFromRequest(req);
        user = await resolveUser(handle, token);
      } catch (error) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="twiggy-genie"');
        const message =
          error instanceof AppError ? error.message : "Unauthorized";
        res.status(401).json(rpcError(null, -32001, message));
        return;
      }
      void token;

      // The SDK transport requires both media types in Accept. Stateless JSON
      // responses do not need SSE, so normalize a narrower Accept header.
      const accept = String(req.headers.accept ?? "");
      if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
        req.headers.accept = "application/json, text/event-stream";
      }

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const server = buildMcpServer(handle, config, user);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        void server.close().catch(() => undefined);
        void transport.close().catch(() => undefined);
      };
      res.on("close", cleanup);

      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        console.error(
          "[mcp] transport failure",
          error instanceof Error ? error.name : typeof error,
        );
        if (!res.headersSent) {
          res.status(500).json(rpcError(null, -32603, "Internal server error"));
        }
      } finally {
        cleanup();
      }
    }),
  );

  const mcpMethodNotAllowed: RequestHandler = (_req, res) => {
    res.setHeader("Allow", "POST");
    res.status(405).json(
      rpcError(null, -32000, "Method not allowed. Use stateless POST /mcp."),
    );
  };
  app.get("/mcp", mcpMethodNotAllowed);
  app.delete("/mcp", mcpMethodNotAllowed);

  /* ---------------------------------------------------------------- */
  /* 404 + error handler                                               */
  /* ---------------------------------------------------------------- */
  app.use((req, res) => {
    if (req.path === "/mcp") {
      res.setHeader("Allow", "POST");
      res.status(405).json(rpcError(null, -32000, "Method not allowed."));
      return;
    }
    res.status(404).json({
      ok: false,
      error: { code: "NOT_FOUND", message: "Route not found" },
    });
  });

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }

    const isMcp = req.path === "/mcp";

    if (error instanceof AppError) {
      if (error.status >= 500) {
        console.error("[http] server error", req.method, req.path, error.code);
      }
      if (isMcp) {
        res.status(error.status).json(rpcError(null, -32000, error.message, error.details));
        return;
      }
      res.status(error.status).json({
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          status: error.status,
          ...(error.details ? { details: error.details } : {}),
        },
      });
      return;
    }

    if (error instanceof ZodError) {
      const issues = error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      }));
      if (isMcp) {
        res
          .status(400)
          .json(rpcError(null, -32602, "Invalid request payload", { issues }));
        return;
      }
      res.status(400).json({
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Request validation failed",
          status: 400,
          details: { issues },
        },
      });
      return;
    }

    const parseError = error as { type?: string; status?: number } | null;
    if (parseError && parseError.type === "entity.parse.failed") {
      if (isMcp) {
        res.status(400).json(rpcError(null, -32700, "Parse error: invalid JSON"));
        return;
      }
      res.status(400).json({
        ok: false,
        error: { code: "VALIDATION_ERROR", message: "Request body must be valid JSON" },
      });
      return;
    }
    if (parseError && parseError.type === "entity.too.large") {
      res.status(413).json({
        ok: false,
        error: { code: "VALIDATION_ERROR", message: "Request body is too large" },
      });
      return;
    }

    console.error(
      "[http] unhandled error",
      req.method,
      req.path,
      error instanceof Error ? `${error.name}: ${error.message}` : typeof error,
    );
    if (isMcp) {
      res.status(500).json(rpcError(null, -32603, "Internal server error"));
      return;
    }
    res.status(500).json({
      ok: false,
      error: { code: "INTERNAL_ERROR", message: "Internal server error" },
    });
  });

  return app;
}
