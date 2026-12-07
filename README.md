# deck-relay

Passes presses between a slide deck and the phone or tablet driving it, and hosts the live deck review (v2 below), for the GDG and ACM deck kits (`deck-kit/presenter.js` in `rcc-gdg` and `rcc-acm`). It speaks the part of the [ntfy](https://ntfy.sh) API the decks use, so ntfy.sh is the automatic fallback when this relay is down.

- Live: `https://deck-relay-954308885597.us-west1.run.app` (Cloud Run, project `rcc-deck-relay`, region `us-west1`).
- Presses are never stored; they exist only in flight. Review data is stored (see below). It must run as **one instance** (`--max-instances 1`), because listeners and publishers have to meet in the same process.
- Limits: topics must look like `<club>deck-<16+ random characters>`, messages under 2 KB, 10 listeners per topic, and per address a burst of 120 requests refilled at 10 a second. Only the deck sites, local files, and localhost may call it (CORS).

## Review v2 (live annotations)

Live deck annotations for people and agents: a Yjs document per deck over WebSocket (`/yjs/<club>/<deck>`), Google sign-in with per-club allowlists, agent tokens, an HTTP API (`/api`), and an MCP server (`/mcp`). [SCHEMA.md](SCHEMA.md) is the contract. Code in `lib/`: `auth.mjs` (Google ID tokens, sessions, allowlists, agent tokens), `rooms.mjs` (Yjs rooms, saving, hourly snapshots, presence), `deckdoc.mjs` (the document shape and every change), `api.mjs`, `mcp.mjs`, `pages.mjs` (the sign-in popup), `store.mjs` (Firestore, file, or memory). `admin.mjs` manages allowlists and agent tokens from a laptop signed in to gcloud. `test-v2.mjs` runs it all locally (real Yjs clients, the MCP SDK client, a restart) and live from `deploy.sh`, cleaning up after itself. The session-signing key is the Secret Manager secret `review-session-secret`. Google OAuth web client: `954308885597-kmeh8q5gajj5mh2vhnkgtgfd89e8son4`, authorized origin `https://deck-relay-954308885597.us-west1.run.app`.

## Project portals

Team notes, requests between teams, decisions, and chat for club projects (first: the Solar Tracker, `https://sam-t-g.github.io/solar-tracker/`), built on the same sign-in, rooms, store, and agent tokens. [PORTAL.md](PORTAL.md) is the contract. Code: `lib/projects.mjs`, `lib/portaldoc.mjs`, `lib/portalapi.mjs`, `lib/portalmcp.mjs`, `lib/discord.mjs`, `lib/github.mjs`, and the browser app in `client/portal/` (Preact, bundled to `client/dist/portal.js`). Tests: `test-portal.mjs`.

## Deploy

```sh
./deploy.sh            # local tests, deploy, then the same tests against the live URL
```

`deploy.sh` always passes `--project rcc-deck-relay`. Billing: "My Billing Account" with a $5 budget alert on this project. The free tier (about 180,000 vCPU-seconds a month) covers roughly 50 presenting hours a month; a presentation keeps one instance awake for its length.

## Ownership

Lives on the club lead's Google Cloud account. When club leadership changes hands, transfer the project or redeploy it under the new owner and update `RELAYS` in both `deck-kit/presenter.js` copies. If it ever goes away, decks keep working through ntfy.sh (250 messages a day per network address).
