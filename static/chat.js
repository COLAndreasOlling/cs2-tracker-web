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
  const KEEP_TURNS = 8; // earlier questions are forgotten; each kept turn is just the question and the answer text
  const SUGGEST = ["What should I work on first?", "Which maps should I ban or pick?", "How is my recent form compared to before?", "Explain my role and playstyle."];
  const SUGGEST_HOME = (a, b) => [a && b ? `Compare ${a} and ${b} – who is better?` : null, "Who is the strongest of the tracked players?", "Which tracked player is in the best form?"].filter(Boolean);


  const { API, OWN_KEY, getKey, siteKey, ownKey, usingOwnKey, callModel, fairUse, answerKey, cachedAnswer, cacheAnswer, digest } = Gemini;
  let history = [], busy = false, stopCtl = null;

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
        prefer = Gemini.lastModel(); // keep one question on one model (its signed reply parts belong to it)
        if (res.calls.length && !Gemini.isGemma(prefer)) { // Gemma has no tools – ignore any it imagines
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
      panel.querySelector(".chat-model").textContent = Gemini.lastModel() || "";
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
    ownIn.value = ""; Gemini.resetModel(); showOwn();
  });
  document.getElementById("ownGeminiRemove")?.addEventListener("click", () => { try { localStorage.removeItem(OWN_KEY); } catch {} Gemini.resetModel(); showOwn(); });

  return { refresh };
})();
