// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// The "Changed" line of a tune's changelog entry, drafted from the two files.
// A draft for a person to read and edit: it says what differs, never why. It
// always says what it could not name, because a list that looks complete and is
// not would be worse than a blank line.

export const DRAFT = { maxTables: 15, maxSettings: 15, maxSwitches: 15, maxRuns: 3 };

const count = (n, what) => `${n.toLocaleString("en-US")} ${what}${n === 1 ? "" : what.endsWith("ch") ? "es" : "s"}`;
const sign = v => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v)}`;
// the definition's decimals, or more when those would hide the change
const trim = (v, d = 2) => { const r = +v.toFixed(Math.min(d, 10)); return r === 0 && v !== 0 ? +v.toPrecision(2) : r; };

/** One changed table in words: how many cells, where, and by how much. */
export function describeTable(t) {
  const unit = t.units ? ` ${t.units}` : "", d = t.deltas || [];
  const run = ([from, to]) => from === to ? `${from}` : `${from}–${to}`;
  const span = r => r && `${r.axis ? "" : `${r.what} `}${r.runs.length <= DRAFT.maxRuns ? r.runs.map(run).join(", ") : `in ${r.runs.length} places from ${r.runs[0][0]} to ${r.runs.at(-1)[1]}`}${r.units ? ` ${r.units}` : ""}`;
  const where = [span(t.yRange), span(t.xRange)].filter(Boolean).join(" × ");
  let how = "";
  if (d.length === 1) how = `${trim(d[0].from, t.decimals)} → ${trim(d[0].to, t.decimals)}${unit}`;
  else if (d.length) {
    const by = d.map(c => c.to - c.from), lo = Math.min(...by), hi = Math.max(...by);
    const step = Math.max(...d.map(c => c.step)), mean = a => a.reduce((x, y) => x + y, 0) / a.length;
    const pct = d.every(c => c.from > 0) ? d.map(c => (c.to / c.from - 1) * 100) : null, avg = pct && mean(pct);
    // "the same everywhere" allows for the rounding of one step of the stored number
    if (hi - lo <= step * 1.01) how = `${sign(trim(mean(by), t.decimals))}${unit}`;
    else if (pct && Math.abs(avg) >= 0.1 && pct.every((p, i) => Math.abs(p - avg) <= Math.max(0.25, d[i].step / d[i].from * 100))) how = `about ${sign(+avg.toFixed(1))} %`;
    else how = `${sign(trim(lo, t.decimals))} to ${sign(trim(hi, t.decimals))}${unit}`;
  }
  return `${t.title}: ${[`${t.changedCells} of ${count(t.totalCells, "cell")}`, where, how].filter(Boolean).join(", ")}`;
}

/** base and file: { osId, pcm }; regions from compareRegions; diff from diffTables, or null with no definition. */
export function draftChanged({ baseFile, sameOs, base, file, regions, layoutDiffers, diff }) {
  if (!sameOs) return { text: "", reason: `this file is OS ${file.osId} and ${baseFile} is OS ${base.osId}, so their tables do not line up` };
  if (!regions || layoutDiffers) return { text: "", reason: `the segment tables of this file and ${baseFile} do not agree, so one of them may be damaged` };
  const changed = kind => regions.filter(r => kind.includes(r.kind) && r.bytesChanged), bytes = list => list.map(r => `${r.name} (${count(r.bytesChanged, "byte")})`).join(", ");
  const os = changed(["os", "outside"]), cal = changed(["cal"]), items = [];
  if (diff && !diff.error) {
    const { changed: tables, constants, switches = [] } = diff;
    items.push(...tables.slice(0, DRAFT.maxTables).map(describeTable));
    items.push(...constants.slice(0, DRAFT.maxSettings).map(c => `${c.title}: ${c.from} → ${c.to}${c.units ? ` ${c.units}` : ""}`));
    items.push(...switches.slice(0, DRAFT.maxSwitches).map(s => `${s.title}: ${s.from} → ${s.to}`));
    const more = [[diff.tablesChanged - Math.min(tables.length, DRAFT.maxTables), "table"], [constants.length - DRAFT.maxSettings, "setting"], [switches.length - DRAFT.maxSwitches, "on/off switch"]].filter(([n]) => n > 0);
    if (more.length) items.push(`and ${more.map(([n, w]) => count(n, `more ${w}`)).join(" and ")}, listed in Compare two bins`);
    if (diff.undescribed?.length) items.push(`NOT NAMED, because the definition does not cover them: ${diff.undescribed.map(u => `${count(u.bytes, "byte")} in ${u.name}`).join(", ")}`);
  } else if (cal.length) items.push(`tables not named, because there is ${diff?.error ? "no readable" : "no"} XDF for OS ${file.osId}; changed segments: ${bytes(cal)}`);
  if (os.length) items.push(`OUTSIDE THE CALIBRATION, where only an OS patch should change anything: ${bytes(os)}`);
  if (!items.length) return { text: `No calibration change against ${baseFile}.`, items };
  return { text: `Against ${baseFile}:\n${items.join(";\n")}.`, items };
}

/**
 * Text for the blank fields of a revision's existing entry. A field somebody
 * has already filled in is never touched. null when the revision has no entry.
 */
export function fillEntry(text, rev, fields) {
  const start = text.search(new RegExp(`^## ${rev}\\b`, "m"));
  if (start < 0) return null;
  const next = text.slice(start + 3).search(/^## /m), end = next < 0 ? text.length : start + 3 + next;
  let entry = text.slice(start, end);
  const filled = [], kept = [];
  for (const [label, value] of Object.entries(fields)) {
    if (!value) continue;
    const blank = new RegExp(`^(- \\*\\*${label}:\\*\\*)[ \\t]*(?=\\r?$)`, "m");
    if (blank.test(entry)) { entry = entry.replace(blank, (_, head) => `${head} ${value}`); filled.push(label); } else kept.push(label);
  }
  return { text: text.slice(0, start) + entry + text.slice(end), filled, kept };
}
