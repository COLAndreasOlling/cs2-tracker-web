"use strict";
/* CS2 Tracker – "Ask AI" chat about the player on screen, answered by Google Gemini.
 *
 * - Sign-in required: the Gemini API key (free at aistudio.google.com/apikey) is locked with the site
 *   password ("Lock a key" in ⚙ Settings → repo secret GEMINI_KEY_LOCKED) and only unlocked by Sign in
 *   (Engine.unlock). Signed out, the chat button doesn't appear. The key is sent to Google in a request
 *   header, never in a URL, and is never in plain text in the website or the repo.
 * - Available on every page once signed in. Each question goes to Google with what's on screen: the
 *   player report (state.view from app.js) or, on the front page, the tracked players. Gemini can call
 *   two tools that run here in the browser with the site's own engine: lookup_player (any player, e.g.
 *   to compare two) and list_tracked_players. Answers come only from that data.
 * - Answers are streamed (streamGenerateContent), so text appears as it is written. Free-tier models are
 *   often overloaded (503), out of quota (429) or just slow: every request has time limits, and the chat
 *   moves on to another model. Thinking is set low for speed. The Stop button cancels a request.
 * - Keeping the shared free quota available for everyone: players are sent as compact digests; load is
 *   spread over the main models (least used in the last minute first); a 429 cools that model down for as
 *   long as Google says (until the daily reset if it's the daily quota); tracked players named in a question
 *   are sent with it (one request instead of two); repeated questions are answered from memory for 15 min;
 *   Flash-Lite and Gemma are last resorts; each browser gets a fair-use limit on the shared key; and a
 *   signed-in friend can use their own free key (⚙ Settings) for their own quota. */

const Chat = (() => {
  const MODEL_CACHE = "cs2tracker.geminiModels2", NO_THINK = "cs2tracker.geminiNoThinking", COOLDOWN = "cs2tracker.geminiCooldown";
  const USAGE = "cs2tracker.geminiUsage", ASKED = "cs2tracker.chatAsked", ANSWERS = "cs2tracker.chatAnswers", OWN_KEY = "cs2tracker.ownGeminiKey";
  const KEEP_TURNS = 8; // earlier questions are forgotten; each kept turn is just the question and the answer text
  // Fair use per browser, so one person can't use up the shared free quota for everyone (own key: no limit).
  const FAIR_PER_MIN = 4, FAIR_PER_DAY = 40;
  const ANSWER_TTL = 15 * 60_000; // the same question on the same data is answered from memory for 15 min
  const API = "https://generativelanguage.googleapis.com/v1beta";
  const FIRST_TEXT_MS = 15_000;     // no text by then: try the next model (low thinking normally answers in a few s)
  const TOTAL_MS = 150_000;         // hard cap for one answer
  const SUGGEST = ["What should I work on first?", "Which maps should I ban or pick?", "How is my recent form compared to before?", "Explain my role and playstyle."];
  const SUGGEST_HOME = (a, b) => [a && b ? `Compare ${a} and ${b} – who is better?` : null, "Who is the strongest of the tracked players?", "Which tracked player is in the best form?"].filter(Boolean);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const store = { get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
  const siteKey = () => (typeof Engine !== "undefined" && Engine.geminiKey ? Engine.geminiKey() : ""); // only after Sign in
  const ownKey = () => { try { return localStorage.getItem(OWN_KEY) || ""; } catch { return ""; } };
  /** Signed in only. A friend's own key (⚙ Settings) gives them their own quota and spares the shared one. */
  const getKey = () => (siteKey() ? ownKey() || siteKey() : "");
  const usingOwnKey = () => !!(siteKey() && ownKey());
  // quotas belong to the key, so usage and cooldowns are tracked per key (by a short fingerprint, not the key)
  const keyTag = () => { const k = getKey(); let h = 0; for (const c of k) h = (h * 31 + c.charCodeAt(0)) | 0; return (h >>> 0).toString(36); };
  const perKey = (name) => `${name}.${keyTag()}`;

  let history = [], busy = false, model = null, stopCtl = null;

  /* ------------------------------------------------------------ Gemini --- */
  const headers = () => ({ "Content-Type": "application/json", "x-goog-api-key": getKey() });
  const KEY_FIX = "Lock a new Gemini key (⚙ Settings → Lock a key, same password) and update the GEMINI_KEY_LOCKED secret.";

  /** Error for an HTTP failure; `busy` errors (overload, quota, timeouts) make the chat try the next model.
   *  A 429 carries Google's own hints: how long to wait (RetryInfo) and whether the DAILY quota is gone. */
  function apiError(status, msg, details = []) {
    const e = (text, busy = false) => Object.assign(new Error(text), { status, busy });
    if (status === 429) {
      const err = e("Gemini's free-tier limit was reached.", true);
      for (const d of details || []) {
        const t = String(d["@type"] || "");
        if (/RetryInfo/.test(t) && d.retryDelay) err.retryMs = Math.ceil(parseFloat(d.retryDelay) * 1000) || undefined;
        if (/QuotaFailure/.test(t) && (d.violations || []).some((v) => /PerDay/i.test(`${v.quotaId || ""} ${v.quotaMetric || ""}`))) err.perDay = true;
      }
      if (/per.?day|daily/i.test(msg)) err.perDay = true;
      return err;
    }
    if ([500, 502, 503, 504].includes(status)) return e(`Gemini is overloaded right now (${msg}).`, true);
    if (status === 400 && /api key/i.test(msg)) return e(`Gemini doesn't accept the site's key. ${KEY_FIX}`);
    if (status === 403) return e(`Gemini refused the site's key (${msg}). ${KEY_FIX}`);
    if (status === 404) return e(`Gemini model not available (${msg}).`, true);
    return e(`Gemini: ${msg}`);
  }

  const isGemma = (m) => /^gemma-/.test(m);

  /** The models worth using, grouped: "main" (Hydrogen + the newest plain Flash models – full quality, tools),
   *  "lite" (Flash-Lite) and "gemma" (Google's open model: usually far higher free limits, but no tools and no
   *  system prompt – a last resort). Each has its own free quota (e.g. 5/min, 250k tokens/min, 20/day).
   *  Read from the key's model list and cached for a day, so new models are picked up automatically. */
  async function modelTiers() {
    const c = store.get(perKey(MODEL_CACHE));
    if (c && c.tiers && Date.now() - c.at < 864e5) return c.tiers;
    const r = await fetch(`${API}/models?pageSize=200`, { headers: headers() });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw apiError(r.status, j?.error?.message || `HTTP ${r.status}`, j?.error?.details);
    const ver = (n) => parseFloat((n.match(/(?:gemini|gemma)-(\d+(?:\.\d+)?)/) || [, "0"])[1]);
    const size = (n) => parseFloat((n.match(/-(\d+(?:\.\d+)?)b-/) || [, "0"])[1]);
    const all = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => m.name.replace(/^models\//, ""));
    const pick = (re) => all.filter((n) => re.test(n)).sort((a, b) => ver(b) - ver(a) || size(b) - size(a) || a.length - b.length);
    const tiers = { // no image, tts, live, translate or dated previews
      main: [...pick(/^gemini-\d+(\.\d+)?-hydrogen(-latest)?$/).slice(0, 1), ...pick(/^gemini-\d+(\.\d+)?-flash(-latest)?$/).slice(0, 3)],
      lite: pick(/^gemini-\d+(\.\d+)?-flash-lite(-latest)?$/).slice(0, 1),
      gemma: pick(/^gemma-\d+(\.\d+)?-\d+(\.\d+)?b-it$/).slice(0, 1),
    };
    if (!tiers.main.length && !tiers.lite.length) tiers.main = ["gemini-2.5-flash"];
    store.set(perKey(MODEL_CACHE), { at: Date.now(), tiers });
    return tiers;
  }

  /** Requests this browser sent per model (for spreading the load). */
  function used(m, ms) { const u = store.get(perKey(USAGE)) || {}, now = Date.now(); return (u[m] || []).filter((t) => now - t < ms).length; }
  function recordUse(m) {
    const u = store.get(perKey(USAGE)) || {}, now = Date.now();
    for (const k of Object.keys(u)) u[k] = u[k].filter((t) => now - t < 864e5);
    (u[m] ||= []).push(now);
    store.set(perKey(USAGE), u);
  }

  /** Models to try for one request, in order. Main models first, spread: the one used least in the last
   *  minute (then today) goes first, so a burst of questions doesn't hit one model's 5-per-minute limit.
   *  `prefer` keeps one question on the same model across its tool rounds. Models on cooldown are skipped. */
  async function candidates(prefer) {
    const t = await modelTiers(), cool = store.get(perKey(COOLDOWN)) || {}, now = Date.now();
    const ok = (m) => !(cool[m]?.until > now);
    const spread = (list) => list.filter(ok).map((m, i) => ({ m, i, min: used(m, 60_000), day: used(m, 864e5) }))
      .sort((a, b) => a.min - b.min || a.day - b.day || a.i - b.i).map((x) => x.m);
    let order = [...spread(t.main), ...t.lite.filter(ok), ...t.gemma.filter(ok)];
    if (prefer && order.includes(prefer)) order = [prefer, ...order.filter((m) => m !== prefer)];
    if (!order.length) {
      const all = [...t.main, ...t.lite, ...t.gemma];
      const wait = Math.ceil((Math.min(...all.map((m) => cool[m]?.until || now)) - now) / 1000);
      throw new Error(`Every Gemini model has hit its free-tier limit${wait > 3600 ? " for today" : ""} – try again in ${wait > 5400 ? `${Math.round(wait / 3600)} h` : wait > 90 ? `${Math.ceil(wait / 60)} min` : `${wait} s`}.${usingOwnKey() ? "" : " (Tip: add your own free Gemini key in ⚙ Settings to get your own quota.)"}`);
    }
    return order;
  }

  /** Midnight in California – when Google resets the free daily quotas. */
  function nextPacificMidnight() {
    const now = new Date();
    const pt = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
    const offset = now.getTime() - pt.getTime();
    const mid = new Date(pt); mid.setHours(24, 0, 30, 0);
    return mid.getTime() + offset;
  }

  /** 429 = this model's quota is used up: skip it for as long as Google says (RetryInfo), until the daily
   *  reset if it's the daily quota, else 1 min (15 min after two in a row). Shared by all tabs of this browser. */
  function coolDown(m, err) {
    const cool = store.get(perKey(COOLDOWN)) || {}, strikes = (cool[m]?.strikes || 0) + 1;
    let until = Date.now() + (strikes >= 2 ? 15 * 60_000 : 60_000);
    if (err?.retryMs) until = Date.now() + Math.min(err.retryMs + 1000, 6 * 3600_000);
    if (err?.perDay) until = Math.max(until, nextPacificMidnight());
    cool[m] = { strikes, until };
    store.set(perKey(COOLDOWN), cool);
  }
  function healthy(m) { const cool = store.get(perKey(COOLDOWN)) || {}; if (cool[m]) { delete cool[m]; store.set(perKey(COOLDOWN), cool); } }

  /** Low thinking = faster answers. Gemini 3+ uses thinkingLevel, 2.5 uses thinkingBudget; a model that
   *  rejects the setting is remembered and asked without it. */
  function thinkingFor(m) {
    if ((store.get(NO_THINK) || []).includes(m)) return null;
    const major = parseFloat((m.match(/gemini-(\d+(?:\.\d+)?)/) || [, "0"])[1]);
    if (major >= 3) return { thinkingLevel: "LOW" };
    if (major >= 2.5 && !/lite/.test(m)) return { thinkingBudget: 0 };
    return null;
  }

  /** Gemma takes no system prompt and no tools: the instructions go into the first user message and any
   *  tool exchange becomes plain text. It can only answer from data already in the prompt. */
  function gemmaPayload(payload) {
    const text = (p) => p.text ?? (p.functionResponse ? `[data from ${p.functionResponse.name}: ${JSON.stringify(p.functionResponse.response)}]` : p.functionCall ? `[looked up ${JSON.stringify(p.functionCall.args)}]` : "");
    const contents = [];
    for (const c of payload.contents) {
      const t = c.parts.map(text).filter(Boolean).join("\n");
      if (!t) continue;
      const role = c.role === "model" ? "model" : "user";
      if (contents.length && contents[contents.length - 1].role === role) contents[contents.length - 1].parts[0].text += `\n${t}`;
      else contents.push({ role, parts: [{ text: t }] });
    }
    const sys = (payload.systemInstruction?.parts || []).map((p) => p.text).join("\n")
      + "\n(You have no tools in this reply: answer from the data above only; if a player's data isn't here, say the lookup isn't available right now.)";
    if (contents[0]?.role === "user") contents[0].parts[0].text = `${sys}\n\nQUESTION:\n${contents[0].parts[0].text}`;
    else contents.unshift({ role: "user", parts: [{ text: sys }] });
    return { contents };
  }

  /** One streamed answer from model `m`. Calls onText(textSoFar) as it arrives. */
  async function streamAnswer(m, payload, onText, stopSignal) {
    const ctl = new AbortController();
    const onStop = () => ctl.abort("stop");
    stopSignal.addEventListener("abort", onStop);
    const firstTimer = setTimeout(() => ctl.abort("slow"), FIRST_TEXT_MS);
    const totalTimer = setTimeout(() => ctl.abort("slow"), TOTAL_MS);
    const thinking = isGemma(m) ? null : thinkingFor(m);
    let body = thinking ? { ...payload, generationConfig: { thinkingConfig: thinking } } : payload;
    if (isGemma(m)) body = gemmaPayload(payload);
    let text = "", finish = null, block = null;
    const parts = [], calls = []; // raw reply parts (sent back unchanged – Gemini 3 signs them) and tool calls
    try {
      recordUse(m);
      const r = await fetch(`${API}/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`, { method: "POST", headers: headers(), body: JSON.stringify(body), signal: ctl.signal });
      if (!r.ok) {
        const err = (await r.json().catch(() => null))?.error || {};
        const msg = err.message || `HTTP ${r.status}`;
        if (r.status === 400 && thinking && /thinking/i.test(msg)) { // this model doesn't take the setting: remember, ask again without
          store.set(NO_THINK, [...new Set([...(store.get(NO_THINK) || []), m])]);
          return { retry: true };
        }
        throw apiError(r.status, msg, err.details);
      }
      const reader = r.body.getReader(), dec = new TextDecoder();
      ctl.signal.addEventListener("abort", () => reader.cancel().catch(() => {})); // Stop / timeout end the stream right away
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (ctl.signal.aborted) throw new DOMException("aborted", "AbortError");
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
          if (ev.error) throw apiError(ev.error.code || 500, ev.error.message || "stream error", ev.error.details);
          if (ev.promptFeedback?.blockReason) block = ev.promptFeedback.blockReason;
          const c = ev.candidates?.[0];
          if (c?.finishReason) finish = c.finishReason;
          const got = c?.content?.parts || [];
          if (got.length) clearTimeout(firstTimer); // something arrived (text or a tool call)
          for (const p of got) {
            parts.push(p);
            if (p.functionCall) calls.push(p.functionCall);
          }
          const piece = got.filter((p) => !p.thought).map((p) => p.text || "").join("");
          if (piece) { text += piece; onText(text); }
        }
      }
      return { text: text.trim(), finish, block, parts, calls };
    } catch (e) {
      if (ctl.signal.aborted) {
        if (ctl.signal.reason === "stop") throw Object.assign(new Error("Stopped."), { stopped: true, partial: text.trim() });
        if (text.trim()) return { text: text.trim(), finish: "TIMEOUT", block, parts: [{ text: text.trim() }], calls: [] }; // keep what came; don't start over
        throw Object.assign(new Error(`${m} didn't answer within ${FIRST_TEXT_MS / 1000} s.`), { busy: true, status: "timeout" });
      }
      if (e.status) throw e;
      throw Object.assign(new Error(`Couldn't reach Gemini (${e.message}).`), { busy: true, status: "network" });
    } finally {
      clearTimeout(firstTimer); clearTimeout(totalTimer);
      stopSignal.removeEventListener("abort", onStop);
    }
  }

  /* ------------------------------------------------- data for the model --- */
  /** A compact digest of a player summary – the high-signal numbers only, a few thousand tokens instead of the
   *  full report (which is 50k+ tokens and blew through the free tier's 250k tokens/minute in two questions). */
  function digest(d) {
    const fc = d.faceit || {}, lt = d.leetify || {};
    const n = (v, p = 2) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** p) / 10 ** p : undefined);
    const nums = (o, max = 40) => { // the numeric fields of a flat object
      const out = {};
      for (const [k, v] of Object.entries(o || {})) { if (Object.keys(out).length >= max) break; const x = n(v); if (x !== undefined) out[k] = x; }
      return Object.keys(out).length ? out : undefined;
    };
    const agg = (a) => a && { matches: a.matches, winrate: n(a.winrate, 1), kd: n(a.kd), kpr: n(a.kpr), adr: n(a.adr, 1), hs: n(a.hs, 1), rating: n(a.rating), multikills3plus: n(a.mk3plus_per_match) };
    let role;
    try {
      const r = typeof Analysis !== "undefined" && Analysis.role ? Analysis.role(d) : null;
      if (r) { role = {}; for (const [k, v] of Object.entries(r)) { if (["string", "number", "boolean"].includes(typeof v)) role[k] = typeof v === "number" ? n(v) : v; else if (Array.isArray(v) && v.length <= 12) role[k] = v.map((x) => (x && typeof x === "object" ? x.label || x.name || x.id || x.tag || JSON.stringify(x).slice(0, 60) : x)); } }
    } catch {}
    const line = (m) => [String(m.date || "").slice(0, 10), m.source, m.map, m.score, m.outcome, `${m.kills ?? "?"}-${m.deaths ?? "?"}-${m.assists ?? "?"}`, m.adr != null ? `ADR ${n(m.adr, 0)}` : "", m.rating != null ? `rating ${n(m.rating)}` : ""].filter(Boolean).join(" ");
    const build = (maps, last) => ({
      player: d.identity?.name, country: d.identity?.country || undefined, performance_score: d.score,
      faceit: fc.available ? { level: fc.level, elo: fc.elo, region: fc.region, lifetime: nums(fc.lifetime) } : undefined,
      leetify: lt.available ? { ranks: nums(lt.ranks), ratings: nums(lt.rating), stats: nums(lt.stats, 30), total_matches: lt.total_matches } : undefined,
      recent_matches_all_platforms: agg(d.overall),
      form: { last10: agg(d.form?.last10), before_that: agg(d.form?.previous) },
      by_platform: d.by_source ? Object.fromEntries(Object.entries(d.by_source).map(([k, v]) => [k, agg(v)])) : undefined,
      streaks: d.streaks,
      maps: (d.map_pool || []).slice(0, maps).map((m) => ({ map: m.map, recent: agg(m.recent), faceit_lifetime: nums(m.faceit, 6) })),
      strengths_weaknesses: (d.insights || []).map((i) => `${i.type}: ${i.label} ${i.value ?? ""}${i.unit || ""}`.trim()),
      role,
      last_matches: (d.matches || []).slice(0, last).map(line),
    });
    let text = JSON.stringify(build(10, 10));
    if (text.length > 12_000) text = JSON.stringify(build(6, 5)); // hard cap: keep every prompt small
    if (text.length > 12_000) text = text.slice(0, 12_000);
    return { name: d.identity?.name || fc.nickname || "this player", text };
  }

  /** The player report on screen (null on the front page / team view). */
  function playerOnScreen() {
    const report = document.getElementById("report");
    const d = typeof state !== "undefined" ? state.view || state.data : null;
    return d && report && !report.hidden ? digest(d) : null;
  }

  const api_ = (path) => (typeof api === "function" ? api(path) : Engine.handle(path)); // app.js's api(): browser engine or Python server
  let trackedCache = null;
  async function trackedPlayers() {
    if (trackedCache && Date.now() - trackedCache.at < 60_000) return trackedCache.list;
    const list = ((await api_("/api/tracked")) || []).map((p) => ({ name: p.name || p.steam64, steam64: p.steam64, faceit_elo: p.elo ?? undefined, premier: p.premier ?? undefined, snapshots: p.count, last_lookup: p.last }));
    trackedCache = { at: Date.now(), list };
    return list;
  }

  /* -------------------------------------------------------------- tools --- */
  // Gemini function calling: the model asks, the browser runs it with the site's own engine and the
  // signed-in FACEIT access, and the result goes back to the model.
  const TOOLS = [{ functionDeclarations: [
    { name: "lookup_player",
      description: "Load the stats summary of any CS2 player from FACEIT and Leetify: ranks, ELO, performance score, form, maps, roles, match history. Use it to compare players or to answer about a player who isn't on screen. Accepts a FACEIT nickname, a Steam64 ID or a Steam/FACEIT profile URL.",
      parameters: { type: "object", properties: { query: { type: "string", description: "FACEIT nickname, Steam64 ID (7656119…) or profile URL" } }, required: ["query"] } },
    { name: "list_tracked_players",
      description: "List the players saved on this site's front page, with their latest FACEIT ELO, Premier rating and how many snapshots exist. Use it to find who the user means or to rank the tracked players.",
      parameters: { type: "object", properties: {} } },
  ] }];
  const lookedUp = new Map(); // query -> result, for this conversation

  async function runTool(call, onStatus) {
    const args = call.args || {};
    try {
      if (call.name === "list_tracked_players") { onStatus("Reading the tracked players…"); return { players: await trackedPlayers() }; }
      if (call.name === "lookup_player") {
        const q = String(args.query || "").trim();
        if (!q) return { error: "query is empty" };
        if (lookedUp.has(q.toLowerCase())) return lookedUp.get(q.toLowerCase());
        onStatus(`Looking up ${q}…`);
        const d = await api_(`/api/player?q=${encodeURIComponent(q)}&snap=0&light=1`);
        const p = digest(d);
        const res = { player: p.name, summary: p.text };
        lookedUp.set(q.toLowerCase(), res);
        return res;
      }
      return { error: `unknown tool ${call.name}` };
    } catch (e) { return { error: `Couldn't load that player: ${e.message}` }; }
  }

  /** Tracked players named in the question (e.g. "compare me with Kalorielund"), loaded up front so Gemini can
   *  answer in ONE request instead of asking for a lookup first. */
  async function mentionedPlayers(question, onScreen, onStatus) {
    let tracked = [];
    try { tracked = await trackedPlayers(); } catch { return []; }
    const q = ` ${question.toLowerCase()} `;
    const named = tracked.filter((t) => t.name && t.name.length >= 3 && t.name.toLowerCase() !== (onScreen || "").toLowerCase()
      && new RegExp(`[^a-z0-9_]${t.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^a-z0-9_]`).test(q)).slice(0, 3);
    const out = [];
    for (const t of named) {
      const res = await runTool({ name: "lookup_player", args: { query: t.steam64 } }, onStatus);
      if (!res.error) out.push(res);
    }
    return out;
  }

  async function system(question, onStatus) {
    const p = playerOnScreen();
    let page;
    if (p) {
      page = `The user has this player's report open: "${p.name}".

PLAYER ON SCREEN (JSON digest):
${p.text}`;
    } else {
      let tracked = [];
      try { tracked = await trackedPlayers(); } catch {}
      page = `No player report is open – the user is on the front page. These players are tracked on the site (newest data first):
${JSON.stringify(tracked)}`;
    }
    const extra = question ? await mentionedPlayers(question, p?.name, onStatus) : [];
    return `You are the stats coach inside "CS2 Tracker", a website that summarises Counter-Strike 2 players from FACEIT and Leetify data.
Answer using ONLY data from this prompt or from your tools – never invent stats. Use lookup_player for any other player (e.g. to compare two players) and list_tracked_players to see who is saved on the site. When comparing, put the key numbers side by side and give a clear verdict with the reasons.
Be concrete: quote the numbers you use, compare recent form with earlier matches, and give practical CS2 advice (maps, roles, utility, aim, positioning). Keep answers short (under ~200 words unless asked for more); use short bullet points where it helps. If a lookup fails or data is missing, say so.
Notes on the data: "performance_score" is 0-100 (50 ≈ average). "form" compares the last 10 matches with the ones before. Leetify "rating" per match is relative (0 = average); Leetify aim/positioning/utility ratings are 0-100. last_matches are newest first (date source map score result K-D-A ADR rating). When the user says "me", they usually mean the player on screen (or ask them).
Today is ${new Date().toISOString().slice(0, 10)}.

${page}${extra.length ? `

ALREADY LOOKED UP for this question (no need to call lookup_player for them):
${extra.map((x) => `- ${x.player}: ${x.summary}`).join("\n")}` : ""}`;
  }

  /** One model call with fallback over the candidate models (spread, cooled-down ones skipped). */
  async function callModel(payload, prefer, onText, onStatus, stopSignal) {
    const names = await candidates(prefer);
    let lastErr = null;
    for (const [i, m] of names.entries()) {
      if (i > 0) onStatus(`${lastErr?.message || "Busy"} Trying ${m}…`);
      for (let attempt = 0; attempt < (i === 0 ? 2 : 1); attempt++) { // the first choice gets one quick retry
        try {
          const p = isGemma(m) ? { ...payload, tools: undefined } : payload;
          let res = await streamAnswer(m, p, onText, stopSignal);
          if (res.retry) res = await streamAnswer(m, p, onText, stopSignal); // without the thinking setting
          model = m; healthy(m);
          return res;
        } catch (e) {
          if (!e.busy) throw e;
          lastErr = e;
          if (e.status === 429) { coolDown(m, e); break; } // quota used up: retrying the same model can't help
          if (e.status === "timeout" || e.status === 404) break; // slow or gone: go to the next model
          if (attempt === 0 && i === 0) { onStatus(`${e.message} Retrying…`); await sleep(1500); }
        }
      }
    }
    throw new Error(`All ${names.length} Gemini models are busy, slow or out of free quota right now – try again in a minute.`);
  }

  /** Fair use per browser on the shared key: a few questions a minute and a daily cap (own key: no limit). */
  function fairUse() {
    if (usingOwnKey()) return;
    const now = Date.now(), asked = (store.get(ASKED) || []).filter((t) => now - t < 864e5);
    if (asked.filter((t) => now - t < 60_000).length >= FAIR_PER_MIN) {
      throw new Error(`Easy – that's ${FAIR_PER_MIN} questions in a minute. The free quota is shared by everyone on this site, so wait a moment.`);
    }
    if (asked.length >= FAIR_PER_DAY) {
      throw new Error(`You've asked ${FAIR_PER_DAY} questions today on the site's shared free quota. Add your own free Gemini key in ⚙ Settings to keep going.`);
    }
    asked.push(now); store.set(ASKED, asked);
  }

  /** The same question on the same data within 15 min: answer from memory. */
  function answerKey(question, sysText) {
    const s = `${question.trim().toLowerCase().replace(/\s+/g, " ")}|${sysText.replace(/^Today is .*$/m, "")}`;
    let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + s.length;
  }
  const cachedAnswer = (k) => { const a = (store.get(ANSWERS) || {})[k]; return a && Date.now() - a.at < ANSWER_TTL ? a.text : null; };
  function cacheAnswer(k, text) {
    const all = store.get(ANSWERS) || {}, now = Date.now();
    for (const [x, a] of Object.entries(all)) if (now - a.at > ANSWER_TTL) delete all[x];
    all[k] = { at: now, text };
    store.set(ANSWERS, all);
  }

  /** Ask a question; onText(text) streams the answer, onStatus(msg) reports lookups and model switches. */
  async function ask(question, onText, onStatus, stopSignal) {
    const start = history.length;
    try {
      const sysText = await system(question, onStatus);
      const key = answerKey(question, sysText);
      const hit = cachedAnswer(key);
      if (hit) {
        history.push({ role: "user", parts: [{ text: question }] }, { role: "model", parts: [{ text: hit }] });
        return `${hit}\n\n*(same question a moment ago – answered from memory, no quota used)*`;
      }
      fairUse();
      history.push({ role: "user", parts: [{ text: question }] });
      const sys = { parts: [{ text: sysText }] };
      let prefer = null;
      for (let round = 0; round < 5; round++) { // a few tool rounds, e.g. look up two players, then answer
        const res = await callModel({ systemInstruction: sys, contents: history, tools: TOOLS }, prefer, onText, onStatus, stopSignal);
        prefer = model; // keep one question on one model (its signed reply parts belong to it)
        if (res.calls.length) {
          history.push({ role: "model", parts: res.parts });
          const results = [];
          for (const c of res.calls) results.push({ functionResponse: { name: c.name, response: await runTool(c, onStatus) } });
          history.push({ role: "user", parts: results });
          if (stopSignal.aborted) throw Object.assign(new Error("Stopped."), { stopped: true, partial: "" });
          onStatus("Thinking…");
          continue;
        }
        if (!res.text) throw new Error(res.block ? `Gemini blocked the question (${res.block}).` : `Gemini returned no answer${res.finish ? ` (${res.finish})` : ""}.`);
        // keep this turn small for later questions: just the question and the answer text (no lookups)
        history.length = start;
        if (res.finish !== "TIMEOUT" && res.finish !== "MAX_TOKENS") cacheAnswer(key, res.text);
        history.push({ role: "user", parts: [{ text: question }] }, { role: "model", parts: [{ text: res.text }] });
        if (history.length > KEEP_TURNS * 2) history.splice(0, history.length - KEEP_TURNS * 2);
        return res.finish === "TIMEOUT" ? `${res.text}\n\n*(cut off – Gemini took too long)*` : res.finish === "MAX_TOKENS" ? `${res.text}\n\n*(cut off – answer too long)*` : res.text;
      }
      throw new Error("Gemini kept asking for more lookups without answering – try a more specific question.");
    } catch (e) { history.length = start; throw e; } // forget the failed question (and any half-done tool rounds)
  }

  /* ---------------------------------------------------------------- UI --- */
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  /** Tiny, safe markdown: **bold**, *italic*, `code`, bullet lists, paragraphs. */
  function md(text) {
    const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/(^|\W)\*(\S.*?)\*(?=\W|$)/g, "$1<i>$2</i>").replace(/`([^`]+)`/g, "<code>$1</code>");
    const out = []; let list = null;
    for (const line of text.split(/\r?\n/)) {
      const li = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)/);
      if (li) { (list ||= []).push(`<li>${inline(li[1])}</li>`); continue; }
      if (list) { out.push(`<ul>${list.join("")}</ul>`); list = null; }
      const h = line.match(/^\s*#{1,6}\s+(.*)/);
      if (h) out.push(`<p><b>${inline(h[1])}</b></p>`);
      else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
    }
    if (list) out.push(`<ul>${list.join("")}</ul>`);
    return out.join("");
  }

  const fab = document.createElement("button");
  fab.className = "chat-fab"; fab.type = "button"; fab.hidden = true; fab.title = "Ask AI about CS2 players";
  fab.innerHTML = `<span aria-hidden="true">✦</span> Ask AI`;
  const panel = document.createElement("section");
  panel.className = "chat-panel"; panel.hidden = true; panel.setAttribute("aria-label", "Ask AI about CS2 players");
  panel.innerHTML = `
    <header><b>Ask AI</b><span class="muted chat-model"></span><button type="button" class="btn ghost small chat-new" title="New conversation">New</button><button type="button" class="btn ghost small chat-close" aria-label="Close">✕</button></header>
    <div class="chat-log" aria-live="polite"></div>
    <form class="chat-form"><textarea rows="2" placeholder="Ask about a player, or compare players…" aria-label="Your question"></textarea><button class="btn primary" type="submit">Send</button></form>
    <p class="chat-note muted">Sends your question and the stats of the players involved to Google Gemini. On Gemini's free tier Google may use them to improve its products. Answers can be wrong.</p>`;
  document.body.append(fab, panel);
  const log = panel.querySelector(".chat-log"), form = panel.querySelector("form"), input = form.querySelector("textarea"), sendBtn = form.querySelector("button");

  function bubble(cls, html) { const el = document.createElement("div"); el.className = `chat-msg ${cls}`; el.innerHTML = html; log.append(el); log.scrollTop = log.scrollHeight; return el; }
  async function intro() {
    log.innerHTML = "";
    const p = playerOnScreen();
    let head, sugg;
    if (p) {
      head = `Ask me anything about <b>${esc(p.name)}</b>'s stats – or compare them with another player (e.g. “compare me with <i>nickname</i>”).`;
      sugg = SUGGEST;
    } else {
      let t = []; try { t = await trackedPlayers(); } catch {}
      head = "Ask me about any CS2 player – by FACEIT nickname or Steam link – or compare the players tracked here.";
      sugg = SUGGEST_HOME(t[0]?.name, t[1]?.name);
    }
    bubble("bot", `<p>${head}</p><div class="chat-sugg">${sugg.map((s) => `<button type="button" class="btn small">${esc(s)}</button>`).join("")}</div>`);
    for (const b of log.querySelectorAll(".chat-sugg button")) b.onclick = () => send(b.textContent);
  }
  const reset = () => { stopCtl?.abort(); history = []; lookedUp.clear(); trackedCache = null; intro(); };

  async function send(q) {
    q = (q || "").trim();
    if (!q || busy) return;
    busy = true; input.value = ""; stopCtl = new AbortController();
    sendBtn.textContent = "Stop"; sendBtn.classList.remove("primary");
    log.querySelector(".chat-sugg")?.remove();
    bubble("me", `<p>${esc(q)}</p>`);
    const wait = bubble("bot wait", `<p class="muted">Thinking…</p>`);
    const started = Date.now();
    let status = "Thinking…", streaming = false;
    const showWait = () => { if (!streaming) wait.innerHTML = `<p class="muted">${esc(status)} ${Math.round((Date.now() - started) / 1000)} s</p>`; };
    const tick = setInterval(showWait, 1000);
    const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    try {
      const text = await ask(q,
        (t) => { const stick = atBottom(); streaming = true; wait.classList.remove("wait"); wait.innerHTML = md(t); if (stick) log.scrollTop = log.scrollHeight; },
        (s) => { status = s; streaming = false; showWait(); },
        stopCtl.signal);
      wait.classList.remove("wait"); wait.innerHTML = md(text);
    } catch (e) {
      wait.className = `chat-msg bot ${e.stopped ? "" : "err"}`;
      wait.innerHTML = e.stopped && e.partial ? `${md(e.partial)}<p class="muted">Stopped.</p>` : `<p>${esc(e.message)}</p>`;
    } finally {
      clearInterval(tick); busy = false; stopCtl = null;
      sendBtn.textContent = "Send"; sendBtn.classList.add("primary");
      panel.querySelector(".chat-model").textContent = model || "";
      input.focus(); log.scrollTop = log.scrollHeight;
    }
  }

  form.onsubmit = (e) => { e.preventDefault(); if (busy) stopCtl?.abort(); else send(input.value); };
  input.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!busy) send(input.value); } };
  // the conversation carries on across pages (each question is told what's on screen); "New" starts over
  fab.onclick = () => { panel.hidden = false; fab.hidden = true; if (!log.children.length) intro(); input.focus(); };
  panel.querySelector(".chat-close").onclick = () => { panel.hidden = true; refresh(); };
  panel.querySelector(".chat-new").onclick = reset;

  /** On every page (front page, player, team) – but only when signed in. */
  function refresh() {
    const show = !!getKey();
    if (!show) panel.hidden = true;
    fab.hidden = !show || !panel.hidden;
  }
  const report = document.getElementById("report");
  if (report) new MutationObserver(refresh).observe(report, { attributes: true, attributeFilter: ["hidden"], childList: true });
  // the header button flips between "Sign in" and "Sign out" (app.js updateAuth) – show/hide the chat with it
  const authBtn = document.getElementById("authBtn");
  if (authBtn) new MutationObserver(() => { if (!getKey()) { stopCtl?.abort(); history = []; lookedUp.clear(); log.innerHTML = ""; } refresh(); }).observe(authBtn, { childList: true, characterData: true, subtree: true, attributes: true });
  refresh();
  // signing in or out re-renders the page; also catch the sign-out button directly
  document.getElementById("authBtn")?.addEventListener("click", () => setTimeout(() => { if (!getKey()) { stopCtl?.abort(); history = []; log.innerHTML = ""; } refresh(); }, 0));

  /* ⚙ Settings: a friend's own Gemini key (only offered while signed in) */
  const ownBox = document.getElementById("ownGeminiTools"), ownIn = document.getElementById("ownGeminiKey"), ownMsg = document.getElementById("ownGeminiStatus");
  const showOwn = () => {
    if (!ownBox) return;
    ownBox.hidden = !siteKey();
    ownMsg.textContent = ownKey() ? "✓ Ask AI uses your own key in this browser." : "Not set – Ask AI uses the site's shared key.";
  };
  document.getElementById("settingsBtn")?.addEventListener("click", () => { if (ownIn) ownIn.value = ""; showOwn(); });
  document.getElementById("ownGeminiSave")?.addEventListener("click", async () => {
    const k = ownIn.value.trim();
    if (!k) { ownMsg.textContent = "Paste a key first."; return; }
    ownMsg.textContent = "Checking the key with Google…";
    try { // listing models costs no quota
      const r = await fetch(`${API}/models?pageSize=1`, { headers: { "x-goog-api-key": k } });
      if (!r.ok) { ownMsg.textContent = `Google doesn't accept this key (HTTP ${r.status}).`; return; }
    } catch { ownMsg.textContent = "Couldn't reach Google to check the key."; return; }
    try { localStorage.setItem(OWN_KEY, k); } catch {}
    ownIn.value = ""; model = null; showOwn();
  });
  document.getElementById("ownGeminiRemove")?.addEventListener("click", () => { try { localStorage.removeItem(OWN_KEY); } catch {} model = null; showOwn(); });

  return { refresh };
})();
