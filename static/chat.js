"use strict";
/* CS2 Tracker – "Ask AI" chat about the player on screen, answered by Google Gemini.
 *
 * - Sign-in required: the Gemini API key (free at aistudio.google.com/apikey) is locked with the site
 *   password ("Lock a key" in ⚙ Settings → repo secret GEMINI_KEY_LOCKED) and only unlocked by Sign in
 *   (Engine.unlock). Signed out, the chat button doesn't appear. The key is sent to Google in a request
 *   header, never in a URL, and is never in plain text in the website or the repo.
 * - Each question goes to Google together with the report currently shown (state.view from app.js:
 *   ranks, scores, matches, maps, Leetify/FACEIT stats, roles…). Answers come only from that data.
 * - The model is picked automatically: the newest "flash" model this key may use (cached for a day),
 *   so a new Gemini release doesn't break the chat. */

const Chat = (() => {
  const MODEL_CACHE = "cs2tracker.geminiModel";
  const API = "https://generativelanguage.googleapis.com/v1beta";
  const MAX_DATA_CHARS = 600_000; // ≈ 150k tokens – far below Gemini's context, keeps free-tier quota in check
  const SUGGEST = ["What should I work on first?", "Which maps should I ban or pick?", "How is my recent form compared to before?", "Explain my role and playstyle."];

  const getKey = () => (typeof Engine !== "undefined" && Engine.geminiKey ? Engine.geminiKey() : ""); // only after Sign in

  let history = [], forData = null, busy = false, model = null;

  /* ------------------------------------------------------------ Gemini --- */
  async function gemini(path, init = {}) {
    const r = await fetch(`${API}/${path}`, { ...init, headers: { "Content-Type": "application/json", "x-goog-api-key": getKey(), ...(init.headers || {}) } });
    const body = await r.json().catch(() => null);
    if (!r.ok) {
      const msg = body?.error?.message || `HTTP ${r.status}`;
      const fail = (text) => Object.assign(new Error(text), { status: r.status, busy: [429, 500, 503, 504].includes(r.status) });
      if (r.status === 429) throw fail("Gemini's free-tier limit was reached – wait a minute and ask again.");
      if (r.status === 503 || r.status === 504) throw fail(`Gemini is overloaded right now: ${msg}`);
      const fix = "Lock a new Gemini key (⚙ Settings → Lock a key, same password) and update the GEMINI_KEY_LOCKED secret.";
      if (r.status === 400 && /api key/i.test(msg)) throw fail(`Gemini doesn't accept the site's key. ${fix}`);
      if (r.status === 403) throw fail(`Gemini refused the site's key (${msg}). ${fix}`);
      throw fail(`Gemini: ${msg}`);
    }
    return body;
  }

  /** Flash models to try, best first: the newest plain Flash models, then Flash-Lite as a last resort.
   *  Free-tier models are often "experiencing high demand" (503) or out of quota (429) – each model has
   *  its own capacity and quota, so the next one usually answers. Cached for a day. */
  async function candidates() {
    let names = null;
    try { const c = JSON.parse(localStorage.getItem(MODEL_CACHE)); if (c && Array.isArray(c.names) && Date.now() - c.at < 864e5) names = c.names; } catch {}
    if (!names) {
      const list = await gemini("models?pageSize=200");
      const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [, "0"])[1]);
      const all = (list.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => m.name.replace(/^models\//, ""));
      const pick = (re) => all.filter((n) => re.test(n)).sort((a, b) => ver(b) - ver(a) || a.length - b.length);
      // plain Flash first (no image, tts, live or dated previews), then Flash-Lite
      names = [...pick(/^gemini-\d+(\.\d+)?-flash(-latest)?$/).slice(0, 3), ...pick(/^gemini-\d+(\.\d+)?-flash-lite(-latest)?$/).slice(0, 1)];
      if (!names.length) names = ["gemini-2.5-flash"];
      try { localStorage.setItem(MODEL_CACHE, JSON.stringify({ at: Date.now(), names })); } catch {}
    }
    return model && names.includes(model) ? [model, ...names.filter((n) => n !== model)] : names; // the one that last answered first
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** The report on screen, as compact JSON: no nulls, numbers rounded, long arrays trimmed if needed. */
  function playerData() {
    const d = typeof state !== "undefined" ? state.view || state.data : null;
    if (!d) return null;
    const clean = (v) => {
      if (v == null || v === "") return undefined;
      if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : undefined;
      if (Array.isArray(v)) return v.map(clean).filter((x) => x !== undefined);
      if (typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) { const c = clean(x); if (c !== undefined) o[k] = c; } return o; }
      return v;
    };
    let out = clean(d), text = JSON.stringify(out);
    for (const cap of [100, 50, 25]) { // only if very large: keep the newest entries of long lists
      if (text.length <= MAX_DATA_CHARS) break;
      const trim = (v) => (Array.isArray(v) ? v.slice(0, cap).map(trim) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x)])) : v);
      out = trim(out); text = JSON.stringify(out);
    }
    return { name: d.identity?.name || d.faceit?.nickname || "this player", text };
  }

  function system(p) {
    return `You are the stats coach inside "CS2 Tracker", a website that summarises one Counter-Strike 2 player from FACEIT and Leetify data.
Answer questions about the player below using ONLY this data. Be concrete: quote the numbers you use, compare recent form with earlier matches, and give practical CS2 advice (maps, roles, utility, aim, positioning).
If the data doesn't contain what's asked, say so – never invent stats. Keep answers short (under ~200 words unless asked for more); use short bullet points where it helps.
Notes on the data: "score" is a 0-100 performance score (50 ≈ average). "form.last10" vs "form.previous" compares the last 10 matches with earlier ones. Leetify ratings are relative (0 = average). Matches are newest first.
Today is ${new Date().toISOString().slice(0, 10)}. The player is "${p.name}".

PLAYER DATA (JSON):
${p.text}`;
  }

  async function ask(question) {
    const p = playerData();
    if (!p) throw new Error("Look up a player first.");
    if (forData !== p.text) { history = []; forData = p.text; } // another player (or view): fresh conversation
    history.push({ role: "user", parts: [{ text: question }] });
    try {
      const body = JSON.stringify({ systemInstruction: { parts: [{ text: system(p) }] }, contents: history });
      const names = await candidates();
      let busyErr = null;
      for (const [i, m] of names.entries()) {
        for (let attempt = 0; attempt < (i === 0 ? 2 : 1); attempt++) { // the first choice gets one quick retry
          let r;
          try { r = await gemini(`models/${encodeURIComponent(m)}:generateContent`, { method: "POST", body }); }
          catch (e) {
            if (!e.busy) throw e;
            busyErr = e;
            if (attempt === 0 && i === 0) await sleep(1500);
            continue;
          }
          const c = r.candidates?.[0];
          const text = (c?.content?.parts || []).map((x) => x.text || "").join("").trim();
          if (!text) throw new Error(r.promptFeedback?.blockReason ? `Gemini blocked the question (${r.promptFeedback.blockReason}).` : `Gemini returned no answer${c?.finishReason ? ` (${c.finishReason})` : ""}.`);
          model = m;
          history.push({ role: "model", parts: [{ text }] });
          return text;
        }
      }
      throw new Error(`All ${names.length} Gemini models are busy or out of free quota right now (${busyErr?.status || "?"}) – try again in a minute.`);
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
  const log = panel.querySelector(".chat-log"), form = panel.querySelector("form"), input = form.querySelector("textarea");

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
    busy = true; input.value = ""; form.querySelector("button").disabled = true;
    log.querySelector(".chat-sugg")?.remove();
    bubble("me", `<p>${esc(q)}</p>`);
    const wait = bubble("bot wait", `<p class="muted">Thinking…</p>`);
    try { wait.innerHTML = md(await ask(q)); wait.classList.remove("wait"); }
    catch (e) { wait.className = "chat-msg bot err"; wait.innerHTML = `<p>${esc(e.message)}</p>`; }
    finally { busy = false; form.querySelector("button").disabled = false; panel.querySelector(".chat-model").textContent = model || ""; input.focus(); log.scrollTop = log.scrollHeight; }
  }

  form.onsubmit = (e) => { e.preventDefault(); send(input.value); };
  input.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(input.value); } };
  fab.onclick = () => {
    panel.hidden = false; fab.hidden = true;
    const p = playerData();
    if (!log.children.length || (p && forData !== p.text)) { history = []; forData = p?.text || null; intro(); } // another player on screen: start over
    input.focus();
  };
  panel.querySelector(".chat-close").onclick = () => { panel.hidden = true; refresh(); };
  panel.querySelector(".chat-new").onclick = () => { history = []; forData = playerData()?.text || null; intro(); };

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
  document.getElementById("authBtn")?.addEventListener("click", () => setTimeout(() => { if (!getKey()) { history = []; log.innerHTML = ""; } refresh(); }, 0));

  return { refresh };
})();
