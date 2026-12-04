# CS2 Tracker – website

A web app that combines **FACEIT** and **Leetify** data into one statistical summary of a Counter-Strike 2
player and tracks their progress over time. It runs fully in the browser and is published with GitHub Pages:
**https://colandreasolling.github.io/cs2-tracker-web/**

This repository only holds the published website. It is updated automatically from the project's
private repository – changes made here directly will be overwritten.

## Using it

- Search by Steam64 ID, Steam profile URL, or FACEIT nickname / URL.
- API keys live in your browser only (⚙ Settings). Visitors who know the site password can **Sign in**
  to use the site's locked FACEIT key – and the **Ask AI** chat (Google Gemini) about the player on screen.
- Progress history is stored per browser; export/import it in ⚙ Settings.

## Deploy settings (repo secrets)

| Secret | What |
|---|---|
| `FACEIT_KEY_LOCKED` | A FACEIT key locked with the site password (⚙ Settings → *Lock a key*) |
| `GEMINI_KEY_LOCKED` | A Google Gemini key locked with the **same** password – enables the Ask AI chat |
| `FACEIT_CLIENT_KEY` | Optional plain FACEIT *Client side* key anyone may use |

Locked keys start with `cs2k1.` – never store a raw key here: the deploy writes these values into the public site.
