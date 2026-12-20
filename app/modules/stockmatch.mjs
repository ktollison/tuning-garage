// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Which parts of a PCM file differ from another, region by region, and which
// segments of a revision still match the archived stock read. Read-only.

import { regionMap } from "./index.mjs";

const count = (n, what) => `${n.toLocaleString("en-US")} ${what}${n === 1 ? "" : "s"}`;

/**
 * Every byte of two same-size files, counted once, in the region it belongs to.
 * null when the regions cannot be trusted: another size, or a damaged table.
 * `layoutDiffers` when the two files put a segment in different places.
 */
export function compareRegions(bufA, anA, bufB, anB) {
  const map = regionMap(anA), other = regionMap(anB);
  if (!map || bufA.length !== bufB.length) return null;
  const list = [...map, { name: "Outside any region", kind: "outside" }].map(r => ({ ...r, bytesChanged: 0 }));
  // calibration segments are last in the map, so they win an overlap with the OS
  const owner = new Uint8Array(bufA.length).fill(list.length - 1);
  map.forEach((r, i) => owner.fill(i, r.start, r.start + r.length));
  for (let i = 0; i < bufA.length; i++) if (bufA[i] !== bufB[i]) list[owner[i]].bytesChanged++;
  const id = (an, name) => an?.segments?.find(s => s.name === name)?.calId;
  return {
    layoutDiffers: !other || map.some((r, i) => other[i]?.start !== r.start || other[i]?.length !== r.length),
    regions: list.map(({ name, kind, bytesChanged }) => ({ name, kind, bytesChanged,
      ...(kind === "cal" ? { calIdA: id(anA, name), calIdB: id(anB, name) } : {}) })),
  };
}

/**
 * A revision against the vehicle's stock reads: [{ file, buf, an }] or
 * [{ file, error }], oldest first. The oldest read of the same OS with good
 * checksums is the baseline; the answer always names the file it used.
 */
export function stockMatch(buf, an, stocks) {
  const readable = stocks.filter(s => s.an?.osId), lost = stocks.filter(s => s.error);
  const unread = lost.length ? ` ${lost.map(s => `${s.file} could not be read: ${s.error}`).join(" ")}` : "";
  if (!readable.length) return { status: "none", text: `No stock .bin to compare with.${unread}` };
  const same = readable.filter(s => s.an.osId === an.osId && s.buf.length === buf.length);
  if (!same.length) return { status: "otherOs", file: readable[0].file,
    text: `Not compared. This file is ${an.pcm} OS ${an.osId}, and ${readable[0].file} is ${readable[0].an.pcm} OS ${readable[0].an.osId}, so their segments do not line up.${unread}` };
  const good = s => s.an.checksumSummary === "all checksums OK", base = same.find(good) || same[0], file = base.file;
  const r = compareRegions(base.buf, base.an, buf, an);
  if (!r || r.layoutDiffers) return { status: "unknown", file, text: `Not compared with ${file}: the two segment tables do not agree, so one of the files may be damaged.${unread}` };

  const of = kind => r.regions.filter(g => g.kind === kind), changed = kind => of(kind).filter(g => g.bytesChanged);
  const cal = changed("cal"), os = [...changed("os"), ...changed("outside")], ident = changed("eeprom");
  const warnings = [];
  if (!good(base)) warnings.push(`${file} fails its own checksums, so it is a poor baseline.`);
  if (os.length) warnings.push(`Bytes outside the calibration differ too (${os.map(g => `${g.name}: ${count(g.bytesChanged, "byte")}`).join(", ")}). Changing tables does not do that. Only an OS patch should, so find out why before you flash this file.`);
  if (lost.length) warnings.push(unread.trim());
  const rest = of("cal").length - cal.length;
  const text = cal.length ? `Changed from stock: ${cal.map(g => `${g.name} (${count(g.bytesChanged, "byte")})`).join(", ")}.${rest ? ` The other ${count(rest, "calibration segment")} ${rest === 1 ? "matches" : "match"}.` : ""}`
    : os.length ? "Every calibration segment matches stock, but other parts of the file do not."
    : ident.length ? "The same tune as stock. Only the EEPROM data (VIN, serial) differs." : "Byte for byte the stock read.";
  return { status: cal.length ? "changed" : os.length ? "osOnly" : "stock", file, text, warnings, regions: r.regions };
}
