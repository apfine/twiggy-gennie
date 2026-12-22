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
  loadSession,
  orderStreamUrl,
  patchProfile,
  sendChat,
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
const STAGES = ["Requested", "Filtered", "Compared", "Previewed", "Approved", "Placed"] as const;

interface Message {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  trace?: TraceEntry[];
  preview?: Preview | null;
  clarification?: boolean;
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

export function GenieApp() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [boot, setBoot] = useState(false);
  const [city, setCity] = useState<City>("Bengaluru");
  const [diet, setDiet] = useState<Diet>("veg");
  const [budget, setBudget] = useState("400");
  const [allergens, setAllergens] = useState("peanut");
  const [input, setInput] = useState("");
  const [voiceDraft, setVoiceDraft] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [voiceDenied, setVoiceDenied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [cart, setCart] = useState<Cart | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [highValueAck, setHighValueAck] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const [traceOpen, setTraceOpen] = useState<Record<string, boolean>>({});
  const [searchHits, setSearchHits] = useState<SearchRestaurant[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFilter, setSearchFilter] = useState<"all" | "quick" | "budget" | "top">("all");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [skipped, setSkipped] = useState<number>(0);
  const [groupLink, setGroupLink] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const recognitionRef = useRef<BrowserSpeech | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const searchRequestRef = useRef(0);

  const highValue = Boolean(preview?.requires_high_value_ack);

  useEffect(() => {
    const saved = window.localStorage.getItem("twiggy-theme");
    const next = saved === "dark" || saved === "light"
      ? saved
      : window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    setTheme(next);
    document.documentElement.dataset.theme = next;
  }, []);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    window.localStorage.setItem("twiggy-theme", next);
  };

  useEffect(() => {
    let cancelled = false;
    loadSession()
      .then((result) => {
        if (cancelled) return;
        if (result.profile) {
          setProfile(result.profile);
          setCity(result.profile.city);
          setDiet(result.profile.diet);
          setAllergens(result.profile.allergens.join(", "));
          setBudget(result.profile.budget ? String(result.profile.budget) : "");
          fetchCart().then(setCart).catch(() => undefined);
        }
      })
      .finally(() => {
        if (!cancelled) setBoot(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.key === "k" && (event.metaKey || event.ctrlKey)) || (event.key === "/" && document.activeElement?.tagName !== "TEXTAREA" && document.activeElement?.tagName !== "INPUT")) {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key === "Escape") {
        setCartOpen(false);
        setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (searchOpen) window.setTimeout(() => searchInputRef.current?.focus(), 50);
  }, [searchOpen]);

  const startDemo = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await startEvalSession({
        diet,
        city,
        allergens: allergens
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        ...(budget ? { budget: Number(budget) } : {}),
      });
      setProfile(result.profile);
      setCart(await fetchCart());
      setMessages([
        {
          id: uid(),
          role: "system",
          text: `Demo session ready for ${result.profile.diet} in ${result.profile.city}. Ask for food, or try “something nice”.`,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start");
    } finally {
      setBusy(false);
    }
  };

  const applyChat = (response: ChatResponse) => {
    setSessionId(response.session_id);
    setCart(response.cart);
    setPreview(response.preview);
    if (response.order) setOrder(response.order);
    setHighValueAck(false);
    if (response.trace?.some((entry) => entry.reason_code === "DISH_UNAVAILABLE")) {
      setRecovery("That dish just became unavailable. Search the same restaurant first, or pick another card. Dietary rules stay in force.");
    }
    setMessages((current) => [
      ...current,
      {
        id: uid(),
        role: "assistant",
        text: response.reply,
        trace: response.trace,
        preview: response.preview,
        clarification: response.clarification,
      },
    ]);
  };

  const onSend = async (event?: FormEvent, text?: string) => {
    event?.preventDefault();
    const message = (text ?? input).trim();
    if (!message || busy || !profile) return;
    setInput("");
    setVoiceDraft(null);
    setBusy(true);
    setError(null);
    setMessages((current) => [...current, { id: uid(), role: "user", text: message }]);
    try {
      const response = await sendChat(message, sessionId);
      applyChat(response);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Chat failed");
    } finally {
      setBusy(false);
    }
  };

  const runSearch = async (query = "", filter: "all" | "quick" | "budget" | "top" = "all") => {
    if (!profile) return;
    const request = ++searchRequestRef.current;
    setSearching(true);
    setError(null);
    try {
      const data = await callTool<{
        results: SearchRestaurant[];
        excluded_unsafe_dishes: number;
      }>("search_restaurants", {
        ...(query.trim() ? { query: query.trim() } : {}),
        max_total: filter === "budget" && budget ? Number(budget) : undefined,
        max_eta: filter === "quick" ? 30 : undefined,
        min_rating: filter === "top" ? 4 : undefined,
        open_only: true,
        limit: 12,
      });
      if (request === searchRequestRef.current) {
        setSearchHits(data.results ?? []);
        setSkipped(data.excluded_unsafe_dishes ?? 0);
      }
    } catch (err) {
      if (request === searchRequestRef.current) setError(err instanceof Error ? err.message : "Search failed");
    } finally {
      if (request === searchRequestRef.current) setSearching(false);
    }
  };

  useEffect(() => {
    if (!profile) return;
    const timer = window.setTimeout(() => void runSearch(searchQuery, searchFilter), searchQuery ? 220 : 0);
    return () => window.clearTimeout(timer);
  }, [profile, searchQuery, searchFilter]);

  const exploreMeals = () => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchFilter("all");
    if (!searchQuery && searchFilter === "all") void runSearch("", "all");
    window.setTimeout(() => resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  };

  const addDish = async (dishId: string) => {
    setBusy(true);
    setError(null);
    setRecovery(null);
    try {
      await callTool("add_to_cart", { dish_id: dishId, quantity: 1, request_id: uid() });
      const next = await callTool<Preview>("preview_order", {});
      setPreview(next);
      setCart(await fetchCart());
    } catch (err) {
      const code = (err as Error & { code?: string }).code;
      if (code === "DISH_UNAVAILABLE") {
        setRecovery("That dish sold out. I have not substituted anything. Search this restaurant again or pick another card.");
      }
      setError(err instanceof Error ? err.message : "Could not add");
    } finally {
      setBusy(false);
    }
  };

  const editLine = async (dishId: string, quantity: number) => {
    setBusy(true);
    try {
      if (quantity <= 0) {
        await callTool("add_to_cart", { dish_id: dishId, operation: "remove", request_id: uid() });
      } else {
        await callTool("add_to_cart", {
          dish_id: dishId,
          quantity,
          operation: "set_quantity",
          request_id: uid(),
        });
      }
      const nextCart = await fetchCart();
      setCart(nextCart);
      if (nextCart.items.length > 0) setPreview(await callTool<Preview>("preview_order", {}));
      else setPreview(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Edit failed");
    } finally {
      setBusy(false);
    }
  };

  const onApprove = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const result = await approveOrder({
        confirmation_id: preview.confirmation_id,
        displayed_total: preview.total,
        high_value_confirmed: highValue ? highValueAck : undefined,
      });
      setOrder(result.order);
      setCart(result.cart);
      setPreview(null);
      setMessages((current) => [
        ...current,
        {
          id: uid(),
          role: "assistant",
          text: `Order placed. Total ${formatInr(result.order.total)}. Tracking live.`,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Approval failed");
    } finally {
      setBusy(false);
    }
  };

  const startVoice = () => {
    const Ctor = SpeechCtor();
    if (!Ctor) {
      setVoiceDenied(true);
      return;
    }
    const recognition = new Ctor();
    recognitionRef.current?.stop();
    setVoiceDenied(false);
    recognition.lang = navigator.language || "en-IN";
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.onresult = (event) => {
      const transcript = Array.from(event.results)
        .map((result) => result[0]?.transcript ?? "")
        .join(" ");
      setVoiceDraft(transcript);
      setInput(transcript);
      if (transcript.trim()) inputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    };
    recognition.onerror = () => {
      setVoiceDenied(true);
      setListening(false);
    };
    recognition.onend = () => setListening(false);
    recognitionRef.current = recognition;
    setListening(true);
    try {
      recognition.start();
    } catch {
      setVoiceDenied(true);
      setListening(false);
    }
  };

  const stopVoice = () => {
    recognitionRef.current?.stop();
    setListening(false);
  };

  const shareGroup = async () => {
    setBusy(true);
    try {
      const created = await createGroup();
      const url = `${window.location.origin}/group/${created.group.code}?invite=${created.invite_token}`;
      setGroupLink(url);
      await navigator.clipboard?.writeText(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create group");
    } finally {
      setBusy(false);
    }
  };

  const saveProfile = async () => {
    if (!profile) return;
    setBusy(true);
    try {
      const next = await patchProfile({
        diet,
        city,
        allergens: allergens
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        budget: budget ? Number(budget) : null,
      });
      setProfile(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Profile update failed");
    } finally {
      setBusy(false);
    }
  };

  const timeline = useMemo(() => {
    const tools = messages.flatMap((message) => message.trace ?? []).map((entry) => entry.tool);
    const active: (typeof STAGES)[number][] = ["Requested"];
    if (tools.includes("search_restaurants") || tools.includes("get_menu")) active.push("Filtered");
    if (searchHits.length > 0 || tools.includes("search_restaurants")) active.push("Compared");
    if (preview || tools.includes("preview_order")) active.push("Previewed");
    if (order) {
      active.push("Approved");
      active.push("Placed");
    }
    return STAGES.map((stage) => ({ stage, on: active.includes(stage) }));
  }, [messages, preview, order, searchHits.length]);

  if (boot) {
    return (
      <main className="grid min-h-screen place-items-center bg-cream-100">
        <div className="flex items-center gap-3 text-ink-700">
          <LogoMark />
          <p className="font-semibold">Loading Twiggy…</p>
        </div>
      </main>
    );
  }

  if (!profile) {
    return (
      <main className="welcome-screen min-h-screen">
        <button type="button" className="theme-switch absolute right-5 top-5 z-10" onClick={toggleTheme} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}>
          {theme === "dark" ? "☀ Light" : "☾ Dark"}
        </button>
        <div className="mx-auto grid min-h-screen max-w-6xl items-center gap-10 px-5 py-10 lg:grid-cols-[1.05fr_0.95fr] lg:px-8">
          <div className="welcome-copy">
            <div className="flex items-center gap-3">
              <LogoMark />
              <p className="text-sm font-extrabold tracking-tight text-ink-900">Twiggy Genie</p>
            </div>
            <p className="eyebrow mt-8 inline-flex rounded-full bg-saffron-50 px-3 py-1 text-xs font-bold uppercase tracking-[0.16em] text-saffron-700">
              FOOD THAT GETS YOU
            </p>
            <h1 className="mt-4 max-w-xl text-5xl font-extrabold leading-[1.05] tracking-tight text-ink-900">
              Cravings, meet <span className="headline-accent">your genie.</span>
            </h1>
            <p className="mt-4 max-w-lg text-lg text-ink-700">
              Say what you feel like eating. Discover meals that fit your taste, budget and dietary needs, then approve the exact total.
            </p>
            <ul className="mt-6 flex flex-wrap gap-2 text-sm font-semibold text-ink-700">
              <li className="rounded-full bg-white px-3 py-1 ring-1 ring-black/5">✦ Personal picks</li>
              <li className="rounded-full bg-white px-3 py-1 ring-1 ring-black/5">✦ Voice ordering</li>
              <li className="rounded-full bg-white px-3 py-1 ring-1 ring-black/5">✦ Clear totals</li>
            </ul>
            <div className="welcome-orb" aria-hidden="true"><span>✦</span><span>What are you craving?</span><span>↗</span></div>
          </div>
          <section className="welcome-card glass-panel rounded-[28px] bg-white p-5 shadow-[0_30px_70px_-36px_rgba(255,90,31,0.55)] ring-1 ring-black/5 sm:p-7">
            <p className="section-kicker">YOUR TABLE, YOUR RULES</p>
            <h2 className="mt-2 text-2xl font-extrabold text-ink-900">Let’s find your next favorite.</h2>
            <p className="mt-1 text-sm text-ink-700">A few details make every recommendation yours.</p>
            <div className="mt-5 grid gap-3 sm:grid-cols-2">
              <Field label="City">
                <select className="field" value={city} onChange={(event) => setCity(event.target.value as City)}>
                  {CITIES.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </Field>
              <Field label="Diet">
                <select className="field" value={diet} onChange={(event) => setDiet(event.target.value as Diet)}>
                  {DIETS.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </Field>
              <Field label="Budget (₹)">
                <input className="field" value={budget} onChange={(event) => setBudget(event.target.value)} inputMode="numeric" />
              </Field>
              <Field label="Allergens">
                <input className="field" value={allergens} onChange={(event) => setAllergens(event.target.value)} />
              </Field>
            </div>
            {error && <p className="mt-3 text-sm font-medium text-saffron-700">{error}</p>}
            <button
              type="button"
              onClick={() => void startDemo()}
              disabled={busy}
              className="mt-5 w-full rounded-2xl bg-saffron-600 px-6 py-3.5 text-base font-bold text-white shadow-card disabled:opacity-60"
            >
              {busy ? "Starting…" : "Start ordering"}
            </button>
            <p className="mt-3 text-center text-xs text-ink-500">You always review the final price before ordering.</p>
          </section>
        </div>
      </main>
    );
  }

  const itemCount = cart?.items.reduce((sum, item) => sum + item.quantity, 0) ?? 0;

  return (
    <div className="app-shell min-h-screen lg:grid lg:grid-cols-[minmax(0,1fr)_400px]">
      <section className="flex min-h-screen flex-col">
        <header className="app-header sticky top-0 z-20 border-b border-black/5 bg-white/95 backdrop-blur">
          <div className="flex items-center justify-between gap-3 px-4 py-3 lg:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <LogoMark />
              <div className="min-w-0">
                <p className="text-sm font-extrabold tracking-tight text-ink-900">Twiggy</p>
                <p className="truncate text-xs font-medium text-ink-700">{city} · {diet}</p>
              </div>
            </div>
            <div className="flex shrink-0 gap-2">
              <button type="button" className="theme-switch" onClick={toggleTheme} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}>
                {theme === "dark" ? "☀" : "☾"}<span className="hidden sm:inline"> {theme === "dark" ? "Light" : "Dark"}</span>
              </button>
              {FEATURES.group && (
                <button type="button" className="rounded-full bg-saffron-50 px-3 py-1.5 text-sm font-bold text-saffron-700" onClick={() => void shareGroup()}>
                  Group order
                </button>
              )}
              <button
                type="button"
                className="rounded-full px-3 py-1.5 text-sm font-semibold text-ink-700 ring-1 ring-black/10"
                onClick={() => {
                  void endSession();
                  setProfile(null);
                  setSearchHits([]);
                  setMessages([]);
                  setPreview(null);
                  setOrder(null);
                  setGroupLink(null);
                  setRecovery(null);
                }}
              >
                End
              </button>
            </div>
          </div>
        </header>

        <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col px-4 py-4 lg:px-6">
          <section className="discovery-hero glass-panel mb-5 rounded-[28px] p-5 sm:p-7">
            <div className="relative z-10">
              <p className="section-kicker">YOUR FOOD, FIGURED OUT</p>
              <h1 className="mt-2 text-3xl font-extrabold tracking-tight text-ink-900 sm:text-4xl">What sounds good today<span className="headline-accent">?</span></h1>
              <p className="mt-2 max-w-lg text-sm text-ink-700">Search a craving, speak naturally, or explore meals picked around your preferences.</p>
              <div className="mt-5 flex max-w-xl gap-2">
                <button type="button" className="hero-search flex min-w-0 flex-1 items-center gap-3 rounded-2xl px-4 py-3.5 text-left text-sm font-semibold" onClick={() => setSearchOpen(true)}>
                  <span className="text-lg">⌕</span><span className="flex-1 truncate">Search dishes, cuisines, restaurants</span><kbd className="hidden rounded-md px-1.5 py-0.5 text-[11px] sm:inline">Ctrl K</kbd>
                </button>
                {FEATURES.voice && <button type="button" className={`hero-mic rounded-2xl px-4 text-lg ${listening ? "is-listening" : ""}`} onClick={() => listening ? stopVoice() : startVoice()} aria-label={listening ? "Stop listening" : "Speak your craving"}>♩</button>}
              </div>
              {listening && <p className="mt-3 text-xs font-bold text-saffron-700" role="status">Listening… speak naturally. Your words will appear below.</p>}
            </div>
            <div className="hero-decoration" aria-hidden="true"><span>✳</span></div>
          </section>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Chip label="Diet" value={diet} onChange={setDiet} options={DIETS} />
            <Chip label="City" value={city} onChange={setCity} options={CITIES} />
            <label className="flex items-center gap-2 rounded-full bg-white px-3 py-1.5 text-sm font-semibold shadow-sm ring-1 ring-black/5">
              <span className="text-ink-500">₹</span>
              <input
                aria-label="Budget in rupees"
                className="w-14 bg-transparent font-bold outline-none"
                value={budget}
                onChange={(event) => setBudget(event.target.value)}
                onBlur={() => void saveProfile()}
              />
            </label>
            <button
              type="button"
              disabled={searching}
              className="rounded-full bg-ink-900 px-3.5 py-1.5 text-sm font-bold text-white disabled:opacity-60"
              onClick={exploreMeals}
            >
              {searching ? "Comparing…" : "Explore meals"}
            </button>
            <button type="button" className="rounded-full bg-white px-3.5 py-1.5 text-sm font-semibold text-ink-700 ring-1 ring-black/5" onClick={() => void saveProfile()}>
              Save
            </button>
          </div>

          <p className="mb-3 text-xs font-extrabold uppercase tracking-[0.14em] text-ink-500 sm:hidden">
            {timeline.filter((entry) => entry.on).length} of {timeline.length} · {timeline.filter((entry) => entry.on).at(-1)?.stage}
          </p>
          <ol className="mb-4 hidden items-center gap-1 overflow-x-auto pb-1 text-[11px] font-bold uppercase tracking-wide sm:flex" aria-label="Decision timeline">
            {timeline.map((entry, index) => (
              <li key={entry.stage} className="flex items-center gap-1">
                <span className={`grid h-6 min-w-6 place-items-center rounded-full px-1 ${entry.on ? "bg-saffron-600 text-white" : "bg-white text-ink-500 ring-1 ring-black/10"}`}>
                  {index + 1}
                </span>
                <span className={entry.on ? "text-ink-900" : "text-ink-500"}>{entry.stage}</span>
                {index < timeline.length - 1 && <span className="mx-1 h-px w-3 bg-black/15" />}
              </li>
            ))}
          </ol>

          {groupLink && (
            <p className="mb-3 flex items-center gap-2 rounded-2xl bg-white px-3 py-2 text-sm shadow-sm ring-1 ring-black/5">
              <span className="shrink-0 rounded-full bg-leaf-50 px-2 py-0.5 text-[11px] font-extrabold uppercase tracking-wide text-leaf-700">Copied</span>
              <a className="truncate font-medium text-saffron-700" href={groupLink}>{groupLink}</a>
            </p>
          )}
          {recovery && (
            <p className="mb-3 rounded-2xl bg-saffron-50 px-4 py-3 text-sm font-medium text-saffron-700 ring-1 ring-saffron-100">{recovery}</p>
          )}

          {messages
            .filter((message) => message.role === "system")
            .map((message) => (
              <p key={message.id} className="mb-3 rounded-2xl bg-saffron-50 px-4 py-3 text-sm font-medium text-ink-900 ring-1 ring-saffron-100">
                {message.text}
              </p>
            ))}

          {searchHits.length === 0 && !searching && !messages.some((message) => message.role === "user") && (
            <div className="mb-4">
              <p className="mb-2 text-sm font-bold text-ink-700">Try one of these</p>
              <div className="flex flex-wrap gap-2">
                {["Something spicy under ₹300", "A quick veg snack", "Dinner for two, not too oily"].map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="rounded-full bg-white px-3 py-2 text-sm font-semibold text-ink-900 shadow-sm ring-1 ring-black/5"
                    onClick={() => void onSend(undefined, prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div ref={resultsRef} className="mb-3 scroll-mt-24">
              <h2 className="text-lg font-extrabold tracking-tight text-ink-900">Made for your mood</h2>
              <p className="text-sm text-ink-700">
                {searchQuery ? `“${searchQuery}” · ` : ""}{diet} in {city}
                {searchFilter === "budget" && budget ? ` · within ₹${budget}` : ""}
                {skipped > 0 ? ` · ${skipped} dishes filtered` : ""}
              </p>
              <div className="mt-3 flex gap-2 overflow-x-auto pb-1" aria-label="Meal filters">
                {([ ["all", "For you"], ["quick", "Under 30 min"], ["budget", "Within budget"], ["top", "Top rated"] ] as const).map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={searchFilter === value} className={`filter-pill whitespace-nowrap rounded-full px-3 py-2 text-xs font-bold ${searchFilter === value ? "active" : ""}`} onClick={() => setSearchFilter(value)}>{label}</button>
                ))}
              </div>
          </div>

          {error && !searchOpen && <p className="mb-4 rounded-2xl bg-saffron-50 p-4 text-sm font-semibold text-saffron-700" role="alert">{error}</p>}

          {!searching && searchHits.length === 0 && !error && (
            <div className="search-empty mb-4 rounded-2xl p-7 text-center text-sm text-ink-700">No meals match yet. Try another search or filter.</div>
          )}

          {searching && (
            <div className="mb-4 grid gap-3 md:grid-cols-3" aria-hidden>
              {[0, 1, 2].map((slot) => (
                <div key={slot} className="overflow-hidden rounded-3xl bg-white shadow-card ring-1 ring-black/5">
                  <div className="h-28 animate-pulse bg-gradient-to-br from-saffron-100 to-cream-200" />
                  <div className="space-y-2 p-4">
                    <div className="h-4 w-3/4 animate-pulse rounded-full bg-cream-200" />
                    <div className="h-3 w-1/2 animate-pulse rounded-full bg-cream-200" />
                    <div className="h-9 animate-pulse rounded-xl bg-leaf-50" />
                  </div>
                </div>
              ))}
            </div>
          )}

          {!searching && searchHits.length > 0 && (
            <div className="mb-4 grid gap-3 md:grid-cols-3">
              {searchHits.flatMap((restaurant) => restaurant.dishes.slice(0, 2).map((dish) => ({ restaurant, dish }))).slice(0, 12).map(({ restaurant, dish }, index) => {
                return (
                  <article key={dish.id} className="flex flex-col overflow-hidden rounded-3xl bg-white shadow-card ring-1 ring-black/5">
                    <div className={`relative h-28 bg-gradient-to-br ${PLATE[index % PLATE.length]}`}>
                      <span className="absolute left-3 top-3 rounded-full bg-white/95 px-2 py-0.5 text-[11px] font-extrabold uppercase tracking-wide text-ink-900">
                        {index === 0 ? "Best match" : "Also fits"}
                      </span>
                      <span className="absolute bottom-3 left-3 rounded-lg bg-white px-2 py-1 text-xs font-extrabold text-ink-900 shadow-sm">
                        <span className="text-leaf-700">★</span> {restaurant.rating.toFixed(1)}
                      </span>
                    </div>
                    <div className="flex flex-1 flex-col p-4">
                      <div className="flex items-start justify-between gap-2">
                        <h2 className="text-base font-extrabold leading-tight text-ink-900">{dish.name}</h2>
                        <VegMark type={dish.veg_type} />
                      </div>
                      <p className="mt-1 text-sm leading-snug text-ink-700">{restaurant.name}</p>
                      <p className="text-xs font-semibold text-ink-500">{restaurant.cuisine}</p>
                      <p className="mt-2 flex flex-wrap items-center gap-x-2 text-sm font-semibold text-ink-900">
                        <span>{formatInr(dish.delivered_total)}</span>
                        <span className="text-ink-500">·</span>
                        <span className="font-medium text-ink-700">{formatEta(dish.eta_mins)}</span>
                        {dish.spice_level >= 3 && (
                          <span className="rounded-md bg-saffron-50 px-1.5 py-0.5 text-xs font-bold text-saffron-700">
                            {dish.spice_level >= 4 ? "Hot" : "Medium"}
                          </span>
                        )}
                      </p>
                      <p className="mt-2 text-xs leading-relaxed text-ink-700">
                        Fits your {diet} preferences. Dietary checks happen before you order.
                      </p>
                      <button
                        type="button"
                        className="mt-auto w-full rounded-xl border-2 border-leaf-600 bg-white py-2 text-sm font-extrabold uppercase tracking-wide text-leaf-700"
                        onClick={() => void addDish(dish.id)}
                      >
                        Add
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {searchHits.length > 0 && !messages.some((message) => message.role === "user") && (
            <ol className="mb-4 grid gap-2 sm:grid-cols-3">
              {[
                ["1", "Pick a meal", "Adds it to this cart"],
                ["2", "Check the bill", "GST, delivery and ETA"],
                ["3", "Approve the total", "Nothing is placed before that"],
              ].map(([step, title, detail]) => (
                <li key={step} className="flex items-center gap-3 rounded-2xl bg-white px-3 py-3 ring-1 ring-black/5">
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-saffron-50 text-sm font-extrabold text-saffron-700">{step}</span>
                  <span>
                    <span className="block text-sm font-extrabold text-ink-900">{title}</span>
                    <span className="block text-xs text-ink-700">{detail}</span>
                  </span>
                </li>
              ))}
            </ol>
          )}

          <div ref={listRef} className="space-y-3 pb-6" role="log" aria-live="polite">
            {messages.filter((message) => message.role !== "system").map((message) => (
              <article
                key={message.id}
                className={`max-w-2xl px-4 py-3 text-[15px] leading-relaxed ${
                  message.role === "user"
                    ? "ml-auto rounded-[22px] rounded-br-md bg-ink-900 text-white"
                    : message.role === "system"
                      ? "rounded-2xl bg-saffron-50 text-ink-900 ring-1 ring-saffron-100"
                      : "rounded-[22px] rounded-bl-md bg-white text-ink-900 shadow-sm ring-1 ring-black/5"
                }`}
              >
                <p className="whitespace-pre-wrap">{message.text.split(/(\*\*[^*]+\*\*)/g).map((part, index) => part.startsWith("**") && part.endsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong> : part)}</p>
                {message.trace && message.trace.length > 0 && (
                  <div className="mt-2">
                    <button
                      type="button"
                      className="text-xs font-semibold underline decoration-black/20 underline-offset-2"
                      onClick={() =>
                        setTraceOpen((current) => ({ ...current, [message.id]: !current[message.id] }))
                      }
                    >
                      {traceOpen[message.id] ? "Hide" : "Show"} tool trace
                    </button>
                    {traceOpen[message.id] && (
                      <ul className="mt-2 space-y-1 text-xs opacity-80">
                        {message.trace.map((entry) => (
                          <li key={`${message.id}-${entry.step}`}>
                            {entry.step}. {entry.tool} · {entry.duration_ms}ms · {entry.outcome}
                            {entry.reason_code ? ` · ${entry.reason_code}` : ""} · n={entry.result_count}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </article>
            ))}
          </div>
        </div>

        <form onSubmit={(event) => void onSend(event)} className="composer-bar sticky bottom-0 z-10 px-3 pt-3 pb-24 lg:py-4 lg:pb-4">
          {FEATURES.voice && voiceDraft && (
            <p className="mx-auto mb-2 max-w-3xl text-xs font-medium text-ink-700">
              Voice draft, edit before sending: {voiceDraft}
            </p>
          )}
          {voiceDenied && (
            <p className="mx-auto mb-2 max-w-3xl text-xs font-medium text-saffron-700">Microphone permission denied. Type instead.</p>
          )}
          <div className="composer-shell mx-auto flex max-w-3xl items-center gap-2 rounded-[22px] px-3 py-2 sm:px-4">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void onSend();
                }
              }}
              rows={1}
              className="composer-input max-h-24 min-w-0 flex-1 resize-none bg-transparent px-1 py-2.5 text-sm outline-none"
              placeholder={FEATURES.hinglish ? "Ask in English or Hinglish…" : "What should we order?"}
              aria-label="Chat message"
            />
            {FEATURES.voice && (
              <button
                type="button"
                className={`composer-voice rounded-xl px-3 py-2.5 text-sm font-bold ${listening ? "bg-saffron-600 text-white" : "text-ink-700"}`}
                onClick={() => (listening ? stopVoice() : startVoice())}
              >
                {listening ? "Stop" : "Voice"}
              </button>
            )}
            <button type="submit" disabled={busy || !input.trim()} className="composer-send rounded-xl bg-saffron-600 px-5 py-2.5 text-sm font-extrabold text-white disabled:opacity-50">
              Send
            </button>
          </div>
          {error && <p className="mx-auto mt-2 max-w-3xl text-sm font-medium text-saffron-700">{error}</p>}
        </form>
      </section>

      <CartColumn
        cart={cart}
        preview={preview}
        order={order}
        highValue={highValue}
        highValueAck={highValueAck}
        setHighValueAck={setHighValueAck}
        busy={busy}
        open={cartOpen}
        onClose={() => setCartOpen(false)}
        onEdit={editLine}
        onApprove={() => void onApprove()}
        onUndo={() => {
          const last = cart?.items.at(-1);
          if (last) void editLine(last.dish_id, last.quantity - 1);
        }}
      />

      <button
        type="button"
        className="fixed inset-x-3 bottom-3 z-30 flex items-center justify-between rounded-2xl bg-ink-900 px-4 py-3.5 text-white shadow-card lg:hidden"
        onClick={() => setCartOpen(true)}
        aria-expanded={cartOpen}
      >
        <span className="text-sm font-bold">{itemCount > 0 ? `${itemCount} item${itemCount === 1 ? "" : "s"}` : "View cart"}</span>
        <span className="text-sm font-extrabold">{formatInr(cart?.total ?? 0)}</span>
      </button>
      {searchOpen && (
        <div className="search-overlay fixed inset-0 z-50 flex items-start justify-center p-3 pt-[7vh] sm:p-6 sm:pt-[9vh]" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSearchOpen(false); }}>
          <section className="search-window glass-panel flex w-full max-w-2xl flex-col overflow-hidden rounded-[28px]" role="dialog" aria-modal="true" aria-label="Search food">
            <div className="search-input-wrap flex items-center gap-3 px-5 py-4">
              <span className="text-2xl text-saffron-600">⌕</span>
              <input ref={searchInputRef} value={searchQuery} maxLength={120} onChange={(event) => setSearchQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); setSearchOpen(false); resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }); } }} className="search-input min-w-0 flex-1 bg-transparent text-base font-semibold outline-none sm:text-lg" placeholder="Try biryani, pizza, South Indian…" aria-label="Search dishes and restaurants" />
              <button type="button" className="search-close rounded-xl px-3 py-1.5 text-xs font-bold" onClick={() => setSearchOpen(false)}>ESC</button>
            </div>
            <div className="flex gap-2 overflow-x-auto px-5 pb-4">
              {([ ["all", "For you"], ["quick", "Under 30 min"], ["budget", "Within budget"], ["top", "Top rated"] ] as const).map(([value, label]) => (
                <button key={value} type="button" aria-pressed={searchFilter === value} className={`filter-pill whitespace-nowrap rounded-full px-3 py-2 text-xs font-bold ${searchFilter === value ? "active" : ""}`} onClick={() => { setSearchFilter(value); setSearchOpen(false); window.setTimeout(() => resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }}>{label}</button>
              ))}
            </div>
            <div className="search-footer flex items-center justify-between gap-3 border-t border-black/10 px-5 py-3 text-xs text-ink-700">
              <span>{error ?? (searching ? "Finding meals…" : `${searchHits.length} restaurants on the page`)}</span>
              <button type="button" className="font-extrabold text-saffron-700" onClick={() => { setSearchOpen(false); resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>View meals →</button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

const PLATE = [
  "from-[#ff8a3d] via-[#ff5a1f] to-[#e23b12]",
  "from-[#ffc14d] via-[#ff8a1f] to-[#f25c16]",
  "from-[#ff7d8a] via-[#ff4d5a] to-[#e11d48]",
];

function LogoMark() {
  return (
    <span className="grid h-10 w-10 place-items-center rounded-2xl bg-saffron-600 text-[22px] font-extrabold leading-none text-white shadow-card" aria-hidden>
      T
    </span>
  );
}

function PlateMark({ className = "h-12 w-12", glyph = "h-7 w-7" }: { className?: string; glyph?: string }) {
  return (
    <span className={`grid place-items-center rounded-full ${className}`} aria-hidden>
      <svg viewBox="0 0 48 48" className={glyph} fill="none">
        <path d="M8 20h32" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
        <path d="M14 20c1 9 5 15 10 15s9-6 10-15" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
        <path d="M20 13v-4M24 12V7M28 13v-4" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    </span>
  );
}

function VegMark({ type }: { type?: string }) {
  const egg = type === "egg";
  const nonveg = type === "nonveg" || egg;
  const color = egg ? "#e0a106" : nonveg ? "#e23744" : "#0f8f4a";
  return (
    <span
      className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border-2 bg-white"
      style={{ borderColor: color }}
      aria-label={type ?? "veg"}
    >
      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
    </span>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block text-xs font-bold uppercase tracking-wide text-ink-500">
      {label}
      <div className="mt-1 [&_.field]:w-full [&_.field]:rounded-xl [&_.field]:border [&_.field]:border-cream-200 [&_.field]:bg-cream-100 [&_.field]:px-3 [&_.field]:py-2.5 [&_.field]:text-sm [&_.field]:font-semibold [&_.field]:normal-case [&_.field]:tracking-normal [&_.field]:text-ink-900 [&_.field]:outline-none">
        {children}
      </div>
    </label>
  );
}

function Chip<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  onChange: (value: T) => void;
}) {
  return (
    <label className="flex items-center gap-2 rounded-full bg-white px-3 py-1.5 text-sm font-semibold shadow-sm ring-1 ring-black/5">
      <span className="text-ink-500">{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value as T)} className="bg-transparent font-bold capitalize text-ink-900 outline-none">
        {options.map((option) => (
          <option key={option}>{option}</option>
        ))}
      </select>
    </label>
  );
}

function CartColumn(props: {
  cart: Cart | null;
  preview: Preview | null;
  order: Order | null;
  highValue: boolean;
  highValueAck: boolean;
  setHighValueAck: (value: boolean) => void;
  busy: boolean;
  open: boolean;
  onClose: () => void;
  onEdit: (dishId: string, quantity: number) => void;
  onApprove: () => void;
  onUndo: () => void;
}) {
  const { cart, preview, order } = props;
  const inner = (
    <div className="flex h-full flex-col bg-white">
      <div className="flex items-center justify-between border-b border-black/5 px-5 py-4">
        <div>
          <h2 className="text-xl font-extrabold tracking-tight">Your cart</h2>
          {cart?.restaurant_name && <p className="text-sm text-ink-700">{cart.restaurant_name}</p>}
        </div>
        <button type="button" className="rounded-full px-3 py-1 text-sm font-bold text-ink-700 ring-1 ring-black/10 lg:hidden" onClick={props.onClose}>
          Close
        </button>
      </div>
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        {(cart?.items.length ?? 0) === 0 && (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <PlateMark className="h-24 w-24 bg-saffron-50 text-saffron-600" glyph="h-12 w-12" />
            <p className="mt-4 text-lg font-extrabold">Cart’s empty</p>
            <p className="mt-1 text-sm text-ink-700">Ask for a meal, or compare a few that fit your diet.</p>
          </div>
        )}
        <ul className="space-y-4">
          {(cart?.items ?? []).map((item) => (
            <li key={item.dish_id} className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-2 font-bold text-ink-900">
                  <VegMark type={item.veg_type} />
                  <span className="truncate">{item.name}</span>
                </p>
                <p className="mt-1 pl-6 text-sm text-ink-700">{formatInr(item.unit_price)}</p>
              </div>
              <div className="inline-flex items-center rounded-lg border border-leaf-600 text-leaf-700">
                <button type="button" className="h-8 w-8 text-lg font-bold" aria-label={`Decrease ${item.name}`} onClick={() => props.onEdit(item.dish_id, item.quantity - 1)}>
                  −
                </button>
                <span className="w-5 text-center text-sm font-extrabold">{item.quantity}</span>
                <button type="button" className="h-8 w-8 text-lg font-bold" aria-label={`Increase ${item.name}`} onClick={() => props.onEdit(item.dish_id, item.quantity + 1)}>
                  +
                </button>
              </div>
            </li>
          ))}
        </ul>
        {cart && cart.items.length > 0 && (
          <div className="mt-auto">
            <button type="button" className="mb-3 text-sm font-semibold text-saffron-700" onClick={props.onUndo}>
              Undo last quantity
            </button>
            <dl className="space-y-2 border-t border-dashed border-black/15 pt-3 text-sm">
              <Row label="Item total" value={formatInr(cart.subtotal)} />
              <Row label="GST" value={formatInr(cart.tax)} />
              <Row label="Delivery" value={formatInr(cart.delivery_fee)} />
              <Row label="Platform fee" value={formatInr(cart.platform_fee)} />
              <div className="flex items-baseline justify-between pt-1 text-base font-extrabold text-ink-900">
                <dt>To pay</dt>
                <dd>{formatInr(cart.total)}</dd>
              </div>
              <p className="text-xs font-semibold text-leaf-700">Arrives in {formatEta(cart.eta_mins)}</p>
              {cart.exceeds_budget && (
                <p className="rounded-xl bg-saffron-50 px-3 py-2 text-sm font-medium text-saffron-700">
                  Over budget by {formatInr((cart.total ?? 0) - (cart.budget ?? 0))}.
                </p>
              )}
            </dl>
          </div>
        )}
        {preview && (
          <div className="rounded-2xl bg-cream-100 p-4 text-sm ring-1 ring-black/5">
            <p className="font-extrabold text-ink-900">Quote ready</p>
            <p className="mt-1 text-ink-700">Expires {new Date(preview.expires_at).toLocaleTimeString()}</p>
            {(preview.warnings ?? []).map((warning) => (
              <p key={warning} className="mt-2 text-ink-700">{warning}</p>
            ))}
            {props.highValue && (
              <label className="mt-3 flex items-start gap-2 font-semibold text-ink-900">
                <input
                  type="checkbox"
                  className="mt-1 accent-saffron-600"
                  checked={props.highValueAck}
                  onChange={(event) => props.setHighValueAck(event.target.checked)}
                />
                I confirm the exact total {formatInr(preview.total)}
              </label>
            )}
            <button
              type="button"
              disabled={props.busy || (props.highValue && !props.highValueAck)}
              onClick={props.onApprove}
              className="mt-4 w-full rounded-2xl bg-saffron-600 py-3.5 text-base font-extrabold text-white disabled:opacity-50"
            >
              Approve {formatInr(preview.total)}
            </button>
          </div>
        )}
        {order && <OrderTracker order={order} />}
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden border-l border-black/5 bg-white lg:sticky lg:top-0 lg:block lg:h-screen lg:self-start">{inner}</aside>
      {props.open && (
        <div className="fixed inset-0 z-40 bg-ink-900/50 lg:hidden" role="dialog" aria-label="Cart">
          <div className="sheet-enter absolute inset-x-0 bottom-0 h-[88vh] overflow-hidden rounded-t-3xl bg-white">{inner}</div>
        </div>
      )}
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between text-ink-700">
      <dt>{label}</dt>
      <dd className="font-semibold text-ink-900">{value}</dd>
    </div>
  );
}

function OrderTracker({ order }: { order: Order }) {
  const [live, setLive] = useState(order);
  const lastSeq = useRef(-1);

  const connect = useCallback((lastEventId?: number) => {
    const url = orderStreamUrl(order.id);
    const source = new EventSource(url);
    source.addEventListener("snapshot", (event) => {
      const payload = JSON.parse((event as MessageEvent).data) as { order: Order };
      setLive(payload.order);
    });
    source.addEventListener("order", (event) => {
      const payload = JSON.parse((event as MessageEvent).data) as { order: Order; event: { seq: number } };
      lastSeq.current = payload.event.seq;
      setLive(payload.order);
    });
    source.addEventListener("done", () => source.close());
    source.onerror = () => {
      source.close();
      window.setTimeout(() => connect(lastSeq.current >= 0 ? lastSeq.current : undefined), 1200);
    };
    void lastEventId;
    return source;
  }, [order.id]);

  useEffect(() => {
    const source = connect();
    return () => source.close();
  }, [connect]);

  const cancel = async () => {
    try {
      await api(`/api/orders/${live.id}/cancel`, { method: "POST", body: {} });
    } catch (error) {
      console.warn(error);
    }
  };

  return (
    <section className="rounded-2xl bg-leaf-50 p-4 ring-1 ring-leaf-600/15">
      <p className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-leaf-700">Live order</p>
      <h3 className="mt-1 text-lg font-extrabold text-ink-900">{live.status.replaceAll("_", " ")}</h3>
      <p className="text-sm font-medium text-ink-700">Arrives in {formatEta(live.eta_mins)}</p>
      <ol className="mt-3 space-y-2 text-sm">
        {live.events.map((event) => (
          <li key={event.seq} className="flex gap-2">
            <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-leaf-600" />
            <span>
              <span className="font-bold">{event.status}</span>
              <span className="text-ink-700"> — {event.message}</span>
            </span>
          </li>
        ))}
      </ol>
      {live.cancel_allowed ? (
        <button type="button" className="mt-3 text-sm font-bold text-saffron-700" onClick={() => void cancel()}>
          Cancel order
        </button>
      ) : (
        <p className="mt-3 text-xs text-ink-700">Cancellation window is closed once preparation starts.</p>
      )}
    </section>
  );
}
