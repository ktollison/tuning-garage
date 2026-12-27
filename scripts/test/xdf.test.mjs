// Fixture: a hand-built XDF + two bins with values chosen so every result is
// predictable by hand. Verifies parsing, scaling math, endianness, signedness,
// axis reads, and the table-level diff.
import { parseXdf, readTable, diffTables, makeEval, cellOffset } from "../../app/modules/xdf.mjs";

const t = (cond, msg) => { console.log((cond ? "✓ " : "✗ ") + msg); if (!cond) process.exitCode = 1; };

// --- equation evaluator ---
t(makeEval("X*0.0078125")(128) === 1, "equation X*0.0078125 at 128 -> 1");
t(makeEval("(X-128)*0.5")(138) === 5, "equation (X-128)*0.5 at 138 -> 5");
t(makeEval("X/4+10")(40) === 20, "equation X/4+10 at 40 -> 20");
t(makeEval("-X+5")(2) === 3, "unary minus handled");
t(makeEval("")(42) === 42, "no equation -> identity");

// --- XDF: one 2x3 16-bit MSB table at 0x1000, scaled X*0.1, with axes ---
const xdfText = `<?xml version="1.0" encoding="utf-8"?>
<XDFFORMAT version="1.70">
  <XDFHEADER>
    <deftitle>Test Definition</deftitle>
    <description>fixture</description>
    <BASEOFFSET offset="0" subtract="0" />
    <CATEGORY index="0" name="Fuel" />
  </XDFHEADER>
  <XDFTABLE uniqueid="0x1" flags="0x30">
    <title>MAF Calibration</title>
    <description>airflow vs frequency</description>
    <CATEGORYMEM index="0" category="1" />
    <XDFAXIS id="x" uniqueid="0x0">
      <EMBEDDEDDATA mmedaddress="0x2000" mmedelementsizebits="16" mmedmajorstridebits="0" mmedminorstridebits="0" />
      <indexcount>3</indexcount>
      <units>Hz</units>
      <decimalpl>0</decimalpl>
      <MATH equation="X*10"><VAR id="X" /></MATH>
    </XDFAXIS>
    <XDFAXIS id="y" uniqueid="0x0">
      <indexcount>2</indexcount>
      <LABEL index="0" value="bank1" />
      <LABEL index="1" value="bank2" />
    </XDFAXIS>
    <XDFAXIS id="z">
      <EMBEDDEDDATA mmedaddress="0x1000" mmedelementsizebits="16" mmedrowcount="2" mmedcolcount="3" />
      <units>g/s</units>
      <decimalpl>2</decimalpl>
      <MATH equation="X*0.1"><VAR id="X" /></MATH>
    </XDFAXIS>
  </XDFTABLE>
  <XDFTABLE uniqueid="0x2">
    <title>Untouched Table</title>
    <XDFAXIS id="z">
      <EMBEDDEDDATA mmedaddress="0x3000" mmedelementsizebits="8" mmedrowcount="1" mmedcolcount="4" />
      <MATH equation="X"><VAR id="X" /></MATH>
    </XDFAXIS>
  </XDFTABLE>
  <XDFCONSTANT uniqueid="0x9">
    <title>Rev Limiter</title>
    <EMBEDDEDDATA mmedaddress="0x4000" mmedelementsizebits="16" />
    <units>RPM</units>
    <MATH equation="X"><VAR id="X" /></MATH>
  </XDFCONSTANT>
</XDFFORMAT>`;

const xdf = parseXdf(xdfText);
t(xdf.title === "Test Definition", "header title parsed");
t(xdf.tableCount === 2, "2 tables found (got " + xdf.tableCount + ")");
t(xdf.constantCount === 1, "1 constant found");
const maf = xdf.tables[0];
t(maf.title === "MAF Calibration", "table title");
t(maf.categories[0] === "Fuel", "category resolved to name (got " + maf.categories[0] + ")");
t(maf.rows === 2 && maf.cols === 3, "geometry 2x3");
t(maf.z.address === 0x1000 && maf.z.bits === 16, "z address/size");
t(maf.z.signed === false && maf.z.lsbFirst === false, "defaults: unsigned, MSB-first");
t(maf.y.labels.length === 2, "static y labels read");

// --- bin A: 16-bit MSB values 100,200,300 / 400,500,600 at 0x1000 ---
const A = Buffer.alloc(0x5000);
const put16 = (b, off, v) => { b[off] = (v >> 8) & 0xff; b[off + 1] = v & 0xff; };
[100, 200, 300, 400, 500, 600].forEach((v, i) => put16(A, 0x1000 + i * 2, v));
[10, 20, 30].forEach((v, i) => put16(A, 0x2000 + i * 2, v));      // x axis -> *10 => 100,200,300 Hz
[1, 2, 3, 4].forEach((v, i) => { A[0x3000 + i] = v; });
put16(A, 0x4000, 6200);

const rt = readTable(A, maf);
t(rt.values[0][0] === 10 && rt.values[0][2] === 30, "row 0 scaled: 100->10.00, 300->30.00");
t(rt.values[1][2] === 60, "row 1 last cell 600->60.00");
t(JSON.stringify(rt.xLabels) === "[100,200,300]", "x axis read+scaled from bin (got " + JSON.stringify(rt.xLabels) + ")");
t(JSON.stringify(rt.yLabels) === '["bank1","bank2"]', "y axis uses static labels");

// --- bin B: same, but the MAF table's middle column raised ~4% ---
const B = Buffer.from(A);
put16(B, 0x1000 + 1 * 2, 208);   // 200 -> 208  (+0.8 scaled)
put16(B, 0x1000 + 4 * 2, 520);   // 500 -> 520  (+2.0 scaled)

const d = diffTables(A, B, xdf);
t(d.tablesCompared === 2, "both tables compared");
t(d.tablesChanged === 1, "exactly one table changed (got " + d.tablesChanged + ")");
const ch = d.changed[0];
t(ch.title === "MAF Calibration", "changed table identified");
t(ch.changedCells === 2, "2 cells changed (got " + ch.changedCells + ")");
t(ch.maxDelta === 2, "max delta 2.00 g/s (got " + ch.maxDelta + ")");
t(ch.examples[0].x === 200 && ch.examples[0].from === 20 && ch.examples[0].to === 20.8,
  "example carries real axis label + before/after: " + JSON.stringify(ch.examples[0]));

// --- signed + little-endian variant ---
const sx = parseXdf(xdfText.replace('mmedaddress="0x1000" mmedelementsizebits="16"',
  'mmedaddress="0x1000" mmedelementsizebits="16" mmedtypeflags="0x03"'));
const S = Buffer.alloc(0x2000);
S[0x1000] = 0xff; S[0x1000 + 1] = 0xff;         // LSB-first signed -> -1
const st = readTable(S, sx.tables[0]);
t(st.values[0][0] === -0.1, "signed + LSB-first: 0xFFFF -> -1 raw -> -0.10 scaled (got " + st.values[0][0] + ")");

// --- robustness: truncated bin must not throw ---
const tiny = Buffer.alloc(16);
const rt2 = readTable(tiny, maf);
t(rt2.values[0][0] === null, "out-of-range reads return null instead of throwing");
console.log("\nxdf fixture tests done");

console.log("— equations with a minus after * or /, and right-to-left powers —");
{
  // X*-2 used to evaluate as (X*0)-2 = -2, and X/-4 as a division by zero.
  const cases = [["X*-2", 3, -6], ["X/-4", 8, -2], ["X*-0.1+40", 100, 30], ["-X+10", 3, 7],
                 ["-X^2", 3, -9], ["2^3^2", 0, 512], ["+X*2", 3, 6], ["X--2", 3, 5], ["(X-128)*0.5", 200, 36]];
  for (const [e, x, want] of cases) {
    const got = makeEval(e)(x);
    t(Math.abs(got - want) < 1e-9, `${e} at X=${x} → ${got} (want ${want})`);
  }
}

console.log("— floating-point cells are decoded as floats —");
{
  const b = Buffer.alloc(16);
  b.writeFloatBE(1.5, 0); b.writeFloatLE(-2.25, 4); b.writeDoubleBE(3.125, 8);
  const tbl = (address, bits, lsbFirst) => ({ title: "f", rows: 1, cols: 1,
    z: { address, bits, signed: false, lsbFirst, floating: true, decimals: 4, equation: "X" } });
  t(readTable(b, tbl(0, 32, false)).values[0][0] === 1.5, "32-bit big-endian float reads 1.5, not 1069547520");
  t(readTable(b, tbl(4, 32, true)).values[0][0] === -2.25, "32-bit little-endian float reads -2.25");
  t(readTable(b, tbl(8, 64, false)).values[0][0] === 3.125, "64-bit float reads 3.125");
}

console.log("— tables stored by column, and strides, as TunerPro reads them —");
{
  // the numbers 1..12 in file order, as a 4-row by 3-column table
  const make = attrs => parseXdf(`<XDFFORMAT><XDFTABLE uniqueid="0x1"><title>T</title>
    <XDFAXIS id="x"><indexcount>3</indexcount><LABEL index="0" value="1-2" /><LABEL index="1" value="2-3" /><LABEL index="2" value="3-4" /></XDFAXIS>
    <XDFAXIS id="y"><indexcount>4</indexcount><LABEL index="0" value="0" /><LABEL index="1" value="25" /><LABEL index="2" value="50" /><LABEL index="3" value="75" /></XDFAXIS>
    <XDFAXIS id="z"><EMBEDDEDDATA mmedaddress="0x10" mmedelementsizebits="8" mmedrowcount="4" mmedcolcount="3" ${attrs} /><decimalpl>0</decimalpl><MATH equation="X"><VAR id="X" /></MATH></XDFAXIS>
    </XDFTABLE></XDFFORMAT>`);
  const b = Buffer.alloc(0x60); for (let i = 0; i < 0x40; i++) b[0x10 + i] = i + 1;
  const read = attrs => { const x = make(attrs); return JSON.stringify(readTable(b, x.tables[0]).values); };
  t(read("") === "[[1,2,3],[4,5,6],[7,8,9],[10,11,12]]", "no flag: one row after another");
  t(read('mmedtypeflags="0x04"') === "[[1,5,9],[2,6,10],[3,7,11],[4,8,12]]", "flag 0x04: one column after another");
  t(read('mmedmajorstridebits="16"') === "[[1,3,5],[6,8,10],[11,13,15],[16,18,20]]", "a major stride steps between the cells of a row");
  t(read('mmedminorstridebits="32"') === "[[1,2,3],[7,8,9],[13,14,15],[19,20,21]]", "a minor stride leaves a gap after each row");
  t(read('mmedmajorstridebits="-8"') === "[[3,2,1],[6,5,4],[9,8,7],[12,11,10]]", "a negative major stride reverses each row");
  t(read('mmedminorstridebits="-8"').startsWith("[["), "a negative minor stride does not throw");
  t(cellOffset({ bits: 16, minorStrideBytes: 2 }, 4, 3, 1, 0) === 6, "a minor stride of one cell means packed");
  const c = Buffer.from(b); c[0x10 + 5] = 99;
  const d = diffTables(b, c, make('mmedtypeflags="0x04"'), { regions: [{ name: "Cal", start: 0, length: 0x60 }] }), e = d.changed[0]?.examples[0];
  t(e?.y === "25" && e.x === "2-3" && e.from === 6 && e.to === 99, `a change is named at the cell TunerPro shows it in (${e?.y} × ${e?.x})`);
  t(!d.undescribed.length, "and every cell still counts as covered");
  const spaced = Buffer.from(b); spaced[0x11] = 77;
  t(diffTables(b, spaced, make('mmedmajorstridebits="16"'), { regions: [{ name: "Cal", start: 0, length: 0x60 }] }).undescribed[0]?.bytes === 1, "a byte between spaced cells is not covered");
  const ax = parseXdf(xdfText.replace('mmedmajorstridebits="0" mmedminorstridebits="0"', 'mmedmajorstridebits="-16" mmedminorstridebits="0"')).tables[0];
  t(JSON.stringify(readTable(A, ax).xLabels) === "[300,200,100]", "a negative stride reverses an axis read from the file");
}
