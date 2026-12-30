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
const GHOST_ADMIN_API_KEY = process.env.GHOST_ADMIN_API_KEY || ""
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const TRUST_PROXY = Math.max(0, parseInt(process.env.TRUST_PROXY || "0", 10) || 0)
const PROXY_HOST = process.env.ONCE_PROXY_HOST || "once-proxy"
const PROXY_PORT = +process.env.ONCE_PROXY_PORT || 80
const API_PORT = +process.env.API_PORT || 4321
const SITE_PORT = +process.env.SITE_PORT || 4322
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.join(__dirname, "public")
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
const CONFIG_FILE = process.env.CONFIG_FILE || path.join(__dirname, "config.yml")
const STATE_FILE = path.join(DATA_DIR, "state.json")
const MAX_BODY = 2000
const HISTORY_LIMIT = 200
const SITE_ORIGINS = (process.env.SITE_ORIGINS || `http://localhost:${SITE_PORT},http://127.0.0.1:${SITE_PORT}`)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)

const SESSION_PATH_RE = /\/session/
const LIST_ITEM_RE = /<li\b/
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
const MESSAGE_LOCATION_RE = /\/messages\/(\d+)/
const LINK_NEXT_RE = /<([^>]+)>;\s*rel="next"/
const USER_ACCOUNT_RE = /\/account\/users\/(\d+)/
const USER_NAME_RE = /<strong>([^<]+)<\/strong>/
const USER_LIST_MARKER = 'id="account_users"'
const TURBO_FRAME_END = "</turbo-frame>"
const CURRENT_USER_LINK = "/users/me/profile"
const MAX_SYNC_PAGES = 10
const LINE_BREAK_RE = /\r?\n/
const YAML_KEY_RE = /^[A-Za-z0-9_-]+$/
const YAML_ESCAPE_RE = /\\(["\\])/g
const YAML_TRAILING_NEWLINES_RE = /\n*$/

const FILE_CONFIG = loadConfigFile(CONFIG_FILE)
const SUPPORT_EMAIL_FALLBACK = normalizeEmail(process.env.SUPPORT_EMAIL)
const WIDGET_DEFAULTS = {
  title: "Support",
  subtitle: "We usually reply in a few minutes",
  launcher: "Chat with us",
  greeting: "Send us a message and we'll get back to you here."
}
const SUPPORT_MODE_DEFAULT = "direct"
const POLL_INTERVAL_DEFAULT = 3000
const POLL_INTERVAL_MIN = 1000
const POLL_INTERVAL_MAX = 60000
const MAX_SUPPORT_MEMBERS = 100
const GHOST_AUTH_DEFAULT = "off"
const GHOST_SESSION_TTL = 12 * 60 * 60 * 1000
const GHOST_JWKS_TTL = 10 * 60 * 1000
const GHOST_MEMBER_TTL = 5 * 60 * 1000
const GHOST_PAID_STATUSES = new Set([ "paid", "comped" ])
const TRAILING_SLASHES_RE = /\/+$/
const SETTINGS = settingsFrom(FILE_CONFIG)

const hasAdminLogin = Boolean(CAMPFIRE_ADMIN_EMAIL && CAMPFIRE_ADMIN_PASSWORD)
if (!CAMPFIRE_ADMIN_COOKIE && !hasAdminLogin) {
  console.error("campfire-support-widget: set CAMPFIRE_ADMIN_EMAIL and CAMPFIRE_ADMIN_PASSWORD (or CAMPFIRE_ADMIN_COOKIE)")
  process.exit(1)
}
if (process.env.SUPPORT_MODE || process.env.SUPPORT_MEMBERS || process.env.POLL_INTERVAL_MS) {
  console.warn("campfire-support-widget: SUPPORT_MODE/SUPPORT_MEMBERS/POLL_INTERVAL_MS are ignored; set support_mode/support_members/poll_interval_ms in config.yml or /admin/settings")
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
const syncing = new Map()
const pollErrors = new Map()
const avatarCache = new Map()
const attachmentCache = new Map()
let polling = false
let pollTimer = null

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

// --- Ghost member login -----------------------------------------------------
//
// Members sign in on their Ghost site; the widget reads the short-lived member
// session token from /members/api/session (same origin) and exchanges it here.
// The token is an RS512 JWT signed by Ghost, verifiable against the site's
// published JWKS. The Ghost Admin API key resolves the member's name, email,
// and paid status.

let ghostJwksCache = { url: "", keys: [], at: 0 }
const ghostMemberCache = new Map()

function resetGhostCaches() {
  ghostJwksCache = { url: "", keys: [], at: 0 }
  ghostMemberCache.clear()
}

function ghostConfigured() {
  return Boolean(SETTINGS.ghostUrl && GHOST_ADMIN_API_KEY)
}

function ghostRequest(urlStr, { method = "GET", headers = {}, timeout = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = new URL(urlStr)
    } catch {
      reject(new Error("bad ghost url"))
      return
    }
    const isLocal = url.hostname === "localhost" || url.hostname.endsWith(".localhost")
    const defaultPort = url.protocol === "https:" ? 443 : 80
    const opts = {
      host: isLocal ? PROXY_HOST : url.hostname,
      port: isLocal ? PROXY_PORT : Number(url.port) || defaultPort,
      method,
      path: url.pathname + url.search,
      headers: { host: url.host, ...headers }
    }
    const lib = !isLocal && url.protocol === "https:" ? https : http
    const req = lib.request(opts, (res) => {
      const chunks = []
      res.on("data", (chunk) => chunks.push(chunk))
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on("error", reject)
    })
    req.setTimeout(timeout, () => req.destroy(new Error("ghost request timed out")))
    req.on("error", reject)
    req.end()
  })
}

function parseJsonBuffer(buffer) {
  try {
    return JSON.parse(buffer.toString("utf8"))
  } catch {
    return null
  }
}

function verifyGhostRsaSignature(jwk, signingInput, signature) {
  try {
    const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" })
    return crypto.verify(
      "sha512",
      Buffer.from(signingInput),
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(signature, "base64url")
    )
  } catch {
    return false
  }
}

async function fetchGhostJwks(force = false) {
  if (!SETTINGS.ghostUrl) throw Object.assign(new Error("Ghost URL is not configured"), { status: 503 })
  if (!force && ghostJwksCache.url === SETTINGS.ghostUrl && ghostJwksCache.keys.length && Date.now() - ghostJwksCache.at < GHOST_JWKS_TTL) {
    return ghostJwksCache.keys
  }
  const res = await ghostRequest(`${SETTINGS.ghostUrl}/members/.well-known/jwks.json`)
  if (res.status !== 200) throw Object.assign(new Error(`ghost jwks fetch failed (${res.status})`), { status: 502 })
  const data = parseJsonBuffer(res.body)
  const keys = data && Array.isArray(data.keys) ? data.keys : []
  ghostJwksCache = { url: SETTINGS.ghostUrl, keys, at: Date.now() }
  return keys
}

async function verifyGhostMemberToken(token) {
  const bad = (message = "invalid member token") => Object.assign(new Error(message), { status: 401 })
  const parts = String(token || "").split(".")
  if (parts.length !== 3) throw bad()
  let header
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"))
  } catch {
    throw bad()
  }
  if (!header || header.alg !== "RS512" || !header.kid) throw bad()

  let keys = await fetchGhostJwks(false)
  let jwk = keys.find((key) => key.kid === header.kid)
  if (!jwk) {
    keys = await fetchGhostJwks(true)
    jwk = keys.find((key) => key.kid === header.kid)
  }
  if (!jwk) throw bad()
  if (!verifyGhostRsaSignature(jwk, `${parts[0]}.${parts[1]}`, parts[2])) throw bad()

  let claims
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
  } catch {
    throw bad()
  }
  const now = Math.floor(Date.now() / 1000)
  if (typeof claims.exp !== "number" || claims.exp < now) throw bad()
  if (typeof claims.nbf === "number" && claims.nbf > now + 60) throw bad()
  const expected = `${SETTINGS.ghostUrl}/members/api`
  const strip = (value) => String(value || "").replace(TRAILING_SLASHES_RE, "")
  if (strip(claims.iss) !== expected || strip(claims.aud) !== expected) throw bad()
  if (claims.scope && !String(claims.scope).includes("members:identity")) throw bad()
  const email = typeof claims.sub === "string" ? normalizeEmail(claims.sub) : ""
  if (!email) throw bad()
  return { email }
}

function ghostAdminJwt() {
  const [ id, secret ] = GHOST_ADMIN_API_KEY.split(":")
  if (!id || !secret) throw Object.assign(new Error("GHOST_ADMIN_API_KEY is not configured"), { status: 503 })
  const now = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT", kid: id })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ iss: id, iat: now, exp: now + 300, aud: "/ghost/api/admin/" })).toString("base64url")
  const signature = crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(`${header}.${payload}`).digest("base64url")
  return `${header}.${payload}.${signature}`
}

async function lookupGhostMember(email) {
  const key = `${SETTINGS.ghostUrl}|${email.toLowerCase()}`
  const hit = ghostMemberCache.get(key)
  if (hit && Date.now() - hit.at < GHOST_MEMBER_TTL) return hit.member

  const filter = encodeURIComponent(`email:'${email}'`)
  const res = await ghostRequest(
    `${SETTINGS.ghostUrl}/ghost/api/admin/members/?filter=${filter}&limit=1`,
    { headers: { authorization: `Ghost ${ghostAdminJwt()}` } }
  )
  if (res.status !== 200) throw Object.assign(new Error(`ghost member lookup failed (${res.status})`), { status: 502 })
  const data = parseJsonBuffer(res.body)
  const member = data && Array.isArray(data.members) ? data.members[0] : null
  if (!member || String(member.email || "").toLowerCase() !== email.toLowerCase()) {
    throw Object.assign(new Error("no such member"), { status: 403 })
  }
  const resolved = {
    id: String(member.id || ""),
    email: normalizeEmail(member.email) || email,
    name: cleanName(member.name || "") || email.split("@")[0],
    status: String(member.status || "free").toLowerCase(),
    tiers: Array.isArray(member.tiers) ? member.tiers.map((tier) => String(tier.name || "")).filter(Boolean) : []
  }
  ghostMemberCache.set(key, { member: resolved, at: Date.now() })
  return resolved
}

function applyVisitorGhost(visitor, member) {
  visitor.ghostMemberId = member.id
  visitor.ghostEmail = member.email
  visitor.ghostName = member.name
  visitor.ghostStatus = member.status
  visitor.ghostCheckedAt = Date.now()
  const ghostName = cleanName(member.name) || member.email.split("@")[0]
  if (ghostName) visitor.name = ghostName
  visitor.email = member.email
}

function chatConfigPayload() {
  return { widget: SETTINGS.widget, supportEmail: SETTINGS.supportEmail }
}

/** Returns null when the visitor may chat, otherwise an HTTP error payload. */
function visitorGhostGate(visitor) {
  const mode = SETTINGS.ghostAuth
  if (mode === "off" || mode === "optional") return null
  if (!ghostConfigured()) return { status: 503, error: "Ghost login is not configured.", code: "ghost_not_configured" }
  const fresh = Boolean(visitor && visitor.ghostMemberId) && Number.isFinite(visitor.ghostCheckedAt) && Date.now() - visitor.ghostCheckedAt < GHOST_SESSION_TTL
  if (!fresh) return { status: 401, error: "Sign in with your Ghost account to chat.", code: "ghost_login_required" }
  if (mode === "paid" && !GHOST_PAID_STATUSES.has(String(visitor.ghostStatus || "").toLowerCase())) {
    return { status: 403, error: "This chat is for paid members.", code: "ghost_paid_required" }
  }
  return null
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

async function adminGet(pathname, retry = true) {
  const cookie = await adminCookie()
  const res = await campfireRequest(`${CAMPFIRE_URL}${pathname}`, { headers: { cookie } })
  const sentBackToLogin = res.status === 302 && SESSION_PATH_RE.test(res.location)
  if (retry && (res.status === 401 || res.status === 403 || sentBackToLogin)) {
    resetAdminSession()
    return adminGet(pathname, false)
  }
  return res
}

function encodeForm(form) {
  const params = new URLSearchParams()
  for (const [ key, value ] of Object.entries(form)) {
    for (const entry of Array.isArray(value) ? value : [ value ]) params.append(key, String(entry))
  }
  return params.toString()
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
    body: encodeForm(form)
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
  const block = html.split(LIST_ITEM_RE).slice(1).find((part) => part.includes(`<strong>${escapeHtml(name)}</strong>`))
  if (!block) return null
  const idMatch = block.match(BOT_EDIT_RE)
  const keyMatch = block.match(BOT_BEARER_RE) || block.match(ROOM_BOT_KEY_RE)
  if (!idMatch || !keyMatch) {
    throw new Error("could not read the bot key from Campfire's Bots page (the bot needs an open room)")
  }
  return { id: Number(idMatch[1]), key: keyMatch[1] }
}

let supportUsersCache = null

/** Campfire's admin pages list active human users with their ids but never
 *  their email addresses, so support members are matched by display name or
 *  numeric id. */
function parseAccountUsers(html) {
  const source = String(html || "")
  const marker = source.indexOf(USER_LIST_MARKER)
  let section = source
  if (marker !== -1) {
    const end = source.indexOf(TURBO_FRAME_END, marker)
    section = source.slice(marker, end === -1 ? undefined : end)
  }
  const users = []
  for (const block of section.split(LIST_ITEM_RE).slice(1)) {
    const idMatch = block.match(USER_ACCOUNT_RE)
    const nameMatch = block.match(USER_NAME_RE)
    if (idMatch && nameMatch) {
      const id = Number(idMatch[1])
      if (!users.some((user) => user.id === id)) {
        users.push({
          id,
          name: decodeHtml(nameMatch[1]).trim(),
          current: block.includes(CURRENT_USER_LINK)
        })
      }
    }
  }
  return users
}

async function campfireUsers() {
  if (supportUsersCache && supportUsersCache.expiresAt > Date.now()) return supportUsersCache.users
  const res = await adminGet("/account/edit")
  if (res.status !== 200) throw new Error(`campfire account users page failed (${res.status})`)
  const users = parseAccountUsers(res.body.toString("utf8"))
  supportUsersCache = { users, expiresAt: Date.now() + 5 * 60 * 1000 }
  return users
}

/** Resolve support_members (Campfire display names or numeric ids) to user
 *  ids. An empty list falls back to the signed-in administrator. */
async function resolveSupportMembers() {
  const users = await campfireUsers()
  if (!SETTINGS.supportMembers.length) {
    const admin = users.find((user) => user.current)
    if (!admin) throw new Error("could not resolve the signed-in Campfire account for support_members")
    return [ admin.id ]
  }
  const ids = []
  for (const entry of SETTINGS.supportMembers) {
    let match
    if (DIGITS_RE.test(entry)) {
      match = users.find((user) => String(user.id) === entry)
    } else {
      const wanted = entry.toLowerCase()
      const matches = users.filter((user) => user.name.toLowerCase() === wanted)
      if (matches.length > 1) throw new Error(`support member "${entry}" is ambiguous in Campfire`)
      const [ firstMatch ] = matches
      match = firstMatch
    }
    if (!match) throw new Error(`support member "${entry}" not found in Campfire`)
    if (!ids.includes(match.id)) ids.push(match.id)
  }
  return ids
}

// --- operator config (config.yml) ------------------------------------------
//
// Flat `key: value` YAML with `#` comments, read once at startup. Kept to
// simple scalars so the bridge needs no YAML dependency; unknown keys are
// ignored and malformed lines are logged and skipped.

function parseConfigValue(raw) {
  let text = String(raw || "").trim()
  let quote = ""
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote) {
      if (char === "\\" && quote === '"') index += 1
      else if (char === quote) quote = ""
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === "#" && (index === 0 || text[index - 1] === " " || text[index - 1] === "\t")) {
      text = text.slice(0, index).trim()
      break
    }
  }
  if (text.length >= 2) {
    const first = text[0]
    const last = text.at(-1)
    if (first === '"' && last === '"') return text.slice(1, -1).replace(YAML_ESCAPE_RE, "$1")
    if (first === "'" && last === "'") return text.slice(1, -1).replaceAll("''", "'")
  }
  return text
}

function loadConfigFile(file) {
  let source
  try {
    source = fs.readFileSync(file, "utf8")
  } catch (err) {
    if (err.code !== "ENOENT") console.warn(`campfire-support-widget: could not read config ${file}: ${err.message}`)
    return {}
  }
  const values = {}
  const lines = source.split(LINE_BREAK_RE)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim()
    if (line && !line.startsWith("#")) {
      const colon = line.indexOf(":")
      const key = colon > 0 ? line.slice(0, colon).trim().toLowerCase() : ""
      if (key && YAML_KEY_RE.test(key)) {
        values[key] = parseConfigValue(line.slice(colon + 1))
      } else {
        console.warn(`campfire-support-widget: ${file}:${index + 1}: expected "key: value", ignoring`)
      }
    }
  }
  return values
}

function cleanConfigText(value, max) {
  const printable = [ ...String(value || "") ]
    .filter((char) => {
      const code = char.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join("")
  return printable.replace(SPACE_RUN_RE, " ").trim().slice(0, max)
}

function widgetCopyFrom(source) {
  return {
    title: cleanConfigText(source.title, 60) || WIDGET_DEFAULTS.title,
    subtitle: cleanConfigText(source.subtitle, 120) || WIDGET_DEFAULTS.subtitle,
    launcher: cleanConfigText(source.launcher, 40) || WIDGET_DEFAULTS.launcher,
    greeting: cleanConfigText(source.greeting, 200) || WIDGET_DEFAULTS.greeting
  }
}

function normalizeSupportMode(value) {
  const mode = String(value || "").trim().toLowerCase()
  return mode === "direct" || mode === "rooms" ? mode : ""
}

function parseSupportMembers(value) {
  const raw = Array.isArray(value) ? value.join(",") : String(value || "")
  const members = []
  for (const entry of raw.split(",")) {
    const member = cleanConfigText(entry, 80)
    if (member && !members.includes(member)) members.push(member)
    if (members.length >= MAX_SUPPORT_MEMBERS) break
  }
  return members
}

function normalizePollInterval(value) {
  const text = String(value ?? "").trim()
  if (!DIGITS_RE.test(text)) return 0
  const interval = Number(text)
  return interval >= POLL_INTERVAL_MIN && interval <= POLL_INTERVAL_MAX ? interval : 0
}

function normalizeGhostAuth(value) {
  const mode = String(value || "").trim().toLowerCase()
  return mode === "off" || mode === "optional" || mode === "required" || mode === "paid" ? mode : ""
}

function normalizeGhostUrl(value) {
  const raw = String(value || "").trim()
  if (!raw) return ""
  try {
    const url = new URL(raw)
    if (url.protocol !== "http:" && url.protocol !== "https:") return ""
    return `${url.origin}${url.pathname.replace(TRAILING_SLASHES_RE, "")}`
  } catch {
    return ""
  }
}

function settingsFrom(source) {
  return {
    widget: widgetCopyFrom(source),
    supportEmail: normalizeEmail(source.support_email) || SUPPORT_EMAIL_FALLBACK,
    supportMode: normalizeSupportMode(source.support_mode) || SUPPORT_MODE_DEFAULT,
    supportMembers: parseSupportMembers(source.support_members),
    pollIntervalMs: normalizePollInterval(source.poll_interval_ms) || POLL_INTERVAL_DEFAULT,
    ghostAuth: normalizeGhostAuth(source.ghost_auth) || GHOST_AUTH_DEFAULT,
    ghostUrl: normalizeGhostUrl(source.ghost_url)
  }
}

function settingsPayload() {
  return {
    title: SETTINGS.widget.title,
    subtitle: SETTINGS.widget.subtitle,
    launcher: SETTINGS.widget.launcher,
    greeting: SETTINGS.widget.greeting,
    support_email: SETTINGS.supportEmail,
    support_mode: SETTINGS.supportMode,
    support_members: SETTINGS.supportMembers.join(", "),
    poll_interval_ms: SETTINGS.pollIntervalMs,
    ghost_auth: SETTINGS.ghostAuth,
    ghost_url: SETTINGS.ghostUrl,
    ghost_admin_key_configured: Boolean(GHOST_ADMIN_API_KEY)
  }
}

function yamlScalar(value) {
  const text = String(value ?? "")
  if (!text) return '""'
  const plain = text === text.trim() && !text.includes("#") && !text.includes(":") && !text.startsWith('"') && !text.startsWith("'")
  if (plain) return text
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

/** Update managed keys in place, preserving comments and unknown lines. */
function saveConfigValues(file, updates) {
  let lines = []
  try {
    lines = fs.readFileSync(file, "utf8").split(LINE_BREAK_RE)
  } catch (err) {
    if (err.code !== "ENOENT") throw err
  }
  const pending = new Map(Object.entries(updates))
  const output = []
  for (const line of lines) {
    const trimmed = line.trim()
    const colon = trimmed.indexOf(":")
    const key = colon > 0 && !trimmed.startsWith("#") ? trimmed.slice(0, colon).trim().toLowerCase() : ""
    if (key && pending.has(key)) {
      output.push(`${key}: ${yamlScalar(pending.get(key))}`)
      pending.delete(key)
    } else {
      output.push(line)
    }
  }
  for (const [ key, value ] of pending) output.push(`${key}: ${yamlScalar(value)}`)
  fs.writeFileSync(file, `${output.join("\n").replace(YAML_TRAILING_NEWLINES_RE, "")}\n`)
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

function roomNameFor(visitor) {
  const name = cleanName(visitor.name)
  return name ? `${name} · ${chatIdFor(visitor)}` : chatIdFor(visitor)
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

/** direct mode opens a Ping between the bot and the signed-in administrator;
 *  rooms mode opens a closed room shared by the bot and every support member. */
async function createConversationRoom(visitor, bot) {
  if (SETTINGS.supportMode === "rooms") {
    const memberIds = await resolveSupportMembers()
    const userIds = [ String(bot.id), ...memberIds.filter((id) => id !== bot.id).map(String) ]
    const res = await adminPost("/rooms/closeds", { "room[name]": roomNameFor(visitor), "user_ids[]": userIds })
    const match = (res.location || "").match(ROOM_PATH_RE)
    if (res.status !== 302 || !match) throw new Error(`campfire room create failed (${res.status})`)
    return { roomId: Number(match[1]), roomType: "closed" }
  }
  const res = await adminPost("/rooms/directs", { "user_ids[]": String(bot.id) })
  const match = (res.location || "").match(ROOM_PATH_RE)
  if (res.status !== 302 || !match) throw new Error(`campfire direct room create failed (${res.status})`)
  return { roomId: Number(match[1]), roomType: "direct" }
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

  const room = await createConversationRoom(visitor, bot)
  visitor.botId = bot.id
  visitor.botKey = bot.key
  visitor.botName = botName
  visitor.roomId = room.roomId
  visitor.roomType = room.roomType
  saveState()
  console.log(`campfire-support-widget: visitor ${visitor.token.slice(0, 8)} from ${visitor.ip} → bot ${bot.id}, ${room.roomType} room ${visitor.roomId}`)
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
  const email = visitor.email ? `<a href="mailto:${escapeHtml(visitor.email)}">${escapeHtml(visitor.email)}</a>` : "—"
  const rows = [
    [ "Chat ID", escapeHtml(chatIdFor(visitor)) ],
    [ "Email", email ],
    [ "IP", escapeHtml(visitor.ip) ],
    [ "Language", escapeHtml(visitor.language || "unknown") ],
    [ "Timezone", escapeHtml(visitor.timezone || "unknown") ],
    [ "Browser", escapeHtml(describeBrowser(visitor.userAgent)) ],
    [ "Landing page", displayUrl(visitor.page) ],
    [ "Referrer", displayUrl(visitor.referrer) ]
  ]
  if (visitor.ghostMemberId) {
    rows.push([ "Ghost", `${escapeHtml(visitor.ghostEmail || "")} · ${escapeHtml(visitor.ghostStatus || "member")}` ])
  }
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

function rememberMessageCursor(visitor, messageId) {
  if (!Number.isFinite(messageId) || messageId <= 0) return
  if (visitor.lastMessageId && visitor.lastMessageId >= messageId) return
  visitor.lastMessageId = messageId
  saveState()
}

async function postToCampfire(visitor, text, contentType = "text/plain") {
  const res = await campfireRequest(
    `${CAMPFIRE_URL}/rooms/${visitor.roomId}/${visitor.botKey}/messages.json`,
    { method: "POST", headers: { "content-type": contentType }, body: text }
  )
  if (res.status !== 201) throw new Error(`campfire bot post failed (${res.status})`)
  const location = (res.location || "").match(MESSAGE_LOCATION_RE)
  if (location) rememberMessageCursor(visitor, Number(location[1]))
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

function nextPagePath(linkHeader) {
  const match = String(linkHeader || "").match(LINK_NEXT_RE)
  if (!match) return ""
  try {
    const url = new URL(decodeHtml(match[1]), `${CAMPFIRE_URL}/`)
    if (!url.pathname.startsWith("/rooms/") || !url.searchParams.has("after")) return ""
    return `${url.pathname}${url.search}`
  } catch {
    return ""
  }
}

async function fetchRoomMessagesPage(visitor, pathname = "") {
  const target = pathname || `/rooms/${visitor.roomId}/${visitor.botKey}/messages.json`
  const res = await campfireRequest(`${CAMPFIRE_URL}${target}`, { timeout: 4000 })
  if (res.status !== 200) throw new Error(`campfire messages fetch failed (${res.status})`)
  let parsed
  try {
    parsed = JSON.parse(res.body.toString("utf8"))
  } catch {
    parsed = []
  }
  return {
    messages: Array.isArray(parsed) ? parsed : [],
    next: nextPagePath(res.headers.link)
  }
}

async function fetchRoomMessagesJson(visitor) {
  try {
    return (await fetchRoomMessagesPage(visitor)).messages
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

// --- rooms mode: polling agent replies --------------------------------------
//
// Campfire fires a bot's webhook for every agent message in a direct room, but
// in an open or closed room only when the bot is @mentioned. A shared support
// room therefore reads new messages through the bot API instead: the same
// `messages.json` index the bot already uses for backfill, paginated with
// `?after=<last id>`.

function stripBotMention(visitor, text) {
  const mention = `@${visitor.botName || chatIdFor(visitor)}`
  return String(text || "").split(mention).join("").trim()
}

function messageTime(value) {
  const parsed = Date.parse(value || "")
  return Number.isFinite(parsed) ? parsed : Date.now()
}

function agentMessageFrom(visitor, remote, html) {
  const creator = remote.creator || {}
  const body = remote.body || {}
  const message = {
    id: `c-${remote.id}`,
    role: "agent",
    author: creator.name || "Support",
    body: stripBotMention(visitor, typeof body.plain_text === "string" ? body.plain_text : ""),
    at: messageTime(remote.created_at)
  }
  if (typeof body.html === "string" && body.html.trim()) message.html = body.html

  const avatarPath = normalizeAvatarPath(creator.avatar_url)
  if (avatarPath) message.avatar = avatarProxyUrl(avatarPath)

  const block = html ? messageBlock(html, remote.id) : ""
  if (block) {
    const avatar = parseAvatar(block)
    if (avatar) message.avatar = avatar
    const attachment = parseAttachment(block)
    if (attachment) {
      message.attachment = attachment
      if (!attachment.filename || message.body === attachment.filename) message.body = ""
    }
  }
  return message
}

async function pullVisitorMessages(visitor) {
  const basePath = `/rooms/${visitor.roomId}/${visitor.botKey}/messages.json`
  const cursor = Number.isInteger(visitor.lastMessageId) && visitor.lastMessageId > 0 ? visitor.lastMessageId : 0
  let page = await fetchRoomMessagesPage(visitor, cursor ? `${basePath}?after=${cursor}` : basePath)
  const pages = [ page ]
  if (cursor) {
    while (page.next && pages.length < MAX_SYNC_PAGES) {
      page = await fetchRoomMessagesPage(visitor, page.next)
      pages.push(page)
    }
  }

  const known = new Set(visitor.messages.map((message) => message.id))
  const fresh = []
  let nextCursor = cursor
  for (const current of pages) {
    for (const remote of current.messages) {
      const id = Number(remote && remote.id)
      if (Number.isFinite(id) && id > 0) {
        if (id > nextCursor) nextCursor = id
        const creatorId = remote.creator && remote.creator.id != null ? String(remote.creator.id) : ""
        const fromBot = visitor.botId != null && creatorId === String(visitor.botId)
        const messageId = `c-${id}`
        if (!fromBot && !known.has(messageId)) {
          known.add(messageId)
          fresh.push(remote)
        }
      }
    }
  }

  if (fresh.length) {
    const html = await fetchRoomHtml(visitor).catch(() => "")
    for (const remote of fresh) {
      const message = agentMessageFrom(visitor, remote, html)
      if (message.body || message.attachment) appendMessage(visitor, message)
    }
  }

  if (nextCursor !== cursor) {
    visitor.lastMessageId = nextCursor
    saveState()
  }
}

function syncVisitor(visitor) {
  if (SETTINGS.supportMode !== "rooms" || !visitor.roomId || !visitor.botKey) return Promise.resolve()
  if (syncing.has(visitor.token)) return syncing.get(visitor.token)
  const task = pullVisitorMessages(visitor).finally(() => syncing.delete(visitor.token))
  syncing.set(visitor.token, task)
  return task
}

function scheduleRoomPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
  if (SETTINGS.supportMode !== "rooms") return
  pollTimer = setTimeout(async () => {
    pollTimer = null
    await pollActiveVisitors()
    scheduleRoomPoll()
  }, SETTINGS.pollIntervalMs)
  pollTimer.unref?.()
}

async function pollActiveVisitors() {
  if (SETTINGS.supportMode !== "rooms" || polling) return
  polling = true
  try {
    const active = Object.values(state.visitors).filter((visitor) => visitor.roomId && visitor.botKey && clientsByVisitor.has(visitor.token))
    for (const visitor of active) {
      try {
        await syncVisitor(visitor)
        pollErrors.delete(visitor.token)
      } catch (err) {
        if (pollErrors.get(visitor.token) !== err.message) {
          pollErrors.set(visitor.token, err.message)
          console.warn(`campfire-support-widget: room sync failed for ${chatIdFor(visitor)}:`, err.message)
        }
      }
    }
  } catch (err) {
    console.warn("campfire-support-widget: room poll failed:", err.message)
  } finally {
    polling = false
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

  if (pathname === "/admin/settings.json" && req.method === "GET") {
    sendJson(res, 200, { settings: settingsPayload() })
    return
  }

  if (pathname === "/admin/settings.json" && req.method === "POST") {
    const raw = await readBody(req, 8 * 1024)
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      sendJson(res, 400, { error: "invalid json" })
      return
    }
    if (!payload || typeof payload !== "object") {
      sendJson(res, 400, { error: "invalid json" })
      return
    }
    const limits = { title: 60, subtitle: 120, launcher: 40, greeting: 200 }
    const updates = {}
    for (const [ key, max ] of Object.entries(limits)) {
      if (typeof payload[key] === "string") updates[key] = cleanConfigText(payload[key], max)
    }
    if (typeof payload.support_email === "string") {
      const rawEmail = payload.support_email.trim()
      const email = rawEmail ? normalizeEmail(rawEmail) : ""
      if (rawEmail && !email) {
        sendJson(res, 422, { error: "Please enter a valid email address." })
        return
      }
      updates.support_email = email
    }
    if (typeof payload.support_mode === "string") {
      const mode = normalizeSupportMode(payload.support_mode)
      if (!mode) {
        sendJson(res, 422, { error: "Support mode must be direct or rooms." })
        return
      }
      updates.support_mode = mode
    }
    if (typeof payload.support_members === "string") {
      updates.support_members = parseSupportMembers(payload.support_members).join(", ")
    }
    if (payload.poll_interval_ms !== undefined) {
      const interval = normalizePollInterval(payload.poll_interval_ms)
      if (!interval) {
        sendJson(res, 422, { error: `Poll interval must be between ${POLL_INTERVAL_MIN} and ${POLL_INTERVAL_MAX} milliseconds.` })
        return
      }
      updates.poll_interval_ms = String(interval)
    }
    if (typeof payload.ghost_auth === "string") {
      const mode = normalizeGhostAuth(payload.ghost_auth)
      if (!mode) {
        sendJson(res, 422, { error: "Ghost login must be off, optional, required, or paid." })
        return
      }
      updates.ghost_auth = mode
    }
    if (typeof payload.ghost_url === "string") {
      const rawUrl = payload.ghost_url.trim()
      const ghostUrl = rawUrl ? normalizeGhostUrl(rawUrl) : ""
      if (rawUrl && !ghostUrl) {
        sendJson(res, 422, { error: "Ghost URL must be a valid http(s) address." })
        return
      }
      updates.ghost_url = ghostUrl
    }
    const nextGhostAuth = updates.ghost_auth ?? SETTINGS.ghostAuth
    const nextGhostUrl = updates.ghost_url ?? SETTINGS.ghostUrl
    if (nextGhostAuth !== "off" && !nextGhostUrl) {
      sendJson(res, 422, { error: "Set a Ghost URL before enabling Ghost login." })
      return
    }
    if (!Object.keys(updates).length) {
      sendJson(res, 422, { error: "no settings to update" })
      return
    }
    try {
      saveConfigValues(CONFIG_FILE, updates)
    } catch (err) {
      console.error("campfire-support-widget: settings save failed:", err.message)
      sendJson(res, 500, { error: "Could not save settings." })
      return
    }
    const fresh = settingsFrom(loadConfigFile(CONFIG_FILE))
    SETTINGS.widget = fresh.widget
    SETTINGS.supportEmail = fresh.supportEmail
    SETTINGS.supportMode = fresh.supportMode
    SETTINGS.supportMembers = fresh.supportMembers
    SETTINGS.pollIntervalMs = fresh.pollIntervalMs
    SETTINGS.ghostAuth = fresh.ghostAuth
    SETTINGS.ghostUrl = fresh.ghostUrl
    resetGhostCaches()
    scheduleRoomPoll()
    console.log("campfire-support-widget: settings updated")
    sendJson(res, 200, { settings: settingsPayload() })
    return
  }

  if (!adminAuthorized(req, url)) {
    sendJson(res, 403, { error: "admin token required" })
    return
  }

  if (pathname === "/admin/visitors" && req.method === "GET") {
    const visitors = Object.values(state.visitors).map((visitor) => ({
      token: visitor.token,
      chatId: chatIdFor(visitor),
      name: visitor.name || "",
      email: visitor.email || "",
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
      roomType: visitor.roomType || null,
      ghostMemberId: visitor.ghostMemberId || null,
      ghostEmail: visitor.ghostEmail || "",
      ghostStatus: visitor.ghostStatus || null,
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

    if (pathname === "/admin/settings" && req.method === "GET") {
      sendFile(res, path.join(PUBLIC_DIR, "admin-settings.html"), "text/html")
      return
    }
    if (pathname === "/admin/admin-settings.css" && req.method === "GET") {
      sendFile(res, path.join(PUBLIC_DIR, "admin-settings.css"), "text/css")
      return
    }
    if (pathname === "/admin/admin-settings.js" && req.method === "GET") {
      sendFile(res, path.join(PUBLIC_DIR, "admin-settings.js"), "text/javascript")
      return
    }

    if (pathname.startsWith("/admin/")) {
      await handleAdmin(req, res, url)
      return
    }

    if (pathname === "/api/session" && req.method === "POST") {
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
      if (!payload || typeof payload !== "object") {
        sendJson(res, 400, { error: "Something went wrong. Please try again." }, corsHeaders(req))
        return
      }
      const mode = SETTINGS.ghostAuth
      const token = typeof payload.token === "string" ? payload.token.trim() : ""
      const existingToken = typeof payload.visitorToken === "string" ? payload.visitorToken.trim() : ""
      const stored = existingToken ? getVisitor(existingToken) : null
      const anonymous = {
        token: stored && !isVisitorBanned(stored) ? stored.token : "",
        mode,
        widget: SETTINGS.widget,
        supportEmail: SETTINGS.supportEmail
      }

      if (!token || mode === "off") {
        if (mode === "required" || mode === "paid") {
          if (!ghostConfigured()) {
            sendJson(res, 503, { error: "Ghost login is not configured.", code: "ghost_not_configured", ...chatConfigPayload() }, corsHeaders(req))
            return
          }
          sendJson(res, 401, { error: "Sign in with your Ghost account to chat.", code: "ghost_login_required", ...chatConfigPayload() }, corsHeaders(req))
          return
        }
        sendJson(res, 200, anonymous, corsHeaders(req))
        return
      }
      if (!ghostConfigured()) {
        if (mode === "optional") {
          sendJson(res, 200, anonymous, corsHeaders(req))
          return
        }
        sendJson(res, 503, { error: "Ghost login is not configured.", code: "ghost_not_configured", ...chatConfigPayload() }, corsHeaders(req))
        return
      }
      let identity
      try {
        identity = await verifyGhostMemberToken(token)
      } catch (err) {
        if (err.status === 502) {
          if (mode === "optional") {
            sendJson(res, 200, anonymous, corsHeaders(req))
            return
          }
          sendJson(res, 502, { error: "Could not verify Ghost login. Try again.", code: "ghost_unavailable", ...chatConfigPayload() }, corsHeaders(req))
          return
        }
        if (mode === "optional") {
          sendJson(res, 200, anonymous, corsHeaders(req))
          return
        }
        sendJson(res, 401, { error: "Sign in with your Ghost account to chat.", code: "ghost_login_required", ...chatConfigPayload() }, corsHeaders(req))
        return
      }
      let member
      try {
        member = await lookupGhostMember(identity.email)
      } catch (err) {
        if (err.status === 403) {
          if (mode === "optional") {
            sendJson(res, 200, anonymous, corsHeaders(req))
            return
          }
          sendJson(res, 401, { error: "Sign in with your Ghost account to chat.", code: "ghost_login_required", ...chatConfigPayload() }, corsHeaders(req))
          return
        }
        console.warn("campfire-support-widget: ghost member lookup failed:", err.message)
        if (mode === "optional") {
          sendJson(res, 200, anonymous, corsHeaders(req))
          return
        }
        sendJson(res, 502, { error: "Could not verify Ghost membership. Try again.", code: "ghost_unavailable", ...chatConfigPayload() }, corsHeaders(req))
        return
      }
      if (mode === "paid" && !GHOST_PAID_STATUSES.has(member.status)) {
        sendJson(res, 403, { error: "This chat is for paid members.", code: "ghost_paid_required", ...chatConfigPayload() }, corsHeaders(req))
        return
      }
      let visitor = Object.values(state.visitors).find((candidate) => candidate.ghostMemberId && candidate.ghostMemberId === member.id)
      if (!visitor && existingToken) {
        const candidate = getVisitor(existingToken)
        if (candidate && !candidate.ghostMemberId && !isVisitorBanned(candidate)) visitor = candidate
      }
      if (!visitor) visitor = createVisitor(ip)
      else touchVisitor(visitor, ip)
      if (isVisitorBanned(visitor)) {
        sendJson(res, 403, { error: "Chat is unavailable from this network." }, corsHeaders(req))
        return
      }
      applyVisitorGhost(visitor, member)
      saveState()
      sendJson(res, 200, {
        token: visitor.token,
        name: visitor.name || "",
        email: visitor.email || "",
        ghost: { name: member.name, email: member.email, status: member.status },
        ...chatConfigPayload()
      }, corsHeaders(req))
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
      const gate = visitorGhostGate(visitor)
      if (gate) {
        sendJson(res, gate.status, { error: gate.error, code: gate.code, ...chatConfigPayload() }, corsHeaders(req))
        return
      }
      if (SETTINGS.supportMode === "rooms" && visitor.roomId) {
        try {
          await syncVisitor(visitor)
        } catch (err) {
          console.warn(`campfire-support-widget: room sync failed for ${chatIdFor(visitor)}:`, err.message)
        }
      }
      sendJson(res, 200, {
        token: visitor.token,
        chatId: chatIdFor(visitor),
        name: visitor.name || "",
        supportEmail: SETTINGS.supportEmail,
        widget: SETTINGS.widget,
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
      const gate = visitorGhostGate(visitor)
      if (gate) {
        sendJson(res, gate.status, { error: gate.error, code: gate.code, ...chatConfigPayload() }, corsHeaders(req))
        return
      }
      if (visitor.name) {
        sendJson(res, 409, { error: "name already set", name: visitor.name }, corsHeaders(req))
        return
      }
      const name = cleanName(payload.name)
      if (!name) {
        sendJson(res, 422, { error: "name required" }, corsHeaders(req))
        return
      }
      const rawEmail = typeof payload.email === "string" ? payload.email.trim() : ""
      const email = rawEmail ? normalizeEmail(rawEmail) : ""
      if (rawEmail && !email) {
        sendJson(res, 422, { error: "Please enter a valid email address." }, corsHeaders(req))
        return
      }
      visitor.name = name
      if (email) visitor.email = email
      saveState()
      if (visitor.botId && visitor.botKey) {
        try {
          await renameBot(visitor)
        } catch (err) {
          console.warn(`bot rename failed for visitor ${visitor.token.slice(0, 8)}:`, err.message)
        }
      }
      sendJson(res, 200, { name: visitor.name, email: visitor.email || "" }, corsHeaders(req))
      return
    }

    if (pathname === "/api/events" && req.method === "GET") {
      const ip = clientIp(req)
      const visitor = getVisitor(visitorToken(req, url))
      if (!visitor || isBannedIp(ip) || isVisitorBanned(visitor)) {
        sendEmpty(res, 403)
        return
      }
      const gate = visitorGhostGate(visitor)
      if (gate) {
        sendJson(res, gate.status, { error: gate.error, code: gate.code, ...chatConfigPayload() }, corsHeaders(req))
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
      const gate = visitorGhostGate(visitor)
      if (gate) {
        sendJson(res, gate.status, { error: gate.error, code: gate.code, ...chatConfigPayload() }, corsHeaders(req))
        return
      }
      if (!visitor.name && !visitor.roomId && typeof payload.name === "string") {
        const name = cleanName(payload.name)
        if (name) {
          visitor.name = name
          const email = typeof payload.email === "string" ? normalizeEmail(payload.email) : ""
          if (email) visitor.email = email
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
  console.log(`campfire-support-widget: support mode ${SETTINGS.supportMode}`)
})

scheduleRoomPoll()

siteServer.listen(SITE_PORT, () => {
  console.log(`campfire-support-widget: demo site on :${SITE_PORT}`)
})

migrateAttachmentUrls()
backfillAttachments().catch((err) => console.warn("attachment backfill failed:", err.message))

process.on("uncaughtException", (err) => {
  console.error("campfire-support-widget: uncaught:", err)
})
