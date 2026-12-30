(function () {
  "use strict"

  const script = document.currentScript
  const base = script && script.src ? new URL(script.src).origin : location.origin
  const config = (script && script.dataset) || {}

  const WIDGET_DEFAULTS = {
    title: "Support",
    subtitle: "We usually reply in a few minutes",
    launcher: "Chat with us",
    greeting: "Send us a message and we'll get back to you here."
  }
  const WIDGET_LIMITS = { title: 60, subtitle: 120, launcher: 40, greeting: 200 }

  function configText(value, fallback, max) {
    const text = String(value || "").trim()
    return text ? text.slice(0, max) : fallback
  }

  const attrText = {
    title: configText(config.title, "", WIDGET_LIMITS.title),
    subtitle: configText(config.subtitle, "", WIDGET_LIMITS.subtitle),
    launcher: configText(config.launcher, "", WIDGET_LIMITS.launcher),
    greeting: configText(config.greeting, "", WIDGET_LIMITS.greeting)
  }
  const uiText = {
    title: attrText.title || WIDGET_DEFAULTS.title,
    subtitle: attrText.subtitle || WIDGET_DEFAULTS.subtitle,
    launcher: attrText.launcher || WIDGET_DEFAULTS.launcher,
    greeting: attrText.greeting || WIDGET_DEFAULTS.greeting
  }

  const host = document.createElement("div")
  host.id = "support-chat-widget"
  document.body.appendChild(host)
  const shadow = host.attachShadow({ mode: "open" })

  const style = document.createElement("style")
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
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
      display: flex; flex-direction: column; gap: 1px;
      padding: 10px 14px 12px; background: #1f2937; color: #fff;
    }
    .header-row {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0;
    }
    .title { font-weight: 600; font-size: 14px; flex: 0 0 auto; }
    .header-email {
      font-size: 11px; color: #d1d5db; text-decoration: underline;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      max-width: 65%; min-width: 0;
    }
    .header-email:hover { color: #fff; }
    .subtitle {
      font-size: 11px; opacity: 0.75; min-width: 0;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .chat-id-row { display: flex; align-items: center; gap: 8px; margin-top: 2px; }
    .chat-id {
      font-size: 10px; opacity: 0.65;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      user-select: text; -webkit-user-select: text;
    }
    .chat-id-copy {
      background: transparent; border: 1px solid rgba(255, 255, 255, 0.35); color: #fff;
      border-radius: 6px; padding: 1px 6px; cursor: pointer; opacity: 0.8;
      font: 600 10px/1.4 inherit;
    }
    .chat-id-copy:hover { opacity: 1; }
    .close {
      background: transparent; border: 0; color: #fff; cursor: pointer;
      font-size: 20px; line-height: 1; padding: 0 4px; opacity: 0.8; flex: 0 0 auto;
      margin: -3px 0;
    }
    .close:hover { opacity: 1; }
    .intro {
      flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 14px;
      padding: 24px 18px; background: #f9fafb;
      animation: intro-in 0.35s ease both;
    }
    .intro-text { margin: 0; font-size: 14px; line-height: 1.5; color: #111827; }
    .name-form { display: flex; flex-direction: column; gap: 8px; }
    .name-input {
      height: 38px; padding: 0 12px;
      border: 1px solid #d1d5db; border-radius: 10px;
      background: #fff; color: inherit; outline: none; font: inherit;
    }
    .name-input:focus { border-color: #6b7280; }
    .name-form button {
      height: 38px; border: 0; border-radius: 10px;
      background: #1f2937; color: #fff; cursor: pointer; font: 600 13px/1 inherit;
    }
    .name-form button:disabled { opacity: 0.5; cursor: default; }
    .intro-status { font-size: 12px; color: #6b7280; min-height: 0; }
    .intro-status.error { color: #e11d48; }
    .gate {
      flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 14px;
      padding: 24px 18px; background: #f9fafb;
    }
    .gate-text { margin: 0; font-size: 14px; line-height: 1.5; color: #111827; }
    .gate-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .gate button {
      height: 38px; padding: 0 14px; border: 0; border-radius: 10px; cursor: pointer;
      font: 600 13px/1 inherit;
    }
    .gate button:disabled { opacity: 0.5; cursor: default; }
    .gate-primary { background: #1f2937; color: #fff; }
    .gate-secondary { background: #e5e7eb; color: #111827; }
    @keyframes intro-in {
      from { opacity: 0; transform: translateY(4px); }
      to { opacity: 1; transform: translateY(0); }
    }
    @media (prefers-reduced-motion: reduce) {
      .intro { animation: none; }
    }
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
    .bubble-row { display: flex; align-items: flex-start; gap: 8px; align-self: flex-start; max-width: 94%; }
    .bubble-row .bubble { max-width: 100%; }
    .avatar {
      width: 24px; height: 24px; border-radius: 50%; flex: 0 0 24px;
      margin-top: 2px; object-fit: cover; overflow: hidden;
      background: #e5e7eb; color: #374151;
      display: flex; align-items: center; justify-content: center;
      font: 600 10px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    .meta { font-size: 10px; opacity: 0.65; margin-bottom: 2px; }
    .attachment-image { display: block; max-width: 100%; height: auto; border-radius: 8px; }
    .attachment-audio { display: block; width: 230px; max-width: 100%; }
    .attachment-video { display: block; width: 100%; height: auto; border-radius: 8px; }
    .attachment-file { color: inherit; text-decoration: underline; word-break: break-word; }
    .rich { white-space: normal; }
    .rich > :first-child { margin-top: 0; }
    .rich > :last-child { margin-bottom: 0; }
    .rich p, .rich ul, .rich ol, .rich blockquote, .rich pre, .rich h1, .rich h2, .rich h3, .rich h4 { margin: 0 0 6px; }
    .rich h1 { font-size: 17px; line-height: 1.25; }
    .rich h2 { font-size: 15px; line-height: 1.3; }
    .rich h3, .rich h4 { font-size: 14px; line-height: 1.35; }
    .rich ul, .rich ol { padding-left: 18px; }
    .rich li { margin: 2px 0; }
    .rich blockquote { margin-left: 0; padding-left: 10px; border-left: 3px solid #9ca3af; color: #4b5563; }
    .rich pre { background: #111827; color: #f9fafb; padding: 8px 10px; border-radius: 8px; overflow-x: auto; font-size: 12px; }
    .rich code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .rich :not(pre) > code { background: rgba(0, 0, 0, 0.08); padding: 1px 4px; border-radius: 4px; }
    .rich a { color: #1d4ed8; text-decoration: underline; word-break: break-word; }
    .rich strong { font-weight: 700; }
    .rich em { font-style: italic; }
    .rich s, .rich del, .rich strike { text-decoration: line-through; }
    .rich u { text-decoration: underline; }
    .rich hr { border: 0; border-top: 1px solid #d1d5db; margin: 8px 0; }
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
  launcherText.textContent = uiText.launcher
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

  const headerTop = document.createElement("div")
  headerTop.className = "header-row"
  const title = document.createElement("div")
  title.className = "title"
  title.textContent = uiText.title
  const headerEmail = document.createElement("a")
  headerEmail.className = "header-email"
  headerEmail.hidden = true
  headerTop.appendChild(title)
  headerTop.appendChild(headerEmail)

  const headerSecond = document.createElement("div")
  headerSecond.className = "header-row"
  const subtitle = document.createElement("div")
  subtitle.className = "subtitle"
  subtitle.textContent = uiText.subtitle
  const close = document.createElement("button")
  close.className = "close"
  close.type = "button"
  close.setAttribute("aria-label", "Close chat")
  close.textContent = "×"
  headerSecond.appendChild(subtitle)
  headerSecond.appendChild(close)

  const chatIdRow = document.createElement("div")
  chatIdRow.className = "chat-id-row"
  chatIdRow.hidden = true
  const chatId = document.createElement("div")
  chatId.className = "chat-id"
  chatId.title = "Reference this ID when contacting support"
  const copyId = document.createElement("button")
  copyId.className = "chat-id-copy"
  copyId.type = "button"
  copyId.textContent = "Copy"
  copyId.setAttribute("aria-label", "Copy chat ID")
  chatIdRow.appendChild(chatId)
  chatIdRow.appendChild(copyId)
  header.appendChild(headerTop)
  header.appendChild(headerSecond)
  header.appendChild(chatIdRow)
  panel.appendChild(header)

  const intro = document.createElement("section")
  intro.className = "intro"
  intro.hidden = true
  intro.setAttribute("aria-label", "Introduce yourself")
  const introText = document.createElement("p")
  introText.className = "intro-text"
  introText.textContent = "Just one quick question first — what should I call you? Add an email if you'd like us to follow up outside the chat."
  const nameForm = document.createElement("form")
  nameForm.className = "name-form"
  nameForm.noValidate = true
  const nameInput = document.createElement("input")
  nameInput.className = "name-input"
  nameInput.type = "text"
  nameInput.name = "visitor-name"
  nameInput.placeholder = "Your name"
  nameInput.autocomplete = "name"
  nameInput.maxLength = 40
  nameInput.setAttribute("aria-label", "Your name")
  const emailInput = document.createElement("input")
  emailInput.className = "name-input"
  emailInput.type = "email"
  emailInput.name = "visitor-email"
  emailInput.placeholder = "Email (optional)"
  emailInput.autocomplete = "email"
  emailInput.maxLength = 120
  emailInput.setAttribute("aria-label", "Email address (optional)")
  const nameSubmit = document.createElement("button")
  nameSubmit.type = "submit"
  nameSubmit.textContent = "Start chat"
  nameForm.appendChild(nameInput)
  nameForm.appendChild(emailInput)
  nameForm.appendChild(nameSubmit)
  const introStatus = document.createElement("div")
  introStatus.className = "intro-status"
  intro.appendChild(introText)
  intro.appendChild(nameForm)
  intro.appendChild(introStatus)
  panel.appendChild(intro)

  const gate = document.createElement("section")
  gate.className = "gate"
  gate.hidden = true
  gate.setAttribute("aria-label", "Sign in required")
  const gateText = document.createElement("p")
  gateText.className = "gate-text"
  const gateActions = document.createElement("div")
  gateActions.className = "gate-actions"
  const gateSignIn = document.createElement("button")
  gateSignIn.type = "button"
  gateSignIn.className = "gate-primary"
  gateSignIn.textContent = "Sign in with Ghost"
  const gateRetry = document.createElement("button")
  gateRetry.type = "button"
  gateRetry.className = "gate-secondary"
  gateRetry.textContent = "Retry"
  gateActions.appendChild(gateSignIn)
  gateActions.appendChild(gateRetry)
  gate.appendChild(gateText)
  gate.appendChild(gateActions)
  panel.appendChild(gate)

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

  log.hidden = true
  status.hidden = true
  form.hidden = true

  const rendered = new Set()
  let open = false
  let unread = 0
  let connected = false
  let banned = false
  let visitorToken = ""
  let visitorName = ""
  let chatReady = false
  let nameSubmitting = false
  let chatIdValue = ""
  let copyResetTimer = 0
  let gateCode = ""
  let rememberOpen = false
  const GHOST_GATE_CODES = [ "ghost_login_required", "ghost_paid_required", "ghost_not_configured" ]
  try {
    visitorToken = localStorage.getItem("support-chat-token") || ""
  } catch {
    visitorToken = ""
  }
  try {
    rememberOpen = sessionStorage.getItem("support-chat-open") === "1"
  } catch {
    rememberOpen = false
  }

  function setVisitorName(name) {
    visitorName = String(name || "").trim().slice(0, 40)
    subtitle.textContent = visitorName ? `Chatting as ${visitorName}` : uiText.subtitle
  }

  function setChatId(id) {
    if (!id) return
    chatIdValue = id
    chatId.textContent = `Chat ID: ${id}`
    chatIdRow.hidden = false
  }

  function setSupportEmail(email) {
    if (!email) return
    headerEmail.textContent = email
    headerEmail.href = `mailto:${email}`
    headerEmail.hidden = false
  }

  function applyServerConfig(copy) {
    if (!copy || typeof copy !== "object") return
    for (const key of [ "title", "subtitle", "launcher", "greeting" ]) {
      const remote = configText(copy[key], "", WIDGET_LIMITS[key])
      uiText[key] = attrText[key] || remote || WIDGET_DEFAULTS[key]
    }
    title.textContent = uiText.title
    launcherText.textContent = uiText.launcher
    if (!visitorName) subtitle.textContent = uiText.subtitle
  }

  function clientMeta() {
    const meta = {}
    try {
      meta.timezone = new Intl.DateTimeFormat().resolvedOptions().timeZone || ""
    } catch {
      meta.timezone = ""
    }
    try {
      meta.language = navigator.language || ""
    } catch {
      meta.language = ""
    }
    try {
      meta.page = location.href || ""
    } catch {
      meta.page = ""
    }
    try {
      meta.referrer = document.referrer || ""
    } catch {
      meta.referrer = ""
    }
    return meta
  }

  function showIntro() {
    chatReady = false
    gate.hidden = true
    gateCode = ""
    intro.hidden = false
    log.hidden = true
    status.hidden = true
    form.hidden = true
    if (open) nameInput.focus()
  }

  function showChat() {
    chatReady = true
    gate.hidden = true
    gateCode = ""
    intro.hidden = true
    log.hidden = false
    status.hidden = false
    form.hidden = false
  }

  function showGhostGate(code, message) {
    chatReady = false
    banned = false
    gateCode = code || "ghost_login_required"
    intro.hidden = true
    log.hidden = true
    status.hidden = true
    form.hidden = true
    gate.hidden = false
    const paid = gateCode === "ghost_paid_required"
    const unconfigured = gateCode === "ghost_not_configured"
    gateText.textContent = message || (paid ? "This chat is for paid members. Sign in with a paid Ghost account to continue." : "Sign in with your Ghost account to start the chat.")
    gateSignIn.hidden = unconfigured
    gateSignIn.disabled = false
    gateRetry.disabled = false
    if (rememberOpen && !open) toggle(true)
    if (open) (unconfigured ? gateRetry : gateSignIn).focus()
  }

  function applyGateConfig(data) {
    if (!data) return
    if (data.widget) applyServerConfig(data.widget)
    if (data.supportEmail) setSupportEmail(data.supportEmail)
  }

  function setVisitorToken(token) {
    if (!token || token === visitorToken) return
    visitorToken = token
    try {
      localStorage.setItem("support-chat-token", token)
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
    nameInput.disabled = true
    emailInput.disabled = true
    nameSubmit.disabled = true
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
    empty.textContent = uiText.greeting
    log.appendChild(empty)
  }

  function scrollToBottom() {
    log.scrollTop = log.scrollHeight
  }

  const ALLOWED_TAGS = new Set([ "P", "BR", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "STRONG", "B", "EM", "I", "S", "DEL", "STRIKE", "U", "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "CODE", "A", "HR" ])
  const DROP_TAGS = new Set([ "SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH", "TEMPLATE", "NOSCRIPT", "IMG", "VIDEO", "AUDIO", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT", "LINK", "META" ])

  function safeHref(value) {
    const raw = String(value || "").trim()
    if (!raw) return ""
    try {
      const url = new URL(raw, location.origin)
      return [ "http:", "https:", "mailto:" ].includes(url.protocol) ? url.href : ""
    } catch {
      return ""
    }
  }

  function copyCleanNodes(sourceNode, targetNode) {
    for (const node of [ ...sourceNode.childNodes ]) {
      if (node.nodeType === Node.TEXT_NODE) {
        targetNode.appendChild(document.createTextNode(node.textContent))
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const tagName = node.tagName.toUpperCase()
        if (!DROP_TAGS.has(tagName)) {
          if (ALLOWED_TAGS.has(tagName)) {
            const cleanElement = document.createElement(tagName.toLowerCase())
            if (tagName === "A") {
              const href = safeHref(node.getAttribute("href"))
              if (href) {
                cleanElement.setAttribute("href", href)
                cleanElement.setAttribute("target", "_blank")
                cleanElement.setAttribute("rel", "noopener noreferrer")
              }
            }
            copyCleanNodes(node, cleanElement)
            targetNode.appendChild(cleanElement)
          } else {
            copyCleanNodes(node, targetNode)
          }
        }
      }
    }
  }

  function sanitizeRichHtml(html) {
    const parsed = new DOMParser().parseFromString(String(html || ""), "text/html")
    const container = document.createElement("div")
    container.className = "rich"
    copyCleanNodes(parsed.body, container)
    return container
  }

  function resolveAssetUrl(value) {
    if (!value) return ""
    return value.startsWith("http") ? value : `${base}${value}`
  }

  function errorMessage(err, fallback) {
    if (err && err.name !== "TypeError" && err.name !== "SyntaxError" && err.message) return err.message
    return fallback
  }

  function renderAttachment(attachment) {
    if (!attachment || !attachment.url) return null
    if (attachment.kind === "image") {
      const link = document.createElement("a")
      link.href = resolveAssetUrl(attachment.fullUrl || attachment.url)
      link.target = "_blank"
      link.rel = "noopener noreferrer"
      const img = document.createElement("img")
      img.className = "attachment-image"
      img.src = resolveAssetUrl(attachment.url)
      img.alt = attachment.filename || "Image"
      img.loading = "lazy"
      link.appendChild(img)
      return link
    }
    if (attachment.kind === "audio") {
      const audio = document.createElement("audio")
      audio.className = "attachment-audio"
      audio.src = resolveAssetUrl(attachment.url)
      audio.controls = true
      audio.preload = "none"
      return audio
    }
    if (attachment.kind === "video") {
      const video = document.createElement("video")
      video.className = "attachment-video"
      video.src = resolveAssetUrl(attachment.url)
      if (attachment.poster) video.poster = resolveAssetUrl(attachment.poster)
      video.controls = true
      video.preload = "none"
      return video
    }
    const link = document.createElement("a")
    link.className = "attachment-file"
    link.href = resolveAssetUrl(attachment.url)
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    link.textContent = attachment.filename || "Attachment"
    return link
  }

  function initialsAvatar(label) {
    const avatar = document.createElement("span")
    avatar.className = "avatar"
    avatar.setAttribute("aria-hidden", "true")
    avatar.textContent = (label.trim().charAt(0) || "?").toUpperCase()
    return avatar
  }

  function renderAvatar(author, avatarPath) {
    const label = String(author || "Support").trim()
    if (avatarPath) {
      const img = document.createElement("img")
      img.className = "avatar"
      img.src = avatarPath.startsWith("http") ? avatarPath : `${base}${avatarPath}`
      img.alt = label
      img.loading = "lazy"
      img.addEventListener("error", () => {
        if (img.parentNode) img.replaceWith(initialsAvatar(label))
      })
      return img
    }
    return initialsAvatar(label)
  }

  function append(message) {
    if (!message || !message.id || rendered.has(message.id)) return
    rendered.add(message.id)
    const empty = log.querySelector(".empty")
    if (empty) empty.remove()

    const isAgent = message.role === "agent"
    const bubble = document.createElement("div")
    bubble.className = `bubble ${isAgent ? "agent" : "visitor"}`
    const meta = document.createElement("div")
    meta.className = "meta"
    const time = new Date(message.at || Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    const author = isAgent ? (message.author || "") : (visitorName || message.author || "You")
    meta.textContent = `${author} · ${time}`
    bubble.appendChild(meta)
    if (isAgent && message.html) {
      bubble.appendChild(sanitizeRichHtml(message.html))
    } else if (message.body) {
      const body = document.createElement("div")
      body.textContent = message.body
      bubble.appendChild(body)
    }
    const attachment = renderAttachment(message.attachment)
    if (attachment) bubble.appendChild(attachment)
    if (isAgent) {
      const row = document.createElement("div")
      row.className = "bubble-row agent"
      row.appendChild(renderAvatar(message.author || "Support", message.avatar))
      row.appendChild(bubble)
      log.appendChild(row)
    } else {
      log.appendChild(bubble)
    }
    scrollToBottom()

    if (!open && isAgent) setUnread(unread + 1)
  }

  function probeGhostMember() {
    return fetch("/members/api/session", { cache: "no-store", credentials: "same-origin" })
      .then((res) => {
        if (!res.ok) return ""
        return res.text().then((text) => {
          const token = String(text || "").trim()
          const parts = token.split(".")
          return parts.length === 3 && parts.every((part) => part.length > 0) ? token : ""
        })
      })
      .catch(() => "")
  }

  function startSession() {
    gate.hidden = true
    gateCode = ""
    probeGhostMember().then((ghostToken) => {
      return fetch(`${base}/api/session`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ token: ghostToken || "", visitorToken })
      })
        .then((res) => res.json().catch(() => ({})).then((data) => ({ ok: res.ok, data })))
        .then(({ ok, data }) => {
          if (!ok) {
            applyGateConfig(data)
            if (data && GHOST_GATE_CODES.includes(data.code)) {
              showGhostGate(data.code, data.error)
              return
            }
            loadHistory()
            return
          }
          if (data && data.token) setVisitorToken(data.token)
          if (data && data.widget) applyServerConfig(data.widget)
          if (data && data.supportEmail) setSupportEmail(data.supportEmail)
          loadHistory()
        })
        .catch(() => loadHistory())
    })
  }

  function loadHistory() {
    fetch(`${base}/api/messages`, { headers: apiHeaders({ accept: "application/json" }) })
      .then((res) => {
        if (res.status === 401 || res.status === 403) {
          return res.json().catch(() => ({})).then((err) => {
            if (GHOST_GATE_CODES.includes(err.code)) {
              applyGateConfig(err)
              showGhostGate(err.code, err.error)
              return null
            }
            if (res.status === 403) {
              showChat()
              markBanned()
              return null
            }
            return Promise.reject(new Error(err.error || `HTTP ${res.status}`))
          })
        }
        return res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))
      })
      .then((data) => {
        if (!data) return
        applyServerConfig(data.widget)
        setVisitorToken(data.token)
        setChatId(data.chatId)
        setSupportEmail(data.supportEmail)
        setVisitorName(data.name || "")
        const messages = data.messages || []
        for (const message of messages) append(message)
        if (!messages.length) emptyState()
        if (!visitorName && !messages.length) showIntro()
        else showChat()
        if (rememberOpen && !banned) toggle(true)
        connectEvents()
      })
      .catch(() => {
        showChat()
        if (!log.children.length) emptyState()
        setStatus("Could not load history", true)
        if (rememberOpen && !banned) toggle(true)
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
      if (!banned) setStatus("Connection lost — reconnecting…", true)
    }
  }

  function toggle(nextOpen) {
    open = nextOpen
    panel.hidden = !open
    try {
      sessionStorage.setItem("support-chat-open", open ? "1" : "0")
    } catch {
      /* storage unavailable */
    }
    if (open) {
      setUnread(0)
      scrollToBottom()
      if (chatReady) input.focus()
      else if (!intro.hidden) nameInput.focus()
      else if (!gate.hidden) (gateSignIn.hidden ? gateRetry : gateSignIn).focus()
    }
  }

  launcher.addEventListener("click", () => toggle(!open))
  close.addEventListener("click", () => toggle(false))
  gateSignIn.addEventListener("click", () => {
    try {
      if (window.location.hash !== "#/portal/") window.location.hash = "#/portal/"
    } catch {
      /* ignore */
    }
  })
  gateRetry.addEventListener("click", () => startSession())
  window.addEventListener("hashchange", () => {
    if (gate.hidden || gateCode === "ghost_not_configured") return
    if (!String(window.location.hash || "").startsWith("#/portal")) startSession()
  })
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && open) toggle(false)
  })

  copyId.addEventListener("click", () => {
    if (!chatIdValue) return
    const finish = (label) => {
      copyId.textContent = label
      clearTimeout(copyResetTimer)
      copyResetTimer = setTimeout(() => {
        copyId.textContent = "Copy"
      }, 1500)
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(chatIdValue)
        .then(() => finish("Copied"))
        .catch(() => {
          try {
            const range = document.createRange()
            range.selectNodeContents(chatId)
            const selection = window.getSelection()
            selection.removeAllRanges()
            selection.addRange(range)
            finish("Selected")
          } catch {
            finish("Copy failed")
          }
        })
    } else {
      finish("Copy failed")
    }
  })

  nameForm.addEventListener("submit", (event) => {
    event.preventDefault()
    if (banned || nameSubmitting) return
    const name = nameInput.value.trim()
    if (!name) {
      introStatus.textContent = "Please enter your name to start the chat."
      introStatus.className = "intro-status error"
      nameInput.focus()
      return
    }
    const email = emailInput.value.trim()
    if (email && !emailInput.checkValidity()) {
      introStatus.textContent = "Please enter a valid email address or leave it blank."
      introStatus.className = "intro-status error"
      emailInput.focus()
      return
    }
    nameSubmitting = true
    nameSubmit.disabled = true
    introStatus.textContent = ""
    introStatus.className = "intro-status"
    fetch(`${base}/api/name`, {
      method: "POST",
      headers: apiHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ name, email, ...clientMeta() })
    })
      .then((res) => {
        if (!res.ok) {
          return res.json().catch(() => ({})).then((err) => {
            if (GHOST_GATE_CODES.includes(err.code)) {
              applyGateConfig(err)
              showGhostGate(err.code, err.error)
              return Promise.reject(Object.assign(new Error(err.error || "Sign in to chat."), { handled: true }))
            }
            if (res.status === 403) {
              showChat()
              markBanned()
              return Promise.reject(new Error("Chat is unavailable from this network."))
            }
            if (res.status === 409) return { name: err.name || name }
            return Promise.reject(new Error(err.error || `HTTP ${res.status}`))
          })
        }
        return res.json()
      })
      .then((data) => {
        setVisitorName(data.name || name)
        showChat()
        input.focus()
        scrollToBottom()
      })
      .catch((err) => {
        if (err && err.handled) return
        introStatus.textContent = errorMessage(err, "Could not save your name — please try again.")
        introStatus.className = "intro-status error"
      })
      .finally(() => {
        nameSubmitting = false
        if (!banned) nameSubmit.disabled = false
      })
  })

  form.addEventListener("submit", (event) => {
    event.preventDefault()
    if (banned || !chatReady) return
    const text = input.value.trim()
    if (!text) return
    send.disabled = true
    setStatus("Sending…")
    fetch(`${base}/api/messages`, {
      method: "POST",
      headers: apiHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ body: text })
    })
      .then((res) => {
        if (!res.ok) {
          return res.json().catch(() => ({})).then((err) => {
            if (GHOST_GATE_CODES.includes(err.code)) {
              applyGateConfig(err)
              showGhostGate(err.code, err.error)
              return Promise.reject(Object.assign(new Error(err.error || "Sign in to chat."), { handled: true }))
            }
            if (res.status === 403) {
              markBanned()
              return Promise.reject(new Error("Chat is unavailable from this network."))
            }
            return Promise.reject(new Error(err.error || `HTTP ${res.status}`))
          })
        }
        return res.json()
      })
      .then((message) => {
        input.value = ""
        append(message)
        setStatus("")
      })
      .catch((err) => {
        if (err && err.handled) return
        setStatus(errorMessage(err, "Message could not be sent. Please try again."), true)
      })
      .finally(() => {
        if (!banned) send.disabled = false
        input.focus()
      })
  })

  startSession()
})()
