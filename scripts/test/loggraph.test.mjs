// The log graph: nothing hidden by zooming out, nothing drawn where a channel
// was silent, and never lean drawn as rich when two logs are laid together.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexLog, graphData, counterpart, GRAPH } from "../../app/modules/loggraph.mjs";
import { HOLD } from "../../app/modules/loganalysis.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const LG = new Function(`${fs.readFileSync(path.join(ROOT, "app/public/loggraph.js"), "utf8")}; return LogGraph;`)();
const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;
const csv = (head, n, row) => [head.join(",")].concat(Array.from({ length: n }, (_, i) => row(i).join(","))).join("\n");
const by = (log, name) => log.channels.find(c => c.name === name);

console.log("— drawing —");
{
  const N = 50000, s = { t: Array.from({ length: N }, (_, i) => i / 10), v: Array.from({ length: N }, () => 1), holdSec: 1 };
  s.v[31234] = 9; s.v[40001] = -4;
  const ls = LG.lines(s, 0, 5000, 700), pts = ls.flat();
  t(ls.length === 1 && pts.length <= 4 * 701, `${N} samples drawn with ${pts.length} points`);
  t(pts.some(p => p[1] === 9 && p[0] === 3123.4) && pts.some(p => p[1] === -4), "a one-sample spike still shows with the whole log on screen");
  t(pts.every((p, i) => !i || p[0] >= pts[i - 1][0]), "points stay in time order");
  t(LG.lines(s, 100, 101, 700).flat().length >= 11, "zoomed in, every sample is there");
}
{
  const s = { t: [0, 1, 2, 10, 11], v: [1, 2, 3, 4, 5], holdSec: 3 };
  const ls = LG.lines(s, 0, 12, 600);
  t(ls.length === 2 && ls[0].length === 3 && ls[1].length === 2, "a channel that went silent leaves a gap, not a line across it");
  t(LG.lines(s, 0, 12, 1).length === 2, "also when both sides of the gap fall in one pixel");
  t(LG.valueAt(s, 2) === 3 && LG.valueAt(s, 4.9) === 3, "a reading stands until the next one");
  t(LG.valueAt(s, 5.1) === null && LG.valueAt(s, -1) === null && LG.valueAt(s, 99) === null, "and is “no reading” once too old, before the start and after the end");
  t(LG.lines(s, 4, 8, 600).every(l => l.length) , "a window inside a gap does not fail");
  t(LG.lines({ t: [], v: [], holdSec: 1 }, 0, 1, 10).length === 0 && LG.range([]) === null, "an empty channel draws nothing");
}
t(LG.ticks(0.8, 1.2, 3).join() === "0.8,1.0,1.2" && LG.ticks(0, 6000, 3).join() === "0,2000,4000,6000", "axis figures are round, with the decimals they need");
t(LG.ticks(-0.3, 0.3, 3).every(x => x !== "-0.0"), "zero is never “-0.0”");
t([[12.2, 15.1], [0.99, 1.01], [7, 7.5], [-1, 1], [899, 5999]].every(([a, b]) => LG.ticks(a, b, 3).length > 1), "every strip has at least two figures, so its scale can be read");
{ const [lo, hi] = LG.range([[[0, 5], [1, 5]]]); t(lo < 5 && hi > 5, "a flat channel still has a scale"); }
t(LG.clamp(-5, 5, 0, 100).join() === "0,10" && LG.clamp(95, 105, 0, 100).join() === "90,100" && LG.clamp(-5, 500, 0, 100).join() === "0,100", "scrolling stops at the ends of the log");

console.log("— reading a log —");
const H = (wb, cmd = "Commanded Lambda [λ]") => ["Time [s]", "Engine RPM [RPM]", "Throttle Position [%]", "Engine Coolant Temp [°F]", cmd, wb, "Fuel System Status", "Dead [V]"];
const row = (m, c = 1) => i => [i / 10, 1500 + i, 20, 180, c, m(i), "CL - Normal", ""];
const lam = indexLog(csv(H("Wideband [λ]"), 600, row(i => i === 300 ? 1.25 : 0.8)));
{
  t(lam.startSec === 0 && near(lam.endSec, 59.9) && lam.textChannels === 1, "start, end, and one channel of words set aside");
  t(by(lam, "Dead").samples === 0 && !lam.columns.has(by(lam, "Dead").i), "a channel with no readings is known, and cannot be drawn");
  const d = graphData(lam);
  t(d.series.map(s => d.channels.find(c => c.i === s.i).name).join() === "Engine RPM,Throttle Position,Wideband", "opens on engine speed, throttle and mixture");
  t(d.series[0].a.v[10] === 1510 && d.series[0].a.t[10] === 1, "values and times are as recorded");
  t(graphData(lam, [999, -1, NaN, by(lam, "Dead").i]).series.length === 0, "a channel the log does not have is left out");
  t(graphData(lam, lam.channels.map(c => c.i).concat(lam.channels.map(c => c.i))).series.length <= GRAPH.maxChannels, `never more than ${GRAPH.maxChannels} channels`);
  t(JSON.stringify(d).length < 60000 && by(lam, "Wideband").lean === "up" && by(lam, "Engine RPM").lean === undefined, "only the mixture says which way is lean");
}
t(/no time channel/.test(indexLog("RPM [RPM],TPS [%]\n1,2\n3,4\n5,6").error), "no time channel: says so");
t(/does not advance/.test(indexLog("Time [s],RPM [RPM]\n1,2\n1,4\n1,6").error) && indexLog("").error, "a clock that stands still, or an empty file: says so");
{
  const ms = indexLog(csv(["Time [ms]", "Engine RPM [RPM]"], 50, i => [i * 100, 900]));
  t(near(ms.endSec, 4.9) && !ms.eventTimes, "a clock in ms is drawn in s");
  const two = indexLog(csv(["Time [s]", "Engine RPM [RPM]"], 100, i => [(i % 50) / 10, i]));
  t(two.boundaries.length === 1 && two.endSec > 9 && !two.eventTimes, "a restarted clock runs on, with the restart marked, and events are not placed by the wrong clock");
}
{
  // HP Tuners interval logging: RPM every 0.1 s, coolant every 10 s, then RPM stops for 5 s
  const rows = []; for (let i = 0; i < 400; i++) { if (i > 200 && i < 250) continue; rows.push(`${(i / 10).toFixed(1)},${1000 + i},${i % 100 ? "" : 180}`); }
  const hpt = indexLog(["HP Tuners CSV Log File", "[Channel Information]", "0,12,5", "Offset,Engine RPM (SAE),Engine Coolant Temp (SAE)", "s,rpm,°F", "[Channel Data]", ...rows].join("\n"));
  const rpm = hpt.columns.get(1), ect = hpt.columns.get(2);
  t(rpm.holdSec === HOLD.minSec && near(ect.holdSec, 10 * HOLD.factor), "each channel is held by its own interval");
  t(LG.lines(rpm, 0, 40, 500).length === 2 && LG.lines(ect, 0, 40, 500).length === 1, "so RPM breaks and a slow channel does not");
  t(hpt.channels[0].name === "Engine RPM (SAE)" && hpt.channels[0].unit === "RPM" && hpt.eventTimes, "the name is kept and the unit read from the units row");
}

console.log("— two logs: lean is never drawn as rich —");
const pair = (a, b, name) => counterpart(a, by(a, name).i, b);
{
  // the same engine, 25 % lean at one moment, logged in λ and in EQ
  const eq = indexLog(csv(H("Wideband [EQ]"), 600, row(i => i === 300 ? 0.8 : 1.25)));
  t(by(eq, "Wideband").lean === "down", "EQ: down is lean");
  const c = pair(lam, eq, "Wideband");
  t(near(c.series.v[300], 1.25) && near(c.series.v[0], 0.8) && c.from === "EQ", "EQ laid over λ becomes λ: the lean moment points the same way");
  const back = pair(eq, lam, "Wideband");
  t(near(back.series.v[300], 0.8) && near(back.series.v[0], 1.25), "and λ laid over EQ becomes EQ");
  const zero = indexLog(csv(H("Wideband [EQ]"), 600, row(i => i < 5 ? 0 : 1)));
  t(pair(lam, zero, "Wideband").series.v.every(Number.isFinite), "a zero does not become infinitely lean");
}
{
  const unsaid = indexLog(csv(H("Wideband"), 600, row(() => 0.9)));
  const w = by(unsaid, "Wideband");
  t(w.lean === null && /λ or EQ/.test(w.note), "a ratio with no unit: the strip says it could be either");
  t(/opposite directions/.test(pair(lam, unsaid, "Wideband").why) && /opposite directions/.test(pair(unsaid, unsaid, "Wideband").why), "and it is not laid over anything, even another like it");
  const set = indexLog(csv(H("Wideband"), 600, row(() => 0.9)), { widebandScale: "eq" });
  t(by(set, "Wideband").unit === "EQ" && by(set, "Wideband").lean === "down", "a scale set by hand in the analysis is the one the graph uses");
  const afr = indexLog(csv(H("Wideband [AFR]"), 600, row(() => 12.5)));
  t(/stoich/.test(pair(lam, afr, "Wideband").why) && !pair(lam, afr, "Wideband").series, "AFR is not laid over λ without a stoich");
}
console.log("— two logs: units and names —");
{
  const c = indexLog(csv(["Time [s]", "Engine Speed [RPM]", "Engine Coolant Temp [°C]", "Boost"], 100, i => [i / 10, 800, 90, 1]));
  const f = indexLog(csv(["Time [s]", "Engine RPM [RPM]", "Engine Coolant Temp [°F]", "Boost [psi]", "LTFT Bank 1 [%]"], 100, i => [i / 10, 900, 190, 2, 1]));
  const g = indexLog(csv(["Time [s]", "Engine RPM [RPM]", "LTFT Bank 2 [%]"], 100, i => [i / 10, 900, 7]));
  t(near(pair(f, c, "Engine Coolant Temp").series.v[0], 194) && pair(f, c, "Engine Coolant Temp").from === "°C", "90 °C is drawn at 194 °F on a °F strip");
  t(pair(f, c, "Engine RPM").name === "Engine Speed" && pair(f, c, "Engine RPM").series.v[0] === 800, "a channel with another name is matched by what it measures, and named");
  t(/no unit/.test(pair(f, c, "Boost").why), "no unit in one log: not drawn");
  t(/does not have/.test(pair(f, g, "LTFT Bank 1").why), "bank 2 is never laid over bank 1");
  t(/recorded nothing/.test(pair(c, indexLog(csv(["Time [s]", "Boost"], 50, i => [i, ""])), "Boost").why), "the same channel with no readings says that");
}
