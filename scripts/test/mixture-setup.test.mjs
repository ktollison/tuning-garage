// Setup checks: a declared unit, a typed setting or an assumed delay must not
// be able to swap or hide lean and rich without saying so. Synthetic logs, so
// the true mixture is known in every case.

import { analyze, compareAnalyses } from "../../app/modules/loganalysis.mjs";
import { logReport } from "../../app/modules/report.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const hpt = (names, units, rows) => `HP Tuners CSV Log File\n\n[Channel Information]\n${names.map((_, i) => i).join(",")}\n${names.join(",")}\n${units.join(",")}\n\n[Channel Data]\n${rows.join("\n")}\n`;

// 5 s at stoichiometric, 3 s enriched, repeated. cmdOut/wbOut say how the true
// λ is WRITTEN; err(t) is the engine's real error t seconds into enrichment.
function log({ cmdName = "Equivalence Ratio Commanded", cmdUnit = "λ", wbUnit = "λ", cmdOut = x => x, wbOut = x => x,
               err = () => 0, o2 = false, rich = () => 0.85, wbBias = 1 } = {}) {
  const names = ["Offset", "Engine RPM (SAE)", cmdName, "Wideband", "Throttle Position (SAE)", "Engine Coolant Temp (SAE)", "Fuel System Status"];
  const units = ["s", "rpm", cmdUnit, wbUnit, "%", "°F", ""];
  if (o2) { names.push("O2 Voltage B1S1 (SAE)"); units.push("V"); }
  const rows = [];
  for (let i = 0; i <= 1600; i++) {
    const s = i / 20, into = s % 8 - 5, pe = into >= 0;
    const cmd = pe ? rich(i) : 1, swing = o2 && !pe ? (Math.floor(s) % 2 ? 0.04 : -0.04) : 0;
    const true_ = (cmd + swing) * (1 + (pe ? err(into) : 0)) * wbBias;
    const r = [s.toFixed(2), 3000 + i % 7, cmdOut(cmd).toFixed(3), wbOut(true_).toFixed(3), pe ? 85 : 20, 190, pe ? "OL - Accel/Decel" : "CL - Normal"];
    if (o2) r.push(swing < 0 || pe ? 0.8 : 0.1);
    rows.push(r.join(","));
  }
  return hpt(names, units, rows);
}
const inv = x => 1 / x, lean10 = () => 0.1;
const kinds = r => (r.wideband.setupWarnings || []).map(s => `${s.role}:${s.kind}`);
const warned = (r, re) => r.warnings.some(w => re.test(w));

console.log("— a healthy setup stays quiet —");
for (const [what, o] of [["on target", {}], ["10 % lean", { err: lean10 }], ["with narrowbands", { o2: true }],
                         ["both in EQ, declared EQ", { cmdUnit: "EQ", wbUnit: "EQ", cmdOut: inv, wbOut: inv }]]) {
  const r = analyze(log(o));
  t(!kinds(r).length, `${what}: no setup warning (${kinds(r)})`);
}
{
  const r = analyze(log({ cmdUnit: "EQ", wbUnit: "EQ", cmdOut: inv, wbOut: inv, err: lean10 }));
  t(r.wideband.leanWotSamples === r.wideband.wotSamples && Math.abs(r.wideband.wot[0].errorPct - 10) < 0.3, `a 10 % lean engine logged in EQ still reads +10 % lean (${r.wideband.wot[0].errorPct} %)`);
}

console.log("— a scale that runs backwards —");
{
  const r = analyze(log({ cmdOut: inv, err: lean10 }));
  t(r.wideband.leanWotSamples === 0 && kinds(r).includes("commandedAfr:direction"), "commanded labelled λ but logging EQ hides a 10 % lean engine — and is now flagged");
  t(warned(r, /SWAPPED/), "the warning is on the analysis itself, not only in the wideband section");
  const fixed = analyze(log({ cmdOut: inv, err: lean10 }), { commandedScale: "eq" });
  t(!kinds(fixed).length && fixed.wideband.leanWotSamples === fixed.wideband.wotSamples, "setting the commanded scale clears the warning and shows the lean engine");
  t(/⚠.*SWAPPED/.test(logReport(r)), "the saved report carries it too");
  const c = compareAnalyses(r, analyze(log({})));
  t(c.warnings.some(w => /^Before:.*SWAPPED/.test(w)), "and so does a before/after comparison");
  const m = analyze(log({ cmdOut: inv, err: lean10 }), { formulas: [{ id: "e", name: "e", expression: "WB_LAMBDA - Commanded_LAMBDA", platform: "any" }] }).math.computed[0];
  t(m.directionWarning && m.caveats.some(x => /SWAPPED/.test(x)), "and a formula built on the same column");
}
t(kinds(analyze(log({ wbOut: inv }))).includes("widebandAfr:direction"), "a wideband labelled λ but logging EQ is flagged: it goes leaner when rich is commanded");
t(kinds(analyze(log({ err: lean10 }), { commandedScale: "eq", widebandScale: "eq" })).includes("commandedAfr:direction"), "a scale set by hand is checked against the data as well");
{
  const r = analyze(log({ wbOut: inv, o2: true, rich: () => 1 }), { wotTps: 101 });
  t(kinds(r).includes("widebandAfr:direction"), "with no enrichment in the log, the narrowbands give a backwards wideband away");
}

console.log("— a scale of the wrong size —");
t(kinds(analyze(log({ wbUnit: "AFR" }))).includes("widebandAfr:magnitude"), "λ values under an AFR label are flagged");
t(!warned(analyze(log({ wbUnit: "AFR" })), /off or still heating/), "and not blamed on a heating sensor");
t(kinds(analyze(log({ wbOut: x => x * 14.7 }))).includes("widebandAfr:magnitude"), "AFR values under a λ label are flagged");

console.log("— the wrong stoich —");
{
  const r = analyze(log({ wbUnit: "AFR", wbOut: x => x * 14.12 }));
  t(kinds(r).includes("widebandAfr:bias") && warned(r, /RICHER.*HIDES.*14\.1\d would fit/), "a wideband displaying on 14.12 reads 3.9 % rich everywhere: flagged, with the stoich that fits");
  t(!kinds(analyze(log({ wbUnit: "AFR", wbOut: x => x * 14.12 }), { widebandStoich: 14.12 })).length, "setting that stoich clears it");
  t(warned(analyze(log({ wbBias: 1.04 })), /LEANER.*shows lean that is not there/), "a 4 % lean bias is described the right way round");
  t(!kinds(analyze(log({ wbBias: 1.01 }))).length, "a 1 % offset is not worth a warning");
}
{
  const r = analyze(log({ wbUnit: "AFR", wbOut: x => x * 14.7, err: lean10 }), { widebandStoich: 1.47 });
  t(r.wideband.stoichs.wb.value === 14.7 && warned(r, /1\.47 AFR.*NOT used/), "an impossible stoich (1.47) is refused and said so");
}
{
  const o = { cmdName: "Air-Fuel Ratio Commanded", cmdUnit: "AFR", cmdOut: x => x * 14.12, err: lean10 };
  const noPlateau = log(o).replace(/CL - Normal/g, "OL - Accel/Decel").split("\n").map((l, i) => l.replace(/,14\.120,/, `,${(14.3 + (i % 11) * 0.03).toFixed(3)},`)).join("\n");
  const r = analyze(noPlateau), md = logReport(r);
  t(r.wideband.pcmStoichMissing && r.wideband.wotCompared === 0 && kinds(r).includes("commandedAfr:stoich"), "commanded AFR with no PCM stoich: nothing was compared, and it says so");
  t(/NOT checked against commanded/.test(md) && /NOT ESTABLISHED/.test(md) && !/No enrichment sample ran lean/.test(md), "the report no longer reads that as a clean result");
  t(analyze(noPlateau, { pcmStoich: 14.12 }).wideband.leanWotSamples > 0, "setting the PCM stoich finds the 10 % lean engine");
}

console.log("— delay compensation may not hide lean —");
{
  const tip = log({ err: s => (s < 0.9 ? 0.2 : 0) });
  const r = analyze(tip), off = analyze(tip, { widebandDelayMs: 0 }), d = r.wideband.delay;
  t(d.tooLong && d.applied === 0 && r.wideband.leanWotSamples === off.wideband.leanWotSamples, `0.9 s of real lean at every entry looks like a ${d.ms} ms delay: reported, not compensated, all ${off.wideband.leanWotSamples} lean samples kept`);
  const man = analyze(tip, { widebandDelayMs: 300 }).wideband;
  t(man.delay.leanWithout === off.wideband.leanWotSamples && man.delay.summary.includes(`${man.delay.leanWithout} without it`), "whenever a shift is applied, the lean count without it is shown beside it");
  const typo = analyze(tip, { widebandDelayMs: 5000 });
  t(!typo.wideband.delay.manual && warned(typo, /5000 ms.*NOT used/), "a 5,000 ms delay is refused");
}
