"use strict";
/* CS2 Tracker – shared Gemini client for the "Ask AI" features: the website chat (chat.js) and the
 * extension's match-room advice (extension/offscreen.js, via the copy in extension/lib/gemini.js –
 * regenerate it with extension/sync_lib.py, never edit the copy).
 *
 * No DOM. Everything that keeps the shared free quota available for everyone lives here: the key choice
 * (site key unlocked by Sign in, or the user's own key), model tiers read from Google (Hydrogen + Flash,
 * then Flash-Lite, then Gemma), load spreading, cooldowns from Google's RetryInfo / daily quota, low
 * thinking, streaming with time limits, fair use per browser, an answer memory, and the player digest. */

const Gemini = (() => {
  const MODEL_CACHE = "cs2tracker.geminiModels3", NO_THINK = "cs2tracker.geminiNoThinking", COOLDOWN = "cs2tracker.geminiCooldown";
  const USAGE = "cs2tracker.geminiUsage", ASKED = "cs2tracker.chatAsked", ANSWERS = "cs2tracker.chatAnswers", OWN_KEY = "cs2tracker.ownGeminiKey";
  // Fair use per browser, so one person can't use up the shared free quota for everyone (own key: no limit).
  const FAIR_PER_MIN = 4, FAIR_PER_DAY = 40;
  const ANSWER_TTL = 15 * 60_000; // the same question on the same data is answered from memory for 15 min
  const API = "https://generativelanguage.googleapis.com/v1beta";
  const FIRST_TEXT_MS = 15_000;     // no text by then: try the next model (low thinking normally answers in a few s)
  const TOTAL_MS = 150_000;         // hard cap for one answer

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

  let lastModel = null; // the model that answered last (callers can keep a question on it)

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

  /** The models worth using, grouped, best first – every model has its own free quota (e.g. 5/min, 250k
   *  tokens/min, 20/day), so more models = more questions per day for everyone on the shared key:
   *   main   Hydrogen + the 3 newest plain Flash models – full quality, tools; questions rotate across these
   *   older  older plain Flash versions (up to 4), newest first – only once the main ones are used up
   *   lite   Flash-Lite (up to 2 versions)
   *   gemma  Google's open models (up to 3 sizes, largest first): usually far higher free limits, but no
   *          tools and no system prompt – the last resort
   *  A model without free quota answers 429 once and is then skipped until the daily reset.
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
    const flash = pick(/^gemini-\d+(\.\d+)?-flash(-latest)?$/);
    const tiers = { // no image, tts, live, translate or dated previews
      main: [...pick(/^gemini-\d+(\.\d+)?-hydrogen(-latest)?$/).slice(0, 1), ...flash.slice(0, 3)],
      older: flash.slice(3, 7),
      lite: pick(/^gemini-\d+(\.\d+)?-flash-lite(-latest)?$/).slice(0, 2),
      gemma: pick(/^gemma-\d+(\.\d+)?-\d+(\.\d+)?b-it$/).slice(0, 3),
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
    const tier = (k) => (t[k] || []).filter(ok);
    let order = [...spread(t.main), ...tier("older"), ...tier("lite"), ...tier("gemma")];
    if (prefer && order.includes(prefer)) order = [prefer, ...order.filter((m) => m !== prefer)];
    if (!order.length) {
      const all = [...t.main, ...(t.older || []), ...t.lite, ...t.gemma];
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
          lastModel = m; healthy(m);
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


  return {
    API, OWN_KEY, getKey, siteKey, ownKey, usingOwnKey, isGemma, sleep, store,
    callModel, fairUse, answerKey, cachedAnswer, cacheAnswer, digest,
    lastModel: () => lastModel, resetModel: () => { lastModel = null; },
  };
})();
