# Campfire support widget

An embeddable customer-support chat box for any website, backed by a self-hosted
[Campfire](https://github.com/basecamp/once-campfire) instance. Visitors get a
small messenger-style launcher in the corner of your site; each visitor gets
their own Campfire bot and direct room, named with a random chat ID, so your
team can tell twenty visitors apart and ban problem addresses from the bridge
while keeping visitor names and IPs out of the community.

No npm dependencies. Runs on Node 22+ or as a small Docker container, and
embeds on plain HTML, Ghost CMS, or WordPress with one `<script>` tag.

## How it works

```mermaid
flowchart LR
  W[Widget on your site<br/>widget.js] -->|token, POST /api/messages| B[Bridge<br/>server.js]
  B -->|creates bot + direct room| C[Campfire<br/>chat-xxxxxxxx bot ↔ agent]
  B -->|bot API post| C
  C -->|agent reply| H[Bot webhook<br/>POST /webhook]
  H --> B
  B -->|SSE /api/events| W
  A[Agent in Campfire] --> C
```

- **One conversation per visitor.** On a visitor's first message the bridge
  signs in to Campfire as your administrator account, creates a bot named with
  a random single-token chat ID (`chat-<first 8 token chars>`), and opens a
  direct room between that bot and the agent. The message is posted through
  the bot API, so it appears as that visitor's own DM. Twenty visitors means
  twenty distinct DMs, each labelled `chat-xxxxxxxx`; no visitor name or IP is
  ever used as a Campfire-facing bot name.
- **Agent-only context card.** Immediately after creating the room, the bot
  posts a first rich-text message before the visitor's own, visible only in
  that DM: a heading `New chat from <name>` and a bulleted list with Chat ID,
  IP, Language, Timezone, Browser, Landing page, and Referrer. The bridge does
  not add this message to the visitor's history, and the widget hides
  bot-authored messages, so the customer never sees it. The card is posted as
  HTML through the bot API (Campfire stores and renders it as rich text) with
  all values escaped and URLs restricted to http/https.
  @@
  card. Once set from the widget it is locked. The widget header shows the
  visitor's chat ID (`Chat ID: chat-xxxxxxxx`) so they can keep it for their
  records or quote it when picking a conversation back up. The widget sends
  the browser timezone (`Intl.DateTimeFormat`), language (`navigator.language`),
  current page URL, and `document.referrer` with the name; `Accept-Language`
  and `User-Agent` headers are captured server-side (`User-Agent` is described
  coarsely as browser + OS, with the raw string kept for the admin listing).
  The bridge records the IP the request came from (and keeps a list of IPs the
  visitor has used), so a returning visitor keeps the same conversation and a
  banned IP is still refused even if the visitor clears storage.
- **Visitor identity.** The browser keeps a random visitor token in
  `localStorage` (`support-chat-token`) and sends it as `X-Visitor-Token`.
  Before a new chat starts, the widget fades in a one-time prompt: "Just one
  quick question first, could I get your name please so I know who I'm
  addressing?". The name is required for a new conversation, self-reported,
  saved server-side (`POST /api/name`), and shown to the agent in the context
  card. Once set from the widget it is locked. The widget header shows the
  visitor's chat ID (`Chat ID: chat-xxxxxxxx`) and, when `SUPPORT_EMAIL` is
  configured, a support email link next to "Support" so they can keep the ID
  or contact support outside the chat. The widget sends
  the browser timezone (`Intl.DateTimeFormat`) and language (`navigator.language`)
  with the name; `Accept-Language` is used as a fallback. The bridge records
  the IP the request came from (and keeps a list of IPs the visitor has used),
  so a returning visitor keeps the same conversation and a banned IP is still
  refused even if the visitor clears storage.
- **Agent replies.** When the agent replies in the visitor's direct room,
  Campfire POSTs the message to that bot's webhook (the bridge). The bridge
  routes it to that visitor's open widgets over SSE. In direct rooms every
  agent message fires the webhook; in open or group rooms a bot is notified
  only when `@mentioned`, which is why the bridge opens a direct room.
- **Agent attachments.** Campfire webhooks carry only the message body, not
  its attachment. For each agent message the bridge reads the room's latest
  message HTML from the bot API (`GET .../messages.html`) and extracts the
  attachment URL, filename, and type: images render inline, audio and video get
  players, and other files show as links. Attachment bytes are proxied through
  the bridge at `GET /api/attachment?path=...` (restricted to Campfire's
  `/rails/active_storage/` paths, redirects followed with the admin session,
  cached for 30 minutes), so the visitor's browser never loads a Campfire URL.
  Agent messages already stored before this support existed are enriched on
  bridge startup.
- **Agent avatars.** The same message HTML carries the agent's Campfire avatar
  URL. Campfire avatar URLs require a signed-in session, so the bridge proxies
  them at `GET /api/avatar?path=...` (restricted to Campfire's
  `/users/.../avatar` paths, cached for 30 minutes) and the widget shows a
  small circular avatar beside each agent bubble. A different agent replying
  brings a different avatar; messages without one fall back to the agent's
  initial.
- **Message formatting.** The webhook's rich HTML is stored on each agent
  message and rendered in the widget after client-side sanitizing: headings,
  bold, italic, strikethrough, underline, lists, blockquotes, inline code,
  code blocks, horizontal rules, and links survive. Only an allowlisted tag set
  is kept, `href` is limited to `http`/`https`/`mailto` with `target="_blank"`
  and `rel="noopener noreferrer"`, and scripts, styles, embeds, media, event
  handlers, and unknown attributes are dropped; plain text remains the
  fallback. Messages stored before this support are enriched on startup via
  the bot JSON API. Visitor messages are sent and shown as plain text.
- **Why not embed Campfire directly?** Campfire has no guest access or
  embeddable UI, and its session cookie is SameSite=Lax. Signing visitors into
  your team's Campfire account would expose the rest of the workspace. Bot keys
  and the admin session stay on the bridge and never reach the browser.

## Requirements

- Node 22+ (or Docker)
- A running Campfire instance with an **administrator** account. That account
  is the support agent: visitor DMs appear in its sidebar. The bridge uses it
  to create bots and direct rooms.
- At least one **open room** in Campfire (the default `All Talk` room). New
  bots join open rooms automatically, and Campfire's Bots page shows a bot's
  key in the curl snippet for its open rooms. The bridge reads each new bot's
  key from that page; with no open room it cannot read the key and reports an
  error.
- A place to run the bridge that Campfire can reach (for the webhook) and that
  browsers can reach (for `widget.js`, the API, and SSE)

## Repository layout

```
server.js                     bridge: widget API, SSE, Campfire provisioning, webhook, bans
public/widget.js              embeddable widget (shadow DOM, styles isolated)
public/index.html, index.css  demo storefront that loads the widget
campfire/refresh_direct_rooms_on_user_rename.rb
                              optional Campfire initializer for live Ping list renames
Dockerfile, docker-compose.yml
.env.example
```

## 1. Configure the bridge

```sh
cp .env.example .env
$EDITOR .env
```

The essentials:

```dotenv
CAMPFIRE_URL=http://camp.localhost

# The Campfire administrator who answers visitor DMs. Pick one sign-in method:
CAMPFIRE_ADMIN_EMAIL=you@example.com
CAMPFIRE_ADMIN_PASSWORD=your-password
# CAMPFIRE_ADMIN_COOKIE=session_token=...; _campfire_session=...

# Where Campfire reaches the bridge's /webhook endpoint
PUBLIC_URL=http://campfire-support-widget:4321

# Optional but recommended on a public bridge
WEBHOOK_TOKEN=change-me
ADMIN_TOKEN=change-me-too

# Browser origins allowed to call the API (comma-separated)
SITE_ORIGINS=https://www.example.com
```

`CAMPFIRE_ADMIN_COOKIE` is an alternative to storing a password: sign in to
Campfire in a browser and copy the `session_token` and `_campfire_session`
cookies from DevTools (Application → Cookies). The cookie is only as long-lived
as that browser session; password sign-in re-authenticates automatically when
the session expires.

`PUBLIC_URL` must be reachable from the Campfire container. On a Once
deployment, attach the bridge container to the `once` Docker network and use
the bridge's container name (`http://campfire-support-widget:4321`). If the
bridge is public over HTTPS, use `https://chat.example.com`.

## 2. Run the bridge

With Docker Compose:

```sh
docker compose up -d --build
docker network connect once campfire-support-widget   # Once deployments
```

Or with Node:

```sh
npm start
```

The bridge listens on `127.0.0.1:4321` (widget, API, SSE, webhook, admin) and
`127.0.0.1:4322` (demo storefront). Open the demo at `http://localhost:4322/`,
enter your name, send a message, and check Campfire: a direct message from
`chat-xxxxxxxx` appears with an agent-only context card (heading + list of
Chat ID, IP, Language, Timezone, Browser, Landing page, Referrer) followed by
your message. Reply in that room and the answer shows up in the widget live.
Health check: `GET http://localhost:4321/up`.

## 3. Embed the widget on your site

Add one script tag to the site; the widget derives the bridge URL from its own
`src`, so the site and bridge can live on different origins.

```html
<script src="https://chat.example.com/widget.js" defer></script>
```

Put the bridge's public origin in `SITE_ORIGINS` for the site's browser origin,
for example:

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

## Distinguishing visitors and banning IPs

Each visitor's bot is named with a random single-token chat ID
(`chat-<first 8 token chars>`), and its direct room is labelled with that ID in
the agent's sidebar; the ID is also shown in the widget header as
`Chat ID: chat-xxxxxxxx`. The visitor's chosen name, IP, language, timezone,
browser, landing page, and referrer are stored server-side and shown only in
the first (agent-only) message of that DM and in `/admin/visitors` — never in
the bot name or a shared room. The
name comes from the widget's one-time pre-chat prompt before a new conversation
starts (trimmed, control characters stripped, capped at 40 characters); it is
self-reported, not verified. `POST /api/name` sets it once and answers `409`
afterwards. Visitors created before this scheme keep their old labels; setting
a name once through the API renames them to `chat-<token8>` while preserving
the webhook. The IP comes from the socket address by default. Behind a reverse
proxy (Once's proxy, nginx, Caddy, a load balancer), set `TRUST_PROXY` to the
number of proxies in front of the bridge — typically `1` — so the client IP is
read from the rightmost entry of `X-Forwarded-For`. Never trust
`X-Forwarded-For` when clients can reach the bridge directly; leave
`TRUST_PROXY=0` in that case.

Campfire abbreviates each Ping row in the sidebar to the first word of the bot
name; a single-token `chat-xxxxxxxx` name displays as itself. Campfire also
caches each Ping row by membership and only broadcasts a replacement when a
direct room is created or involvement changes, so a user rename leaves open
sidebars showing the old name until they reload. The included Campfire
initializer fixes that: when a user's name changes it touches the direct-room
memberships and broadcasts a replacement row to each member's sidebar. Install
it in Campfire and restart:

```sh
docker cp campfire/refresh_direct_rooms_on_user_rename.rb <campfire-container>:/rails/config/initializers/
docker restart <campfire-container>
```

The open room header still refreshes on the next page load. Re-apply the
initializer after upgrading or recreating the Campfire container (it lives
outside the widget repo's own deployment).

The admin API is available when `ADMIN_TOKEN` is set and uses
`Authorization: Bearer <ADMIN_TOKEN>`:

```sh
# List known visitors (token, chatId, name, ip, ips, language, timezone, browser, userAgent, page, referrer, bot, room, messages, banned)
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://chat.example.com/admin/visitors

# Ban an IP
curl -X POST https://chat.example.com/admin/bans \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"ip":"203.0.113.7","reason":"spam"}'

# List bans / lift one
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://chat.example.com/admin/bans
curl -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" https://chat.example.com/admin/bans/203.0.113.7
```

Banning an IP refuses `GET/POST /api/messages` and `GET /api/events` from that
address with `403`, sends a `banned` SSE event to open widgets from that IP
(they disable the composer and show "Chat is unavailable from this network."),
and also blocks any visitor token that has previously used that IP. Unbanning
restores access.

IP bans are blunt: visitors behind the same office or carrier NAT share an
address, and a determined visitor can switch to a VPN. Use them for obvious
spam, not as the only defense; rate-limit at your reverse proxy too.

### IP addresses and privacy

An IP address is personal data under GDPR/UK GDPR even without a name; this
setup keeps the risk small by design, but treat it as real data, not a free
identifier:

- **Minimal and internal.** IPs stay in `DATA_DIR/state.json`, are shown only
  in the visitor's agent-only DM context card and the `ADMIN_TOKEN`-protected
  admin API, and are never part of the Campfire bot name, a shared room, or the
  widget. Timezone, language, current page URL, referrer, and User-Agent are
  low-risk context collected from the browser/request; no third-party
  geolocation service receives visitor IPs (location lookup is not
  implemented).
- **Lawful basis and notice.** Support and abuse prevention can rest on
  legitimate interests; say so in your privacy policy: what you collect (name,
  IP, language/timezone, browser/User-Agent, page URL/referrer, message
  content), why (answering support, abuse prevention/banning), how long you
  keep it, and how to ask for deletion.
- **Retention and access.** `state.json` and Campfire bots/rooms accumulate
  indefinitely right now; clean up old visitors/bots periodically and set a
  retention window for bans (for example review/expire bans after N months).
  The `ADMIN_TOKEN` and Campfire admin credentials should be restricted to
  staff.
- **Banning.** Blocking abuse by IP is a security measure, but shared NAT and
  VPNs mean false positives are possible; keep a reason/date on each ban and a
  way to unban.
- **Visitor token.** The `localStorage` visitor token is session-necessary for
  the chat and not an advertising/tracking cookie; don't add fingerprinting or
  analytics IDs to the widget without updating the notice.

## Configuration

| Variable                  | Default                                       | Purpose                                                                                    |
| ------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `CAMPFIRE_URL`            | `http://camp.localhost`                       | Campfire base URL. `*.localhost` goes through `once-proxy`; other URLs are dialed directly |
| `CAMPFIRE_ADMIN_EMAIL`    | —                                             | Administrator account the bridge signs in as (the support agent)                           |
| `CAMPFIRE_ADMIN_PASSWORD` | —                                             | Password for that account                                                                  |
| `CAMPFIRE_ADMIN_COOKIE`   | —                                             | Alternative to email + password: raw `session_token`/`_campfire_session` cookie string     |
| `PUBLIC_URL`              | `http://localhost:<API_PORT>`                 | Base URL Campfire uses to reach `/webhook`; also used in bot webhook URLs                  |
| `WEBHOOK_TOKEN`           | unset                                         | When set, `POST /webhook` requires `?token=<same value>`                                   |
| `ADMIN_TOKEN`             | unset                                         | Bearer token for `/admin/bans` and `/admin/visitors`; unset disables the admin API         |
| `SUPPORT_EMAIL`           | unset                                         | Optional support email shown as a `mailto:` link in the widget header (hidden when empty)  |
| `TRUST_PROXY`             | `0`                                           | Number of trusted reverse proxies; `1` reads the client IP from `X-Forwarded-For`          |
| `API_PORT`                | `4321`                                        | Bridge port: widget, API, SSE, webhook, admin                                              |
| `SITE_PORT`               | `4322`                                        | Demo storefront port (ignore in production)                                                |
| `SITE_ORIGINS`            | `http://localhost:4322,http://127.0.0.1:4322` | Comma-separated browser origins allowed to call `/api/*` and open `/api/events`            |
| `ONCE_PROXY_HOST`         | `once-proxy`                                  | Local Once proxy host, used only for `*.localhost` Campfire URLs                           |
| `ONCE_PROXY_PORT`         | `80`                                          | Local Once proxy port                                                                      |
| `PUBLIC_DIR`              | `./public`                                    | Where `widget.js` and the demo site live                                                   |
| `DATA_DIR`                | `./data`                                      | Where the bridge persists `state.json` (visitors, conversations, bans)                     |

## Deployment notes

- **Terminate TLS in front of the bridge.** Serve `widget.js`, `/api/*`,
  `/webhook`, and `/admin/*` over HTTPS behind your reverse proxy. For Once,
  kamal-proxy fronts containers by hostname; for a plain server use Caddy,
  nginx, or similar. Set `TRUST_PROXY=1` behind that proxy.
- **Don't buffer SSE.** The bridge sets `X-Accel-Buffering: no`; if you put
  nginx in front, also disable `proxy_buffering` for `/api/events` so replies
  arrive immediately.
- **Keep secrets on the bridge.** Bot keys, the admin session, and visitor
  state live in `DATA_DIR/state.json`; the widget never sees them.
- **Visitors only talk to the bridge.** Attachments and avatars are proxied
  through `GET /api/attachment` and `GET /api/avatar` (cached for 30 minutes),
  so image/audio/video URLs in the widget point at the bridge's own origin and
  Campfire can stay internal. The proxy buffers attachment responses and does
  not forward `Range` requests, which is fine for typical images/voice notes.
- **Customer-facing errors are generic.** Internal failures (Campfire errors,
  deleted bots, HTTP statuses) are logged on the server with the chat ID
  (`campfire-support-widget: send failed for chat-xxxxxxxx: ...`); the visitor
  sees only a plain retry message mentioning their Chat ID. No Campfire or bot
  wording, and no technical identifiers, are sent to the browser. The widget's
  DOM id and storage keys are neutral (`support-chat-widget`,
  `support-chat-token`).
- **Protect the webhook and admin API.** Set `WEBHOOK_TOKEN` and register the
  bot webhook URLs with the matching `?token=` (the bridge does this itself),
  and set `ADMIN_TOKEN` before exposing `/admin/*`.
- **Rate limit public endpoints.** `/api/messages` has no user authentication
  beyond the visitor token and IP; add a proxy rate limit and consider a length
  cap (the bridge rejects messages over 2000 characters).

## Limitations and next steps

- **One agent account.** Visitor DMs open between each visitor bot and the
  administrator account the bridge signs in as. Multiple human agents answering
  one inbox would need a routing/assignment design (for example a shared
  support account or per-agent rooms).
- **Bots and rooms accumulate.** Each new visitor creates a bot and a direct
  room; bots are named `chat-<token8>` so they are safe to display. Deactivate
  old bots in Campfire's **Account → Bots** (their direct rooms stay in the
  sidebar) or clean up periodically; there is no automatic retention policy
  yet. Bots still join Campfire's open rooms (`grant_membership_to_open_rooms`)
  and appear in account-wide Ping/mention autocomplete, so keep the support
  instance separate from community spaces (or patch Campfire as discussed) to
  stop random `chat-…` bots showing up in All Talk.
- **Older bots keep old names.** Visitor bots created before the chat-ID scheme
  still have name/IP labels until renamed or removed.
- **Deleting a bot breaks its conversation.** Deactivating or deleting a
  visitor's Campfire bot makes new messages fail; the widget shows the generic
  retry message with the Chat ID and the server log records `send failed for
  chat-…`. There is no automatic reprovision or cleanup yet; delete only
  finished conversations. A browser that still had the old
  `campfire-visitor-token` storage key starts a fresh conversation under the
  renamed `support-chat-token` key.
- **Visitor identity is a browser token + IP + self-reported name.** The name is
  whatever the visitor typed once at the start of the chat, so treat it as a
  label, not proof; the chat ID in the widget header is the stable reference
  for that conversation, while clearing `localStorage` starts a new one (same
  IP, new bot/room) unless the IP is banned. Verified identities (Ghost
  members, WordPress users) would need a signed token checked by the bridge.
- **Persistence is one JSON file**, capped at the last 200 messages per
  visitor. Use SQLite/Postgres for serious volume.
- **Visitor uploads, typing indicators, and presence** are not implemented;
  only agent-sent attachments are rendered in the widget. Visitor messages are
  plain text; rich formatting applies to agent replies.

## Checks

```sh
npm run check   # node --check on server.js and public/widget.js
```
