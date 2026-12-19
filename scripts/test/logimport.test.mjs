// Filing a batch of logs: a date or tune the app is not sure of is never
// presented as if it were, because the next change is built on that link.

import { recordedAt, tuneOn, planImport } from "../../app/modules/logimport.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const head = s => `HP Tuners CSV Log File\r\nVersion: 1.0\r\n\r\n[Log Information]\r\nCreation Time: ${s}\r\nNotes: \r\n`;
const at = s => recordedAt(head(s));

console.log("— when it was recorded —");
t(at("7/13/2026 11:15:21 PM").date === "2026-07-13" && at("7/13/2026 11:15:21 PM").time === "23:15:21", "the US format VCM Scanner writes");
t(at("7/13/2026 12:05:00 AM").time === "00:05:00" && at("7/13/2026 12:05:00 PM").time === "12:05:00", "midnight and noon");
t(at("7/8/2026 1:00:00 PM").date === "2026-07-08", "AM/PM settles month before day");
t(at("13.07.2026 23:15:21").date === "2026-07-13" && at("08.07.2026 23:15").date === "2026-07-08", "dots are day first");
t(at("13/07/2026 23:15:21").date === "2026-07-13" && at("2026-07-13 23:15:21").date === "2026-07-13", "day first where only that fits, and ISO");
t(!at("8/7/2026 23:15:21").date && /2026-08-07 or 2026-07-08/.test(at("8/7/2026 23:15:21").problem), "a date that reads two ways is not guessed");
t(!at("1/1/1980 12:08:06 AM").date && /clock was not set/.test(at("1/1/1980 12:08:06 AM").problem), "a logger whose clock was never set");
t(at("2/31/2026 1:00 PM").problem && at("soon").problem, "a date that does not exist, or is no date");
t(recordedAt("Time,RPM\n0,800\n") === null && recordedAt("") === null, "no recording time at all");

console.log("— which tune was in the car —");
const F = [{ date: "2026-07-07", rev: "v001" }, { date: "2026-08-10", rev: "v002" }];
t(tuneOn("2026-07-20", F).rev === "v001" && tuneOn("2026-09-01", F).rev === "v002", "the last one flashed before the log");
t(tuneOn("2026-08-10", F).rev === null && /v001 or v002/.test(tuneOn("2026-08-10", F).note), "on the day of a flash, both are possible and neither is chosen");
t(tuneOn("2026-07-01", F).rev === "v000" && tuneOn("2026-07-01", F).check, "before the first flash: stock, to be checked");
t(tuneOn("2026-08-10", [...F, { date: "2026-08-10", rev: "v001" }]).rev === null, "flashed twice in a day: not chosen");
t(tuneOn("2026-09-01", [...F, { date: "2026-08-10", rev: "v001" }]).rev === "v001", "and the day after, the later of the two");
t(tuneOn("2026-09-01", [{ date: "2026-08-10", rev: "v002" }, { date: "2026-07-07", rev: "v001" }]).rev === "v002", "rows out of order");
t(tuneOn("2026-09-01", [...F, { date: "2026-08-20", rev: "stock" }]).rev === "v000", "back to stock");
t(tuneOn("2026-09-01", null).rev === null && /could not be read/.test(tuneOn("2026-09-01", null).note), "an unreadable flash log is not an empty one");
t(tuneOn("2026-09-01", []).rev === null && tuneOn("2026-09-01", [], false).rev === "v000", "no flash on record: asked, unless stock is all there is");
t(tuneOn(null, F).rev === null, "no date, no tune");

console.log("— a batch —");
const f = (name, when, x = {}) => ({ name, size: 100, modified: "2026-09-05", head: when ? head(when) : "", sha256: name + (when || ""), ...x });
const base = { flashes: F, revisions: ["v001", "v002"], today: "2026-09-10" };
const plan = (files, o = {}) => planImport(files, { ...base, ...o });
{
  const p = plan([f("Log 2.csv", "7/20/2026 2:00:00 PM"), f("Log 1.csv", "7/20/2026 9:00:00 AM"), f("Log 1.hpl")]);
  t(p.length === 2 && p[0].files.length === 2, "a .csv and .hpl of one name are one log");
  t(p[0].files[0].name === "Log 1.csv" && p[0].date === "2026-07-20" && p[0].rev === "v001" && p.every(l => l.ready && !l.check), "in the order recorded, with date and tune");
}
{
  const p = plan([f("a/x.csv", "7/20/2026 9:00:00 AM", { name: "cruise.csv", sha256: "1" }), f("", "7/20/2026 10:00:00 AM", { name: "cruise.csv", sha256: "2" })]);
  t(p.length === 2 && p[0].as === "cruise" && p[1].as === "cruise-2", "two logs of one name, from two folders, both get filed");
  t(plan([f("cruise.csv", "7/20/2026 9:00:00 AM")], { filed: [{ name: "2026-07-20_v001_cruise.csv" }] })[0].as === "cruise-2", "and neither takes the name of one already here");
}
{
  const [l] = plan([f("pull.hpl")]);
  t(l.date === "2026-09-05" && l.check && /copying can change/.test(l.dateFrom), "only the file's own date: used, and marked to check");
  const [n] = plan([f("2026-07-21_v001_hot idle.csv", "7/20/2026 9:00:00 AM")]);
  t(n.date === "2026-07-20" && n.notes.some(x => /2026-07-21/.test(x)) && n.desc === "hot-idle", "the log's own date beats its name, and says they differ");
  const [c] = plan([f("2026-07-21 cruise.csv", "1/1/1980 12:08:06 AM")]);
  t(c.date === "2026-07-21" && c.check && /clock/.test(c.notes[0]), "an unset clock falls back to the name, and says so");
  t(plan([f("x.csv", "7/20/2027 9:00:00 AM")])[0].check, "a date in the future is marked");
}
{
  const [l] = plan([f("v002 cruise.csv", "7/20/2026 9:00:00 AM")]);
  t(l.rev === "v002" && l.check && /v001 was in the car/.test(l.notes[0]), "a tune in the name that the flash log contradicts is marked");
  t(plan([f("v009 cruise.csv", "7/20/2026 9:00:00 AM")])[0].rev === "v001", "a tune that is not on file is not taken from the name");
  const d = f("cruise.csv", "8/10/2026 9:00:00 AM");
  t(!plan([d])[0].ready && plan([d])[0].as === null, "a log from the day of a flash cannot be filed until a tune is chosen");
  const [s] = plan([d], { set: { cruise: { rev: "v001", desc: "../Hot Idle!" } } });
  t(s.ready && s.rev === "v001" && s.as === "hot-idle", "and then it can");
}
{
  const p = plan([f("notes.txt"), f("empty.csv", null, { size: 0 }), f("big.csv", null, { size: 65 * 1024 * 1024 }), f("a.csv", null, { sha256: "S" }), f("b.csv", null, { sha256: "S" }), f("c.csv", null, { sha256: "T" })], { filed: [{ name: "old.csv", sha256: "T" }] });
  const why = n => p.find(l => l.files[0].name === n).files[0].skip || "";
  t(/not a log/.test(why("notes.txt")) && /empty/.test(why("empty.csv")) && /64 MB/.test(why("big.csv")), "what is not a log, empty or too large is skipped, with the reason");
  t(/same file as a\.csv/.test(why("b.csv")) && /already filed as old\.csv/.test(why("c.csv")) && p.filter(l => !l.skip).length === 1, "and so is a copy, in the batch or on file");
  const [l] = plan([f("Log 1.csv", "7/20/2026 9:00:00 AM"), f("Log 1.hpl")], { filed: [{ name: "2026-07-19_v002_wot.csv", sha256: "Log 1.csv7/20/2026 9:00:00 AM" }] });
  t(l.ready && l.date === "2026-07-19" && l.rev === "v002" && l.as === "wot" && l.files.filter(x => !x.skip).length === 1, "a .hpl whose .csv is already filed goes beside it, under its name");
}
