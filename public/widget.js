(function () {
  "use strict"

  const script = document.currentScript
  const base = script && script.src ? new URL(script.src).origin : location.origin

  const host = document.createElement("div")
  host.id = "campfire-support-widget"
  document.body.appendChild(host)
  const shadow = host.attachShadow({ mode: "open" })

  const style = document.createElement("style")
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .launcher {
      position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
      display: flex; align-items: center; gap: 8px;
      height: 48px; padding: 0 18px; border: 0; border-radius: 24px;
      background: #1f2937; color: #fff; cursor: pointer;
      font: 600 14px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
    }
    .launcher:hover { background: #111827; }
    .badge {
      display: none; min-width: 20px; height: 20px; padding: 0 6px;
      border-radius: 10px; background: #e11d48; color: #fff;
      font: 700 11px/20px system-ui, sans-serif; text-align: center;
    }
    .badge.visible { display: inline-block; }
    .panel {
      position: fixed; right: 20px; bottom: 80px; z-index: 2147483000;
      width: 340px; height: 460px; max-width: calc(100vw - 32px); max-height: calc(100vh - 110px);
      display: flex; flex-direction: column; overflow: hidden;
      background: #fff; color: #111827; border-radius: 14px;
      border: 1px solid #e5e7eb;
      box-shadow: 0 12px 40px rgba(0, 0, 0, 0.22);
      font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    .panel[hidden] { display: none; }
    .header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 14px; background: #1f2937; color: #fff;
    }
    .title { font-weight: 600; font-size: 14px; }
    .subtitle { font-size: 11px; opacity: 0.75; margin-top: 2px; }
    .close {
      background: transparent; border: 0; color: #fff; cursor: pointer;
      font-size: 20px; line-height: 1; padding: 2px 6px; opacity: 0.8;
    }
    .close:hover { opacity: 1; }
    .identity { padding: 8px 10px 0; background: #fff; }
    .name-input {
      width: 100%; height: 30px; padding: 0 10px;
      border: 1px solid #e5e7eb; border-radius: 8px;
      background: #fff; color: inherit; outline: none;
      font: 12px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    .name-input:focus { border-color: #9ca3af; }
    .log {
      flex: 1; overflow-y: auto; padding: 14px;
      display: flex; flex-direction: column; gap: 8px; background: #f9fafb;
    }
    .empty { color: #6b7280; font-size: 13px; text-align: center; margin: auto 0; }
    .bubble {
      max-width: 82%; padding: 8px 11px; border-radius: 12px;
      white-space: pre-wrap; word-wrap: break-word;
    }
    .bubble.visitor { align-self: flex-end; background: #1f2937; color: #fff; border-bottom-right-radius: 4px; }
    .bubble.agent { align-self: flex-start; background: #e5e7eb; color: #111827; border-bottom-left-radius: 4px; }
    .meta { font-size: 10px; opacity: 0.65; margin-bottom: 2px; }
    .attachment-image { display: block; max-width: 100%; height: auto; border-radius: 8px; }
    .attachment-audio { display: block; width: 230px; max-width: 100%; }
    .attachment-video { display: block; width: 100%; height: auto; border-radius: 8px; }
    .attachment-file { color: inherit; text-decoration: underline; word-break: break-word; }
    .composer {
      display: flex; gap: 8px; padding: 10px;
      border-top: 1px solid #e5e7eb; background: #fff;
    }
    .composer input {
      flex: 1; min-width: 0; height: 38px; padding: 0 12px;
      border: 1px solid #d1d5db; border-radius: 10px;
      font: inherit; color: inherit; outline: none;
    }
    .composer input:focus { border-color: #6b7280; }
    .composer button {
      height: 38px; padding: 0 14px; border: 0; border-radius: 10px;
      background: #1f2937; color: #fff; cursor: pointer; font: 600 13px/1 inherit;
    }
    .composer button:disabled { opacity: 0.5; cursor: default; }
    .status { font-size: 11px; color: #6b7280; padding: 0 12px 8px; min-height: 0; background: #fff; }
    .status.error { color: #e11d48; }
    @media (max-width: 420px) {
      .panel { right: 16px; left: 16px; width: auto; bottom: 76px; }
      .launcher { right: 16px; bottom: 16px; }
    }
  `
  shadow.appendChild(style)

  const launcher = document.createElement("button")
  launcher.className = "launcher"
  launcher.type = "button"
  launcher.setAttribute("aria-label", "Open support chat")
  const launcherText = document.createElement("span")
  launcherText.textContent = "Chat with us"
  const badge = document.createElement("span")
  badge.className = "badge"
  launcher.appendChild(launcherText)
  launcher.appendChild(badge)
  shadow.appendChild(launcher)

  const panel = document.createElement("section")
  panel.className = "panel"
  panel.hidden = true
  panel.setAttribute("aria-label", "Support chat")

  const header = document.createElement("div")
  header.className = "header"
  const headerText = document.createElement("div")
  const title = document.createElement("div")
  title.className = "title"
  title.textContent = "Support"
  const subtitle = document.createElement("div")
  subtitle.className = "subtitle"
  subtitle.textContent = "We usually reply in a few minutes"
  headerText.appendChild(title)
  headerText.appendChild(subtitle)
  const close = document.createElement("button")
  close.className = "close"
  close.type = "button"
  close.setAttribute("aria-label", "Close chat")
  close.textContent = "×"
  header.appendChild(headerText)
  header.appendChild(close)
  panel.appendChild(header)

  const identity = document.createElement("div")
  identity.className = "identity"
  const nameInput = document.createElement("input")
  nameInput.className = "name-input"
  nameInput.type = "text"
  nameInput.name = "visitor-name"
  nameInput.placeholder = "Your name (optional)"
  nameInput.autocomplete = "name"
  nameInput.maxLength = 40
  nameInput.setAttribute("aria-label", "Your name")
  identity.appendChild(nameInput)
  panel.appendChild(identity)

  const log = document.createElement("div")
  log.className = "log"
  log.setAttribute("aria-live", "polite")
  panel.appendChild(log)

  const status = document.createElement("div")
  status.className = "status"
  panel.appendChild(status)

  const form = document.createElement("form")
  form.className = "composer"
  const input = document.createElement("input")
  input.type = "text"
  input.name = "body"
  input.placeholder = "Write a message…"
  input.autocomplete = "off"
  input.maxLength = 2000
  input.setAttribute("aria-label", "Message")
  const send = document.createElement("button")
  send.type = "submit"
  send.textContent = "Send"
  form.appendChild(input)
  form.appendChild(send)
  panel.appendChild(form)
  shadow.appendChild(panel)

  const rendered = new Set()
  let open = false
  let unread = 0
  let connected = false
  let banned = false
  let visitorToken = ""
  let visitorName = ""
  try {
    visitorToken = localStorage.getItem("campfire-visitor-token") || ""
    visitorName = localStorage.getItem("campfire-visitor-name") || ""
  } catch {
    visitorToken = ""
    visitorName = ""
  }
  nameInput.value = visitorName

  function setVisitorName(name) {
    const cleaned = String(name || "").trim().slice(0, 40)
    visitorName = cleaned
    if (nameInput.value !== cleaned) nameInput.value = cleaned
    try {
      localStorage.setItem("campfire-visitor-name", cleaned)
    } catch {
      /* storage unavailable — keep the in-memory name */
    }
  }

  nameInput.addEventListener("input", () => {
    visitorName = nameInput.value.trim().slice(0, 40)
    try {
      localStorage.setItem("campfire-visitor-name", visitorName)
    } catch {
      /* storage unavailable — keep the in-memory name */
    }
  })

  function setVisitorToken(token) {
    if (!token || token === visitorToken) return
    visitorToken = token
    try {
      localStorage.setItem("campfire-visitor-token", token)
    } catch {
      /* storage unavailable — keep the in-memory token */
    }
  }

  function apiHeaders(extra) {
    const headers = { ...extra }
    if (visitorToken) headers["x-visitor-token"] = visitorToken
    return headers
  }

  function setStatus(text, isError) {
    status.textContent = text
    status.className = isError ? "status error" : "status"
  }

  function markBanned() {
    banned = true
    input.disabled = true
    send.disabled = true
    setStatus("Chat is unavailable from this network.", true)
  }

  function setUnread(count) {
    unread = count
    badge.textContent = String(count)
    badge.className = count > 0 ? "badge visible" : "badge"
  }

  function emptyState() {
    const empty = document.createElement("div")
    empty.className = "empty"
    empty.textContent = "Send us a message and we'll get back to you here."
    log.appendChild(empty)
  }

  function scrollToBottom() {
    log.scrollTop = log.scrollHeight
  }

  function renderAttachment(attachment) {
    if (!attachment || !attachment.url) return null
    if (attachment.kind === "image") {
      const link = document.createElement("a")
      link.href = attachment.fullUrl || attachment.url
      link.target = "_blank"
      link.rel = "noopener noreferrer"
      const img = document.createElement("img")
      img.className = "attachment-image"
      img.src = attachment.url
      img.alt = attachment.filename || "Image"
      img.loading = "lazy"
      link.appendChild(img)
      return link
    }
    if (attachment.kind === "audio") {
      const audio = document.createElement("audio")
      audio.className = "attachment-audio"
      audio.src = attachment.url
      audio.controls = true
      audio.preload = "none"
      return audio
    }
    if (attachment.kind === "video") {
      const video = document.createElement("video")
      video.className = "attachment-video"
      video.src = attachment.url
      if (attachment.poster) video.poster = attachment.poster
      video.controls = true
      video.preload = "none"
      return video
    }
    const link = document.createElement("a")
    link.className = "attachment-file"
    link.href = attachment.url
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    link.textContent = attachment.filename || "Attachment"
    return link
  }

  function append(message) {
    if (!message || !message.id || rendered.has(message.id)) return
    rendered.add(message.id)
    const empty = log.querySelector(".empty")
    if (empty) empty.remove()

    const bubble = document.createElement("div")
    bubble.className = `bubble ${message.role === "agent" ? "agent" : "visitor"}`
    const meta = document.createElement("div")
    meta.className = "meta"
    const time = new Date(message.at || Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    const author = message.role === "visitor" ? (visitorName || message.author || "You") : (message.author || "")
    meta.textContent = `${author} · ${time}`
    bubble.appendChild(meta)
    if (message.body) {
      const body = document.createElement("div")
      body.textContent = message.body
      bubble.appendChild(body)
    }
    const attachment = renderAttachment(message.attachment)
    if (attachment) bubble.appendChild(attachment)
    log.appendChild(bubble)
    scrollToBottom()

    if (!open && message.role === "agent") setUnread(unread + 1)
  }

  function loadHistory() {
    fetch(`${base}/api/messages`, { headers: apiHeaders({ accept: "application/json" }) })
      .then((res) => {
        if (res.status === 403) {
          markBanned()
          return null
        }
        return res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))
      })
      .then((data) => {
        if (!data) return
        setVisitorToken(data.token)
        if (data.name) setVisitorName(data.name)
        for (const message of data.messages || []) append(message)
        if (!log.children.length) emptyState()
        connectEvents()
      })
      .catch(() => {
        if (!log.children.length) emptyState()
        setStatus("Could not load history", true)
        connectEvents()
      })
  }

  function connectEvents() {
    if (connected || banned || !visitorToken) return
    connected = true
    const source = new EventSource(`${base}/api/events?visitor=${encodeURIComponent(visitorToken)}`)
    source.addEventListener("message", (event) => {
      try {
        append(JSON.parse(event.data))
      } catch {
        /* ignore malformed event */
      }
    })
    source.addEventListener("ready", () => setStatus(""))
    source.addEventListener("banned", () => {
      source.close()
      markBanned()
    })
    source.onerror = () => {
      /* EventSource reconnects on its own */
    }
  }

  function toggle(nextOpen) {
    open = nextOpen
    panel.hidden = !open
    if (open) {
      setUnread(0)
      scrollToBottom()
      input.focus()
    }
  }

  launcher.addEventListener("click", () => toggle(!open))
  close.addEventListener("click", () => toggle(false))

  form.addEventListener("submit", (event) => {
    event.preventDefault()
    if (banned) return
    const text = input.value.trim()
    if (!text) return
    send.disabled = true
    setStatus("Sending…")
    setVisitorName(nameInput.value)
    fetch(`${base}/api/messages`, {
      method: "POST",
      headers: apiHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ body: text, name: visitorName })
    })
      .then((res) => {
        if (res.status === 403) {
          markBanned()
          return Promise.reject(new Error("Chat is unavailable from this network."))
        }
        return res.ok ? res.json() : res.json().then((err) => Promise.reject(new Error(err.error || `HTTP ${res.status}`)))
      })
      .then((message) => {
        input.value = ""
        append(message)
        setStatus("")
      })
      .catch((err) => setStatus(err.message || "Message failed — try again.", true))
      .finally(() => {
        if (!banned) send.disabled = false
        input.focus()
      })
  })

  emptyState()
  loadHistory()
})()
