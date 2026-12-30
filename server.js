/* Campfire support widget — visitor widget + agent relay.
 *
 * Each visitor gets their own Campfire conversation: on the first message the
 * bridge creates a bot named for the visitor's IP and a direct room between
 * that bot and the support agent (the admin account the bridge signs in as).
 * Visitor messages post through the bot API; agent replies arrive via the
 * bot's webhook and fan out to that visitor's widgets over SSE. Banned IPs are
 * refused at the bridge.
 *
 *   API_PORT  (4321): GET /widget.js, GET /api/messages, POST /api/messages,
 *                     GET /api/events (SSE), POST /webhook (Campfire bot webhook),
 *                     GET|POST /admin/bans, DELETE /admin/bans/:ip,
 *                     GET /admin/visitors
 *   SITE_PORT (4322): demo website embedding the widget
 */
"use strict"

const http = require("node:http")
const https = require("node:https")
const net = require("node:net")
const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")

const CAMPFIRE_URL = (process.env.CAMPFIRE_URL || "http://camp.localhost").replace(/\/+$/, "")
const CAMPFIRE_ADMIN_EMAIL = process.env.CAMPFIRE_ADMIN_EMAIL || ""
const CAMPFIRE_ADMIN_PASSWORD = process.env.CAMPFIRE_ADMIN_PASSWORD || ""
const CAMPFIRE_ADMIN_COOKIE = process.env.CAMPFIRE_ADMIN_COOKIE || ""
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${+process.env.API_PORT || 4321}`).replace(/\/+$/, "")
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN || ""
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ""
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SUPPORT_EMAIL = normalizeEmail(process.env.SUPPORT_EMAIL)
const TRUST_PROXY = Math.max(0, parseInt(process.env.TRUST_PROXY || "0", 10) || 0)
const PROXY_HOST = process.env.ONCE_PROXY_HOST || "once-proxy"
const PROXY_PORT = +process.env.ONCE_PROXY_PORT || 80
const API_PORT = +process.env.API_PORT || 4321
const SITE_PORT = +process.env.SITE_PORT || 4322
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.join(__dirname, "public")
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
const STATE_FILE = path.join(DATA_DIR, "state.json")
const MAX_BODY = 2000
const HISTORY_LIMIT = 200
const SITE_ORIGINS = (process.env.SITE_ORIGINS || `http://localhost:${SITE_PORT},http://127.0.0.1:${SITE_PORT}`)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)

const SESSION_PATH_RE = /\/session/
const BOT_LIST_ITEM_RE = /<li\b/
const BOT_EDIT_RE = /\/account\/bots\/(\d+)\/edit/
const BOT_BEARER_RE = /Bearer ([A-Za-z0-9-]+)/
const ROOM_BOT_KEY_RE = /\/rooms\/\d+\/([A-Za-z0-9-]+)\/messages/
const ROOM_PATH_RE = /\/rooms\/(\d+)/
const HTML_AMP_RE = /&/g
const HTML_LT_RE = /</g
const HTML_GT_RE = />/g
const HTML_QUOTE_RE = /"/g
const HTML_TAG_RE = /<[^>]*>/g
const SPACE_RUN_RE = /\s+/g
const WEB_SHARE_FILE_RE = /data-web-share-files-value="([^"]+)"/
const WEB_SHARE_FILENAME_RE = /data-web-share-filename-value="([^"]+)"/
const WEB_SHARE_TYPE_RE = /data-web-share-type-value="([^"]+)"/
const AUDIO_SRC_RE = /<audio\b[^>]*\bsrc="([^"]+)"/
const VIDEO_SRC_RE = /<video\b[^>]*\bsrc="([^"]+)"/
const VIDEO_POSTER_RE = /<video\b[^>]*\bposter="([^"]+)"/
const IMG_TAG_RE = /<img\b[^>]*>/g
const IMG_ATTACHMENT_CLASS_RE = /\bclass="[^"]*message__attachment/
const SRC_ATTR_RE = /\bsrc="([^"]+)"/
const QUOT_ENTITY_RE = /&quot;/g
const APOS_ENTITY_RE = /&apos;/g
const NUM_APOS_ENTITY_RE = /&#39;/g
const LT_ENTITY_RE = /&lt;/g
const GT_ENTITY_RE = /&gt;/g
const AMP_ENTITY_RE = /&amp;/g
const AGENT_MESSAGE_ID_RE = /^c-\d+$/
const DIGITS_RE = /^\d+$/
const AVATAR_PATH_RE = /^\/users\/[^/]+\/avatar$/
const TIMEZONE_RE = /^[A-Za-z0-9_+\-/]{1,64}$/
const LANGUAGE_RE = /^[A-Za-z0-9-]{1,32}$/
const MAX_NAME_LENGTH = 40
const BOT_EDIT_PAGE_RE = /\/account\/bots\/\d+\/edit/

const hasAdminLogin = Boolean(CAMPFIRE_ADMIN_EMAIL && CAMPFIRE_ADMIN_PASSWORD)
if (!CAMPFIRE_ADMIN_COOKIE && !hasAdminLogin) {
  console.error("campfire-support-widget: set CAMPFIRE_ADMIN_EMAIL and CAMPFIRE_ADMIN_PASSWORD (or CAMPFIRE_ADMIN_COOKIE)")
  process.exit(1)
}

// --- state: visitors, bans, message history ---------------------------------

let state = { visitors: {}, bans: {} }
try {
  const loaded = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"))
  if (loaded && typeof loaded === "object") {
    state = { visitors: loaded.visitors || {}, bans: loaded.bans || {} }
  }
} catch {
  /* first boot */
}

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(state))
  } catch (err) {
    console.warn("state save failed:", err.message)
  }
}

const clientsByVisitor = new Map()
const provisioning = new Map()
const avatarCache = new Map()
const attachmentCache = new Map()

function sendToVisitor(token, event, data) {
  const clients = clientsByVisitor.get(token)
  if (!clients) return
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const client of clients) client.write(chunk)
}

function appendMessage(visitor, message) {
  if (visitor.messages.some((existing) => existing.id === message.id)) return false
  visitor.messages.push(message)
  if (visitor.messages.length > HISTORY_LIMIT) visitor.messages = visitor.messages.slice(-HISTORY_LIMIT)
  saveState()
  sendToVisitor(visitor.token, "message", message)
  return true
}

function disconnectVisitor(token) {
  const clients = clientsByVisitor.get(token)
  if (!clients) return
  for (const client of clients) {
    client.write("event: banned\ndata: {}\n\n")
    client.end()
  }
  clientsByVisitor.delete(token)
}

function sameToken(left, right) {
  const a = Buffer.from(String(left))
  const b = Buffer.from(String(right))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// --- client IP --------------------------------------------------------------

function normalizeIp(value) {
  const trimmed = String(value || "").trim()
  const stripped = trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed
  return net.isIP(stripped) ? stripped : ""
}

/** With TRUST_PROXY set (number of proxies in front of the bridge), read the
 *  client address from X-Forwarded-For; otherwise use the socket address. */
function clientIp(req) {
  if (TRUST_PROXY > 0) {
    const forwarded = req.headers["x-forwarded-for"]
    if (typeof forwarded === "string" && forwarded.trim()) {
      const parts = forwarded.split(",").map((part) => part.trim()).filter(Boolean)
      const index = Math.max(0, parts.length - TRUST_PROXY)
      const ip = normalizeIp(parts[index])
      if (ip) return ip
    }
  }
  return normalizeIp(req.socket.remoteAddress) || "unknown"
}

function isBannedIp(ip) {
  return Boolean(ip && state.bans[ip])
}

function isVisitorBanned(visitor) {
  if (!visitor) return false
  const ips = Array.isArray(visitor.ips) && visitor.ips.length ? visitor.ips : [ visitor.ip ]
  return ips.some((entry) => isBannedIp(entry))
}

// --- Campfire HTTP client ---------------------------------------------------

/** *.localhost hosts are reached through the local once-proxy (which routes by
 *  Host header); any other host (a real Campfire deployment) is dialed directly. */
function campfireRequest(urlStr, { method = "GET", headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr)
    const isLocal = url.hostname === "localhost" || url.hostname.endsWith(".localhost")
    const defaultPort = url.protocol === "https:" ? 443 : 80
    const opts = {
      host: isLocal ? PROXY_HOST : url.hostname,
      port: isLocal ? PROXY_PORT : Number(url.port) || defaultPort,
      method,
      path: url.pathname + url.search,
      headers: { host: url.host, ...headers }
    }
    if (body != null) opts.headers["content-length"] = Buffer.byteLength(body)
    const lib = !isLocal && url.protocol === "https:" ? https : http
    const req = lib.request(opts, (res) => {
      const chunks = []
      res.on("data", (chunk) => chunks.push(chunk))
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        setCookies: res.headers["set-cookie"] || [],
        location: res.headers.location || "",
        body: Buffer.concat(chunks)
      }))
      res.on("error", reject)
    })
    req.setTimeout(timeout, () => req.destroy(new Error("campfire request timed out")))
    req.on("error", reject)
    if (body != null) req.write(body)
    req.end()
  })
}

// --- Campfire admin session (bot + direct room provisioning) ----------------

let adminSession = null

function campfireOrigin() {
  return new URL(CAMPFIRE_URL).origin
}

function resetAdminSession() {
  if (!CAMPFIRE_ADMIN_COOKIE) adminSession = null
}

async function signInAdmin() {
  const body = new URLSearchParams({
    email_address: CAMPFIRE_ADMIN_EMAIL,
    password: CAMPFIRE_ADMIN_PASSWORD
  }).toString()
  const res = await campfireRequest(`${CAMPFIRE_URL}/session`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: campfireOrigin(),
      "sec-fetch-site": "same-origin"
    },
    body
  })
  const cookies = res.setCookies
    .map((header) => header.split(";")[0].trim())
    .filter((pair) => pair.startsWith("session_token=") || pair.startsWith("_campfire_session="))
  if (res.status !== 302 || !cookies.some((pair) => pair.startsWith("session_token="))) {
    throw new Error(`campfire admin sign-in failed (${res.status})`)
  }
  return cookies.join("; ")
}

async function adminCookie() {
  if (!adminSession) {
    const cookie = CAMPFIRE_ADMIN_COOKIE || await signInAdmin()
    adminSession = { cookie }
  }
  return adminSession.cookie
}

async function adminGet(pathname) {
  const cookie = await adminCookie()
  return campfireRequest(`${CAMPFIRE_URL}${pathname}`, { headers: { cookie } })
}

async function adminForm(pathname, form, method, retry = true) {
  const cookie = await adminCookie()
  const res = await campfireRequest(`${CAMPFIRE_URL}${pathname}`, {
    method,
    headers: {
      cookie,
      origin: campfireOrigin(),
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams(form).toString()
  })
  const sentBackToLogin = res.status === 302 && SESSION_PATH_RE.test(res.location)
  if (retry && (res.status === 401 || res.status === 403 || sentBackToLogin)) {
    resetAdminSession()
    return adminForm(pathname, form, method, false)
  }
  return res
}

function adminPost(pathname, form) {
  return adminForm(pathname, form, "POST")
}

function escapeHtml(value) {
  return String(value)
    .replace(HTML_AMP_RE, "&amp;")
    .replace(HTML_LT_RE, "&lt;")
    .replace(HTML_GT_RE, "&gt;")
    .replace(HTML_QUOTE_RE, "&quot;")
}

/** Find a bot on Campfire's Bots page and read its id and key. Campfire shows
 *  the key in curl snippets for the bot's non-direct rooms; new bots join open
 *  rooms automatically, so an instance with an open room always shows it. */
async function findBot(name) {
  const res = await adminGet("/account/bots")
  if (res.status !== 200) throw new Error(`campfire bots page failed (${res.status})`)
  const html = res.body.toString("utf8")
  const block = html.split(BOT_LIST_ITEM_RE).slice(1).find((part) => part.includes(`<strong>${escapeHtml(name)}</strong>`))
  if (!block) return null
  const idMatch = block.match(BOT_EDIT_RE)
  const keyMatch = block.match(BOT_BEARER_RE) || block.match(ROOM_BOT_KEY_RE)
  if (!idMatch || !keyMatch) {
    throw new Error("could not read the bot key from Campfire's Bots page (the bot needs an open room)")
  }
  return { id: Number(idMatch[1]), key: keyMatch[1] }
}

function cleanName(value) {
  const printable = [ ...String(value || "") ]
    .filter((char) => {
      const code = char.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join("")
  return printable.replace(SPACE_RUN_RE, " ").trim().slice(0, MAX_NAME_LENGTH)
}

function chatIdFor(visitor) {
  return `chat-${visitor.token.slice(0, 8)}`
}

function botNameFor(visitor) {
  return chatIdFor(visitor)
}

function cleanTimezone(value) {
  const raw = String(value || "").trim()
  return TIMEZONE_RE.test(raw) ? raw : ""
}

function cleanLanguage(value) {
  const raw = String(value || "").trim()
  return LANGUAGE_RE.test(raw) ? raw : ""
}

function normalizeEmail(value) {
  const raw = String(value || "").trim()
  return raw.length <= 120 && EMAIL_RE.test(raw) ? raw : ""
}

function cleanUrl(value) {
  const raw = String(value || "").trim()
  if (!raw || raw.length > 500) return ""
  try {
    const url = new URL(raw)
    if (url.protocol !== "http:" && url.protocol !== "https:") return ""
    return url.href
  } catch {
    return ""
  }
}

function cleanUserAgent(value) {
  return String(value || "").trim().replace(SPACE_RUN_RE, " ").slice(0, 300)
}

function describeBrowser(userAgent) {
  const ua = String(userAgent || "")
  if (!ua) return "unknown"
  let browser = ""
  if (ua.includes("Edg/")) browser = "Edge"
  else if (ua.includes("OPR/")) browser = "Opera"
  else if (ua.includes("Chrome/")) browser = "Chrome"
  else if (ua.includes("Firefox/")) browser = "Firefox"
  else if (ua.includes("Safari/")) browser = "Safari"
  else if (ua.includes("curl/")) browser = "curl"
  let os = ""
  if (ua.includes("iPhone") || ua.includes("iPad") || ua.includes("iPod")) os = "iOS"
  else if (ua.includes("Android")) os = "Android"
  else if (ua.includes("Windows")) os = "Windows"
  else if (ua.includes("Mac OS X") || ua.includes("Macintosh")) os = "macOS"
  else if (ua.includes("Linux")) os = "Linux"
  if (browser && os) return `${browser} on ${os}`
  if (browser) return browser
  if (os) return os
  return ua.slice(0, 120)
}

function headerLanguage(req) {
  const header = req.headers["accept-language"]
  if (typeof header !== "string") return ""
  return cleanLanguage(header.split(",")[0].split(";")[0].trim())
}

function applyVisitorMeta(visitor, req, payload) {
  let changed = false
  const timezone = payload && typeof payload.timezone === "string" ? cleanTimezone(payload.timezone) : ""
  const language = payload && typeof payload.language === "string" ? cleanLanguage(payload.language) : ""
  if (timezone && visitor.timezone !== timezone) {
    visitor.timezone = timezone
    changed = true
  }
  if (language && visitor.language !== language) {
    visitor.language = language
    changed = true
  }
  if (!visitor.language) {
    const fallback = headerLanguage(req)
    if (fallback) {
      visitor.language = fallback
      changed = true
    }
  }
  const userAgent = cleanUserAgent(req.headers["user-agent"])
  if (userAgent && visitor.userAgent !== userAgent) {
    visitor.userAgent = userAgent
    changed = true
  }
  const page = payload && typeof payload.page === "string" ? cleanUrl(payload.page) : ""
  if (page && visitor.page !== page) {
    visitor.page = page
    changed = true
  }
  const referrer = payload && typeof payload.referrer === "string" ? cleanUrl(payload.referrer) : ""
  if (referrer && visitor.referrer !== referrer) {
    visitor.referrer = referrer
    changed = true
  }
  return changed
}

function campfireWebhookUrl() {
  return `${PUBLIC_URL}/webhook${WEBHOOK_TOKEN ? `?token=${encodeURIComponent(WEBHOOK_TOKEN)}` : ""}`
}

/** Rename the visitor's Campfire bot so agent-facing labels follow their name.
 *  Campfire's bot update removes the webhook when webhook_url is omitted, so
 *  always send it back along with the new name. */
async function renameBot(visitor) {
  const botName = botNameFor(visitor)
  if (visitor.botName === botName) return
  const form = { "user[name]": botName, "user[webhook_url]": campfireWebhookUrl() }
  const res = await adminForm(`/account/bots/${visitor.botId}`, form, "PATCH")
  if ((res.status !== 302 && res.status !== 303) || BOT_EDIT_PAGE_RE.test(res.location)) {
    throw new Error(`campfire bot rename failed (${res.status})`)
  }
  visitor.botName = botName
  saveState()
}

async function provisionConversation(visitor) {
  const botName = botNameFor(visitor)
  let bot = await findBot(botName)
  if (!bot) {
    const res = await adminPost("/account/bots", { "user[name]": botName, "user[webhook_url]": campfireWebhookUrl() })
    if (res.status !== 302) throw new Error(`campfire bot create failed (${res.status})`)
    bot = await findBot(botName)
    if (!bot) throw new Error("campfire created the bot but it is not listed on the Bots page")
  }

  const roomRes = await adminPost("/rooms/directs", { "user_ids[]": String(bot.id) })
  const roomMatch = (roomRes.location || "").match(ROOM_PATH_RE)
  if (roomRes.status !== 302 || !roomMatch) throw new Error(`campfire direct room create failed (${roomRes.status})`)

  visitor.botId = bot.id
  visitor.botKey = bot.key
  visitor.botName = botName
  visitor.roomId = Number(roomMatch[1])
  saveState()
  console.log(`campfire-support-widget: visitor ${visitor.token.slice(0, 8)} from ${visitor.ip} → bot ${bot.id}, room ${visitor.roomId}`)
  await postContextMessage(visitor)
  return visitor
}

function displayUrl(url) {
  const safe = cleanUrl(url)
  if (!safe) return "—"
  const label = safe.length > 80 ? `${safe.slice(0, 79)}…` : safe
  return `<a href="${escapeHtml(safe)}">${escapeHtml(label)}</a>`
}

function contextCardHtml(visitor) {
  const rows = [
    [ "Chat ID", escapeHtml(chatIdFor(visitor)) ],
    [ "IP", escapeHtml(visitor.ip) ],
    [ "Language", escapeHtml(visitor.language || "unknown") ],
    [ "Timezone", escapeHtml(visitor.timezone || "unknown") ],
    [ "Browser", escapeHtml(describeBrowser(visitor.userAgent)) ],
    [ "Landing page", displayUrl(visitor.page) ],
    [ "Referrer", displayUrl(visitor.referrer) ]
  ]
  const items = rows.map(([ label, value ]) => `<li><strong>${label}:</strong> ${value}</li>`).join("")
  const name = escapeHtml(visitor.name || "(no name)")
  return `<div class="lexxy-content"><h3>New chat from ${name}</h3><ul>${items}</ul></div>`
}

/** First message in the DM, before the visitor's: agent-only context card. */
async function postContextMessage(visitor) {
  try {
    await postToCampfire(visitor, contextCardHtml(visitor), "text/html")
  } catch (err) {
    console.warn(`context message post failed for visitor ${visitor.token.slice(0, 8)}:`, err.message)
  }
}

function ensureConversation(visitor) {
  if (visitor.botKey && visitor.roomId) return Promise.resolve(visitor)
  if (provisioning.has(visitor.token)) return provisioning.get(visitor.token)
  const task = provisionConversation(visitor).finally(() => provisioning.delete(visitor.token))
  provisioning.set(visitor.token, task)
  return task
}

async function postToCampfire(visitor, text, contentType = "text/plain") {
  const res = await campfireRequest(
    `${CAMPFIRE_URL}/rooms/${visitor.roomId}/${visitor.botKey}/messages.json`,
    { method: "POST", headers: { "content-type": contentType }, body: text }
  )
  if (res.status !== 201) throw new Error(`campfire bot post failed (${res.status})`)
}

// --- visitors ---------------------------------------------------------------

function visitorToken(req, url) {
  const header = req.headers["x-visitor-token"]
  if (typeof header === "string" && header.trim()) return header.trim()
  return url.searchParams.get("visitor") || ""
}

function getVisitor(token) {
  return token && state.visitors[token] ? state.visitors[token] : null
}

function createVisitor(ip) {
  const token = crypto.randomBytes(16).toString("hex")
  const now = Date.now()
  const visitor = { token, ip, ips: [ ip ], createdAt: now, lastSeenAt: now, messages: [] }
  state.visitors[token] = visitor
  saveState()
  return visitor
}

function touchVisitor(visitor, ip) {
  if (!Array.isArray(visitor.ips)) visitor.ips = [ visitor.ip ].filter(Boolean)
  if (ip && !visitor.ips.includes(ip)) {
    visitor.ips.push(ip)
    if (visitor.ips.length > 20) visitor.ips = visitor.ips.slice(-20)
    saveState()
  }
  visitor.lastSeenAt = Date.now()
}

function visitorOrCreate(req, url, ip) {
  let visitor = getVisitor(visitorToken(req, url))
  if (!visitor) visitor = createVisitor(ip)
  else touchVisitor(visitor, ip)
  return visitor
}

// --- HTTP helpers -----------------------------------------------------------

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error("body too large"), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function corsHeaders(req) {
  const { origin } = req.headers
  if (origin && SITE_ORIGINS.includes(origin)) {
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, x-visitor-token",
      "vary": "origin"
    }
  }
  return { "vary": "origin" }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders })
  res.end(body)
}

function sendEmpty(res, status) {
  res.writeHead(status, { "content-length": 0 })
  res.end()
}

function sendFile(res, file, type) {
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { "content-type": "text/plain" })
      res.end("Not found")
      return
    }
    res.writeHead(200, {
      "content-type": `${type}; charset=utf-8`,
      "content-length": data.length,
      "cache-control": "no-store"
    })
    res.end(data)
  })
}

function stripTags(html) {
  return String(html || "").replace(HTML_TAG_RE, " ").replace(SPACE_RUN_RE, " ").trim()
}

// --- agent attachments ------------------------------------------------------
//
// Campfire webhooks carry only the message body, not its attachment, so for
// each agent message the bridge reads the message's HTML from the bot API
// (`GET .../messages.html`, which returns the room's latest page) and pulls
// out the attachment URL and filename.

function decodeHtml(value) {
  return String(value || "")
    .replace(AMP_ENTITY_RE, "&")
    .replace(QUOT_ENTITY_RE, "\"")
    .replace(APOS_ENTITY_RE, "'")
    .replace(NUM_APOS_ENTITY_RE, "'")
    .replace(LT_ENTITY_RE, "<")
    .replace(GT_ENTITY_RE, ">")
}

function campfireAssetUrl(value) {
  const raw = decodeHtml(value).trim()
  if (!raw) return ""
  try {
    const url = new URL(raw, `${CAMPFIRE_URL}/`)
    if (!url.pathname.startsWith("/rails/active_storage/")) return ""
    return `/api/attachment?path=${encodeURIComponent(`${url.pathname}${url.search}`)}`
  } catch {
    return ""
  }
}

function normalizeAssetPath(value) {
  const raw = String(value || "").trim()
  if (!raw) return ""
  try {
    const url = new URL(raw, `${CAMPFIRE_URL}/`)
    const base = new URL(CAMPFIRE_URL)
    if (url.origin !== base.origin || !url.pathname.startsWith("/rails/active_storage/")) return ""
    return `${url.pathname}${url.search}`
  } catch {
    return ""
  }
}

async function requestCampfireAsset(assetPath, cookie, hops) {
  const res = await campfireRequest(`${CAMPFIRE_URL}${assetPath}`, { headers: { cookie }, timeout: 15000 })
  if (res.status >= 300 && res.status < 400 && res.headers.location) {
    if (hops >= 4) throw new Error("too many attachment redirects")
    const base = new URL(CAMPFIRE_URL)
    const next = new URL(res.headers.location, `${CAMPFIRE_URL}${assetPath}`)
    if (next.origin !== base.origin) throw new Error("unexpected attachment redirect")
    let nextCookie = cookie
    if (SESSION_PATH_RE.test(next.pathname)) {
      resetAdminSession()
      nextCookie = await adminCookie()
    }
    return requestCampfireAsset(`${next.pathname}${next.search}`, nextCookie, hops + 1)
  }
  if (res.status !== 200) throw new Error(`campfire asset fetch failed (${res.status})`)
  return {
    contentType: res.headers["content-type"] || "application/octet-stream",
    body: res.body
  }
}

async function fetchCampfireAsset(assetPath) {
  const cached = attachmentCache.get(assetPath)
  if (cached && cached.expiresAt > Date.now()) return cached
  const asset = await requestCampfireAsset(assetPath, await adminCookie(), 0)
  const entry = { ...asset, expiresAt: Date.now() + 30 * 60 * 1000 }
  if (asset.body.length <= 10 * 1024 * 1024) {
    attachmentCache.set(assetPath, entry)
    if (attachmentCache.size > 20) attachmentCache.delete(attachmentCache.keys().next().value)
  }
  return entry
}

function proxyAssetUrl(value) {
  const raw = String(value || "")
  if (!raw || raw.startsWith("/api/attachment?")) return raw
  let assetPath = raw
  if (assetPath.startsWith(`${CAMPFIRE_URL}/rails/active_storage/`)) assetPath = assetPath.slice(CAMPFIRE_URL.length)
  if (assetPath.startsWith("/rails/active_storage/")) return `/api/attachment?path=${encodeURIComponent(assetPath)}`
  return raw
}

function migrateAttachmentUrls() {
  let changed = false
  for (const visitor of Object.values(state.visitors)) {
    for (const message of visitor.messages) {
      const { attachment } = message
      if (attachment) {
        for (const key of [ "url", "fullUrl", "poster" ]) {
          const current = attachment[key]
          if (typeof current === "string" && current) {
            const next = proxyAssetUrl(current)
            if (next !== current) {
              attachment[key] = next
              changed = true
            }
          }
        }
      }
    }
  }
  if (changed) saveState()
}

function normalizeAvatarPath(value) {
  const raw = String(value || "").trim()
  if (!raw) return ""
  try {
    const url = new URL(raw, `${CAMPFIRE_URL}/`)
    const base = new URL(CAMPFIRE_URL)
    if (url.origin !== base.origin || !AVATAR_PATH_RE.test(url.pathname)) return ""
    const version = url.searchParams.get("v")
    const query = version && DIGITS_RE.test(version) ? `?v=${version}` : ""
    return `${url.pathname}${query}`
  } catch {
    return ""
  }
}

function avatarProxyUrl(avatarPath) {
  return `/api/avatar?path=${encodeURIComponent(avatarPath)}`
}

/** Campfire's message HTML includes the creator's avatar image. */
function parseAvatar(block) {
  const marker = block.indexOf("message__avatar")
  if (marker === -1) return ""
  const end = block.indexOf("</figure>", marker)
  const figure = block.slice(marker, end === -1 ? marker + 1000 : end)
  const srcMatch = figure.match(SRC_ATTR_RE)
  if (!srcMatch) return ""
  const avatarPath = normalizeAvatarPath(decodeHtml(srcMatch[1]))
  return avatarPath ? avatarProxyUrl(avatarPath) : ""
}

async function fetchCampfireAvatar(avatarPath) {
  const cached = avatarCache.get(avatarPath)
  if (cached && cached.expiresAt > Date.now()) return cached
  let res = await campfireRequest(`${CAMPFIRE_URL}${avatarPath}`, { headers: { cookie: await adminCookie() } })
  if (res.status === 302 && SESSION_PATH_RE.test(res.location)) {
    resetAdminSession()
    res = await campfireRequest(`${CAMPFIRE_URL}${avatarPath}`, { headers: { cookie: await adminCookie() } })
  }
  if (res.status !== 200) throw new Error(`campfire avatar fetch failed (${res.status})`)
  const entry = {
    contentType: res.headers["content-type"] || "application/octet-stream",
    body: res.body,
    expiresAt: Date.now() + 30 * 60 * 1000
  }
  avatarCache.set(avatarPath, entry)
  return entry
}

function parseAttachment(block) {
  const shareFile = block.match(WEB_SHARE_FILE_RE)
  const blobUrl = campfireAssetUrl(shareFile ? shareFile[1] : "")
  const filenameMatch = block.match(WEB_SHARE_FILENAME_RE)
  const typeMatch = block.match(WEB_SHARE_TYPE_RE)
  const filename = filenameMatch ? decodeHtml(filenameMatch[1]) : ""
  const contentType = typeMatch ? decodeHtml(typeMatch[1]) : ""

  const audioMatch = block.match(AUDIO_SRC_RE)
  if (audioMatch) {
    const url = campfireAssetUrl(audioMatch[1]) || blobUrl
    if (url) return { kind: "audio", url, filename, contentType }
  }

  const videoMatch = block.match(VIDEO_SRC_RE)
  if (videoMatch) {
    const url = campfireAssetUrl(videoMatch[1]) || blobUrl
    if (url) {
      const attachment = { kind: "video", url, filename, contentType }
      const posterMatch = block.match(VIDEO_POSTER_RE)
      const poster = posterMatch ? campfireAssetUrl(posterMatch[1]) : ""
      if (poster) attachment.poster = poster
      return attachment
    }
  }

  let imageUrl = ""
  for (const tagHtml of block.match(IMG_TAG_RE) || []) {
    if (IMG_ATTACHMENT_CLASS_RE.test(tagHtml)) {
      const srcMatch = tagHtml.match(SRC_ATTR_RE)
      if (srcMatch && !imageUrl) imageUrl = campfireAssetUrl(srcMatch[1])
    }
  }
  if (imageUrl) {
    const attachment = { kind: "image", url: imageUrl, filename, contentType }
    if (blobUrl && blobUrl !== imageUrl) attachment.fullUrl = blobUrl
    return attachment
  }

  if (blobUrl) return { kind: "file", url: blobUrl, filename, contentType }
  return null
}

function messageBlock(html, messageId) {
  const marker = `id="message_${messageId}"`
  const start = html.indexOf(marker)
  if (start === -1) return ""
  const next = html.indexOf('id="message_', start + marker.length)
  return next === -1 ? html.slice(start) : html.slice(start, next)
}

async function fetchRoomHtml(visitor) {
  const res = await campfireRequest(
    `${CAMPFIRE_URL}/rooms/${visitor.roomId}/${visitor.botKey}/messages.html`,
    { timeout: 4000 }
  )
  return res.status === 200 ? res.body.toString("utf8") : ""
}

async function fetchRoomMessagesJson(visitor) {
  const res = await campfireRequest(
    `${CAMPFIRE_URL}/rooms/${visitor.roomId}/${visitor.botKey}/messages.json`,
    { timeout: 4000 }
  )
  if (res.status !== 200) return []
  try {
    const parsed = JSON.parse(res.body.toString("utf8"))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function lookupMessageExtras(visitor, messageId) {
  const html = await fetchRoomHtml(visitor)
  if (!html) return { attachment: null, avatar: "" }
  const block = messageBlock(html, messageId)
  if (!block) return { attachment: null, avatar: "" }
  return { attachment: parseAttachment(block), avatar: parseAvatar(block) }
}

async function backfillVisitor(visitor) {
  if (!visitor.roomId || !visitor.botKey) return
  const agentMessages = visitor.messages.filter((message) => message.role === "agent" && AGENT_MESSAGE_ID_RE.test(message.id))
  const pendingDetails = agentMessages.filter((message) => !message.avatar)
  const pendingHtml = agentMessages.filter((message) => typeof message.html !== "string")
  if (!pendingDetails.length && !pendingHtml.length) return
  let changed = false

  if (pendingDetails.length) {
    const html = await fetchRoomHtml(visitor)
    if (html) {
      for (const message of pendingDetails) {
        const block = messageBlock(html, message.id.slice(2))
        if (block) {
          const avatar = parseAvatar(block)
          if (avatar) {
            message.avatar = avatar
            changed = true
          }
          if (!message.attachment) {
            const attachment = parseAttachment(block)
            if (attachment) {
              message.attachment = attachment
              if (!attachment.filename || message.body === attachment.filename) message.body = ""
              changed = true
            }
          }
        }
      }
    }
  }

  if (pendingHtml.length) {
    const remoteMessages = await fetchRoomMessagesJson(visitor)
    const byId = new Map(remoteMessages.map((remote) => [ String(remote.id), remote ]))
    for (const message of pendingHtml) {
      const remote = byId.get(message.id.slice(2))
      if (remote) {
        message.html = remote.body && typeof remote.body.html === "string" ? remote.body.html : ""
        changed = true
      }
    }
  }

  if (changed) {
    saveState()
    console.log(`campfire-support-widget: backfilled message details for visitor ${visitor.token.slice(0, 8)}`)
  }
}

/** Enrich agent messages stored before attachment support existed. */
async function backfillAttachments() {
  for (const visitor of Object.values(state.visitors)) {
    try {
      await backfillVisitor(visitor)
    } catch (err) {
      console.warn(`attachment backfill failed for visitor ${visitor.token.slice(0, 8)}:`, err.message)
    }
  }
}

function adminAuthorized(req, url) {
  if (!ADMIN_TOKEN) return false
  const header = req.headers.authorization || ""
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : ""
  return sameToken(bearer, ADMIN_TOKEN) || sameToken(url.searchParams.get("token") || "", ADMIN_TOKEN)
}

async function handleAdmin(req, res, url) {
  const { pathname } = url
  if (!adminAuthorized(req, url)) {
    sendJson(res, 403, { error: "admin token required" })
    return
  }

  if (pathname === "/admin/visitors" && req.method === "GET") {
    const visitors = Object.values(state.visitors).map((visitor) => ({
      token: visitor.token,
      chatId: chatIdFor(visitor),
      name: visitor.name || "",
      ip: visitor.ip,
      ips: Array.isArray(visitor.ips) ? visitor.ips : [ visitor.ip ],
      language: visitor.language || "",
      timezone: visitor.timezone || "",
      browser: describeBrowser(visitor.userAgent),
      userAgent: visitor.userAgent || "",
      page: visitor.page || "",
      referrer: visitor.referrer || "",
      botId: visitor.botId || null,
      botName: visitor.botName || null,
      roomId: visitor.roomId || null,
      banned: isVisitorBanned(visitor),
      createdAt: visitor.createdAt,
      lastSeenAt: visitor.lastSeenAt,
      messages: visitor.messages.length
    }))
    sendJson(res, 200, { visitors })
    return
  }

  if (pathname === "/admin/bans" && req.method === "GET") {
    sendJson(res, 200, { bans: Object.values(state.bans) })
    return
  }

  if (pathname === "/admin/bans" && req.method === "POST") {
    const raw = await readBody(req, 8 * 1024)
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      sendJson(res, 400, { error: "invalid json" })
      return
    }
    const ip = normalizeIp(payload.ip)
    if (!ip) {
      sendJson(res, 422, { error: "valid ip required" })
      return
    }
    const ban = { ip, reason: String(payload.reason || "").trim().slice(0, 200), at: Date.now() }
    state.bans[ip] = ban
    saveState()
    for (const visitor of Object.values(state.visitors)) {
      const ips = Array.isArray(visitor.ips) && visitor.ips.length ? visitor.ips : [ visitor.ip ]
      if (ips.includes(ip)) disconnectVisitor(visitor.token)
    }
    console.log(`campfire-support-widget: banned ${ip}${ban.reason ? ` (${ban.reason})` : ""}`)
    sendJson(res, 201, ban)
    return
  }

  if (pathname.startsWith("/admin/bans/") && req.method === "DELETE") {
    const ip = normalizeIp(decodeURIComponent(pathname.slice("/admin/bans/".length)))
    if (!ip || !state.bans[ip]) {
      sendJson(res, 404, { error: "ban not found" })
      return
    }
    delete state.bans[ip]
    saveState()
    console.log(`campfire-support-widget: unbanned ${ip}`)
    sendEmpty(res, 204)
    return
  }

  sendJson(res, 404, { error: "not found" })
}

// --- API server -------------------------------------------------------------

const apiServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost")
  const { pathname } = url

  try {
    if (req.method === "OPTIONS" && pathname.startsWith("/api/")) {
      res.writeHead(204, corsHeaders(req))
      res.end()
      return
    }

    if (pathname === "/up") {
      sendJson(res, 200, { ok: true })
      return
    }
    if (pathname === "/widget.js") {
      sendFile(res, path.join(PUBLIC_DIR, "widget.js"), "text/javascript")
      return
    }
    if (pathname === "/index.css") {
      sendFile(res, path.join(PUBLIC_DIR, "index.css"), "text/css")
      return
    }

    if (pathname.startsWith("/admin/")) {
      await handleAdmin(req, res, url)
      return
    }

    if (pathname === "/api/messages" && req.method === "GET") {
      const ip = clientIp(req)
      if (isBannedIp(ip)) {
        sendJson(res, 403, { error: "Chat is unavailable from this network." }, corsHeaders(req))
        return
      }
      const visitor = visitorOrCreate(req, url, ip)
      if (isVisitorBanned(visitor)) {
        sendJson(res, 403, { error: "Chat is unavailable from this network." }, corsHeaders(req))
        return
      }
      if (applyVisitorMeta(visitor, req, null)) saveState()
      sendJson(res, 200, {
        token: visitor.token,
        chatId: chatIdFor(visitor),
        name: visitor.name || "",
        supportEmail: SUPPORT_EMAIL,
        messages: visitor.messages
      }, corsHeaders(req))
      return
    }

    if (pathname === "/api/attachment" && req.method === "GET") {
      const assetPath = normalizeAssetPath(url.searchParams.get("path"))
      if (!assetPath) {
        sendEmpty(res, 404)
        return
      }
      try {
        const asset = await fetchCampfireAsset(assetPath)
        res.writeHead(200, {
          "content-type": asset.contentType,
          "content-length": asset.body.length,
          "cache-control": "private, max-age=1800",
          ...corsHeaders(req)
        })
        res.end(asset.body)
      } catch (err) {
        console.warn("attachment fetch failed:", err.message)
        sendEmpty(res, 404)
      }
      return
    }

    if (pathname === "/api/avatar" && req.method === "GET") {
      const avatarPath = normalizeAvatarPath(url.searchParams.get("path"))
      if (!avatarPath) {
        sendEmpty(res, 404)
        return
      }
      try {
        const avatar = await fetchCampfireAvatar(avatarPath)
        res.writeHead(200, {
          "content-type": avatar.contentType,
          "content-length": avatar.body.length,
          "cache-control": "public, max-age=1800",
          ...corsHeaders(req)
        })
        res.end(avatar.body)
      } catch (err) {
        console.warn("avatar fetch failed:", err.message)
        sendEmpty(res, 404)
      }
      return
    }

    if (pathname === "/api/name" && req.method === "POST") {
      const ip = clientIp(req)
      if (isBannedIp(ip)) {
        sendJson(res, 403, { error: "Chat is unavailable from this network." }, corsHeaders(req))
        return
      }
      const raw = await readBody(req, 8 * 1024)
      let payload
      try {
        payload = JSON.parse(raw)
      } catch {
        sendJson(res, 400, { error: "Something went wrong. Please try again." }, corsHeaders(req))
        return
      }
      const visitor = getVisitor(visitorToken(req, url))
      if (!visitor) {
        sendJson(res, 404, { error: "Chat session expired. Please reload the page." }, corsHeaders(req))
        return
      }
      touchVisitor(visitor, ip)
      if (isVisitorBanned(visitor)) {
        sendJson(res, 403, { error: "Chat is unavailable from this network." }, corsHeaders(req))
        return
      }
      if (applyVisitorMeta(visitor, req, payload)) saveState()
      if (visitor.name) {
        sendJson(res, 409, { error: "name already set", name: visitor.name }, corsHeaders(req))
        return
      }
      const name = cleanName(payload.name)
      if (!name) {
        sendJson(res, 422, { error: "name required" }, corsHeaders(req))
        return
      }
      visitor.name = name
      saveState()
      if (visitor.botId && visitor.botKey) {
        try {
          await renameBot(visitor)
        } catch (err) {
          console.warn(`bot rename failed for visitor ${visitor.token.slice(0, 8)}:`, err.message)
        }
      }
      sendJson(res, 200, { name: visitor.name }, corsHeaders(req))
      return
    }

    if (pathname === "/api/events" && req.method === "GET") {
      const ip = clientIp(req)
      const visitor = getVisitor(visitorToken(req, url))
      if (!visitor || isBannedIp(ip) || isVisitorBanned(visitor)) {
        sendEmpty(res, 403)
        return
      }
      touchVisitor(visitor, ip)
      res.writeHead(200, { "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "connection": "keep-alive",
        "x-accel-buffering": "no",
        ...corsHeaders(req) })
      res.write("event: ready\ndata: {}\n\n")
      let clients = clientsByVisitor.get(visitor.token)
      if (!clients) {
        clients = new Set()
        clientsByVisitor.set(visitor.token, clients)
      }
      clients.add(res)
      const keepalive = setInterval(() => res.write(": keepalive\n\n"), 20000)
      req.on("close", () => {
        clearInterval(keepalive)
        clients.delete(res)
        if (!clients.size) clientsByVisitor.delete(visitor.token)
      })
      return
    }

    if (pathname === "/api/messages" && req.method === "POST") {
      const ip = clientIp(req)
      if (isBannedIp(ip)) {
        sendJson(res, 403, { error: "Chat is unavailable from this network." }, corsHeaders(req))
        return
      }
      const raw = await readBody(req, MAX_BODY * 8)
      let payload
      try {
        payload = JSON.parse(raw)
      } catch {
        sendJson(res, 400, { error: "Something went wrong. Please try again." }, corsHeaders(req))
        return
      }
      const text = typeof payload.body === "string" ? payload.body.trim() : ""
      if (!text) {
        sendJson(res, 422, { error: "Message text is required." }, corsHeaders(req))
        return
      }
      if (text.length > MAX_BODY) {
        sendJson(res, 422, { error: "Your message is too long." }, corsHeaders(req))
        return
      }

      const visitor = visitorOrCreate(req, url, ip)
      if (isVisitorBanned(visitor)) {
        sendJson(res, 403, { error: "Chat is unavailable from this network." }, corsHeaders(req))
        return
      }
      if (applyVisitorMeta(visitor, req, payload)) saveState()
      if (!visitor.name && !visitor.roomId && typeof payload.name === "string") {
        const name = cleanName(payload.name)
        if (name) {
          visitor.name = name
          saveState()
        }
      }
      try {
        await ensureConversation(visitor)
        await postToCampfire(visitor, text)
      } catch (err) {
        console.error(`campfire-support-widget: send failed for ${chatIdFor(visitor)}:`, err.message)
        sendJson(res, 502, {
          error: `We couldn't get your message just now. Try again real quick - But if it keeps happening, email support with your current Chat ID: (${chatIdFor(visitor)}) so we can look into it further. Thanks.`
        }, corsHeaders(req))
        return
      }
      const message = {
        id: `v-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
        role: "visitor",
        author: "You",
        body: text,
        at: Date.now()
      }
      appendMessage(visitor, message)
      sendJson(res, 201, message, corsHeaders(req))
      return
    }

    // Campfire bot webhook: an agent posted in a visitor's direct room. Answer
    // 200 with an empty body so the bot doesn't post an automatic reply.
    if (pathname === "/webhook" && req.method === "POST") {
      if (WEBHOOK_TOKEN && !sameToken(url.searchParams.get("token") || "", WEBHOOK_TOKEN)) {
        sendEmpty(res, 403)
        return
      }
      const raw = await readBody(req, 64 * 1024)
      let payload
      try {
        payload = JSON.parse(raw)
      } catch {
        sendEmpty(res, 400)
        return
      }

      const roomId = payload.room && payload.room.id != null ? Number(payload.room.id) : null
      const visitor = Object.values(state.visitors).find((candidate) => candidate.roomId === roomId)
      if (!visitor) {
        sendEmpty(res, 200)
        return
      }

      const creatorId = payload.user && payload.user.id != null ? String(payload.user.id) : ""
      if (creatorId && creatorId === String(visitor.botId)) {
        sendEmpty(res, 200)
        return
      }

      const messageId = payload.message && payload.message.id != null ? `c-${payload.message.id}` : `c-${Date.now()}`
      const body = payload.message && payload.message.body
        ? (payload.message.body.plain || stripTags(payload.message.body.html))
        : ""
      const message = {
        id: messageId,
        role: "agent",
        author: (payload.user && payload.user.name) || "Support",
        body,
        at: Date.now()
      }
      const rawHtml = payload.message && payload.message.body && typeof payload.message.body.html === "string"
        ? payload.message.body.html
        : ""
      if (rawHtml.trim()) message.html = rawHtml

      if (payload.message && payload.message.id != null) {
        try {
          const { attachment, avatar } = await lookupMessageExtras(visitor, payload.message.id)
          if (avatar) message.avatar = avatar
          if (attachment) {
            message.attachment = attachment
            if (!attachment.filename || message.body === attachment.filename) message.body = ""
          }
        } catch (err) {
          console.warn(`message lookup failed for message ${payload.message.id}:`, err.message)
        }
      }

      if (message.body || message.attachment) appendMessage(visitor, message)
      sendEmpty(res, 200)
      return
    }

    if (pathname === "/") {
      // Convenience for people opening the API port directly.
      sendFile(res, path.join(PUBLIC_DIR, "index.html"), "text/html")
      return
    }

    res.writeHead(404, { "content-type": "text/plain" })
    res.end("Not found")
  } catch (err) {
    console.error(`${req.method} ${pathname} failed:`, err.message)
    if (!res.headersSent) {
      if (err.status === 413) {
        sendJson(res, 413, { error: "Your message is too long." }, corsHeaders(req))
      } else {
        sendJson(res, 502, { error: "Something went wrong. Please try again in a moment." }, corsHeaders(req))
      }
    } else {
      res.end()
    }
  }
})

// --- demo site server -------------------------------------------------------

const siteServer = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost")
  if (url.pathname === "/" || url.pathname === "/index.html") {
    sendFile(res, path.join(PUBLIC_DIR, "index.html"), "text/html")
    return
  }
  if (url.pathname === "/index.css") {
    sendFile(res, path.join(PUBLIC_DIR, "index.css"), "text/css")
    return
  }
  res.writeHead(404, { "content-type": "text/plain" })
  res.end("Not found")
})

apiServer.listen(API_PORT, () => {
  console.log(`campfire-support-widget: api + widget on :${API_PORT}`)
})

siteServer.listen(SITE_PORT, () => {
  console.log(`campfire-support-widget: demo site on :${SITE_PORT}`)
})

migrateAttachmentUrls()
backfillAttachments().catch((err) => console.warn("attachment backfill failed:", err.message))

process.on("uncaughtException", (err) => {
  console.error("campfire-support-widget: uncaught:", err)
})
