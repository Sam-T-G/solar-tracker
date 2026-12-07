# Review v2: the shared deck document and how to reach it

One Yjs document per deck, keyed by club (`gdg`, `acm`, `explorai`) and the deck's `data-deck` id. Browsers edit it directly over WebSocket; agents change it through the HTTP API or MCP, and the relay applies their changes to the same live document. Only club members can reach it.

## Identity

- **People** sign in with Google in a popup on the relay (`/auth?origin=<the deck page's origin>`). The popup posts `{type: 'rcc-review-session', session: {token, name, email, clubs, picture}}` back to the deck with `postMessage`. The deck keeps the token (30 days) and sends it as `?token=` on the WebSocket and `Authorization: Bearer` on HTTP.
- **Agents** use tokens (`a1_…`) a signed-in person mints with `POST /auth/agent-token {label}`, or an admin mints with `node admin.mjs agent-token`. An agent acts as that person, and everything it writes carries `via: 'agent'`.
- **Members** are per-club allowlists (`node admin.mjs add <club> <email> <name>`). `ADMINS` belong to every club.

## WebSocket: `wss://<relay>/yjs/<club>/<deck>?token=<token>`

The Yjs sync and awareness protocols, as in y-websocket: message type `0` sync (y-protocols/sync), `1` awareness (y-protocols/awareness). The relay adds type `10`: a JSON string mapping awareness client ids to the signed-in `{name, via, label}` of the connection that owns them. Label people from this map, never from what a client puts in its awareness state.

Awareness state a client publishes (all optional): `{ user: {color}, slide: '<slide id>', beat: 2, selection: <target or null>, cursor: {x, y} (slide coordinates), typing: '<annotation id>' | false, mode: 'annotate' | 'view' }`.

## Document shape

- `meta` (Y.Map), written by the deck page when it opens: `title`, `liveUrl`, `source` (repo path if known), `slides: [{id, n, label}]`.
- `annotations` (Y.Map, id → Y.Map):

  | key | value |
  |---|---|
  | `id`, `slide`, `label`, `n` | the annotation's id; the slide's id, title, and number when it was made |
  | `kind` | `comment`, `task`, or `suggestion` |
  | `target` | JSON: `{ selectors: [...], snippet, beat }` (below), or null for the whole slide |
  | `status` | `open`, `claimed`, or `resolved` |
  | `author` | `{email, name, via, label}` |
  | `created`, `updated` | ISO times |
  | `claim` | `{name, email, via, at}` while someone works on it |
  | `resolved` | `{name, email, via, at, note, commit}` |
  | `body` | Y.Text: the note |
  | `suggestion` | Y.Text: the replacement text (kind `suggestion`) |
  | `replies` | Y.Array of Y.Map `{id, author, at, body: Y.Text}` |

- `speakers` (Y.Map): slide id → `{name, label, by, via, at}`.
- `activity` (Y.Map): `"<email>:<via>"` → `{name, via, label, doing, slide, annotation, at}`. Agents' live status. The relay drops entries older than two minutes.

### Targets (W3C Web Annotation selectors)

Clients write every selector they can; readers try them in order and report anchored, moved, or orphaned.

| type | fields | use |
|---|---|---|
| `ElementId` | `id` | an element's `id` or `data-id` |
| `Path` | `path: ['h2:1', 'span:3']` | tag and position among same-tag siblings, from the slide down |
| `TextQuote` | `exact, prefix, suffix` | a phrase, with up to 32 characters of context on each side |
| `TextPosition` | `start, end` | character offsets in the element's text (a hint) |
| `Box` | `x, y, w, h` | slide coordinates (1920 × 1080); regions of images and diagrams, and the last fallback |

`snippet` is the element's outer HTML, trimmed to 600 characters: what an agent searches the source for. `beat` is the press on which the element appears (0 = from the start).

## HTTP API (Bearer token)

`GET /api/me` · `GET /api/decks` · `GET /api/d/<club>/<deck>` (meta, annotations as JSON, speakers, activity, presence) · `POST /api/d/<club>/<deck>` with one change · `GET /api/d/<club>/<deck>/watch` (Server-Sent Events: the deck after each change, debounced 1.2 s).

Changes (`op`): `annotate {slide, n, label, kind, text, suggestion, target}` · `reply {id, text}` · `edit {id, text, base, reply, field}` · `claim {id, release}` · `resolve {id, note, commit}` · `reopen {id}` · `delete {id}` (author only) · `speaker {slide, label, name}` · `activity {doing, slide, annotation}`.

`edit` with `base` (the text as the agent read it) applies only the agent's change, so people typing in the same note keep their words.

## MCP: `POST /mcp` (Streamable HTTP, Bearer agent token)

Tools: `list_decks`, `get_deck`, `annotate`, `reply`, `edit_note`, `claim`, `resolve`, `reopen`, `assign_speaker`, `set_status`. The server's instructions describe the claim, change, resolve workflow.
