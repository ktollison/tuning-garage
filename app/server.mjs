// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Tuning repo web app — local server, zero dependencies (Node >= MIN_NODE, below).
// Reads/writes the real repo files; git remains the source of history.
// Start:  node app/server.mjs   (TUNING_REPO env var overrides repo root, PORT overrides 4590)

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import { analyzeBuffer, regionMap } from "./modules/index.mjs";
import { analyze as analyzeLog, FUELS, parseCsv, normalizeTime, compareAnalyses, mixtureLint } from "./modules/loganalysis.mjs";
import { planImport, MAX_LOG_BYTES } from "./modules/logimport.mjs";
import { compareRegions, stockMatch } from "./modules/stockmatch.mjs";
import { factoryCheck } from "./modules/factory.mjs";
import { combineKnock } from "./modules/knockmap.mjs";
import { combineFuel } from "./modules/fuelmap.mjs";
import { readMafTable } from "./modules/maftable.mjs";
import { draftChanged, fillEntry } from "./modules/changedraft.mjs";
import { indexLog, graphData } from "./modules/loggraph.mjs";
import { logReport, logCompareReport, vehicleReport, binCompareReport } from "./modules/report.mjs";
import { EXPLAIN, REJECTS, ROLE_NAMES, GLOSSARY } from "./modules/explain.mjs";
import { scrubText, vinInName } from "./modules/scrub.mjs";
import { PROJECT, STORE, vehicleFields, buildIssue, prefillUrl, ghReady, postWithGh } from "./modules/submission.mjs";
import { parseXdf, readTable, diffTables } from "./modules/xdf.mjs";
import { detectUnit, convert, DEFAULT_PREFERENCES, QUANTITIES } from "./modules/units.mjs";
import * as scanner from "./modules/vcmscanner.mjs";

// The Node this app requires and CI tests: the newest LTS line. Docs, launchers
// and CI must agree with it — scripts/check-kit-docs.mjs checks.
const MIN_NODE = 26;
if (Number(process.versions.node.split(".")[0]) < MIN_NODE) {
  console.error(`Tuning Garage needs Node.js ${MIN_NODE} or newer; this machine has ${process.version}. Install the LTS version from https://nodejs.org and try again.`);
  process.exit(1);
}

const execFileP = promisify(execFile);
const APP_VERSION = "0.60.0"; // keep in step with CHANGELOG.md — CI enforces the match
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(process.env.TUNING_REPO || path.join(__dirname, ".."));
const PUBLIC = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 4590);
const USER_MATH = path.join(REPO, "data", "user-math.json");

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".md": "text/markdown; charset=utf-8",
  ".png": "image/png", ".svg": "image/svg+xml",
};

// ---------- helpers ----------

// this computer's date, not UTC's: a flash at 8 PM in New York was recorded as
// the next day, which put that evening's logs before it
const today = () => { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, "0")).join("-"); };

// macOS evicts the CONTENTS of iCloud-synced files while keeping their
// metadata, leaving a "dataless" file: correct size, zero allocated blocks. A
// foreground app triggers download on read; a background launchd agent gets
// EAGAIN ("Unknown system error -11") instead. The file looks present in every
// listing and simply cannot be read — which is exactly how a stock read
// appears to vanish. Name it, because the raw errno explains nothing.
async function describeReadError(file, e) {
  const code = e.code || e.message;
  const rel = path.relative(REPO, file);
  try {
    const st = await fsp.stat(file);
    // Only a REGULAR FILE can be dataless. Directories legitimately report
    // zero allocated blocks, so testing blocks alone diagnosed every failed
    // directory read as an iCloud eviction — including plain permission
    // errors, which it then told the user to fix with `brctl download`.
    // Eviction also surfaces as EAGAIN/EIO, never as EACCES or EPERM.
    const dataless = st.isFile() && st.size > 0 && st.blocks === 0;
    const evictionCode = code === "EAGAIN" || code === "EIO" || /system error -11/.test(String(code));
    if (dataless && evictionCode)
      return `${rel} is in the cloud but its contents are not on this Mac `
           + `(${st.size} bytes, 0 blocks allocated). Nothing is lost — run `
           + `\`brctl download "${rel}"\`. Keep this repo out of a synced folder `
           + `(iCloud Desktop & Documents, OneDrive) so it stops being evicted.`;
  } catch { /* fall through to the plain message */ }
  return `Cannot read ${rel}: ${code}`;
}

function safeJoin(root, rel) {
  const p = path.resolve(root, rel);
  if (p !== root && !p.startsWith(root + path.sep)) throw new Error("path escapes repo");
  return p;
}

// A file the server writes must land in the folder it was meant for. safeJoin
// keeps paths inside the repo; this keeps them inside one directory, so a
// crafted name can never climb out of datalogs/ into somewhere else.
function inside(dir, name) {
  const p = path.resolve(dir, name);
  if (path.dirname(p) !== path.resolve(dir)) throw new Error("file name escapes its folder");
  return p;
}

// Request values that end up in file names are validated, never trusted.
// Unchecked, `date=../../../../tmp/x` on an upload wrote outside the repo.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REV_RE = /^v\d{3}$/;
const EXT_RE = /^\.[a-z0-9]{1,10}$/;
const badInput = msg => Object.assign(new Error(msg), { status: 400 });
function validDate(d) { if (d == null || d === "") return today(); if (!DATE_RE.test(d)) throw badInput("date must look like YYYY-MM-DD"); return d; }
function validRev(r, { allowStock = false } = {}) {
  if (REV_RE.test(r || "") || (allowStock && r === "stock")) return r;
  throw badInput(`revision must look like v001${allowStock ? " (or stock)" : ""}`);
}

// Markdown the app parses is read with LF endings whatever the checkout used.
// On a CRLF checkout every table row ended in "\r", so no progression row and
// no flash-log row matched: an empty tracker, and every revision "never flashed".
async function readText(file) { return (await fsp.readFile(file, "utf8")).replace(/\r\n/g, "\n"); }

// Every file the app rewrites is written beside itself and then renamed over
// the original. Written in place, a crash or power cut mid-write left a
// truncated user-math.json — which readJsonOr then (rightly) refused to
// overwrite, so no formula could be saved until the file was fixed by hand.
// A rename is all-or-nothing. Windows can refuse it for a moment while
// something (an antivirus scan, the search indexer) holds the file, so retry.
async function writeAtomic(file, data) {
  // a dot file, so a leftover from a crash is skipped by every listing here
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  await fsp.writeFile(tmp, data);
  for (let i = 0; ; i++) {
    try { return await fsp.rename(tmp, file); }
    catch (e) {
      if (i < 5 && (e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES")) { await new Promise(r => setTimeout(r, 50 * (i + 1))); continue; }
      await fsp.rm(tmp, { force: true });
      throw e;
    }
  }
}

// A download's file name, for the Content-Disposition header. A raw name with
// an em dash or an accented letter is not a legal header value: Node threw
// ERR_INVALID_CHAR and "LS1 — 9381344.xdf" came back as a 500. The plain
// filename is an ASCII stand-in; filename* carries the real name (RFC 6266).
function attachment(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  // encodeURIComponent leaves ' ( ) * as they are; RFC 5987 does not allow them
  const ext = encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${ext}`;
}

// A file from the repository shown in the browser runs as part of this app if
// it is HTML or SVG — and the app can commit, push and post to GitHub. A
// downloaded "donor" file or definition bundle could carry such a page. The
// sandbox gives it an origin of its own and no scripts; nosniff stops a
// browser reading a .txt as HTML. Images and fetch() are unaffected.
const FILE_HEADERS = {
  "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
  "x-content-type-options": "nosniff",
};

function slug(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "untitled";
}

async function git(...args) {
  try {
    const { stdout } = await execFileP("git", ["-C", REPO, ...args], { maxBuffer: 10 * 1024 * 1024 });
    return { ok: true, out: stdout.trim() };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ""}${e.stderr || e.message}`.trim() };
  }
}

async function readBody(req, limit = MAX_LOG_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const shaCache = new Map(); // path -> {mtime, size, sha}
async function fileSha(p, st) {
  const hit = shaCache.get(p);
  const mtime = st.mtime.toISOString();
  if (hit && hit.mtime === mtime && hit.size === st.size) return hit.sha;
  const sha = crypto.createHash("sha256").update(await fsp.readFile(p)).digest("hex");
  shaCache.set(p, { mtime, size: st.size, sha });
  return sha;
}

// An empty list must mean "this directory has no files" and nothing else.
// It used to also mean "something went wrong reading it" — a single catch
// swallowed every error and returned []. For a datalog folder that is a
// nuisance; for tunes/stock it reads as "your archived stock read is gone",
// which is the most alarming thing this app could tell you, and it would say
// it without a word in the log.
async function listFiles(dir, { withHash = false } = {}) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch (e) {
    if (e.code === "ENOENT") return [];      // genuinely not there yet
    console.error(`listFiles: cannot read ${dir}: ${e.code || e.message}`);
    const err = new Error(await describeReadError(dir, e));
    err.listFailure = true;
    throw err;
  }
  const out = [];
  for (const n of names) {
    if (n.startsWith(".")) continue;
    const p = path.join(dir, n);
    let st;
    try { st = await fsp.stat(p); } catch { continue; }   // vanished mid-scan
    if (!st.isFile()) continue;
    const entry = { name: n, size: st.size, mtime: st.mtime.toISOString() };
    if (withHash) {
      // A file that cannot be hashed is still a file that EXISTS. Report it
      // with the hash missing rather than dropping it from the listing.
      try { entry.sha256 = await fileSha(p, st); }
      catch (e) {
        entry.sha256 = null;
        entry.hashError = st.isFile() && st.size > 0 && st.blocks === 0
          ? "contents not on this Mac (cloud-evicted) — run brctl download"
          : (e.code || e.message);
        console.error(`listFiles: cannot hash ${p}: ${entry.hashError}`);
      }
    }
    out.push(entry);
  }
  return out.sort((a, b) => b.name.localeCompare(a.name));
}

async function syncCounts() {
  const ahead = await git("rev-list", "--count", "@{u}..HEAD");
  const behind = await git("rev-list", "--count", "HEAD..@{u}");
  return {
    ahead: ahead.ok ? Number(ahead.out) : null,
    behind: behind.ok ? Number(behind.out) : null,
  };
}

// ---------- progression parsing (PROGRESSION.md is the source of truth) ----------

const STATUSES = ["⬜", "🟡", "🟢"];

async function readProgression() {
  const text = await readText(path.join(REPO, "PROGRESSION.md"));
  const stages = [];
  const milestones = [];
  let current = null;
  for (const line of text.split("\n")) {
    const h = line.match(/^## Stage (\d+) — (.+)/);
    if (h) { current = { num: Number(h[1]), name: h[2].trim(), concepts: [] }; stages.push(current); continue; }
    if (/^## Milestones/.test(line)) { current = null; }
    const row = line.match(/^\| (.+?) \| (⬜|🟡|🟢) \| ?(.*?) ?\|$/);
    if (row && current && row[1] !== "Concept") {
      current.concepts.push({ concept: row[1].trim(), status: row[2], notes: row[3].trim() });
    }
    const ms = line.match(/^- \[( |x)\] (.+)/);
    if (ms) milestones.push({ done: ms[1] === "x", text: ms[2].trim() });
  }
  return { stages, milestones };
}

async function updateProgression({ concept, status, notes, milestone, done }) {
  const file = path.join(REPO, "PROGRESSION.md");
  let text = await readText(file);
  if (concept !== undefined) {
    if (!STATUSES.includes(status)) throw new Error("bad status");
    const lines = text.split("\n");
    let hit = false;
    for (let i = 0; i < lines.length; i++) {
      const row = lines[i].match(/^\| (.+?) \| (⬜|🟡|🟢) \| ?(.*?) ?\|$/);
      if (row && row[1].trim() === concept) {
        const newNotes = notes !== undefined ? notes : row[3].trim();
        lines[i] = `| ${row[1]} | ${status} | ${newNotes} |`;
        hit = true;
        break;
      }
    }
    if (!hit) throw new Error(`concept not found: ${concept}`);
    text = lines.join("\n");
  }
  if (milestone !== undefined) {
    const re = new RegExp(`^- \\[( |x)\\] ${milestone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m");
    if (!re.test(text)) throw new Error(`milestone not found: ${milestone}`);
    text = text.replace(re, `- [${done ? "x" : " "}] ${milestone}`);
  }
  await writeAtomic(file, text);
}

// ---------- timeline ----------
// One chronological history from the pieces that already carry dates:
// filenames, session files, and the flash log. Also reports the gaps —
// a revision never flashed, a log with no revision behind it — because those
// are the things worth noticing and nothing else in the app shows them.

async function buildTimeline(id) {
  const base = path.join(REPO, "vehicles", id);
  const events = [];
  const dateOf = name => name.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || "";

  for (const f of await listFiles(path.join(base, "tunes", "stock"))) {
    events.push({ date: dateOf(f.name), type: "baseline", title: "Baseline archived",
      detail: f.name, ext: path.extname(f.name) });
  }

  // group the formats of one revision into a single event
  const revs = new Map();
  for (const f of (await listFiles(path.join(base, "tunes"))).filter(f => f.name !== "CHANGELOG.md")) {
    const rev = f.name.match(/^(v\d{3})/)?.[1];
    if (!rev) continue;
    if (!revs.has(rev)) revs.set(rev, { date: dateOf(f.name), rev, files: [] });
    revs.get(rev).files.push(f.name);
  }
  for (const r of revs.values()) {
    events.push({ date: r.date, type: "revision", rev: r.rev, title: `${r.rev} checked in`,
      detail: r.files.join(", ") });
  }

  const logsByRev = new Map();
  for (const f of await listFiles(path.join(base, "datalogs"))) {
    const rev = f.name.match(/_(v\d{3})_/)?.[1] || null;
    if (rev) logsByRev.set(rev, (logsByRev.get(rev) || 0) + 1);
    events.push({ date: dateOf(f.name), type: "datalog", rev, title: "Datalog captured",
      detail: f.name });
  }

  for (const f of await listFiles(path.join(base, "sessions"))) {
    let goal = "";
    try {
      const t = await fsp.readFile(path.join(base, "sessions", f.name), "utf8");
      goal = t.match(/^\*\*Goal for this session:\*\*\s*(.*)$/m)?.[1]?.trim() || "";
      if (!goal) goal = t.match(/^\*\*Tune revision flashed:\*\*\s*(.*)$/m)?.[1]?.trim() || "";
    } catch {}
    events.push({ date: dateOf(f.name), type: "session", title: "Session logged",
      detail: goal || f.name, file: `vehicles/${id}/sessions/${f.name}` });
  }

  const flashed = new Set();
  // If this cannot be read, `flashed` stays empty and every revision is then
  // reported as "never flashed" — a confident, wrong claim about what is in
  // the car. Absent is fine (nothing flashed yet); unreadable is not.
  let flashLogReadable = true;
  try {
    const text = await readText(path.join(base, "flash-log.md"));
    for (const f of flashRows(text)) {
      flashed.add(f.rev);
      events.push({ date: f.date, type: "flash", rev: f.rev, title: `Flashed ${f.rev}`,
        detail: [f.adapter, f.notes !== "—" ? f.notes : ""].filter(Boolean).join(" · ") });
    }
  } catch (e) {
    if (e.code !== "ENOENT") {
      flashLogReadable = false;
      console.error(`buildTimeline: cannot read flash-log.md for ${id}: ${e.code || e.message}`);
    }
  }

  events.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1)); // newest first

  const revList = [...revs.keys()];
  const insights = {
    // suppressed rather than guessed when the flash log could not be read
    flashLogUnreadable: !flashLogReadable,
    revisionsNeverFlashed: flashLogReadable ? revList.filter(r => !flashed.has(r)) : [],
    revisionsWithoutLogs: revList.filter(r => !logsByRev.has(r)),
    // a log naming a revision that was never checked in — the file is orphaned
    orphanLogRevs: [...new Set(events.filter(e => e.type === "datalog" && e.rev && !revs.has(e.rev)).map(e => e.rev))],
    flashedRevs: [...flashed],
    counts: {
      baseline: events.filter(e => e.type === "baseline").length,
      revision: revList.length,
      datalog: events.filter(e => e.type === "datalog").length,
      session: events.filter(e => e.type === "session").length,
      flash: events.filter(e => e.type === "flash").length,
    },
  };
  return { events, insights };
}

// ---------- pre-flash checklist ----------
// templates/pre-flash-checklist.md is the single source of truth: edit the
// markdown and the app's checklist changes with it.

async function readChecklist() {
  const text = await readText(path.join(REPO, "templates", "pre-flash-checklist.md"));
  const sections = [];
  const seen = new Set();
  let current = null, lastItem = null;
  const clean = s => s.replace(/\*\*/g, "").replace(/`/g, "").trim();

  for (const line of text.split("\n")) {
    const h = line.match(/^## (.+)/);
    if (h) { current = { section: clean(h[1]), items: [] }; sections.push(current); lastItem = null; continue; }
    const item = line.match(/^- \[ \] (.+)/);
    if (item && current) {
      lastItem = { id: "", label: clean(item[1]) };
      current.items.push(lastItem);
      continue;
    }
    // an indented non-empty line continues the item above it
    if (lastItem && /^\s+\S/.test(line)) { lastItem.label += " " + clean(line); continue; }
    if (!line.trim()) lastItem = null;
  }

  // ids derive from the label but must be unique and stable
  for (const s of sections) {
    for (const it of s.items) {
      let id = slug(it.label).slice(0, 60), n = 2;
      while (seen.has(id)) id = `${slug(it.label).slice(0, 56)}-${n++}`;
      seen.add(id);
      it.id = id;
    }
  }
  return sections.filter(s => s.items.length);
}

// ---------- vehicles ----------

// vehicle.md "Current state" is a bullet list, not a table — /api/vehicle-field
// handles table rows and cannot be reused here.
async function updateVehicleBullet(vehicleDir, label, value) {
  const file = path.join(vehicleDir, "vehicle.md");
  let text = await readText(file);
  const re = new RegExp(`^- ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: .*$`, "m");
  if (!re.test(text)) throw new Error(`bullet not found in vehicle.md: ${label}`);
  text = text.replace(re, `- ${label}: ${String(value).replace(/\n/g, " ")}`);
  await writeAtomic(file, text);
}

function parseCurrentState(profile) {
  const get = label => {
    const m = profile.match(new RegExp(`^- ${label}: (.*)$`, "m"));
    const v = m?.[1]?.trim() || "";
    return /^[—-]?\s*(\(stock\))?$/.test(v) ? "" : v;   // treat the placeholders as empty
  };
  return {
    currentRevision: get("Current tune revision"),
    lastFlashed: get("Last flashed"),
  };
}

async function vehicleState(id) {
  const base = path.join(REPO, "vehicles", id);
  const tunesDir = path.join(base, "tunes");
  // Collect read failures rather than letting one bad directory take down the
  // whole state request — but never let a failure masquerade as "no files".
  const errors = [];
  const list = async (dir, opts) => {
    try { return await listFiles(dir, opts); }
    catch (e) { errors.push(e.message); return null; }
  };
  const tunes = (await list(tunesDir, { withHash: true }))?.filter(f => f.name !== "CHANGELOG.md") ?? null;
  const stock = await list(path.join(tunesDir, "stock"), { withHash: true });
  const datalogs = await list(path.join(base, "datalogs"));
  const sessions = await list(path.join(base, "sessions"));
  // Absent is normal; unreadable is not. An unreadable vehicle.md used to read
  // as an empty profile — "nothing flashed" about a car that has been.
  const text = async file => {
    try { return await readText(file); }
    catch (e) { if (e.code !== "ENOENT") errors.push(await describeReadError(file, e)); return ""; }
  };
  const changelog = await text(path.join(tunesDir, "CHANGELOG.md"));
  const profile = await text(path.join(base, "vehicle.md"));
  const flashLog = await text(path.join(base, "flash-log.md"));
  return { id, tunes: tunes ?? [], stock: stock ?? [], datalogs: datalogs ?? [],
           sessions: sessions ?? [], readErrors: errors,
           changelog, profile, flashLog, ...parseCurrentState(profile) };
}

// flash-log.md's rows, oldest first; readText throws when it cannot be read
const flashRows = text => text.split("\n").map(line => line.match(/^\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|$/))
  .filter(Boolean).map(m => ({ date: m[1], rev: m[2], adapter: m[3], notes: m[4] }));

// The logs on file, with a fingerprint for each that could match an incoming
// file. Only one of the same size can, so a large folder is not read through.
async function filedLogs(vdir, sizes) {
  const dir = path.join(vdir, "datalogs");
  return Promise.all((await listFiles(dir)).map(async f => ({ name: f.name,
    ...(sizes.includes(f.size) ? { sha256: crypto.createHash("sha256").update(await fsp.readFile(path.join(dir, f.name))).digest("hex") } : {}) })));
}

function nextRev(tunes) {
  let max = 0;
  for (const f of tunes) {
    const m = f.name.match(/^v(\d{3})_/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return "v" + String(max + 1).padStart(3, "0");
}

// ---------- platforms & definitions ----------

async function readPlatforms() {
  const dir = path.join(REPO, "data", "platforms");
  const out = [];
  let names = [];
  try { names = await fsp.readdir(dir); }
  catch (e) { if (e.code !== "ENOENT") console.error(`readPlatforms: ${e.code || e.message}`); return out; }
  // Parse each file on its own. Previously one malformed JSON threw out of the
  // loop and every platform disappeared, with the bad file unnamed.
  for (const f of names) {
    if (!f.endsWith(".json")) continue;
    try {
      out.push(JSON.parse(await fsp.readFile(path.join(dir, f), "utf8")));
    } catch (e) {
      console.error(`readPlatforms: skipping ${f}: ${e.message}`);
      out.push({ id: f.replace(/\.json$/, ""), name: f, error: `Could not load: ${e.message}` });
    }
  }
  return out;
}

async function readDonorFiles() {
  return listFiles(path.join(REPO, "donor-files"), { withHash: true });
}

// Reference docs, surfaced in the app so notes are readable where the work happens
async function readDocs() {
  const out = [];
  // top-level docs a reader should meet first
  for (const f of ["USER-GUIDE.md", "DISCLAIMER.md", "README.md"]) {
    if (fs.existsSync(path.join(REPO, f)))
      out.push({ path: f, name: f.replace(/\.md$/, ""), group: "start here" });
  }
  for (const rel of ["reference", "reference/tools", "reference/platforms", "reference/incidents"]) {
    for (const f of await listFiles(path.join(REPO, rel))) {
      if (f.name.endsWith(".md")) out.push({ path: `${rel}/${f.name}`, name: f.name.replace(/\.md$/, ""), group: rel });
    }
  }
  return out;
}

async function readDefinitions() {
  const dir = path.join(REPO, "definitions");
  const out = [];
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (e) {
    if (e.code === "ENOENT") return out;
    // an unreadable library is not an empty one
    return [{ osId: "(unreadable)", files: [], error: await describeReadError(dir, e) }];
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try { out.push({ osId: e.name, files: await listFiles(path.join(dir, e.name)) }); }
    catch (err) { out.push({ osId: e.name, files: [], error: err.message }); }
  }
  return out.sort((a, b) => a.osId.localeCompare(b.osId));
}

// ---------- VCM Scanner configs ----------
const SCAN_DIR = path.join(REPO, "vcm-scanner");
const SCAN_FOLDERS = { channels: "channels", charts: "charts", graphs: "graphs", layout: "layouts", math: "math" };

// ENOENT means "not created yet" and the fallback is correct. EVERY other
// failure — corrupt JSON, a permissions problem, a bad disk — must throw.
//
// This matters because every caller does read-modify-write: read the file,
// change one entry, write the whole thing back. A read that quietly returns an
// empty fallback is therefore not a display bug, it is data loss — the next
// write erases the real contents. That is how eight user-math formulas could
// have been destroyed by a single transient read error.
async function readJsonOr(file, fallback) {
  let text;
  try {
    text = await fsp.readFile(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return structuredClone(fallback);
    throw new Error(await describeReadError(file, e));
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${path.relative(REPO, file)} is not valid JSON — refusing to overwrite it. ${e.message}`);
  }
}

/** Parse every config, merge the dictionary, and attach index metadata. */
async function readScanner() {
  const index = await readJsonOr(path.join(SCAN_DIR, "index.json"), { files: {} });
  const unitCodes = (await readJsonOr(path.join(SCAN_DIR, "unit-codes.json"), { codes: {} })).codes;
  const dictFile = await readJsonOr(path.join(SCAN_DIR, "channel-dictionary.json"), { generated: {}, manual: {} });

  const parsed = [];
  for (const folder of new Set(Object.values(SCAN_FOLDERS))) {
    for (const f of await listFiles(path.join(SCAN_DIR, folder))) {
      if (!f.name.toLowerCase().endsWith(".xml")) continue;
      try {
        const text = await fsp.readFile(path.join(SCAN_DIR, folder, f.name), "utf8");
        const p = scanner.parseFile(f.name, text);
        parsed.push({ ...p, folder, size: f.size, meta: index.files?.[f.name] || {} });
      } catch (e) { parsed.push({ filename: f.name, folder, error: e.message, meta: index.files?.[f.name] || {} }); }
    }
  }
  // manual entries win over generated ones and are never overwritten
  const dictionary = { ...scanner.buildDictionary(parsed), ...(dictFile.manual || {}) };
  return { files: parsed, dictionary, unitCodes, platforms: [...new Set(parsed.map(p => p.meta?.platform).filter(Boolean))].sort() };
}

/** One place that turns a parsed Math Lab parameter into a User Math entry.
 *  Both the import endpoint and the upload path go through this. */
function mathParamToUserMath(m, sourceFile, dictionary, unitCodes) {
  const dec = scanner.decodeExpression(m.expression, dictionary, unitCodes);
  const uc = m.unitId ? unitCodes[m.unitId] : null;
  return {
    id: "vcm-" + slug(m.name || path.basename(sourceFile, ".xml")),
    name: (m.name || path.basename(sourceFile, ".xml")).trim(),
    category: "VCM Scanner Math Lab",
    expression: m.expression,
    units: uc?.symbol && uc.symbol !== "?"
      ? `${uc.symbol} (HPT unit code ${m.unitId}, inferred)`
      : (m.unitId ? `HPT unit code ${m.unitId} — meaning unverified` : ""),
    inputs: m.uniqueParameterIDs.map(pid => dictionary[pid]?.label || `#${pid}`).join(", "),
    notes: [
      dec.decoded !== m.expression ? `Decoded: ${dec.decoded}` : "",
      dec.unknown.length ? `Parameter IDs not yet in the channel dictionary: ${dec.unknown.join(", ")}.` : "",
      `From ${sourceFile}; ${m.decimals ?? "?"} decimals.`,
    ].filter(Boolean).join(" "),
    source: `VCM Scanner Math Lab export (${sourceFile})`,
    status: "unverified",
    // An imported formula is only valid on the platform whose layout it came
    // from, and the importer cannot know which that was. Default to unknown so
    // it lands in the quarantined group rather than beside formulas that do
    // apply to this car; retag by hand once the platform is established.
    platform: "unknown",
    assumes: dec.unknown.length
      ? { requires: `References parameter IDs not in the channel dictionary (${dec.unknown.join(", ")}), so neither the channels nor their units have been confirmed. Do not trust the result until they are.` }
      : undefined,
    updated: today(),
  };
}

// ---------- preferences (in the repo, so both machines agree) ----------
const PREFS_FILE = path.join(REPO, "data", "preferences.json");

// Preferences are the one file where falling back is better than failing: they
// are cosmetic and regenerable, and refusing to serve the app over a corrupt
// units setting would be a worse outcome. Still say so rather than sit silent.
async function readPrefs() {
  try {
    const p = JSON.parse(await fsp.readFile(PREFS_FILE, "utf8"));
    return { ...DEFAULT_PREFERENCES, ...p, units: { ...DEFAULT_PREFERENCES.units, ...(p.units || {}) } };
  } catch (e) {
    if (e.code !== "ENOENT")
      console.error(`readPrefs: ${path.relative(REPO, PREFS_FILE)} unreadable (${e.code || e.message}) — using defaults`);
    return structuredClone(DEFAULT_PREFERENCES);
  }
}

async function writePrefs(next) {
  await fsp.mkdir(path.dirname(PREFS_FILE), { recursive: true });
  await writeAtomic(PREFS_FILE, JSON.stringify(next, null, 2) + "\n");
}

// ---------- user math ----------

// Deliberately strict: callers push onto data.parameters and write it back, so
// an empty result from a failed read would wipe the repository.
async function readUserMath() {
  const data = await readJsonOr(USER_MATH, { parameters: [] });
  if (!Array.isArray(data?.parameters))
    throw new Error(`${path.relative(REPO, USER_MATH)} has no parameters array — refusing to overwrite it.`);
  return data;
}

async function writeUserMath(data) {
  await fsp.mkdir(path.dirname(USER_MATH), { recursive: true });
  await writeAtomic(USER_MATH, JSON.stringify(data, null, 2) + "\n");
}

// ---------- log analysis options, from a request's query string ----------
// One reader for the analysis, the compare and the report, so a report always
// shows exactly what the screen did.
// Settings that describe one log. A second log laid beside it keeps its own:
// a scale forced to EQ for one would swap lean and rich in the other.
const ONE_LOG = ["channels", "widebandScale", "commandedScale", "pcmStoich", "widebandDelayMs"];
const withoutOwn = opts => Object.fromEntries(Object.entries(opts).filter(([k]) => !ONE_LOG.includes(k)));

// Two logs compared. own=a or own=b names the log those settings were made on;
// with neither, they are applied to neither. Filters and lean limits go to both,
// so both are judged alike.
async function compareLogs(q, pa, pb) {
  const opts = await logOpts(q), rest = withoutOwn(opts);
  const read = async (p, k) => analyzeLog(await fsp.readFile(p, "utf8"), q.get("own") === k ? opts : rest);
  return compareAnalyses(await read(pa, "a"), await read(pb, "b"), { fileA: path.basename(pa), fileB: path.basename(pb) });
}

// The last few logs read for graphing. Adding a channel or sliding a log must
// not parse 30 MB again; a changed file or setting is read afresh.
const GRAPHED = new Map();
async function graphedLog(p, opts) {
  const { mtimeMs, size } = await fsp.stat(p);
  const { formulas, ...settings } = opts;
  const key = JSON.stringify([p, mtimeMs, size, settings]);
  const log = GRAPHED.get(key) ?? indexLog(await fsp.readFile(p, "utf8"), settings);
  GRAPHED.delete(key); GRAPHED.set(key, log);
  while (GRAPHED.size > 3) GRAPHED.delete(GRAPHED.keys().next().value);
  return log;
}

// What one log adds to the maps of its tune, kept: a map reads every log the
// tune has, and only new or changed files should cost anything the second time.
const MAPPED = new Map();
async function mappedLog(p) {
  const { mtimeMs, size } = await fsp.stat(p), key = JSON.stringify([p, mtimeMs, size]);
  if (!MAPPED.has(key)) {
    const r = analyzeLog(await fsp.readFile(p, "utf8"), {}), w = r.wideband;
    MAPPED.set(key, !r.spark ? { error: r.error || r.reason || "it could not be analysed" } : { spark: r.spark, heat: r.heat,
      wideband: w?.present ? { present: true, map: w.map, scale: w.scale, commandedScale: w.commandedScale, wotSamples: w.wotSamples, leanWotSamples: w.leanWotSamples, setupWarnings: w.setupWarnings } : w });
    if (MAPPED.size > 300) MAPPED.delete(MAPPED.keys().next().value);
  }
  return MAPPED.get(key);
}

// Every log of one tune, or null for an unknown vehicle. A log that cannot be
// read comes back with its reason, never missing.
async function tuneLogs(id, rev) {
  const dir = safeJoin(REPO, path.join("vehicles", id, "datalogs"));
  if (!id || !fs.existsSync(path.dirname(dir))) return null;
  const names = (await listFiles(dir)).map(f => f.name).filter(n => n.match(/_(v\d{3})_/)?.[1] === rev);
  const stem = n => n.replace(/\.[^.]+$/, "").toLowerCase(), isCsv = n => n.toLowerCase().endsWith(".csv");
  const csv = names.filter(isCsv).sort(), logs = [];
  for (const n of csv) {
    try { logs.push({ file: n, ...(await mappedLog(path.join(dir, n))) }); }
    catch (e) { logs.push({ file: n, error: await describeReadError(path.join(dir, n), e) }); }
  }
  for (const n of names.filter(n => !isCsv(n) && !csv.some(c => stem(c) === stem(n)))) logs.push({ file: n, error: "only a .csv can be read here, so export one" });
  return logs;
}

async function logOpts(q) {
  // channel overrides arrive as ch_<role>=<column index>
  const channels = {};
  for (const [k, v] of q.entries()) {
    if (!k.startsWith("ch_")) continue;
    const role = k.slice(3);
    channels[role] = (role === "ltft" || role === "stft") ? v.split(",").map(Number) : Number(v);
  }
  const opts = { channels };
  if (q.get("binSize")) opts.binSize = Number(q.get("binSize"));
  if (q.get("minSamples")) opts.minSamples = Number(q.get("minSamples"));
  const filters = {};
  for (const f of ["minEct", "maxTpsDelta", "maxRpmDelta", "minRpm"]) if (q.get(f)) filters[f] = Number(q.get(f));
  if (q.get("requireClosedLoop") === "0") filters.requireClosedLoop = false;
  if (q.get("excludePe") === "0") filters.excludePe = false;
  if (q.get("minEctUnit")) filters.minEctUnit = q.get("minEctUnit");
  if (Object.keys(filters).length) opts.filters = filters;
  // wideband options: fuel decides the lambda↔AFR conversion, scale resolves
  // the lambda-vs-EQ ambiguity a log can't express
  const prefsNow = await readPrefs();
  opts.fuel = q.get("fuel") || prefsNow.fuel || "gasoline";
  for (const k of ["widebandScale", "commandedScale"]) if (q.get(k)) opts[k] = q.get(k);
  for (const k of ["wotTps", "wotLeanLambda", "wotLeanMarginPct", "widebandStoich", "pcmStoich", "widebandDelayMs"])
    if (q.get(k)) opts[k] = Number(q.get(k));
  // your User Math formulas, evaluated as math channels; a broken formula file
  // must not take the analysis down with it
  try { opts.formulas = (await readUserMath()).parameters; } catch (e) { console.error(`math channels skipped: ${e.message}`); }
  return opts;
}

// ---------- bin compare (shared by the compare view and its report) ----------
async function compareBins(pa, pb, xdfQuery) {
  const [bufA, bufB] = await Promise.all([fsp.readFile(pa), fsp.readFile(pb)]);
  const anA = analyzeBuffer(bufA), anB = analyzeBuffer(bufB);
  const minLen = Math.min(bufA.length, bufB.length);
  let totalDiff = 0;
  for (let i = 0; i < minLen; i++) if (bufA[i] !== bufB[i]) totalDiff++;
  totalDiff += Math.abs(bufA.length - bufB.length);
  const out = {
    comparable: true,
    a: { file: webPath(pa), size: bufA.length, osId: anA?.osId, sha256: crypto.createHash("sha256").update(bufA).digest("hex") },
    b: { file: webPath(pb), size: bufB.length, osId: anB?.osId, sha256: crypto.createHash("sha256").update(bufB).digest("hex") },
    identical: bufA.length === bufB.length && totalDiff === 0,
    totalBytesChanged: totalDiff,
    sizeMismatch: bufA.length !== bufB.length,
  };
  // Table-level diff when a definition is supplied (or auto-found for this OS)
  let xdfPath = xdfQuery;
  if (!xdfPath && anA?.osId && anA.osId === anB?.osId) {
    xdfPath = await definitionFor(anA.osId);
  }
  if (xdfPath) out.tableDiff = await tableDiff(bufA, anA, bufB, xdfPath);
  // the cell-by-cell list is for the changelog draft; the page has its examples
  for (const t of out.tableDiff?.changed || []) delete t.deltas;

  return Object.assign(out, compareRegions(bufA, anA, bufB, anB));
}

// Two bins through one definition. Every calibration segment starts with its
// own 2-byte checksum, which changes with any edit and is not a setting.
async function tableDiff(bufA, anA, bufB, xdfPath) {
  try {
    const xdf = parseXdf(await fsp.readFile(safeJoin(REPO, xdfPath), "utf8"));
    const cal = bufA.length === bufB.length && regionMap(anA)?.filter(r => r.kind === "cal").map(r => ({ ...r, skip: 2 }));
    return { xdf: xdfPath, ...diffTables(bufA, bufB, xdf, { regions: cal || null }) };
  } catch (e) { return { error: "XDF parse failed: " + e.message, xdf: xdfPath }; }
}

// A path as the page and the reports use it: "/" on Windows too.
const webPath = p => path.relative(REPO, p).split(path.sep).join("/");

// A vehicle's .bin against that vehicle's own stock reads. null for a file that
// is not a vehicle's tune, or is the stock read itself.
async function againstStock(p, buf, analysis) {
  const id = webPath(p).match(/^vehicles\/([^/]+)\/tunes\//)?.[1];
  if (!id || !analysis.osId) return null;
  const dir = path.join(REPO, "vehicles", id, "tunes", "stock");
  const names = (await listFiles(dir)).map(f => f.name).filter(n => /\.bin$/i.test(n)).sort();
  const stocks = [];
  for (const n of names) {
    try { const b = await fsp.readFile(path.join(dir, n)); stocks.push({ file: n, buf: b, an: analyzeBuffer(b) }); }
    catch (e) { stocks.push({ file: n, error: await describeReadError(path.join(dir, n), e) }); }
  }
  const r = stockMatch(buf, analysis, stocks);
  return r.file && path.join(dir, r.file) === p ? null : r;
}

// the definition filed for an operating system, as a repo path, or null
async function definitionFor(osId) {
  const cand = (await listFiles(path.join(REPO, "definitions", String(osId)))).find(f => f.name.toLowerCase().endsWith(".xdf"));
  return cand ? path.join("definitions", String(osId), cand.name) : null;
}

// The .bin of a tune, or the stock read when the tune has none: the oldest one
// with good checksums. `own` names the tune's file, so the caller can say which.
async function tuneBin(id, rev) {
  const dir = path.join(REPO, "vehicles", id, "tunes"), bins = async d => (await listFiles(d)).map(f => f.name).filter(n => /\.bin$/i.test(n)).sort();
  const own = rev && rev !== "v000" ? (await bins(dir)).filter(n => n.startsWith(rev)).at(-1) : null;
  let pick = null;
  for (const n of own ? [own] : await bins(path.join(dir, "stock"))) {
    const buf = await fsp.readFile(path.join(dir, own ? "" : "stock", n)), an = analyzeBuffer(buf);
    if (!an?.osId) continue;
    const good = an.checksumSummary === "all checksums OK";
    if (!pick || (good && !pick.good)) pick = { n, buf, an, good };
  }
  return { own, pick };
}

// The MAF table to trace a log on: from the .bin of the tune it was recorded
// on, else from the stock read. The answer always says which file it used.
async function mafTableFor(p) {
  const [, id, rev] = webPath(p).match(/^vehicles\/([^/]+)\/datalogs\/(?:.*_(v\d{3})_)?/) || [];
  if (!id) return null;
  try {
    const { own, pick } = await tuneBin(id, rev);
    if (!pick) return { reason: `it needs a full .bin read of ${rev || "the tune"} or of stock${own ? `, and ${own} could not be read as one` : ""}` };
    const source = { file: pick.n, kind: own || rev === "v000" ? "rev" : "stock", rev }, xdf = await definitionFor(pick.an.osId);
    if (!xdf) return { source, reason: `it needs an XDF for OS ${pick.an.osId} in definitions/${pick.an.osId}/` };
    return { ...readMafTable(pick.buf, parseXdf(await fsp.readFile(path.join(REPO, xdf), "utf8"))), source: { ...source, xdf: path.basename(xdf) } };
  } catch (e) { return { reason: `the files could not be read: ${e.message}` }; }
}

// ---------- routes ----------

async function handleApi(req, res, url) {
  const q = url.searchParams;
  // no-store on every API response. This is a live view of files on disk, and a
  // browser is entitled to cache a GET without it — which means the page can go
  // on showing a snapshot of state from minutes ago, including a file list that
  // no longer matches reality. Nothing in an API response here is ever worth
  // reusing.
  const send = (code, obj) => {
    res.writeHead(code, {
      "content-type": "application/json",
      "cache-control": "no-store, must-revalidate",
    });
    res.end(JSON.stringify(obj));
  };

  // ----- read state -----
  if (req.method === "GET" && url.pathname === "/api/state") {
    const vehicleIds = (await fsp.readdir(path.join(REPO, "vehicles"), { withFileTypes: true }))
      .filter(d => d.isDirectory()).map(d => d.name).sort();
    const vehicles = [];
    for (const id of vehicleIds) vehicles.push(await vehicleState(id));
    const progression = await readProgression();
    const userMath = await readUserMath();
    const platforms = await readPlatforms();
    const definitions = await readDefinitions();
    const donorFiles = await readDonorFiles();
    const docs = await readDocs();
    const preferences = await readPrefs();
    const scannerConfigs = await readScanner();
    const status = await git("status", "--porcelain");
    const last = await git("log", "-1", "--format=%h %ad %s", "--date=format:%Y-%m-%d %H:%M");
    const { ahead, behind } = await syncCounts();
    return send(200, {
      repo: REPO, version: APP_VERSION, vehicles, progression, userMath, platforms, definitions, donorFiles, docs, preferences, quantities: QUANTITIES, fuels: FUELS, scanner: scannerConfigs,
      maxLogBytes: MAX_LOG_BYTES,
      explain: { sections: EXPLAIN, rejects: REJECTS, roles: ROLE_NAMES, glossary: GLOSSARY.map(({ term, text }) => ({ term, text })) },
      git: status.ok ? {
        dirty: status.out ? status.out.split("\n").length : 0,
        lastCommit: last.ok ? last.out : "",
        ahead, behind,
      } : { dirty: 0, lastCommit: "not a git repo yet — run: git init", ahead: null, behind: null },
    });
  }

  // ----- file download / view -----
  if (req.method === "GET" && url.pathname === "/api/file") {
    const p = safeJoin(REPO, q.get("path") || "");
    const st = await fsp.stat(p);
    if (!st.isFile()) return send(404, { error: "not a file" });
    const name = path.basename(p);
    res.writeHead(200, {
      "content-type": MIME[path.extname(name)] || "application/octet-stream",
      "content-length": st.size,
      "content-disposition": q.get("dl") ? attachment(name) : "inline",
      ...FILE_HEADERS,
    });
    fs.createReadStream(p).pipe(res);
    return;
  }

  // ----- read-only bin analysis (platform modules) -----
  if (req.method === "GET" && url.pathname === "/api/analyze") {
    const p = safeJoin(REPO, q.get("path") || "");
    if (!fs.existsSync(p)) return send(404, { error: "file not found" });
    if (path.extname(p).toLowerCase() !== ".bin")
      return send(200, { analyzable: false, reason: "analysis works on raw .bin files only (.hpt is a proprietary HP Tuners format)" });
    const buf = await fsp.readFile(p);
    const analysis = analyzeBuffer(buf);
    if (!analysis) return send(200, { analyzable: false, reason: "no platform module recognizes this file (size/signature mismatch — partial or non-Gen3 read?)" });
    return send(200, { analyzable: true, file: webPath(p), ...analysis, stock: await againstStock(p, buf, analysis), factory: factoryCheck(buf, analysis) });
  }

  // ----- segment-aware bin compare -----
  if (req.method === "GET" && url.pathname === "/api/compare") {
    const pa = safeJoin(REPO, q.get("a") || ""), pb = safeJoin(REPO, q.get("b") || "");
    if (!fs.existsSync(pa) || !fs.existsSync(pb)) return send(404, { error: "one or both files not found" });
    if (![pa, pb].every(p => p.toLowerCase().endsWith(".bin")))
      return send(200, { comparable: false, reason: "compare works on raw .bin files only" });
    return send(200, await compareBins(pa, pb, q.get("xdf")));
  }

  // ----- a batch of logs: propose a date, tune and name for each; writes nothing -----
  if (req.method === "POST" && url.pathname === "/api/logbatch") {
    const b = JSON.parse((await readBody(req)).toString("utf8") || "{}");
    const vdir = safeJoin(REPO, path.join("vehicles", String(b.vehicle || "")));
    if (!b.vehicle || !fs.existsSync(vdir)) return send(400, { error: `unknown vehicle: ${b.vehicle}` });
    if (!Array.isArray(b.files) || !b.files.length || b.files.some(f => typeof f?.name !== "string")) return send(400, { error: "files must list the logs to file" });
    for (const s of Object.values(b.set || {})) { if (s.date) validDate(s.date); if (s.rev) validRev(s.rev); }
    const revs = [...new Set((await listFiles(path.join(vdir, "tunes"))).map(f => f.name.match(/^v\d{3}/)?.[0]).filter(Boolean))].sort();
    let flashes = [];
    try { flashes = flashRows(await readText(path.join(vdir, "flash-log.md"))); } catch (e) { if (e.code !== "ENOENT") flashes = null; }
    flashes = flashes && flashes.filter(f => f.rev === "stock" || REV_RE.test(f.rev));
    const logs = planImport(b.files, { flashes, revisions: revs, filed: await filedLogs(vdir, b.files.map(f => f.size)), set: b.set || {}, today: today() });
    return send(200, { logs, revisions: [...new Set(["v000", ...revs, ...(flashes || []).map(f => f.rev).filter(r => r !== "stock")])].sort() });
  }

  // ----- upload (raw body; metadata in query) -----
  if (req.method === "POST" && url.pathname === "/api/upload") {
    const vehicle = q.get("vehicle"), kind = q.get("kind"), orig = path.basename(q.get("name") || "file.bin");
    const ext = path.extname(orig).toLowerCase() || ".bin";
    if (!EXT_RE.test(ext)) return send(400, { error: `unsupported file extension: ${ext}` });
    const desc = slug(q.get("desc"));
    const date = validDate(q.get("date"));

    // A Math Lab parameter uploaded from the User Math tab: the XML is kept as
    // the loadable scanner artifact AND an entry is created here, since that's
    // where math lives now.
    if (kind === "mathparam") {
      const body = await readBody(req);
      if (!body.length) return send(400, { error: "empty upload" });
      const text = body.toString("utf8");
      if (scanner.detectType(orig, text) !== "math")
        return send(400, { error: "that isn't a Math Lab parameter — expected a .MathParameter.xml export" });
      const dir = safeJoin(REPO, path.join("vcm-scanner", "math"));
      await fsp.mkdir(dir, { recursive: true });
      const dest = inside(dir, orig);
      await fsp.writeFile(dest, body);

      const { dictionary, unitCodes } = await readScanner();
      const m = scanner.parseFile(path.basename(orig), text);
      const entry = mathParamToUserMath(m, path.basename(orig), dictionary, unitCodes);
      const data = await readUserMath();
      const i = data.parameters.findIndex(x => x.id === entry.id);
      const replaced = i >= 0;
      if (replaced) data.parameters[i] = { ...data.parameters[i], ...entry }; else data.parameters.push(entry);
      await writeUserMath(data);
      return send(200, { saved: path.relative(REPO, dest), id: entry.id, name: entry.name, replaced });
    }

    // VCM Scanner configs: type detected from the XML, filed by type,
    // original filename preserved so the scanner can load it back
    if (kind === "scanner") {
      const body = await readBody(req);
      if (!body.length) return send(400, { error: "empty upload" });
      const text = body.toString("utf8");
      const type = scanner.detectType(orig, text);
      if (!type) return send(400, { error: "not a recognised VCM Scanner file (expected Channels, Charts, Graphs, Layout or MathParameter XML)" });
      const folder = SCAN_FOLDERS[type];
      const dir = safeJoin(REPO, path.join("vcm-scanner", folder));
      await fsp.mkdir(dir, { recursive: true });
      const dest = inside(dir, orig);
      const existed = fs.existsSync(dest);
      await fsp.writeFile(dest, body);
      // record metadata so the platform filter has something to work with
      const idxFile = path.join(SCAN_DIR, "index.json");
      const idx = await readJsonOr(idxFile, { files: {} });
      idx.files ??= {};
      idx.files[path.basename(orig)] = {
        platform: q.get("platform") || null, vehicle: q.get("vehicle") || null,
        notes: q.get("notes") || "", added: today(),
        ...(existed ? { replaced: today() } : {}),
      };
      await writeAtomic(idxFile, JSON.stringify(idx, null, 2) + "\n");
      return send(200, { saved: path.relative(REPO, dest), size: body.length, type, replaced: existed });
    }

    // donor/practice files belong to no vehicle
    if (kind === "donor") {
      const body = await readBody(req);
      if (!body.length) return send(400, { error: "empty upload" });
      const ddir = safeJoin(REPO, "donor-files");
      await fsp.mkdir(ddir, { recursive: true });
      const base = slug(q.get("desc")) || path.basename(orig, ext);
      let dest = path.join(ddir, `${base}${ext}`);
      let n = 2;
      while (fs.existsSync(dest)) dest = path.join(ddir, `${base}-${n++}${ext}`);
      await fsp.writeFile(dest, body);
      return send(200, { saved: path.relative(REPO, dest), size: body.length, analysis: ext === ".bin" ? analyzeBuffer(body) : null });
    }

    // definitions are keyed by OS ID, not by vehicle
    if (kind === "definition") {
      const osid = (q.get("osid") || "").replace(/[^0-9A-Za-z_-]/g, "");
      if (!osid) return send(400, { error: "osid required for definitions" });
      const body = await readBody(req);
      if (!body.length) return send(400, { error: "empty upload" });
      const ddir = safeJoin(REPO, path.join("definitions", osid));
      await fsp.mkdir(ddir, { recursive: true });
      const dest = inside(ddir, orig);
      await fsp.writeFile(dest, body);
      // every OS folder gets a SOURCES.md scaffold — provenance matters for community XDFs
      const sources = path.join(ddir, "SOURCES.md");
      if (!fs.existsSync(sources)) {
        await fsp.writeFile(sources,
          `# Sources — OS ${osid}\n\n| File | Source (thread/URL) | Author | Added |\n|---|---|---|---|\n| ${path.basename(orig)} | *(fill in)* | | ${today()} |\n`);
      }
      return send(200, { saved: path.relative(REPO, dest), size: body.length });
    }

    const vdir = safeJoin(REPO, path.join("vehicles", vehicle || ""));
    if (!fs.existsSync(vdir)) return send(400, { error: `unknown vehicle: ${vehicle}` });
    const body = await readBody(req);
    if (!body.length) return send(400, { error: "empty upload" });

    // duplicate detection: identical bytes already checked in?
    const bodySha = crypto.createHash("sha256").update(body).digest("hex");
    if (kind === "stock" || kind === "tune") {
      const existing = [
        ...(await listFiles(path.join(vdir, "tunes"), { withHash: true })).filter(f => f.name !== "CHANGELOG.md"),
        ...(await listFiles(path.join(vdir, "tunes", "stock"), { withHash: true })),
      ];
      const dupe = existing.find(f => f.sha256 === bodySha);
      if (dupe) return send(409, { error: `identical file already checked in as ${dupe.name} — nothing new to save` });
    }

    if (kind === "datalog") {
      const dupe = (await filedLogs(vdir, [body.length])).find(f => f.sha256 === bodySha);
      if (dupe) return send(409, { error: `identical log already filed as ${dupe.name}` });
    }

    let dest, rel;
    if (kind === "stock") {
      dest = inside(path.join(vdir, "tunes", "stock"), `stock_${date}_${desc || "full-read"}${ext}`);
      if (fs.existsSync(dest)) return send(409, { error: "a stock file with that name already exists — stock is never overwritten" });
    } else if (kind === "tune") {
      // optional rev override lets a second format (.bin + .hpt) attach to an existing revision
      let rev = q.get("rev");
      if (rev) validRev(rev);
      if (!rev) rev = nextRev((await listFiles(path.join(vdir, "tunes"))));
      dest = inside(path.join(vdir, "tunes"), `${rev}_${date}_${desc || "revision"}${ext}`);
    } else if (kind === "datalog") {
      const rev = validRev(q.get("rev") || "v000");
      dest = inside(path.join(vdir, "datalogs"), `${date}_${rev}_${desc || "log"}${ext}`);
    } else return send(400, { error: "kind must be stock|tune|datalog" });

    await fsp.writeFile(dest, body, { flag: "wx" }).catch(async e => {
      if (e.code !== "EEXIST") throw e;
      // rename the FILE — replacing ".bin" in the whole path could hit a folder
      const p = path.parse(dest);
      dest = path.join(p.dir, `${p.name}-${Date.now() % 10000}${p.ext}`);
      await fsp.writeFile(dest, body, { flag: "wx" });
    });
    rel = webPath(dest);
    // Gen3 .bin uploads get analyzed on the way in (read-only; bad-read protection)
    let analysis = null;
    if (ext === ".bin") analysis = analyzeBuffer(body);

    // Cross-check the bin's VIN against the vehicle profile. A donor/practice
    // bin once sailed through as a "baseline" because nothing compared them.
    let vinCheck = null;
    if (analysis?.eeprom?.vin) {
      let profileVin = "";
      try {
        const vtext = await readText(path.join(vdir, "vehicle.md"));
        const row = vtext.match(/^\| VIN \| (.*?) \|$/m)?.[1]?.trim() || "";
        if (/^[A-HJ-NPR-Z0-9]{17}$/i.test(row)) profileVin = row.toUpperCase();
      } catch {}
      vinCheck = profileVin
        ? (profileVin === analysis.eeprom.vin.toUpperCase()
            ? { status: "match", vin: analysis.eeprom.vin }
            : { status: "mismatch", vin: analysis.eeprom.vin, profileVin })
        : { status: "unknown", vin: analysis.eeprom.vin };
    }

    // Auto-complete the stock-read milestone only when the file is provably
    // this vehicle's: clean checksums AND a VIN matching the profile.
    let milestoneChecked = false;
    if (kind === "stock" && analysis?.checksumSummary === "all checksums OK" && vinCheck?.status === "match") {
      try {
        const pfile = path.join(REPO, "PROGRESSION.md");
        let ptext = await readText(pfile);
        const m = ptext.match(/^- \[ \] (Stock read archived[^\n]*)$/m);
        if (m) {
          ptext = ptext.replace(m[0], `- [x] ${m[1]}`);
          await writeAtomic(pfile, ptext);
          milestoneChecked = true;
        }
      } catch {}
    }
    // a stock read that is not factory everywhere means somebody tuned this car before
    const factory = kind === "stock" && analysis ? factoryCheck(body, analysis) : null;
    return send(200, { saved: rel, size: body.length, analysis, vinCheck, milestoneChecked, factory });
  }

  // ----- datalog CSV quick summary -----
  if (req.method === "GET" && url.pathname === "/api/logsummary") {
    const p = safeJoin(REPO, q.get("path") || "");
    if (path.extname(p).toLowerCase() !== ".csv")
      return send(200, { ok: false, reason: ".hpl is a proprietary format — export CSV from VCM Scanner / PCM Logger to analyze here" });
    // Through the analyser's parser, not a raw comma split: an HP Tuners export
    // has a preamble, sparse rows and commas inside channel names, and the
    // split reported one channel named "HP Tuners CSV Log File" for all of them.
    const parsed = parseCsv(await fsp.readFile(p, "utf8"));
    if (!parsed.headers.length || !parsed.rows.length) return send(200, { ok: false, reason: "no data rows" });
    // The same timestamp clean-up the analysis uses: one corrupt stamp made a
    // 35-minute log report a duration of 16,777 s.
    const time = parsed.timeIdx != null && parsed.timeIdx >= 0 ? normalizeTime(parsed) : null;
    const rows = time ? time.rows : parsed.rows;
    const cols = parsed.headers.map(() => ({ min: Infinity, max: -Infinity, sum: 0, n: 0 }));
    for (const row of rows) {
      for (let c = 0; c < cols.length; c++) {
        const v = row[c];
        if (typeof v !== "number" || !Number.isFinite(v)) continue;
        const s = cols[c];
        if (v < s.min) s.min = v;
        if (v > s.max) s.max = v;
        s.sum += v; s.n++;
      }
    }
    // every channel carries the unit stated in its own header; converted
    // values additionally name the unit they came from
    const prefs = await readPrefs();
    const channels = parsed.headers.map((h, i) => {
      if (!cols[i].n) return { name: h, nonNumeric: true };
      const u = detectUnit(h);
      const native = u?.unit ?? null;
      const target = u?.convertible && u.quantity ? (prefs.units[u.quantity] || native) : native;
      const conv = v => (native && target && native !== target ? +convert(v, native, target).toFixed(3) : v);
      return {
        name: h, samples: cols[i].n, unit: target, nativeUnit: native,
        converted: !!(native && target && native !== target),
        min: conv(cols[i].min), max: conv(cols[i].max), avg: conv(cols[i].sum / cols[i].n),
      };
    });
    const ti = parsed.timeIdx ?? parsed.headers.findIndex(h => /^(time|offset)/i.test(h));
    const timeCol = ti >= 0 ? cols[ti] : null;
    return send(200, {
      ok: true, format: parsed.format, rows: parsed.rows.length, channels,
      durationSec: timeCol && timeCol.n ? +(timeCol.max - timeCol.min).toFixed(1) : null,
      durationUnit: "s",
      sessions: time?.segments ?? 1, corruptTimestamps: time?.droppedRows ?? 0,
    });
  }

  // everything below has a JSON body
  const jsonBody = async () => JSON.parse((await readBody(req)).toString("utf8") || "{}");

  // ----- share a log: scrub it, package it outside the repo, preview it -----
  if (req.method === "POST" && url.pathname === "/api/submission/prepare") {
    const b = await jsonBody();
    const p = safeJoin(REPO, b.path || "");
    if (!fs.existsSync(p) || !p.toLowerCase().endsWith(".csv")) return send(404, { error: "that log does not exist or is not a CSV" });
    const name = path.basename(p);
    if (vinInName(name)) return send(400, { error: "the file NAME looks like it contains a VIN, and it would appear in the public issue — rename the file first" });
    const { text, findings } = scrubText(await fsp.readFile(p, "utf8"));
    const r = analyzeLog(text, {});
    if (r.error) return send(400, { error: `the analyser could not read this file: ${r.error}` });
    const vid = path.relative(REPO, p).split(path.sep)[1] || "";
    const fields = vehicleFields(await readText(path.join(REPO, "vehicles", vid, "vehicle.md")).catch(() => ""));
    const wideband = r.wideband?.present ? `${r.wideband.channel} (read as ${r.wideband.scale.scale})` : "";
    const issue = buildIssue(r, { file: name, ...fields });
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}_${slug(name.replace(/\.csv$/i, ""))}`;
    await fsp.mkdir(STORE, { recursive: true });
    const dir = inside(STORE, id);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(inside(dir, name), text);
    await fsp.writeFile(inside(dir, "issue.json"), JSON.stringify({ ...issue, ...fields, wideband, file: name }, null, 2));
    const gh = ghReady();
    return send(200, {
      id, title: issue.title, body: issue.body, redactions: findings, scrubbedName: name, size: Buffer.byteLength(text),
      platform: fields.platform, vehicle: fields.vehicle, wideband, project: PROJECT,
      prefillUrl: prefillUrl(PROJECT, { title: issue.title, ...fields, wideband }), gh,
    });
  }

  if (req.method === "POST" && url.pathname === "/api/submission/post") {
    const b = await jsonBody();
    if (!/^[\w-]{6,80}$/.test(b.id || "")) return send(400, { error: "bad submission id" });
    if (!b.confirmed) return send(400, { error: "the four confirmations are required before posting" });
    const dir = inside(STORE, b.id);
    if (!fs.existsSync(dir)) return send(404, { error: "no such submission — prepare it again" });
    const gh = ghReady();
    if (!gh.ready) return send(400, { error: `${gh.why}. Use “Open GitHub's form” instead.` });
    const meta = JSON.parse(await fsp.readFile(inside(dir, "issue.json"), "utf8"));
    const what = String(b.what || "").trim();
    const body = what ? meta.body.replace("<!-- what you were doing, and what looks wrong -->", what) : meta.body;
    const r = postWithGh({ csvPath: inside(dir, meta.file), title: meta.title, body, project: PROJECT });
    if (!r.ok) return send(502, { error: r.error, gistUrl: r.gistUrl });
    await fsp.writeFile(inside(dir, "posted.json"), JSON.stringify(r, null, 2));
    return send(200, r);
  }

  // ----- save a report into the vehicle's reports/ folder -----
  if (req.method === "POST" && url.pathname === "/api/report/save") {
    const b = await jsonBody();
    const vdir = safeJoin(REPO, path.join("vehicles", b.vehicle || ""));
    if (!b.vehicle || !fs.existsSync(vdir)) return send(400, { error: `unknown vehicle: ${b.vehicle}` });
    if (!/^[\w.-]{1,120}\.md$/.test(b.filename || "")) return send(400, { error: "report file name must be letters, digits, dots, dashes and end in .md" });
    if (typeof b.markdown !== "string" || !b.markdown.trim()) return send(400, { error: "empty report" });
    const dir = path.join(vdir, "reports");
    await fsp.mkdir(dir, { recursive: true });
    let dest = inside(dir, b.filename), n = 2;
    while (fs.existsSync(dest)) dest = inside(dir, b.filename.replace(/\.md$/, `-${n++}.md`));
    await fsp.writeFile(dest, b.markdown);
    return send(200, { saved: path.relative(REPO, dest) });
  }

  // ----- draft a revision's "Changed" line from its .bin; writes nothing -----
  if (req.method === "POST" && url.pathname === "/api/draftchanges") {
    const id = q.get("vehicle") || "", vdir = safeJoin(REPO, path.join("vehicles", id));
    if (!id || !fs.existsSync(vdir)) return send(400, { error: `unknown vehicle: ${id}` });
    const typed = (q.get("base") || "").trim().toLowerCase(), rev = typed.match(/^v\d{3}\b/)?.[0] || null;
    const buf = await readBody(req), an = analyzeBuffer(buf);
    if (!an?.osId) return send(200, { ok: true, text: "", reason: "this is not a full .bin read the app recognizes" });
    const { own, pick } = await tuneBin(id, rev);
    if (!pick) return send(200, { ok: true, text: "", reason: own ? `${own} could not be read as a full .bin` : "there is no stock .bin to compare it with" });
    const sameOs = pick.an.osId === an.osId && pick.buf.length === buf.length, xdf = sameOs && await definitionFor(an.osId);
    const diff = xdf ? await tableDiff(pick.buf, pick.an, buf, xdf) : null;
    return send(200, { ok: true, base: pick.n, xdf: xdf ? path.basename(xdf) : null, noBinFor: rev && rev !== "v000" && !own ? rev : null,
      ...draftChanged({ baseFile: pick.n, sameOs, base: pick.an, file: an, diff, ...(sameOs ? compareRegions(pick.buf, pick.an, buf, an) : {}) }) });
  }

  // ----- changelog entry (prepended below the --- separator) -----
  if (req.method === "POST" && url.pathname === "/api/changelog") {
    const b = await jsonBody();
    const file = safeJoin(REPO, path.join("vehicles", b.vehicle || "", "tunes", "CHANGELOG.md"));
    let text = await readText(file);
    // each field is one bullet: a line break would start a line the format does not have
    const oneLine = v => String(v || "").replace(/\s*[\r\n]+\s*/g, " ").trim();
    // a second format of a checked-in tune: only what its entry leaves blank
    if (b.fill) {
      const r = fillEntry(text, validRev(b.rev), { Base: oneLine(b.base), Changed: oneLine(b.changed), Why: oneLine(b.why) });
      if (r?.filled.length) await writeAtomic(file, r.text);
      return send(200, { ok: true, entry: !!r, filled: r?.filled || [], kept: r?.kept || [] });
    }
    const entry = [
      `## ${validRev(b.rev)} — ${validDate(b.date)} — ${oneLine(b.title)}`.trimEnd(),
      `- **Base:** ${oneLine(b.base)}`,
      `- **Changed:** ${oneLine(b.changed)}`,
      `- **Why:** ${oneLine(b.why)}`,
      `- **Result:** ${oneLine(b.result) || "(pending)"}`,
      "",
    ].join("\n");
    const sep = text.indexOf("\n---\n");
    text = sep >= 0
      ? text.slice(0, sep + 5) + "\n" + entry + text.slice(sep + 5)
      : text + "\n" + entry;
    // drop the placeholder line once real entries exist
    text = text.replace(/\n\*\(No revisions yet\..*?\)\*\n?/, "\n");
    await writeAtomic(file, text);
    return send(200, { ok: true });
  }

  // ----- session log -----
  if (req.method === "POST" && url.pathname === "/api/session") {
    const b = await jsonBody();
    const date = validDate(b.date);
    const dir = safeJoin(REPO, path.join("vehicles", b.vehicle || "", "sessions"));
    if (!fs.existsSync(dir)) return send(400, { error: `unknown vehicle: ${b.vehicle}` });
    let file = inside(dir, `${date}_session.md`);
    let n = 2;
    while (fs.existsSync(file)) file = inside(dir, `${date}_session-${n++}.md`);
    const md = [
      `# Tuning Session — ${date}`,
      "",
      `**Vehicle:** ${b.vehicle}`,
      `**Goal for this session:** ${b.goal || ""}`,
      `**Tune revision flashed:** ${b.rev || "—"}`,
      `**Tools used:** ${b.tools || ""}`,
      "",
      "## Datalogs captured",
      "",
      b.datalogs || "-",
      "",
      "## Observations",
      "",
      b.observations || "-",
      "",
      "## Changes made",
      "",
      b.changes || "-",
      "",
      "## Result",
      "",
      b.result || "-",
      "",
      "## Next steps",
      "",
      b.next || "-",
      "",
      "## Concepts practiced (update PROGRESSION.md)",
      "",
      b.concepts || "-",
      "",
    ].join("\n");
    await fsp.writeFile(file, md);
    return send(200, { saved: path.relative(REPO, file) });
  }

  // ----- VCM Scanner: add/remove a manual dictionary entry -----
  // Manual entries survive regeneration and win over harvested ones, so a name
  // read off the scanner's parameter list can be recorded without charting it.
  if (req.method === "POST" && url.pathname === "/api/scanner-dictionary") {
    const b = await jsonBody();
    const file = path.join(SCAN_DIR, "channel-dictionary.json");
    const dict = await readJsonOr(file, { generated: {}, manual: {} });
    dict.manual ??= {};
    const id = String(b.parameterID || "").trim();
    if (!/^\d+$/.test(id)) return send(400, { error: "parameter ID must be numeric" });
    if (b.delete) {
      delete dict.manual[id];
    } else {
      if (!b.label?.trim()) return send(400, { error: "a name is required" });
      dict.manual[id] = {
        parameterID: id, label: b.label.trim(),
        unitIds: b.unitId ? [String(b.unitId).trim()] : [],
        sources: ["manual entry"],
        notes: b.notes || "",
      };
    }
    await writeAtomic(file, JSON.stringify(dict, null, 2) + "\n");
    return send(200, { ok: true, manualCount: Object.keys(dict.manual).length });
  }

  // ----- VCM Scanner: one file, fully decoded -----
  if (req.method === "GET" && url.pathname === "/api/scanner-file") {
    const rel = q.get("path") || "";
    const p = safeJoin(REPO, rel);
    if (!fs.existsSync(p)) return send(404, { error: "file not found" });
    const { dictionary, unitCodes } = await readScanner();
    const parsed = scanner.parseFile(path.basename(p), await fsp.readFile(p, "utf8"));
    if (parsed.type === "channels") parsed.decodedChannels = scanner.decodeChannels(parsed, dictionary);
    if (parsed.type === "math") parsed.decoded = scanner.decodeExpression(parsed.expression, dictionary, unitCodes);
    return send(200, { ok: true, file: rel, ...parsed });
  }

  // ----- VCM Scanner: import a math parameter into the User Math repo -----
  if (req.method === "POST" && url.pathname === "/api/scanner-import-math") {
    const b = await jsonBody();
    const p = safeJoin(REPO, b.path || "");
    if (!fs.existsSync(p)) return send(404, { error: "file not found" });
    const m = scanner.parseFile(path.basename(p), await fsp.readFile(p, "utf8"));
    if (m.type !== "math") return send(400, { error: "that file is not a Math Lab parameter" });
    const { dictionary, unitCodes } = await readScanner();
    const entry = mathParamToUserMath(m, path.basename(p), dictionary, unitCodes);
    const data = await readUserMath();
    if (data.parameters.some(x => x.id === entry.id))
      return send(409, { error: `${entry.name} is already in the User Math repository` });
    data.parameters.push(entry);
    await writeUserMath(data);
    return send(200, { ok: true, id: entry.id, name: entry.name });
  }

  // ----- export a User Math entry as a VCM Scanner Math Lab parameter -----
  // Completes the round trip: write a formula here, load it in the scanner.
  if (req.method === "GET" && url.pathname === "/api/usermath-export") {
    const data = await readUserMath();
    const p = data.parameters.find(x => x.id === q.get("id"));
    if (!p) return send(404, { error: "no such user math parameter" });
    const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\n/g, "&#xA;");
    // recover the numeric HPT unit code if the entry carries one
    const unitCode = String(p.units || "").match(/unit code (\d+)/)?.[1] || "";
    const decimals = String(p.notes || "").match(/(\d+) decimals/)?.[1] || "2";
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<MathParameter Notes="${esc(p.notes)}" Decimals="${esc(decimals)}" Unit="${esc(unitCode)}" Expression="${esc(p.expression)}" Abbreviation="" Name="${esc(p.name)}" />\n`;
    const filename = `${slug(p.name) || "parameter"}.MathParameter.xml`;
    res.writeHead(200, {
      "content-type": "application/xml; charset=utf-8",
      "content-disposition": attachment(filename),
      "cache-control": "no-store",
    });
    return res.end(xml);
  }

  // ----- preferences -----
  if (req.method === "GET" && url.pathname === "/api/preferences") {
    return send(200, { preferences: await readPrefs(), quantities: QUANTITIES });
  }
  if (req.method === "POST" && url.pathname === "/api/preferences") {
    const b = await jsonBody();
    const cur = await readPrefs();
    const units = { ...cur.units };
    for (const [q, u] of Object.entries(b.units || {})) {
      if (!QUANTITIES[q]) return send(400, { error: `unknown quantity: ${q}` });
      if (!QUANTITIES[q].units.includes(u)) return send(400, { error: `${u} is not a valid unit for ${q}` });
      units[q] = u;
    }
    const next = { ...cur, units };
    await writePrefs(next);
    return send(200, { preferences: next });
  }

  // ----- XDF: list tables in a definition -----
  if (req.method === "GET" && url.pathname === "/api/xdf") {
    const p = safeJoin(REPO, q.get("path") || "");
    if (!fs.existsSync(p)) return send(404, { error: "definition not found" });
    try {
      const parsed = parseXdf(await fsp.readFile(p, "utf8"));
      // keep the payload small — full axis detail comes with /api/xdf-table
      return send(200, {
        ok: true, file: path.relative(REPO, p),
        title: parsed.title, description: parsed.description,
        baseOffset: parsed.baseOffset, tableCount: parsed.tableCount, constantCount: parsed.constantCount, switchCount: parsed.switchCount,
        tables: parsed.tables.map(t => ({
          id: t.id, title: t.title, categories: t.categories, rows: t.rows, cols: t.cols,
          address: t.z?.address, bits: t.z?.bits, units: t.z?.units,
          signed: t.z?.signed, lsbFirst: t.z?.lsbFirst, columnMajor: t.z?.columnMajor,
        })),
        constants: parsed.constants.map(c => ({ id: c.id, title: c.title, units: c.units, address: c.address })),
      });
    } catch (e) { return send(200, { ok: false, reason: "could not parse this XDF: " + e.message }); }
  }

  // ----- XDF + bin: render one table's values -----
  if (req.method === "GET" && url.pathname === "/api/xdf-table") {
    const xp = safeJoin(REPO, q.get("xdf") || ""), bp = safeJoin(REPO, q.get("bin") || "");
    if (!fs.existsSync(xp) || !fs.existsSync(bp)) return send(404, { error: "xdf or bin not found" });
    const parsed = parseXdf(await fsp.readFile(xp, "utf8"));
    const table = parsed.tables.find(t => t.id === q.get("id")) || parsed.tables[Number(q.get("index") || 0)];
    if (!table) return send(404, { error: "table not found in this definition" });
    const buf = await fsp.readFile(bp);
    return send(200, { ok: true, table: readTable(buf, table),
      note: "Values are read through the XDF — a definition written for a different OS will produce confident nonsense. Draft readings." });
  }

  // ----- vehicle timeline -----
  if (req.method === "GET" && url.pathname === "/api/timeline") {
    const id = q.get("vehicle") || "";
    if (!fs.existsSync(safeJoin(REPO, path.join("vehicles", id)))) return send(400, { error: `unknown vehicle: ${id}` });
    return send(200, { vehicle: id, ...(await buildTimeline(id)) });
  }

  // ----- datalog analysis: filtered trim bins + heat map -----
  if (req.method === "GET" && url.pathname === "/api/loganalysis") {
    const p = safeJoin(REPO, q.get("path") || "");
    if (path.extname(p).toLowerCase() !== ".csv")
      return send(200, { ok: false, reason: "analysis needs a CSV — export one from VCM Scanner (Scan → Export)" });
    if (!fs.existsSync(p)) return send(404, { error: "file not found" });
    return send(200, { ok: true, file: path.relative(REPO, p), preferences: await readPrefs(),
                       ...analyzeLog(await fsp.readFile(p, "utf8"), { ...(await logOpts(q)), mafTable: await mafTableFor(p) }) });
  }

  // ----- log graph: channels against time, one log or two -----
  if (req.method === "GET" && url.pathname === "/api/loggraph") {
    const pa = safeJoin(REPO, q.get("path") || ""), pb = q.get("with") ? safeJoin(REPO, q.get("with")) : null;
    if (![pa, pb].every(p => p === null || (fs.existsSync(p) && p.toLowerCase().endsWith(".csv")))) return send(404, { error: "the log must exist and be a CSV file" });
    const opts = await logOpts(q);
    const a = await graphedLog(pa, opts);
    const b = pb && await graphedLog(pb, withoutOwn(opts));
    for (const [log, p] of [[a, pa], [b, pb]]) if (log?.error) return send(200, { ok: false, reason: `${path.basename(p)}: ${log.error}` });
    const want = q.get("channels") ? q.get("channels").split(",").map(Number) : null;
    return send(200, { ok: true, ...graphData(a, want, b) });
  }

  // ----- every log of one tune on one map: knock, or fueling -----
  if (req.method === "GET" && (url.pathname === "/api/knockmap" || url.pathname === "/api/fuelmap")) {
    const id = q.get("vehicle") || "", rev = validRev(q.get("rev")), logs = await tuneLogs(id, rev);
    if (!logs) return send(404, { error: `unknown vehicle: ${id}` });
    return send(200, { ok: true, rev, ...(url.pathname === "/api/fuelmap" ? combineFuel(logs)
      : combineKnock(logs, { tempUnit: (await readPrefs()).units?.temperature || "°F" })) });
  }

  // ----- before / after: two logs of the same vehicle -----
  if (req.method === "GET" && url.pathname === "/api/logcompare") {
    const pa = safeJoin(REPO, q.get("a") || ""), pb = safeJoin(REPO, q.get("b") || "");
    if (![pa, pb].every(p => fs.existsSync(p) && p.toLowerCase().endsWith(".csv"))) return send(404, { error: "both logs must exist and be CSV files" });
    return send(200, { ok: true, ...(await compareLogs(q, pa, pb)) });
  }

  // ----- reports: markdown, saved or printed -----
  if (req.method === "GET" && url.pathname === "/api/report") {
    const meta = { version: APP_VERSION, generated: today() };
    const kind = q.get("kind");
    const vehicleOf = rel => rel.split("/")[1] || "";
    if (kind === "log") {
      const p = safeJoin(REPO, q.get("path") || "");
      if (!fs.existsSync(p)) return send(404, { error: "file not found" });
      const r = analyzeLog(await fsp.readFile(p, "utf8"), await logOpts(q));
      const file = path.basename(p);
      return send(200, { markdown: logReport(r, { ...meta, file, rev: file.match(/_(v\d{3})_/)?.[1], vehicle: vehicleOf(path.relative(REPO, p)) }),
                         filename: file.replace(/\.csv$/i, "") + "_analysis.md", vehicle: vehicleOf(path.relative(REPO, p)) });
    }
    if (kind === "logcompare") {
      const pa = safeJoin(REPO, q.get("a") || ""), pb = safeJoin(REPO, q.get("b") || "");
      if (![pa, pb].every(p => fs.existsSync(p))) return send(404, { error: "both logs must exist" });
      const d = await compareLogs(q, pa, pb);
      return send(200, { markdown: logCompareReport(d, { ...meta, vehicle: vehicleOf(path.relative(REPO, pa)) }),
                         filename: `${today()}_${d.a.rev || "a"}-vs-${d.b.rev || "b"}_compare.md`, vehicle: vehicleOf(path.relative(REPO, pa)) });
    }
    if (kind === "vehicle") {
      const id = q.get("vehicle") || "";
      if (!fs.existsSync(safeJoin(REPO, path.join("vehicles", id))) || !id) return send(404, { error: `unknown vehicle: ${id}` });
      return send(200, { markdown: vehicleReport(await vehicleState(id), await buildTimeline(id), meta),
                         filename: `${today()}_vehicle-history.md`, vehicle: id });
    }
    if (kind === "bincompare") {
      const pa = safeJoin(REPO, q.get("a") || ""), pb = safeJoin(REPO, q.get("b") || "");
      if (![pa, pb].every(p => fs.existsSync(p) && p.toLowerCase().endsWith(".bin"))) return send(404, { error: "both files must exist and be .bin" });
      const c = await compareBins(pa, pb, q.get("xdf"));
      const name = f => path.basename(f).replace(/\.bin$/i, "");
      return send(200, { markdown: binCompareReport(c, meta), filename: `${name(pa)}_vs_${name(pb)}_bin-compare.md`, vehicle: vehicleOf(path.relative(REPO, pa)) });
    }
    if (kind === "session") {
      const p = safeJoin(REPO, q.get("path") || "");
      if (!fs.existsSync(p) || !p.endsWith(".md")) return send(404, { error: "session not found" });
      return send(200, { markdown: await readText(p), filename: path.basename(p), vehicle: vehicleOf(path.relative(REPO, p)) });
    }
    return send(400, { error: "kind must be log, logcompare, vehicle, bincompare or session" });
  }

  // ----- share a log with the project: prepare / download / post -----
  if (req.method === "GET" && url.pathname === "/api/submission/file") {
    const id = q.get("id") || "";
    if (!/^[\w-]{6,80}$/.test(id)) return send(400, { error: "bad submission id" });
    const dir = inside(STORE, id);
    const csv = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).find(f => f.endsWith(".csv"));
    if (!csv) return send(404, { error: "no such submission" });
    const p = inside(dir, csv);
    res.writeHead(200, { "content-type": "text/csv", "content-disposition": attachment(csv), "cache-control": "no-store", ...FILE_HEADERS });
    fs.createReadStream(p).pipe(res);
    return;
  }

  // ----- pre-flash checklist (parsed from the template) -----
  if (req.method === "GET" && url.pathname === "/api/checklist") {
    return send(200, { sections: await readChecklist() });
  }

  // ----- record a flash (checklist-gated) -----
  if (req.method === "POST" && url.pathname === "/api/flashed") {
    const b = await jsonBody();
    const vdir = safeJoin(REPO, path.join("vehicles", b.vehicle || ""));
    if (!fs.existsSync(vdir)) return send(400, { error: `unknown vehicle: ${b.vehicle}` });
    if (!b.rev) return send(400, { error: "which revision was flashed?" });
    validRev(b.rev, { allowStock: true });

    // Enforcement, not decoration: re-parse the template and require every item.
    // A client that skips the UI still cannot record a flash.
    const sections = await readChecklist();
    const required = sections.flatMap(s => s.items.map(i => i.id));
    const checked = new Set(Array.isArray(b.checked) ? b.checked : []);
    const missing = required.filter(id => !checked.has(id));
    if (missing.length) {
      const labels = sections.flatMap(s => s.items).filter(i => missing.includes(i.id)).map(i => i.label);
      return send(400, { error: "pre-flash checklist incomplete", missing, missingLabels: labels });
    }

    const date = validDate(b.date);
    // Both profile bullets must exist BEFORE anything is written: updating one
    // and then failing on the other left a half-recorded flash.
    const vfile = path.join(vdir, "vehicle.md");
    let vtext = await readText(vfile);
    for (const [label, value] of [["Current tune revision", `${b.rev} (flashed ${date})`], ["Last flashed", date]]) {
      const re = new RegExp(`^- ${label}: .*$`, "m");
      if (!re.test(vtext)) return send(400, { error: `vehicle.md has no "- ${label}:" line — add it under "Current state", then record the flash again` });
      vtext = vtext.replace(re, `- ${label}: ${value}`);
    }

    // flash log — one row per flash, created on first use
    const logFile = path.join(vdir, "flash-log.md");
    const cell = v => String(v || "").replace(/[|\r\n]+/g, "/").trim();
    const row = `| ${date} | ${b.rev} | ${cell(b.adapter) || "—"} | ${cell(b.notes) || "—"} |`;
    if (fs.existsSync(logFile)) {
      const text = (await readText(logFile)).trimEnd();
      await writeAtomic(logFile, text + "\n" + row + "\n");
    } else {
      await fsp.writeFile(logFile,
        `# Flash log — ${b.vehicle}\n\nEvery write recorded here, newest at the bottom. Written by the app only\nafter the full pre-flash checklist has been completed.\n\n| Date | Revision | Adapter | Notes |\n|---|---|---|---|\n${row}\n`);
    }
    await writeAtomic(vfile, vtext);

    // first recorded flash ticks the milestone — proven fact, same rule as the stock read
    let milestoneChecked = false;
    try {
      const pfile = path.join(REPO, "PROGRESSION.md");
      let ptext = await readText(pfile);
      const m = ptext.match(/^- \[ \] (First successful flash[^\n]*)$/m);
      if (m) {
        ptext = ptext.replace(m[0], `- [x] ${m[1]}`);
        await writeAtomic(pfile, ptext);
        milestoneChecked = true;
      }
    } catch {}

    return send(200, { ok: true, rev: b.rev, date, milestoneChecked });
  }

  // ----- relocate a misfiled upload into donor-files/ -----
  // The only sanctioned way to move a file out of a vehicle's tunes/ — it logs
  // the move in the donor README so the reason survives.
  if (req.method === "POST" && url.pathname === "/api/relocate") {
    const b = await jsonBody();
    const from = safeJoin(REPO, b.from || "");
    if (!fs.existsSync(from)) return send(404, { error: "file not found" });
    // judged inside the repo — a repo that itself lives under a "vehicles" folder must not pass everything
    if (path.relative(REPO, from).split(path.sep)[0] !== "vehicles") return send(400, { error: "only files under vehicles/ can be relocated" });
    const ddir = safeJoin(REPO, "donor-files");
    await fsp.mkdir(ddir, { recursive: true });
    let dest = path.join(ddir, path.basename(from));
    let n = 2;
    while (fs.existsSync(dest)) {
      const e = path.extname(from);
      dest = path.join(ddir, `${path.basename(from, e)}-${n++}${e}`);
    }
    await fsp.rename(from, dest);
    const readme = path.join(ddir, "README.md");
    const HEADING = "## Moves log";
    const row = `| ${today()} | \`${path.basename(dest)}\` | \`${path.relative(REPO, from)}\` | ${(b.reason || "not this vehicle's file").replace(/\|/g, "/")} |`;
    const table = `${HEADING}\n\nFiles relocated here out of a vehicle folder, and why.\n\n| Date | File | Was | Reason |\n|---|---|---|---|\n${row}\n`;
    let text = null;
    try { text = await readText(readme); }
    catch (e) {
      // only a MISSING index is created fresh; an unreadable one is never overwritten
      if (e.code !== "ENOENT")
        return send(200, { moved: path.relative(REPO, dest), warning: `moved, but the move was not logged: ${await describeReadError(readme, e)}` });
    }
    await writeAtomic(readme, text === null ? `# Donor / practice files\n\n${table}`
      : text.includes(HEADING) ? text.trimEnd() + "\n" + row + "\n"     // append under the existing table
      : text.trimEnd() + "\n\n" + table);                              // create the section once
    return send(200, { moved: path.relative(REPO, dest) });
  }

  // ----- create a vehicle -----
  // Scaffolds the same structure the repo conventions expect, from the
  // template, so a second car starts life identical to the first.
  if (req.method === "POST" && url.pathname === "/api/vehicle") {
    const b = await jsonBody();
    const id = slug(b.id || `${b.year || ""}-${b.model || ""}-${b.engine || ""}`);
    if (!id || id === "untitled") return send(400, { error: "give the vehicle a name (year-model-engine works well)" });
    const dir = safeJoin(REPO, path.join("vehicles", id));
    if (fs.existsSync(dir)) return send(409, { error: `a vehicle folder named ${id} already exists` });

    for (const sub of ["tunes/stock", "datalogs", "sessions"]) {
      await fsp.mkdir(path.join(dir, sub), { recursive: true });
      await fsp.writeFile(path.join(dir, sub, ".gitkeep"), "");
    }

    let profile = await fsp.readFile(path.join(REPO, "templates", "vehicle-profile.md"), "utf8");
    const title = [b.year, b.make, b.model].filter(Boolean).join(" ") || id;
    profile = profile.replace(/^# .*$/m, `# ${title}`);
    const setRow = (label, value) => {
      if (!value) return;
      const re = new RegExp(`^\\| ${label} \\| .*\\|$`, "m");
      if (re.test(profile)) profile = profile.replace(re, `| ${label} | ${String(value).replace(/\|/g, "/")} |`);
    };
    setRow("Year / Model", [b.year, b.model].filter(Boolean).join(" "));
    setRow("Engine", b.engine);
    setRow("Transmission", b.transmission);
    setRow("PCM / ECU", b.pcm);
    setRow("VIN", b.vin);
    setRow("Fuel", b.fuel);
    if (b.notes) profile += `\n## Notes\n\n${b.notes}\n`;
    await fsp.writeFile(path.join(dir, "vehicle.md"), profile);

    await fsp.writeFile(path.join(dir, "tunes", "CHANGELOG.md"),
      `# Tune Changelog — ${title}\n\nNewest at the top. One entry per revision, written **before** flashing.\n\nFormat:\n\n\`\`\`\n## vNNN — YYYY-MM-DD — short description\n- **Base:** (stock | vNNN it was copied from)\n- **Changed:** table(s), axis range, before → after values\n- **Why:** what the datalog/observation showed\n- **Result:** (fill in after driving/logging on it)\n\`\`\`\n\n---\n\n*(No revisions yet. The first entry should be the archived stock read.)*\n`);

    return send(200, { ok: true, id, title, next: "Archive the stock read before changing anything." });
  }

  // ----- vehicle profile field update (targeted table-row replace) -----
  if (req.method === "POST" && url.pathname === "/api/vehicle-field") {
    const b = await jsonBody();
    const file = safeJoin(REPO, path.join("vehicles", b.vehicle || "", "vehicle.md"));
    let text = await readText(file);
    const field = String(b.field || "");
    const re = new RegExp(`^\\| ${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\| .*\\|$`, "m");
    if (!re.test(text)) return send(400, { error: `field row not found in vehicle.md: ${field}` });
    // a line break in the value would split the table row and leave a stray line
    text = text.replace(re, `| ${field} | ${String(b.value || "").replace(/\|/g, "/").replace(/\s*[\r\n]+\s*/g, " ").trim()} |`);
    await writeAtomic(file, text);
    return send(200, { ok: true });
  }

  // ----- progression update -----
  if (req.method === "POST" && url.pathname === "/api/progression") {
    await updateProgression(await jsonBody());
    return send(200, { ok: true });
  }

  // ----- user math CRUD -----
  if (req.method === "POST" && url.pathname === "/api/usermath") {
    const b = await jsonBody();
    const data = await readUserMath();
    if (b.delete) {
      data.parameters = data.parameters.filter(p => p.id !== b.id);
    } else {
      const entry = {
        id: b.id || slug(b.name) + "-" + Date.now().toString(36),
        name: b.name || "Unnamed",
        category: b.category || "General",
        expression: b.expression || "",
        units: b.units || "",
        inputs: b.inputs || "",
        notes: b.notes || "",
        source: b.source || "",
        status: b.status || "unverified",
        updated: today(),
      };
      // Merge into the existing entry. Rebuilding it from the form's fields
      // dropped everything the form does not show — platform and assumes (the
      // Gen 5 quarantine) and sample (which decides what ships publicly).
      const i = data.parameters.findIndex(p => p.id === entry.id);
      if (i >= 0) data.parameters[i] = { ...data.parameters[i], ...entry }; else data.parameters.push(entry);
    }
    await writeUserMath(data);
    // saved either way; what the names alone show is said now, not at the next log
    return send(200, { ok: true, warnings: b.delete ? [] : mixtureLint(b.expression || "") });
  }

  // ----- git commit + push / sync (fetch + ff-only pull) -----
  if (req.method === "POST" && url.pathname === "/api/git") {
    const b = await jsonBody();
    if (b.action === "commit-push") {
      await git("add", "-A");
      // the commit is the user's own work — no trailer attributes it to anyone else
      const msg = (b.message || "app: update").slice(0, 200);
      const commit = await git("commit", "-m", msg);
      // a failed commit must never masquerade as success: push says
      // "Everything up-to-date" even when the commit silently failed
      if (!commit.ok && !/nothing to commit/i.test(commit.out)) {
        const hint = /author identity unknown|please tell me who you are/i.test(commit.out)
          ? ' — set it with two commands: git config --global user.name "Your Name"   then   git config --global user.email "you@example.com"'
          : "";
        return send(200, { committed: false, pushed: false, error: commit.out.split("\n").slice(0, 3).join(" ") + hint });
      }
      const push = await git("push");
      return send(200, {
        committed: commit.ok, commit: commit.out,
        pushed: push.ok, push: push.out,
        error: push.ok ? null : "push failed: " + push.out.split("\n").slice(-2).join(" "),
      });
    }
    if (b.action === "sync") {
      const fetch_ = await git("fetch", "--quiet");
      if (!fetch_.ok) return send(200, { synced: false, message: "Fetch failed — offline? (" + fetch_.out.split("\n")[0] + ")" });
      const dirty = (await git("status", "--porcelain")).out;
      let { ahead, behind } = await syncCounts();
      if (!behind) return send(200, { synced: true, message: ahead ? `Up to date with GitHub — ${ahead} commit(s) ready to push` : "Up to date with GitHub" });
      if (dirty) return send(200, { synced: false, message: `Behind GitHub by ${behind} commit(s), but there are uncommitted changes here — commit & push first, then sync` });
      const pull = await git("pull", "--ff-only");
      if (!pull.ok) return send(200, { synced: false, message: "Pull failed: " + pull.out.split("\n")[0] });
      return send(200, { synced: true, message: `Pulled ${behind} commit(s) from GitHub` });
    }
    return send(400, { error: "unknown action" });
  }

  send(404, { error: "no such endpoint" });
}

// ---------- server ----------

// ---------- who may talk to this server ----------
// Binding to 127.0.0.1 keeps the network out, but not the browser: any page you
// visit can send a "simple" POST to localhost, and one did write a file outside
// the repo through the upload endpoint. DNS rebinding goes further and can READ
// responses, tunes and VIN included. So:
//   - the Host header must be this server's own address (defeats rebinding)
//   - an Origin, when a browser sends one, must be this server's too
//   - anything that changes state must carry X-Tuning-Garage, a header no other
//     site can add without a CORS preflight this server never approves
const ALLOWED = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
function refuse(req) {
  const host = String(req.headers.host || "").toLowerCase();
  if (!ALLOWED.has(host)) return `this server answers only to 127.0.0.1:${PORT} (got Host: ${host || "none"})`;
  const origin = req.headers.origin;
  if (origin && !ALLOWED.has(origin.toLowerCase().replace(/^https?:\/\//, ""))) return "cross-origin requests are refused";
  if (req.method !== "GET" && req.method !== "HEAD" && req.headers["x-tuning-garage"] !== "1")
    return "missing X-Tuning-Garage header — requests that change files must come from the app itself";
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const why = refuse(req);
  if (why) { res.writeHead(403, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: why })); }
  try {
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    // static frontend
    let rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const p = safeJoin(PUBLIC, rel);
    // a directory is not a file: streaming one crashed the response
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, {
      "content-type": MIME[path.extname(p)] || "application/octet-stream",
      "cache-control": "no-store", // repo app: always serve the current file
    });
    fs.createReadStream(p).pipe(res);
  } catch (e) {
    if (res.headersSent) { res.destroy(); return; }
    // validation failures are the caller's mistake (400), everything else ours
    res.writeHead(e.status || (/escapes/.test(e.message) ? 400 : 500), { "content-type": "application/json" });
    res.end(JSON.stringify({ error: e.message }));
  }
});

// Without these, one unhandled rejection anywhere takes the process down. Under
// launchd that means a silent restart — the user sees a dropped request and the
// only trace is a stack in app.err.log they have no reason to look at. Log
// loudly and keep serving; a background failure should not lose the session.
process.on("unhandledRejection", (reason) => {
  console.error("UNHANDLED REJECTION —", reason?.stack || reason);
});
process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT EXCEPTION —", err?.stack || err);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Tuning app on http://localhost:${PORT}  (repo: ${REPO})`);
});

// On startup: fetch, and fast-forward automatically when it's unambiguously safe
// (clean tree, nothing local to push). Otherwise leave it to the Sync button.
(async () => {
  const f = await git("fetch", "--quiet");
  if (!f.ok) return console.log("startup fetch failed (offline?) — working from local state");
  const dirty = (await git("status", "--porcelain")).out;
  const { ahead, behind } = await syncCounts();
  if (behind && !dirty && !ahead) {
    const p = await git("pull", "--ff-only");
    console.log(p.ok ? `auto-pulled ${behind} commit(s) from GitHub` : "auto-pull failed: " + p.out.split("\n")[0]);
  } else if (behind) {
    console.log(`repo is ${behind} commit(s) behind GitHub — local work present, sync from the app when ready`);
  }
})();
