// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// A log traced onto the car's own MAF table, cell by cell, with the suggested
// new value in g/s. Read-only.
//
// A trim corrects the table the PCM was RUNNING, which need not be the one in
// the file: a revision kept only as .hpt leaves just the stock read to look at.
// A trim multiplied onto the wrong table gives a wrong value that looks exact.
// So every cell is first checked against the airflow the PCM logged, and where
// they differ the starting point is taken from the log, never from the file.

import { readTable } from "./xdf.mjs";

export const MAF_TRACE = {
  matchPct: 1,          // logged airflow this close to the file's table confirms the cell
  steadyHz: 25,         // the two channels are logged at different moments, so airflow is compared on steady rows only
  minSteady: 10,        // steady rows before a cell's airflow is judged
  maxRatio: 2,          // further apart than this is another table or another unit, not a tune change
  minCells: 20,         // a MAF table is one long column; anything shorter is something else
};

const median = a => { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** The MAF airflow table of a bin, read through its XDF: { hz, gs, title } or { reason }. */
export function readMafTable(buf, xdf) {
  const named = xdf.tables.filter(t => /\bmaf\b|mass\s*air\s*flow/i.test(t.title) && Math.min(t.rows || 1, t.cols || 1) === 1 && Math.max(t.rows || 1, t.cols || 1) >= MAF_TRACE.minCells);
  const found = [], why = [];
  for (const t of named) {
    const r = readTable(buf, t);
    if (r.error) { why.push(`“${t.title}”: ${r.error}`); continue; }
    const hz = ((t.rows || 1) > 1 ? r.yLabels : r.xLabels)?.map(Number), gs = r.values.flat();
    if (!hz || hz.length !== gs.length || !hz.every((v, i) => Number.isFinite(v) && (i === 0 || v > hz[i - 1])) || hz.at(-1) < 5000 || hz.at(-1) > 20000) { why.push(`“${t.title}” has no MAF frequency axis`); continue; }
    if (!gs.every((v, i) => Number.isFinite(v) && v > 0 && (i === 0 || v >= gs[i - 1]))) { why.push(`“${t.title}” does not rise with frequency, so the definition may not fit this file`); continue; }
    found.push({ title: t.title, hz, gs });
  }
  if (found.length === 1) return found[0];
  return { reason: found.length ? `the definition has ${found.length} tables that could be the MAF table (${found.map(f => `“${f.title}”`).join(", ")})`
    : why.length ? why.join("; ") : "the definition has no MAF airflow table" };
}

/**
 * rows: every row of the log; kept: the rows usable for trims, { row, total };
 * hzAt / gsAt: read one row's MAF frequency (Hz) and airflow (g/s), or null;
 * leanHz: MAF frequencies where enrichment measured lean; leanSpanHz is the width
 * of the trim bins, so a range blocked there is never offered here.
 */
export function traceMaf({ table, rows, kept, hzAt, gsAt, leanHz = [], minSamples, conflictPct, conflictRows, leanSpanHz = 500 }) {
  const { hz, gs } = table, last = hz.length - 1;
  // the cell whose breakpoint is nearest; null off either end of the table
  const cellAt = h => {
    if (h === null || h < hz[0] || h > hz[last]) return null;
    let i = 0; while (i < last && hz[i + 1] <= h) i++;
    return i < last && h - hz[i] > hz[i + 1] - h ? i + 1 : i;
  };
  const fileAt = h => { let i = 0; while (i < last - 1 && hz[i + 1] <= h) i++; return gs[i] + (gs[i + 1] - gs[i]) * (h - hz[i]) / (hz[i + 1] - hz[i]); };

  const ratios = hz.map(() => []);
  if (gsAt) for (let i = 2; i < rows.length - 2; i++) {
    const near = [-2, -1, 0, 1, 2].map(k => hzAt(rows[i + k])), h = near[2], c = cellAt(h), a = gsAt(rows[i]);
    if (c === null || a === null || a <= 0 || near.includes(null) || Math.max(...near) - Math.min(...near) > MAF_TRACE.steadyHz) continue;
    ratios[c].push([h, a / fileAt(h)]);
  }
  // one point per cell: where its samples sat, and how far the PCM's table is from the file's there
  const points = ratios.map(list => list.length < MAF_TRACE.minSteady ? null : { h: median(list.map(x => x[0])), r: median(list.map(x => x[1])) });
  const near1 = r => Math.abs(r - 1) * 100 <= MAF_TRACE.matchPct;
  // Samples bunched to one side of a breakpoint skew it where the two tables are
  // converging, so a cell that differs is read off the line to its neighbor.
  const ratioOf = i => {
    const p = points[i]; if (!p) return null;
    const q = near1(p.r) || p.h === hz[i] ? null : points[p.h < hz[i] ? i + 1 : i - 1];
    return q ? p.r + (q.r - p.r) * (hz[i] - p.h) / (q.h - p.h) : p.r;
  };
  const trims = hz.map(() => ({ n: 0, sum: 0 }));
  let outside = 0;
  for (const k of kept) { const h = hzAt(k.row), c = cellAt(h); if (c === null) { if (h !== null) outside++; continue; } trims[c].n++; trims[c].sum += k.total; }

  const cells = hz.map((f, i) => {
    const { n, sum } = trims[i], steady = ratios[i].length, ratio = ratioOf(i), matches = points[i] ? near1(points[i].r) : null;
    return { i, hz: f, n, steady, file: gs[i], ratio: ratio === null ? null : +ratio.toFixed(4), matches,
      running: ratio === null ? null : matches ? gs[i] : +(gs[i] * ratio).toFixed(2), trim: n ? +(sum / n).toFixed(2) : null };
  });
  const judged = cells.filter(c => c.ratio !== null), matched = judged.filter(c => c.matches), differs = judged.filter(c => !c.matches);
  const far = judged.filter(c => c.ratio > MAF_TRACE.maxRatio || c.ratio < 1 / MAF_TRACE.maxRatio);
  const base = { matched: matched.length, differs: differs.length, outside, differRanges: ranges(judged) };
  if (far.length) return { ...base, cells: [], reason: `the airflow the PCM logged is ${far[0].ratio.toFixed(2)} times this table at ${far[0].hz} Hz, so it is not the same table or not in g/s` };

  for (const c of cells) {
    if (!c.n) continue;
    if (c.n < minSamples) { c.status = "few"; continue; }
    if (c.running === null) { c.status = "unconfirmed"; continue; }
    c.suggested = +(c.running * (1 + c.trim / 100)).toFixed(2);
    c.status = c.matches ? "ok" : "estimate";
    c.lean = leanHz.filter(h => Math.abs(h - c.hz) <= leanSpanHz).length;
    if (c.trim <= -conflictPct && c.lean >= conflictRows) c.status = "conflict";
  }
  // a MAF table has to rise all the way up; a correction to one cell alone can break that
  const value = c => c && (c.status === "ok" || c.status === "estimate" ? c.suggested : c.running);
  for (const c of cells) {
    if (c.status !== "ok" && c.status !== "estimate") continue;
    const lo = value(cells[c.i - 1]), hi = value(cells[c.i + 1]);
    c.outOfLine = (lo != null && c.suggested <= lo) || (hi != null && c.suggested >= hi);
  }
  return { ...base, cells: cells.filter(c => c.n) };
}

// The cells that differ as "3000–4250", so a message names places and not a
// list. Only a cell that was checked and matched ends a range.
function ranges(judged) {
  const out = [];
  let open = null;
  for (const c of judged) { if (c.matches) open = null; else if (open) open.to = c.hz; else out.push(open = { from: c.hz, to: c.hz }); }
  return out.map(r => r.from === r.to ? `${r.from}` : `${r.from}–${r.to}`);
}

/** What the comparison with the log means, in words. source: { file, kind: "rev"|"stock", rev }. */
export function traceNotes(t, source) {
  const judged = t.matched + t.differs, where = `${t.differRanges.join(", ")} Hz`;
  if (!judged) return [{ level: "warn", text: "The log has no steady MAF airflow to check the table against, so there are trims here but no new values. Log “Mass Airflow” next to the MAF frequency." }];
  if (source.kind === "stock") {
    const why = source.rev ? `${source.rev} has no .bin here` : "The log's name gives no tune", tune = source.rev || "the PCM's table";
    return [{ level: "note", text: `${why}, so this is the stock table. ${t.differs
      ? `The airflow the PCM logged shows ${tune} differs from stock at ${where}. There, “In the PCM” is worked out from the log (≈).`
      : `It matches the airflow the PCM logged in all ${judged} cells that could be checked.`}` }];
  }
  return t.differs ? [{ level: "warn", text: `The airflow the PCM logged does not match ${source.file} at ${where}. Either the log is filed under the wrong tune or the PCM holds another one. Find out which before you change anything.` }] : [];
}
