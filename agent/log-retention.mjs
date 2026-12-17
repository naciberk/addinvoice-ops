/**
 * Log saklama süresi (17 Ara 2026) — bağımsız izleyiciden (watchdog.mjs, cron, 15 dakikada bir) her gün 03:45'ten sonra bir kez çağrılır.
 *
 * NEDEN: yedek çalışma geçmişi, ajan denetim kaydı, ops denetim kaydı ve veritabanı sağlık raporları yıllarca birikmesin; en çok 60 gün tutulur
 * (zamanlayıcı çalışma kayıtları cron-engine.mjs'te zaten 30 gün). Düz metin günlükler (runs.log, tick.log, watchdog.log …) logrotate ile döner
 * (deploy/logrotate-addinvoice-cron).
 *
 * NE YAPAR (yalnızca BU dosyalardaki ESKİ satırları/dosyaları siler; başka hiçbir şeye dokunmaz):
 *   • yedek geçmişi  /var/lib/addinvoice-backup/history.jsonl   → `ts` 60 günden eski satırlar
 *   • ajan denetimi   /var/log/addinvoice-ops/agent-audit.jsonl  → `ts` 60 günden eski satırlar
 *   • ops denetimi    <OPS_DATA_DIR>/audit.jsonl                 → `ts` 60 günden eski satırlar (hash zinciri korunur: kalan ilk kaydın `prev`'i
 *                                                                  yeni başlangıç çıpası sayılır; lib/audit.ts bunu kabul eder; son kayıt hep kalır: sıradaki kaydın `prev` hash'i ve `seq` numarası ondan okunur)
 *   • DB sağlık raporu /var/log/addinvoice-db-health/YYYY-MM-DD.txt(.warn) → adındaki tarih 60 günden eski dosyalar
 * Dosya yeniden yazılırken sahibi/izinleri korunur, yazma atomiktir (geçici dosya + rename) ve okuma ile yazma arasında dosya değiştiyse o gün
 * ATLANIR (yarın yeniden denenir) — canlı eklemeyi asla ezmez.
 * Durum: /var/lib/addinvoice-ops/log-retention-state.json
 */
import fs from "node:fs"
import path from "node:path"
import * as BE from "./backup-engine.mjs"

const TZ = "Europe/Copenhagen"
const DAY = 86_400_000
export const RETENTION_DAYS = 60
export const RUN_AT = { hour: 3, minute: 45 }
const STATE_FILE = process.env.ALR_STATE || "/var/lib/addinvoice-ops/log-retention-state.json"

/** Temizlenen depolar. Yollar ortam değişkeniyle değiştirilebilir (test). */
export function stores() {
  const opsData = process.env.OPS_DATA_DIR || "/var/lib/addinvoice-ops/data"
  return [
    { id: "backup-history", label: "Yedek çalışma geçmişi", kind: "jsonl", target: process.env.ALR_BACKUP_HISTORY || `${BE.STATE}/history.jsonl`, days: RETENTION_DAYS, keepLast: 0 },
    { id: "agent-audit", label: "Ajan denetim kaydı", kind: "jsonl", target: process.env.ALR_AGENT_AUDIT || "/var/log/addinvoice-ops/agent-audit.jsonl", days: RETENTION_DAYS, keepLast: 0 },
    { id: "ops-audit", label: "Ops denetim kaydı (giriş/eylem)", kind: "jsonl", target: process.env.ALR_OPS_AUDIT || path.join(opsData, "audit.jsonl"), days: RETENTION_DAYS, keepLast: 1 },
    { id: "db-health", label: "Veritabanı sağlık raporları", kind: "dated-files", target: process.env.ALR_DB_HEALTH || "/var/log/addinvoice-db-health", days: RETENTION_DAYS, keepLast: 0 },
  ]
}

const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, "utf8")) } catch { return d } }
function writeJson(f, obj) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o750 })
  const tmp = f + ".tmp-" + process.pid
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o640 })
  fs.renameSync(tmp, f)
}
function localParts(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) }
}

/** Kronolojik JSONL dosyasında `cutoffMs`'den eski baştaki satırları atar. Satırın zamanı `ts` alanıdır; `ts`'siz/bozuk satır "yeni" sayılır (silinmez). */
export function pruneJsonl(file, cutoffMs, { keepLast = 0 } = {}) {
  let st
  try { st = fs.statSync(file) } catch { return { removed: 0, kept: 0, freed: 0, note: "dosya yok" } }
  const raw = fs.readFileSync(file, "utf8")
  const lines = raw.split("\n").filter(Boolean)
  let i = 0
  while (i < lines.length) {
    let t = NaN
    try { t = Date.parse(JSON.parse(lines[i]).ts) } catch { /* bozuk satır: dur */ }
    if (!Number.isFinite(t) || t >= cutoffMs) break
    i++
  }
  i = Math.min(i, Math.max(0, lines.length - keepLast))
  if (i === 0) return { removed: 0, kept: lines.length, freed: 0 }
  const body = lines.slice(i).join("\n") + (lines.length - i ? "\n" : "")
  const st2 = fs.statSync(file)
  if (st2.mtimeMs !== st.mtimeMs || st2.size !== st.size) return { removed: 0, kept: lines.length, freed: 0, note: "dosya o sırada değişti — yarın yeniden denenir" }
  const tmp = `${file}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, body, { mode: st.mode & 0o777 })
    try { fs.chownSync(tmp, st.uid, st.gid) } catch { /* root değilsek sahibi zaten biziz */ }
    fs.chmodSync(tmp, st.mode & 0o777)
    const st3 = fs.statSync(file)
    if (st3.mtimeMs !== st.mtimeMs || st3.size !== st.size) { fs.unlinkSync(tmp); return { removed: 0, kept: lines.length, freed: 0, note: "dosya o sırada değişti — yarın yeniden denenir" } }
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* yok */ }
    throw e
  }
  return { removed: i, kept: lines.length - i, freed: Math.max(0, st.size - Buffer.byteLength(body)) }
}

/** `YYYY-MM-DD.txt` / `YYYY-MM-DD.txt.warn` gibi adında tarih olan dosyaları, tarihi `cutoffMs`'den eskiyse siler. */
export function pruneDatedFiles(dir, cutoffMs) {
  let names
  try { names = fs.readdirSync(dir) } catch { return { removed: 0, kept: 0, freed: 0, note: "klasör yok" } }
  let removed = 0, kept = 0, freed = 0
  for (const n of names) {
    const m = /^(\d{4})-(\d{2})-(\d{2})\.txt(\.warn)?$/.exec(n)
    if (!m) continue
    const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    if (t < cutoffMs) {
      try { const sz = fs.statSync(path.join(dir, n)).size; fs.unlinkSync(path.join(dir, n)); removed++; freed += sz } catch { /* yarın */ }
    } else kept++
  }
  return { removed, kept, freed }
}

export function run({ now = new Date(), onlyId = null } = {}) {
  const out = []
  for (const s of stores()) {
    if (onlyId && s.id !== onlyId) continue
    const cutoff = now.getTime() - s.days * DAY
    try {
      const r = s.kind === "jsonl" ? pruneJsonl(s.target, cutoff, { keepLast: s.keepLast }) : pruneDatedFiles(s.target, cutoff)
      out.push({ id: s.id, label: s.label, days: s.days, ...r })
    } catch (e) {
      out.push({ id: s.id, label: s.label, days: s.days, removed: 0, kept: 0, freed: 0, error: String(e.message).slice(0, 160) })
    }
  }
  return out
}

/** watchdog'dan: günde bir kez, 03:45'ten sonraki ilk turda. */
export function tick({ now = new Date() } = {}) {
  const lp = localParts(now)
  const state = readJson(STATE_FILE, {}) ?? {}
  if (lp.date === state.lastRunDate || lp.hour * 60 + lp.minute < RUN_AT.hour * 60 + RUN_AT.minute) return { log: null }
  const results = run({ now })
  const removed = results.reduce((a, r) => a + r.removed, 0)
  const errors = results.filter((r) => r.error)
  writeJson(STATE_FILE, { lastRunDate: lp.date, lastRunAt: now.getTime(), results, errors: errors.length })
  return { log: `log-saklama silinen=${removed}${errors.length ? " HATA: " + errors.map((e) => `${e.id}(${e.error})`).join(",") : ""}` }
}

/** Elle çalıştırma (ops "Şimdi çalıştır"): hemen temizler, durumu günceller ama bugünkü planlı çalışmayı engellemez. */
export function runNow({ now = new Date() } = {}) {
  const results = run({ now })
  const state = readJson(STATE_FILE, {}) ?? {}
  writeJson(STATE_FILE, { ...state, lastRunAt: now.getTime(), results, errors: results.filter((r) => r.error).length })
  return results
}

/** Ops → Zamanlanmış görevler → Yerleşik görevler için. */
export function describe(now = new Date()) {
  const state = readJson(STATE_FILE, {}) ?? {}
  const sch = BE.normalizeSchedule({ kind: "every", unit: "days", n: 1, hour: RUN_AT.hour, minute: RUN_AT.minute })
  const results = Array.isArray(state.results) ? state.results : []
  const removed = results.reduce((a, r) => a + (r.removed || 0), 0)
  const bad = results.filter((r) => r.error || (r.note && /değişti/.test(r.note)))
  return [{
    id: "log-retention",
    name: "Log temizliği (saklama süresi)",
    description: `Eski kayıtları siler, böylece günlükler şişmez: yedek çalışma geçmişi, ajan ve ops denetim kayıtları, veritabanı sağlık raporları — en çok ${RETENTION_DAYS} gün tutulur. Zamanlayıcı çalışma kayıtları 30 gün (zamanlayıcı kendisi temizler, her gün 04:17); runs.log/tick.log/watchdog.log gibi düz günlükler logrotate ile haftalık döner (en çok 6–8 hafta).`,
    host: "izleyici (watchdog) içinde — 15 dakikada bir tetiklenir, günde bir kez çalışır",
    schedule: "Her gün 03:45 (Danimarka saati)",
    expr: "45 3 * * *",
    enabled: true,
    next: BE.nextRuns(sch, now, 1).map((d) => d.toISOString())[0] ?? null,
    last: state.lastRunAt
      ? { at: new Date(state.lastRunAt).toISOString(), outcome: bad.length ? "warn" : "ok", note: `${removed} eski kayıt/dosya silindi${bad.length ? " · " + bad.map((r) => `${r.label}: ${r.error ?? r.note}`).join("; ") : ""}` }
      : { at: null, outcome: null, note: "henüz çalışmadı (ilk çalışma bir sonraki 03:45'te)" },
    details: results.map((r) => `${r.label}: ${r.days} gün — ${r.removed} silindi, ${r.kept} kaldı`),
  }]
}
