// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Fueling from every log of one tune: trims in closed loop, and the wideband
// against commanded in enrichment. Plus is lean on both.
//
// Trims are averaged only where the logs agree. Where they do not, an average
// fits none of them, and correcting a table by it would be wrong for all. In
// enrichment the leanest log stands, because one lean pull is enough.

import { KNOCK } from "./loganalysis.mjs";

export const FUELING = { agreePts: 5, minSec: KNOCK.minSec, minShared: 3 };
const round = (v, d = 2) => (v == null ? null : +v.toFixed(d));
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const axes = list => ({ xs: [...new Set(list.map(c => c.x))].sort((a, b) => a - b), ys: [...new Set(list.map(c => c.y))].sort((a, b) => b - a) });
const enough = sec => sec >= FUELING.minSec - 1e-6;
const NO_KPA = "it has no manifold pressure in a stated unit to place it by";

function byCell(logs, cellsOf) {
  const m = new Map();
  for (const l of logs) for (const c of cellsOf(l)) {
    const k = `${c.x}|${c.y}`;
    if (!m.has(k)) m.set(k, { x: c.x, y: c.y, logs: [] });
    m.get(k).logs.push({ file: l.file, ...c });
  }
  return [...m.values()];
}

function trims(logs) {
  const used = [], left = [];
  for (const l of logs) {
    const why = l.error ? l.error : l.heat?.yRole !== "map" || l.heat.yUnit !== "kPa" ? NO_KPA
      : !l.heat.cells?.length ? "it has no warmed-up, steady, closed-loop rows with trims" : null;
    if (why) left.push({ file: l.file, why }); else used.push(l);
  }
  const cells = byCell(used, l => l.heat.cells).map(c => {
    const sec = c.logs.reduce((a, l) => a + (l.sec ?? 0), 0), tested = c.logs.filter(l => enough(l.sec ?? 0)), from = tested.length ? tested : c.logs;
    const vals = from.map(l => l.avg), spread = Math.max(...vals) - Math.min(...vals), weight = from.reduce((a, l) => a + (l.sec ?? 0), 0);
    const thin = !enough(sec);
    return { x: c.x, y: c.y, sec: round(sec), thin, tested: tested.length, spread: round(spread),
      differ: !thin && spread > FUELING.agreePts,
      value: weight ? round(from.reduce((a, l) => a + l.avg * l.sec, 0) / weight) : null,
      logs: c.logs.map(l => ({ file: l.file, avg: l.avg, sec: l.sec })) };
  });
  const shared = cells.filter(c => c.tested > 1);
  // the pair of logs furthest apart, cell for cell
  let gap = null;
  for (let i = 0; i < used.length; i++) for (let j = i + 1; j < used.length; j++) {
    const d = [];
    for (const c of shared) {
      const [a, b] = [used[i], used[j]].map(l => c.logs.find(x => x.file === l.file && enough(x.sec ?? 0)));
      if (a && b) d.push(b.avg - a.avg);
    }
    if (d.length < FUELING.minShared) continue;
    const m = median(d);
    if (!gap || Math.abs(m) > gap.points) gap = { leaner: used[m >= 0 ? j : i].file, richer: used[m >= 0 ? i : j].file, points: round(Math.abs(m), 1), cells: d.length };
  }
  return { used: used.map(l => ({ file: l.file, sec: round(l.heat.cells.reduce((a, c) => a + (c.sec ?? 0), 0), 1) })), left,
    map: cells.length ? { cells, ...axes(cells) } : null, shared: shared.length, differ: cells.filter(c => c.differ).length, gap: gap && gap.points > FUELING.agreePts ? gap : null };
}

function enrichment(logs) {
  const used = [], left = [];
  for (const l of logs) {
    const w = l.wideband;
    // left out never means quietly left out: say so when it did read lean
    const lean = w?.leanWotSamples ? `. On its own it read lean on ${w.leanWotSamples} samples, so open it` : "";
    const why = l.error ? l.error : !w?.present ? "it has no wideband channel"
      : !w.wotSamples ? "the wideband never read while the engine was in enrichment"
      : w.scale?.assumedLambda || w.commandedScale?.assumedLambda ? `it does not say whether a mixture is λ or EQ, so lean could be read as rich${lean}`
      : !w.map ? NO_KPA + lean : !w.map.length ? `no commanded mixture to compare with${lean}` : null;
    if (why) left.push({ file: l.file, why }); else used.push(l);
  }
  const cells = byCell(used, l => l.wideband.map).map(c => {
    const sec = c.logs.reduce((a, l) => a + l.sec, 0), leanN = c.logs.reduce((a, l) => a + l.lean, 0);
    // a lean reading counts however short; a rich one only after long enough
    const from = c.logs.filter(l => l.lean || enough(l.sec)), worst = (from.length ? from : c.logs).reduce((a, l) => (l.errorPct > a.errorPct ? l : a));
    return { x: c.x, y: c.y, sec: round(sec), n: c.logs.reduce((a, l) => a + l.n, 0), lean: leanN, thin: !leanN && !enough(sec),
      value: worst.errorPct, leanest: Math.max(...c.logs.map(l => l.leanest)), file: worst.file,
      logs: c.logs.map(l => ({ file: l.file, errorPct: l.errorPct, sec: l.sec, lean: l.lean })), leanLogs: c.logs.filter(l => l.lean).length };
  });
  return { used: used.map(l => ({ file: l.file, sec: round(l.wideband.map.reduce((a, c) => a + c.sec, 0), 1), lean: l.wideband.leanWotSamples, of: l.wideband.wotSamples,
      notes: (l.wideband.setupWarnings || []).map(s => s.text) })), left,
    map: cells.length ? { cells, ...axes(cells) } : null, lean: cells.filter(c => c.lean).sort((a, b) => b.value - a.value) };
}

/** logs: [{ file, heat, wideband }] from analyze(), or [{ file, error }]. */
export function combineFuel(logs) {
  return { rpmBin: 500, loadBin: 10, yUnit: "kPa", agreePts: FUELING.agreePts, minSec: FUELING.minSec, trims: trims(logs), enrichment: enrichment(logs) };
}
