// Wide-open pulls: finding them, and the four figures read along the climb —
// on synthetic logs where the right answer is known.

import { analyze } from "../../app/modules/loganalysis.mjs";
import { logReport } from "../../app/modules/report.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const near = (a, b, e = 0.11) => a !== null && Math.abs(a - b) <= e;

// 10 Hz log: 20 s of cruise, then whatever `pull(s)` gives from 20 s, then cruise.
// Cruise: 2000 RPM, 20 % throttle, λ 1.0.
function log({ pull, pullSec = 4, cols = {}, drop = [], pwUnit = "ms", cmdUnit = "λ" } = {}) {
  const H = { time: "Time (s)", rpm: "Engine RPM", tps: "Throttle Position (%)", cmd: `Commanded Equivalence Ratio [${cmdUnit}]`, wb: "Wideband [λ]",
              kr: "Knock Retard [°]", spark: "Spark Advance [°]", pw1: `Injector Pulse Width Bank 1${pwUnit && ` [${pwUnit}]`}`, pw2: `Injector Pulse Width Bank 2${pwUnit && ` [${pwUnit}]`}`, map: "MAP [kPa]" };
  const keys = Object.keys(H).filter(k => !drop.includes(k));
  const out = [keys.map(k => H[k]).join(",")];
  for (let i = 0; i <= (40 + pullSec) * 10; i++) {
    const s = +(i / 10).toFixed(1), p = s >= 20 && s <= 20 + pullSec ? pull(+(s - 20).toFixed(1)) : {};
    const r = { time: s, rpm: 2000 + (i % 2), tps: 20, cmd: 1, wb: 1, kr: 0, spark: 35, pw1: 4, pw2: 4, map: 45, ...p };
    out.push(keys.map(k => r[k]).join(","));
  }
  return out.join("\n");
}
const climb = (over = () => ({})) => s => { const rpm = 2500 + s * 1000; return { rpm, tps: 100, cmd: 0.87, wb: 0.87, spark: 26, pw1: 10, pw2: 10, map: 98, ...over(rpm, s) }; };
const pulls = (o, opts) => analyze(log(o), opts).pulls;
const says = (p, level, re) => p.findings.some(f => f.level === level && re.test(f.text));

console.log("— finding pulls —");
{
  const r = pulls({ pull: climb() });
  t(r.present && r.pulls.length === 1, `one climb at full throttle is one pull (${r.pulls?.length})`);
  const p = r.pulls[0];
  t(p.rpmFrom === 2500 && p.rpmTo === 6500 && near(p.sec, 4), `2500–6500 RPM in 4 s (${p.rpmFrom}–${p.rpmTo} in ${p.sec})`);
  t(p.bands[0].from === 2500 && p.bands.at(-1).from === 6500, "bands run from the first RPM to the last");
  t(p.bands.at(-1).few && !p.bands[0].few, "a band with one sample is marked as few");
  t(p.findings.every(f => f.level === "ok"), "a healthy pull raises nothing");
  t(p.maxMapKpa === 98, `manifold pressure in kPa (${p.maxMapKpa})`);
}
{
  // two gears: 3000→6000, shift down to 4000, →6000, throttle held throughout
  const r = pulls({ pullSec: 5, pull: s => ({ ...climb()(0), rpm: s < 3 ? 3000 + s * 1000 : 4000 + (s - 3) * 1000 }) });
  t(r.pulls?.length === 2 && r.pulls[1].rpmFrom === 4000, `an upshift at full throttle starts a second pull (${r.pulls?.map(p => `${p.rpmFrom}–${p.rpmTo}`)})`);
}
{
  // RPM still falling for a few samples after the shift
  const r = pulls({ pullSec: 6, pull: s => ({ ...climb()(0), rpm: s < 3 ? 3000 + s * 1000 : s < 3.5 ? 5800 - (s - 3) * 4000 : 3800 + (s - 3.5) * 1000 }) });
  t(r.pulls?.length === 2 && r.pulls[1].rpmFrom === 3800, `the second pull starts at the bottom of the drop (${r.pulls?.[1]?.rpmFrom})`);
}
{
  // and sagging slowly after it, by less than would end a pull
  const r = pulls({ pullSec: 6, pull: s => ({ ...climb()(0), rpm: s < 3 ? 3000 + s * 1000 : s < 3.5 ? 4000 - (s - 3) * 300 : 3850 + (s - 3.5) * 1000 }) });
  t(r.pulls?.[1]?.rpmFrom === 3850, `a slow sag after the shift is not part of the climb (${r.pulls?.[1]?.rpmFrom})`);
}
{
  const r = pulls({ pull: s => ({ ...climb()(s), tps: s >= 2 && s < 2.3 ? 30 : 100 }) });
  t(r.pulls?.length === 2 && r.pulls[0].rpmTo < 4500 && r.pulls[1].rpmFrom > 4700, "lifting ends a pull — it is never bridged");
}
{
  const short = pulls({ pullSec: 1, pull: climb() });
  t(!short.present && short.closest[0]?.rpmFrom === 2500 && /none long enough/.test(short.reason), "a 1 s stab is not a pull, and is named as the closest");
  const held = pulls({ pull: s => ({ ...climb()(0), rpm: 3000 + (s * 10) % 3 }) });
  t(!held.present, "full throttle at steady RPM is not a pull");
  const part = pulls({ pull: s => ({ ...climb()(s), tps: 60 }) });
  t(!part.present && /never reached 70 %.*60 %/.test(part.reason), `part throttle says how far it got (${part.reason})`);
  t(/throttle position/.test(pulls({ pull: climb(), drop: ["tps"] }).reason), "no throttle channel is a reason, not a crash");
}
{
  // the logger stopped for 2 s in the middle: two halves must not be joined
  const lines = log({ pull: climb() }).split("\n").filter(l => { const s = parseFloat(l); return !(s > 20.9 && s < 22.9); });
  t(!analyze(lines.join("\n")).pulls.pulls?.some(p => p.rpmFrom === 2500 && p.rpmTo === 6500), "a gap in the data is never bridged");
}

console.log("— injector duty cycle —");
{
  const r = pulls({ pull: climb(() => ({ pw1: 12 })) }), p = r.pulls[0];
  t(near(p.peakDutyPct, 12 * 6500 / 1200), `12 ms at 6500 RPM is 65 % (${p.peakDutyPct})`);
  t(p.peakDutyRpm === 6500 && near(p.bands[0].dutyPct, 12 * 2900 / 1200, 0.3), "per band, the highest in the band");
  t(says(p, "ok", /under the 85 %.*higher RPM/), "and says it proves nothing above the RPM reached");
}
{
  const p = pulls({ pull: climb(() => ({ pw1: 10, pw2: 17 })) }).pulls[0];
  t(near(p.peakDutyPct, 17 * 6500 / 1200) && says(p, "bad", /Bank 2/), `the harder-worked bank is the one reported (${p.peakDutyPct} %)`);
  t(p.bands[0].dutyHigh === false && p.bands.at(-1).dutyHigh === true, "only the bands above 85 % are flagged");
  t(says(pulls({ pull: climb(() => ({ pw1: 19 })) }).pulls[0], "bad", /never close/), "at 100 % it says the injectors never close");
}
{
  const p = pulls({ pull: climb(() => ({ pw1: 10000, pw2: 10000 })), pwUnit: "µs" }).pulls[0];
  t(p.peakDutyPct === null && says(p, "warn", /not available/), "a pulse width not stated in ms gives no figure, not a wrong one");
  const bare = pulls({ pull: climb(() => ({ pw1: 10000, pw2: 10000 })), pwUnit: "" }).pulls[0];
  t(bare.peakDutyPct === null && says(bare, "warn", /does not state its unit as ms/), "nor does one that states no unit");
  t(pulls({ pull: climb(), drop: ["pw1", "pw2"] }).pulls[0].bands.every(b => b.dutyPct === null && b.dutyHigh === null), "no pulse width: no duty, and no “ok”");
}

console.log("— mixture —");
{
  // on target to 5000, then 10 % lean with the injectors maxed
  const r = analyze(log({ pull: climb(rpm => (rpm >= 5000 ? { wb: 0.957, pw1: 18 } : {})) }), { widebandDelayMs: 0 });
  const p = r.pulls.pulls[0];
  t(p.bands.filter(b => b.leanSamples).every(b => b.from >= 5000) && near(p.bands.find(b => b.from === 5500).errorPct, 10), "lean shows in the bands where it happens, +10 %");
  t(p.bands.find(b => b.from === 4500).errorPct === 0, "and the bands below stay at 0 %");
  t(says(p, "bad", /^Lean: 16 of 41/) && says(p, "note", /too little injector/), `lean with duty above 85 % points at injector capacity (${p.findings.find(f => /^Lean/.test(f.text))?.text})`);
  const md = logReport(r, { file: "x.csv" });
  t(/## Wide-open pulls/.test(md) && /\*\*⚠ Lean: 16 of 41/.test(md) && /\| 5500–6000 \|.*\+10 \|/.test(md), "the saved report carries the same finding and table");
  t(r.timeline.events.some(e => e.type === "pull" && e.t === 20), "and the pull is on the event timeline");
}
{
  const p = pulls({ pull: climb(() => ({ wb: 0.957 })) }, { widebandDelayMs: 0 }).pulls[0];
  t(says(p, "note", /time to spare/) && !says(p, "note", /too little/), "lean with low duty says the injectors are not the limit");
  // one lean sample inside an on-target band must not be averaged away
  const spike = pulls({ pull: climb((rpm, s) => (s === 2.2 ? { wb: 0.95 } : {})) }, { widebandDelayMs: 0 }).pulls[0];
  t(spike.bands.find(b => b.from === 4500).leanSamples === 1 && says(spike, "bad", /^Lean: 1 of/), "a single lean sample is counted, not averaged away");
}
{
  const eq = pulls({ pull: climb(() => ({ cmd: 1.149, wb: 0.957 })), cmdUnit: "EQ" }, { widebandDelayMs: 0 }).pulls[0];
  t(near(eq.bands[1].errorPct, 10, 0.2) && says(eq, "bad", /^Lean/), `commanded in EQ is converted: still +10 % lean (${eq.bands[1].errorPct})`);
}
{
  const noWb = pulls({ pull: climb(), drop: ["wb"] }).pulls[0];
  t(says(noWb, "warn", /NOT checked: no wideband/) && !says(noWb, "ok", /leaner/), "no wideband: says not checked, never a check mark");
  const noCmd = pulls({ pull: climb(() => ({ wb: 0.95 })), drop: ["cmd"] }).pulls[0];
  t(says(noCmd, "warn", /NOT checked against commanded/) && !says(noCmd, "ok", /leaner/), "no commanded: the same");
  t(says(pulls({ pull: climb(() => ({ cmd: 1, wb: 1 })) }).pulls[0], "warn", /never commanded a rich/), "stoichiometric all the way up is called out");
  t(says(pulls({ pull: climb((rpm, s) => (s < 1 ? { cmd: 1, wb: 1 } : {})) }).pulls[0], "warn", /rich only 1 s into/), "late enrichment is timed");
}

console.log("— knock and spark —");
{
  // 4° at 4000, decaying through the bands above
  const kr = (rpm, sign = 1) => ({ kr: rpm >= 4000 ? sign * Math.max(0, 4 - (rpm - 4000) / 500) : 0 });
  const p = pulls({ pull: climb(rpm => kr(rpm)) }).pulls[0];
  t(p.knock?.deg === 4 && p.knock.rpm === 4000 && says(p, "bad", /4° at 4000 RPM/), "knock is placed where retard rose");
  const b = f => p.bands.find(x => x.from === f);
  t(b(4000).krNew === 4 && b(4500).kr === 3 && b(4500).krNew === null, "decaying retard in the next band is recovery, not new knock");
  t(pulls({ pull: climb(rpm => kr(rpm, -1)) }).pulls[0].knock?.deg === 4, "a log that writes retard as negative is read the same");
  const p0 = pulls({ pull: climb((rpm, s) => ({ kr: 0 })) }).pulls[0];
  t(p0.knock === null && says(p0, "ok", /No new knock/), "no retard: says so");
  t(says(pulls({ pull: climb(), drop: ["kr"] }).pulls[0], "warn", /not logged/), "no knock channel: a warning, never a check mark");
  t(p.bands[0].spark === 26, `spark is the band average (${p.bands[0].spark}°)`);
}
