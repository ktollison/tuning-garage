// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// What the log graph draws: each channel as recorded, against time, and the
// matching channel of a second log in the same unit.
//
// Which way is lean comes from the analysis, never from a second opinion here:
// λ and EQ run in opposite directions, and a graph that disagreed with the
// figures above it would be worse than no graph. Two channels are drawn over
// each other only when both are known to be in, or convertible to, one unit.

import { analyze, parseCsv, normalizeTime, detectChannels, detectScale, isMixtureHeader, HOLD } from "./loganalysis.mjs";
import { detectUnit, convert } from "./units.mjs";

export const GRAPH = { maxChannels: 6 };

const SCALE_UNIT = { lambda: "λ", afr: "AFR", eq: "EQ" };
const LEAN_IS = { lambda: "up", afr: "up", eq: "down" };
// the roles one column stands for; trims have one per bank, so a fallback
// match by role could lay bank 2 over bank 1
const PER_BANK = new Set(["ltft", "stft"]);
const DEFAULTS = [["rpm"], ["tps"], ["widebandAfr", "commandedAfr"], ["knockRetard"]];

const median = list => list.sort((a, b) => a - b)[list.length >> 1];

function describe(header, scale) {
  const bracket = header.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);       // HP Tuners' units row, folded in
  const u = detectUnit(header);
  const name = bracket ? bracket[1] : u?.known ? header.replace(/\s*\([^)]*\)\s*$/, "") : header;
  const stated = bracket ? (u?.known ? u.unit : bracket[2].trim()) : u?.known ? u.unit : null;
  if (scale === undefined) return { name, unit: stated };
  const unit = SCALE_UNIT[scale] ?? null;
  const note = !unit ? "The log does not say whether this is λ or EQ, so up may be lean or rich."
    : stated !== unit ? `The log ${stated ? `says ${stated}` : "states no unit"}; the analysis reads it as ${unit}.` : null;
  return { name, unit, mixture: true, lean: LEAN_IS[scale] ?? null, ...(note ? { note } : {}) };
}

/**
 * Read a log for graphing. Returns { error } or an index:
 * { startSec, endSec, channels, textChannels, boundaries, eventTimes, pulls, defaults, columns }
 */
export function indexLog(text, opts = {}) {
  const raw = parseCsv(text);
  if (!raw.headers.length) return { error: "no data rows in this CSV" };
  const ti = raw.timeIdx >= 0 ? raw.timeIdx : detectChannels(raw.headers).time;
  if (ti === undefined) return { error: "this log has no time channel, so there is nothing to draw against" };
  const timeUnit = detectUnit(raw.headers[ti])?.unit;
  if (timeUnit === "ms") for (const r of raw.rows) if (typeof r[ti] === "number") r[ti] /= 1000;
  const time = normalizeTime({ ...raw, timeIdx: ti });
  const rows = time.rows.filter(r => typeof r[ti] === "number");
  const t = Float64Array.from(rows, r => r[ti]);
  if (t.length < 2 || !(t.at(-1) > t[0])) return { error: "the time channel does not advance, so there is nothing to draw against" };

  const r = analyze(text, opts);
  if (r.error) return { error: r.error };
  const scaleOf = {};
  for (const [role, s] of [["widebandAfr", r.scales?.wb], ["commandedAfr", r.scales?.cmd]])
    if (s && r.channelUnits[role]) scaleOf[r.channelUnits[role].column] = s.scale;

  const channels = [], columns = new Map();
  let textChannels = 0;
  raw.headers.forEach((header, i) => {
    if (i === ti) return;
    let numbers = 0, words = 0;
    for (const row of rows) { const v = row[i]; if (typeof v === "number") numbers++; else if (typeof v === "string" && v.trim()) words++; }
    if (words > numbers / 100) { textChannels++; return; }
    if (!numbers) { channels.push({ i, header, ...describe(header), samples: 0 }); return; }
    const v = new Float64Array(numbers), at = numbers === rows.length ? t : new Float64Array(numbers);
    let n = 0;
    rows.forEach((row, k) => { if (typeof row[i] === "number") { v[n] = row[i]; if (at !== t) at[n] = t[k]; n++; } });
    const gaps = [];
    for (let k = 1; k < n; k++) if (at[k] > at[k - 1]) gaps.push(at[k] - at[k - 1]);
    // the analysis's own rule for how long a reading may stand for the present
    const holdSec = gaps.length ? Math.max(HOLD.minSec, median(gaps) * HOLD.factor) : HOLD.unknownSec;
    const scale = isMixtureHeader(header) ? scaleOf[header] ?? detectScale(header, [...v.subarray(0, 400)]).scale : undefined;
    channels.push({ i, header, ...describe(header, scale), samples: n });
    columns.set(i, { t: at, v, holdSec: +holdSec.toFixed(3) });
  });

  const roles = {};
  for (const [role, u] of Object.entries(r.channelUnits)) {
    const c = channels.find(c => c.header === u.column && c.samples);
    if (c) roles[role] = c.i;
  }
  let defaults = [...new Set(DEFAULTS.map(any => any.map(x => roles[x]).find(i => i !== undefined)).filter(i => i !== undefined))];
  if (!defaults.length) defaults = channels.filter(c => c.samples).slice(0, 3).map(c => c.i);
  return {
    startSec: t[0], endSec: t.at(-1), channels, textChannels, columns, roles, defaults,
    boundaries: time.boundaries,
    // the event timeline's clock is this one, unless it ran on uncorrected times
    eventTimes: timeUnit !== "ms" && (raw.sparse || time.segments === 1),
    pulls: (r.pulls?.pulls || []).map(({ n, t, tEnd, rpmFrom, rpmTo }) => ({ n, t, tEnd, rpmFrom, rpmTo })),
  };
}

const plain = c => ({ t: Array.from(c.t), v: Array.from(c.v), holdSec: c.holdSec });

/** The second log's counterpart of one channel, in that channel's unit: { series, name } or { why }. */
export function counterpart(log, i, other) {
  const a = log.channels.find(c => c.i === i);
  const same = other.channels.filter(c => c.name.toLowerCase() === a.name.toLowerCase());
  const role = Object.keys(log.roles).find(r => log.roles[r] === i && !PER_BANK.has(r));
  const b = same.find(c => c.samples) ?? other.channels.find(c => role !== undefined && c.i === other.roles[role] && c.samples);
  if (!b) return { why: same.length ? "the other log has this channel, but it recorded nothing" : "the other log does not have this channel" };
  const name = b.name === a.name ? {} : { name: b.name };
  const series = plain(other.columns.get(b.i));
  const no = why => ({ why, ...name });

  if (a.mixture || b.mixture) {
    if (!a.unit || !b.unit) return no("one of the logs does not say whether this is λ or EQ; they run in opposite directions, so drawing one over the other could show lean as rich");
    if (a.unit === b.unit) return { series, ...name };
    if (a.unit === "AFR" || b.unit === "AFR") return no(`this log is in ${a.unit} and the other in ${b.unit}, which needs a stoich neither log states`);
    const keep = series.v.map((v, k) => [series.t[k], v]).filter(([, v]) => v > 0);     // λ = 1 ÷ EQ, both ways
    return { series: { ...series, t: keep.map(x => x[0]), v: keep.map(x => 1 / x[1]) }, from: b.unit, ...name };
  }
  if (a.unit === b.unit) return { series, ...name };
  if (!a.unit || !b.unit) return no("one of the logs states no unit for it, so the two cannot be compared");
  try { return { series: { ...series, v: series.v.map(v => convert(v, b.unit, a.unit)) }, from: b.unit, ...name }; }
  catch { return no(`this log is in ${a.unit} and the other in ${b.unit}`); }
}

/** The answer to one request: what the log holds, and the series for the channels asked for. */
export function graphData(log, want = null, other = null) {
  const known = new Set(log.columns.keys());
  const ids = [...new Set(want ?? log.defaults)].filter(i => known.has(i)).slice(0, GRAPH.maxChannels);
  const about = l => ({ startSec: l.startSec, endSec: l.endSec, pulls: l.pulls });
  return {
    ...about(log), boundaries: log.boundaries, eventTimes: log.eventTimes, textChannels: log.textChannels, maxChannels: GRAPH.maxChannels,
    channels: log.channels.map(({ header, ...c }) => c),
    other: other ? about(other) : null,
    series: ids.map(i => {
      const b = other ? counterpart(log, i, other) : null;
      return { i, a: plain(log.columns.get(i)), b: b?.series ?? null, ...(b?.why ? { why: b.why } : {}), ...(b?.name ? { otherName: b.name } : {}), ...(b?.from ? { convertedFrom: b.from } : {}) };
    }),
  };
}
