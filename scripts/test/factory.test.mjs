// Is each part of a P01/P59 file as GM released it? "Factory" must mean a
// matching fingerprint, "not factory" a different one, and a part nobody has
// recorded must never be called either.

import { analyze } from "../../app/modules/gm-gen3.mjs";
import { cvn, factoryCheck, factoryList } from "../../app/modules/factory.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const SEG = 0x8000, STEP = 0x2000;
function bin(edit = () => {}) {
  const b = Buffer.alloc(512 * 1024, 0);
  b[0x503] = 1; b.writeUInt32BE(12212156, 0x504); b.write("AB", 0x508); b[0x20000] = 0x4e; b[0x20001] = 0x56;
  for (let s = 0; s < 7; s++) { const a = SEG + s * STEP; b.writeUInt32BE(a, 0x514 + s * 8); b.writeUInt32BE(a + STEP - 1, 0x518 + s * 8); b.writeUInt32BE(9000000 + s, a + 4); b.write("AA", a + 8); }
  edit(b);
  return b;
}
const hex = n => n.toString(16).toUpperCase().padStart(4, "0"), swap = n => ((n & 255) << 8) | (n >> 8);
const base = bin(), whole = s => cvn(base, [[SEG + s * STEP, SEG + (s + 1) * STEP]]), os = cvn(base, [[0, 0x4000], [0x20000, 0x7fffe]]);
const list = { twoLists: Object.fromEntries([0, 1, 2, 3, 4, 5].map(s => [`${9000000 + s} AA`, hex(whole(s))])), oneList: { "9000006 AA": hex(swap(whole(6))), "12212156 AB": hex(os) } };
const check = (b, l = list) => factoryCheck(b, analyze(b), l), of = (r, name) => r.segments.find(s => s.name === name).status;

console.log("— the fingerprint —");
t(cvn(Buffer.from("123456789"), [[0, 9]]) === 0xbb3d, "CRC-16 gives its published check value, BB3D");
t(cvn(Buffer.from("12345xx6789"), [[0, 5], [7, 11]]) === 0xbb3d, "and carries on from one range to the next");

console.log("— the answer —");
{
  const r = check(base);
  t(r.status === "factory" && r.segments.length === 8 && /^All 8 parts match/.test(r.text), r.text);
  t(of(r, "Speedo") === "factory", "a one-list fingerprint counts with its bytes either way round");
  const wrongWay = check(base, { ...list, twoLists: { ...list.twoLists, "9000000 AA": hex(swap(whole(0))) } });
  t(of(wrongWay, "EngineCal") === "changed", "one that both lists agree on does not");
  const tuned = check(bin(b => { b[SEG + 0x100] = 5; }));
  t(tuned.status === "changed" && of(tuned, "EngineCal") === "changed" && /^Not factory: EngineCal\. 7 of 8/.test(tuned.text), tuned.text);
  for (const [at, where] of [[0x3fff, "header"], [0x20010, "code"], [0x7fffd, "last byte"]])
    t(of(check(bin(b => { b[at] ^= 1; })), "OS") === "changed", `a change in the OS ${where} is seen`);
  t(check(bin(b => { b[0x4021] ^= 1; })).status === "factory", "another VIN is not a change");
  const { "9000003 AA": _, ...rest } = list.twoLists, part = check(base, { ...list, twoLists: rest });
  t(part.status === "partly" && of(part, "TransDiag") === "unlisted" && /unknown: TransDiag/.test(part.text) && !/Not factory/.test(part.text), part.text);
  const none = check(base, { twoLists: {}, oneList: {} });
  t(none.status === "unknown" && /^Cannot tell/.test(none.text), "nothing listed means unknown, not changed");
  t(check(bin(b => { b.write("AC", SEG + 8); })).segments[1].status === "unlisted", "another version of a part is another part");
  const broken = bin(b => b.writeUInt32BE(0xff000000, 0x514));
  t(factoryCheck(broken, analyze(broken), list) === null && factoryCheck(base, null, list) === null, "a damaged or unknown file gets no answer");
}

console.log("— the list that ships —");
{
  const l = factoryList(), all = [...Object.entries(l.twoLists), ...Object.entries(l.oneList)];
  t(all.length > 8500 && all.length < 8650, `${all.length.toLocaleString("en-US")} parts, the “about 8,600” the page says`);
  t(all.every(([k, v]) => /^\d{7,8} [A-Z]{2}$/.test(k) && /^[0-9A-F]{4}$/.test(v)), "every entry is a part number, a version and four hex digits");
  t(!Object.keys(l.oneList).some(k => k in l.twoLists), "no part is in both halves");
  t(/UniversalPatcher/.test(l.source) && /GPL-3\.0/.test(l.source), "it says where it came from");
}
