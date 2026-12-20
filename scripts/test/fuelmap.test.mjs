// Fueling across the logs of one tune. Two failures matter: an average that
// hides a lean log, and one that fits none of the logs it came from.

import { analyze } from "../../app/modules/loganalysis.mjs";
import { combineFuel, FUELING } from "../../app/modules/fuelmap.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
// rows: [count, rpm, kPa, trim, measured λ, commanded λ]
const log = (rows, { wb = "Wideband Lambda (λ)", cmd = "Commanded Lambda (λ)", map = "MAP (kPa)", k = 1 } = {}) => {
  let i = 0;
  const out = [`Time (s),Engine Speed (RPM),${map},STFT (%),ECT (F),TPS (%),Fuel System #1 Status,${cmd},${wb}`];
  for (const [n, rpm, m, trim, l = 1, c = 1] of rows) for (let j = 0; j < n; j++) out.push([(i++ / 10).toFixed(1), rpm, (m * k).toFixed(4), c < 0.98 ? 0 : trim, 195, c < 0.98 ? 90 : 20, c < 0.98 ? "OL - Driving Conditions" : "CL - Normal", c, l].join(","));
  return analyze(out.join("\n"));
};
const at = (m, x, y) => m?.cells.find(c => c.x === x && c.y === y);
const files = (...rs) => combineFuel(rs.map((r, i) => ({ file: "abcdef"[i], ...r })));
const cruise = trim => [60, 1800, 45, trim];

console.log("— trims —");
{
  const f = files(log([cruise(4)]), log([[120, 1800, 45, 7]])).trims, c = at(f.map, 1500, 40);
  t(Math.abs(c.value - 6) < 0.05 && !c.differ && c.tested === 2, `logs that agree are averaged by time (${c?.value} %)`);
  const d = files(log([cruise(-10)]), log([cruise(8)])).trims, e = at(d.map, 1500, 40);
  t(e.differ && Math.abs(e.spread - 18) < 0.01 && d.differ === 1 && d.shared === 1, "−10 % and +8 % are marked as differing, not averaged to −1 %");
  const s = files(log([cruise(8)]), log([cruise(8), [4, 1800, 55, 30]])).trims;
  t(at(s.map, 1500, 50).thin, `under ${FUELING.minSec} s is not called a trim`);
  const g = files(log([cruise(8)]), log([[4, 1800, 45, -30], [60, 2600, 45, 1]])).trims;
  t(at(g.map, 1500, 40).value > 7.9 && !at(g.map, 1500, 40).differ, "a glance neither moves the average nor counts as disagreement");
  const spots = trim => log([1300, 1800, 2300, 2800].map(r => [60, r, 45, trim])), gap = files(spots(-9), spots(3)).trims.gap;
  t(gap?.leaner === "b" && gap.richer === "a" && Math.abs(gap.points - 12) < 0.1 && gap.cells === 4, `the two logs furthest apart are named, leaner first (${gap?.points} points)`);
  t(files(spots(1), spots(3)).trims.gap === null, "but not over a small difference");
  const z = at(files(log([cruise(5), [60, 3200, 15, 0]])).trims.map, 3000, 10);
  t(z === undefined, "trims held at exactly 0 are the PCM not correcting, never fueling on target");
  const zz = at(files(log([[60, 1800, 45, 0]]), log([cruise(9)])).trims.map, 1500, 40);
  t(Math.abs(zz.value - 9) < 0.01 && !zz.differ && zz.tested === 1, "and they neither dilute another log nor disagree with it");
}

console.log("— under load —");
const pull = (l, n = 30, c = 0.85) => [n, 3200, 92, 0, l, c];
{
  const f = files(log([cruise(0), pull(0.85)]), log([cruise(0), pull(0.95)])).enrichment, c = at(f.map, 3000, 90);
  t(c.value > 11 && c.file === "b" && c.lean > 0, `one lean log is not averaged away (${c?.value} %)`);
  t(c.leanLogs === 1 && f.lean.length === 1 && c.leanest === 0.95, "and is counted, with its leanest reading");
  const b = at(files(log([cruise(0), pull(0.95, 4)])).enrichment.map, 3000, 90);
  t(!b.thin && b.lean === 4, "a lean reading shows however brief");
  t(at(files(log([cruise(0), pull(0.85, 4)])).enrichment.map, 3000, 90).thin, "a good one that brief does not count as safe");
  const r = at(files(log([cruise(0), pull(0.78)])).enrichment.map, 3000, 90);
  t(r.value < -7 && !r.lean, "richer than commanded is minus, and not lean");
  const q = log([cruise(0), [30, 3200, 92, 0, (1 / 0.95).toFixed(4), 0.85]], { wb: "Wideband EQ (EQ)" });
  t(at(files(q).enrichment.map, 3000, 90)?.value > 11, "a wideband in EQ is lean on the same side");
  const psi = log([cruise(0), pull(0.95)], { map: "MAP (psi)", k: 1 / 6.894757293168361 });
  t(at(files(psi).enrichment.map, 3000, 90)?.value > 11, "a log in psi lands in the same kPa cells");
}

console.log("— logs that cannot be added in —");
{
  const noWb = log([cruise(2)], { wb: "Something" }), noUnit = log([cruise(2), pull(0.95)], { map: "MAP" });
  const f = files(noWb, log([cruise(2)]), noUnit, { error: "broken" });
  t(f.enrichment.map === null && f.enrichment.left.map(l => l.file).join("") === "abcd", "with no enrichment data there is no map, rather than a safe one");
  t(/no wideband/.test(f.enrichment.left[0].why) && /never read while/.test(f.enrichment.left[1].why) && f.enrichment.left[3].why === "broken", "each is named with its reason");
  t(/stated unit/.test(f.enrichment.left[2].why) && /read lean on \d+ samples/.test(f.enrichment.left[2].why), "and one that read lean says so even when it cannot be placed");
  t(f.trims.used.length === 2 && f.trims.left.length === 2, "a log without a wideband still gives its trims");
  const amb = { ...log([cruise(0), pull(0.95)]) }; amb.wideband = { ...amb.wideband, scale: { ...amb.wideband.scale, assumedLambda: true } };
  t(/λ or EQ/.test(files(amb).enrichment.left[0]?.why || ""), "a mixture that may be λ or EQ is never mapped: lean could read as rich");
}
