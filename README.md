# Campfire support widget

An embeddable customer-support chat box for any website, backed by a self-hosted
[Campfire](https://github.com/basecamp/once-campfire) instance. Visitors get a
small messenger-style launcher in the corner of your site; your team answers
from Campfire itself, in a normal room, with normal mentions, search, and
history.

No npm dependencies. Runs on Node 22+ or as a small Docker container, and
embeds on plain HTML, Ghost CMS, or WordPress with one `<script>` tag.

## How it works

```mermaid
flowchart LR
  W[Widget on your site<br/>widget.js] -->|POST /api/messages| B[Bridge<br/>server.js]
  B -->|bot API post| C[Campfire room<br/>bot + agent]
  C -->|agent reply| H[Bot webhook<br/>POST /webhook]
  H --> B
  B -->|SSE /api/events| W
  A[Agent in Campfire] --> C
```

- **Widget → Campfire.** The widget posts to the bridge. The bridge posts the
  text to Campfire through the bot API
  (`POST /rooms/:room_id/:bot_key/messages`), so it shows up in the room as the
  bot user.
- **Campfire → widget.** When an agent replies in the room, Campfire POSTs the
  message to the bot's webhook URL (the bridge). The bridge pushes it to open
  widgets over Server-Sent Events.
- **Why not embed Campfire directly?** Campfire has no guest access or
  embeddable UI. Its session cookie is SameSite=Lax and signing visitors into
  your team's Campfire account would expose the rest of the workspace. The bot
  key also grants read/write access to the room, so it stays on the bridge and
  never reaches the browser.

The bot's webhook only fires for messages from _other_ members, so the bot
doesn't echo its own visitor posts. In a **direct room** (bot + agent) every
agent message fires the webhook. In an open or group room the bot is notified
only when it is `@mentioned`, which is why the provisioning script creates a
direct room.

## Repository layout

```
server.js                     bridge: widget API, SSE, Campfire bot API, webhook
public/widget.js              embeddable widget (shadow DOM, styles isolated)
public/index.html, index.css  demo storefront that loads the widget
scripts/provision-campfire.rb creates the Campfire bot + direct room
Dockerfile, docker-compose.yml
.env.example
```

## Requirements

- Node 22+ (or Docker)
- A running Campfire instance with a user account that can administer bots and
  create rooms
- A place to run the bridge that Campfire can reach (for the webhook) and that
  browsers can reach (for `widget.js` and the API)

## 1. Create the bot and room in Campfire

The provisioning script creates (or updates) a bot named `Website Visitor` and
a direct room between it and an agent, prints the bot key and room id, and
wires the webhook.

Run it inside the Campfire app:

```sh
docker exec -i \
  -e WEBHOOK_URL="http://campfire-support-widget:4321/webhook" \
  <campfire-container> bin/rails runner - < scripts/provision-campfire.rb
```

Output:

```text
CAMPFIRE_ROOM_ID=2
CAMPFIRE_BOT_KEY=2-xxxxxxxxxxxx
```

- `WEBHOOK_URL` is where Campfire will POST agent replies. It must be reachable
  from the Campfire container. On a Once deployment, attach the bridge container
  to the `once` Docker network and use the bridge's container name
  (`http://campfire-support-widget:4321/webhook`). If the bridge is public over
  HTTPS, use `https://chat.example.com/webhook`.
- Add `?token=<secret>` and set `WEBHOOK_TOKEN` in the bridge's `.env` to
  reject webhook calls with the wrong token. For example:
  `WEBHOOK_URL="http://campfire-support-widget:4321/webhook?token=change-me"`.
- `BOT_NAME` overrides the bot's display name. `AGENT_EMAIL` picks the agent
  the direct room is opened with; it defaults to the first administrator.
- Re-running the script is safe: it reuses the bot, updates the webhook URL,
  and reuses the direct room.

Prefer clicking through Campfire? **Account → Bots → New bot** with the webhook
URL, then **Direct messages → New message** with that bot. Use a bot key from
the bot's page.

On a Once instance, the Campfire container name looks like
`once-app-once-campfire.<id>`:

```sh
docker ps --filter ancestor=ghcr.io/basecamp/once-campfire --format '{{.Names}}'
```

## 2. Configure and run the bridge

```sh
cp .env.example .env
$EDITOR .env   # set CAMPFIRE_ROOM_ID, CAMPFIRE_BOT_KEY, SITE_ORIGINS
```

| Variable           | Default                                       | Purpose                                                                                    |
| ------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `CAMPFIRE_ROOM_ID` | required                                      | Direct room id printed by the provisioning script                                          |
| `CAMPFIRE_BOT_KEY` | required                                      | Bot key (`<id>-<token>`) printed by the provisioning script                                |
| `CAMPFIRE_URL`     | `http://camp.localhost`                       | Campfire base URL. `*.localhost` goes through `once-proxy`; other URLs are dialed directly |
| `WEBHOOK_TOKEN`    | unset                                         | When set, `POST /webhook` requires `?token=<same value>`                                   |
| `API_PORT`         | `4321`                                        | Bridge port: widget, API, SSE, webhook                                                     |
| `SITE_PORT`        | `4322`                                        | Demo storefront port (ignore in production)                                                |
| `SITE_ORIGINS`     | `http://localhost:4322,http://127.0.0.1:4322` | Comma-separated browser origins allowed to call `/api/*` and open `/api/events`            |
| `ONCE_PROXY_HOST`  | `once-proxy`                                  | Local Once proxy host, used only for `*.localhost` Campfire URLs                           |
| `ONCE_PROXY_PORT`  | `80`                                          | Local Once proxy port                                                                      |
| `PUBLIC_DIR`       | `./public`                                    | Where `widget.js` and the demo site live                                                   |
| `DATA_DIR`         | `./data`                                      | Where the bridge persists message history (`messages.json`)                                |

Run with Node:

```sh
npm start
```

Or with Docker Compose:

```sh
docker compose up -d --build
```

The bridge listens on `127.0.0.1:4321` (widget/API/webhook) and
`127.0.0.1:4322` (demo site). For a Once deployment, let Campfire resolve the
bridge by container name:

```sh
docker network connect once campfire-support-widget
```

Then open the demo storefront at `http://localhost:4322/`, send a message, and
check the `Website Visitor` direct room in Campfire. Reply in Campfire and the
answer appears in the widget live. Health check: `GET http://localhost:4321/up`.

## 3. Embed the widget on your site

Add one script tag to the site; the widget derives the bridge URL from its own
`src`, so the site and bridge can live on different origins (normal deployment)
or the same origin.

```html
<script src="https://chat.example.com/widget.js" defer></script>
```

Put the bridge's public origin (`https://chat.example.com`) in `SITE_ORIGINS`
for the site's browser origin, for example:

```dotenv
SITE_ORIGINS=https://www.example.com,https://blog.example.com
```

### Plain HTML

Paste the script tag before `</body>` on every page that should show the chat
launcher.

### Ghost CMS

1. In Ghost Admin, go to **Settings → Code injection**.
2. Add the script tag to **Site footer**:

   ```html
   <script src="https://chat.example.com/widget.js" defer></script>
   ```

3. Save. Ghost injects it on all themes and pages. If you prefer the theme
   itself, add the same tag before `</body>` in `default.hbs` (or the theme's
   footer partial).

Add the Ghost site's origin (for example `https://blog.example.com`) to
`SITE_ORIGINS`.

### WordPress

Any of these work; pick one:

- **Plugin (easiest, no code):** install WPCode (or any header/footer snippets
  plugin), create a **Site Wide Footer** HTML snippet containing:

  ```html
  <script src="https://chat.example.com/widget.js" defer></script>
  ```

- **Block theme:** **Appearance → Editor → Templates → Footer**, add a
  **Custom HTML** block with the script tag.
- **Classic theme / child theme:** add the script in `footer.php` before
  `wp_footer()`, or enqueue it from `functions.php`:

  ```php
  add_action("wp_footer", function () {
    echo '<script src="https://chat.example.com/widget.js" defer></script>';
  });
  ```

Add the WordPress site's origin (for example `https://www.example.com`) to
`SITE_ORIGINS`.

## Deployment notes

- **Terminate TLS in front of the bridge.** Serve `widget.js`, `/api/*`, and
  `/webhook` over HTTPS behind your reverse proxy. For Once, kamal-proxy already
  fronts containers by hostname; for a plain server use Caddy, nginx, or similar.
- **Don't buffer SSE.** The bridge sets `X-Accel-Buffering: no`; if you put
  nginx in front, also disable `proxy_buffering` for `/api/events` so replies
  arrive immediately.
- **Keep the bot key private.** It lives only in the bridge's `.env`; the
  widget never sees it.
- **Protect the webhook.** On a public bridge, set `WEBHOOK_TOKEN` and register
  the bot's webhook URL with the matching `?token=` value.
- **Rate limit public endpoints.** `/api/messages` and `/webhook` have no user
  authentication in this demo; add a proxy rate limit and a message size cap
  (the bridge rejects messages over 2000 characters) before opening to the
  public.

## Limitations and next steps

This demo maps every visitor to **one bot and one direct room**, with one
shared message history. That proves the whole loop, but it is not yet a
multi-visitor inbox:

- **Per-visitor conversations** need the bridge to create a room per visitor
  (signed in as an operator, since bots can't create rooms) and map a visitor
  token to that room.
- **Visitor identity** is anonymous. For logged-in customers (Ghost members,
  WordPress users), verify a signed token in the widget request and attach a
  name to the visitor.
- **Persistence** is a JSON file in `DATA_DIR` capped at the last 200 messages.
  Use SQLite/Postgres and page history from Campfire's bot API
  (`GET /rooms/:room_id/:bot_key/messages?after=<id>`) for production.
- **Attachments, typing indicators, and presence** are not implemented.

## Checks

```sh
npm run check   # node --check on server.js and public/widget.js
```
