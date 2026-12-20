// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Reports as Markdown: readable on GitHub, diffable in git, printable to PDF
// through the app's print view. Pure functions — no file or network access.
//
// Every figure states its unit, every report ends with the draft-reading
// disclaimer, and no report ever contains a VIN.

import { EXPLAIN, REJECTS, ROLE_NAMES, termsIn } from "./explain.mjs";
import { lambdaText } from "./loganalysis.mjs";

export const DISCLAIMER = "*Draft readings, not advice. Every figure is arithmetic on data you supplied; nothing here writes to a tune. Apply any change by hand, after you agree with it, and log again.*";

// The last thing every report passes through: anything VIN-shaped, anywhere,
// becomes <VIN>. A profile note or a channel name must not carry one out.
const VIN_ANY = /(?<![A-Z0-9])(?=[A-HJ-NPR-Z0-9]{17}(?![A-Z0-9]))(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-HJ-NPR-Z])[A-HJ-NPR-Z0-9]{17}/g;
export const noVin = md => md.replace(VIN_ANY, "<VIN>");

const cell = v => (v === null || v === undefined || v === "" ? "—" : String(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " "));
const table = (head, rows) => rows.length
  ? [`| ${head.map(cell).join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map(r => `| ${r.map(cell).join(" | ")} |`)].join("\n")
  : "_None._";
const signed = (v, d = 2) => (v == null ? "—" : `${v > 0 ? "+" : ""}${+Number(v).toFixed(d)}`);
const header = (title, meta, lines) => [`# ${title}`, "", ...lines.filter(Boolean).map(l => `- ${l}`),
  `- Generated ${meta.generated || new Date().toISOString().slice(0, 10)} by Tuning Garage${meta.version ? ` v${meta.version}` : ""}`, ""].join("\n");

const SCALE = { lambda: "λ", eq: "EQ", afr: "AFR", "ratio-ambiguous": "assumed λ" };
const lam = v => (Number.isInteger(v) ? v.toFixed(2) : v);       // 1.00, never a bare 1
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// A section opens with one line saying what it is. How to read it goes to the
// end of the report, so the figures stay together and the help is one place.
const section = (id, heading = EXPLAIN[id].title) => [`## ${heading}`, "", `*${EXPLAIN[id].line}*`, ""];
function readingGuide(ids, body) {
  const terms = termsIn(body);
  return ["## How to read this report", "",
    ...ids.flatMap(id => [`### ${EXPLAIN[id].title}`, "", ...EXPLAIN[id].read.map(r => `- ${r}`), `- **Next:** ${EXPLAIN[id].next}`, ""]),
    ...(terms.length ? ["## Terms used here", "", table(["Term", "Meaning"], terms.map(g => [`**${g.term}**`, g.text])), ""] : [])];
}
const finish = (out, ids) => {
  out.push(...readingGuide(ids, out.join("\n")), "---", "", DISCLAIMER, "");
  return noVin(lambdaText(out.join("\n")));
};

// The safety checks, first in every log report: what fired in full, then what
// could not run and why — never folded into "clear" — then what was clear.
const RESULT = { alert: "**⚠ ALERT**", warn: "**⚠ Warning**", clear: "Clear", unchecked: "Could not check" };
function safetySection(s) {
  const of = st => s.checks.filter(c => c.status === st);
  const fired = [...of("alert"), ...of("warn")];
  return [...section("safety"),
    `**${count(s.alerts, "alert")}, ${count(s.warnings, "warning")}.** ${s.clear} clear, ${s.unchecked} could not run.`, "",
    ...fired.map(c => `- ${RESULT[c.status]} **${c.title}.** ${c.text}`), ...(fired.length ? [""] : []),
    ...(s.unchecked ? ["**Could not check:**", "", ...of("unchecked").map(c => `- ${c.title}: ${c.text}`), ""] : []),
    ...(s.clear ? ["**Clear:**", "", table(["Check", "What it asks", "Found"], of("clear").map(c => [c.title, c.asks, c.text])), ""] : [])];
}

// ---------- one log ----------
export function logReport(r, meta = {}) {
  const out = [header(`Log analysis — ${meta.file || "datalog"}`, meta, [
    meta.vehicle && `Vehicle: ${meta.vehicle}`,
    meta.rev && `Recorded against revision: ${meta.rev}`,
    `${r.rowCount?.toLocaleString?.() ?? r.rowCount} rows${r.resampled ? `, ${count(r.resampled.sessions, "session")} over ${r.resampled.durationSec} s` : ""} (${r.format} format)`,
    `${r.keptCount.toLocaleString()} rows usable for fuel trims`,
  ])];
  const used = [];
  const open = (id, heading) => { used.push(id); out.push(...section(id, heading)); };

  if (r.safety) { used.push("safety"); out.push(...safetySection(r.safety)); }
  open("quality");
  out.push(table(["Left out", "Rows", "Why"], Object.entries(r.rejected || {}).filter(([, n]) => n).map(([k, n]) => [REJECTS[k]?.[0] || k, n, REJECTS[k]?.[1]])), "");
  if (r.loopCheck?.rows) out.push(`Open or closed loop was read from **${r.loopCheck.channel}**. It agrees with the commanded mixture on ${r.loopCheck.consistentPct} % of ${r.loopCheck.rows} rows.`, "");
  if (r.warnings?.length) out.push("### Warnings", "", ...r.warnings.map(w => `- ${w}`), "");
  if (r.ectThreshold) out.push(`Rows count as warmed up from ${r.ectThreshold.value} ${r.ectThreshold.unit}.`, "");
  const bins = (r.mafBins?.bins || []).filter(b => b.n > 0);
  open("trims");
  out.push(table([`MAF (${r.mafBins?.axisUnit || "Hz"})`, "Samples", "LTFT (%)", "STFT (%)", "Total (%)", "Suggested MAF change (%)", "Multiplier (ratio)"],
      bins.map(b => [`${b.from}–${b.to}`, b.n, signed(b.avgLtft), signed(b.avgStft), signed(b.avgTotal),
        b.leanConflict ? `**⚠ do not apply (${signed(b.suggestedPct, 1)})** — enrichment ran lean here` : b.enoughData ? signed(b.suggestedPct, 1) : `too few samples (need ${r.mafBins.minSamples})`, b.enoughData && !b.leanConflict ? b.multiplier : "—"])),
    "");

  const p = r.pulls;
  if (p) open("pulls");
  if (p && !p.present) out.push(
    `None in this log: ${p.reason}.${p.closest.length ? ` Closest: ${p.closest.map(c => `at ${c.t} s, ${c.sec} s, ${c.rpmFrom}–${c.rpmTo} RPM`).join("; ")}.` : ""}`, "");
  if (p?.present) {
    if (r.safety?.doubts.length)
      out.push(`**⚠ The mixture figures below are in doubt: ${r.safety.doubts.join("; ")}. See the safety checks.**`, "");
    for (const q of p.pulls) out.push(
      `### Pull ${q.n}: ${q.rpmFrom}–${q.rpmTo} RPM in ${q.sec} s, at ${q.t} s`, "",
      ...q.findings.map(f => (f.level === "bad" || f.level === "warn" ? `- **⚠ ${f.text}**` : `- ${f.text}`)), "",
      table(["RPM", "Samples", "Measured (λ)", "Commanded (λ)", "Error (%, + is lean)", "Leanest (λ)", "Lean samples", "Knock retard (°)", "Spark (°)", "Injector duty (%)"],
        q.bands.map(b => [`${b.from}–${b.to}`, b.n, lam(b.lambda), lam(b.commanded), signed(b.errorPct, 1), lam(b.leanest), b.lambda === null ? null : b.leanSamples,
          b.kr && !b.krNew ? `${b.kr} (recovering)` : b.kr, b.spark, b.dutyPct])), "");
    if (p.dropped) out.push(`${count(p.dropped, "smaller pull")} not shown.`, "");
  }

  const s = r.spark;
  if (s?.present) {
    open("knock");
    out.push(!s.hasKnockChannel ? "**⚠ Knock NOT checked:** no knock retard channel in this log." : s.krSamples ? `**⚠ Knock retard on ${count(s.krSamples, "sample")} across ${count(s.eventCount, "event")}.** Worst ${s.worst.kr}° at ${s.worst.rpm} RPM.` : `No knock retard across ${s.runningSamples} running samples.`, "");
    if (s.hasKnockChannel && s.coverage) out.push(s.coverage.text.replace(" and show “?”", ""), "");
    if (s.events?.length) out.push(table(["Time (s)", "Peak retard (°)", "RPM", `Load (${s.yUnit || "unit not stated"})`, `IAT (${s.iatUnit || "unit not stated"})`, "Samples"],
      s.events.map(e => [e.t, e.peakKr, e.rpmRange, e.load, e.iat, e.samples])), "");
    if (s.sparkSuggestions?.length) out.push("### Suggested spark change", "",
      table(["RPM", `Load (${s.yUnit || "?"})`, "Max KR (°)", "Subtract (°)", "Note"],
        s.sparkSuggestions.map(c => [`${c.rpm}–${c.rpm + s.rpmBin}`, c.load, c.maxKr, c.iatSuspect ? "—" : c.delta, c.iatSuspect ? "likely heat, not timing: check the IAT spark-retard table first" : "High Octane table"])), "");
  }

  const w = r.wideband;
  if (w?.present) {
    open("wideband", `Wideband — ${w.channel}`);
    out.push(`Read as ${SCALE[w.scale.scale] || w.scale.scale} (${w.scale.basis}). The wideband shows ${w.stoichs?.wb?.value} AFR at λ 1.00. PCM stoich: ${w.stoichs?.pcm?.value ?? (w.pcmStoichMissing ? "NOT ESTABLISHED" : "not needed")}.`, "",
      ...(w.setupWarnings || []).flatMap(s => [`**⚠ ${s.text}**`, ""]),
      ...(w.delay?.summary ? [w.delay.summary, ""] : []),
      w.leanWotSamples
        ? `**⚠ ${w.leanWotSamples} of ${w.wotSamples} power-enrichment or WOT samples ran more than ${w.wotDefinition.leanMarginPct}% leaner than commanded, or leaner than λ ${w.wotDefinition.leanLimitLambda}.** Leanest: λ ${w.worstWot.lambda} at ${Math.round(w.worstWot.rpm)} RPM${w.worstWot.commanded ? ` against λ ${w.worstWot.commanded} commanded` : ""}.`
        : !w.wotSamples ? "No power-enrichment or wide-open-throttle samples in this log, so nothing was checked there."
        : w.wotCompared ? `No enrichment sample ran lean of commanded (${w.wotCompared} of ${w.wotSamples} compared).${r.safety?.doubts.length ? ` **⚠ But see the safety checks (${r.safety.doubts.join("; ")}) before relying on that.**` : ""}`
        : `**⚠ NOT checked against commanded:** none of the ${w.wotSamples} enrichment samples had a usable commanded mixture. None was leaner than λ ${w.wotDefinition.leanLimitLambda}, which does not show the engine is on target.`, "",
      table(["RPM", "Samples", "Measured (λ)", "Commanded (λ)", "Error (%, + is lean)", "Leanest (λ)"],
        (w.wot || []).map(b => [`${b.from}–${b.to}`, b.n, lam(b.avgLambda), lam(b.commandedLambda), signed(b.errorPct, 1), lam(b.leanestLambda)])), "");
    if (w.closedLoopCheck) out.push(`Closed-loop check: measured λ ${w.closedLoopCheck.avgMeasuredLambda} against λ ${w.closedLoopCheck.avgCommandedLambda} commanded over ${w.closedLoopCheck.samples} samples (${signed(w.closedLoopCheck.errorPct, 1)} %).`, "");
  }

  if (r.airModels?.present) open("airModels");
  if (r.airModels?.present) out.push(`Overall ${signed(r.airModels.overallDiffPct, 1)} % (dynamic airflow against MAF).`, "",
    table(["RPM", "Load (kPa)", "Samples", "Dyn air (g/s)", "MAF (g/s)", "Difference (%)"],
      r.airModels.cells.filter(c => c.enoughData).map(c => [`${c.x}–${c.x + r.airModels.rpmBin}`, c.y, c.n, c.dynAirGs, c.mafGs, signed(c.diffPct, 1)])), "");
  if (r.ve) open("ve");
  if (r.ve) out.push(r.ve.present
    ? table(["RPM", "Load (kPa)", "Samples", "Measured (λ)", "Commanded (λ)", "Multiply VE by (ratio)", "Change (%)"],
        r.ve.cells.filter(c => c.enoughData).sort((m, n) => m.x - n.x || n.y - m.y).map(c => [`${c.x}–${c.x + r.ve.rpmBin}`, c.y, c.n, lam(c.avgMeasuredLambda), lam(c.avgCommandedLambda), c.multiplier, signed(c.changePct, 1)]))
    : `Not computed: ${r.ve.reason}.${r.ve.fix ? ` ${r.ve.fix}.` : ""}`, "");

  if (r.math?.computed?.length || r.math?.skipped?.length) {
    open("math");
    out.push(table(["Formula", "Min", "Avg", "Max", "Unit", "Samples", "Status"],
      r.math.computed.map(m => [m.name, m.min, m.avg, m.max, m.unit || "not stated", m.samples, m.status])), "");
    if (r.math.skipped.length) out.push("Not computed:", "", ...r.math.skipped.map(m => `- ${m.name} — ${m.reason}`), "");
  }
  if (r.timeline?.events?.length) open("timeline");
  if (r.timeline?.events?.length) out.push(table(["Time (s)", "Until (s)", "Event", "Detail"],
    r.timeline.events.map(e => [e.t, e.tEnd, e.label, e.detail])), "");

  open("units");
  out.push(table(["Used as", "Channel", "Unit"], Object.entries(r.channelUnits || {}).filter(([, u]) => u.column).map(([role, u]) => [ROLE_NAMES[role] || role, u.column, u.unit || "not stated"])), "");

  return finish(out, used);
}

// ---------- two logs ----------
export function logCompareReport(d, meta = {}) {
  const out = [header(`Before / after — ${d.a.rev || "first log"} against ${d.b.rev || "second log"}`, meta, [
    meta.vehicle && `Vehicle: ${meta.vehicle}`,
    `Before: ${d.a.file} (${d.a.usable} usable rows)`,
    `After: ${d.b.file} (${d.b.usable} usable rows)`,
  ])];
  out.push(`*${EXPLAIN.compare.line}*`, "");
  if (d.warnings.length) out.push("## Read this first", "", ...d.warnings.map(w => `- ⚠ ${w}`), "");
  out.push("## Fuel trim by MAF frequency", "",
    table(["MAF (Hz)", "Samples before", "Samples after", "Trim before (%)", "Trim after (%)", "Change (%)", "Closer to zero?"],
      d.maf.map(m => [`${m.from}–${m.to}`, m.nA, m.nB, signed(m.trimA), signed(m.trimB), m.delta === null ? "not compared" : signed(m.delta), m.better === null ? "—" : m.better ? "yes" : "no"])), "");
  if (d.wot.length) out.push("## Enrichment: error against commanded by RPM", "",
    table(["RPM", "Samples before", "Samples after", "Error before (%, + is lean)", "Error after (%, + is lean)", "Change (%)"],
      d.wot.map(w => [`${w.from}–${w.to}`, w.nA, w.nB, signed(w.errorA, 1), signed(w.errorB, 1), w.delta === null ? "not compared" : signed(w.delta, 1)])), "");
  const ls = d.leanSamples;
  if (ls && (ls.wotA !== null || ls.wotB !== null)) {
    const n = (lean, of) => (of ? `${lean} of ${of}` : "none measured, so not known");
    out.push(`Lean enrichment samples: before ${n(ls.a, ls.wotA)}, after ${n(ls.b, ls.wotB)}.`, "");
  }
  out.push("## Knock", "", table(["", "Before", "After"], [
    ["Samples with retard", d.knock.a.samples, d.knock.b.samples],
    ["Events", d.knock.a.events, d.knock.b.events],
    ["Worst retard (°)", d.knock.a.worst, d.knock.b.worst],
  ]), "");
  if (d.closedLoop.a || d.closedLoop.b) out.push(`Closed-loop wideband check: before ${signed(d.closedLoop.a?.errorPct, 1)} %, after ${signed(d.closedLoop.b?.errorPct, 1)} %.`, "");
  return finish(out, ["compare"]);
}

// ---------- the vehicle ----------
export function vehicleReport(v, timeline, meta = {}) {
  const rows = [...String(v.profile || "").matchAll(/^\| (.+?) \| (.*?) \|$/gm)]
    .filter(m => !/^-+$/.test(m[1]) && m[1] !== "Field")
    .map(m => (/^VIN$/i.test(m[1].trim()) ? [m[1], /[A-HJ-NPR-Z0-9]{17}/i.test(m[2]) ? "on file (not shown)" : "not recorded"] : [m[1], m[2]]));
  const ins = timeline?.insights || {};
  const out = [header(`Vehicle history — ${v.id}`, meta, [
    `Currently flashed: ${v.currentRevision || "none recorded"}`,
    `Last flashed: ${v.lastFlashed || "—"}`,
  ])];
  out.push(`*${EXPLAIN.vehicle.line}*`, "", "## Profile", "", table(["Field", "Value"], rows), "",
    "## Baseline (stock read)", "", table(["File", "Size (bytes)", "SHA-256 (first 16)"],
      (v.stock || []).map(f => [f.name, f.size, (f.sha256 || "").slice(0, 16)])), "",
    "## Revisions", "", table(["File", "Size (bytes)", "SHA-256 (first 16)"],
      (v.tunes || []).map(f => [f.name, f.size, (f.sha256 || "").slice(0, 16)])), "");
  // the changelog's own heading and its "Format:" template are not history
  if (v.changelog) out.push("## Tune changelog", "", String(v.changelog).replace(/^#\s.*\n/, "")
    .replace(/Format:\s*```[\s\S]*?```/, "").replace(/^\s*---\s*$/m, "").trim(), "");
  if (v.flashLog) out.push("## Flash log", "", String(v.flashLog).split("\n").filter(l => l.startsWith("|")).join("\n"), "");
  out.push("## Datalogs and sessions", "", `${count((v.datalogs || []).length, "datalog")}, ${count((v.sessions || []).length, "session log")}.`, "");
  const gaps = [
    ins.revisionsNeverFlashed?.length && `Never flashed: ${ins.revisionsNeverFlashed.join(", ")}`,
    ins.revisionsWithoutLogs?.length && `No datalog: ${ins.revisionsWithoutLogs.join(", ")}`,
    ins.orphanLogRevs?.length && `Logs naming a revision that is not checked in: ${ins.orphanLogRevs.join(", ")}`,
  ].filter(Boolean);
  out.push("## Gaps worth noticing", "", gaps.length ? gaps.map(g => `- ${g}`).join("\n") : "None: every revision flashed and logged.", "",
    "");
  return finish(out, ["vehicle"]);
}

// ---------- two bins ----------
export function binCompareReport(c, meta = {}) {
  const out = [header(`Bin compare — ${c.a.file.split("/").pop()} → ${c.b.file.split("/").pop()}`, meta, [
    `A: ${c.a.file} (${c.a.size} bytes, OS ${c.a.osId ?? "?"}, SHA-256 ${c.a.sha256.slice(0, 16)}…)`,
    `B: ${c.b.file} (${c.b.size} bytes, OS ${c.b.osId ?? "?"}, SHA-256 ${c.b.sha256.slice(0, 16)}…)`,
    c.identical ? "**Byte-identical.**" : `${count(c.totalBytesChanged, "byte")} differ${c.sizeMismatch ? " — different sizes" : ""}`,
  ])];
  out.push(`*${EXPLAIN.binCompare.line}*`, "");
  if (c.regions) out.push("## Regions", "", table(["Region", "Bytes changed", "Cal ID A", "Cal ID B"],
    c.regions.map(g => [g.name, g.bytesChanged, g.calIdA, g.calIdB])), "");
  const td = c.tableDiff;
  if (td?.changed?.length) out.push(`## Tables changed (read through ${td.xdf})`, "",
    table(["Table", "Cells changed", "Avg change", "Max change", "Unit"],
      td.changed.map(t => [t.title, `${t.changedCells} / ${t.totalCells}`, signed(t.avgDelta, 4), signed(t.maxDelta, 4), t.units || "not stated"])), "");
  else if (td && !td.error) out.push(`No table defined in ${td.xdf} differs.`, "");
  else if (!td || td.error) out.push("Byte-level only: add an XDF for this OS to name the tables that changed.", "");
  const settings = [...(td?.constants || []), ...(td?.switches || []).map(s => ({ ...s, units: "switch" }))];
  if (settings.length) out.push("## Settings changed", "", table(["Setting", "A", "B", "Unit"], settings.map(s => [s.title, s.from, s.to, s.units || "not stated"])), "");
  if (td?.undescribed?.length) out.push(`**Changed but not named** (the definition does not cover them): ${td.undescribed.map(u => `${count(u.bytes, "byte")} in ${u.name}`).join(", ")}.`, "");
  return finish(out, ["binCompare"]);
}
