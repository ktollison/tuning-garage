// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Filing a batch of logs: when each was recorded, and which tune was in the car.
//
// A log tied to the wrong tune is worse than one tied to none, because the next
// change is built on it. So every proposal says where it came from, a weak one
// asks to be checked, and where two tunes are possible none is chosen.

export const MAX_LOG_BYTES = 64 * 1024 * 1024;      // what one upload may hold
const FIRST_YEAR = 2010;                            // earlier means the logger's clock was never set
const pad = n => String(n).padStart(2, "0");
const day = (y, m, d) => { const x = new Date(Date.UTC(y, m - 1, d)); return x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null; };
const slug = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36).replace(/-+$/, "");

/**
 * The recording time HP Tuners writes at the top of its CSV, in the computer's
 * own format: { date, time } or { problem }, or null when there is none.
 */
export function recordedAt(head) {
  const line = String(head || "").match(/^Creation Time:[ \t]*(.+?)[ \t]*$/mi)?.[1];
  if (!line) return null;
  const clock = line.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP])?\.?M?/i);
  const h = clock ? (clock[4] ? Number(clock[1]) % 12 + (/p/i.test(clock[4]) ? 12 : 0) : Number(clock[1])) : 0;
  const time = clock ? `${pad(h)}:${clock[2]}:${clock[3] || "00"}` : null;
  const iso = line.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/), other = line.match(/^(\d{1,2})([-/.])(\d{1,2})[-/.](\d{4})/);
  let dates = [], year;
  if (iso) { year = +iso[1]; dates = [day(year, +iso[2], +iso[3])]; }
  else if (other) {
    const a = +other[1], b = +other[3]; year = +other[4];
    const us = day(year, a, b), eu = day(year, b, a);
    // AM/PM is the US format and a dot the European one; otherwise both stand
    dates = clock?.[4] ? [us] : other[2] === "." ? [eu] : [us, eu];
  }
  dates = [...new Set(dates.filter(Boolean))];
  if (!dates.length) return { problem: `its recording time, “${line}”, cannot be read as a date` };
  if (year < FIRST_YEAR) return { problem: `the logger's clock was not set (it says ${line})` };
  if (dates.length > 1) return { problem: `“${line}” could be ${dates.join(" or ")}` };
  return { date: dates[0], time };
}

const NAME_DATE = /(?<!\d)(20\d\d)[-_.]?(\d\d)[-_.]?(\d\d)(?!\d)/;
const NAME_REV = /(?:^|[^a-z0-9])(v\d{3})(?![a-z0-9])/i;
const split = name => { const m = String(name).match(/^(.*?)(\.[^.]*)?$/s); return { stem: m[1], ext: (m[2] || "").toLowerCase() }; };
const dateIn = stem => { const m = stem.match(NAME_DATE); return m ? day(+m[1], +m[2], +m[3]) : null; };
const conditions = stem => {
  const s = slug(stem.replace(NAME_DATE, " ").replace(NAME_REV, " ").replace(/(?<!\d)\d{1,2}[-_.:]\d{2}([-_.:]\d{2})?(?!\d)/g, " "));
  return /[a-z]/.test(s) ? s : "log";
};

/**
 * Which tune was in the car on a date. flashes: [{ date, rev }] in the order
 * they were recorded, or null when the flash log could not be read.
 */
export function tuneOn(date, flashes, hasRevisions = true) {
  if (flashes === null) return { rev: null, note: "the flash log could not be read, so choose the tune" };
  const all = flashes.map(f => ({ date: f.date, rev: f.rev === "stock" ? "v000" : f.rev }));
  if (!all.length) return hasRevisions ? { rev: null, note: "no flash is recorded for this car, so choose the tune" } : { rev: "v000", note: "stock: no other tune is on file" };
  if (!date) return { rev: null, note: "needs a date first" };
  const before = all.filter(f => f.date < date).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0).at(-1);
  const that = all.filter(f => f.date === date);
  const possible = [...new Set([before?.rev ?? "v000", ...that.map(f => f.rev)])];
  if (possible.length > 1) return { rev: null, note: `${that.map(f => f.rev).join(" and ")} ${that.length > 1 ? "were" : "was"} flashed that day, so choose which tune this log ran on: ${possible.join(" or ")}` };
  if (!before) return that.length ? { rev: possible[0], note: `flashed ${date}` } : { rev: "v000", check: true, note: "stock: recorded before the first flash on file" };
  return { rev: before.rev, note: `flashed ${before.date}` };
}

/**
 * Propose how to file a batch.
 * files: [{ name, size, modified (YYYY-MM-DD), head, sha256 }]; a .hpl and a
 * .csv of one name are one log. filed: [{ name, sha256? }] already in the folder.
 * set: { key: { date, rev, desc } }, what the person has decided.
 */
export function planImport(files, { flashes = [], revisions = [], filed = [], set = {}, today }) {
  const logs = new Map(), seen = new Map();
  files.forEach((f, i) => {
    const { stem, ext } = split(f.name), key = stem.toLowerCase();
    const same = filed.find(x => x.sha256 && x.sha256 === f.sha256)?.name;
    const skip = ext !== ".csv" && ext !== ".hpl" ? "not a log: expected .csv or .hpl"
      : !f.size ? "the file is empty" : f.size > MAX_LOG_BYTES ? `larger than ${MAX_LOG_BYTES / 1024 / 1024} MB, the most the app takes`
      : same ? `already filed as ${same}` : seen.has(f.sha256) ? `the same file as ${seen.get(f.sha256)}` : null;
    if (!skip && f.sha256) seen.set(f.sha256, f.name);
    // two files of one name and kind, from two folders, are two logs
    let k = key; for (let n = 2; logs.get(k)?.files.some(x => x.ext === ext); n++) k = `${key} (${n})`;
    if (!logs.has(k)) logs.set(k, { key: k, stem, files: [] });
    logs.get(k).files.push({ i, name: f.name, ext, skip, same });
  });

  const out = [...logs.values()].map(l => {
    const mine = set[l.key] || {}, read = l.files.map(x => recordedAt(files[x.i].head)).find(Boolean) ?? null;
    // the other half of a log already filed goes beside it, under the same name
    const twin = l.files.map(x => x.same?.match(/^(\d{4}-\d{2}-\d{2})_(v\d{3})_(.+)\.[^.]+$/)).find(Boolean);
    const named = dateIn(l.stem), modified = l.files.map(x => files[x.i].modified).filter(Boolean).sort()[0] ?? null;
    const notes = []; let check = false;

    let date, from;
    if (mine.date) [date, from] = [mine.date, "set by you"];
    else if (twin) [date, from] = [twin[1], "as the file already here"];
    else if (read?.date) [date, from] = [read.date, `recorded ${read.time ? read.time.slice(0, 5) + ", " : ""}from the log`];
    else if (named) [date, from] = [named, "from the file name"];
    else { [date, from] = [modified, modified ? "the file's own date, which copying can change" : "not known"]; check = true; }
    if (read?.problem && !mine.date && !twin) { notes.push(read.problem); check = true; }
    if (read?.date && named && named !== read.date && !mine.date && !twin) notes.push(`the file name says ${named}`);
    if (date && today && date > today) { notes.push(`${date} is in the future`); check = true; }

    const flashed = tuneOn(date, flashes, revisions.length > 0), stated = l.stem.match(NAME_REV)?.[1].toLowerCase();
    let rev, why;
    if (mine.rev) [rev, why] = [mine.rev, "set by you"];
    else if (twin) [rev, why] = [twin[2], "as the file already here"];
    else if (stated && (stated === "v000" || revisions.includes(stated))) {
      [rev, why] = [stated, "from the file name"];
      if (flashed.rev && flashed.rev !== stated) { notes.push(`the flash log says ${flashed.rev} was in the car`); check = true; }
    } else { [rev, why] = [flashed.rev, flashed.note]; if (flashed.check) check = true; }

    const desc = mine.desc !== undefined ? slug(mine.desc) || "log" : twin ? twin[3] : conditions(l.stem);
    return { ...l, date, dateFrom: from, time: read?.time ?? null, rev, revFrom: why, desc, notes, check, twin: !!twin };
  });

  // names: unique against the folder and each other, in the order recorded
  out.sort((a, b) => (a.date || "9") < (b.date || "9") ? -1 : (a.date || "9") > (b.date || "9") ? 1 : (a.time || "") < (b.time || "") ? -1 : (a.time || "") > (b.time || "") ? 1 : a.key < b.key ? -1 : 1);
  const taken = new Set(filed.map(f => f.name.toLowerCase()));
  return out.map(({ stem, twin, ...l }) => {
    const todo = l.files.filter(f => !f.skip), ready = !!(l.date && l.rev && todo.length);
    let part = l.desc;
    if (ready) {
      const name = p => `${l.date}_${l.rev}_${p}`;
      for (let n = 2; todo.some(f => taken.has(name(part) + f.ext)); n++) part = `${l.desc}-${n}`;
      for (const f of todo) taken.add(name(part) + f.ext);
    }
    return { ...l, files: l.files.map(({ same, ...f }) => f), skip: !todo.length, ready, as: ready ? part : null };
  });
}
