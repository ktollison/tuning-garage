// The "Changed" line drafted from two bins. What matters most is what it must
// not do: look complete when it is not, or touch words a person wrote.

import { parseXdf, diffTables } from "../../app/modules/xdf.mjs";
import { draftChanged, fillEntry, DRAFT } from "../../app/modules/changedraft.mjs";
import { binCompareReport } from "../../app/modules/report.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const labels = (id, v, unit) => `<XDFAXIS id="${id}"><indexcount>${v.length}</indexcount><units>${unit}</units>${v.map((x, i) => `<LABEL index="${i}" value="${x}" />`).join("")}</XDFAXIS>`;
const table = (title, at, rows, cols, eq, axes = "", z = "") => `<XDFTABLE uniqueid="${at}"><title>${title}</title>${axes}<XDFAXIS id="z"><EMBEDDEDDATA mmedaddress="${at}" mmedelementsizebits="16" mmedrowcount="${rows}" mmedcolcount="${cols}" />${z}<MATH equation="${eq}"><VAR id="X" /></MATH></XDFAXIS></XDFTABLE>`;
const setting = (title, at, eq, unit) => `<XDFCONSTANT uniqueid="${at}"><title>${title}</title><EMBEDDEDDATA mmedaddress="${at}" mmedelementsizebits="16" /><units>${unit}</units><MATH equation="${eq}"><VAR id="X" /></MATH></XDFCONSTANT>`;
const flag = (title, at, mask) => `<XDFFLAG uniqueid="${at}"><title>${title}</title><EMBEDDEDDATA mmedaddress="${at}" mmedelementsizebits="8" /><mask>${mask}</mask></XDFFLAG>`;
const HZ = Array.from({ length: 10 }, (_, i) => 3000 + 125 * i), RPM = [800, 1200, 1600, 2000], KPA = [20, 40, 60];
const xdf = parseXdf(`<XDFFORMAT version="1.60"><XDFHEADER><BASEOFFSET offset="0" subtract="0" /></XDFHEADER>
${table("MAF Airflow", "0x100", 10, 1, "X/128", labels("x", ["0.00"], "g/s") + labels("y", HZ, "Hz"), "<decimalpl>3</decimalpl>")}
${table("Spark High Octane", "0x200", 3, 4, "X/10", labels("x", RPM, "RPM") + labels("y", KPA, "kPa"), "<units>deg</units><decimalpl>1</decimalpl>")}
${setting("PE Enable MAP", "0x300", "X/10", "kPa")}${setting("Broken", "0x310", "1/(X-5)", "x")}${flag("LTFT Enable", "0x320", "0x01")}</XDFFORMAT>`);
const REGIONS = [{ name: "EngineCal", start: 0x80, length: 0x400, skip: 2 }, { name: "Fuel", start: 0x600, length: 0x100, skip: 2 }];
const A = Buffer.alloc(0x800);
HZ.forEach((_, i) => A.writeUInt16BE(1200 + 150 * i, 0x100 + i * 2));
for (let i = 0; i < 12; i++) A.writeUInt16BE(200 + i * 10, 0x200 + i * 2);
A.writeUInt16BE(800, 0x300); A.writeUInt16BE(9, 0x310); A[0x320] = 0x01;
const draft = (edit, over = {}) => {
  const B = Buffer.from(A); edit(B);
  const diff = diffTables(A, B, xdf, { regions: REGIONS });
  const regions = REGIONS.map(r => ({ name: r.name, kind: "cal", bytesChanged: [...B.subarray(r.start, r.start + r.length)].filter((v, i) => v !== A[r.start + i]).length }));
  return { diff, ...draftChanged({ baseFile: "stock.bin", sameOs: true, base: { osId: 1 }, file: { osId: 1 }, regions: [...regions, ...(over.extra || [])], diff, ...over }) };
};
const w = (b, at, f) => b.writeUInt16BE(f(b.readUInt16BE(at)), at);

console.log("— what changed, where, by how much —");
{
  const maf = draft(b => { for (const i of [2, 3, 4]) w(b, 0x100 + i * 2, v => Math.round(v * 1.06)); });
  t(/MAF Airflow: 3 of 10 cells, 3250–3500 Hz, about \+6 %/.test(maf.text), `the same percentage everywhere is given as one (${maf.items[0]})`);
  const up = draft(b => { for (const i of [1, 2, 5, 6]) w(b, 0x200 + i * 2, v => v + 20); });
  t(/Spark High Octane: 4 of 12 cells, 20–40 kPa × 1200–1600 RPM, \+2 deg/.test(up.text), `the same amount everywhere too (${up.items[0]})`);
  const mix = draft(b => { w(b, 0x200, v => v - 15); w(b, 0x202, v => v + 30); });
  t(/−1\.5 to \+3 deg/.test(mix.text), "anything else is a range with its signs");
  const two = draft(b => { for (const i of [0, 1, 2, 8]) w(b, 0x100 + i * 2, v => v + 50); });
  t(/4 of 10 cells, 3000–3250, 4000 Hz/.test(two.text), "two separate edits are not joined into one stretch");
  t(/5 of 10 cells, in 5 places from 3000 to 4000 Hz/.test(draft(b => { for (const i of [0, 2, 4, 6, 8]) w(b, 0x100 + i * 2, v => v + 50); }).text), "and scattered ones are called that");
  t(/MAF Airflow: 1 of 10 cells, 3000 Hz, 9\.375 → 10\.156 g\/s/.test(draft(b => w(b, 0x100, () => 1300)).text), "one cell is before → after, with the unit of its column");
}

console.log("— nothing left out quietly —");
{
  const s = draft(b => w(b, 0x300, () => 650));
  t(/PE Enable MAP: 80 → 65 kPa/.test(s.text), "a single-value setting is listed");
  t(/Broken: 9 → 5 raw/.test(draft(b => w(b, 0x310, () => 5)).text), "even when its formula gives no value");
  const off = draft(b => { b[0x320] = 0; });
  t(/LTFT Enable: on → off/.test(off.text) && !/NOT NAMED/.test(off.text), "an on/off switch is listed by name");
  const bit = draft(b => { b[0x320] = 0x81; });
  t(!/LTFT Enable/.test(bit.text) && /NOT NAMED.*1 byte in EngineCal/.test(bit.text), "another bit of its byte is not the switch, and is not hidden");
  const wide = parseXdf('<XDFFORMAT><XDFHEADER><BASEOFFSET offset="0" subtract="0" /></XDFHEADER><XDFFLAG uniqueid="0x1"><title>Wide</title><EMBEDDEDDATA mmedaddress="0x320" mmedelementsizebits="16" /><mask>0x0180</mask></XDFFLAG></XDFFORMAT>');
  const W1 = Buffer.from(A), W2 = Buffer.from(A); W1.writeUInt16BE(0x0180, 0x320); W2.writeUInt16BE(0x0102, 0x320);
  const wd = diffTables(W1, W2, wide, { regions: REGIONS });
  t(wd.switches[0]?.from === "on" && wd.switches[0]?.to === "partly on (0x100)" && wd.undescribed[0]?.bytes === 1, "a two-byte switch reads its mask high byte first");
  const fine = parseXdf(`<XDFFORMAT><XDFHEADER><BASEOFFSET offset="0" subtract="0" /></XDFHEADER>${table("Fine", "0x100", 2, 1, "X*0.0001")}</XDFFORMAT>`);
  const B = Buffer.from(A); w(B, 0x100, v => v + 1);
  const d = diffTables(A, B, fine);
  t(d.tablesChanged === 1 && d.changed[0].examples[0].from !== d.changed[0].examples[0].to, `an edit smaller than the shown decimals still counts (${d.changed[0]?.examples[0].from} → ${d.changed[0]?.examples[0].to})`);
  const n = draft(b => { b[0x400] = 1; b[0x402] = 1; b[0x650] = 1; });
  t(/NOT NAMED.*2 bytes in EngineCal, 1 byte in Fuel/.test(n.text), "bytes the definition does not cover are counted by segment");
  t(draft(b => { b[0x80] = 9; b[0x81] = 9; }).diff.undescribed.length === 0, "a segment's own checksum is not one of them");
  const os = draft(() => {}, { extra: [{ name: "OS segment 2", kind: "os", bytesChanged: 4 }] });
  t(/OUTSIDE THE CALIBRATION.*OS segment 2 \(4 bytes\)/.test(os.text), "a change outside the calibration stands out");
  const many = draftChanged({ baseFile: "s", sameOs: true, base: {}, file: {}, regions: [], diff: { tablesChanged: 20, changed: Array.from({ length: 20 }, (_, i) => ({ title: `T${i}`, changedCells: 1, totalCells: 2 })), constants: [], undescribed: [] } });
  t(many.items.length === DRAFT.maxTables + 1 && /and 5 more tables/.test(many.text), "a long list is cut, and says by how many");
  const sw = draftChanged({ baseFile: "s", sameOs: true, base: {}, file: {}, regions: [], diff: { tablesChanged: 0, changed: [], constants: [], switches: Array.from({ length: 18 }, (_, i) => ({ title: `S${i}`, from: "on", to: "off" })), undescribed: [] } });
  t(/and 3 more on\/off switches/.test(sw.text), "so is a long list of switches");
  const rep = binCompareReport({ a: { file: "a", size: 1, sha256: "a".repeat(64) }, b: { file: "b", size: 1, sha256: "b".repeat(64) }, totalBytesChanged: 4, tableDiff: { xdf: "d", ...s.diff, switches: off.diff.switches, undescribed: [{ name: "Fuel", bytes: 3 }] } });
  t(/Settings changed[\s\S]*PE Enable MAP[\s\S]*LTFT Enable[^\n]*on[^\n]*off[^\n]*switch[\s\S]*3 bytes in Fuel/.test(rep), "the saved compare carries settings, switches and unnamed bytes");
}

console.log("— when there is nothing to compare with —");
{
  t(draft(() => {}).text === "No calibration change against stock.bin.", "the same calibration says so");
  const os = draftChanged({ baseFile: "stock.bin", sameOs: false, base: { osId: 1 }, file: { osId: 2 } });
  t(!os.text && /OS 2 .* OS 1/.test(os.reason), "another OS gives a reason, not a draft");
  t(/no XDF for OS 1; changed segments: EngineCal \(1 byte\)/.test(draft(b => { b[0x300] = 9; }, { diff: null }).text), "with no definition, the segments are named");
  t(!draft(() => {}, { layoutDiffers: true }).text, "a damaged segment table gives no draft");
}

console.log("— an entry that already exists —");
{
  const log = "# Log\n\n```\n## vNNN — date\n- **Changed:** table(s)\n```\n\n---\n\n## v002 — x\n- **Changed:** mine\n- **Why:** \n\n## v001 — y\n- **Base:** stock\n- **Changed:** \n- **Why:** \n- **Result:** (pending)\n";
  const r = fillEntry(log, "v001", { Base: "v009", Changed: "MAF +6 % $& $1", Why: "" });
  t(r.filled.join() === "Changed" && r.kept.join() === "Base", "only the blank line is filled; the written one is kept");
  t(r.text.includes("- **Changed:** MAF +6 % $& $1\n- **Why:** \n- **Result:** (pending)") && r.text.includes("## v002 — x\n- **Changed:** mine\n- **Why:** \n"), "exactly as given, and no other entry is touched");
  t(fillEntry(log, "v003", { Changed: "x" }) === null, "a revision with no entry is reported");
  t(fillEntry(log.replace(/\n/g, "\r\n"), "v001", { Changed: "x" }).text.includes("- **Changed:** x\r\n"), "Windows line endings survive");
}
