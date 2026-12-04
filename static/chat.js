"use strict";
/* CS2 Tracker – "Ask AI" chat about the player on screen, answered by Google Gemini.
 *
 * - Sign-in required: the Gemini API key (free at aistudio.google.com/apikey) is locked with the site
 *   password ("Lock a key" in ⚙ Settings → repo secret GEMINI_KEY_LOCKED) and only unlocked by Sign in
 *   (Engine.unlock). Signed out, the chat button doesn't appear. The key is sent to Google in a request
 *   header, never in a URL, and is never in plain text in the website or the repo.
 * - Each question goes to Google together with the report currently shown (state.view from app.js:
 *   ranks, scores, matches, maps, Leetify/FACEIT stats, roles…). Answers come only from that data.
 * - Answers are streamed (streamGenerateContent), so text appears as it is written. Free-tier models are
 *   often overloaded (503), out of quota (429) or just slow: every request has time limits, and the chat
 *   moves on to the next Flash model (newest first, Flash-Lite last). Thinking is set low for speed; a
 *   model that rejects that setting is asked again without it. The Stop button cancels a request. */

const Chat = (() => {
  const MODEL_CACHE = "cs2tracker.geminiModel", NO_THINK = "cs2tracker.geminiNoThinking";
  const API = "https://generativelanguage.googleapis.com/v1beta";
  const MAX_DATA_CHARS = 200_000;   // ≈ 50k tokens: a smaller prompt answers sooner and saves free quota
  const FIRST_TEXT_MS = 15_000;     // no text by then: try the next model (low thinking normally answers in a few s)
  const TOTAL_MS = 150_000;         // hard cap for one answer
  const SUGGEST = ["What should I work on first?", "Which maps should I ban or pick?", "How is my recent form compared to before?", "Explain my role and playstyle."];

  const getKey = () => (typeof Engine !== "undefined" && Engine.geminiKey ? Engine.geminiKey() : ""); // only after Sign in
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const store = { get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };

  let history = [], forData = null, busy = false, model = null, stopCtl = null;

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

  /** Flash models to try, best first: the newest plain Flash models, then Flash-Lite as a last resort.
   *  Each has its own capacity and free quota, so the next one usually answers. Cached for a day. */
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
      // plain Flash first (no image, tts, live or dated previews), then Flash-Lite
      names = [...pick(/^gemini-\d+(\.\d+)?-flash(-latest)?$/).slice(0, 3), ...pick(/^gemini-\d+(\.\d+)?-flash-lite(-latest)?$/).slice(0, 1)];
      if (!names.length) names = ["gemini-2.5-flash"];
      store.set(MODEL_CACHE, { at: Date.now(), names });
    }
    return model && names.includes(model) ? [model, ...names.filter((n) => n !== model)] : names; // the one that last answered first
  }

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
          const piece = (c?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
          if (piece) { text += piece; clearTimeout(firstTimer); onText(text); }
        }
      }
      return { text: text.trim(), finish, block };
    } catch (e) {
      if (ctl.signal.aborted) {
        if (ctl.signal.reason === "stop") throw Object.assign(new Error("Stopped."), { stopped: true, partial: text.trim() });
        if (text.trim()) return { text: text.trim(), finish: "TIMEOUT", block }; // keep what came; don't start over
        throw Object.assign(new Error(`${m} didn't answer within ${FIRST_TEXT_MS / 1000} s.`), { busy: true, status: "timeout" });
      }
      if (e.status) throw e;
      throw Object.assign(new Error(`Couldn't reach Gemini (${e.message}).`), { busy: true, status: "network" });
    } finally {
      clearTimeout(firstTimer); clearTimeout(totalTimer);
      stopSignal.removeEventListener("abort", onStop);
    }
  }

  /** The report on screen, as compact JSON: no nulls, numbers rounded, long lists trimmed to fit. */
  function playerData() {
    const d = typeof state !== "undefined" ? state.view || state.data : null;
    if (!d) return null;
    const clean = (v) => {
      if (v == null || v === "") return undefined;
      if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 100) / 100 : undefined;
      if (Array.isArray(v)) return v.map(clean).filter((x) => x !== undefined);
      if (typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) { const c = clean(x); if (c !== undefined) o[k] = c; } return o; }
      return v;
    };
    let out = clean(d), text = JSON.stringify(out), trimmed = null;
    for (const cap of [100, 60, 40, 25, 15]) { // keep the newest entries of long lists until it fits
      if (text.length <= MAX_DATA_CHARS) break;
      const trim = (v) => (Array.isArray(v) ? v.slice(0, cap).map(trim) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x)])) : v);
      out = trim(clean(d)); text = JSON.stringify(out); trimmed = cap;
    }
    return { name: d.identity?.name || d.faceit?.nickname || "this player", text, trimmed };
  }

  function system(p) {
    return `You are the stats coach inside "CS2 Tracker", a website that summarises one Counter-Strike 2 player from FACEIT and Leetify data.
Answer questions about the player below using ONLY this data. Be concrete: quote the numbers you use, compare recent form with earlier matches, and give practical CS2 advice (maps, roles, utility, aim, positioning).
If the data doesn't contain what's asked, say so – never invent stats. Keep answers short (under ~200 words unless asked for more); use short bullet points where it helps.
Notes on the data: "score" is a 0-100 performance score (50 ≈ average). "form.last10" vs "form.previous" compares the last 10 matches with earlier ones. Leetify ratings are relative (0 = average). Matches are newest first.${p.trimmed ? ` Long lists were cut to their newest ${p.trimmed} entries; the summary figures still cover everything.` : ""}
Today is ${new Date().toISOString().slice(0, 10)}. The player is "${p.name}".

PLAYER DATA (JSON):
${p.text}`;
  }

  /** Ask a question; onText(text) streams the answer, onStatus(msg) reports model switches. */
  async function ask(question, onText, onStatus, stopSignal) {
    const p = playerData();
    if (!p) throw new Error("Look up a player first.");
    if (forData !== p.text) { history = []; forData = p.text; } // another player (or view): fresh conversation
    history.push({ role: "user", parts: [{ text: question }] });
    try {
      const payload = { systemInstruction: { parts: [{ text: system(p) }] }, contents: history };
      const names = await candidates();
      let lastErr = null;
      for (const [i, m] of names.entries()) {
        if (i > 0) onStatus(`${lastErr?.message || "Busy"} Trying ${m}…`);
        for (let attempt = 0; attempt < (i === 0 ? 2 : 1); attempt++) { // the first choice gets one quick retry
          let res;
          try {
            res = await streamAnswer(m, payload, onText, stopSignal);
            if (res.retry) res = await streamAnswer(m, payload, onText, stopSignal); // without the thinking setting
          } catch (e) {
            if (!e.busy) throw e;
            lastErr = e;
            if (e.status === "timeout") break; // slow: don't wait on it again, go to the next model
            if (attempt === 0 && i === 0) { onStatus(`${e.message} Retrying…`); await sleep(1500); }
            continue;
          }
          if (!res.text) throw new Error(res.block ? `Gemini blocked the question (${res.block}).` : `Gemini returned no answer${res.finish ? ` (${res.finish})` : ""}.`);
          model = m;
          const text = res.finish === "TIMEOUT" ? `${res.text}\n\n*(cut off – Gemini took too long)*` : res.finish === "MAX_TOKENS" ? `${res.text}\n\n*(cut off – answer too long)*` : res.text;
          history.push({ role: "model", parts: [{ text: res.text }] });
          return text;
        }
      }
      throw new Error(`All ${names.length} Gemini models are busy, slow or out of free quota right now – try again in a minute.`);
    } catch (e) { history.pop(); throw e; }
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
  fab.className = "chat-fab"; fab.type = "button"; fab.hidden = true; fab.title = "Ask AI about this player";
  fab.innerHTML = `<span aria-hidden="true">✦</span> Ask AI`;
  const panel = document.createElement("section");
  panel.className = "chat-panel"; panel.hidden = true; panel.setAttribute("aria-label", "Ask AI about this player");
  panel.innerHTML = `
    <header><b>Ask AI</b><span class="muted chat-model"></span><button type="button" class="btn ghost small chat-new" title="New conversation">New</button><button type="button" class="btn ghost small chat-close" aria-label="Close">✕</button></header>
    <div class="chat-log" aria-live="polite"></div>
    <form class="chat-form"><textarea rows="2" placeholder="Ask about this player's stats…" aria-label="Your question"></textarea><button class="btn primary" type="submit">Send</button></form>
    <p class="chat-note muted">Sends this player's stats and your question to Google Gemini. On Gemini's free tier Google may use them to improve its products. Answers can be wrong.</p>`;
  document.body.append(fab, panel);
  const log = panel.querySelector(".chat-log"), form = panel.querySelector("form"), input = form.querySelector("textarea"), sendBtn = form.querySelector("button");

  function bubble(cls, html) { const el = document.createElement("div"); el.className = `chat-msg ${cls}`; el.innerHTML = html; log.append(el); log.scrollTop = log.scrollHeight; return el; }
  function intro() {
    log.innerHTML = "";
    const p = playerData();
    bubble("bot", `<p>Ask me anything about <b>${esc(p?.name || "this player")}</b>'s stats on this page.</p><div class="chat-sugg">${SUGGEST.map((s) => `<button type="button" class="btn small">${esc(s)}</button>`).join("")}</div>`);
    for (const b of log.querySelectorAll(".chat-sugg button")) b.onclick = () => send(b.textContent);
  }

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
  fab.onclick = () => {
    panel.hidden = false; fab.hidden = true;
    const p = playerData();
    if (!log.children.length || (p && forData !== p.text)) { history = []; forData = p?.text || null; intro(); } // another player on screen: start over
    input.focus();
  };
  panel.querySelector(".chat-close").onclick = () => { panel.hidden = true; refresh(); };
  panel.querySelector(".chat-new").onclick = () => { stopCtl?.abort(); history = []; forData = playerData()?.text || null; intro(); };

  /** Button only while a player report is on screen and a key is set. */
  function refresh() {
    const report = document.getElementById("report");
    const show = !!getKey() && report && !report.hidden && !!playerData();
    if (!show) panel.hidden = true;
    fab.hidden = !show || !panel.hidden;
  }
  const report = document.getElementById("report");
  if (report) new MutationObserver(refresh).observe(report, { attributes: true, attributeFilter: ["hidden"], childList: true });
  refresh();
  // signing in or out re-renders the page; also catch the sign-out button directly
  document.getElementById("authBtn")?.addEventListener("click", () => setTimeout(() => { if (!getKey()) { stopCtl?.abort(); history = []; log.innerHTML = ""; } refresh(); }, 0));

  return { refresh };
})();
