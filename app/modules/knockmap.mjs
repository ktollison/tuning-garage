// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Knock in every log of one tune, on one map.
//
// Only logs that can be added up are: each needs a knock channel and manifold
// pressure in a stated unit. One that cannot is named with the reason, because
// a log quietly missing from a map reads as a log without knock.

import { KNOCK } from "./loganalysis.mjs";
import { convert } from "./units.mjs";

const round = (v, d = 2) => (v == null ? null : +v.toFixed(d));

/**
 * logs: [{ file, spark }] with analyzeSpark()'s result, or [{ file, error }].
 * Returns the combined map, the cells that knocked (worst first), the logs used
 * and the logs left out.
 */
export function combineKnock(logs, { tempUnit = "°F" } = {}) {
  const used = [], left = [], cells = new Map();
  for (const { file, spark: s, error } of logs) {
    const why = error ? error
      : !s?.present || !s.hasKnockChannel ? "it has no knock retard channel"
      : !s.krMap ? "it has no RPM or manifold pressure to place knock by"
      : s.yRole !== "map" || s.yUnit !== "kPa" ? "its load is not a manifold pressure in a stated unit" : null;
    if (why) { left.push({ file, why }); continue; }
    used.push({ file, sec: round(s.krMap.cells.reduce((a, c) => a + (c.sec ?? 0), 0), 1), events: s.eventCount, worst: s.worst?.kr ?? 0, note: s.krSignNote || null });
    for (const c of s.krMap.cells) {
      const key = `${c.x}|${c.y}`, o = cells.get(key) || { x: c.x, y: c.y, n: 0, sec: 0, max: 0, reached: 0, knockedIn: [], iats: [], hot: 0, light: 0 };
      o.n += c.n; o.sec += c.sec ?? 0;
      if (c.max || !c.thin) o.reached++;               // a glance is not a test
      if (c.max) {
        o.max = Math.max(o.max, c.max);
        o.knockedIn.push({ file, max: c.max });
        if (c.iatWhileKnocking !== null && s.iatUnit) o.iats.push(convert(c.iatWhileKnocking, s.iatUnit, tempUnit));
        if (c.iatSuspect) o.hot++;
        if (c.lightOnly) o.light++;
      }
      cells.set(key, o);
    }
  }
  const list = [...cells.values()].map(({ iats, hot, light, ...c }) => ({
    ...c, sec: round(c.sec), thin: !c.max && c.sec < KNOCK.minSec - 1e-6,
    iatMax: iats.length ? round(Math.max(...iats), 1) : null,
    // only where every log that knocked there says so
    heat: !!c.max && hot === c.knockedIn.length, light: !!c.max && light === c.knockedIn.length,
  }));
  return {
    used, left, tempUnit, yUnit: "kPa", rpmBin: 500, loadBin: 10,
    map: list.length ? { cells: list, xs: [...new Set(list.map(c => c.x))].sort((a, b) => a - b), ys: [...new Set(list.map(c => c.y))].sort((a, b) => b - a) } : null,
    knocked: list.filter(c => c.max).sort((a, b) => b.max - a.max),
    coverage: knockCoverage(list),
  };
}

/** How much of a map was really tested, in numbers and in words. */
export function knockCoverage(cells, inKpa = true) {
  const thin = cells.filter(c => c.thin).length, high = cells.filter(c => c.y >= KNOCK.loadKpa);
  const highSec = round(high.reduce((a, c) => a + (c.sec ?? 0), 0), 1);
  const text = [
    thin ? `${thin} of the ${cells.length} cells reached had under ${KNOCK.minSec} s of knock readings and show “?”: too little to call clean.` : "",
    !inKpa ? "" : !high.length ? `Manifold pressure never reached ${KNOCK.loadKpa} kPa, where knock is likeliest, so this says nothing about full load.`
      : `At ${KNOCK.loadKpa} kPa and above, where knock is likeliest, there are ${highSec} s of readings.`,
  ].filter(Boolean).join(" ");
  return { cells: cells.length, thin, highSec: inKpa ? highSec : null, text };
}
