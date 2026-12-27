// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// TunerPro XDF definition parser — READ ONLY.
//
// The XDF format is not officially documented. Field semantics below were
// taken from UniversalPatcher's own reader/writer (github.com/joukoy,
// Source/xdf.cs) — the same codebase the Gen3 bin layout came from:
//
//   mmedtypeflags   bit 0 (0x01)    signed
//                   bit 1 (0x02)    LSB first (little-endian); absent = MSB
//                   bit 2 (0x04)    column-major: stored one column at a time
//                   bit 16 (0x10000) floating point
//   mmedaddress     start address (hex)
//   mmedelementsizebits  bits per cell (8/16/32)
//   mmedrowcount / mmedcolcount      geometry
//   mmedmajorstridebits / mmedminorstridebits  strides, in BITS (see cellOffset)
//   BASEOFFSET offset= subtract=     applied to every address
//
// Bit 2 and the strides follow TunerPro itself, as worked out for UniversalPatcher
// 0.23.18 (its issue 14). Before that, one of UniversalPatcher's two exporters set
// bit 2 the wrong way round, so a definition it wrote opens transposed in TunerPro
// and here alike. Nothing in the file tells such a definition apart.

import { compile } from "./expr.mjs";

// ---------- minimal XML parser (no dependencies) ----------
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = s => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ENT[e])
                     .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
                     .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d));

export function parseXml(text) {
  let i = 0;
  const root = { tag: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const src = text.replace(/<\?[\s\S]*?\?>/g, "").replace(/<!--[\s\S]*?-->/g, "");

  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) break;
    if (lt > i) {
      const t = src.slice(i, lt).trim();
      if (t) stack[stack.length - 1].text += decode(t);
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt);
      stack[stack.length - 1].text += src.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    const gt = src.indexOf(">", lt);
    if (gt === -1) break;
    const raw = src.slice(lt + 1, gt).trim();
    i = gt + 1;

    if (raw.startsWith("/")) { if (stack.length > 1) stack.pop(); continue; }

    const selfClosing = raw.endsWith("/");
    const body = selfClosing ? raw.slice(0, -1).trim() : raw;
    const sp = body.search(/\s/);
    const tag = (sp === -1 ? body : body.slice(0, sp)).trim();
    const attrs = {};
    if (sp !== -1) {
      for (const m of body.slice(sp).matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"|([\w:.-]+)\s*=\s*'([^']*)'/g)) {
        attrs[m[1] || m[3]] = decode(m[2] ?? m[4]);
      }
    }
    const node = { tag, attrs, children: [], text: "" };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

const kid = (n, tag) => n.children.find(c => c.tag.toUpperCase() === tag.toUpperCase());
const kids = (n, tag) => n.children.filter(c => c.tag.toUpperCase() === tag.toUpperCase());
const txt = (n, tag) => kid(n, tag)?.text?.trim() ?? "";
const hex = v => (v == null || v === "" ? null : Number(String(v).trim().startsWith("0x") ? Number(v) : parseInt(v, /^[0-9]+$/.test(String(v).trim()) ? 10 : 16)));

// ---------- safe arithmetic for MATH equations (no eval) ----------
// Handles the shapes XDFs actually use: X*0.0078125, (X-128)*0.5, X/4+10.
// The compiler is shared with math channels (expr.mjs), so the unary-minus and
// power fixes live in one place. Every identifier in an XDF equation is X.
export function makeEval(equation) {
  if (!equation) return x => x;
  const c = compile(equation);
  // an equation we cannot read produces no value rather than a plausible one
  if (!c.ok) return () => NaN;
  return x => c.eval(Object.fromEntries(c.vars.map(v => [v, x])));
}

// ---------- axis / table extraction ----------
function readAxis(ax, baseOffset, subtract) {
  const ed = kid(ax, "EMBEDDEDDATA");
  const a = ed?.attrs || {};
  const flags = a.mmedtypeflags ? Number(a.mmedtypeflags) : 0;
  const rawAddr = hex(a.mmedaddress);
  const equation = kid(ax, "MATH")?.attrs?.equation || "";
  return {
    id: ax.attrs.id || "",
    address: rawAddr === null ? null : (subtract ? rawAddr - baseOffset : rawAddr + baseOffset),
    rows: Number(a.mmedrowcount || 0) || null,
    cols: Number(a.mmedcolcount || 0) || null,
    bits: Number(a.mmedelementsizebits || 16),
    signed: !!(flags & 0x01),
    lsbFirst: !!(flags & 0x02),
    columnMajor: !!(flags & 0x04),
    floating: !!(flags & 0x10000),
    majorStrideBytes: a.mmedmajorstridebits ? Number(a.mmedmajorstridebits) / 8 : null,
    minorStrideBytes: a.mmedminorstridebits ? Number(a.mmedminorstridebits) / 8 : null,
    indexCount: Number(txt(ax, "indexcount") || 0) || null,
    units: txt(ax, "units"),
    decimals: Number(txt(ax, "decimalpl") || 2),
    equation,
    // labels for axes defined as static text rather than read from the bin
    labels: kids(ax, "LABEL").map(l => l.attrs.value).filter(Boolean),
  };
}

export function parseXdf(text) {
  const doc = parseXml(text);
  const fmt = kid(doc, "XDFFORMAT") || doc;
  const hdr = kid(fmt, "XDFHEADER");
  const bo = hdr ? kid(hdr, "BASEOFFSET") : null;
  const baseOffset = bo ? (hex(bo.attrs.offset) || 0) : 0;
  const subtract = bo ? bo.attrs.subtract === "1" : false;

  const categories = {};
  for (const c of hdr ? kids(hdr, "CATEGORY") : []) categories[c.attrs.index] = c.attrs.name;

  const tables = kids(fmt, "XDFTABLE").map(t => {
    const axes = {};
    for (const ax of kids(t, "XDFAXIS")) axes[(ax.attrs.id || "").toLowerCase()] = readAxis(ax, baseOffset, subtract);
    const z = axes.z || {};
    const catRefs = kids(t, "CATEGORYMEM").map(c => categories[String(Number(c.attrs.category) - 1)] || c.attrs.category);
    return {
      id: t.attrs.uniqueid || "",
      title: txt(t, "title"),
      description: txt(t, "description"),
      categories: catRefs.filter(Boolean),
      rows: z.rows || axes.y?.indexCount || 1,
      cols: z.cols || axes.x?.indexCount || 1,
      z, x: axes.x || null, y: axes.y || null,
    };
  });

  const constants = kids(fmt, "XDFCONSTANT").map(c => {
    const ed = kid(c, "EMBEDDEDDATA");
    const flags = ed?.attrs?.mmedtypeflags ? Number(ed.attrs.mmedtypeflags) : 0;
    const rawAddr = hex(ed?.attrs?.mmedaddress);
    return {
      id: c.attrs.uniqueid || "", title: txt(c, "title"), units: txt(c, "units"),
      address: rawAddr === null ? null : (subtract ? rawAddr - baseOffset : rawAddr + baseOffset),
      bits: Number(ed?.attrs?.mmedelementsizebits || 16),
      signed: !!(flags & 0x01), lsbFirst: !!(flags & 0x02), floating: !!(flags & 0x10000),
      equation: kid(c, "MATH")?.attrs?.equation || "",
    };
  });

  // on/off switches: the bits in <mask> are set when the switch is on
  const switches = kids(fmt, "XDFFLAG").map(f => {
    const a = kid(f, "EMBEDDEDDATA")?.attrs || {}, rawAddr = hex(a.mmedaddress);
    return {
      id: f.attrs.uniqueid || "", title: txt(f, "title"),
      address: rawAddr === null ? null : (subtract ? rawAddr - baseOffset : rawAddr + baseOffset),
      bits: Number(a.mmedelementsizebits || 8),
      lsbFirst: !!(Number(a.mmedtypeflags || 0) & 0x02),
      mask: hex(txt(f, "mask")) || 0,
    };
  });

  return {
    title: hdr ? txt(hdr, "deftitle") : "",
    description: hdr ? txt(hdr, "description") : "",
    baseOffset, subtract,
    tableCount: tables.length, constantCount: constants.length, switchCount: switches.length,
    tables, constants, switches,
  };
}

// ---------- where a cell is ----------
// A line is a row, or a column when the table is column-major. The major stride
// steps from cell to cell along a line and the minor stride adds a gap after each
// line; 0 means cells are packed, and a negative stride reverses that direction.
export function cellOffset(z, rows, cols, r, c) {
  const size = z.bits / 8, step = Math.abs(z.majorStrideBytes || size), minor = z.minorStrideBytes || 0;
  const perLine = z.columnMajor ? rows : cols, lines = z.columnMajor ? cols : rows;
  let line = z.columnMajor ? c : r, pos = z.columnMajor ? r : c;
  if (z.majorStrideBytes < 0) pos = perLine - 1 - pos;
  if (minor < 0) line = lines - 1 - line;
  const gap = Math.min(Math.abs(minor - size), Math.abs(minor));
  return line * ((perLine - 1) * step + size + gap) + pos * step;
}
// an axis is one line, whatever its flag or minor stride say
const axisOffset = (ax, n, i) => cellOffset({ bits: ax.bits, majorStrideBytes: ax.majorStrideBytes }, 1, n, 0, i);

// ---------- reading values out of a bin ----------
// Floating-point cells (flag 0x10000) are IEEE 754 and must be decoded as such:
// read as integers, a 1.5 came out as 1069547520. Only 32- and 64-bit floats
// exist; any other float width is reported as unreadable rather than guessed.
function readCell(buf, off, bits, signed, lsbFirst, floating = false) {
  const bytes = bits / 8;
  if (off < 0 || off + bytes > buf.length) return null;
  if (floating) {
    if (bits === 32) return lsbFirst ? buf.readFloatLE(off) : buf.readFloatBE(off);
    if (bits === 64) return lsbFirst ? buf.readDoubleLE(off) : buf.readDoubleBE(off);
    return null;
  }
  let v = 0;
  if (lsbFirst) for (let i = bytes - 1; i >= 0; i--) v = (v << 8) | buf[off + i];
  else for (let i = 0; i < bytes; i++) v = (v << 8) | buf[off + i];
  v = v >>> 0;
  if (signed) { const half = 2 ** (bits - 1); if (v >= half) v -= 2 ** bits; }
  return v;
}

export function readTable(buf, table) {
  const z = table.z;
  if (!z || z.address == null) return { error: "table has no z-axis address" };
  const rows = table.rows || 1, cols = table.cols || 1;
  const f = makeEval(z.equation);
  const values = [], raws = [];
  for (let r = 0; r < rows; r++) {
    const vr = [], rr = [];
    for (let c = 0; c < cols; c++) {
      const raw = readCell(buf, z.address + cellOffset(z, rows, cols, r, c), z.bits, z.signed, z.lsbFirst, z.floating);
      rr.push(raw);
      vr.push(raw === null ? null : +f(raw).toFixed(z.decimals ?? 2));
    }
    values.push(vr); raws.push(rr);
  }
  const axisVals = ax => {
    if (!ax) return null;
    if (ax.labels?.length) return ax.labels;
    if (ax.address == null) return null;
    const n = ax.indexCount || (ax === table.x ? cols : rows);
    const g = makeEval(ax.equation);
    return Array.from({ length: n }, (_, i) => {
      const raw = readCell(buf, ax.address + axisOffset(ax, n, i), ax.bits, ax.signed, ax.lsbFirst, ax.floating);
      return raw === null ? null : +g(raw).toFixed(ax.decimals ?? 2);
    });
  };
  return {
    title: table.title, rows, cols, values, raws,
    xLabels: axisVals(table.x), yLabels: axisVals(table.y),
    units: z.units, equation: z.equation,
  };
}

// ---------- table-level diff between two bins ----------
// as many decimals as the definition asks for, or more when two different
// stored numbers would otherwise print the same
function pair(a, b, decimals) {
  for (let d = Math.min(decimals, 10); d <= 10; d++) { const x = +a.toFixed(d), y = +b.toFixed(d); if (x !== y) return [x, y]; }
  return [a, b];
}

// Every bit a definition covers, one mask per byte of the file, so changes it
// does not cover are reported. A switch covers only its own bits of its byte.
function describedBits(xdf, length) {
  const seen = new Uint8Array(length);
  const mark = (at, n) => { if (at >= 0) seen.fill(0xff, at, at + n); };
  for (const { z, rows, cols } of xdf.tables) {
    if (z?.address == null) continue;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) mark(z.address + cellOffset(z, rows, cols, r, c), z.bits / 8);
  }
  for (const t of xdf.tables) for (const ax of [t.x, t.y])
    if (ax?.address != null && !ax.labels?.length) for (let i = 0, n = ax.indexCount || (ax === t.x ? t.cols : t.rows); i < n; i++) mark(ax.address + axisOffset(ax, n, i), ax.bits / 8);
  for (const c of xdf.constants) if (c.address !== null) mark(c.address, c.bits / 8);
  for (const s of xdf.switches) if (s.address !== null) for (let i = 0, n = s.bits / 8; i < n; i++) {
    const at = s.address + (s.lsbFirst ? i : n - 1 - i);
    if (at >= 0 && at < length) seen[at] |= (s.mask >>> (8 * i)) & 0xff;
  }
  return seen;
}

/**
 * regions: the calibration segments, [{ name, start, length, skip }], where
 * skip is the size of the checksum each one starts with. With them, changed
 * bytes that no table, setting or switch covers are counted in `undescribed`.
 */
export function diffTables(bufA, bufB, xdf, { limit = 200, regions = null } = {}) {
  const changed = [];
  let compared = 0;
  for (const t of xdf.tables) {
    const a = readTable(bufA, t), b = readTable(bufB, t);
    if (a.error || b.error) continue;
    compared++;
    const scale = makeEval(t.z.equation), decimals = t.z.decimals ?? 2;
    let cells = 0, maxDelta = 0, sumDelta = 0, undefinedCells = 0;
    const examples = [], deltas = [], rows = new Set(), cols = new Set();
    for (let r = 0; r < a.rows; r++) for (let c = 0; c < a.cols; c++) {
      // The stored numbers decide, not the rounded ones: an edit smaller than
      // the definition's decimals is still an edit.
      const ra = a.raws[r][c], rb = b.raws[r][c];
      if (ra === null || rb === null) continue;
      const va = scale(ra), vb = scale(rb);
      // An undefined cell (NaN from the scaling equation) is neither unchanged
      // nor a change — counting it would poison the average delta.
      if (!Number.isFinite(va) || !Number.isFinite(vb)) { undefinedCells++; continue; }
      if (ra === rb) continue;
      cells++; rows.add(r); cols.add(c);
      const d = vb - va, next = scale(ra + 1);
      sumDelta += d;
      if (Math.abs(d) > Math.abs(maxDelta)) maxDelta = d;
      deltas.push({ from: va, to: vb, step: t.z.floating || !Number.isFinite(next) ? 0 : Math.abs(next - va) });
      const [from, to] = pair(va, vb, decimals);
      if (examples.length < 5) examples.push({ row: r, col: c, x: a.xLabels?.[c] ?? c, y: a.yLabels?.[r] ?? r, from, to, delta: +d.toFixed(4) });
    }
    if (!cells) continue;
    // neighbors joined into stretches, so two separate edits do not read as one long one
    const range = (set, n, labels, ax, what) => {
      if (n < 2) return null;
      const runs = [], name = i => labels?.[i] ?? i + 1;
      for (const i of [...set].sort((p, q) => p - q)) { const last = runs.at(-1); if (last && last[1] === i - 1) last[1] = i; else runs.push([i, i]); }
      return { what, axis: !!labels, units: labels ? ax?.units || "" : "", runs: runs.map(([lo, hi]) => [name(lo), name(hi)]) };
    };
    changed.push({
      id: t.id, title: t.title, categories: t.categories,
      // a one-column table often states its unit on that column instead
      units: t.z.units || (a.cols === 1 && a.rows > 1 && t.x?.units) || "", decimals,
      totalCells: a.rows * a.cols, changedCells: cells, undefinedCells,
      maxDelta: +maxDelta.toFixed(4), avgDelta: +(sumDelta / cells).toFixed(4),
      yRange: range(rows, a.rows, a.yLabels, t.y, "rows"), xRange: range(cols, a.cols, a.xLabels, t.x, "columns"),
      examples, deltas,
    });
  }
  changed.sort((x, y) => y.changedCells - x.changedCells);

  const constants = [];
  for (const c of xdf.constants) {
    if (c.address === null) continue;
    const ra = readCell(bufA, c.address, c.bits, c.signed, c.lsbFirst, c.floating), rb = readCell(bufB, c.address, c.bits, c.signed, c.lsbFirst, c.floating);
    if (ra === null || rb === null || ra === rb) continue;
    const g = makeEval(c.equation), va = g(ra), vb = g(rb), ok = Number.isFinite(va) && Number.isFinite(vb);
    const [from, to] = ok ? pair(va, vb, 2) : [ra, rb];
    constants.push({ title: c.title, units: ok ? c.units : "raw, the definition's formula gives no value", from, to });
  }

  const switches = [];
  for (const s of xdf.switches) {
    if (s.address === null || !s.mask) continue;
    const [ra, rb] = [bufA, bufB].map(b => readCell(b, s.address, s.bits, false, s.lsbFirst));
    if (ra === null || rb === null) continue;
    const a = (ra & s.mask) >>> 0, b = (rb & s.mask) >>> 0, state = v => v === 0 ? "off" : v === s.mask ? "on" : `partly on (0x${v.toString(16)})`;
    if (a !== b) switches.push({ title: s.title, from: state(a), to: state(b) });
  }

  let undescribed = null;
  if (regions) {
    const seen = describedBits(xdf, bufA.length);
    undescribed = regions.map(({ name, start, length, skip = 0 }) => {
      let bytes = 0;
      for (let i = start + skip; i < start + length; i++) if ((bufA[i] ^ bufB[i]) & ~seen[i]) bytes++;
      return { name, bytes };
    }).filter(u => u.bytes);
  }
  return {
    tablesCompared: compared, constantsCompared: xdf.constants.length, switchesCompared: xdf.switches.length,
    tablesChanged: changed.length,
    changed: changed.slice(0, limit), constants, switches, undescribed,
    note: "Table-level differences read through the XDF. Values depend on the definition being correct for this OS — a wrong XDF produces confident nonsense. Draft readings.",
  };
}
