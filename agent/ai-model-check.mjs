/**
 * AI-model-kontrol (15 Dec 2026) — bağımsız izleyiciden (watchdog.mjs, cron, 15 dakikada bir) çağrılır; ops uygulaması çökse de çalışır.
 *
 * NEDEN: 14 Dec 2026'da OpenAI `gpt-5-mini`'yi kapattı (404 "deprecated"). Ayar System Settings'te kaldı, yedek zincir (Google) sessizce devreye girdi
 * ve bilag taramaları aylarca çok daha zayıf bir modelle çalıştı — kimse fark etmedi (`GET /v1/models/<id>` kapanmış modelde bile 200 döner;
 * tek güvenilir sınama gerçek bir sohbet çağrısıdır).
 *
 * NE YAPAR:
 *   • System Settings'teki (ve .env'deki) her AI modeli için 1 jetonluk GERÇEK bir çağrı yapar: bilag-scanning (OpenAI/Google/Mistral),
 *     Luca sohbeti (Gemini/Groq), Digitalt Arkiv OCR. Yanıtı sınıflar: çalışıyor / MODEL KAPANMIŞ (404, deprecated, decommissioned …) /
 *     anahtar sorunu (401/403) / kota (429) / ulaşılamadı (5xx, ağ — kesin sonuç sayılmaz, bir kez daha denenir).
 *   • Kapanmış modeller için sağlayıcının model listesinden AYNI sınıfta (mini/nano, flash/flash-lite/pro …) en yeni kararlı modeli ÖNERİR.
 *     Hiçbir şeyi KENDİSİ DEĞİŞTİRMEZ — modeli değiştirmek System Settings'ten (60 sn içinde, deploy gerekmez) insanın işidir.
 *   • GÜNLÜK E-POSTA: yedek günlük özetinden 10 dk sonra (yedek bildirimi kapalıysa 07:40), tüm modellerin tablosu. Yalnız sorun varsa da seçilebilir.
 *   • ANLIK UYARI: her 6 saatte bir sessiz kontrol; bir model YENİ kapanırsa/bozulursa hemen e-posta, düzelince "düzeldi" e-postası.
 * Ayarlar (isteğe bağlı): /etc/addinvoice-ops/ai-model-check.json  { enabled, hour, minute, onlyOnProblems, recheckHours, recipients[] }.
 * Durum: /var/lib/addinvoice-ops/ai-model-state.json. API anahtarları ASLA yazılmaz/loglanmaz (hata metinleri kısaltılır, anahtar içermez).
 */
import fs from "node:fs"
import path from "node:path"
import * as BE from "./backup-engine.mjs"

const STATE_FILE = "/var/lib/addinvoice-ops/ai-model-state.json"
const CFG_FILE = "/etc/addinvoice-ops/ai-model-check.json"
const TZ = "Europe/Copenhagen"
const HOUR = 3600_000

/** Sistemin kullandığı modeller. `def` = uygulamadaki varsayılan (ayar boşsa kullanılan). */
export const TARGETS = [
  { id: "scan-anthropic", label: "Bilag-scanning — Claude (birincil)", provider: "anthropic", modelKey: "ANTHROPIC_MODEL_NAME", keyKey: "ANTHROPIC_API_KEY", def: "claude-haiku-5-5" },
  { id: "scan-openai", label: "Bilag-scanning — OpenAI (ikincil)", provider: "openai", modelKey: "OPENAI_MODEL_NAME", keyKey: "OPENAI_API_KEY", def: "gpt-4o-mini" },
  { id: "scan-google", label: "Bilag-scanning — Google (yedek)", provider: "google", modelKey: "GOOGLE_MODEL_NAME", keyKey: "GOOGLE_API_KEY", def: "gemini-2.5-flash" },
  { id: "scan-mistral", label: "Bilag-scanning — Mistral (yedek)", provider: "mistral", modelKey: "MISTRAL_MODEL_NAME", keyKey: "MISTRAL_API_KEY", def: "mistral-medium-latest" },
  { id: "luca-gemini", label: "Luca sohbet — Gemini", provider: "google", modelKey: "LUCA_GEMINI_MODEL", keyKey: "GOOGLE_API_KEY", def: "gemini-2.5-flash" },
  { id: "luca-groq", label: "Luca sohbet — Groq (yedek)", provider: "groq", modelKey: "LUCA_GROQ_MODEL", keyKey: "GROQ_API_KEY", def: "openai/gpt-oss-120b" },
  { id: "vault-ocr", label: "Digitalt Arkiv — OCR", provider: "google", modelKey: "DOCUMENT_VAULT_OCR_MODEL", keyKey: "DOCUMENT_VAULT_OCR_API_KEY", def: "gemini-2.5-flash-lite" },
]
/** watchdog.mjs'in sistem ayarlarından okuyacağı anahtarlar. */
export const SETTING_KEYS = [...new Set(TARGETS.flatMap((t) => [t.modelKey, t.keyKey]))]

const BASE = { openai: "https://api.openai.com/v1", mistral: "https://api.mistral.ai/v1", groq: "https://api.groq.com/openai/v1", google: "https://generativelanguage.googleapis.com/v1beta", anthropic: "https://api.anthropic.com/v1" }
const PROVIDER_NAME = { openai: "OpenAI", google: "Google Gemini", mistral: "Mistral", groq: "Groq", anthropic: "Anthropic Claude" }

const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, "utf8")) } catch { return d } }
function writeJson(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o750 })
  const tmp = f + ".tmp-" + process.pid
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o640 })
  fs.renameSync(tmp, f)
}
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function localParts(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) }
}

// ── Sınama ───────────────────────────────────────────────────────────────────
const GONE_RE = /not found|no longer|deprecat|decommission|does not exist|unknown model|invalid model|model_not_found|not supported|has been (shut ?down|retired|removed)|is not available|unsupported model/i
const clip = (s) => String(s ?? "").replace(/\s+/g, " ").slice(0, 220)

/** Gerçek, 1 jetonluk bir çağrı. Dönüş: { status: "ok"|"gone"|"auth"|"limit"|"unreachable", http, message } */
export async function probe(provider, apiKey, model) {
  const attempt = async () => {
    let url, headers, body
    if (provider === "google") {
      url = `${BASE.google}/models/${encodeURIComponent(model)}:generateContent`
      headers = { "content-type": "application/json", "x-goog-api-key": apiKey }
      body = { contents: [{ parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 16 } }
    } else if (provider === "anthropic") {
      url = `${BASE.anthropic}/messages`
      headers = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
      body = { model, max_tokens: 8, messages: [{ role: "user", content: "ping" }] }
    } else {
      url = `${BASE[provider]}/chat/completions`
      headers = { "content-type": "application/json", authorization: `Bearer ${apiKey}` }
      body = { model, messages: [{ role: "user", content: "ping" }], ...(provider === "openai" ? { max_completion_tokens: 16 } : { max_tokens: 8 }) }
    }
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(25_000) })
    const text = await r.text().catch(() => "")
    let msg = ""
    try { const j = JSON.parse(text); msg = j?.error?.message ?? j?.message ?? j?.error ?? "" } catch { msg = text }
    msg = clip(typeof msg === "string" ? msg : JSON.stringify(msg))
    if (r.ok) return { status: "ok", http: r.status, message: "" }
    if (r.status === 404 || ((r.status === 400 || r.status === 410) && GONE_RE.test(msg))) return { status: "gone", http: r.status, message: msg }
    if (r.status === 401 || r.status === 403) return { status: "auth", http: r.status, message: msg }
    if (r.status === 429) return { status: "limit", http: r.status, message: msg }
    return { status: "unreachable", http: r.status, message: msg }
  }
  try {
    let r = await attempt()
    if (r.status === "unreachable") { await sleep(5000); r = await attempt() } // 5xx / dalgalanma: kesin sonuç sayılmadan bir kez daha
    return r
  } catch (e) {
    await sleep(5000)
    try { return await attempt() } catch (e2) { return { status: "unreachable", http: 0, message: clip(e2?.name === "TimeoutError" ? "zaman aşımı" : e2?.message) } }
  }
}

async function listModels(provider, apiKey) {
  try {
    if (provider === "google") {
      const out = []
      let token = ""
      for (let i = 0; i < 5; i++) {
        const r = await fetch(`${BASE.google}/models?pageSize=200${token ? `&pageToken=${token}` : ""}`, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(20_000) })
        if (!r.ok) return null
        const j = await r.json()
        for (const m of j.models ?? []) if ((m.supportedGenerationMethods ?? []).includes("generateContent")) out.push(String(m.name).replace(/^models\//, ""))
        token = j.nextPageToken || ""
        if (!token) break
      }
      return out
    }
    const r = provider === "anthropic"
      ? await fetch(`${BASE.anthropic}/models?limit=100`, { headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, signal: AbortSignal.timeout(20_000) })
      : await fetch(`${BASE[provider]}/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(20_000) })
    if (!r.ok) return null
    const j = await r.json()
    return (j.data ?? []).map((m) => String(m.id))
  } catch { return null }
}

// ── Öneri: aynı sınıfta en yeni kararlı model ────────────────────────────────
const ver = (id) => { const m = String(id).match(/(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : 0 }
function candidates(provider, current, ids) {
  const cur = String(current || "")
  if (!ids?.length) return []
  const top = (arr, n = 3) => [...new Set(arr)].slice(0, n)
  if (provider === "openai") {
    const tier = /nano/.test(cur) ? "nano" : "mini"
    return top(ids.filter((i) => new RegExp(`^gpt-\\d+(\\.\\d+)?-${tier}$`).test(i)).sort((a, b) => ver(b) - ver(a)))
  }
  if (provider === "google") {
    const tier = /flash-lite/.test(cur) ? "flash-lite" : /pro/.test(cur) ? "pro" : "flash"
    return top(ids.filter((i) => new RegExp(`^gemini-\\d+(\\.\\d+)?-${tier}$`).test(i)).sort((a, b) => ver(b) - ver(a)))
  }
  if (provider === "mistral") {
    const tier = /small/.test(cur) ? "small" : /large/.test(cur) ? "large" : "medium"
    const own = ids.filter((i) => i === `mistral-${tier}-latest`)
    return own.length ? own : top(ids.filter((i) => /^mistral-(small|medium|large)-latest$/.test(i)))
  }
  if (provider === "anthropic") {
    const tier = /sonnet/.test(cur) ? "sonnet" : /opus/.test(cur) ? "opus" : "haiku"
    const v = (id) => { const m = String(id).match(/^claude-\w+-(\d+)(?:-(\d+))?$/); return m ? Number(m[1]) + Number(m[2] ?? 0) / 100 : 0 }
    return top(ids.filter((i) => new RegExp(`^claude-${tier}-\\d+(-\\d+)?$`).test(i)).sort((a, b) => v(b) - v(a)))
  }
  if (provider === "groq") {
    return top(ids.filter((i) => /(gpt-oss|llama-3\.3|llama-4)/.test(i) && !/guard|whisper|tts|distil/.test(i)).sort((a, b) => (/gpt-oss/.test(a) ? 0 : 1) - (/gpt-oss/.test(b) ? 0 : 1) || b.localeCompare(a)))
  }
  return []
}

/** Tüm hedefleri sınar. vals = System Settings + .env değerleri (anahtarlar ve model adları). */
export async function runCheck(vals) {
  const results = []
  const listCache = new Map()
  for (const t of TARGETS) {
    const apiKey = vals[t.keyKey] || ""
    const model = (vals[t.modelKey] || "").trim() || t.def
    const usingDefault = !(vals[t.modelKey] || "").trim()
    if (!apiKey) { results.push({ ...t, model, usingDefault, status: "skip", message: "API anahtarı tanımlı değil — kullanılmıyor" }); continue }
    const p = await probe(t.provider, apiKey, model)
    const r = { id: t.id, label: t.label, provider: t.provider, modelKey: t.modelKey, model, usingDefault, status: p.status, http: p.http, message: p.message, suggestions: [] }
    if (p.status === "gone" || p.status === "ok") {
      const ck = `${t.provider}:${apiKey.slice(-6)}`
      if (!listCache.has(ck)) listCache.set(ck, await listModels(t.provider, apiKey))
      const ids = listCache.get(ck)
      if (ids) {
        r.suggestions = candidates(t.provider, model, ids)
        r.inList = t.provider === "openai" || t.provider === "google" || t.provider === "groq" || t.provider === "mistral" || t.provider === "anthropic" ? ids.includes(model) : null
        if (p.status === "ok") r.newer = r.suggestions.filter((s) => s !== model && ver(s) > ver(model)).slice(0, 1)
      }
    }
    results.push(r)
  }
  return results
}

// ── E-posta ──────────────────────────────────────────────────────────────────
const STATUS_TXT = { ok: "✓ çalışıyor", gone: "✗ MODEL KAPANMIŞ", auth: "✗ anahtar sorunu", limit: "~ kota/limit", unreachable: "~ ulaşılamadı", skip: "— kullanılmıyor" }
const STATUS_COLOR = { ok: "#15803d", gone: "#b91c1c", auth: "#b91c1c", limit: "#b45309", unreachable: "#b45309", skip: "#6b7280" }
const th = (c) => `<th style="text-align:left;padding:6px 8px;border-bottom:2px solid #ddd;background:#f6f6f6;font-weight:600">${esc(c)}</th>`
const td = (c, color) => `<td style="padding:6px 8px;border-bottom:1px solid #eee;vertical-align:top;${color ? `color:${color};font-weight:600;` : ""}">${esc(c)}</td>`
const FOOT = "AddInvoice AI-model kontrolü (sunucuda bağımsız izleyici). Ayar: /etc/addinvoice-ops/ai-model-check.json · Model değiştirme: Admin → System Settings (60 sn içinde geçerli, deploy gerekmez)."

const isBad = (r) => r.status === "gone" || r.status === "auth"
function note(r) {
  if (r.status === "gone") return `${r.message || "model artık yok"}${r.suggestions.length ? ` → ÖNERİ: ${r.suggestions[0]}${r.suggestions[1] ? ` (alternatif: ${r.suggestions.slice(1).join(", ")})` : ""}` : " → liste alınamadı, sağlayıcının model sayfasına bakın"}`
  if (r.status === "auth") return `${r.message || "anahtar reddedildi"} — API anahtarını/faturalamayı kontrol edin`
  if (r.status === "limit") return `${r.message || "429"} — model var, ama kota/limit doldu`
  if (r.status === "unreachable") return `${r.message || "HTTP " + r.http} — geçici olabilir, kesin sonuç değil`
  if (r.status === "ok") return `${r.usingDefault ? "(ayar boş → uygulama varsayılanı) " : ""}${r.newer?.length ? `daha yeni model var: ${r.newer[0]} (zorunlu değil — önce Demo'da test edin)` : ""}`.trim()
  return r.message || ""
}
function howTo(r) {
  const s = r.suggestions?.[0]
  return `• ${r.label}: Admin → System Settings → «${r.modelKey}» = ${s ?? "<yeni model>"}  (şu an: ${r.model}). Değiştirmeden önce: cd /var/www/addinvoice && npx tsx scripts/demo-model-bench.ts "${r.provider === "google" ? "google" : r.provider}:${s ?? "MODEL"}" — sınıflandırma doğruluğunu AddInvoice Demo bilagleriyle ölçer.`
}

function buildMail(results, title, date) {
  const bad = results.filter(isBad)
  const warn = results.filter((r) => r.status === "limit" || r.status === "unreachable")
  const subject = `${title}: ${bad.length ? `${bad.length} model KAPANMIŞ/bozuk` : warn.length ? "çalışıyor, ama uyarı var" : "tüm AI modelleri çalışıyor"} (${date})`
  const rows = `<tr>${th("Amaç")}${th("Sağlayıcı")}${th("Model")}${th("Durum")}${th("Not / öneri")}</tr>` + results.map((r) => `<tr>${td(r.label)}${td(PROVIDER_NAME[r.provider])}${td(r.model)}${td(STATUS_TXT[r.status], STATUS_COLOR[r.status])}${td(note(r))}</tr>`).join("")
  const intro = bad.length
    ? ["Aşağıdaki modeller çalışmıyor — sistem yedek modele düşmüş olabilir (daha zayıf sonuç, sessizce). Önerilen model aynı sınıftaki en yeni kararlı modeldir; değiştirmeden önce Demo'da ölçün."]
    : ["Tüm yapılandırılmış AI modelleri 1 jetonluk gerçek çağrıyla sınandı."]
  const textLines = [...intro, "", ...results.map((r) => `${STATUS_TXT[r.status]} | ${r.label} | ${PROVIDER_NAME[r.provider]} ${r.model}${note(r) ? " | " + note(r) : ""}`), ...(bad.length ? ["", "Ne yapmalı:", ...bad.filter((r) => r.status === "gone").map(howTo)] : [])]
  const howHtml = bad.some((r) => r.status === "gone") ? `<p style="margin:12px 0 4px;font-weight:600">Ne yapmalı?</p>${bad.filter((r) => r.status === "gone").map((r) => `<p style="margin:4px 0;font-size:13px">${esc(howTo(r))}</p>`).join("")}` : ""
  const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;max-width:900px;color:#111"><h2 style="margin:0 0 12px">${esc(subject)}</h2>${intro.map((l) => `<p style="margin:6px 0">${esc(l)}</p>`).join("")}<table style="border-collapse:collapse;width:100%;font-size:13px;margin-top:10px">${rows}</table>${howHtml}<hr style="margin-top:18px"><p style="color:#888;font-size:12px">${esc(FOOT)}</p></div>`
  return { subject, text: textLines, html, bad, warn }
}

// ── Ayarlar ve zamanlama ─────────────────────────────────────────────────────
function loadCfg() {
  const c = readJson(CFG_FILE, {}) ?? {}
  const notify = (() => { try { return BE.loadNotify() } catch { return null } })()
  // Varsayılan saat = yedek günlük özetinin 10 dk sonrası (yedek özeti kapalıysa 07:40)
  let hour = 7, minute = 40
  if (notify?.configured && notify.daily?.enabled) { const t = notify.daily.hour * 60 + notify.daily.minute + 10; hour = Math.floor(t / 60) % 24; minute = t % 60 }
  return {
    enabled: c.enabled !== false,
    hour: Number.isInteger(c.hour) ? c.hour : hour,
    minute: Number.isInteger(c.minute) ? c.minute : minute,
    onlyOnProblems: c.onlyOnProblems === true,
    recheckHours: Number(c.recheckHours) > 0 ? Number(c.recheckHours) : 6,
    recipients: Array.isArray(c.recipients) && c.recipients.length ? c.recipients : (notify?.recipients ?? []),
  }
}

/** watchdog'dan çağrılır. loadKeys(keys) → { KEY: değer }. */
export async function tick({ sendEmail, loadKeys, fallbackTo, now = new Date() }) {
  const cfg = loadCfg()
  if (!cfg.enabled) return { log: null }
  const to = cfg.recipients.length ? cfg.recipients : fallbackTo ? [fallbackTo] : []
  if (!to.length) return { log: "ai-model: alıcı yok" }
  const nowMs = now.getTime()
  const lp = localParts(now)
  const state = readJson(STATE_FILE, {}) ?? {}
  state.alerted ??= {}
  const dailyDue = lp.date !== state.lastDaily && lp.hour * 60 + lp.minute >= cfg.hour * 60 + cfg.minute
  const recheckDue = !state.lastCheckAt || nowMs - state.lastCheckAt >= cfg.recheckHours * HOUR
  if (!dailyDue && !recheckDue) return { log: null }

  const log = []
  const vals = await loadKeys(SETTING_KEYS)
  const results = await runCheck(vals)
  state.lastCheckAt = nowMs
  state.lastResults = results.map((r) => ({ id: r.id, label: r.label, provider: r.provider, model: r.model, status: r.status, suggestions: r.suggestions, at: nowMs }))

  // Anlık uyarı: yeni kapanan/bozulan model
  const badNow = results.filter(isBad)
  const fresh = badNow.filter((r) => state.alerted[r.id]?.model !== r.model || state.alerted[r.id]?.status !== r.status)
  const recovered = Object.keys(state.alerted).filter((id) => !badNow.some((r) => r.id === id))
  try {
    if (fresh.length && !dailyDue) { // günlük özet zaten bu turda gidecekse ayrı uyarı gönderme
      const m = buildMail(results, "AI model uyarısı", lp.date)
      await sendEmail(to, m.subject, m.text, m.html)
      log.push(`uyarı:${fresh.length}`)
    }
    if (fresh.length) for (const r of fresh) state.alerted[r.id] = { model: r.model, status: r.status, at: nowMs }
    if (recovered.length) {
      if (!dailyDue) { const subject = `AI model düzeldi: ${recovered.length} model`; await sendEmail(to, subject, ["Önceden bildirilen sorunlar giderildi:", ...recovered.map((id) => `• ${TARGETS.find((t) => t.id === id)?.label ?? id}`)]); log.push(`düzeldi:${recovered.length}`) }
      for (const id of recovered) delete state.alerted[id]
    }
    if (dailyDue) {
      if (!cfg.onlyOnProblems || badNow.length || results.some((r) => r.status === "limit" || r.status === "unreachable")) {
        const m = buildMail(results, "AI model özeti", lp.date)
        await sendEmail(to, m.subject, m.text, m.html)
        log.push("günlük:gönderildi")
      }
      state.lastDaily = lp.date
    }
  } catch (e) { log.push("HATA: " + String(e.message).slice(0, 100)) }
  writeJson(STATE_FILE, state)
  return { log: log.length ? "ai-model " + log.join(" ") : null }
}

/** Ops → Zamanlanmış görevler → Yerleşik görevler için (okuma; durumu değiştirmez). */
export function describe(now = new Date()) {
  const cfg = loadCfg()
  const state = readJson(STATE_FILE, {}) ?? {}
  const pad = (x) => String(x).padStart(2, "0")
  const results = Array.isArray(state.lastResults) ? state.lastResults : []
  const bad = results.filter(isBad)
  const warn = results.filter((r) => r.status === "limit" || r.status === "unreachable")
  let next = null
  try { next = cfg.enabled ? BE.nextRuns(BE.normalizeSchedule({ kind: "cron", expr: `${cfg.minute} ${cfg.hour} * * *` }), now, 1).map((d) => d.toISOString())[0] ?? null : null } catch { /* geçersiz saat */ }
  const lastAt = state.lastCheckAt ? new Date(state.lastCheckAt).toISOString() : null
  return [{
    id: "ai-model-check",
    name: "AI model kontrolü",
    description: `System Settings'teki her AI modeli için (bilag-scanning, Luca, Digitalt Arkiv OCR) 1 jetonluk gerçek çağrı yapar; kapanmış/bozuk model bulursa aynı sınıfta yenisini önerir (hiçbir şeyi kendisi değiştirmez). Günde bir e-posta özeti (yedek özetinden 10 dk sonra) + her ${cfg.recheckHours} saatte bir sessiz kontrol; yeni sorun çıkarsa anında uyarı e-postası.`,
    host: "izleyici (watchdog) içinde — 15 dakikada bir tetiklenir",
    schedule: `Her gün ${pad(cfg.hour)}:${pad(cfg.minute)} özet e-postası (Danimarka saati) + her ${cfg.recheckHours} saatte sessiz kontrol`,
    expr: `${cfg.minute} ${cfg.hour} * * *`,
    enabled: cfg.enabled,
    next,
    last: lastAt
      ? { at: lastAt, outcome: bad.length ? "fail" : warn.length ? "warn" : "ok", note: bad.length ? `${bad.length} model kapanmış/bozuk: ${bad.map((r) => r.label).join(", ")}` : warn.length ? `çalışıyor ama ${warn.length} uyarı (kota/ulaşılamadı)` : `${results.length} model çalışıyor` }
      : { at: null, outcome: null, note: cfg.enabled ? "henüz çalışmadı" : "kapalı" },
    details: [`Alıcılar: ${cfg.recipients.length ? cfg.recipients.join(", ") : "—"}`, ...results.map((r) => `${r.label}: ${STATUS_TXT[r.status] ?? r.status} — ${r.model}`)],
  }]
}

/** Elle: mode = "print" (yalnız ekrana, e-posta yok) | "report" (şimdi e-posta; durumu değiştirmez). */
export async function sendNow({ sendEmail, loadKeys, fallbackTo, mode, now = new Date() }) {
  const cfg = loadCfg()
  const vals = await loadKeys(SETTING_KEYS)
  const results = await runCheck(vals)
  const m = buildMail(results, "AI model özeti", localParts(now).date)
  if (mode === "print") return { printed: [m.subject, ...m.text], bad: m.bad.length }
  const to = cfg.recipients.length ? cfg.recipients : fallbackTo ? [fallbackTo] : []
  if (!to.length) throw new Error("alıcı yok")
  await sendEmail(to, m.subject, m.text, m.html)
  return { sentTo: to, what: "AI model özeti", bad: m.bad.length }
}
