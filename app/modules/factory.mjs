// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Is each part of a GM P01/P59 file still as it left the factory? Answered from
// its CVN (calibration verification number), so no stock file is needed. The
// method and the lists are UniversalPatcher's (github.com/joukoy). Read-only.
//
// A CVN is a CRC-16: a changed segment has 1 chance in 65,536 of matching its
// factory number anyway. A segment missing from the list is not a changed one.

import fs from "node:fs";
import { regionMap } from "./index.mjs";

let lists;
export function factoryList() {
  return lists ??= JSON.parse(fs.readFileSync(new URL("../../data/factory/gm-gen3.json", import.meta.url), "utf8"));
}

const TABLE = Uint16Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? (n >>> 1) ^ 0xa001 : n >>> 1; return n; });
/** CRC-16 over [start, end) ranges, as GM publishes it. */
export function cvn(buf, ranges) {
  let c = 0;
  for (const [from, to] of ranges) for (let i = from; i < to; i++) c = (c >>> 8) ^ TABLE[(c ^ buf[i]) & 0xff];
  return c;
}
const swap = c => ((c & 0xff) << 8) | (c >>> 8);
const and = a => a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`;

/** { status, text, segments: [{ name, part, version, cvn, status }] }, or null when the file's layout cannot be trusted. */
export function factoryCheck(buf, an, list = factoryList()) {
  const map = an?.platform === "gm-gen3" && an.osId ? regionMap(an) : null;
  if (!map) return null;
  const check = (name, part, version, ranges) => {
    const key = `${part} ${version}`, crc = cvn(buf, ranges), two = list.twoLists[key], one = list.oneList[key];
    const same = two ? parseInt(two, 16) === crc : one ? [crc, swap(crc)].includes(parseInt(one, 16)) : null;
    return { name, part, version, cvn: crc.toString(16).toUpperCase().padStart(4, "0"), status: same === null ? "unlisted" : same ? "factory" : "changed" };
  };
  const segments = [
    check("OS", an.osId, an.osVersion, map.filter(r => r.kind === "os").map(r => [r.start, r.start + r.length])),
    ...an.segments.map(s => check(s.name, s.calId, s.version, [[s.start, s.start + s.length]])),
  ];
  const names = status => segments.filter(s => s.status === status).map(s => s.name);
  const changed = names("changed"), unlisted = names("unlisted"), factory = names("factory");
  const status = changed.length ? "changed" : unlisted.length ? (factory.length ? "partly" : "unknown") : "factory";
  const text = status === "unknown" ? "Cannot tell: none of this file's parts are in the list." : [
    changed.length && `Not factory: ${and(changed)}.`,
    !changed.length && !unlisted.length ? `All ${segments.length} parts match their factory fingerprints.` : factory.length && `${factory.length} of ${segments.length} parts match their factory fingerprints.`,
    unlisted.length && `Not in the list, so unknown: ${and(unlisted)}.`,
  ].filter(Boolean).join(" ");
  return { status, text, segments };
}
