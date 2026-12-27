"use client";

import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FEATURES } from "../lib/flags";
import { formatEta, formatInr } from "../lib/format";
import {
  api,
  approveOrder,
  callTool,
  createGroup,
  endSession,
  fetchCart,
  fetchOrders,
  loadSession,
  loginSession,
  orderStreamUrl,
  patchProfile,
  previewOrder,
  sendChat,
  signupSession,
  startEvalSession,
} from "../lib/client";
import type {
  Cart,
  ChatResponse,
  City,
  Diet,
  Order,
  Preview,
  Profile,
  SearchRestaurant,
  TraceEntry,
} from "../lib/types";

const CITIES: City[] = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const DIETS: Diet[] = ["veg", "jain", "eggetarian", "nonveg"];
const ORDER_STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;

type ViewTab = "chat" | "cart" | "orders" | "address" | "group";
type AuthMode = "login" | "signup" | "demo";

interface Message {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  trace?: TraceEntry[];
  preview?: Preview | null;
  clarification?: boolean;
}

interface ActivityItem extends TraceEntry {
  key: string;
}

function uid(): string {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

type BrowserSpeech = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: Event) => void) | null;
  onend: (() => void) | null;
};

function SpeechCtor(): (new () => BrowserSpeech) | null {
  const w = window as Window & {
    SpeechRecognition?: new () => BrowserSpeech;
    webkitSpeechRecognition?: new () => BrowserSpeech;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/* ------------------------------------------------------------------ */
/* Minimal inline icons (zero extra deps)                              */
/* ------------------------------------------------------------------ */

function Icon({ children, className = "w-4 h-4" }: { children: ReactNode; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const Icons = {
  Fork: () => (
    <Icon className="w-5 h-5">
      <path d="M7 3v7a2 2 0 0 0 2 2h0a2 2 0 0 0 2-2V3" />
      <path d="M9 12v9" />
      <path d="M16 3v18" />
      <path d="M16 3c2 0 3 2 3 5s-1 4-3 4" />
    </Icon>
  ),
  Chat: () => (
    <Icon>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </Icon>
  ),
  Bag: () => (
    <Icon>
      <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z" />
      <path d="M3 6h18" />
      <path d="M16 10a4 4 0 0 1-8 0" />
    </Icon>
  ),
  Box: () => (
    <Icon>
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </Icon>
  ),
  Pin: () => (
    <Icon>
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 1 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </Icon>
  ),
  Users: () => (
    <Icon>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </Icon>
  ),
  Shield: () => (
    <Icon className="w-4 h-4">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
      <path d="m9 12 2 2 4-4" />
    </Icon>
  ),
  Bot: () => (
    <Icon className="w-4 h-4">
      <rect x="4" y="8" width="16" height="11" rx="3" />
      <path d="M12 8V4" />
      <circle cx="9" cy="13.5" r="1" fill="currentColor" />
      <circle cx="15" cy="13.5" r="1" fill="currentColor" />
    </Icon>
  ),
  Moon: () => (
    <Icon className="w-3.5 h-3.5">
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </Icon>
  ),
  Sun: () => (
    <Icon className="w-3.5 h-3.5">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </Icon>
  ),
  Send: () => (
    <Icon className="w-4 h-4">
      <path d="m22 2-7 20-4-9-9-4Z" />
      <path d="M22 2 11 13" />
    </Icon>
  ),
  Mic: () => (
    <Icon className="w-4 h-4">
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <path d="M12 19v3" />
    </Icon>
  ),
  Search: () => (
    <Icon className="w-3.5 h-3.5">
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </Icon>
  ),
  Logout: () => (
    <Icon className="w-4 h-4">
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <polyline points="16 17 21 12 16 7" />
      <line x1="21" x2="9" y1="12" y2="12" />
    </Icon>
  ),
  Check: () => (
    <Icon className="w-3.5 h-3.5">
      <circle cx="12" cy="12" r="9" />
      <path d="m9 12 2 2 4-4" />
    </Icon>
  ),
  Alert: () => (
    <Icon className="w-3.5 h-3.5">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4M12 16h.01" />
    </Icon>
  ),
};

/* ------------------------------------------------------------------ */
/* Safe inline markdown renderer                                       */
/* ------------------------------------------------------------------ */

function renderInline(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={i} className="font-semibold">{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={i}
          className="px-1 py-0.5 rounded text-[12px] font-mono"
          style={{ background: "var(--surface)", border: "1px solid var(--line)" }}
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={i}>{part.slice(1, -1)}</em>;
    }
    return <span key={i}>{part}</span>;
  });
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableDelimiter(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function RichMessage({ text }: { text: string }) {
  const lines = text.split("\n");
  const blocks: ReactNode[] = [];
  let listItems: ReactNode[] = [];
  let listType: "ul" | "ol" | null = null;

  const flushList = (key: string) => {
    if (!listItems.length) return;
    if (listType === "ol") {
      blocks.push(
        <ol key={key} className="list-decimal pl-5 space-y-1 my-1.5 text-[14px] leading-relaxed">
          {listItems}
        </ol>,
      );
    } else {
      blocks.push(
        <ul key={key} className="list-disc pl-5 space-y-1 my-1.5 text-[14px] leading-relaxed">
          {listItems}
        </ul>,
      );
    }
    listItems = [];
    listType = null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trimEnd();

    // Detect GFM Markdown pipe table
    if (
      line.includes("|") &&
      idx + 1 < lines.length &&
      isTableDelimiter(lines[idx + 1])
    ) {
      flushList(`tbl-${idx}`);
      const headers = parseTableRow(line);
      const rows: string[][] = [];
      let j = idx + 2;
      while (j < lines.length && lines[j].trim().includes("|")) {
        rows.push(parseTableRow(lines[j]));
        j += 1;
      }
      blocks.push(
        <div key={`table-${idx}`} className="tg-table-wrap">
          <table className="tg-table">
            <thead>
              <tr>
                {headers.map((h, hi) => (
                  <th key={hi}>{renderInline(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(row[ci] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      idx = j - 1;
      continue;
    }

    const bullet = line.match(/^\s*[-*•]\s+(.+)/);
    const num = line.match(/^\s*\d+\.\s+(.+)/);
    if (bullet) {
      if (listType === "ol") flushList(`l-${idx}`);
      listType = "ul";
      listItems.push(<li key={idx}>{renderInline(bullet[1])}</li>);
      continue;
    }
    if (num) {
      if (listType === "ul") flushList(`l-${idx}`);
      listType = "ol";
      listItems.push(<li key={idx}>{renderInline(num[1])}</li>);
      continue;
    }
    flushList(`l-${idx}`);
    if (line.trim() === "") {
      blocks.push(<div key={idx} className="h-2" />);
    } else if (/^###\s+/.test(line)) {
      blocks.push(
        <p key={idx} className="font-semibold text-[14px] mt-1">
          {renderInline(line.replace(/^###\s+/, ""))}
        </p>,
      );
    } else {
      blocks.push(
        <p key={idx} className="text-[14px] leading-relaxed">
          {renderInline(line)}
        </p>,
      );
    }
  }
  flushList("end");
  return <div>{blocks}</div>;
}

/* ------------------------------------------------------------------ */
/* Main App                                                            */
/* ------------------------------------------------------------------ */

export function GenieApp() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [booting, setBooting] = useState(true);
  const [authMode, setAuthMode] = useState<AuthMode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [city, setCity] = useState<City>("Bengaluru");
  const [diet, setDiet] = useState<Diet>("veg");
  const [budget, setBudget] = useState("400");
  const [allergens, setAllergens] = useState("");

  const [activeTab, setActiveTab] = useState<ViewTab>("chat");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [input, setInput] = useState("");
  const [voiceDraft, setVoiceDraft] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [sessionId, setSessionId] = useState<string | undefined>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [expandedActivity, setExpandedActivity] = useState<Record<string, boolean>>({});
  const [cart, setCart] = useState<Cart | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [highValueAck, setHighValueAck] = useState(false);
  const [mobileCartOpen, setMobileCartOpen] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFilter, setSearchFilter] = useState<"all" | "quick" | "budget" | "top">("all");
  const [searchHits, setSearchHits] = useState<SearchRestaurant[]>([]);
  const [searching, setSearching] = useState(false);
  const [groupLink, setGroupLink] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const recognitionRef = useRef<BrowserSpeech | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchSeq = useRef(0);

  const highValue = Boolean(preview?.requires_high_value_ack);
  const itemCount = cart?.item_count ?? 0;

  useEffect(() => {
    const saved = window.localStorage.getItem("twiggy-theme");
    const next =
      saved === "dark" || saved === "light"
        ? saved
        : window.matchMedia("(prefers-color-scheme: dark)").matches
          ? "dark"
          : "light";
    setTheme(next);
    document.documentElement.dataset.theme = next;
  }, []);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    window.localStorage.setItem("twiggy-theme", next);
  };

  const hydrateSignedIn = useCallback(async (loaded: Profile) => {
    setProfile(loaded);
    setCity(loaded.city);
    setDiet(loaded.diet);
    setAllergens(loaded.allergens.join(", "));
    setBudget(loaded.budget ? String(loaded.budget) : "");
    setMessages((prev) =>
      prev.length > 0
        ? prev
        : [
            {
              id: uid(),
              role: "assistant",
              text: `Hey! I'm Twig, your personal food assistant. 🍜\n\nTell me what you're craving in **${loaded.city}**. I'll find delicious options while strictly enforcing your **${loaded.diet}** diet${
                loaded.allergens.length > 0 ? ` and avoiding **${loaded.allergens.join(", ")}**` : ""
              }.`,
            },
          ],
    );
    try {
      const [c, o] = await Promise.all([fetchCart(), fetchOrders().catch(() => [])]);
      setCart(c);
      setOrders(o);
      if (o[0] && o[0].status !== "DELIVERED" && o[0].status !== "CANCELLED") {
        setOrder(o[0]);
      }
    } catch {
      // Keep UI usable even if initial fetch fails.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadSession()
      .then((res) => {
        if (!cancelled && res.profile) {
          void hydrateSignedIn(res.profile);
        }
      })
      .finally(() => {
        if (!cancelled) setBooting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hydrateSignedIn]);

  // Live SSE order tracking stream
  useEffect(() => {
    if (!order || order.status === "DELIVERED" || order.status === "CANCELLED") return;
    const source = new EventSource(orderStreamUrl(order.id), { withCredentials: true });
    const update = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as { order?: Order; status?: Order["status"] };
        if (data.order) {
          setOrder(data.order);
          setOrders((prev) => {
            const exists = prev.some((o) => o.id === data.order!.id);
            return exists
              ? prev.map((o) => (o.id === data.order!.id ? data.order! : o))
              : [data.order!, ...prev];
          });
        }
      } catch {
        // Ignore malformed SSE event.
      }
    };
    source.addEventListener("snapshot", update);
    source.addEventListener("order", update);
    return () => source.close();
  }, [order?.id, order?.status]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, busy]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        (event.key === "k" && (event.metaKey || event.ctrlKey)) ||
        (event.key === "/" &&
          document.activeElement?.tagName !== "TEXTAREA" &&
          document.activeElement?.tagName !== "INPUT")
      ) {
        if (profile) {
          event.preventDefault();
          setSearchOpen(true);
        }
      }
      if (event.key === "Escape") {
        setSearchOpen(false);
        setMobileCartOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [profile]);

  useEffect(() => {
    if (searchOpen) window.setTimeout(() => searchInputRef.current?.focus(), 40);
  }, [searchOpen]);

  const parsedAllergens = () =>
    allergens
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  /* Auth handlers */
  const handleAuthSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (authMode === "login") {
        const res = await loginSession({ email: email.trim(), password });
        if (!res.profile) throw new Error("Could not load profile after login.");
        setMessages([]);
        setActivity([]);
        await hydrateSignedIn(res.profile);
      } else if (authMode === "signup") {
        if (password.length < 8) {
          throw new Error("Password must be at least 8 characters.");
        }
        const res = await signupSession({
          email: email.trim(),
          password,
          city,
          diet,
          allergens: parsedAllergens(),
          ...(budget ? { budget: Number(budget) } : {}),
        });
        if (!res.profile) throw new Error("Could not load profile after signup.");
        setMessages([]);
        setActivity([]);
        await hydrateSignedIn(res.profile);
      } else {
        const res = await startEvalSession({
          diet,
          city,
          allergens: parsedAllergens(),
          ...(budget ? { budget: Number(budget) } : {}),
        });
        setMessages([]);
        setActivity([]);
        await hydrateSignedIn(res.profile);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    await endSession();
    setProfile(null);
    setCart(null);
    setPreview(null);
    setOrder(null);
    setOrders([]);
    setMessages([]);
    setActivity([]);
    setSessionId(undefined);
    setGroupLink(null);
    setActiveTab("chat");
    setError(null);
    setNotice(null);
  };

  const pushActivity = (entries?: TraceEntry[]) => {
    if (!entries?.length) return;
    setActivity((prev) => [
      ...entries.map((e) => ({ ...e, key: uid() })),
      ...prev,
    ].slice(0, 40));
  };

  /* Chat & ordering handlers */
  const onSend = async (event?: FormEvent, overrideText?: string) => {
    event?.preventDefault();
    const message = (overrideText ?? input).trim();
    if (!message || busy || !profile) return;
    setInput("");
    setVoiceDraft(null);
    setBusy(true);
    setError(null);
    setActiveTab("chat");
    setMessages((prev) => [...prev, { id: uid(), role: "user", text: message }]);
    try {
      const response: ChatResponse = await sendChat(message, sessionId);
      setSessionId(response.session_id);
      setCart(response.cart);
      setPreview(response.preview);
      setHighValueAck(false);
      pushActivity(response.trace);
      if (response.order) {
        setOrder(response.order);
        setOrders((prev) => [response.order!, ...prev.filter((o) => o.id !== response.order!.id)]);
      }
      setMessages((prev) => [
        ...prev,
        {
          id: uid(),
          role: "assistant",
          text: response.reply,
          trace: response.trace,
          preview: response.preview,
          clarification: response.clarification,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Chat failed");
    } finally {
      setBusy(false);
    }
  };

  const runSearch = useCallback(
    async (query = "", filter: "all" | "quick" | "budget" | "top" = "all") => {
      if (!profile) return;
      const seq = ++searchSeq.current;
      setSearching(true);
      try {
        const data = await callTool<{ results: SearchRestaurant[] }>("search_restaurants", {
          ...(query.trim() ? { query: query.trim() } : {}),
          ...(filter === "budget" && budget ? { max_total: Number(budget) } : {}),
          ...(filter === "quick" ? { max_eta: 30 } : {}),
          ...(filter === "top" ? { min_rating: 4 } : {}),
          limit: 12,
        });
        if (seq === searchSeq.current) {
          setSearchHits(data.results ?? []);
          pushActivity([
            {
              step: 1,
              tool: "search_restaurants",
              args: { query: query.trim() || undefined, filter },
              duration_ms: 0,
              outcome: "ok",
              result_count: (data.results ?? []).length,
            },
          ]);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Search failed");
      } finally {
        if (seq === searchSeq.current) setSearching(false);
      }
    },
    [profile, budget],
  );

  const editCart = async (
    args: {
      dish_id?: string;
      quantity?: number;
      operation: "add" | "set_quantity" | "remove" | "clear";
      replace_cart?: boolean;
    },
  ) => {
    setBusy(true);
    setError(null);
    const t0 = performance.now();
    try {
      const res = await callTool<{ cart: Cart }>("add_to_cart", {
        ...args,
        expected_cart_version: cart?.version,
      });
      setCart(res.cart);
      setPreview(null);
      setHighValueAck(false);
      pushActivity([
        {
          step: 1,
          tool: "add_to_cart",
          args,
          duration_ms: Math.round(performance.now() - t0),
          outcome: "ok",
          result_count: res.cart.item_count,
        },
      ]);
      if (args.operation === "add") {
        setNotice("Added to your safe cart.");
        window.setTimeout(() => setNotice(null), 2200);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Cart update failed";
      const code = (err as { code?: string })?.code;
      setError(msg);
      pushActivity([
        {
          step: 1,
          tool: "add_to_cart",
          args,
          duration_ms: Math.round(performance.now() - t0),
          outcome: "error",
          result_count: 0,
          reason_code: code,
        },
      ]);
    } finally {
      setBusy(false);
    }
  };

  const handlePreview = async () => {
    setBusy(true);
    setError(null);
    const t0 = performance.now();
    try {
      const data = await previewOrder();
      setPreview(data);
      setHighValueAck(false);
      pushActivity([
        {
          step: 1,
          tool: "preview_order",
          args: {},
          duration_ms: Math.round(performance.now() - t0),
          outcome: "ok",
          result_count: data.items.length,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Preview failed");
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = async () => {
    if (!preview) return;
    if (preview.requires_high_value_ack && !highValueAck) {
      setError(`Confirm the exact total (${formatInr(preview.total)}) above ₹2,000 first.`);
      return;
    }
    setBusy(true);
    setError(null);
    const t0 = performance.now();
    try {
      const res = await approveOrder({
        confirmation_id: preview.confirmation_id,
        displayed_total: preview.total,
        high_value_confirmed: preview.requires_high_value_ack ? highValueAck : false,
      });
      setPreview(null);
      setHighValueAck(false);
      setCart(res.cart);
      if (res.order) {
        setOrder(res.order);
        setOrders((prev) => [res.order, ...prev.filter((o) => o.id !== res.order.id)]);
        setMessages((prev) => [
          ...prev,
          {
            id: uid(),
            role: "assistant",
            text: `Order placed with **${res.order.restaurant_name}** for **${formatInr(res.order.total)}** (ETA ${formatEta(res.order.eta_mins)}). Track it live in **My orders**.`,
          },
        ]);
      }
      pushActivity([
        {
          step: 1,
          tool: "place_order",
          args: { confirmation_id: preview.confirmation_id.slice(0, 8) + "…" },
          duration_ms: Math.round(performance.now() - t0),
          outcome: "ok",
          result_count: 1,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not place order");
    } finally {
      setBusy(false);
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await callTool<{ order: Order }>("cancel_order", { order_id: orderId });
      setOrder(res.order);
      setOrders((prev) => prev.map((o) => (o.id === res.order.id ? res.order : o)));
      setNotice("Order cancelled.");
      window.setTimeout(() => setNotice(null), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancellation failed");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const updated = await patchProfile({
        city,
        diet,
        allergens: parsedAllergens(),
        budget: budget ? Number(budget) : null,
      });
      setProfile(updated);
      setPreview(null);
      setNotice("Profile & dietary guardrails saved.");
      window.setTimeout(() => setNotice(null), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update profile");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateGroup = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await createGroup();
      const url = `${window.location.origin}/group/${res.group.code}?invite=${encodeURIComponent(res.invite_token)}`;
      setGroupLink(url);
      setActiveTab("group");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create group cart");
    } finally {
      setBusy(false);
    }
  };

  const toggleVoice = () => {
    if (!FEATURES.voice) return;
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    const Ctor = SpeechCtor();
    if (!Ctor) {
      setError("Voice input is not supported in this browser.");
      return;
    }
    const rec = new Ctor();
    rec.lang = "en-IN";
    rec.continuous = false;
    rec.interimResults = true;
    rec.onresult = (event) => {
      const parts: string[] = [];
      for (let i = 0; i < event.results.length; i += 1) {
        parts.push(event.results[i][0].transcript);
      }
      setVoiceDraft(parts.join(" "));
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  };

  const profileInitial = useMemo(() => {
    if (profile?.email) return profile.email[0]!.toUpperCase();
    return profile?.diet?.[0]?.toUpperCase() ?? "G";
  }, [profile]);

  const profileName = profile?.email ? profile.email.split("@")[0] : "Demo user";

  /* ---------------------------------------------------------------- */
  /* Loading state                                                     */
  /* ---------------------------------------------------------------- */
  if (booting) {
    return (
      <div className="min-h-screen grid place-items-center" style={{ background: "var(--canvas)" }}>
        <div className="flex items-center gap-3 text-sm" style={{ color: "var(--muted)" }}>
          <span
            className="w-2.5 h-2.5 rounded-full tg-pulse"
            style={{ background: "var(--accent)" }}
          />
          Loading Twig…
        </div>
      </div>
    );
  }

  /* ---------------------------------------------------------------- */
  /* Signed-out Auth View (Email Login / Sign Up / Quick Demo)         */
  /* ---------------------------------------------------------------- */
  if (!profile) {
    return (
      <div className="min-h-screen flex flex-col" style={{ background: "var(--canvas)" }}>
        <header className="w-full max-w-6xl mx-auto px-6 py-5 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <span
              className="w-9 h-9 rounded-xl grid place-items-center"
              style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
            >
              <Icons.Fork />
            </span>
            <span className="text-[22px] font-bold tracking-tight" style={{ color: "var(--text)" }}>
              twig<span style={{ color: "var(--accent)" }}>.</span>
            </span>
          </div>
          <button
            type="button"
            onClick={toggleTheme}
            className="tg-btn-ghost px-3 py-1.5 rounded-full text-xs font-medium inline-flex items-center gap-1.5"
          >
            {theme === "dark" ? <Icons.Sun /> : <Icons.Moon />}
            {theme === "dark" ? "Light mode" : "Dark mode"}
          </button>
        </header>

        <main className="flex-1 w-full max-w-6xl mx-auto px-6 py-6 grid lg:grid-cols-12 gap-10 items-center">
          <div className="lg:col-span-6 space-y-6">
            <div
              className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              <Icons.Shield />
              SQL-enforced diet & allergen guardrails
            </div>
            <h1 className="text-4xl sm:text-5xl font-bold tracking-tight leading-[1.08]">
              Order safely with your{" "}
              <span style={{ color: "var(--accent)" }}>AI assistant Twig</span>.
            </h1>
            <p className="text-base leading-relaxed max-w-lg" style={{ color: "var(--muted)" }}>
              Every recommendation is filtered against your saved diet and allergens before it hits
              your cart. Watch every MCP tool call live, approve SHA-256 quotes before ordering, and
              track deliveries in real time.
            </p>
            <div className="grid grid-cols-3 gap-3 max-w-md pt-2">
              {[
                ["120", "Restaurants"],
                ["3,000", "Safe-checked dishes"],
                ["8", "Typed MCP tools"],
              ].map(([value, label]) => (
                <div key={label} className="tg-card rounded-2xl p-3.5">
                  <div className="text-xl font-bold" style={{ color: "var(--text)" }}>
                    {value}
                  </div>
                  <div className="text-xs mt-0.5" style={{ color: "var(--muted)" }}>
                    {label}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-6 flex justify-center lg:justify-end">
            <div className="tg-card rounded-3xl p-6 sm:p-7 w-full max-w-md">
              <div
                className="grid grid-cols-3 p-1 rounded-xl mb-6 text-xs font-semibold"
                style={{ background: "var(--bubble)", border: "1px solid var(--line)" }}
              >
                {(
                  [
                    ["login", "Sign in"],
                    ["signup", "Sign up"],
                    ["demo", "Quick demo"],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => {
                      setAuthMode(mode);
                      setError(null);
                    }}
                    className={`py-2 rounded-lg transition ${
                      authMode === mode ? "shadow-sm" : ""
                    }`}
                    style={
                      authMode === mode
                        ? { background: "var(--surface)", color: "var(--text)" }
                        : { color: "var(--muted)" }
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>

              <form onSubmit={handleAuthSubmit} className="space-y-4">
                {(authMode === "login" || authMode === "signup") && (
                  <>
                    <div>
                      <label className="block text-xs font-medium mb-1.5" style={{ color: "var(--muted)" }}>
                        Email address
                      </label>
                      <input
                        type="email"
                        required
                        autoComplete="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@example.com"
                        className="tg-input w-full px-3.5 py-2.5 rounded-xl text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium mb-1.5" style={{ color: "var(--muted)" }}>
                        Password
                      </label>
                      <input
                        type="password"
                        required
                        minLength={authMode === "signup" ? 8 : 1}
                        autoComplete={authMode === "login" ? "current-password" : "new-password"}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder={authMode === "signup" ? "At least 8 characters" : "••••••••"}
                        className="tg-input w-full px-3.5 py-2.5 rounded-xl text-sm"
                      />
                    </div>
                  </>
                )}

                {(authMode === "signup" || authMode === "demo") && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium mb-1.5" style={{ color: "var(--muted)" }}>
                          City
                        </label>
                        <select
                          value={city}
                          onChange={(e) => setCity(e.target.value as City)}
                          className="tg-input w-full px-3 py-2.5 rounded-xl text-sm"
                        >
                          {CITIES.map((c) => (
                            <option key={c} value={c}>{c}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-xs font-medium mb-1.5" style={{ color: "var(--muted)" }}>
                          Diet
                        </label>
                        <select
                          value={diet}
                          onChange={(e) => setDiet(e.target.value as Diet)}
                          className="tg-input w-full px-3 py-2.5 rounded-xl text-sm"
                        >
                          {DIETS.map((d) => (
                            <option key={d} value={d}>{d}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium mb-1.5" style={{ color: "var(--muted)" }}>
                          Allergens
                        </label>
                        <input
                          type="text"
                          value={allergens}
                          onChange={(e) => setAllergens(e.target.value)}
                          placeholder="peanut, dairy"
                          className="tg-input w-full px-3 py-2.5 rounded-xl text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium mb-1.5" style={{ color: "var(--muted)" }}>
                          Budget (₹)
                        </label>
                        <input
                          type="number"
                          min={50}
                          value={budget}
                          onChange={(e) => setBudget(e.target.value)}
                          placeholder="400"
                          className="tg-input w-full px-3 py-2.5 rounded-xl text-sm"
                        />
                      </div>
                    </div>
                  </>
                )}

                {error && (
                  <div
                    className="text-xs px-3.5 py-2.5 rounded-xl"
                    style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
                  >
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={busy}
                  className="tg-btn-primary w-full py-2.5 rounded-xl text-sm font-semibold disabled:opacity-60"
                >
                  {busy
                    ? "Please wait…"
                    : authMode === "login"
                      ? "Sign in to Twig"
                      : authMode === "signup"
                        ? "Create account"
                        : "Start instant demo"}
                </button>
              </form>

              <p className="text-[11px] text-center mt-4" style={{ color: "var(--subtle)" }}>
                Protected with HttpOnly sessions · Server-side MCP enforcement
              </p>
            </div>
          </div>
        </main>
      </div>
    );
  }

  /* ---------------------------------------------------------------- */
  /* Reusable Live Cart Panel                                          */
  /* ---------------------------------------------------------------- */
  const renderCartBody = () => (
    <div className="space-y-3">
      <div
        className="rounded-2xl p-3 flex items-center gap-3"
        style={{ background: "var(--bubble)", border: "1px solid var(--line)" }}
      >
        <span
          className="w-9 h-9 rounded-xl grid place-items-center shrink-0"
          style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
        >
          <Icons.Bag />
        </span>
        <div>
          <div className="text-sm font-semibold">
            {itemCount} {itemCount === 1 ? "item" : "items"}
          </div>
          <div className="text-xs" style={{ color: "var(--muted)" }}>
            {cart?.restaurant_name ?? "In your basket"}
          </div>
        </div>
      </div>

      {itemCount === 0 ? (
        <div className="py-6 text-center space-y-1.5">
          <div className="inline-flex opacity-40" style={{ color: "var(--muted)" }}>
            <Icons.Fork />
          </div>
          <p className="text-sm font-medium">Your cart is empty.</p>
          <p className="text-xs" style={{ color: "var(--muted)" }}>
            Ask Twig to discover something delicious.
          </p>
        </div>
      ) : (
        <>
          <div className="space-y-2">
            {cart!.items.map((item) => (
              <div
                key={item.dish_id}
                className="rounded-xl p-2.5 flex items-center justify-between gap-2"
                style={{ background: "var(--canvas)", border: "1px solid var(--line)" }}
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold truncate">{item.name}</div>
                  <div className="text-[11px]" style={{ color: "var(--muted)" }}>
                    {formatInr(item.line_total)}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void editCart(
                        item.quantity <= 1
                          ? { dish_id: item.dish_id, operation: "remove" }
                          : { dish_id: item.dish_id, quantity: item.quantity - 1, operation: "set_quantity" },
                      )
                    }
                    className="tg-btn-ghost w-6 h-6 rounded-md text-xs font-semibold grid place-items-center"
                    aria-label="Decrease quantity"
                  >
                    −
                  </button>
                  <span className="text-xs w-5 text-center font-medium">{item.quantity}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void editCart({
                        dish_id: item.dish_id,
                        quantity: item.quantity + 1,
                        operation: "set_quantity",
                      })
                    }
                    className="tg-btn-ghost w-6 h-6 rounded-md text-xs font-semibold grid place-items-center"
                    aria-label="Increase quantity"
                  >
                    +
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div
            className="text-xs space-y-1 pt-2 border-t"
            style={{ borderColor: "var(--line)", color: "var(--muted)" }}
          >
            <div className="flex justify-between">
              <span>Subtotal</span>
              <span>{formatInr(cart!.subtotal)}</span>
            </div>
            <div className="flex justify-between">
              <span>Delivery & fees</span>
              <span>{formatInr(cart!.delivery_fee + cart!.platform_fee + cart!.tax)}</span>
            </div>
            <div className="flex justify-between text-sm font-semibold pt-1" style={{ color: "var(--text)" }}>
              <span>Total</span>
              <span>{formatInr(cart!.total)}</span>
            </div>
            {cart!.exceeds_budget && (
              <p className="text-[11px] font-medium pt-1" style={{ color: "var(--accent-strong)" }}>
                Exceeds saved budget of {formatInr(cart!.budget ?? 0)}.
              </p>
            )}
          </div>

          {!preview ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handlePreview()}
              className="tg-btn-primary w-full py-2 rounded-xl text-xs font-semibold"
            >
              Preview order
            </button>
          ) : (
            <div
              className="rounded-xl p-2.5 space-y-2"
              style={{ background: "var(--accent-soft)", border: "1px solid var(--accent)" }}
            >
              <div className="text-xs font-semibold" style={{ color: "var(--accent-strong)" }}>
                Quote ready · {formatInr(preview.total)}
              </div>
              {highValue && (
                <label className="flex items-start gap-2 text-[11px] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={highValueAck}
                    onChange={(e) => setHighValueAck(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>I confirm this order above ₹2,000 ({formatInr(preview.total)}).</span>
                </label>
              )}
              <button
                type="button"
                disabled={busy || (highValue && !highValueAck)}
                onClick={() => void handleApprove()}
                className="tg-btn-primary w-full py-2 rounded-xl text-xs font-semibold disabled:opacity-50"
              >
                Approve & place {formatInr(preview.total)}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );

  /* ---------------------------------------------------------------- */
  /* Signed-in Shuffled Top-Nav + 3-Column Workspace                   */
  /* ---------------------------------------------------------------- */
  const navItems: Array<{ id: ViewTab; label: string; icon: ReactNode; badge?: number }> = [
    { id: "chat", label: "Twig chat", icon: <Icons.Chat /> },
    { id: "cart", label: "My cart", icon: <Icons.Bag />, badge: itemCount || undefined },
    { id: "orders", label: "My orders", icon: <Icons.Box />, badge: orders.length || undefined },
    { id: "address", label: "Delivery & diet", icon: <Icons.Pin /> },
    ...(FEATURES.group ? [{ id: "group" as const, label: "Group cart", icon: <Icons.Users /> }] : []),
  ];

  const renderToolActivity = () => (
    <div className="space-y-2 flex-1">
      {activity.length === 0 ? (
        <div
          className="text-xs py-5 text-center rounded-xl"
          style={{ color: "var(--muted)", background: "var(--surface)", border: "1px dashed var(--line-strong)" }}
        >
          MCP tool calls appear here live.
        </div>
      ) : (
        activity.slice(0, 14).map((entry) => (
          <button
            key={entry.key}
            type="button"
            onClick={() =>
              setExpandedActivity((prev) => ({ ...prev, [entry.key]: !prev[entry.key] }))
            }
            className="w-full text-left rounded-xl p-2.5 transition"
            style={{ background: "var(--surface)", border: "1px solid var(--line)" }}
          >
            <div className="flex items-center gap-2.5">
              <span
                className="w-6 h-6 rounded-full grid place-items-center shrink-0"
                style={{
                  background: entry.outcome === "ok" ? "var(--live-soft)" : "var(--danger-soft)",
                  color: entry.outcome === "ok" ? "var(--live)" : "var(--danger)",
                }}
              >
                {entry.outcome === "ok" ? <Icons.Check /> : <Icons.Alert />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold truncate">{entry.tool}</div>
                <div className="text-[11px]" style={{ color: "var(--muted)" }}>
                  {entry.outcome === "ok" ? "Completed" : entry.reason_code ?? "Blocked"}
                  {entry.duration_ms > 0 ? ` · ${entry.duration_ms}ms` : ""}
                </div>
              </div>
            </div>
            {expandedActivity[entry.key] && (
              <pre
                className="mt-2 p-2 rounded-lg text-[10px] overflow-x-auto"
                style={{ background: "var(--canvas)", color: "var(--muted)" }}
              >
                {JSON.stringify({ args: entry.args, count: entry.result_count, reason: entry.reason_code }, null, 2)}
              </pre>
            )}
          </button>
        ))
      )}
    </div>
  );

  return (
    <div className="h-screen w-full flex flex-col overflow-hidden" style={{ background: "var(--canvas)" }}>
      {/* TOP NAVIGATION BAR (shuffled original layout) */}
      <header
        className="px-4 sm:px-6 py-3 border-b flex items-center justify-between gap-3 shrink-0"
        style={{ background: "var(--surface)", borderColor: "var(--line)" }}
      >
        <div className="flex items-center gap-3 min-w-0">
          <span
            className="w-8 h-8 rounded-xl grid place-items-center shrink-0"
            style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
          >
            <Icons.Fork />
          </span>
          <div className="min-w-0">
            <div className="text-lg font-bold tracking-tight leading-none">
              twig<span style={{ color: "var(--accent)" }}>.</span>
            </div>
            <div className="flex items-center gap-1.5 text-[10px] font-medium mt-0.5" style={{ color: "var(--live)" }}>
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--live)" }} />
              Connected to Gennie API
            </div>
          </div>
        </div>

        {/* Centered pill nav (desktop) */}
        <nav
          className="hidden lg:flex items-center gap-1 p-1 rounded-xl"
          style={{ background: "var(--sidebar)", border: "1px solid var(--line)" }}
        >
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`px-3 py-1.5 rounded-lg text-xs inline-flex items-center gap-1.5 transition ${
                activeTab === item.id ? "tg-nav-active shadow-sm" : "tg-nav-item"
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.badge !== undefined && (
                <span
                  className="text-[10px] font-bold px-1.5 rounded-full"
                  style={{ background: "var(--surface)", border: "1px solid var(--line)" }}
                >
                  {item.badge}
                </span>
              )}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              setSearchOpen(true);
              void runSearch(searchQuery, searchFilter);
            }}
            className="tg-btn-ghost px-2.5 py-1.5 rounded-xl text-xs font-medium inline-flex items-center gap-1.5"
          >
            <Icons.Search />
            <span className="hidden sm:inline">Search</span>
            <kbd className="hidden xl:inline text-[10px] opacity-60 px-1 rounded border" style={{ borderColor: "var(--line)" }}>
              ⌘K
            </kbd>
          </button>
          <button
            type="button"
            onClick={toggleTheme}
            className="tg-btn-ghost px-2.5 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5"
            style={{ background: "var(--accent-soft)", color: "var(--accent-strong)", borderColor: "var(--line)" }}
          >
            {theme === "dark" ? <Icons.Sun /> : <Icons.Moon />}
            <span className="hidden sm:inline">{theme === "dark" ? "Light" : "Dark"}</span>
          </button>
          <button
            type="button"
            onClick={() => setMobileCartOpen(true)}
            className="lg:hidden tg-btn-ghost px-2.5 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5"
          >
            <Icons.Bag />
            <span>{itemCount}</span>
          </button>
          <div className="hidden sm:flex items-center gap-2 pl-2 border-l" style={{ borderColor: "var(--line)" }}>
            <span
              className="w-7 h-7 rounded-full grid place-items-center text-[11px] font-bold"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
              title={`${profileName} · ${profile.city}`}
            >
              {profileInitial}
            </span>
            <button
              type="button"
              onClick={() => void handleSignOut()}
              className="p-1.5 rounded-lg hover:opacity-80"
              style={{ color: "var(--muted)" }}
              title="Sign out"
              aria-label="Sign out"
            >
              <Icons.Logout />
            </button>
          </div>
        </div>
      </header>

      {/* Mobile nav strip */}
      <div
        className="lg:hidden flex items-center gap-1 px-3 py-2 border-b overflow-x-auto shrink-0"
        style={{ borderColor: "var(--line)", background: "var(--sidebar)" }}
      >
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setActiveTab(item.id)}
            className={`px-3 py-1.5 rounded-lg text-xs whitespace-nowrap ${
              activeTab === item.id ? "tg-nav-active" : "tg-nav-item"
            }`}
          >
            {item.label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => void handleSignOut()}
          className="ml-auto px-2.5 py-1.5 rounded-lg text-xs whitespace-nowrap"
          style={{ color: "var(--muted)" }}
        >
          Sign out
        </button>
      </div>

      {/* BODY: 3-COLUMN WORKSPACE */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* LEFT RAIL: Guardrails summary + Tool activity (shuffled!) */}
        <aside
          className="hidden md:flex flex-col w-72 shrink-0 border-r overflow-y-auto tg-scroll p-4 gap-4"
          style={{ background: "var(--sidebar)", borderColor: "var(--line)" }}
        >
          <div className="tg-card rounded-2xl p-3.5 space-y-2.5">
            <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: "var(--accent-strong)" }}>
              <Icons.Shield />
              Dietary guardrails enabled
            </div>
            <div className="grid grid-cols-2 gap-2 text-[11px]">
              <div className="rounded-lg px-2.5 py-1.5" style={{ background: "var(--canvas)" }}>
                <div style={{ color: "var(--subtle)" }}>City</div>
                <div className="font-semibold">{profile.city}</div>
              </div>
              <div className="rounded-lg px-2.5 py-1.5" style={{ background: "var(--canvas)" }}>
                <div style={{ color: "var(--subtle)" }}>Diet</div>
                <div className="font-semibold capitalize">{profile.diet}</div>
              </div>
              <div className="rounded-lg px-2.5 py-1.5 col-span-2" style={{ background: "var(--canvas)" }}>
                <div style={{ color: "var(--subtle)" }}>Excluded allergens</div>
                <div className="font-semibold">
                  {profile.allergens.length > 0 ? profile.allergens.join(", ") : "None"}
                </div>
              </div>
            </div>
          </div>

          <div className="flex-1 flex flex-col min-h-0">
            <div className="flex items-center justify-between mb-2.5 px-1">
              <div className="text-sm font-bold">Tool activity</div>
              <span
                className="text-[10px] font-bold px-2 py-0.5 rounded-full tracking-wide"
                style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
              >
                LIVE
              </span>
            </div>
            {renderToolActivity()}
            <div
              className="mt-3 pt-3 border-t flex items-center gap-2 text-[11px] font-medium"
              style={{ borderColor: "var(--line)", color: "var(--accent-strong)" }}
            >
              <Icons.Shield />
              Secure ordering with dietary checks
            </div>
          </div>
        </aside>

        {/* CENTER MAIN */}
        <div className="flex-1 flex flex-col min-w-0 h-full">
          {/* Notices / errors */}
          {(error || notice) && (
            <div className="px-4 sm:px-6 pt-3 shrink-0">
              {error && (
                <div
                  className="text-xs px-3.5 py-2.5 rounded-xl flex items-center justify-between"
                  style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
                >
                  <span>{error}</span>
                  <button type="button" onClick={() => setError(null)} className="font-bold ml-3">
                    ×
                  </button>
                </div>
              )}
              {notice && !error && (
                <div
                  className="text-xs px-3.5 py-2.5 rounded-xl"
                  style={{ background: "var(--live-soft)", color: "var(--live)" }}
                >
                  {notice}
                </div>
              )}
            </div>
          )}

          {/* TAB CONTENT */}
          {activeTab === "chat" && (
            <>
              <div ref={listRef} className="flex-1 overflow-y-auto tg-scroll px-4 sm:px-6 py-5 space-y-4">
                {messages.length <= 1 && (
                  <div className="flex flex-wrap gap-2 pb-1">
                    {[
                      "Something spicy under 300 in 30 min",
                      "What are the available options?",
                      "Order a light Jain lunch",
                      "Mujhe dosa chahiye under 350",
                    ].map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => void onSend(undefined, prompt)}
                        className="tg-btn-ghost px-3 py-1.5 rounded-full text-xs"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                )}

                {messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex gap-3 ${msg.role === "user" ? "justify-end" : "justify-start"}`}
                  >
                    {msg.role !== "user" && (
                      <span
                        className="w-8 h-8 rounded-xl grid place-items-center shrink-0 mt-0.5"
                        style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
                      >
                        <Icons.Bot />
                      </span>
                    )}
                    <div
                      className={`max-w-2xl rounded-2xl px-4 py-3 ${
                        msg.role === "user" ? "tg-bubble-user" : "tg-bubble-assistant"
                      }`}
                    >
                      <div
                        className="text-[11px] font-semibold mb-1"
                        style={{ color: "var(--accent-strong)" }}
                      >
                        {msg.role === "user" ? "You" : "Twig"}
                      </div>
                      <RichMessage text={msg.text} />

                      {msg.preview && (
                        <div
                          className="mt-3 p-3 rounded-xl space-y-2 text-xs"
                          style={{ background: "var(--surface)", border: "1px solid var(--line-strong)" }}
                        >
                          <div className="font-semibold flex justify-between">
                            <span>Quote · {msg.preview.restaurant.name}</span>
                            <span>{formatInr(msg.preview.total)}</span>
                          </div>
                          <div style={{ color: "var(--muted)" }}>
                            ETA {formatEta(msg.preview.eta_mins)} · Expires in 5 min
                          </div>
                          {msg.preview.requires_high_value_ack && (
                            <label className="flex items-start gap-2 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={highValueAck}
                                onChange={(e) => setHighValueAck(e.target.checked)}
                                className="mt-0.5"
                              />
                              <span>
                                Acknowledge exact total above ₹2,000 ({formatInr(msg.preview.total)}).
                              </span>
                            </label>
                          )}
                          <button
                            type="button"
                            disabled={busy || (msg.preview.requires_high_value_ack && !highValueAck)}
                            onClick={() => void handleApprove()}
                            className="tg-btn-primary px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-50"
                          >
                            Approve & place {formatInr(msg.preview.total)}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}

                {busy && (
                  <div className="flex gap-3 items-start">
                    <span
                      className="w-8 h-8 rounded-xl grid place-items-center shrink-0"
                      style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
                    >
                      <Icons.Bot />
                    </span>
                    <div className="tg-bubble-assistant rounded-2xl px-4 py-3 text-xs tg-pulse" style={{ color: "var(--muted)" }}>
                      Twig is checking menus & dietary guardrails…
                    </div>
                  </div>
                )}
              </div>

              {/* Composer */}
              <div className="px-4 sm:px-6 pb-4 pt-2 shrink-0">
                {voiceDraft !== null && (
                  <div className="max-w-3xl mx-auto mb-2 flex items-center gap-2 text-xs">
                    <input
                      value={voiceDraft}
                      onChange={(e) => setVoiceDraft(e.target.value)}
                      className="tg-input flex-1 px-3 py-1.5 rounded-lg"
                      placeholder="Edit voice transcript…"
                    />
                    <button
                      type="button"
                      onClick={() => void onSend(undefined, voiceDraft)}
                      className="tg-btn-primary px-3 py-1.5 rounded-lg font-semibold"
                    >
                      Send
                    </button>
                  </div>
                )}
                <form
                  onSubmit={(e) => void onSend(e)}
                  className="tg-composer max-w-3xl mx-auto rounded-2xl p-2 flex items-center gap-2"
                >
                  <input
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    placeholder="Ask Twig what you're craving..."
                    className="flex-1 bg-transparent px-3 py-2 text-sm focus:outline-none"
                    style={{ color: "var(--text)" }}
                  />
                  {FEATURES.voice && (
                    <button
                      type="button"
                      onClick={toggleVoice}
                      className={`p-2 rounded-xl ${listening ? "tg-pulse" : ""}`}
                      style={{
                        color: listening ? "var(--accent)" : "var(--muted)",
                        background: listening ? "var(--accent-soft)" : "transparent",
                      }}
                      title="Voice input"
                      aria-label="Voice input"
                    >
                      <Icons.Mic />
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={busy || !input.trim()}
                    className="tg-btn-primary w-10 h-10 rounded-xl grid place-items-center disabled:opacity-40"
                    aria-label="Send message"
                  >
                    <Icons.Send />
                  </button>
                </form>
                <p className="text-[11px] text-center mt-2" style={{ color: "var(--subtle)" }}>
                  Twig checks your saved dietary preferences and allergens before recommending food.
                </p>
              </div>
            </>
          )}

          {activeTab === "cart" && (
            <div className="flex-1 overflow-y-auto tg-scroll p-6">
              <div className="max-w-lg mx-auto tg-card rounded-2xl p-5">{renderCartBody()}</div>
            </div>
          )}

          {activeTab === "orders" && (
            <div className="flex-1 overflow-y-auto tg-scroll p-6 space-y-4">
              <div className="max-w-2xl mx-auto space-y-4">
                {orders.length === 0 ? (
                  <div className="tg-card rounded-2xl p-8 text-center">
                    <p className="text-sm font-medium">No orders yet.</p>
                    <p className="text-xs mt-1" style={{ color: "var(--muted)" }}>
                      Place an order through Twig chat to track it live via SSE.
                    </p>
                  </div>
                ) : (
                  orders.map((o) => {
                    const stageIdx = ORDER_STEPS.indexOf(o.status as (typeof ORDER_STEPS)[number]);
                    return (
                      <div key={o.id} className="tg-card rounded-2xl p-5 space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="text-sm font-bold">{o.restaurant_name}</div>
                            <div className="text-xs" style={{ color: "var(--muted)" }}>
                              {formatInr(o.total)} · ETA {formatEta(o.eta_mins)} · {o.status}
                            </div>
                          </div>
                          {o.cancel_allowed && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleCancelOrder(o.id)}
                              className="tg-btn-ghost px-3 py-1 rounded-lg text-xs font-medium"
                              style={{ color: "var(--danger)" }}
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                        {o.status !== "CANCELLED" && (
                          <div className="grid grid-cols-5 gap-1.5 pt-1">
                            {ORDER_STEPS.map((st, idx) => (
                              <div key={st} className="space-y-1">
                                <div
                                  className="h-1.5 rounded-full"
                                  style={{
                                    background:
                                      idx <= stageIdx ? "var(--live)" : "var(--line)",
                                  }}
                                />
                                <div className="text-[10px] truncate" style={{ color: "var(--muted)" }}>
                                  {st.replace(/_/g, " ")}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {activeTab === "address" && (
            <div className="flex-1 overflow-y-auto tg-scroll p-6">
              <form onSubmit={handleSaveProfile} className="max-w-lg mx-auto tg-card rounded-2xl p-6 space-y-4">
                <div className="text-sm font-bold">Saved profile & dietary guardrails</div>
                <p className="text-xs" style={{ color: "var(--muted)" }}>
                  Changes apply immediately to every MCP tool call and invalidate any open quote.
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>City</label>
                    <select value={city} onChange={(e) => setCity(e.target.value as City)} className="tg-input w-full px-3 py-2 rounded-xl text-sm">
                      {CITIES.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>Diet</label>
                    <select value={diet} onChange={(e) => setDiet(e.target.value as Diet)} className="tg-input w-full px-3 py-2 rounded-xl text-sm">
                      {DIETS.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
                    Excluded allergens (comma-separated)
                  </label>
                  <input
                    value={allergens}
                    onChange={(e) => setAllergens(e.target.value)}
                    placeholder="peanut, dairy, shellfish"
                    className="tg-input w-full px-3 py-2 rounded-xl text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1" style={{ color: "var(--muted)" }}>
                    Saved budget (₹)
                  </label>
                  <input
                    type="number"
                    value={budget}
                    onChange={(e) => setBudget(e.target.value)}
                    placeholder="400"
                    className="tg-input w-full px-3 py-2 rounded-xl text-sm"
                  />
                </div>
                <button type="submit" disabled={busy} className="tg-btn-primary px-5 py-2.5 rounded-xl text-sm font-semibold">
                  Save preferences
                </button>
              </form>
            </div>
          )}

          {activeTab === "group" && (
            <div className="flex-1 overflow-y-auto tg-scroll p-6">
              <div className="max-w-lg mx-auto tg-card rounded-2xl p-6 space-y-4">
                <div className="text-sm font-bold">Shared group cart</div>
                <p className="text-xs" style={{ color: "var(--muted)" }}>
                  Create a link for friends or teammates. Twig enforces the intersection of all
                  members&apos; diets and the union of their allergens automatically.
                </p>
                <button type="button" disabled={busy} onClick={() => void handleCreateGroup()} className="tg-btn-primary px-5 py-2.5 rounded-xl text-sm font-semibold">
                  Create group cart link
                </button>
                {groupLink && (
                  <div className="space-y-2 pt-2">
                    <input readOnly value={groupLink} className="tg-input w-full px-3 py-2 rounded-xl text-xs font-mono" />
                    <a href={groupLink} className="inline-block text-xs font-semibold underline" style={{ color: "var(--accent-strong)" }}>
                      Open group cart →
                    </a>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* RIGHT RAIL: Live cart */}
        <aside
          className="hidden lg:flex flex-col w-80 shrink-0 border-l overflow-y-auto tg-scroll p-5"
          style={{ background: "var(--canvas)", borderColor: "var(--line)" }}
        >
          <div className="flex items-center justify-between mb-3">
            <div>
              <div className="text-[10px] font-bold tracking-[0.12em]" style={{ color: "var(--subtle)" }}>
                YOUR ORDER
              </div>
              <div className="text-base font-bold">Live cart</div>
            </div>
            <span style={{ color: "var(--muted)" }}>
              <Icons.Bag />
            </span>
          </div>
          {renderCartBody()}
        </aside>
      </div>

      {/* Mobile Cart Drawer */}
      {mobileCartOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex justify-end" style={{ background: "rgba(0,0,0,0.45)" }}>
          <div className="w-full max-w-sm h-full p-5 overflow-y-auto" style={{ background: "var(--canvas)" }}>
            <div className="flex items-center justify-between mb-4">
              <div className="text-base font-bold">Live cart</div>
              <button type="button" onClick={() => setMobileCartOpen(false)} className="tg-btn-ghost px-2.5 py-1 rounded-lg text-xs">
                Close
              </button>
            </div>
            {renderCartBody()}
          </div>
        </div>
      )}

      {/* Search Modal (Cmd+K) */}
      {searchOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center pt-16 px-4"
          style={{ background: "rgba(0,0,0,0.45)", backdropFilter: "blur(6px)" }}
          onClick={() => setSearchOpen(false)}
        >
          <div
            className="tg-card rounded-2xl w-full max-w-xl p-4 space-y-3 max-h-[80vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2">
              <input
                ref={searchInputRef}
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  void runSearch(e.target.value, searchFilter);
                }}
                placeholder="Search safe dishes or restaurants…"
                className="tg-input flex-1 px-3.5 py-2.5 rounded-xl text-sm"
              />
              <button type="button" onClick={() => setSearchOpen(false)} className="tg-btn-ghost px-3 py-2 rounded-xl text-xs">
                Esc
              </button>
            </div>
            <div className="flex gap-1.5">
              {(
                [
                  ["all", "All safe"],
                  ["quick", "Under 30m"],
                  ["budget", "Within budget"],
                  ["top", "4★+"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setSearchFilter(id);
                    void runSearch(searchQuery, id);
                  }}
                  className={`px-3 py-1 rounded-full text-xs font-medium ${
                    searchFilter === id ? "tg-btn-primary" : "tg-btn-ghost"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="overflow-y-auto tg-scroll space-y-2 pr-1">
              {searching && (
                <div className="text-xs py-6 text-center" style={{ color: "var(--muted)" }}>
                  Filtering safe matches…
                </div>
              )}
              {!searching && searchHits.length === 0 && (
                <div className="text-xs py-6 text-center" style={{ color: "var(--muted)" }}>
                  No matching safe dishes.
                </div>
              )}
              {!searching &&
                searchHits.map((r) => (
                  <div key={r.id} className="rounded-xl p-3 space-y-2" style={{ background: "var(--canvas)", border: "1px solid var(--line)" }}>
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold">{r.name}</span>
                      <span style={{ color: "var(--muted)" }}>
                        {r.cuisine} · {r.rating}★ · {formatEta(r.eta_mins)}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {r.dishes.slice(0, 3).map((d) => (
                        <div key={d.id} className="flex items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <span className="font-medium">{d.name}</span>{" "}
                            <span style={{ color: "var(--muted)" }}>
                              {formatInr(d.delivered_total)} delivered
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void editCart({ dish_id: d.id, quantity: 1, operation: "add" })}
                            className="tg-btn-ghost px-2.5 py-1 rounded-lg font-semibold shrink-0"
                            style={{ color: "var(--accent-strong)" }}
                          >
                            + Add
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
