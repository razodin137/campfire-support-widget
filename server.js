/* Campfire support widget — visitor widget + agent relay.
 *
 *   API_PORT  (4321): GET /widget.js, GET /api/messages, POST /api/messages,
 *                     GET /api/events (SSE), POST /webhook (Campfire bot webhook)
 *   SITE_PORT (4322): demo website embedding the widget
 *
 * Visitor messages go to Campfire through the bot API; agent replies come back
 * through the bot's webhook and are pushed to the widget over SSE.
 */
"use strict"

const http = require("node:http")
const https = require("node:https")
const fs = require("node:fs")
const path = require("node:path")

const CAMPFIRE_URL = (process.env.CAMPFIRE_URL || "http://camp.localhost").replace(/\/+$/, "")
const CAMPFIRE_ROOM_ID = String(process.env.CAMPFIRE_ROOM_ID || "")
const CAMPFIRE_BOT_KEY = process.env.CAMPFIRE_BOT_KEY || ""
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN || ""
const PROXY_HOST = process.env.ONCE_PROXY_HOST || "once-proxy"
const PROXY_PORT = +process.env.ONCE_PROXY_PORT || 80
const API_PORT = +process.env.API_PORT || 4321
const SITE_PORT = +process.env.SITE_PORT || 4322
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.join(__dirname, "public")
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data")
const HISTORY_FILE = path.join(DATA_DIR, "messages.json")
const MAX_BODY = 2000
const SITE_ORIGINS = (process.env.SITE_ORIGINS || `http://localhost:${SITE_PORT},http://127.0.0.1:${SITE_PORT}`)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)

if (!CAMPFIRE_ROOM_ID || !CAMPFIRE_BOT_KEY) {
  console.error("campfire-support-widget: set CAMPFIRE_ROOM_ID and CAMPFIRE_BOT_KEY")
  process.exit(1)
}

const BOT_USER_ID = CAMPFIRE_BOT_KEY.split("-")[0]

// --- history and SSE fan-out ------------------------------------------------

let history = []
try {
  history = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"))
  if (!Array.isArray(history)) history = []
} catch {
  history = []
}

const seen = new Set(history.map((message) => message.id))
const clients = new Set()

function saveHistory() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history))
  } catch (err) {
    console.warn("history save failed:", err.message)
  }
}

function remember(message) {
  if (seen.has(message.id)) return false
  seen.add(message.id)
  history.push(message)
  if (history.length > 200) history = history.slice(-200)
  saveHistory()
  const chunk = `event: message\ndata: ${JSON.stringify(message)}\n\n`
  for (const client of clients) client.write(chunk)
  return true
}

// --- Campfire bot API -------------------------------------------------------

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
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
      res.on("error", reject)
    })
    req.setTimeout(timeout, () => req.destroy(new Error("campfire request timed out")))
    req.on("error", reject)
    if (body != null) req.write(body)
    req.end()
  })
}

async function postToCampfire(text) {
  const res = await campfireRequest(
    `${CAMPFIRE_URL}/rooms/${CAMPFIRE_ROOM_ID}/${CAMPFIRE_BOT_KEY}/messages.json`,
    { method: "POST", headers: { "content-type": "text/plain" }, body: text }
  )
  if (res.status !== 201) throw new Error(`campfire bot post failed (${res.status})`)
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
      "access-control-allow-headers": "content-type",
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
  return String(html || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()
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

    if (pathname === "/api/messages" && req.method === "GET") {
      sendJson(res, 200, { messages: history }, corsHeaders(req))
      return
    }

    if (pathname === "/api/events" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "connection": "keep-alive",
        "x-accel-buffering": "no",
        ...corsHeaders(req) })
      res.write("event: ready\ndata: {}\n\n")
      clients.add(res)
      const keepalive = setInterval(() => res.write(": keepalive\n\n"), 20000)
      req.on("close", () => {
        clearInterval(keepalive)
        clients.delete(res)
      })
      return
    }

    if (pathname === "/api/messages" && req.method === "POST") {
      const raw = await readBody(req, MAX_BODY * 8)
      let payload
      try {
        payload = JSON.parse(raw)
      } catch {
        sendJson(res, 400, { error: "invalid json" }, corsHeaders(req))
        return
      }
      const text = typeof payload.body === "string" ? payload.body.trim() : ""
      if (!text) {
        sendJson(res, 422, { error: "message body required" }, corsHeaders(req))
        return
      }
      if (text.length > MAX_BODY) {
        sendJson(res, 422, { error: `message too long (max ${MAX_BODY})` }, corsHeaders(req))
        return
      }

      await postToCampfire(text)
      const message = {
        id: `v-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: "visitor",
        author: "You",
        body: text,
        at: Date.now()
      }
      remember(message)
      sendJson(res, 201, message, corsHeaders(req))
      return
    }

    // Campfire bot webhook: an agent posted in the room. Answer 200 with an
    // empty body so the bot doesn't post an automatic reply of its own.
    if (pathname === "/webhook" && req.method === "POST") {
      if (WEBHOOK_TOKEN && url.searchParams.get("token") !== WEBHOOK_TOKEN) {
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

      const creatorId = payload.user && payload.user.id != null ? String(payload.user.id) : ""
      if (creatorId && creatorId === BOT_USER_ID) {
        sendEmpty(res, 200)
        return
      }

      const messageId = payload.message && payload.message.id != null ? `c-${payload.message.id}` : `c-${Date.now()}`
      const body = payload.message && payload.message.body
        ? (payload.message.body.plain || stripTags(payload.message.body.html))
        : ""
      if (body) {
        remember({
          id: messageId,
          role: "agent",
          author: (payload.user && payload.user.name) || "Support",
          body,
          at: Date.now()
        })
      }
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
      sendJson(res, err.status || 502, { error: err.message }, corsHeaders(req))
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
  console.log(`campfire-support-widget: api + widget on :${API_PORT}, room ${CAMPFIRE_ROOM_ID}`)
})

siteServer.listen(SITE_PORT, () => {
  console.log(`campfire-support-widget: demo site on :${SITE_PORT}`)
})

process.on("uncaughtException", (err) => {
  console.error("campfire-support-widget: uncaught:", err)
})
