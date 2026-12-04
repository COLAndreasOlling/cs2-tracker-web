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
 *   moves on to the next Flash model (newest first, Flash-Lite last). Thinking is set low for speed; a
 *   model that rejects that setting is asked again without it. The Stop button cancels a request. */

const Chat = (() => {
  const MODEL_CACHE = "cs2tracker.geminiModels", NO_THINK = "cs2tracker.geminiNoThinking", COOLDOWN = "cs2tracker.geminiCooldown";
  const KEEP_TURNS = 8; // earlier questions are forgotten; each kept turn is just the question and the answer text
  const API = "https://generativelanguage.googleapis.com/v1beta";
  const FIRST_TEXT_MS = 15_000;     // no text by then: try the next model (low thinking normally answers in a few s)
  const TOTAL_MS = 150_000;         // hard cap for one answer
  const SUGGEST = ["What should I work on first?", "Which maps should I ban or pick?", "How is my recent form compared to before?", "Explain my role and playstyle."];
  const SUGGEST_HOME = (a, b) => [a && b ? `Compare ${a} and ${b} – who is better?` : null, "Who is the strongest of the tracked players?", "Which tracked player is in the best form?"].filter(Boolean);

  const getKey = () => (typeof Engine !== "undefined" && Engine.geminiKey ? Engine.geminiKey() : ""); // only after Sign in
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const store = { get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };

  let history = [], busy = false, model = null, stopCtl = null;

  /* ------------------------------------------------------------ Gemini --- */
  const headers = () => ({ "Content-Type": "application/json", "x-goog-api-key": getKey() });
  const KEY_FIX = "Lock a new Gemini key (⚙ Settings → Lock a key, same password) and update the GEMINI_KEY_LOCKED secret.";

  /** Error for an HTTP failure; `busy` errors (overload, quota, timeouts) make the chat try the next model. */
  function apiError(status, msg) {
    const e = (text, busy = false) => Object.assign(new Error(text), { status, busy });
    if (status === 429) return e("Gemini's free-tier limit was reached.", true);
    if ([500, 502, 503, 504].includes(status)) return e(`Gemini is overloaded right now (${msg}).`, true);
    if (status === 400 && /api key/i.test(msg)) return e(`Gemini doesn't accept the site's key. ${KEY_FIX}`);
    if (status === 403) return e(`Gemini refused the site's key (${msg}). ${KEY_FIX}`);
    if (status === 404) return e(`Gemini model not available (${msg}).`, true);
    return e(`Gemini: ${msg}`);
  }

  /** Models to try, best first: Hydrogen, the newest plain Flash models, then Flash-Lite as a last resort.
   *  On the free tier each has its own quota (e.g. 5 requests/min, 250k tokens/min, 20 requests/day), so the
   *  next one usually answers. The list is cached for a day; models on cooldown (recent 429) are skipped. */
  async function candidates() {
    const c = store.get(MODEL_CACHE);
    let names = c && Array.isArray(c.names) && Date.now() - c.at < 864e5 ? c.names : null;
    if (!names) {
      const r = await fetch(`${API}/models?pageSize=200`, { headers: headers() });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw apiError(r.status, j?.error?.message || `HTTP ${r.status}`);
      const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [, "0"])[1]);
      const all = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => m.name.replace(/^models\//, ""));
      const pick = (re) => all.filter((n) => re.test(n)).sort((a, b) => ver(b) - ver(a) || a.length - b.length);
      // no image, tts, live or dated previews
      names = [...pick(/^gemini-\d+(\.\d+)?-hydrogen(-latest)?$/).slice(0, 1),
        ...pick(/^gemini-\d+(\.\d+)?-flash(-latest)?$/).slice(0, 3),
        ...pick(/^gemini-\d+(\.\d+)?-flash-lite(-latest)?$/).slice(0, 1)];
      if (!names.length) names = ["gemini-2.5-flash"];
      store.set(MODEL_CACHE, { at: Date.now(), names });
    }
    const cool = store.get(COOLDOWN) || {}, now = Date.now();
    const ready = names.filter((m) => !(cool[m]?.until > now));
    if (!ready.length) {
      const wait = Math.ceil((Math.min(...names.map((m) => cool[m].until)) - now) / 1000);
      throw new Error(`Every Gemini model hit its free-tier limit – try again in ${wait > 90 ? `${Math.ceil(wait / 60)} min` : `${wait} s`}.`);
    }
    return model && ready.includes(model) ? [model, ...ready.filter((n) => n !== model)] : ready; // the one that last answered first
  }

  /** 429 = this model's free quota is used up: skip it for a minute, or 15 min after two in a row
   *  (likely the daily limit), so later questions don't waste a request on it. */
  function coolDown(m) {
    const cool = store.get(COOLDOWN) || {}, strikes = (cool[m]?.strikes || 0) + 1;
    cool[m] = { strikes, until: Date.now() + (strikes >= 2 ? 15 * 60_000 : 60_000) };
    store.set(COOLDOWN, cool);
  }
  function healthy(m) { const cool = store.get(COOLDOWN) || {}; if (cool[m]) { delete cool[m]; store.set(COOLDOWN, cool); } }

  /** Low thinking = faster answers. Gemini 3+ uses thinkingLevel, 2.5 uses thinkingBudget; a model that
   *  rejects the setting is remembered and asked without it. */
  function thinkingFor(m) {
    if ((store.get(NO_THINK) || []).includes(m)) return null;
    const major = parseFloat((m.match(/gemini-(\d+(?:\.\d+)?)/) || [, "0"])[1]);
    if (major >= 3) return { thinkingLevel: "LOW" };
    if (major >= 2.5 && !/lite/.test(m)) return { thinkingBudget: 0 };
    return null;
  }

  /** One streamed answer from model `m`. Calls onText(textSoFar) as it arrives. */
  async function streamAnswer(m, payload, onText, stopSignal) {
    const ctl = new AbortController();
    const onStop = () => ctl.abort("stop");
    stopSignal.addEventListener("abort", onStop);
    const firstTimer = setTimeout(() => ctl.abort("slow"), FIRST_TEXT_MS);
    const totalTimer = setTimeout(() => ctl.abort("slow"), TOTAL_MS);
    const thinking = thinkingFor(m);
    const body = thinking ? { ...payload, generationConfig: { thinkingConfig: thinking } } : payload;
    let text = "", finish = null, block = null;
    const parts = [], calls = []; // raw reply parts (sent back unchanged – Gemini 3 signs them) and tool calls
    try {
      const r = await fetch(`${API}/models/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`, { method: "POST", headers: headers(), body: JSON.stringify(body), signal: ctl.signal });
      if (!r.ok) {
        const msg = (await r.json().catch(() => null))?.error?.message || `HTTP ${r.status}`;
        if (r.status === 400 && thinking && /thinking/i.test(msg)) { // this model doesn't take the setting: remember, ask again without
          store.set(NO_THINK, [...new Set([...(store.get(NO_THINK) || []), m])]);
          return { retry: true };
        }
        throw apiError(r.status, msg);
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
          if (ev.error) throw apiError(ev.error.code || 500, ev.error.message || "stream error");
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

  async function system() {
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
    return `You are the stats coach inside "CS2 Tracker", a website that summarises Counter-Strike 2 players from FACEIT and Leetify data.
Answer using ONLY data from this prompt or from your tools – never invent stats. Use lookup_player for any other player (e.g. to compare two players) and list_tracked_players to see who is saved on the site. When comparing, put the key numbers side by side and give a clear verdict with the reasons.
Be concrete: quote the numbers you use, compare recent form with earlier matches, and give practical CS2 advice (maps, roles, utility, aim, positioning). Keep answers short (under ~200 words unless asked for more); use short bullet points where it helps. If a lookup fails or data is missing, say so.
Notes on the data: "performance_score" is 0-100 (50 ≈ average). "form" compares the last 10 matches with the ones before. Leetify "rating" per match is relative (0 = average); Leetify aim/positioning/utility ratings are 0-100. last_matches are newest first (date source map score result K-D-A ADR rating). When the user says "me", they usually mean the player on screen (or ask them).
Today is ${new Date().toISOString().slice(0, 10)}.

${page}`;
  }

  /** One model call with fallback over the candidate models. */
  async function callModel(payload, onText, onStatus, stopSignal) {
    const names = await candidates();
    let lastErr = null;
    for (const [i, m] of names.entries()) {
      if (i > 0) onStatus(`${lastErr?.message || "Busy"} Trying ${m}…`);
      for (let attempt = 0; attempt < (i === 0 ? 2 : 1); attempt++) { // the first choice gets one quick retry
        try {
          let res = await streamAnswer(m, payload, onText, stopSignal);
          if (res.retry) res = await streamAnswer(m, payload, onText, stopSignal); // without the thinking setting
          model = m; healthy(m);
          return res;
        } catch (e) {
          if (!e.busy) throw e;
          lastErr = e;
          if (e.status === 429) { coolDown(m); break; } // quota used up: retrying the same model can't help
          if (e.status === "timeout") break; // slow: don't wait on it again, go to the next model
          if (attempt === 0 && i === 0) { onStatus(`${e.message} Retrying…`); await sleep(1500); }
        }
      }
    }
    throw new Error(`All ${names.length} Gemini models are busy, slow or out of free quota right now – try again in a minute.`);
  }

  /** Ask a question; onText(text) streams the answer, onStatus(msg) reports lookups and model switches. */
  async function ask(question, onText, onStatus, stopSignal) {
    const start = history.length;
    history.push({ role: "user", parts: [{ text: question }] });
    try {
      const sys = { parts: [{ text: await system() }] };
      for (let round = 0; round < 5; round++) { // a few tool rounds, e.g. look up two players, then answer
        const res = await callModel({ systemInstruction: sys, contents: history, tools: TOOLS }, onText, onStatus, stopSignal);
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

  return { refresh };
})();
