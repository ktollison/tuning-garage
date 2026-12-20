// Trims on the car's own MAF table. The failure that matters: a trim put on a
// table the PCM was not running, which gives a wrong g/s value that looks exact.

import { analyze } from "../../app/modules/loganalysis.mjs";
import { parseXdf } from "../../app/modules/xdf.mjs";
import { readMafTable, MAF_TRACE } from "../../app/modules/maftable.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const HZ = Array.from({ length: 85 }, (_, i) => 1500 + 125 * i), curve = h => 1.5 * (h / 1500) ** 2.7;
const FILE = HZ.map(h => Math.round(curve(h) * 128) / 128);

console.log("— finding the table —");
const xdf = (tables) => parseXdf(`<XDFFORMAT version="1.60"><XDFHEADER><deftitle>t</deftitle><BASEOFFSET offset="0" subtract="0" /></XDFHEADER>${tables.map(([title, { eq = "X/128", at = "0x100", labels = HZ, rows = 85 } = {}], i) =>
  `<XDFTABLE uniqueid="0x${i + 1}"><title>${title}</title><XDFAXIS id="y"><indexcount>${rows}</indexcount>${labels.map((v, k) => `<LABEL index="${k}" value="${v}" />`).join("")}</XDFAXIS><XDFAXIS id="z"><EMBEDDEDDATA mmedaddress="${at}" mmedelementsizebits="16" mmedrowcount="${rows}" mmedcolcount="1" /><decimalpl>3</decimalpl><MATH equation="${eq}"><VAR id="X" /></MATH></XDFAXIS></XDFTABLE>`).join("")}</XDFFORMAT>`);
const bin = Buffer.alloc(4096); FILE.forEach((v, i) => bin.writeUInt16BE(Math.round(v * 128), 0x100 + i * 2));
{
  const f = readMafTable(bin, xdf([["MAF Sensor Air Flow Vs. Output Frequency"], ["Max Airflow Error for P0101", { rows: 11, labels: HZ.slice(0, 11) }]]));
  t(f.hz?.length === 85 && f.hz[84] === 12000 && Math.abs(f.gs[10] - FILE[10]) < 0.001, "read by name and shape, with its frequencies");
  t(/no MAF airflow table/.test(readMafTable(bin, xdf([["Main VE"]])).reason), "no MAF table is said plainly");
  t(/could be the MAF table/.test(readMafTable(bin, xdf([["MAF Calibration"], ["MAF Calibration B"]])).reason), "two candidates are refused, never guessed between");
  t(/does not rise/.test(readMafTable(bin, xdf([["MAF Calibration", { at: "0x400" }]])).reason), "a definition that points at the wrong bytes is refused");
  t(/no MAF frequency axis/.test(readMafTable(bin, xdf([["MAF Calibration", { labels: [] }]])).reason), "so is a table with no frequencies");
}

// dwell: [Hz, rows, trim %], lean: [Hz, rows] in enrichment; running is the table in the PCM
const table = { hz: HZ, gs: FILE, title: "MAF", source: { file: "stock.bin", kind: "stock", rev: "v001", xdf: "d.xdf" } };
const at = (gs, h) => { const i = Math.min(83, Math.floor((h - 1500) / 125)); return gs[i] + (gs[i + 1] - gs[i]) * (h - HZ[i]) / 125; };
const log = (dwell, { running = FILE, unit = "g/s", k = 1, lean = [], source = {}, flow = true, opts = {} } = {}) => {
  const out = [`Time (s),Engine Speed (RPM),MAP (kPa),MAF Frequency (Hz),STFT (%),ECT (F),TPS (%),Fuel System #1 Status,Commanded Lambda (λ),Wideband Lambda (λ)${flow ? `,Mass Airflow (${unit})` : ""}`];
  let i = 0;
  const row = (h, trim, pe) => out.push([(i++ / 10).toFixed(1), 2000, pe ? 95 : 45, h, trim, 195, pe ? 90 : 20, pe ? "OL - Driving Conditions" : "CL - Normal", pe ? 0.85 : 1, pe ? 0.98 : 1, ...(flow ? [(at(running, h) / k).toFixed(4)] : [])].join(","));
  for (const [h, n, trim] of dwell) for (let j = 0; j < n; j++) row(h, trim, false);
  for (const [h, n] of lean) for (let j = 0; j < n; j++) row(h, 0, true);
  return analyze(out.join("\n"), { mafTable: { ...table, source: { ...table.source, ...source } }, ...opts }).mafTable;
};
const cell = (m, h) => m.cells.find(c => c.hz === h);
const near = (a, b, pct = 0.5) => Math.abs(a / b - 1) * 100 <= pct;
const i35 = HZ.indexOf(3500);

console.log("— the starting point is the table that was running —");
{
  const c = cell(log([[3500, 40, 6]]), 3500);
  t(c.status === "ok" && c.matches && near(c.suggested, FILE[i35] * 1.06), `a confirmed cell goes up by its trim (${c.file} → ${c.suggested} g/s)`);
  t(near(cell(log([[3500, 40, -6]]), 3500).suggested, FILE[i35] * 0.94), "and down for a negative trim");
  const raised = FILE.map(v => v * 1.2), m = log([[3500, 40, -18]], { running: raised }), d = cell(m, 3500);
  t(d.status === "estimate" && near(d.running, raised[i35]) && near(d.suggested, raised[i35] * 0.82), `a table 20 % above the file is seen in the log, and the trim goes on that one (${d.suggested} g/s)`);
  t(!near(d.suggested, FILE[i35] * 0.82, 10), "never on the file's value");
  t(/v001 has no \.bin here/.test(m.notes[0].text) && /3500 Hz/.test(m.notes[0].text), "and the page says why, and where");
  const lb = cell(log([[3500, 40, 6]], { unit: "lb/min", k: 453.59237 / 60 }), 3500);
  t(lb.matches && near(lb.suggested, c.suggested, 0.1), "airflow logged in lb/min gives the same answer in g/s");
  const taper = FILE.map((v, i) => v * (HZ[i] <= 3500 ? 1.2 : HZ[i] >= 4375 ? 1 : 1.2 - 0.2 * (HZ[i] - 3500) / 875));
  const s = log([[3760, 40, 0.1], [3850, 40, 0.1], [4020, 40, 0.1]], { running: taper }), i3750 = HZ.indexOf(3750);
  t(near(cell(s, 3750).running, taper[i3750], 1), `samples bunched to one side do not skew it (${cell(s, 3750).running} against ${taper[i3750].toFixed(2)} g/s)`);
}

console.log("— when there is no safe answer —");
{
  const n = log([[3500, 40, 6]], { flow: false });
  t(cell(n, 3500).suggested === undefined && cell(n, 3500).status === "unconfirmed" && n.notes[0].level === "warn", "no airflow channel: trims, but no new value");
  t(cell(log([[3500, 12, 6]]), 3500).status === "few", "too few samples: no new value");
  const w = log([[3500, 40, 6]], { running: FILE.map(v => v * 7.56) });
  t(w.reason && !w.cells.length, `a table that is nowhere near the log is refused (${w.reason})`);
  const r = log([[3500, 40, 6]], { running: FILE.map(v => v * 1.1), source: { file: "v001.bin", kind: "rev" } });
  t(r.notes[0].level === "warn" && /wrong tune/.test(r.notes[0].text), "the tune's own file not matching its log is a warning");
  t(log([[3500, 40, 6]], { source: { kind: "rev" } }).notes.length === 0, "and a match needs no comment");
  const none = analyze("Time (s),Engine Speed (RPM)\n0,800\n1,810", { mafTable: { reason: "it needs an XDF" } }).mafTable;
  t(none.reason === "it needs an XDF", "a missing file or definition is passed on as the reason");
  t(analyze("Time (s),Engine Speed (RPM)\n0,800\n1,810").mafTable === null, "nothing appears when no table was looked for");
}

console.log("— lean, and the shape of the table —");
{
  const m = log([[3500, 40, -6], [5500, 40, -6]], { lean: [[3800, 6]] });
  t(cell(m, 3500).status === "conflict" && cell(m, 5500).status === "ok", "fuel is not taken out near where enrichment ran lean");
  t(cell(log([[3500, 40, 6]], { lean: [[3500, 6]] }), 3500).status === "ok", "adding fuel there is fine");
  const s = log([[3500, 40, -18], [3625, 40, 0.1]]), u = log([[3375, 40, 0.1], [3500, 40, -18]]);
  t(!cell(s, 3500).outOfLine && cell(u, 3500).outOfLine, "a value that would dip below the cell before it is flagged");
  t(MAF_TRACE.matchPct <= 1, "the match limit stays inside the size of a real correction");
}
