// Wideband delay: measured from the log's own steps into enrichment, applied
// everywhere measured λ meets commanded λ — on synthetic logs where the engine
// is exactly on target and only the sensor is late.

import { analyze, delaySummary } from "../../app/modules/loganalysis.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const hpt = (names, units, rows) => `HP Tuners CSV Log File\n\n[Channel Information]\n${names.map((_, i) => i).join(",")}\n${names.join(",")}\n${units.join(",")}\n\n[Channel Data]\n${rows.join("\n")}\n`;
const NAMES = ["Offset", "Engine RPM (SAE)", "Equivalence Ratio Commanded", "Wideband"];
const UNITS = ["s", "rpm", "λ", "λ"];

// Interval logging, as HP Tuners writes it: the wideband every 10 ms, RPM every
// 100 ms, commanded λ only every 200 ms. The engine makes exactly what is
// commanded; the sensor reports it `lagSec` late. Each step into enrichment
// happens BETWEEN two commanded samples (at x.05 s), as on the real log.
function log(lagSec, { steps = [5.05, 12.05, 19.05, 26.05], hold = 3, end = 34 } = {}) {
  const cmdAt = s => (steps.some(a => s >= a && s < a + hold) ? 0.87 : 1.0);
  const rows = [];
  for (let i = 0; i * 0.01 <= end + 1e-9; i++) {
    const s = +(i * 0.01).toFixed(2);
    const rpm = i % 10 === 0 ? "3000" : "";
    const cmd = i % 20 === 0 ? cmdAt(s).toFixed(3) : "";
    rows.push(`${s.toFixed(2)},${rpm},${cmd},${cmdAt(s - lagSec).toFixed(3)}`);
  }
  return hpt(NAMES, UNITS, rows);
}
const pairedErr = w => { const n = w.wot.reduce((a, b) => a + b.pairedSamples, 0); return w.wot.reduce((a, b) => a + (b.errorPct ?? 0) * b.pairedSamples, 0) / n; };

console.log("— measuring it —");
{
  const r = analyze(log(0.3));
  const d = r.wideband.delay;
  t(d.events === 4, `all four steps into enrichment are used (${d.events})`);
  t(Math.abs(d.ms - 300) <= d.plusMinusMs, `a 300 ms sensor measures ${d.ms} ms ± ${d.plusMinusMs} ms`);
  t(d.plusMinusMs === 100, `the ± is half the commanded channel's 200 ms logging interval, from the raw log (${d.plusMinusMs})`);
  t(!d.belowResolution && /300|2\d0|3\d0/.test(d.summary), "and the summary says what was measured and applied");
}
{
  const d = analyze(log(0)).wideband.delay;
  t(d.ms <= d.plusMinusMs && d.belowResolution, `a sensor with no lag measures within the ± of zero (${d.ms} ± ${d.plusMinusMs} ms), and is called too small to tell from zero`);
}

console.log("— applying it —");
// Commanded λ is logged every 200 ms on a 100 ms grid, so at each step one row
// can never line up whatever the shift: compensation must remove the
// multi-row false lean of every step, not that last row.
{
  const off = analyze(log(0.6), { widebandDelayMs: 0 }).wideband;
  const on = analyze(log(0.6)).wideband;
  t(off.leanWotSamples >= 16 && pairedErr(off) > 2, `uncompensated, an on-target engine reads lean on every step (${off.leanWotSamples} lean samples, +${pairedErr(off).toFixed(1)} %)`);
  t(on.leanWotSamples <= 4 && Math.abs(pairedErr(on)) < pairedErr(off) / 4,
    `compensated, at most the one unalignable row per step is left (${on.leanWotSamples} lean samples, ${pairedErr(on).toFixed(1)} %)`);
}
{
  const f = [{ id: "e", name: "e", expression: "(WB_LAMBDA - Commanded_LAMBDA) / Commanded_LAMBDA * 100", platform: "any" }];
  const off = analyze(log(0.6), { widebandDelayMs: 0, formulas: f }).math.computed[0];
  const on = analyze(log(0.6), { formulas: f }).math.computed[0];
  t(Math.abs(on.avg) < Math.abs(off.avg) / 4, `math channels read the wideband through the same delay (average ${off.avg} % → ${on.avg} %)`);
}
{
  const d = analyze(log(0.3), { widebandDelayMs: 250 }).wideband.delay;
  t(d.manual && d.ms === 250 && /set by hand/.test(d.summary), "a delay set by hand is used as given and labelled so");
  const z = analyze(log(0.3), { widebandDelayMs: 0 }).wideband.delay;
  t(z.manual && z.applied === 0 && /compensation is off/.test(z.summary), "0 turns compensation off");
}

console.log("— when it cannot be measured —");
{
  const d = analyze(log(0.3, { steps: [5.05, 12.05] })).wideband.delay;
  t(d.ms === null && d.applied === 0 && /only 2/.test(d.reason), `two steps are not enough: not measured, not applied (${d.reason})`);
  t(/Not compensated/.test(delaySummary(d)), "and the summary warns that steps can read lean");
}
{
  const d = analyze(log(0.3, { hold: 1 })).wideband.delay;
  t(d.ms === null, "short enrichment stabs (rich for under 2 s) are not timed: the sensor never settles");
}
