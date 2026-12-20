// Does a revision still match stock, segment by segment? "Matches" has to mean
// every byte, and no answer is better than one against the wrong file.

import { analyze } from "../../app/modules/gm-gen3.mjs";
import { compareRegions, stockMatch } from "../../app/modules/stockmatch.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const SEG = 0x8000, STEP = 0x2000;       // seven segments, filler up to 0x20000
function bin(edit = () => {}, { os = 12212156, at = SEG, size = 512 * 1024 } = {}) {
  const b = Buffer.alloc(size, 0);
  b[0x503] = 1; b.writeUInt32BE(os, 0x504); b[0x20000] = 0x4e; b[0x20001] = 0x56;
  b[0x4088] = 0xa5; b[0x4089] = 0xa0; b.write("TESTVIN1234567890", 0x4021, "ascii");
  for (let s = 0; s < 7; s++) { const a = at + s * STEP; b.writeUInt32BE(a, 0x514 + s * 8); b.writeUInt32BE(a + STEP - 1, 0x518 + s * 8); b.writeUInt32BE(9000 + s, a + 4); }
  edit(b);
  const sum = (o, ranges) => { let n = 0; for (const [f, e] of ranges) for (let i = f; i < e; i += 2) n += b.readUInt16BE(i); b.writeUInt16BE((65536 - (n & 0xffff)) & 0xffff, o); };
  for (let s = 0; s < 7; s++) sum(at + s * STEP, [[at + s * STEP + 2, at + (s + 1) * STEP]]);
  sum(0x500, [[0, 0x4ff], [0x502, 0x3fff], [0x20000, 0x20000 + (size > 524288 ? 0xdfffe : 0x5fffe) - 1]]);
  return b;
}
const stock = (b, file = "stock_a.bin") => ({ file, buf: b, an: analyze(b) });
const base = bin(), S = [stock(base)], match = (b, s = S) => stockMatch(b, analyze(b), s);
const bytes = (r, name) => r.regions.find(g => g.name === name)?.bytesChanged;

console.log("— what matches —");
{
  t(S[0].an.checksumSummary === "all checksums OK", "the fixture is a valid read");
  const same = match(bin());
  t(same.status === "stock" && /Byte for byte/.test(same.text) && same.regions.every(g => !g.bytesChanged), "an untouched copy is stock");
  const tuned = match(bin(b => { b[SEG + 0x100] = 5; }));
  t(tuned.status === "changed" && /EngineCal/.test(tuned.text) && /other 6 calibration segments match/.test(tuned.text), tuned.text);
  t(bytes(tuned, "EngineCal") > 1 && bytes(tuned, "TransCal") === 0 && !tuned.warnings.length, "only that segment counts, its checksum included");
  const vin = match(bin(b => { b[0x4021] ^= 1; }));
  t(vin.status === "stock" && /same tune as stock/.test(vin.text), "another VIN alone is still the stock tune");
}

console.log("— what must not pass as a match —");
{
  const os = match(bin(b => { b[0x30000] = 9; }));
  t(os.status === "osOnly" && /do not/.test(os.text) && /OS segment 2/.test(os.warnings[0]), "changed OS code is a warning");
  for (const [at, where] of [[0x1f000, "between the segments and the OS"], [0x7ffff, "in the last byte"]]) {
    const r = match(bin(b => { b[at] = 9; }));
    t(bytes(r, "Outside any region") === 1 && r.status !== "stock" && r.warnings.length === 1, `a change ${where} is seen`);
  }
  const both = match(bin(b => { b[SEG + 0x100] = 5; b[0x30000] = 9; }));
  t(both.status === "changed" && both.warnings.length === 1, "a real tune does not hide it");
}

console.log("— which stock read —");
{
  const other = match(bin(() => {}, { os: 777 }));
  t(other.status === "otherOs" && !other.regions && /777/.test(other.text), "another OS is not compared");
  t(match(bin(() => {}, { size: 1024 * 1024 })).status === "otherOs", "nor another PCM size");
  const moved = match(bin(() => {}, { at: SEG + 0x200 }));
  t(moved.status === "unknown" && !moved.regions, "nor segments that sit elsewhere");
  const broken = bin(); broken.writeUInt32BE(0xff000000, 0x514);
  t(match(broken).status === "unknown", "nor a damaged segment table");
  t(match(base, []).status === "none" && match(base, [{ file: "x.bin", buf: Buffer.alloc(4), an: null }]).status === "none", "no readable stock means no answer");
  const bad = Buffer.from(base); bad[SEG + 0x200] ^= 1;
  const pick = match(base, [stock(bin(() => {}, { os: 777 }), "1.bin"), stock(bad, "2.bin"), stock(base, "3.bin"), stock(base, "4.bin")]);
  t(pick.file === "3.bin", `the oldest read of this OS with good checksums is used (${pick.file})`);
  t(/fails its own checksums/.test(match(base, [stock(bad)]).warnings[0]), "a bad read used as the baseline is called out");
  const lost = match(base, [{ file: "gone.bin", error: "not on this Mac" }, S[0]]);
  t(lost.status === "stock" && /gone\.bin could not be read/.test(lost.warnings[0]), "a stock read that cannot be opened is named");
}

console.log("— regions of a compare —");
{
  const b = bin(x => { for (const i of [0x10, 0x4100, SEG + 0x20, SEG + STEP * 6 + 0x20, 0x1f000, 0x40000, 0x7fffe]) x[i] = 7; });
  const r = compareRegions(base, analyze(base), b, analyze(b));
  let total = 0; for (let i = 0; i < b.length; i++) if (b[i] !== base[i]) total++;
  t(r.regions.reduce((a, g) => a + g.bytesChanged, 0) === total, `the regions add up to every changed byte (${total})`);
  const o = bin(() => {}, { at: 0x30000 }), p = bin(x => { x[0x30100] = 5; }, { at: 0x30000 }), q = compareRegions(o, analyze(o), p, analyze(p));
  t(q.regions.find(g => g.name === "EngineCal").bytesChanged > 0 && q.regions[2].name === "OS segment 2" && q.regions[2].bytesChanged === 0, "a byte in two regions is counted once, for the calibration");
}
