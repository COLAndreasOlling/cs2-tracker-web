/* Site-wide defaults for browser mode. Left empty in the repo: the GitHub Pages
 * workflow overwrites this file at deploy time from repo secrets.
 *
 * faceitKeyLocked: a FACEIT key encrypted with a password (made with "Lock a key" in
 *   ⚙ Settings, secret FACEIT_KEY_LOCKED). Safe for any key type: visitors must sign in.
 * faceitApiKey: a plain FACEIT "Client side" key (secret FACEIT_CLIENT_KEY), readable by
 *   every visitor. Never put a Server side key here - lock it instead.
 *
 * inventoryProxy: URL of the Cloudflare Worker in worker/inventory-proxy.js (repo variable INVENTORY_PROXY_URL).
 *
 * geminiKeyLocked: a Google Gemini key locked with the same password (secret GEMINI_KEY_LOCKED); Sign in
 *   unlocks it and turns on the "Ask AI" chat (chat.js). Without it, or signed out, there is no chat.
 *
 * A key a visitor saves in ⚙ Settings overrides both FACEIT keys. */
window.CS2_CONFIG = { faceitApiKey: "", faceitKeyLocked: "", geminiKeyLocked: "", leetifyKeyLocked: "", inventoryProxy: "" };
