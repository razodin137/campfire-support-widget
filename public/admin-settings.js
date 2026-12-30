(function () {
  "use strict"

  const settingsForm = document.getElementById("settings-form")
  const settingsSave = document.getElementById("settings-save")
  const settingsStatus = document.getElementById("settings-status")
  const FIELDS = [ "title", "subtitle", "launcher", "greeting", "support_email", "support_mode", "support_members", "poll_interval_ms", "ghost_auth", "ghost_url" ]
  const ghostKeyStatus = document.getElementById("ghost-key-status")

  function setMessage(text, kind) {
    settingsStatus.textContent = text || ""
    settingsStatus.className = kind ? `status ${kind}` : "status"
  }

  async function requestSettings(method, payload) {
    const response = await fetch("/admin/settings.json", {
      method,
      headers: { accept: "application/json", "content-type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload)
    })
    const data = await response.json().catch(() => ({}))
    return { ok: response.ok, data }
  }

  function fillSettings(settings) {
    if (!settings) return
    for (const key of FIELDS) {
      const field = settingsForm.elements.namedItem(key)
      if (field && settings[key] !== undefined) field.value = settings[key] || ""
    }
    if (ghostKeyStatus && settings.ghost_admin_key_configured !== undefined) {
      ghostKeyStatus.textContent = settings.ghost_admin_key_configured
        ? "Ghost Admin API key is configured on the bridge."
        : "GHOST_ADMIN_API_KEY is not set in the bridge environment yet; Ghost login will not work until it is."
    }
  }

  async function loadSettings() {
    settingsSave.disabled = true
    setMessage("Loading…", "")
    try {
      const result = await requestSettings("GET")
      if (!result.ok) {
        setMessage(result.data.error || "Could not load settings. Reload to try again.", "error")
        return
      }
      fillSettings(result.data.settings)
      setMessage("", "")
      settingsSave.disabled = false
    } catch {
      setMessage("Could not reach the bridge. Check your connection and reload.", "error")
    }
  }

  settingsForm.addEventListener("submit", async (event) => {
    event.preventDefault()
    const payload = {}
    for (const key of FIELDS) {
      const field = settingsForm.elements.namedItem(key)
      if (field) payload[key] = field.value.trim()
    }
    settingsSave.disabled = true
    setMessage("Saving…", "")
    try {
      const result = await requestSettings("POST", payload)
      if (!result.ok) {
        setMessage(result.data.error || "Could not save settings. Try again.", "error")
        return
      }
      fillSettings(result.data.settings)
      setMessage("Saved. New widget loads will use these settings.", "ok")
    } catch {
      setMessage("Could not reach the bridge. Check your connection and try again.", "error")
    } finally {
      settingsSave.disabled = false
    }
  })

  loadSettings()
})()
