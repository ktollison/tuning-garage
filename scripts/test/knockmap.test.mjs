// Knock across the logs of one tune. The failure that matters is a map that
// looks clean because nothing was measured there.

import { analyze, KNOCK } from "../../app/modules/loganalysis.mjs";
import { combineKnock } from "../../app/modules/knockmap.mjs";
import { logReport } from "../../app/modules/report.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
// rows: [count, rpm, map, kr, tps, iat]
const log = (rows, { time = "Time (s)", step = 0.1, map = "MAP (kPa)", kr = "Knock Retard (deg)", iat = "IAT (F)" } = {}) => {
  let i = 0;
  const out = [`${time},Engine Speed (RPM),${map},LTFT (%),STFT (%),ECT (F),${iat},TPS (%),Spark Advance (deg),${kr},Closed Loop,Power Enrichment`];
  for (const [n, rpm, m, k, tps = 50, ia = 80] of rows) for (let j = 0; j < n; j++) out.push([+(i++ * step).toFixed(4), rpm, m, 1, 1, 195, ia, tps, 25, k, 1, 0].join(","));
  return analyze(out.join("\n")).spark;
};
const at = (m, x, y) => m.cells.find(c => c.x === x && c.y === y);

console.log("— one log: clean, or only glanced at —");
{
  const s = log([[50, 1800, 40, 0], [10, 2600, 60, 0], [9, 3100, 85, 0], [40, 1800, 40, 0]]);
  t(!at(s.krMap, 1500, 40).thin && !at(s.krMap, 2500, 60).thin, `${KNOCK.minSec} s or more without knock is clean`);
  t(at(s.krMap, 3000, 80).thin && at(s.krMap, 3000, 80).sec === 0.9, "0.9 s is not");
  t(s.coverage.thin === 1 && /1 of the 3 cells/.test(s.coverage.text) && /there are 0\.9 s/.test(s.coverage.text), "and the page says how much, and how long at high load");
  const fast = log([[50, 1800, 40, 0], [30, 3100, 85, 0], [40, 1800, 40, 0]], { step: 0.02 });
  t(at(fast.krMap, 3000, 80).thin && at(fast.krMap, 3000, 80).n === 30, "30 rows of a 50 Hz log are 0.6 s, still not enough");
  const ms = log([[50, 1800, 40, 0], [9, 3100, 85, 0], [40, 1800, 40, 0]], { time: "Time (ms)", step: 100 });
  t(at(ms.krMap, 3000, 80).sec === 0.9 && at(ms.krMap, 3000, 80).thin, "a clock in milliseconds is read as one");
  const k = log([[50, 1800, 40, 0], [1, 3100, 85, 3], [40, 1800, 40, 0]]);
  t(at(k.krMap, 3000, 80).max === 3 && !at(k.krMap, 3000, 80).thin, "one knocking sample is knock, however short");
  t(/never reached 80 kPa/.test(log([[50, 1800, 40, 0]]).coverage.text), "a log with no high load says it proves nothing there");
  const gap = analyze(["Time (s),Engine Speed (RPM),MAP (kPa),LTFT (%),STFT (%),ECT (F),TPS (%),Knock Retard (deg),Closed Loop", "0,1800,40,1,1,195,20,0,1", "0.1,3100,85,1,1,195,50,0,1", "600,1800,40,1,1,195,20,0,1", "600.1,1800,40,1,1,195,20,0,1"].join("\n")).spark;
  t(at(gap.krMap, 3000, 80).sec <= 1, "a pause in the log is not time spent in the cell");
  const md = logReport(analyze(["Time (s),Engine Speed (RPM),MAP (kPa),LTFT (%),STFT (%),ECT (F),TPS (%),Knock Retard (deg),Closed Loop", ...Array.from({ length: 60 }, (_, i) => `${i / 10},1800,40,1,1,195,20,0,1`)].join("\n")), { file: "x.csv" });
  t(/never reached 80 kPa/.test(md), "and so does the saved report");
}

console.log("— several logs —");
const clean = log([[50, 1800, 40, 0], [20, 3100, 85, 0], [40, 1800, 40, 0]]);
const knock = log([[50, 1800, 40, 0], [8, 3100, 85, 0], [2, 3100, 85, 2.5, 60, 130], [40, 1800, 40, 0]]);
{
  const d = combineKnock([{ file: "a.csv", spark: clean }, { file: "b.csv", spark: knock }]);
  const c = at(d.map, 3000, 80);
  t(c.max === 2.5 && c.knockedIn.length === 1 && c.reached === 2 && c.knockedIn[0].file === "b.csv", "knock in one of two logs is kept, counted and named");
  t(d.knocked.length === 1 && c.sec === 3 && c.iatMax === 130 && c.heat, "with its seconds, intake air and the heat warning");
  t(combineKnock([{ file: "b", spark: knock }], { tempUnit: "°C" }).knocked[0].iatMax === 54.4, "in the temperature unit asked for");
  const glance = log([[50, 1800, 40, 0], [6, 3100, 85, 0], [40, 1800, 40, 0]]);
  const g = at(combineKnock([{ file: "a", spark: glance }]).map, 3000, 80), two = at(combineKnock([{ file: "a", spark: glance }, { file: "b", spark: glance }]).map, 3000, 80);
  t(g.thin && !two.thin && two.sec === 1.2, "two short visits add up");
  t(at(combineKnock([{ file: "a", spark: glance }, { file: "b", spark: knock }]).map, 3000, 80).reached === 1, "a glance is not counted as a log that tested the cell");
  const light = log([[50, 1800, 40, 0, 15], [1, 1800, 40, 2, 10], [40, 1800, 40, 0, 15]]);
  t(combineKnock([{ file: "l", spark: light }]).knocked[0].light, "light-throttle knock is marked as possibly false");
  t(!combineKnock([{ file: "l", spark: light }, { file: "m", spark: log([[50, 1800, 40, 0], [2, 1800, 40, 3, 60], [40, 1800, 40, 0]]) }]).knocked[0].light, "unless another log knocked there under load");
}

console.log("— logs that cannot be added in —");
{
  const noKr = log([[50, 1800, 40, 0]], { kr: "Something Else" }), noUnit = log([[50, 1800, 40, 0]], { map: "MAP" });
  const d = combineKnock([{ file: "a", spark: clean }, { file: "n", spark: noKr }, { file: "u", spark: noUnit }, { file: "e", error: "broken" }]);
  t(d.used.length === 1 && d.left.map(l => l.file).join() === "n,u,e", "are left out");
  t(/no knock retard channel/.test(d.left[0].why) && /stated unit/.test(d.left[1].why) && d.left[2].why === "broken", "each with its reason");
  const psi = log([[50, 1800, 5.8, 0], [12, 3100, 12.4, 0], [40, 1800, 5.8, 0]], { map: "MAP (psi)" });
  t(at(combineKnock([{ file: "p", spark: psi }, { file: "a", spark: clean }]).map, 3000, 80).reached === 2, "a log in psi lands in the same kPa cells");
  const none = combineKnock([{ file: "n", spark: noKr }]);
  t(none.map === null && none.knocked.length === 0 && none.left.length === 1, "with none usable there is no map, rather than a clean one");
  t(combineKnock([{ file: "neg", spark: log([[50, 1800, 40, 0], [2, 3100, 85, -3], [40, 1800, 40, 0]]) }]).used[0].note, "a doubtful sign convention is passed on");
}
