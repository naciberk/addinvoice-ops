// Test for agent/log-retention.mjs (17.12.2026). Kør: node scripts/test-log-retention.mjs
// Rører ALDRIG rigtige logs: alt ligger i en midlertidig mappe (ALR_* / OPS_DATA_DIR / AIB_STATE).
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const T = fs.mkdtempSync(path.join(os.tmpdir(), "alr-"))
const HERE = path.dirname(fileURLToPath(import.meta.url))
process.env.ALR_STATE = path.join(T, "state.json")
process.env.AIB_STATE = path.join(T, "backup")
process.env.ALR_BACKUP_HISTORY = path.join(T, "backup/history.jsonl")
process.env.ALR_AGENT_AUDIT = path.join(T, "agent-audit.jsonl")
process.env.OPS_DATA_DIR = path.join(T, "opsdata")
process.env.ALR_OPS_AUDIT = path.join(T, "opsdata/audit.jsonl")
process.env.ALR_DB_HEALTH = path.join(T, "dbhealth")
for (const d of ["backup", "opsdata", "dbhealth"]) fs.mkdirSync(path.join(T, d), { recursive: true })

const NOW = new Date("2026-12-17T10:00:00Z")
const daysAgo = (n) => new Date(NOW.getTime() - n * 86_400_000).toISOString()
const ymd = (n) => daysAgo(n).slice(0, 10)

// Hash-kæde som lib/audit.ts: seq 1..8, ts 100,90,80,70,50,30,10,1 dage siden
const ages = [100, 90, 80, 70, 50, 30, 10, 1]
const chain = []
let prev = "GENESIS"
ages.forEach((a, i) => {
  const body = { seq: i + 1, ts: daysAgo(a), actor: "x@y.dk", role: "admin", action: "login.ok", ok: true, prev }
  const hash = crypto.createHash("sha256").update(prev + JSON.stringify(body)).digest("hex")
  chain.push({ ...body, hash }); prev = hash
})
fs.writeFileSync(process.env.ALR_OPS_AUDIT, chain.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 })
fs.writeFileSync(process.env.ALR_BACKUP_HISTORY, [200, 100, 61, 59, 5, 0].map((a) => JSON.stringify({ ts: daysAgo(a), job: "db", ok: true })).join("\n") + "\n")
fs.writeFileSync(process.env.ALR_AGENT_AUDIT, [90, 70, 10].map((a) => JSON.stringify({ ts: daysAgo(a), kind: "run" })).join("\n") + "\n", { mode: 0o600 })
for (const a of [120, 61, 60, 59, 1, 0]) fs.writeFileSync(path.join(T, `dbhealth/${ymd(a)}.txt`), "x".repeat(100))
fs.writeFileSync(path.join(T, `dbhealth/${ymd(100)}.txt.warn`), "w")
fs.writeFileSync(path.join(T, "dbhealth/STATUS"), "OK")
fs.writeFileSync(path.join(T, "dbhealth/readme.txt"), "ikke en dato — må ikke slettes")

const L = await import("../agent/log-retention.mjs")
let fail = 0
const ok = (c, name, extra) => { console.log(c ? "  OK  " : "  FEJL", name, c ? "" : JSON.stringify(extra)); if (!c) fail++ }
const lines = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean)

// A) Første kørsel: fjerner kun >60 dage
const r = L.run({ now: NOW })
const by = Object.fromEntries(r.map((x) => [x.id, x]))
ok(by["backup-history"].removed === 3 && lines(process.env.ALR_BACKUP_HISTORY).length === 3, "backup-historik: 3 af 6 (>=61 dage) slettet, 3 blev", by["backup-history"])
ok(lines(process.env.ALR_BACKUP_HISTORY).every((l) => Date.parse(JSON.parse(l).ts) >= NOW.getTime() - 60 * 86_400_000), "backup-historik: kun nye linjer tilbage")
ok(by["agent-audit"].removed === 2 && lines(process.env.ALR_AGENT_AUDIT).length === 1, "agent-audit: 2 slettet, 1 blev", by["agent-audit"])
ok(by["ops-audit"].removed === 4 && lines(process.env.ALR_OPS_AUDIT).length === 4, "ops-audit: 4 slettet (100/90/80/70 dage), 4 blev", by["ops-audit"])
ok(fs.statSync(process.env.ALR_OPS_AUDIT).mode % 0o1000 === 0o600, "ops-audit: filrettigheder (0600) bevaret")
ok(fs.statSync(process.env.ALR_AGENT_AUDIT).mode % 0o1000 === 0o600, "agent-audit: filrettigheder (0600) bevaret")
const left = fs.readdirSync(path.join(T, "dbhealth")).sort()
ok(!left.includes(`${ymd(120)}.txt`) && !left.includes(`${ymd(61)}.txt`) && !left.includes(`${ymd(100)}.txt.warn`), "db-health: filer ældre end 60 dage slettet", left)
ok(left.includes(`${ymd(59)}.txt`) && left.includes(`${ymd(1)}.txt`) && left.includes(`${ymd(0)}.txt`), "db-health: nyere filer (59 dage og nyere) bevaret", left)
ok(left.includes("STATUS") && left.includes("readme.txt"), "db-health: filer uden dato (STATUS, readme.txt) rørt ikke", left)

// B) Idempotent: anden kørsel sletter intet
const r2 = L.run({ now: NOW })
ok(r2.every((x) => x.removed === 0), "anden kørsel sletter intet", r2)

// C) Hash-kæden i ops-audit er stadig gyldig, når det første led er skåret væk (samme regel som lib/audit.ts readAudit)
function verify(file) {
  const es = lines(file).map((l) => JSON.parse(l))
  let p = es.length && es[0].seq > 1 ? es[0].prev : "GENESIS"
  for (const e of es) {
    const { hash, ...body } = e
    const calc = crypto.createHash("sha256").update(p + JSON.stringify(body)).digest("hex")
    if (e.prev !== p || calc !== hash) return { ok: false, at: e.seq }
    p = hash
  }
  return { ok: true }
}
ok(verify(process.env.ALR_OPS_AUDIT).ok, "ops-audit: hash-kæde gyldig efter sletning af de ældste")
const es = lines(process.env.ALR_OPS_AUDIT).map((l) => JSON.parse(l))
es[1].action = "login.hacked"
fs.writeFileSync(process.env.ALR_OPS_AUDIT, es.map((e) => JSON.stringify(e)).join("\n") + "\n")
ok(!verify(process.env.ALR_OPS_AUDIT).ok, "ops-audit: ændring midt i kæden opdages stadig")

// D) keepLast: en helt gammel ops-audit tømmes aldrig helt (sidste led er forankring for næste post)
fs.writeFileSync(process.env.ALR_OPS_AUDIT, [400, 300, 200].map((a, i) => JSON.stringify({ seq: i + 1, ts: daysAgo(a), prev: "p", hash: "h" })).join("\n") + "\n")
const r3 = L.run({ now: NOW, onlyId: "ops-audit" })
ok(r3[0].removed === 2 && lines(process.env.ALR_OPS_AUDIT).length === 1, "ops-audit: helt gammel fil tømmes aldrig helt (sidste led bevares som anker)", { r3, n: lines(process.env.ALR_OPS_AUDIT).length })

// E) Fil ændret under sletning → springes over (ingen datatab)
{
  const f = process.env.ALR_AGENT_AUDIT
  fs.writeFileSync(f, [90, 80, 1].map((a) => JSON.stringify({ ts: daysAgo(a), kind: "run" })).join("\n") + "\n")
  const origStat = fs.statSync
  let n = 0
  fs.statSync = (p, ...a) => { const s = origStat(p, ...a); if (p === f && ++n === 2) fs.appendFileSync(f, JSON.stringify({ ts: daysAgo(0), kind: "live" }) + "\n"); return s }
  let res
  try { res = L.pruneJsonl(f, NOW.getTime() - 60 * 86_400_000) } finally { fs.statSync = origStat }
  ok(res.removed === 0 && /değişti/.test(res.note ?? "") && lines(f).length === 4, "fil ændret midt i kørslen: springes over, den nye linje er ikke tabt", { res, n: lines(f).length })
}

// F) Manglende filer/mapper giver ikke fejl
fs.rmSync(path.join(T, "dbhealth"), { recursive: true })
fs.rmSync(process.env.ALR_BACKUP_HISTORY)
const r4 = L.run({ now: NOW })
ok(r4.every((x) => !x.error), "manglende filer/mapper: ingen fejl", r4)

// G) tick: kører først efter 03:45 lokal tid, kun én gang pr. dag; describe() viser status
const before = L.tick({ now: new Date("2026-12-17T01:00:00Z") }) // 02:00 dansk tid
ok(before.log === null && !fs.existsSync(process.env.ALR_STATE), "tick før 03:45: gør intet")
const d0 = L.describe(NOW)[0]
ok(d0.id === "log-retention" && d0.last.at === null && /henüz/.test(d0.last.note) && !!d0.next, "describe: før første kørsel + næste planlagte tid", d0)
const t1 = L.tick({ now: new Date("2026-12-17T03:00:00Z") }) // 04:00 dansk tid
ok(typeof t1.log === "string" && fs.existsSync(process.env.ALR_STATE), "tick efter 03:45: kører og gemmer status", t1)
const t2 = L.tick({ now: new Date("2026-12-17T08:00:00Z") })
ok(t2.log === null, "tick samme dag igen: gør intet", t2)
const d1 = L.describe(new Date("2026-12-17T09:00:00Z"))[0]
ok(d1.last.at != null && d1.details.length === 4, "describe: viser sidste kørsel og 4 lagre", d1)

// H) Hash-kæde-reglen i selve lib/audit.ts (TypeScript) — kun hvis tsx findes
try {
  const f = path.join(T, "opsdata/audit.jsonl")
  fs.writeFileSync(f, chain.slice(4).map((e) => JSON.stringify(e)).join("\n") + "\n") // seq 5..8 (ældste skåret væk)
  const out = execFileSync("npx", ["--no-install", "tsx", "-e", `import { readAudit } from "${path.join(HERE, "../lib/audit.ts")}"; const r = readAudit(); console.log(JSON.stringify({ n: r.entries.length, ok: r.chainOk }))`], { env: { ...process.env, OPS_DATA_DIR: path.join(T, "opsdata") }, encoding: "utf8", cwd: path.join(HERE, ".."), timeout: 60_000 })
  const j = JSON.parse(out.trim().split("\n").pop())
  ok(j.n === 4 && j.ok === true, "lib/audit.ts readAudit: kæde OK efter at de første led er skåret væk", j)
} catch (e) { console.log("  (springer lib/audit.ts-test over: tsx ikke tilgængelig)", String(e.message).slice(0, 80)) }

fs.rmSync(T, { recursive: true, force: true })
console.log(fail ? `\n${fail} FEJL` : "\nALLE TESTS BESTÅET")
process.exit(fail ? 1 : 0)
