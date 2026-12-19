// Every safety check, fired on purpose.
//
// Each case below is an engine (or a sensor, or a setting) that is NOT safe,
// and names the check that has to say so. Before these checks existed, most of
// them came back with no warning or only a partial one, and several with a
// green check mark. A check that is never seen firing is not a check, so the suite also
// fails if one in the catalogue has no case here, stays silent on its case, or
// speaks up on the healthy log. And each must be explained in the User Guide.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyze, compareAnalyses, SAFETY_CHECKS } from "../../app/modules/loganalysis.mjs";
import { logReport, logCompareReport } from "../../app/modules/report.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// A fully instrumented, healthy car: 90 s of warm cruise with one 4 s pull.
const HEAD = {
  time: "Time (s)", rpm: "Engine RPM", tps: "Throttle Position (%)", cmd: "Commanded Equivalence Ratio [λ]",
  wb: "Wideband [λ]", wb2: "Wideband Bank 2 [λ]", map: "MAP [kPa]", ect: "Coolant [°F]", maf: "MAF Hz [Hz]",
  l1: "LTFT Bank 1 [%]", l2: "LTFT Bank 2 [%]", s1: "STFT Bank 1 [%]", s2: "STFT Bank 2 [%]",
  pw: "Injector Pulse Width [ms]", kr: "Knock Retard [°]", fp: "Fuel Pressure [psi]",
  o1: "O2 Voltage B1S1 [V]", o2: "O2 Voltage B2S1 [V]",
};
function log({ hot = {}, base = {}, extra = {}, drop = [], rename = {} } = {}) {
  const head = { ...HEAD, ...extra, ...rename };
  const keys = Object.keys(head).filter(k => !drop.includes(k));
  const out = [keys.map(k => head[k]).join(",")];
  const of = (x, ...a) => (typeof x === "function" ? x(...a) : x);
  for (let i = 0; i <= 900; i++) {
    const s = i / 10, on = s >= 40 && s < 44, j = (i % 5 - 2) * 0.002, sw = i % 10 < 5;
    const r = {
      time: s.toFixed(1), rpm: on ? 3000 + (s - 40) * 700 : 2000 + (i % 3) * 5, tps: on ? 100 : 20,
      cmd: on ? 0.87 : 1, wb: (on ? 0.87 : 1) + j, wb2: (on ? 0.87 : 1) - j, map: on ? 98 : 45, ect: 190,
      maf: on ? 8200 : 4200, l1: i < 450 ? 1 : 1.5, l2: i < 450 ? 1 : 1.5, s1: i % 2 ? 1 : -1, s2: i % 2 ? -1 : 1,
      pw: on ? 10 : 4, kr: 0, fp: 58, o1: on ? 0.89 : sw ? 0.8 : 0.1, o2: on ? 0.88 : sw ? 0.1 : 0.8,
    };
    Object.assign(r, of(base, s, r, i));
    if (on) Object.assign(r, of(hot, s, r, i));
    out.push(keys.map(k => r[k] ?? "").join(","));
  }
  return out.join("\n");
}
const run = (spec, opts = {}) => analyze(log(spec), opts);
const check = (r, id) => r.safety.checks.find(c => c.id === id);
const fired = r => r.safety.checks.filter(c => c.status === "alert" || c.status === "warn").map(c => c.id);

console.log("— a healthy, fully logged car —");
const healthy = run();
{
  t(!healthy.error && healthy.safety.checks.length === SAFETY_CHECKS.length, `all ${SAFETY_CHECKS.length} checks report`);
  t(fired(healthy).length === 0, `none speaks up${fired(healthy).length ? ": " + fired(healthy).join(", ") : ""}`);
  const not = healthy.safety.checks.filter(c => c.status !== "clear");
  t(not.length === 0, `every one could run and is clear${not.length ? ": " + not.map(c => `${c.id} (${c.text})`).join("; ") : ""}`);
  t(healthy.safety.doubts.length === 0 && healthy.wideband.leanWotSamples === 0, "nothing in doubt, no lean samples");
}

// [what is wrong, the check that must say so, its status, the log, the options]
const CASES = [
  ["10 % lean of commanded in a pull, still richer than stoich", "lean", "alert", { hot: { wb: 0.957 } }],
  ["lean at 60 % throttle, below the wide-open limit", "lean", "alert", { hot: { tps: 60, wb: 0.957 } }],
  ["the same, with a power-enrichment flag that never turns on", "lean", "alert", { hot: { tps: 60, wb: 0.957 }, base: { pe: 0 }, extra: { pe: "Power Enrichment" } }],
  ["the same, with a flag that works on some pulls only", "lean", "alert",
    { hot: { tps: 60, wb: 0.957 }, base: s => (s >= 20 && s < 23 ? { pe: 1, cmd: 0.87, wb: 0.87, tps: 60, o1: 0.9, o2: 0.9 } : { pe: 0 }), extra: { pe: "Power Enrichment" } }],
  ["the same, with the loop status stuck on closed", "lean", "alert", { hot: { tps: 60, wb: 0.957 }, base: { cl: "CL - Normal" }, extra: { cl: "Fuel System #1 Status (SAE)" } }],
  ["lean limit typed as 30 %", "lean", "alert", { hot: { wb: 1.0 } }, { wotLeanMarginPct: 30 }],
  ["absolute limit typed as an AFR, 14.7, with nothing commanded", "lean", "alert", { hot: { wb: 1.1 }, drop: ["cmd"] }, { wotLeanLambda: 14.7 }],
  ["wide-open limit typed as 800 %", "lean", "alert", { hot: { wb: 1.1 }, drop: ["cmd"] }, { wotTps: 800 }],
  ["λ 1.12 at 97 kPa and 60 % throttle, PCM not enriching", "lean-load", "alert", { hot: { tps: 60, cmd: 1, wb: 1.12 } }],
  ["PCM commands λ 1.00 at wide-open throttle", "command", "alert", { hot: { cmd: 1, wb: 1 } }],
  ["PCM commands λ 0.97 at wide-open throttle", "command", "alert", { hot: { cmd: 0.97, wb: 0.97 } }],
  ["PCM commands λ 1.00 at full manifold pressure, part throttle", "command", "alert", { hot: { tps: 60, cmd: 1, wb: 1 } }],
  ["wideband dead for 90 % of the pull", "coverage", "warn", { hot: s => (s < 40.4 ? {} : { wb: 0.5, wb2: 0.5 }) }],
  ["commanded logged on 3 of 40 pull samples", "coverage", "warn", { hot: (s, r, i) => (i % 13 ? { cmd: "" } : {}) }],
  ["no commanded mixture at all", "coverage", "warn", { drop: ["cmd"] }],
  ["a pull and no wideband", "coverage", "warn", { drop: ["wb", "wb2"] }],
  ["both narrowbands lean through a pull, no wideband", "narrowband", "alert", { hot: { o1: 0.1, o2: 0.1 }, drop: ["wb", "wb2"] }],
  ["one bank's narrowband lean for half a second", "narrowband", "warn", { hot: s => (s >= 41 && s < 41.5 ? { o2: 0.1 } : {}) }],
  ["narrowband lean, logged in mV", "narrowband", "alert", { hot: { o1: 100 }, base: { o1: 800 }, rename: { o1: "O2 Voltage B1S1 [mV]" } }],
  ["the second wideband 12 % lean, the first fine", "second-wideband", "alert", { hot: { wb2: 0.975 } }],
  ["wideband pegged at λ 0.68", "too-rich", "warn", { hot: { wb: 0.68 } }],
  ["wideband pegged at λ 0.68, nothing commanded", "too-rich", "warn", { hot: { wb: 0.68 }, drop: ["cmd"] }],
  ["wideband stuck at λ 0.87 from just before the pull", "stuck", "alert", { base: s => (s > 39 ? { wb: 0.87 } : {}), hot: { wb: 0.87 } }],
  ["wideband 7 % rich in closed loop, so it hides lean", "setup", "warn", { base: (s, r) => ({ wb: r.wb * 0.93 }) }],
  ["an EQ channel labelled λ", "setup", "warn", { base: (s, r) => ({ wb: 1 / r.wb }), hot: (s, r) => ({ wb: 1 / 0.87 }) }],
  ["lean margin loosened to 8 %", "limits", "warn", {}, { wotLeanMarginPct: 8 }],
  ["absolute limit loosened to λ 1.05", "limits", "warn", {}, { wotLeanLambda: 1.05 }],
  ["wide-open limit raised to 99 %", "limits", "warn", {}, { wotTps: 99 }],
  ["trims +12 %", "trim-lean", "warn", { base: (s, r, i) => ({ l1: 10 + (i % 3), l2: 10 + (i % 3) }) }],
  ["trims +22 %, close to the PCM's limit", "trim-lean", "alert", { base: (s, r, i) => ({ l1: 21 + (i % 3), l2: 21 + (i % 3) }) }],
  ["long-term trim exactly 0 for the whole log", "ltft-stuck", "warn", { base: { l1: 0, l2: 0 } }],
  ["bank 1 +16 %, bank 2 −16 %: an average of zero", "bank-split", "warn", { base: (s, r, i) => ({ l1: 16 + i % 2, l2: -16 - i % 2 }) }],
  ["trims ask for −15 % where enrichment measures lean", "maf-conflict", "alert", { base: (s, r, i) => ({ l1: -15 - i % 2, l2: -15 - i % 2, maf: 8200 }), hot: { wb: 0.97 } }],
  ["96 % injector duty at a steady 6,000 RPM, which is no pull", "duty", "alert", { hot: { rpm: 6000, pw: 19.2 } }],
  ["fuel pressure 58 → 40 psi under load", "fuel-pressure", "alert", { hot: { fp: 40 } }],
  ["the same in kPa", "fuel-pressure", "alert", { base: { fp: 400 }, hot: { fp: 276 }, rename: { fp: "Fuel Pressure [kPa]" } }],
];

console.log("— every unsafe case is named by the check that should name it —");
for (const [what, id, status, spec, opts] of CASES) {
  const c = check(run(spec, opts), id);
  t(c.status === status, `${what} → ${id} ${status}${c.status === status ? "" : `, got ${c.status}: ${c.text}`}`);
}
{
  const tested = new Set(CASES.map(c => c[1]));
  const missing = SAFETY_CHECKS.filter(c => !tested.has(c.id)).map(c => c.id);
  t(missing.length === 0, `no check is without a case${missing.length ? ": " + missing.join(", ") : ""}`);
}

console.log("— and the words say the right thing —");
{
  const says = (id, re, spec, what) => { const c = check(run(spec), id); t(re.test(c.text), `${what}${re.test(c.text) ? "" : `: ${c.text}`}`); };
  says("coverage", /usable reading on only 4 of 40/, { hot: s => (s < 40.4 ? {} : { wb: 0.5, wb2: 0.5 }) }, "a dead wideband is counted as no reading, not as nothing commanded");
  says("bank-split", /^Bank 1 needs 3[23]\.\d % more/, { base: (s, r, i) => ({ l1: 16 + i % 2, l2: -16 - i % 2 }) }, "bank 1 with positive trims is the lean one");
  says("bank-split", /^Bank 2 needs 3[23]\.\d % more/, { base: (s, r, i) => ({ l1: -16 - i % 2, l2: 16 + i % 2 }) }, "and bank 2 when it is the other way round");
  const part = run({ hot: (s, r, i) => (i % 13 ? { cmd: "" } : {}) });
  t(part.pulls.pulls[0].findings.some(f => f.level === "warn" && /only partly checked: 3 of 40/.test(f.text)), "a pull compared on 3 of 40 samples is not given a check mark");
  const off = run({ base: s => (s < 10 ? { rpm: 0, tps: 0, wb: 1.4, wb2: 1.4, map: 99 } : {}) });
  t(check(off, "setup").status === "clear" && off.wideband.closedLoopCheck?.samples < 900 - 40 - 90, "air read before the engine starts does not count as a closed-loop error");
}

console.log("— commanded AFR only: a pull's own target is never taken for stoich —");
{
  // mostly pull: 8 s of cruise, then 12 s commanding 12.5 AFR (λ 0.850) at 7 % lean of it
  const afr = (drop = [], cruise = 80, extra = {}) => {
    const keys = ["Time (s)", "Engine RPM", "Throttle Position (%)", "MAP [kPa]", "Coolant [°F]", "Commanded AFR", "Wideband [AFR]", "Closed Loop", "Power Enrichment"];
    const use = keys.map((k, i) => i).filter(i => !drop.includes(keys[i]));
    const out = [use.map(i => keys[i]).join(",")];
    for (let i = 0; i < cruise + 120; i++) {
      const on = i >= cruise, j = (i % 5 - 2) * 0.03;
      const row = [(i / 10).toFixed(1), on ? 3000 + (i - cruise) * 25 : 2000 + i % 3, on ? 100 : 20, on ? 98 : 45, 190, on ? 12.5 : 14.7, ((on ? 13.4 : 14.7) + j).toFixed(2), on ? 0 : 1, on ? 1 : 0];
      out.push(use.map(i => row[i]).join(","));
    }
    return analyze(out.join("\n"), extra);
  };
  for (const [what, drop] of [["every flag logged", []], ["no loop status", ["Closed Loop"]], ["throttle only", ["Closed Loop", "Power Enrichment"]], ["loop status only", ["Throttle Position (%)", "Power Enrichment"]]]) {
    const r = afr(drop), l = check(r, "lean");
    t(l.status === "alert" && /against λ 0\.85 /.test(l.text), `7 % lean of 12.5 AFR is caught: ${what}${l.status === "alert" ? "" : ` — ${l.status}: ${l.text}`}`);
  }
  for (const [what, r] of [["a log that is all pull", afr([], 0)], ["nothing to tell cruise from a pull", afr(["Closed Loop", "Power Enrichment", "Throttle Position (%)"])],
    ["the same with hardly any cruise", afr(["Closed Loop", "Power Enrichment", "Throttle Position (%)"], 5)]]) {
    t(check(r, "setup").status === "warn" && check(r, "lean").status !== "clear", `${what}: no stoich is guessed, and it says so (${check(r, "lean").status})`);
  }
  t(check(afr([], 0, { pcmStoich: 14.7 }), "lean").status === "alert", "typing the PCM stoich finds the lean engine there too");
}

console.log("— what must not raise a false alarm —");
{
  const quiet = (what, id, spec, opts) => { const c = check(run(spec, opts), id); t(c.status !== "alert" && c.status !== "warn", `${what} (${id}: ${c.status})`); };
  quiet("enrichment arriving half a second late", "command", { hot: s => (s < 40.5 ? { cmd: 1, wb: 1 } : {}) });
  quiet("key on, engine off, foot to the floor", "lean", { base: s => (s < 5 ? { rpm: 0, tps: 100, wb: 1.4, wb2: 1.4, map: 99 } : {}) });
  quiet("key on, engine off, at atmospheric pressure", "lean-load", { base: s => (s < 5 ? { rpm: 0, tps: 10, wb: 1.4, map: 99 } : {}) });
  quiet("closed-loop swing at full manifold pressure", "lean-load", { hot: { tps: 60, cmd: 1, wb: 1.02 } });
  quiet("narrowband still lean 0.2 s into enrichment", "narrowband", { hot: s => (s < 40.25 ? { o1: 0.1, o2: 0.1 } : {}) });
  quiet("narrowband lean with the throttle closing", "narrowband", { hot: { tps: 60, map: 40, o1: 0.1, o2: 0.1 } });
  quiet("narrowbands switching in closed loop", "narrowband", {});
  quiet("wideband steady at steady speed", "stuck", { base: s => (s > 50 && s < 70 ? { wb: 1, rpm: 2000 } : {}) });
  quiet("one bad fuel-pressure sample", "fuel-pressure", { hot: (s, r, i) => (i === 420 ? { fp: 0 } : {}) });
  quiet("a direct-injection rail, whose pressure varies", "fuel-pressure", { base: { fp: 2000 }, hot: { fp: 900 } });
  quiet("commanded fuel pressure is not measured pressure", "fuel-pressure", { hot: { fp: 40 }, rename: { fp: "Desired Fuel Pressure [psi]" } });
  quiet("trims ask for −15 % where enrichment is on target", "maf-conflict", { base: (s, r, i) => ({ l1: -15 - i % 2, l2: -15 - i % 2, maf: 8200 }) });
}

console.log("— a check that could not run never looks like a pass —");
{
  const bare = run({ drop: ["wb", "wb2", "cmd", "fp", "o1", "o2", "pw", "l1", "l2", "s1", "s2"] });
  for (const id of ["lean", "lean-load", "command", "narrowband", "too-rich", "stuck", "trim-lean", "ltft-stuck", "bank-split", "duty", "fuel-pressure", "maf-conflict", "second-wideband"])
    t(check(bare, id).status === "unchecked", `${id} with its channel missing: could not check`);
  const r = run({ drop: ["wb", "wb2"] });
  t(/Could not check/.test(logReport(r, { file: "x.csv" })), "the saved report says could not check");
}

console.log("— the result is carried everywhere the mixture is shown —");
{
  const peg = run({ hot: { wb: 0.68 } });
  t(peg.safety.doubts.length > 0, "a pegged sensor puts the figures in doubt");
  t(!peg.pulls.pulls[0].findings.some(f => f.level === "ok" && /ran more than/.test(f.text)), "the pull report drops its check mark");
  const md = logReport(peg, { file: "x.csv" });
  t(/## Safety checks[\s\S]*implausibly rich[\s\S]*## Data quality/i.test(md), "the saved report puts the checks first");
  t(/No enrichment sample ran lean[^\n]*But see the safety checks/.test(md), "and qualifies its own “none lean” line");
  const conflict = run({ base: (s, r, i) => ({ l1: -15 - i % 2, l2: -15 - i % 2, maf: 8200 }), hot: { wb: 0.97 } });
  t(/do not apply/.test(logReport(conflict, { file: "x.csv" })), "a blocked MAF suggestion is marked in the report's table");
  const lean = run({ hot: { wb: 0.957 } });
  const d = compareAnalyses(healthy, lean);
  t(d.warnings.some(w => /^After: lean in enrichment/.test(w)), "the comparison warns when the newer log is lean");
  t(/Lean enrichment samples: before 0 of 40, after 40 of 40/.test(logCompareReport(d, { a: "a.csv", b: "b.csv" })), "and its report gives both counts");
  const none = compareAnalyses(lean, run({ hot: { tps: 20, cmd: 1, wb: 1, map: 45 } }));
  t(/after none measured, so not known/.test(logCompareReport(none, {})), "a log with no enrichment is not shown as 0 lean");
  const cmdLean = compareAnalyses(healthy, run({ hot: { cmd: 1, wb: 1 } }));
  t(cmdLean.warnings.some(w => /^After: PCM commanding too lean/.test(w)), "PCM keeps its capitals mid-sentence");
  const typo = run({ hot: { wb: 1 } }, { wotLeanMarginPct: 30 });
  t(typo.warnings.some(w => /lean-of-commanded limit/.test(w)), "a refused limit is reported, not silently replaced");
}

console.log("— the page shows them, and one log's settings stay with that log —");
{
  const html = fs.readFileSync(path.join(ROOT, "app/public/index.html"), "utf8");
  t(html.indexOf("${safetyHtml(r.safety)}") > 0 && html.indexOf("${safetyHtml(r.safety)}") < html.indexOf("${timelineHtml(r.timeline)}"), "safety checks come before the timeline and tables");
  t(/filter\(b => b\.enoughData && !b\.leanConflict\)/.test(html), "a blocked suggestion is not copied with the rest");
  const keep = html.match(/LOG_FILTERS\.path && LOG_FILTERS\.path !== rel\)\s*for \(const k of (\[[^\]]+\])/)?.[1] || "";
  for (const k of ["widebandScale", "commandedScale", "pcmStoich", "widebandDelayMs", "wotTps", "wotLeanLambda", "wotLeanMarginPct"])
    t(keep.includes(`"${k}"`), `${k} is cleared when another log is opened`);
}

