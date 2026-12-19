// The explanations: short enough to read, true to the code, and present
// wherever a report uses them.
//
// scripts/check-kit-docs.mjs holds the User Guide to the same text. This file
// checks the text itself and what the reports do with it.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyze, compareAnalyses, FUELS, SAFETY_CHECKS, LEAN_DEFAULTS, PULL, lambdaText } from "../../app/modules/loganalysis.mjs";
import { EXPLAIN, REJECTS, GLOSSARY, ROLE_NAMES, termsIn } from "../../app/modules/explain.mjs";
import { logReport, logCompareReport } from "../../app/modules/report.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const read = p => fs.readFileSync(path.join(ROOT, p), "utf8");

console.log("— short enough to be read —");
for (const [id, e] of Object.entries(EXPLAIN)) {
  t(e.line.length <= 190, `${id}: the line always in view is ${e.line.length} characters (190 at most)`);
  t(e.read.length <= 5 && e.read.every(x => x.length <= 260), `${id}: at most 5 points, none over 260 characters`);
}
for (const c of SAFETY_CHECKS) t(/\?/.test(c.asks) && c.asks.length <= 90, `“${c.title}” says what it asks in one short question`);
t(GLOSSARY.every(g => g.text.length <= 140), "every glossary entry is a sentence or two");

console.log("— true to the code —");
t(EXPLAIN.wideband.read.some(x => x.includes(`${LEAN_DEFAULTS.marginPct} %`)) && EXPLAIN.pulls.line.includes(`${PULL.minTps} %`), "limits in the text come from the constants");
{
  const stoich = GLOSSARY.find(g => g.term === "Stoich").text;
  t(stoich.includes(String(FUELS.gasoline.stoich)) && stoich.includes(String(FUELS.e85.stoich)), "the glossary's stoich figures are the ones the app uses");
  const src = read("app/modules/loganalysis.mjs");
  const keys = src.match(/rejected = \{([\s\S]*?)\}/)[1].match(/\w+(?=\s*:)/g);
  for (const k of keys) t(REJECTS[k]?.length === 2, `“${k}” rows are named in words, with the reason`);
  // pcmSilent rows are taken out earlier and added to the same table
  t(/rejected = \{ pcmSilent:/.test(src) && REJECTS.pcmSilent && keys.length + 1 === Object.keys(REJECTS).length, "and no reason is listed that the filter does not use");
  const roles = [...src.slice(src.indexOf("const PATTERNS = {")).split("\n};")[0].matchAll(/^  (\w+): +\[/gm)].map(m => m[1]);
  t(roles.length > 10 && roles.every(r => ROLE_NAMES[r]), `every one of the ${roles.length} channel roles has a plain name`);
}
t(lambdaText("λ 1 and λ 1.0 and λ 0.95 and λ 1.") === "λ 1.00 and λ 1.00 and λ 0.95 and λ 1.00.", "λ is never written as a bare 1");
t(termsIn("no fuel words here").length === 0 && termsIn("STFT fell").some(g => g.term === "STFT, LTFT"), "a report lists only the terms it uses");

// a log with trims, a pull, lean enrichment and knock
const H = ["Time [s]", "Engine RPM [RPM]", "Mass Airflow Sensor [Hz]", "Long Term Fuel Trim Bank 1 [%]", "Short Term Fuel Trim Bank 1 [%]",
  "Engine Coolant Temp [°F]", "Throttle Position [%]", "Intake Manifold Absolute Pressure [kPa]", "Equivalence Ratio Commanded [λ]", "Wideband [λ]", "Knock Retard [°]", "Timing Advance [°]"];
const make = lean => [H.join(",")].concat(Array.from({ length: 900 }, (_, i) => {
  const s = i / 10, pull = s >= 60 && s < 66, j = (i % 2) * 0.004;
  return pull ? [s, 2500 + (s - 60) * 600, 8000, 0, 0, 190, 100, 98, 0.85, 0.85 * lean + j, s > 64 ? 3 : 0, 22].join(",")
    : [s, 2000, 4200, 1 + (i % 2), i % 3, 190, 15, 40, 1, 1 + j, 0, 30].join(",");
})).join("\n");
const bad = analyze(make(1.08)), good = analyze(make(1));

console.log("— in the saved report —");
{
  const md = logReport(bad, { file: "x.csv" });
  const heads = [...md.matchAll(/^## (.+)$/gm)].map(m => m[1]);
  t(heads.indexOf("Safety checks") === 0 && heads.slice(-2).join() === "How to read this report,Terms used here", "safety first, the figures together, the help at the end");
  const body = md.slice(0, md.indexOf("## How to read this report")), help = md.slice(md.indexOf("## How to read this report"));
  for (const id of ["safety", "quality", "trims", "pulls", "knock", "wideband", "timeline", "units"])
    t(body.includes(`*${lambdaText(EXPLAIN[id].line)}*`) && help.includes(`### ${EXPLAIN[id].title}`), `${id}: one line where it is used, the detail at the end`);
  t(!help.includes(`### ${EXPLAIN.math.title}`), "a section the report does not have is not explained");
  t(/Could not check:/.test(body) && /Second wideband/.test(body), "what could not be checked stays in view");
  t(!/\b(mafHz|widebandAfr|commandedAfr|dynAir|knockRetard)\b/.test(md), "no internal channel names");
  t(!/\(s\)/.test(body.replace(/\(s\)( \||,)/g, "")) , "no “sample(s)”");
  t(!/λ \d(?![\d.])/.test(md), "no bare “λ 1”");
  const noKnock = make(1).split("\n").map(l => l.split(",").filter((_, i) => i !== 10).join(",")).join("\n");
  const quiet = logReport(analyze(noKnock), { file: "x.csv" });
  t(/Knock NOT checked/.test(quiet) && !/No knock retard across/.test(quiet), "a log with no knock channel is not reported as free of knock");
}

console.log("— in the comparison —");
{
  const d = compareAnalyses(bad, good, { fileA: "a.csv", fileB: "b.csv" });
  const w = d.warnings.filter(x => /lean in enrichment/i.test(x));
  t(w.length === 1 && /^Before: lean in enrichment\. /.test(w[0]) && /leaner than commanded/.test(w[0]), "a check that fired is one line, naming the log and the figure");
  t(d.warnings.every(x => !/Stop and find the cause/.test(x)), "the full advice stays in that log's own analysis");
  const both = compareAnalyses(bad, bad).warnings.filter(x => /lean in enrichment/i.test(x));
  t(both.length === 1 && /^Both: .* Before: .* After: /.test(both[0]), "a check that fired on both is said once, with both figures");
  t(d.warnings.findIndex(x => /^(Before|After|Both): /.test(x)) === 0, "safety findings come before notes about coverage");
  t(compareAnalyses(bad, good).warnings.every(x => !/has a wideband/.test(x)), "two widebands: nothing said about a missing one");
  t(logCompareReport(d, {}).includes(EXPLAIN.compare.line), "the comparison says what it is");
}
