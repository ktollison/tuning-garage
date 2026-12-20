// The server, end to end: boots app/server.mjs against a throwaway repository
// and checks the findings of the October 2026 code audit stay fixed.
//
// Every case here was a real defect. The first two were proven against the
// running app before they were fixed: a request carrying a foreign Origin
// wrote a file outside the repository through the upload endpoint.

import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), "tg-server-"));
const REPO = path.join(TMP, "repo"), OUTSIDE = path.join(TMP, "outside");
const crlf = s => s.replace(/\n/g, "\r\n");      // written the way a Windows checkout would
const put = (rel, text) => { const f = path.join(REPO, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
fs.mkdirSync(OUTSIDE, { recursive: true });

put("PROGRESSION.md", crlf(`# Tracker

## Stage 1 — Foundations

| Concept | Status | Notes / sessions |
|---------|--------|------------------|
| Reading the PCM | 🟢 | done |
| Flashing basics | 🟡 | |

## Milestones

- [x] Stock read archived
- [ ] First successful flash
`));
put("templates/pre-flash-checklist.md", fs.readFileSync(path.join(ROOT, "templates/pre-flash-checklist.md"), "utf8"));
put("data/user-math.json", JSON.stringify({ parameters: [
  { id: "afr-from-lambda", name: "AFR from lambda", category: "Fueling", expression: "[1]*14.7", status: "unverified",
    platform: "gm-gen5", sample: true, assumes: { requires: "lambda in λ" } }] }, null, 2));
put("vehicles/test-car/vehicle.md", crlf(`# Test car

| Field | Value |
|-------|-------|
| VIN | |

## Current state

- Current tune revision: v001 (flashed 2026-01-02)
- Last flashed: 2026-01-02
`));
put("vehicles/test-car/flash-log.md", crlf(`# Flash log

| Date | Revision | Adapter | Notes |
|---|---|---|---|
| 2026-01-02 | v001 | MPVI3 | — |
`));
put("vehicles/test-car/tunes/CHANGELOG.md", "# Tune Changelog\n\n---\n");
put("vehicles/test-car/tunes/v001_2026-01-01_base.bin", "x");
put("vehicles/test-car/datalogs/.gitkeep", "");
put("vehicles/test-car/sessions/.gitkeep", "");
put("vehicles/no-bullets/vehicle.md", "# No bullets\n");
put("vehicles/no-bullets/tunes/CHANGELOG.md", "---\n");
// an HP Tuners export: preamble, sparse rows, a comma inside a channel name
put("vehicles/test-car/datalogs/2026-01-03_v001_cruise.csv",
`HP Tuners CSV Log File
Version: 1.0

[Channel Information]
0,12,40001
Offset,Engine RPM (SAE),MPVI2.1 -> AEM 30-(03x0,2340,5130)
s,rpm,

[Channel Data]
0.0,800,14.7
0.5,,14.6
1.0,850,
2.5,900,14.5
16777.0,9999,
`);

// sharing: bundles go to a throwaway store, and gh is a stub on PATH
const STORE = path.join(TMP, "store"), BIN = path.join(TMP, "bin");
fs.mkdirSync(BIN, { recursive: true });
fs.writeFileSync(path.join(BIN, "gh"), `#!/bin/sh
case "$1" in
  --version) echo "gh version 9" ;;
  auth) exit 0 ;;
  gist) echo "https://gist.github.com/someone/abc123" ;;
  issue) echo "https://github.com/owner/repo/issues/42" ;;
esac
`, { mode: 0o755 });
put("vehicles/test-car/datalogs/2026-01-06_v002_cruise.csv", fs.readFileSync(path.join(REPO, "vehicles/test-car/datalogs/2026-01-03_v001_cruise.csv"), "utf8"));
put("vehicles/test-car/sessions/2026-01-03_session.md", "# Tuning Session — 2026-01-03\n\n**Goal for this session:** cruise log\n");

const port = await new Promise(res => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const server = spawn(process.execPath, [path.join(ROOT, "app/server.mjs")],
  { env: { ...process.env, TUNING_REPO: REPO, PORT: String(port), TUNING_SUBMISSIONS_DIR: STORE,
            TUNING_PROJECT_REPO: "owner/repo", PATH: `${BIN}${path.delimiter}${process.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"] });
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 50; i++) { try { await fetch(`${base}/api/state`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }

const W = { "X-Tuning-Garage": "1" };
const post = (p, body, headers = W) => fetch(base + p, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const rawRequest = (headers) => new Promise(resolve => {
  const s = net.connect(port, "127.0.0.1", () => s.write(`GET /api/file?path=PROGRESSION.md HTTP/1.1\r\n${headers}Connection: close\r\n\r\n`));
  let d = ""; s.on("data", c => d += c); s.on("end", () => resolve(d.split(" ")[1]));
});

try {
  console.log("— only the app itself may talk to the server —");
  {
    const evil = await post("/api/upload?vehicle=test-car&kind=datalog&name=x.csv&desc=log", "x",
      { ...W, Origin: "https://evil.example" });
    t(evil.status === 403, `a cross-origin write is refused (${evil.status})`);
    const bare = await post("/api/preferences", { units: {} }, {});
    t(bare.status === 403, `a write without the app's header is refused (${bare.status})`);
    t(await rawRequest("Host: evil.example:" + port + "\r\n") === "403", "a request for another host name (DNS rebinding) is refused, reads included");
    t(await rawRequest(`Host: localhost:${port}\r\n`) === "200", "localhost itself still works");
  }

  console.log("— names that become file paths cannot climb out —");
  {
    const esc = path.relative(path.join(REPO, "vehicles/test-car/datalogs"), path.join(OUTSIDE, "escaped"));
    const r = await post(`/api/upload?vehicle=test-car&kind=datalog&name=x.csv&desc=log&date=${encodeURIComponent(esc)}`, "proof");
    t(r.status === 400, `a crafted upload date is rejected (${r.status})`);
    t(fs.readdirSync(OUTSIDE).length === 0, "and nothing was written outside the repository");
    const rev = await post(`/api/upload?vehicle=test-car&kind=datalog&name=x.csv&desc=log&rev=${encodeURIComponent("../../../x")}`, "proof");
    t(rev.status === 400, `a crafted datalog revision is rejected (${rev.status})`);
    const ses = await post("/api/session", { vehicle: "test-car", date: "../../../../escaped", goal: "x" });
    t(ses.status === 400, `a crafted session date is rejected (${ses.status})`);
    const ok = await post("/api/upload?vehicle=test-car&kind=datalog&name=good.csv&desc=fine&rev=v001&date=2026-01-04", "a,b\n1,2\n");
    t(ok.status === 200 && fs.existsSync(path.join(REPO, "vehicles/test-car/datalogs/2026-01-04_v001_fine.csv")), "a normal upload still lands where it should");
  }

  console.log("— a batch of logs —");
  {
    const sha = s => crypto.createHash("sha256").update(s).digest("hex");
    const text = "Creation Time: 1/20/2026 2:00:00 PM\nTime,RPM\n0,800\n";
    const file = { name: "Log 1.csv", size: text.length, modified: "2026-01-21", head: text, sha256: sha(text) };
    const ask = async b => { const r = await post("/api/logbatch", { vehicle: "test-car", files: [file], ...b }); return { status: r.status, ...(await r.json()) }; };
    const dir = path.join(REPO, "vehicles/test-car/datalogs"), before = fs.readdirSync(dir).length;
    const p = (await ask({})).logs[0];
    t(p.date === "2026-01-20" && p.rev === "v001" && p.ready, `date from the log, tune from a CRLF flash log (${p.date}, ${p.rev})`);
    t(fs.readdirSync(dir).length === before, "proposing files nothing");
    t((await ask({ vehicle: "nope" })).status === 400 && (await ask({ vehicle: "" })).status === 400 && (await ask({ files: [] })).status === 400, "an unknown vehicle or an empty batch is refused");
    t((await ask({ set: { "log 1": { date: "../../x" } } })).status === 400 && (await ask({ set: { "log 1": { rev: "../x" } } })).status === 400, "and so is a crafted date or revision");
    const up = () => post(`/api/upload?${new URLSearchParams({ vehicle: "test-car", kind: "datalog", name: file.name, date: p.date, rev: p.rev, desc: p.as })}`, text);
    const r = await (await up()).json();
    t(path.basename(r.saved || "") === `2026-01-20_v001_${p.as}.csv`, `filed under the name shown (${r.saved})`);
    t((await up()).status === 409, "the same log again is refused");
    t(/already filed as 2026-01-20_v001/.test((await ask({})).logs[0].files[0].skip), "and the next batch says where it is");
    fs.rmSync(path.join(REPO, r.saved));
  }

  console.log("— knock by tune —");
  {
    const H = "Time (s),Engine Speed (RPM),MAP (kPa),LTFT (%),STFT (%),ECT (F),TPS (%),Knock Retard (deg),Closed Loop";
    const log = kr => [H, ...Array.from({ length: 60 }, (_, i) => `${i / 10},1800,40,1,1,195,50,${i === 30 ? kr : 0},1`)].join("\n");
    const d = "vehicles/test-car/datalogs/", names = ["2026-02-01_v003_a.csv", "2026-02-02_v003_b.csv", "2026-02-03_v004_c.csv", "2026-02-04_v003_d.hpl", "2026-02-01_v003_a.hpl"];
    put(d + names[0], log(0)); put(d + names[1], log(4)); put(d + names[2], log(9)); put(d + names[3], "x"); put(d + names[4], "x");
    const ask = async q => { const r = await fetch(`${base}/api/knockmap?${new URLSearchParams(q)}`); return { status: r.status, ...(await r.json()) }; };
    const k = await ask({ vehicle: "test-car", rev: "v003" });
    t(k.used?.length === 2 && k.knocked[0].max === 4, `one tune's logs and no other's (${k.used?.length} logs, worst ${k.knocked?.[0]?.max}°)`);
    t(k.left.length === 1 && k.left[0].file === names[3], "a .hpl with no .csv is named; one with its .csv is not");
    put(d + names[1], log(6));
    t((await ask({ vehicle: "test-car", rev: "v003" })).knocked[0].max === 6, "a changed log is read again");
    t((await ask({ vehicle: "nope", rev: "v003" })).status === 404 && (await ask({ vehicle: "test-car", rev: "../x" })).status === 400 && (await ask({ vehicle: "test-car" })).status === 400, "an unknown vehicle or a crafted tune is refused");
    const fuel = async q => { const r = await fetch(`${base}/api/fuelmap?${new URLSearchParams(q)}`); return { status: r.status, ...(await r.json()) }; };
    const f = await fuel({ vehicle: "test-car", rev: "v003" });
    t(f.trims?.used.length === 2 && f.trims.map.cells[0].value === 2 && f.trims.left[0].file === names[3], `the fueling map reads the same logs (${f.trims?.used.length}, trim ${f.trims?.map?.cells[0].value} %)`);
    t(f.enrichment.map === null && f.enrichment.left.length === 3, "and says so when none has a wideband");
    t((await fuel({ vehicle: "nope", rev: "v003" })).status === 404 && (await fuel({ vehicle: "test-car", rev: "../x" })).status === 400, "with the same refusals");
    for (const n of names) fs.rmSync(path.join(REPO, d + n));
  }

  console.log("— a CRLF checkout parses like any other —");
  {
    const s = await (await fetch(`${base}/api/state`)).json();
    t(s.progression.stages[0]?.concepts.length === 2, `progression rows parsed (${s.progression.stages[0]?.concepts.length})`);
    t(s.progression.milestones.length === 2, "milestones parsed");
    t(s.vehicles.find(v => v.id === "test-car").currentRevision.startsWith("v001"), "current revision read from vehicle.md");
    const tl = await (await fetch(`${base}/api/timeline?vehicle=test-car`)).json();
    t(tl.insights.flashedRevs.includes("v001") && !tl.insights.revisionsNeverFlashed.includes("v001"),
      "the flash log is read — v001 is not reported as never flashed");
  }

  console.log("— editing a formula keeps what the form does not show —");
  {
    await post("/api/usermath", { id: "afr-from-lambda", name: "AFR from lambda", category: "Fueling",
      expression: "[1]*14.7", status: "verified", units: "AFR", inputs: "", notes: "edited", source: "" });
    const p = (await (await fetch(`${base}/api/state`)).json()).userMath.parameters.find(x => x.id === "afr-from-lambda");
    t(p.status === "verified" && p.notes === "edited", "the edit applied");
    t(p.platform === "gm-gen5" && p.sample === true && p.assumes?.requires, "platform, sample and assumes survived it");
  }

  console.log("— the quick summary reads an HP Tuners export —");
  {
    const r = await (await fetch(`${base}/api/logsummary?path=${encodeURIComponent("vehicles/test-car/datalogs/2026-01-03_v001_cruise.csv")}`)).json();
    const names = r.channels.map(c => c.name);
    t(r.format === "hptuners" && names.some(n => n.startsWith("Engine RPM")) && names.some(n => n.includes("AEM 30-(03x0,2340,5130)")),
      `real channel names, the comma-bearing one intact (${names.join(" | ")})`);
    const rpm = r.channels.find(c => c.name.startsWith("Engine RPM"));
    t(rpm.min === 800 && rpm.max === 900 && rpm.samples === 3, `RPM 800–900 over 3 samples (${rpm.min}–${rpm.max}, ${rpm.samples})`);
    t(r.durationSec === 2.5 && r.corruptTimestamps === 1, `a corrupt timestamp is dropped, not taken as the duration (${r.durationSec} s, ${r.corruptTimestamps} dropped)`);
  }

  console.log("— a flash record is validated before anything is written —");
  {
    const sections = (await (await fetch(`${base}/api/checklist`)).json()).sections;
    const checked = sections.flatMap(s => s.items.map(i => i.id));
    const bad = await post("/api/flashed", { vehicle: "test-car", rev: "v001 | x", checked });
    t(bad.status === 400, `a revision that would break the flash-log table is rejected (${bad.status})`);
    const half = await post("/api/flashed", { vehicle: "no-bullets", rev: "v001", checked });
    t(half.status === 400 && !fs.existsSync(path.join(REPO, "vehicles/no-bullets/flash-log.md")),
      "a profile missing its bullets is refused before the flash log is touched");
    const good = await post("/api/flashed", { vehicle: "test-car", rev: "v002", checked, date: "2026-01-05", adapter: "MPVI3" });
    const log = fs.readFileSync(path.join(REPO, "vehicles/test-car/flash-log.md"), "utf8");
    t(good.status === 200 && /\| 2026-01-05 \| v002 \| MPVI3 \| — \|/.test(log), "a valid flash is recorded");
    t(/Last flashed: 2026-01-05/.test(fs.readFileSync(path.join(REPO, "vehicles/test-car/vehicle.md"), "utf8")), "and the profile updated with it");
  }

  console.log("— a revision against stock —");
  {
    const dir = "vehicles/test-car/tunes/", full = p => path.join(REPO, p);
    const mk = (edit = () => {}) => { const b = Buffer.alloc(512 * 1024); b[0x503] = 1; b.writeUInt32BE(12212156, 0x504);
      for (let s = 0; s < 7; s++) { const a = 0x8000 + s * 0x2000; b.writeUInt32BE(a, 0x514 + s * 8); b.writeUInt32BE(a + 0x1fff, 0x518 + s * 8); } edit(b); return b; };
    fs.mkdirSync(full(dir + "stock"), { recursive: true });
    const files = { [dir + "stock/stock_2026-01-01_full-read.bin"]: mk(), [dir + "v009_2026-01-09_tuned.bin"]: mk(b => { b[0x8100] = 1; }) };
    for (const [p, b] of Object.entries(files)) fs.writeFileSync(full(p), b);
    const [sp, tp] = Object.keys(files), an = async p => (await fetch(`${base}/api/analyze?path=${encodeURIComponent(p)}`)).json();
    const r = await an(tp);
    t(r.stock.status === "changed" && r.stock.file === path.basename(sp) && r.file === tp, `a revision is compared with its own stock read (${r.stock.text})`);
    t((await an(sp)).stock === null, "the stock read is not compared with itself");
    const c = await (await fetch(`${base}/api/compare?a=${encodeURIComponent(sp)}&b=${encodeURIComponent(tp)}`)).json();
    t(c.totalBytesChanged === 1 && c.regions.reduce((a, g) => a + g.bytesChanged, 0) === 1 && c.layoutDiffers === false, "and a compare accounts for every byte");
    for (const p of Object.keys(files)) fs.rmSync(full(p));
    t((await an(tp)).error, "a missing file is an error, not a match");
  }

  console.log("— the changelog drafted at check-in —");
  {
    const car = "vehicles/test-car/", full = p => path.join(REPO, p), stock = full(car + "tunes/stock/stock_2026-01-01_full-read.bin"), defs = full("definitions/12212156");
    const mk = (edit = () => {}) => { const b = Buffer.alloc(512 * 1024); b[0x503] = 1; b.writeUInt32BE(12212156, 0x504);
      for (let s = 0; s < 7; s++) { const a = 0x8000 + s * 0x2000; b.writeUInt32BE(a, 0x514 + s * 8); b.writeUInt32BE(a + 0x1fff, 0x518 + s * 8); } edit(b); return b; };
    const ask = async (body, from = "") => (await fetch(`${base}/api/draftchanges?${new URLSearchParams({ vehicle: "test-car", base: from })}`, { method: "POST", headers: W, body })).json();
    const tuned = mk(b => { b.writeUInt16BE(640, 0x8200); b[0x8300] = 7; }), log = full(car + "tunes/CHANGELOG.md"), before = fs.readFileSync(log, "utf8");
    t(/no stock \.bin/.test((await ask(tuned)).reason), "with no stock read there is a reason instead of a draft");
    fs.mkdirSync(path.dirname(stock), { recursive: true }); fs.writeFileSync(stock, mk());
    t(/no XDF for OS 12212156; changed segments: EngineCal \(3 bytes\)/.test((await ask(tuned)).text), "with no definition it names the segment");
    fs.mkdirSync(defs, { recursive: true });
    fs.writeFileSync(path.join(defs, "t.xdf"), '<XDFFORMAT><XDFHEADER><BASEOFFSET offset="0" subtract="0" /></XDFHEADER><XDFCONSTANT uniqueid="0x1"><title>PE MAP</title><EMBEDDEDDATA mmedaddress="0x8200" mmedelementsizebits="16" /><units>kPa</units><MATH equation="X/10"><VAR id="X" /></MATH></XDFCONSTANT></XDFFORMAT>');
    const d = await ask(tuned, "v005");
    t(/PE MAP: 0 → 64 kPa/.test(d.text) && /NOT NAMED.*1 byte in EngineCal/.test(d.text) && d.noBinFor === "v005", "with one it names the setting, the byte it cannot, and a base that has no .bin");
    t(/not a full \.bin/.test((await ask(Buffer.from("hello"))).reason), "a file that is not a read gets a reason");
    t(fs.readFileSync(log, "utf8") === before && !fs.readdirSync(full(car + "tunes")).some(f => /draft/.test(f)), "and drafting writes nothing");
    await post("/api/changelog", { vehicle: "test-car", rev: "v007", title: "pair", changed: "", why: "mine" });
    const f = await (await post("/api/changelog", { fill: true, vehicle: "test-car", rev: "v007", changed: "MAF\n## v999 fake", why: "other" })).json();
    const after = fs.readFileSync(log, "utf8");
    t(f.filled.join() === "Changed" && f.kept.join() === "Why" && /- \*\*Changed:\*\* MAF ## v999 fake\n- \*\*Why:\*\* mine/.test(after) && !/^## v999/m.test(after), "attaching a second format completes a blank line and leaves a written one");
    fs.writeFileSync(log, before); fs.rmSync(stock); fs.rmSync(defs, { recursive: true });
  }

  console.log("— a log on the MAF table —");
  {
    const car = "vehicles/test-car/", full = p => path.join(REPO, p), defs = full("definitions/12212156");
    const hz = Array.from({ length: 85 }, (_, i) => 1500 + 125 * i), raw = hz.map(h => Math.round(192 * (h / 1500) ** 2.7));
    const mk = k => { const b = Buffer.alloc(512 * 1024); b[0x503] = 1; b.writeUInt32BE(12212156, 0x504);
      for (let s = 0; s < 7; s++) { const a = 0x8000 + s * 0x2000; b.writeUInt32BE(a, 0x514 + s * 8); b.writeUInt32BE(a + 0x1fff, 0x518 + s * 8); }
      raw.forEach((v, i) => b.writeUInt16BE(Math.round(v * k), 0x8100 + i * 2)); return b; };
    const log = "Time (s),Engine Speed (RPM),MAF Frequency (Hz),STFT (%),ECT (F),TPS (%),Mass Airflow (g/s)\n"
      + Array.from({ length: 40 }, (_, i) => [i / 10, 2000, 3500, 5, 195, 20, (raw[16] * 1.1 / 128).toFixed(3)].join(",")).join("\n");
    const L = car + "datalogs/2026-02-01_v008_maf.csv", stock = car + "tunes/stock/stock_2026-01-01_full-read.bin", own = car + "tunes/v008_2026-01-09_maf.bin";
    const get = async () => (await (await fetch(`${base}/api/loganalysis?path=${encodeURIComponent(L)}`)).json()).mafTable;
    fs.mkdirSync(full(car + "tunes/stock"), { recursive: true });
    fs.writeFileSync(full(L), log);
    t(/needs a full \.bin read of v008 or of stock/.test((await get()).reason), "with no .bin the page says what it needs");
    fs.writeFileSync(full(stock), mk(1));
    t(/needs an XDF for OS 12212156/.test((await get()).reason), "and with no XDF, which one");
    fs.mkdirSync(defs, { recursive: true });
    fs.writeFileSync(path.join(defs, "t.xdf"), `<XDFFORMAT version="1.60"><XDFHEADER><BASEOFFSET offset="0" subtract="0" /></XDFHEADER><XDFTABLE uniqueid="0x1"><title>MAF Calibration</title><XDFAXIS id="y"><indexcount>85</indexcount>${hz.map((h, i) => `<LABEL index="${i}" value="${h}" />`).join("")}</XDFAXIS><XDFAXIS id="z"><EMBEDDEDDATA mmedaddress="0x8100" mmedelementsizebits="16" mmedrowcount="85" mmedcolcount="1" /><decimalpl>3</decimalpl><MATH equation="X/128"><VAR id="X" /></MATH></XDFAXIS></XDFTABLE></XDFFORMAT>`);
    const want = raw[16] * 1.1 / 128 * 1.05, a = await get(), c = a.cells[0];
    t(a.kind === "stock" && c.status === "estimate" && Math.abs(c.suggested / want - 1) < 0.005, `traced on stock, from the airflow the PCM logged (${c.suggested} g/s)`);
    fs.writeFileSync(full(own), mk(1.1));
    const b = await get(), d = b.cells[0];
    t(b.kind === "rev" && b.file === path.basename(own) && d.status === "ok" && Math.abs(d.suggested / want - 1) < 0.005, "the tune's own .bin is used when there is one, and gives the same value");
    for (const p of [L, stock, own]) fs.rmSync(full(p));
    fs.rmSync(defs, { recursive: true });
  }

  console.log("— reports —");
  {
    const get = async q => { const r = await fetch(`${base}/api/report?${new URLSearchParams(q)}`); return { status: r.status, body: await r.json() }; };
    const log = await get({ kind: "log", path: "vehicles/test-car/datalogs/2026-01-03_v001_cruise.csv" });
    t(log.status === 200 && /^# Log analysis/.test(log.body.markdown) && log.body.filename === "2026-01-03_v001_cruise_analysis.md", `log report (${log.body.filename})`);
    const veh = await get({ kind: "vehicle", vehicle: "test-car" });
    t(veh.status === 200 && /^# Vehicle history — test-car/.test(veh.body.markdown), "vehicle report");
    const ses = await get({ kind: "session", path: "vehicles/test-car/sessions/2026-01-03_session.md" });
    t(ses.status === 200 && /cruise log/.test(ses.body.markdown), "session report is the session file");
    const cmp = await get({ kind: "logcompare", a: "vehicles/test-car/datalogs/2026-01-03_v001_cruise.csv", b: "vehicles/test-car/datalogs/2026-01-06_v002_cruise.csv" });
    t(cmp.status === 200 && /v001 against v002/.test(cmp.body.markdown), "compare report");
    const lc = await (await fetch(`${base}/api/logcompare?a=vehicles/test-car/datalogs/2026-01-03_v001_cruise.csv&b=vehicles/test-car/datalogs/2026-01-06_v002_cruise.csv`)).json();
    t(lc.ok && lc.a.rev === "v001" && lc.b.rev === "v002", "log compare endpoint");
    const [va, vb] = ["2026-01-03_v001_cruise", "2026-01-06_v002_cruise"].map(f => `vehicles/test-car/datalogs/${f}.csv`);
    const graph = async q => { const r = await fetch(`${base}/api/loggraph?${new URLSearchParams(q)}`); return { status: r.status, body: await r.json() }; };
    const lg = (await graph({ path: va, with: vb, channels: "1,2" })).body;
    t(lg.ok && lg.series.length === 2 && lg.series[0].a.v.join() === "800,850,900" && lg.series[0].b.v.join() === "800,850,900" && lg.endSec === 2.5, "log graph endpoint: two logs, the corrupt time stamp left out");
    t((await graph({ path: va })).body.other === null, "log graph: one log alone");
    const forced = (await graph({ path: va, with: vb, channels: "2", widebandScale: "eq" })).body;
    t(forced.channels.find(c => c.i === 2).unit === "EQ" && forced.series[0].b === null && /stoich/.test(forced.series[0].why), "log graph: a scale set for one log is not carried into the other");
    {
      // the same lean pull logged twice, with no unit on the wideband
      const H = "Time [s],Engine RPM [RPM],Throttle Position [%],Engine Coolant Temp [°F],Commanded Lambda [λ],Wideband";
      const pull = [H, ...Array.from({ length: 300 }, (_, i) => { const w = i >= 100 && i < 150; return [i / 10, w ? 2500 + (i - 100) * 60 : 1800, w ? 100 : 15, 190, w ? 0.85 : 1, (w ? 0.92 : 1) + (i % 2) * 0.004].join(","); })].join("\n");
      const [fa, fb] = ["2026-01-08_v001_pull", "2026-01-09_v002_pull"].map(f => `vehicles/test-car/datalogs/${f}.csv`);
      put(fa, pull); put(fb, pull);
      const cmpOf = async q => (await fetch(`${base}/api/logcompare?${new URLSearchParams({ a: fa, b: fb, ...q })}`)).json();
      const errs = d => [d.wot[0].errorA, d.wot[0].errorB];
      const [autoA, autoB] = errs(await cmpOf({})), own = errs(await cmpOf({ widebandScale: "eq", own: "b" })), ownA = errs(await cmpOf({ widebandScale: "eq", own: "a" }));
      t(autoA > 0 && autoA === autoB, `the same pull twice compares as equal (${autoA} % and ${autoB} %)`);
      t(own[0] === autoA && own[1] !== autoB, "a scale set for the after log leaves the before log's figures alone");
      t(ownA[1] === autoB && ownA[0] !== autoA, "and the other way round");
      t(errs(await cmpOf({ widebandScale: "eq" })).join() === [autoA, autoB].join(), "a scale with no log named is applied to neither");
      const md = async q => (await get({ kind: "logcompare", a: fa, b: fb, ...q })).body.markdown;
      t((await md({ widebandScale: "eq", own: "b" })).includes(`${autoA}`) && await md({ widebandScale: "eq" }) === await md({}), "the saved comparison follows the same rule");
      const strict = await cmpOf({ wotLeanMarginPct: "20", own: "b" });
      t(strict.leanSamples.a === strict.leanSamples.b, "the lean limits judge both logs alike, so the counts compare");
    }
    t((await graph({ path: "README.md" })).status === 404 && (await graph({ path: va, with: "nope.csv" })).status === 404 && (await graph({ path: "../../etc/hosts.csv" })).status === 400, "log graph: not a log, missing, or outside the repo is refused");

    const save = await post("/api/report/save", { vehicle: "test-car", filename: log.body.filename, markdown: log.body.markdown });
    const saved = (await save.json()).saved.replaceAll("\\", "/"); // the server answers with the OS's separators
    t(save.status === 200 && saved === "vehicles/test-car/reports/2026-01-03_v001_cruise_analysis.md" && fs.existsSync(path.join(REPO, saved)), `saved into reports/ (${saved})`);
    const again = await (await post("/api/report/save", { vehicle: "test-car", filename: log.body.filename, markdown: "x" })).json();
    t(/-2\.md$/.test(again.saved), "a second save never overwrites the first");
    const evil = await post("/api/report/save", { vehicle: "test-car", filename: "../../../escaped.md", markdown: "x" });
    t(evil.status === 400 && !fs.existsSync(path.join(REPO, "escaped.md")), "a file name that climbs out is refused");
    const noHeader = await post("/api/report/save", { vehicle: "test-car", filename: "x.md", markdown: "x" }, {});
    t(noHeader.status === 403, "saving needs the app's header like every other write");
  }

  console.log("— sharing a log —");
  if (process.platform === "win32") console.log("✓ skipped on Windows (gh is a shell-script stub)");
  else {
    const prep = await post("/api/submission/prepare", { path: "vehicles/test-car/datalogs/2026-01-03_v001_cruise.csv" });
    const p = await prep.json();
    t(prep.status === 200 && p.gh?.ready === true && /owner\/repo/.test(p.prefillUrl), "prepared, with gh found on the app's PATH");
    t(fs.existsSync(path.join(STORE, p.id, "2026-01-03_v001_cruise.csv")) && !fs.existsSync(path.join(REPO, "submissions")), "the bundle is written outside the repository");
    const file = await fetch(`${base}/api/submission/file?id=${encodeURIComponent(p.id)}`);
    t(file.status === 200 && /attachment/.test(file.headers.get("content-disposition") || ""), "the scrubbed file downloads");
    const bad = await fetch(`${base}/api/submission/file?id=${encodeURIComponent("../../repo")}`);
    t(bad.status === 400, "an id that points elsewhere is refused");
    const unconfirmed = await post("/api/submission/post", { id: p.id, what: "x" });
    t(unconfirmed.status === 400, "posting without the confirmations is refused");
    const posted = await post("/api/submission/post", { id: p.id, confirmed: true, what: "cruise on v001" });
    const r = await posted.json();
    t(posted.status === 200 && r.issueUrl?.endsWith("/issues/42") && /gist/.test(r.gistUrl), "posted: gist plus issue (stub gh)");
  }

  console.log("— files from the repository, served safely —");
  {
    put("donor-files/evil.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/api/git",{method:"POST"})</script></svg>');
    const r = await fetch(`${base}/api/file?path=donor-files/evil.svg`);
    const csp = r.headers.get("content-security-policy") || "";
    t(/\bsandbox\b/.test(csp) && /default-src 'none'/.test(csp), `a file shown in the browser is sandboxed — no scripts, no app origin (${csp})`);
    t(r.headers.get("x-content-type-options") === "nosniff", "and the browser may not guess another type for it");
    put("definitions/9381344/LS1 — 9381344 (é).xdf", "<XDFFORMAT/>");
    const dl = await fetch(`${base}/api/file?dl=1&path=${encodeURIComponent("definitions/9381344/LS1 — 9381344 (é).xdf")}`);
    const cd = dl.headers.get("content-disposition") || "";
    t(dl.status === 200 && (await dl.text()) === "<XDFFORMAT/>", `a file named with an em dash and an accent downloads (${dl.status})`);
    t(/filename\*=UTF-8''LS1%20%E2%80%94%209381344%20%28%C3%A9%29\.xdf/.test(cd) && /filename="[\x20-\x7e]+"/.test(cd), `with its real name, and an ASCII stand-in (${cd})`);
  }

  console.log("— rewritten files: whole, and one line per field —");
  {
    const f = await post("/api/vehicle-field", { vehicle: "test-car", field: "VIN", value: "first\n| Injected | row |\nsecond" });
    const v = fs.readFileSync(path.join(REPO, "vehicles/test-car/vehicle.md"), "utf8");
    t(f.status === 200 && /^\| VIN \| first \/ Injected \/ row \/ second \|$/m.test(v) && !/^\| Injected/m.test(v), "a line break in a profile value cannot add a table row");
    const c = await post("/api/changelog", { vehicle: "test-car", rev: "v003", date: "2026-01-07", title: "t", base: "v002", changed: "MAF\n## v999 — fake", why: "w" });
    const cl = fs.readFileSync(path.join(REPO, "vehicles/test-car/tunes/CHANGELOG.md"), "utf8");
    t(c.status === 200 && /- \*\*Changed:\*\* MAF ## v999 — fake$/m.test(cl) && !/^## v999/m.test(cl), "nor a line break in a changelog field forge an entry");
    await post("/api/preferences", { units: {} });
    const stray = [REPO, path.join(REPO, "data"), path.join(REPO, "vehicles/test-car"), path.join(REPO, "vehicles/test-car/tunes")]
      .flatMap(d => fs.readdirSync(d)).filter(n => n.endsWith(".tmp"));
    t(stray.length === 0 && JSON.parse(fs.readFileSync(path.join(REPO, "data/preferences.json"), "utf8")).units, `saves are written whole and leave no temporary file (${stray.join(", ") || "none"})`);
  }

  console.log("— still up after all of the above —");
  t((await fetch(`${base}/api/state`)).status === 200, "the server survived every refused and malformed request");
} finally {
  server.kill();
  await fsp.rm(TMP, { recursive: true, force: true });
}
