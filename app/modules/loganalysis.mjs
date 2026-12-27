// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Datalog analysis — CSV in, binned statistics out. Pure functions, no I/O.
//
// Everything here produces *draft readings for review*. Nothing it computes is
// ever written into a tune: the MAF suggestion is a table to apply by hand in
// HP Tuners, after you agree with it.

import { detectUnit, convert, requireUnit } from "./units.mjs";
import { compile } from "./expr.mjs";
import { knockCoverage } from "./knockmap.mjs";
import { traceMaf, traceNotes, MAF_TRACE } from "./maftable.mjs";

// ---------- channel detection ----------
// VCM Scanner column names vary by layout and are user-editable, so match
// loosely and always let the caller override.
const PATTERNS = {
  time:        [/^time/i, /offset/i, /elapsed/i],
  // "Desired Idle Speed (RPM)" and "Start Up ECT" are not the live reading
  rpm:         [/engine\s*speed/i, /^(?!.*\b(desired|target|commanded)\b).*\brpm\b/i],
  // HP Tuners calls these "Mass Airflow Sensor" (Hz) and "Mass Airflow (SAE)"
  // (lb/min) — neither contains "MAF", and the two are told apart only by
  // their unit, so the frequency channel is matched on its declared [Hz].
  mafHz:       [/maf.*(freq|hz)/i, /\bmaf\s*hz\b/i, /mass\s*air\s*flow.*\[\s*hz\s*\]/i],
  mafGs:       [/maf.*(g\/s|gps|g per|airflow|air flow)/i, /mass\s*air\s*flow\b(?!.*\[\s*hz\s*\])/i],
  // PCM Logger shortens it: "Long Term FT Left Bank"
  ltft:        [/ltft/i, /long\s*term.*(fuel|trim|\bft\b)/i],
  stft:        [/stft/i, /short\s*term.*(fuel|trim|\bft\b)/i],
  ect:         [/^(?!.*\bstart).*\bect\b/i, /^(?!.*\bstart).*coolant/i],
  iat:         [/\biat\b/i, /intake\s*air\s*temp/i],
  tps:         [/\btps\b/i, /throttle\s*position/i, /pedal/i],
  map:         [/\bmap\b/i, /manifold\s*abs/i],
  load:        [/\bload\b/i, /cylinder\s*airmass/i, /air\s*mass/i],
  // The PCM's final airflow figure. On a MAF-primary Gen 3 tune it tracks the
  // MAF closely; where it does not, the speed-density (VE) side is contributing
  // — which is exactly the handoff worth seeing.
  dynAir:      [/dyn(amic)?\s*air/i],
  pe:          [/power\s*enrich/i, /\bpe\b/i],
  closedLoop:  [/closed.?loop/i, /fuel\s*sys/i, /\bcl\b/i, /\bloop\s*status/i],
  knockRetard: [/knock\s*retard/i, /\bkr\b/i],
  injectorPw:  [/injector\s*pulse\s*width/i, /\bipw\b/i, /injector\s*pwm.*\(ms\)/i],
  // PCM supply voltage. Collapsing toward 0 V is the key going off — the one
  // unambiguous sign the rest of the row is no longer the PCM's live data.
  moduleVoltage: [/control\s*module\s*volt/i, /\b(pcm|ecm|ecu)\s*volt/i, /\b(battery|system|ignition)\s*volt/i, /ignition\s*1\s*signal.*\(volts?\)/i],
  fuelPressure: [/fuel\s*(rail\s*)?press/i],
  spark:       [/spark\s*adv/i, /ignition\s*timing/i, /timing\s*adv/i],
  // HP Tuners writes the noun first ("Equivalence Ratio Commanded"), so match
  // both word orders rather than assuming "commanded" comes first.
  // "EQ Ratio Commanded" / "Commanded EQ Ratio" (GM enhanced) went undetected:
  // with no commanded channel only the λ 1.0 backstop ran, and a WOT bin 11.8%
  // leaner than commanded passed.
  commandedAfr:[/commanded.*(afr|equiv|lambda|\beq\b)/i, /\beq\s*cmd\b/i, /afr.*(cmd|command)/i, /target.*(afr|lambda|a\/f|equiv)/i,
                /(equiv|lambda|air-?fuel\s*ratio|\beq\b).*command/i],
  // On Gen III there is no CAN wideband: the controller feeds the MPVI's
  // analog input over the ProLink cable, and VCM Scanner names that channel
  // after the DEVICE — "MPVI2.1 -> AEM 30-(03x0,2340,5130)" — with no "AFR",
  // "UEGO" or "wideband" anywhere in it. Match the common controllers by name.
  widebandAfr: [/wideband/i, /wb.*afr/i, /afr.*wide/i, /\bafr\b/i, /\blambda\b/i, /\beq\s*act\b/i, /uego/i, /\bo2.*wide/i,
                /\baem\b/i, /afr\s*500/i, /innovate/i, /\blc-?[12]\b/i, /\bmtx-?l\b/i, /zeitronix/i,
                /ballenger/i, /\bplx\b/i, /spartan/i, /14\s*point\s*7/i],
};

// Fuel chemistry. Stoichiometric AFR depends on the fuel, so lambda↔AFR
// conversion is fuel-dependent and must never be hard-coded to gasoline.
// These convert lambda to AFR for DISPLAY only. They no longer drive any input
// conversion — see resolveStoichs below for why that mattered.
// What counts as lean, unless the user sets their own
export const LEAN_DEFAULTS = { marginPct: 3, limitLambda: 1.0, wotTps: 80 };
export const MIN_SAMPLES = 20;      // a bin with fewer gets no suggestion

// λ is always written with at least two decimals: "λ 1" reads like a count
export const lambdaText = t => String(t).replace(/λ (\d+(?:\.\d)?)(?!\d|\.\d)/g, (_, v) => `λ ${Number(v).toFixed(2)}`);

// What each channel role is called wherever a person reads it
export const ROLE_NAMES = {
  time: "Time", rpm: "Engine speed", mafHz: "MAF frequency", mafGs: "Mass airflow", ltft: "Long-term fuel trim", stft: "Short-term fuel trim",
  ect: "Coolant temperature", iat: "Intake air temperature", tps: "Throttle position", map: "Manifold pressure", load: "Load",
  dynAir: "Dynamic airflow", closedLoop: "Loop status", pe: "Power enrichment flag", knockRetard: "Knock retard", spark: "Spark advance",
  injectorPw: "Injector pulse width", moduleVoltage: "Module voltage", commandedAfr: "Commanded mixture", widebandAfr: "Wideband", fuelPressure: "Fuel pressure",
};

export const FUELS = {
  gasoline: { label: "Gasoline (E0)", stoich: 14.7 },
  e10:      { label: "Pump gas (E10)", stoich: 14.08 },
  e85:      { label: "E85", stoich: 9.765 },
  e50:      { label: "E50 blend", stoich: 11.7 },
  methanol: { label: "Methanol (M100)", stoich: 6.4 },
};

// Every column matching each role, in order. analyze() needs the full list
// because the FIRST match is not always the live one: a log can carry three
// wideband channels where only the third reports.
export function detectCandidates(headers) {
  const found = {};
  for (const [role, pats] of Object.entries(PATTERNS)) {
    const idxs = headers.map((h, i) => ({ h, i })).filter(({ h }) => pats.some(p => p.test(h))).map(({ i }) => i);
    if (idxs.length) found[role] = idxs;
  }
  return found;
}

export function detectChannels(headers) {
  const found = {};
  for (const [role, pats] of Object.entries(PATTERNS)) {
    // bank-specific trims: collect every match so both banks can be averaged
    const idxs = headers
      .map((h, i) => ({ h, i }))
      .filter(({ h }) => pats.some(p => p.test(h)))
      .map(({ i }) => i);
    if (idxs.length) found[role] = role === "ltft" || role === "stft" ? idxs : idxs[0];
  }
  return found;
}

// ---------- CSV parsing ----------
// Two shapes turn up in practice and they are nothing alike:
//
//   plain      one header row, every row carries every channel.
//
//   HP Tuners  a preamble ([Log Information], [Channel Information],
//              [Channel Data]) followed by SPARSE rows — each channel logs on
//              its own interval, so a row holds only the channels that ticked.
//              In a real 42-channel log, no row carried both RPM and STFT.
//
// Reading an HP Tuners file as plain CSV silently yields one column named
// "HP Tuners CSV Log File" and zero detected channels, which is how this went
// unnoticed until a real export was tried. Sparse files must be run through
// densify() before any row-wise filtering.
const splitCsv = l => l.split(",").map(c => c.trim().replace(/^"|"$/g, ""));
// a date or a clock time stays text: "2026-12-20 15:00" is not the number 2026
const CLOCK = /^\d+((\.\d+)?:\d|-\d+-\d)/;
const toNum = c => { const v = parseFloat(c); return Number.isFinite(v) && !CLOCK.test(c) ? v : c; };

// PCM Logger writes elapsed time as "00:01:23.4567890", with days in front of a
// dot when there are any. In seconds, or null when it is not a time like that.
const TIME_SPAN = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)$/;
function spanSeconds(v) {
  const m = typeof v === "string" ? v.match(TIME_SPAN) : null;
  return m ? +((m[1] || 0) * 86400 + m[2] * 3600 + m[3] * 60 + +m[4]).toFixed(4) : null;
}

// Channel names can contain unquoted commas. A real export carried
// "MPVI2.1 -> AEM 30-(03x0,2340,5130)" — the device's part numbers — which
// splits into three fields and pushes the names row out of step with the IDs,
// units and data rows. Rejoin by balancing brackets until the count matches.
// That one sat last so only its own name was mangled, but a comma-bearing name
// mid-list would misalign every channel after it.
export function rejoinNames(fields, target) {
  if (!target || fields.length <= target) return fields;
  const depthOf = s => (s.match(/[([]/g) || []).length - (s.match(/[)\]]/g) || []).length;
  const out = [];
  let buf = null, depth = 0;
  for (const f of fields) {
    if (buf === null) {
      const d = depthOf(f);
      if (d > 0) { buf = f; depth = d; } else out.push(f);
    } else {
      buf += "," + f; depth += depthOf(f);
      if (depth <= 0) { out.push(buf); buf = null; depth = 0; }
    }
  }
  if (buf !== null) out.push(buf);
  // still too many: fold the tail into the last column rather than misalign
  while (out.length > target) out.splice(target - 1, 2, out[target - 1] + "," + out[target]);
  return out;
}

// HP Tuners states units in their own row rather than in the channel name.
// Everything downstream (the ECT threshold, the wideband scale) reads units
// out of the header text, so fold them in: "Engine Coolant Temp" + "°F".
const mergeUnits = (names, units) =>
  names.map((n, i) => {
    const u = (units?.[i] || "").trim();
    return u && !n.includes("[") ? `${n} [${u}]` : n;
  });

export function parseCsv(text) {
  const raw = text.split(/\r?\n/);
  const isHpt = /^HP Tuners CSV Log File/i.test(raw[0]?.trim() || "")
    || raw.slice(0, 40).some(l => l.trim() === "[Channel Data]");

  if (isHpt) {
    const idx = l => raw.findIndex(x => x.trim() === l);
    const chInfo = idx("[Channel Information]");
    const chData = idx("[Channel Data]");
    if (chData === -1) return { headers: [], rows: [], format: "hptuners" };

    // [Channel Information] holds up to three rows: parameter IDs, names,
    // units. Older exports omit the ID row, so find the names row by working
    // back from [Channel Data] rather than assuming a fixed offset.
    const block = raw.slice(chInfo + 1, chData).map(l => l.trimEnd()).filter(l => l.trim());
    let ids = null, names = null, units = null;
    if (block.length >= 3) [ids, names, units] = block.slice(-3).map(splitCsv);
    else if (block.length === 2) [names, units] = block.map(splitCsv);
    else if (block.length === 1) names = splitCsv(block[0]);
    if (!names) return { headers: [], rows: [], format: "hptuners" };

    // If the "ids" row isn't actually numeric IDs, it was really the names row.
    if (ids && !ids.every(v => /^\d*$/.test(v))) { units = names; names = ids; ids = null; }
    // Column count comes from the DATA rows: they are what the header has to
    // line up with. The IDs and units rows are only a fallback — trusting a
    // short IDs row would fold genuine channels together.
    const firstData = raw.slice(chData + 1).find(l => l.trim() && !l.trim().startsWith("["));
    const width = firstData ? splitCsv(firstData).length : (ids?.length || units?.length || 0);
    names = rejoinNames(names, width);

    const headers = mergeUnits(names, units);
    const rows = [];
    let filled = 0;
    for (let i = chData + 1; i < raw.length; i++) {
      const line = raw[i];
      if (!line.trim() || line.trim().startsWith("[")) continue;
      const cells = splitCsv(line);
      rows.push(cells.map(c => (c === "" ? null : toNum(c))));
      for (const c of cells) if (c !== "") filled++;
    }
    // sparse if rows are mostly holes — the signature of interval logging
    const density = rows.length ? filled / (rows.length * headers.length) : 1;
    return {
      headers, rows, unitsRow: units || null, parameterIds: ids,
      format: "hptuners", sparse: density < 0.9, density: +density.toFixed(3),
      timeIdx: headers.findIndex(h => /^offset/i.test(h)),
    };
  }

  const lines = raw.filter(l => l.trim());
  if (lines.length < 2) return { headers: [], rows: [], format: "plain" };
  // VCM Scanner exports sometimes carry a units row under the header
  const headers = splitCsv(lines[0]);
  let start = 1;
  const looksNumeric = r => r.filter(c => Number.isFinite(parseFloat(c))).length > r.length / 2;
  if (lines[1] && !looksNumeric(splitCsv(lines[1]))) start = 2;
  const rows = [];
  for (let i = start; i < lines.length; i++) rows.push(splitCsv(lines[i]).map(toNum));
  for (const i of detectCandidates(headers).time || [])
    for (const r of rows) r[i] = spanSeconds(r[i]) ?? r[i];
  return { headers, rows, unitsRow: start === 2 ? splitCsv(lines[1]) : null, format: "plain", sparse: false };
}

// ---------- resampling sparse logs onto a uniform time grid ----------
// Forward-fill (last known value holds) onto a fixed interval. Two reasons for
// a grid rather than filling in place:
//   * statistics become time-weighted instead of weighted by how often a
//     channel happens to be polled;
//   * the steady-state filter compares consecutive rows, and filling in place
//     leaves long runs of identical held values whose deltas are always 0 —
//     every transient would look like steady state.
// A held value must also EXPIRE. One real 4.7-hour log sat idle for long
// stretches; holding each channel's last reading across those gaps invented
// ~160,000 identical samples and buried the genuine data underneath them. So a
// channel may only be held for a few of its OWN update intervals, measured
// from the log itself because intervals are per-channel and user-configured.
function updateIntervals(parsed, ti) {
  const width = parsed.headers.length;
  const prev = new Array(width).fill(null);
  const gaps = Array.from({ length: width }, () => []);
  for (const row of parsed.rows) {
    const t = Number(row[ti]);
    if (!Number.isFinite(t)) continue;
    for (let i = 0; i < width; i++) {
      if (row[i] === null || row[i] === undefined || row[i] === "") continue;
      if (prev[i] !== null && t > prev[i]) gaps[i].push(t - prev[i]);
      prev[i] = t;
    }
  }
  return gaps.map(g => {
    if (!g.length) return null;
    g.sort((a, b) => a - b);
    return g[Math.floor(g.length / 2)];      // median, so one pause doesn't skew it
  });
}

// One exported file can hold more than one logging run: the Offset column
// restarts near zero and counts up again. A real 129k-row export contained two
// sessions (21 min, then 14 min) plus a single corrupt timestamp of 16778.048 s
// sitting between them. Left alone, the corrupt row makes everything after it
// look out-of-order and the whole second session is silently discarded.
//
// So: drop implausible forward jumps, and rebase each restart so the sessions
// run back to back on one timeline. Segment boundaries are reported, because a
// boundary is the one place a sample-to-sample delta is meaningless.
export function normalizeTime(parsed) {
  const ti = parsed.timeIdx ?? 0;
  const rows = parsed.rows.filter(r => Number.isFinite(Number(r[ti])));
  if (rows.length < 3) return { rows: parsed.rows, segments: 1, droppedRows: 0, boundaries: [] };

  const gaps = [];
  for (let i = 1; i < rows.length; i++) {
    const d = Number(rows[i][ti]) - Number(rows[i - 1][ti]);
    if (d > 0) gaps.push(d);
  }
  gaps.sort((a, b) => a - b);
  const med = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0.1;
  const jumpLimit = Math.max(60, med * 1000);   // beyond this, the stamp is junk

  const out = [];
  const boundaries = [];
  let offset = 0, prev = null, dropped = 0, segments = 1;
  for (const r of rows) {
    const t = Number(r[ti]);
    if (prev !== null) {
      const d = t - prev;
      if (d > jumpLimit) { dropped++; continue; }          // corrupt stamp
      if (d < 0) {                                          // session restart
        offset += prev + med - t;
        segments++;
        boundaries.push(+(t + offset).toFixed(3));
      }
    }
    const copy = [...r];
    copy[ti] = +(t + offset).toFixed(3);
    out.push(copy);
    prev = t;
  }
  return { rows: out, segments, droppedRows: dropped, boundaries };
}

// How long a reading may stand for the present: this many of the channel's own
// intervals, never under a second. The log graph breaks its lines by the same rule.
export const HOLD = { factor: 3, minSec: 1, unknownSec: 5 };
export function densify(input, { intervalMs = 100, holdFactor = HOLD.factor, minHoldSec = HOLD.minSec, unknownHoldSec = HOLD.unknownSec } = {}) {
  const ti = input.timeIdx ?? 0;
  if (!input.rows.length || ti < 0) return input;
  const time = normalizeTime(input);
  const parsed = { ...input, rows: time.rows };
  const step = intervalMs / 1000;
  const width = parsed.headers.length;
  const medians = updateIntervals(parsed, ti);
  // A channel that reported only once has no measurable interval. Holding it
  // forever is the wrong default — it would fill the rest of the log with a
  // single reading — so cap it at a short, explicit fallback.
  const maxHold = medians.map(m => (m === null ? unknownHoldSec : Math.max(minHoldSec, m * holdFactor)));

  const last = new Array(width).fill(null);
  const seenAt = new Array(width).fill(-Infinity);
  const out = [];
  const t0 = Number(parsed.rows[0][ti]);
  if (!Number.isFinite(t0)) return parsed;
  let next = t0, tMax = t0, backward = 0;

  const snapshot = at => {
    const r = new Array(width).fill(null);
    for (let i = 0; i < width; i++) if (at - seenAt[i] <= maxHold[i]) r[i] = last[i];
    r[ti] = +at.toFixed(3);
    return r;
  };

  for (const row of parsed.rows) {
    const t = Number(row[ti]);
    if (!Number.isFinite(t)) continue;
    if (t < tMax) { backward++; continue; }   // out-of-order rows (seen at one log's tail)
    tMax = t;
    while (t >= next + step) { out.push(snapshot(next)); next += step; }
    for (let i = 0; i < width; i++) {
      if (row[i] === null || row[i] === undefined || row[i] === "") continue;
      last[i] = row[i]; seenAt[i] = t;
    }
  }
  out.push(snapshot(tMax));
  return {
    ...parsed,
    rows: out,
    updateSec: medians,   // how often each channel really reported, lost once it is held
    resampled: { intervalMs, holdFactor, fromRows: input.rows.length, toRows: out.length,
                 durationSec: +(tMax - t0).toFixed(2), outOfOrderRows: backward,
                 sessions: time.segments, corruptTimestamps: time.droppedRows,
                 sessionBoundaries: time.boundaries },
  };
}

const num = (row, idx) => (idx === undefined ? null : (typeof row[idx] === "number" ? row[idx] : null));
const avgOf = (row, idxs) => {
  if (!idxs) return null;
  const vals = (Array.isArray(idxs) ? idxs : [idxs]).map(i => num(row, i)).filter(v => v !== null);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
};

// truthy for the various ways tools encode a flag column
function isOn(v) {
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return /^(1|true|yes|on|active|enabled)$/i.test(v.trim());
  return false;
}

// ---------- loop state ----------
// SAE PID 03, Fuel System Status. HP Tuners writes it as TEXT — "CL - Normal",
// "OL - Not Ready", "OL - Accel/Decel" — and isOn() reads every one of those
// as false, so a live status channel would have rejected the entire log as
// open loop. It survived only because the text also failed the "has data"
// test and was dropped as empty, leaving closed loop and PE to be guessed from
// commanded λ — and the guess counted cold warm-up as power enrichment.
//
// Reasons: normal; notReady (closed-loop conditions not met — warm-up, OR
// closed loop disabled in the tune for VE work, so coolant temperature decides
// which); accelDecel (PE, accel enrichment or DFCO — told apart by commanded
// λ); fault; other (a plain closed-loop flag that says nothing about why).
const SAE_FUEL_STATUS = { 1: [false, "notReady"], 2: [true, "normal"], 4: [false, "accelDecel"],
                          8: [false, "fault"], 16: [true, "fault"] };

function readStatusText(s) {
  const t = s.trim();
  const reason = /not\s*ready|cold|warm/i.test(t) ? "notReady" : /accel|decel|\bpe\b|enrich/i.test(t) ? "accelDecel"
    : /fault/i.test(t) ? "fault" : /normal/i.test(t) ? "normal" : "other";
  if (/^cl\b|closed/i.test(t)) return { closed: true, reason };
  if (/^ol\b|open/i.test(t)) return { closed: false, reason };
  if (/^(1|true|yes|on|active|enabled)$/i.test(t)) return { closed: true, reason: "other" };
  if (/^(0|false|no|off|inactive|disabled)$/i.test(t)) return { closed: false, reason: "other" };
  return null;
}

// Returns row → { closed, reason } | null, or null when there is no channel.
// Numeric values are SAE bit codes only when the channel is Fuel System Status
// AND carries a code a 0/1 flag cannot (2, 4, 8, 16) — otherwise a plain
// "Closed Loop" 1 would read as "OL - Not Ready".
export function makeLoopReader(parsed, ch) {
  const idx = ch.closedLoop;
  if (idx === undefined) return null;
  const nums = new Set();
  for (const r of parsed.rows) if (typeof r[idx] === "number") nums.add(r[idx]);
  const sae = /fuel\s*sys/i.test(parsed.headers[idx] || "")
    && [...nums].some(v => v in SAE_FUEL_STATUS && v !== 1)
    && [...nums].every(v => v in SAE_FUEL_STATUS);
  return row => {
    const v = row[idx];
    if (typeof v === "string") return v.trim() ? readStatusText(v) : null;
    if (typeof v !== "number") return null;
    if (sae) { const s = SAE_FUEL_STATUS[v]; return s ? { closed: s[0], reason: s[1] } : null; }
    return { closed: v !== 0, reason: "other" };
  };
}

// PCM Logger's "Loop Status" says only Open or Closed, and it has been reported
// the wrong way round on a P01 (UniversalPatcher corrected its copy in 2025).
// Backwards, it would keep the open-loop rows and throw the closed-loop ones away,
// so the trims have to back it up: short-term trim works in closed loop and rests
// at 0 in open loop. In three real logs it was off 0 on 94 % or more of the
// closed-loop rows and under 1 % of the open-loop ones.
export const LOOP_PROOF = { minRows: 20, share: 0.5, runningRpm: 400 };
export function checkLoopStatus(parsed, ch) {
  const header = parsed.headers[ch.closedLoop];
  if (!/\bloop\s*status/i.test(header || "") || /closed.?loop/i.test(header)) return null;
  const loop = makeLoopReader(parsed, ch), n = { open: [0, 0], closed: [0, 0] };
  for (const row of parsed.rows) {
    const s = loop(row), rpm = num(row, ch.rpm), trims = [].concat(ch.stft ?? []).map(i => num(row, i)).filter(v => v !== null);
    if (!s || !trims.length || (rpm !== null && rpm < LOOP_PROOF.runningRpm)) continue;
    const c = n[s.closed ? "closed" : "open"];
    c[0]++; if (trims.some(v => v !== 0)) c[1]++;
  }
  const share = ([rows, moving]) => rows >= LOOP_PROOF.minRows ? moving / rows : null;
  const open = share(n.open), closed = share(n.closed);
  const lead = open === null && closed === null ? 0 : (closed ?? 0) - (open ?? 0);
  return { header, verdict: lead >= LOOP_PROOF.share ? "agrees" : lead <= -LOOP_PROOF.share ? "backwards" : "unproven" };
}

// Trims are only trustworthy in closed loop with working feedback.
const trimsValid = s => !!s && s.closed && s.reason !== "fault";

// "Not ready" means the PCM's closed-loop conditions are not met. That is
// warm-up while the coolant is cold, AND after any restart while the O2
// sensors heat — a hot restart at 185 °F sat in "OL - Not Ready" for 16 s, and
// 0.41.0 took those rows for closed loop switched off on purpose. Only warm,
// not-ready rows that are not just after a start are treated as deliberate
// open loop, which is what VE tuning with closed loop disabled produces.
// No usable coolant reading → treated as warm-up, the cautious reading.
export const RESTART = {
  runningRpm: 400,      // at or above this the engine is running
  warmupSec: 120,       // after a start, "not ready" is warm-up until closed loop or this long
  gapSec: 2,            // no RPM for this long → assume the engine may have stopped
};
function makeWarmupTest(parsed, ch, channelUnits, opts = {}) {
  const f = { ...DEFAULT_FILTERS, ...(opts.filters || {}) };
  const req = requireUnit(channelUnits, "ect", "temperature", f.minEctUnit, "coolant temperature");
  const threshold = req.ok ? convert(f.minEct, f.minEctUnit, req.unit) : null;
  const R = { ...RESTART, ...(opts.restart || {}) };
  const loop = makeLoopReader(parsed, ch);
  const ti = ch.time ?? parsed.timeIdx;
  const afterStart = new Set();
  let running = null, startT = null, closedSinceStart = false, lastRpmT = null;
  for (const row of parsed.rows) {
    const t = num(row, ti), rpm = num(row, ch.rpm);
    if (t !== null && lastRpmT !== null && t - lastRpmT > R.gapSec) running = false;
    if (rpm !== null) {
      const now = rpm >= R.runningRpm;
      if (now && running === false) { startT = t; closedSinceStart = false; }
      running = now; lastRpmT = t;
    }
    if (loop?.(row)?.closed) closedSinceStart = true;
    if (startT !== null && t !== null && !closedSinceStart && t - startT <= R.warmupSec) afterStart.add(row);
  }
  return (status, row) => {
    if (status?.reason !== "notReady") return false;
    if (afterStart.has(row)) return true;
    const ect = num(row, ch.ect);
    return threshold === null || ect === null || ect < threshold;
  };
}

// The inference the app used before it could read the status channel, kept as
// a cross-check: a status channel that is misconfigured, mislabelled or badly
// lagging shows up as disagreement with what the PCM was commanding.
// Two disagreements are the status being RIGHT and the inference wrong, so
// they are counted as explained rather than as evidence against the channel:
// open loop at stoich while the O2 sensors are not ready, and decel fuel cut
// ("OL - Accel/Decel") with stoich still commanded. Counting them fired the
// warning at 19.5% on a log with a healthy status channel.
export function crossCheckLoop(parsed, ch, opts = {}) {
  const loop = makeLoopReader(parsed, ch);
  if (!loop || ch.commandedAfr === undefined) return null;
  const header = parsed.headers[ch.commandedAfr];
  const scale = (opts.scales || resolveScales(parsed, ch, opts)).cmd;
  const pcm = scale.scale === "afr" ? resolveStoichs(parsed, ch, opts).pcm : null;
  if (!["lambda", "eq", "afr"].includes(scale.scale) || (scale.scale === "afr" && !pcm)) return null;

  let rows = 0, agree = 0, statusClosedInferredOpen = 0, statusOpenInferredClosed = 0,
      notReadyAtStoich = 0, decelAtStoich = 0, notReadyRich = 0, unreadable = 0;
  const unreadableValues = new Set();
  for (const row of parsed.rows) {
    const raw = row[ch.closedLoop];
    if (raw === null || raw === undefined || raw === "") continue;
    const s = loop(row);
    if (!s) { unreadable++; if (unreadableValues.size < 5) unreadableValues.add(String(raw)); continue; }
    const cmd = toLambda(num(row, ch.commandedAfr), scale.scale, pcm?.value);
    if (cmd === null) continue;
    rows++;
    const inferredClosed = Math.abs(cmd - 1) <= 0.01;
    if (inferredClosed === s.closed) agree++;
    else if (s.closed) statusClosedInferredOpen++;
    else if (s.reason === "notReady") notReadyAtStoich++;
    else if (s.reason === "accelDecel") decelAtStoich++;
    else statusOpenInferredClosed++;
    if (s.reason === "notReady" && cmd < 0.98) notReadyRich++;
  }
  if (!rows && !unreadable) return null;
  const explained = notReadyAtStoich + decelAtStoich;
  const unexplained = statusClosedInferredOpen + statusOpenInferredClosed;
  const disagreePct = rows ? +(unexplained / rows * 100).toFixed(1) : null;
  const limit = opts.loopDisagreePct ?? 5;
  return {
    channel: parsed.headers[ch.closedLoop], commandedChannel: header,
    rows, agree, agreementPct: rows ? +(agree / rows * 100).toFixed(1) : null,
    explained, unexplained,
    consistentPct: rows ? +((agree + explained) / rows * 100).toFixed(1) : null,
    disagreePct, limitPct: limit, suspect: disagreePct !== null && disagreePct > limit,
    statusClosedInferredOpen, statusOpenInferredClosed, notReadyAtStoich, decelAtStoich, notReadyRich,
    unreadable, unreadableValues: [...unreadableValues],
    basis: "inferred closed loop = commanded within 1% of stoichiometric",
  };
}

// ---------- rows the PCM never sent ----------
// A logger can go on writing rows after the PCM has stopped answering. One
// real log carried 4.8 minutes of engine data and then 60.3 minutes of
// byte-identical rows with the key off: module voltage 0 V, RPM held at its
// last value of 834.75. Analysed as data, those rows produced a VE
// "correction" of ×0.4975 from 102,449 samples of nothing.
export const PCM_SILENCE = {
  minModuleVolts: 8,    // below this the PCM is powering down or off (cranking stays above ~9.5 V)
  frozenSec: 30,        // every channel unchanged this long → not live data
  minFrozenChannels: 4, // a log of a few flags can legitimately sit still
};

export function findPcmSilence(parsed, ch, channelUnits, opts = {}) {
  const P = { ...PCM_SILENCE, ...(opts.pcmSilence || {}) };
  const dead = new Set();
  let voltageRows = 0;
  const vIdx = ch.moduleVoltage;
  const vUsable = vIdx !== undefined && channelUnits.moduleVoltage?.unit === "V";
  if (vUsable) parsed.rows.forEach((r, i) => {
    const v = num(r, vIdx);
    if (v !== null && v < P.minModuleVolts) { dead.add(i); voltageRows++; }
  });

  const ti = ch.time ?? parsed.timeIdx ?? 0;
  const dataCols = parsed.headers.map((_, k) => k).filter(k => k !== ti);
  const frozenRuns = [];
  let frozenRows = 0;
  if (dataCols.length >= P.minFrozenChannels) {
    const same = (a, b) => dataCols.every(k => a[k] === b[k]);
    const live = r => dataCols.some(k => r[k] !== null && r[k] !== undefined && r[k] !== "");
    const close = (a, b) => {
      const t0 = num(parsed.rows[a], ti), t1 = num(parsed.rows[b], ti);
      if (b > a && t0 !== null && t1 !== null && t1 - t0 >= P.frozenSec && live(parsed.rows[a])) {
        // the first row of the run is the last real reading — keep it
        // counted whether or not the voltage rule already caught them — the
        // two are independent evidence, and the total below is de-duplicated
        for (let i = a + 1; i <= b; i++) { frozenRows++; dead.add(i); }
        frozenRuns.push({ from: t0, to: t1, rows: b - a });
      }
    };
    let start = 0;
    for (let i = 1; i < parsed.rows.length; i++)
      if (!same(parsed.rows[i], parsed.rows[i - 1])) { close(start, i - 1); start = i; }
    close(start, parsed.rows.length - 1);
  }
  return {
    dead, rows: dead.size, voltageRows, frozenRows, frozenRuns,
    voltageChannel: vUsable ? parsed.headers[vIdx] : null,
    minModuleVolts: P.minModuleVolts, frozenSec: P.frozenSec,
  };
}

// ---------- wideband validity ----------
// A wideband controller that is off or still heating is not reporting a
// mixture. Over the MPVI's analog input the AEM read 7.3125 AFR (λ 0.497)
// with no power, then λ 0.50–0.53 for 27 s after key-on while it heated —
// and those samples became "190 power-enrichment samples at λ 0.526" and VE
// multipliers of ×0.5. No running engine sits below λ 0.60, so a reading
// below that is the controller, not the engine. Rich is the side to bound:
// a reading pegged LEAN may be the engine and must stay visible.
export const WIDEBAND_VALID = {
  minLambda: 0.6,
  settleSec: 2,         // ignore this long after an invalid stretch ends
};

export function makeWidebandReader(parsed, ch, scale, stoich, opts = {}) {
  const W = { ...WIDEBAND_VALID, ...(opts.widebandValid || {}) };
  const ti = ch.time ?? parsed.timeIdx;
  const values = new Map();
  const stats = { implausible: 0, settling: 0, minLambda: W.minLambda, settleSec: W.settleSec, runs: [] };
  let lastBad = null;
  for (const row of parsed.rows) {
    const l = toLambda(num(row, ch.widebandAfr), scale, stoich);
    if (l === null) continue;
    const t = num(row, ti);
    if (l < W.minLambda) {
      stats.implausible++;
      if (t !== null) {
        const r = stats.runs.at(-1);
        if (r && t - r.tEnd <= 1) r.tEnd = t; else stats.runs.push({ t, tEnd: t });
        lastBad = t;
      }
      continue;
    }
    if (t !== null && lastBad !== null && t - lastBad < W.settleSec) { stats.settling++; continue; }
    values.set(row, l);
  }
  const delay = (opts.widebandDelayMs || 0) / 1000;
  if (!delay || ti === undefined || ti < 0) return { read: row => values.get(row) ?? null, source: row => row, stats, delayMs: 0 };
  // Compensate the sensor's delay: the mixture made at time t reaches the
  // wideband at t + delay, so row t is paired with the reading taken then.
  // A row with no reading within 0.25 s of that moment gets none — a session
  // break or the end of the log, never a reading from somewhere else.
  const rows = parsed.rows, shifted = new Map(), source = new Map();
  let j = 0;
  for (let i = 0; i < rows.length; i++) {
    const t = num(rows[i], ti);
    if (t === null) continue;
    const want = t + delay;
    while (j < rows.length && !(num(rows[j], ti) >= want)) j++;
    if (j >= rows.length) break;
    // the NEAREST row (a tie goes to the earlier one): taking the next row
    // instead rounded a 150 ms shift up to 200 on a 100 ms grid
    let k = j;
    const prevT = j > 0 ? num(rows[j - 1], ti) : null;
    if (prevT !== null && want - prevT <= num(rows[j], ti) - want + 1e-6) k = j - 1;
    if (Math.abs(num(rows[k], ti) - want) > 0.25) continue;
    source.set(rows[i], rows[k]);
    const v = values.get(rows[k]);
    if (v !== undefined) shifted.set(rows[i], v);
  }
  // source(row): the row whose wideband reading belongs to this one, for
  // anything that reads the column itself (math channels)
  return { read: row => shifted.get(row) ?? null, source: row => source.get(row) ?? null, stats, delayMs: Math.round(delay * 1000) };
}

// ---------- wideband delay ----------
// The exhaust takes time to reach the sensor, and the controller time to
// answer: a wideband reports the mixture of a few hundred milliseconds ago.
// Compared with commanded λ on the SAME row, every step into enrichment reads
// lean until the sensor catches up — on a log of short enrichment stabs, that
// alone can look like a lean engine. MegaLogViewer has a "wideband delay"
// setting for the same reason.
//
// Measured, not assumed, from the log's own enrichment entries: the moment the
// PCM's command drops from stoichiometric to rich and stays there, and the
// moment the wideband has covered half of its own step. Halfway along the
// sensor's OWN step makes the timing independent of how rich it settles — a
// sensor that ends 6 % lean of command still times correctly.
//
// The command's own timestamp is not exact. HP Tuners logged commanded λ every
// ~230 ms against the AEM's 10 ms on a real log, and the wideband moved rich
// 0.1 s BEFORE the commanded sample that showed the step: the PCM had changed
// its command somewhere in the gap. So the step is placed in the middle of
// the gap since the previous commanded sample, and the result carries ± half
// that interval — a delay smaller than that cannot be told from zero.
//
// Two numbers come out. The sensor's delay is reported. The shift APPLIED is
// measured from the logged command instead, because that is what each row is
// compared with: between samples the command is held, so on the rows it runs
// late by about half an interval, and pairing them needs that much less shift.
export const WIDEBAND_DELAY = {
  minEvents: 3,          // fewer entries than this and no delay is applied
  beforeSec: 1,          // stoichiometric for this long before the entry
  holdSec: 2,            // and rich for at least this long after it
  settleFromSec: 1,      // the sensor's settled reading: from here…
  settleToSec: 2,        // …to here after the entry
  minStep: 0.03,         // λ the sensor must move for an entry to count
  maxSec: 2,             // a longer apparent delay is not a delay
  // Widebands answer within a few hundred ms. A longer measured lag is as
  // likely an engine that really runs lean at the start of every enrichment,
  // and shifting it away would hide the very thing to look for.
  maxAutoSec: 0.7,
};

// One sentence, shared by the screen and the saved report.
export function delaySummary(d) {
  if (!d) return "";
  if (d.manual) return d.ms
    ? `Wideband delay: ${d.ms} ms, set by hand. Each row is paired with the wideband reading ${d.ms} ms later.`
    : "Wideband delay: compensation is off (set to 0). Measured and commanded λ are compared on the same row.";
  if (d.ms === null) return `Wideband delay: not measured, because ${d.reason}. Not compensated, so the first moments of each step into enrichment can read lean. Set it by hand if you know it.`;
  const what = `Wideband delay: ${d.ms} ms${d.plusMinusMs ? ` ± ${d.plusMinusMs} ms` : ""}, measured from ${d.events} steps into enrichment (each ${d.rangeMs[0]}–${d.rangeMs[1]} ms).`;
  if (d.tooLong) return `${what} That is too long for sensor delay. Either the sensor is slow, or the engine really runs lean at the start of every enrichment. Not compensated, so nothing is hidden. Set it by hand only if you know the sensor is that slow.`;
  const small = d.belowResolution ? " That is too small to tell from zero in this log, so it cannot explain a lean reading that lasts longer." : "";
  const applied = d.applied
    ? ` Each row is paired with the wideband reading ${d.applied} ms later, so a step into enrichment does not read lean while the sensor catches up.${d.applied !== d.ms ? " The shift is shorter than the delay because commanded λ is logged less often and already runs late." : ""}`
    : " No shift is needed to line the rows up.";
  return what + small + applied;
}

export function estimateWidebandDelay(parsed, ch, scales, stoichs, opts = {}, cmdIntervalSec = 0) {
  const D = { ...WIDEBAND_DELAY, ...(opts.widebandDelayLimits || {}) };
  const none = reason => ({ ms: null, applied: 0, events: 0, reason });
  if (ch.widebandAfr === undefined) return none("no wideband channel");
  if (ch.commandedAfr === undefined) return none("no commanded-mixture channel to time the sensor against");
  const ti = ch.time ?? parsed.timeIdx;
  if (ti === undefined || ti < 0) return none("no time column");
  const raw = makeWidebandReader(parsed, ch, scales?.wb?.scale, stoichs?.wb?.value, { ...opts, widebandDelayMs: 0 });
  const T = [], C = [], W = [];
  for (const row of parsed.rows) {
    const t = num(row, ti);
    if (t === null) continue;
    T.push(t);
    C.push(toLambda(num(row, ch.commandedAfr), scales?.cmd?.scale, stoichs?.pcm?.value));
    W.push(raw.read(row));
  }
  const med = a => { const v = a.filter(x => x !== null).sort((x, y) => x - y); return v.length ? v[v.length >> 1] : null; };
  const span = (from, to, arr) => { const out = []; for (let k = 0; k < T.length; k++) if (T[k] >= from && T[k] <= to) out.push(arr[k]); return out; };
  const delays = [], shifts = [];
  for (let i = 1; i < T.length; i++) {
    if (C[i] === null || C[i - 1] === null || !(C[i - 1] >= 0.98 && C[i] < 0.98)) continue;
    const t0 = T[i], tLo = t0 - cmdIntervalSec;    // the command changed in (tLo, t0]
    const before = span(t0 - D.beforeSec, t0 - 1e-6, C), after = span(t0, t0 + D.holdSec, C);
    if (!before.length || before.some(c => c === null || c < 0.98)) continue;
    if (!after.length || after.some(c => c === null || c >= 0.98) || T.at(-1) < t0 + D.holdSec) continue;
    const w0 = med(span(tLo - D.beforeSec, tLo, W)), w1 = med(span(t0 + D.settleFromSec, t0 + D.settleToSec, W));
    if (w0 === null || w1 === null || w0 - w1 < D.minStep) continue;
    const mid = (w0 + w1) / 2;
    let i0 = i; while (i0 > 0 && T[i0 - 1] > tLo) i0--;
    for (let k = i0; k < T.length && T[k] <= t0 + D.maxSec; k++) {
      if (W[k] === null || W[k] > mid) continue;
      // linear between the last reading above halfway and this one
      let tc = T[k];
      for (let b = k - 1; b >= i0 - 1 && b >= 0; b--) {
        if (W[b] === null) continue;
        if (W[b] > mid) tc = T[b] + (T[k] - T[b]) * (W[b] - mid) / (W[b] - W[k]);
        break;
      }
      delays.push(Math.max(0, tc - (t0 - cmdIntervalSec / 2)));
      shifts.push(tc - t0);
      break;
    }
  }
  if (delays.length < D.minEvents)
    return none(`only ${delays.length} clean step${delays.length === 1 ? "" : "s"} into enrichment (stoichiometric for ${D.beforeSec} s, then rich for ${D.holdSec} s or more) — ${D.minEvents} are needed to measure it`);
  delays.sort((a, b) => a - b); shifts.sort((a, b) => a - b);
  const ms = Math.round(delays[delays.length >> 1] * 1000 / 10) * 10;
  // never a negative shift: a wideband that seems to LEAD the command is the
  // command's logging, not a sensor that sees the future
  // On a resampled log the shift is a whole number of rows, and a half rounds
  // DOWN — the smaller shift, never more compensation than was measured.
  const grid = parsed.resampled?.intervalMs ? parsed.resampled.intervalMs / 1000 : 0;
  const rawShift = shifts[shifts.length >> 1];
  const applied = Math.max(0, grid ? Math.round((Math.ceil(rawShift / grid - 0.5 - 1e-9)) * grid * 1000)
                                   : Math.round(rawShift * 1000 / 10) * 10);
  const plusMinus = Math.round(cmdIntervalSec * 1000 / 2);
  const tooLong = ms > D.maxAutoSec * 1000;
  return { ms, applied: tooLong ? 0 : applied, tooLong, events: delays.length, plusMinusMs: plusMinus,
           rangeMs: [Math.round(delays[0] * 1000), Math.round(delays.at(-1) * 1000)],
           belowResolution: ms <= plusMinus,
           basis: `measured: median of ${delays.length} steps into enrichment, from the command changing to the wideband reaching halfway to its new reading` +
             (plusMinus ? `; commanded λ was logged every ${Math.round(cmdIntervalSec * 1000)} ms, so ± ${plusMinus} ms` : "") };
}

// ---------- filtering ----------
// Trim data is only meaningful warmed up, in closed loop, out of power
// enrichment, at steady state. Everything else is noise that will happily
// produce a confident, wrong correction.
export const DEFAULT_FILTERS = {
  minEct: 160,
  minEctUnit: "°F",   // the threshold's OWN unit — converted to the log's unit before comparing
  maxTpsDelta: 2,     // % change between samples — steady state
  maxRpmDelta: 200,   // RPM change between samples
  // Compare against everything within this window, not just the previous row.
  // Channels log at their own intervals (TPS every 200 ms here) on a 100 ms
  // grid, so a throttle ramp is a jump followed by a HELD row — and the held
  // row has a delta of exactly zero. Comparing one row back let ~9% of
  // transient rows into the trim statistics on a real log.
  transientWindowMs: 300,
  minRpm: 500,        // running
  requireClosedLoop: true,
  excludePe: true,
};

// The PCM can stop correcting while its status still reads closed loop, as on
// deceleration, and every trim then sits at exactly 0. Averaged in, those rows
// make a wrong table look right. A trim crossing zero only touches it, so a zero
// counts once held this long, and for this many of the channel's own readings.
export const TRIM_IDLE = { minSec: 0.5, updates: 2 };
function idleTrimRows(parsed, ch) {
  const idle = new Set(), stft = ch.stft === undefined ? [] : [].concat(ch.stft);
  // long-term trim alone can rest at 0 for minutes and be right
  if (!stft.length || ch.time === undefined) return idle;
  const all = stft.concat(ch.ltft === undefined ? [] : ch.ltft);
  const every = parsed.updateSec || updateIntervals(parsed, ch.time);
  const need = Math.max(TRIM_IDLE.minSec, TRIM_IDLE.updates * Math.max(...stft.map(i => every[i] || 0))) - 1e-6;
  let run = [];
  const close = () => {
    if (run.length > 1 && num(run.at(-1), ch.time) - num(run[0], ch.time) >= need) for (const r of run) idle.add(r);
    run = [];
  };
  for (const row of parsed.rows) {
    const vals = all.map(i => num(row, i)).filter(v => v !== null), t = num(row, ch.time);
    if (t === null || !vals.length || vals.some(v => v !== 0)) { close(); continue; }
    if (run.length && !(t >= num(run.at(-1), ch.time))) close();   // a new session
    run.push(row);
  }
  close();
  return idle;
}

export function filterRows(parsed, ch, opts = {}, channelUnits = {}, scales = null) {
  const f = { ...DEFAULT_FILTERS, ...opts };
  const kept = [];
  const warnings = [];
  // noData: a row carrying nothing at all (the gap between two logging
  // sessions, or after every channel has expired). It used to fall through to
  // "no trim data", which blamed the trims for rows that simply had no data.
  // incompleteTrim: both trim channels exist in this log but only one is live
  // on this row; summing it as if the other were zero biases the bin.
  // loopUnknown: the status channel is logged but has no reading on this row
  // (expired, or a value that is not a fuel system state) — not "open loop".
  const rejected = { noData: 0, cold: 0, openLoop: 0, loopUnknown: 0, powerEnrich: 0, transient: 0,
                     notRunning: 0, incompleteTrim: 0, noTrimData: 0, notCorrecting: 0 };
  const hasL = ch.ltft !== undefined && (!Array.isArray(ch.ltft) || ch.ltft.length > 0);
  const hasS = ch.stft !== undefined && (!Array.isArray(ch.stft) || ch.stft.length > 0);
  const keyRoles = ["rpm", "tps", "mafHz", "ect", "map"].map(r => ch[r]).filter(i => i !== undefined)
    .concat(hasL ? [].concat(ch.ltft) : [], hasS ? [].concat(ch.stft) : []);
  const windowSec = (f.transientWindowMs ?? 300) / 1000;
  const loop = makeLoopReader(parsed, ch), idle = idleTrimRows(parsed, ch);

  // Convert the threshold into whatever unit the log actually reports, rather
  // than converting every sample. If the log doesn't state a temperature unit
  // we DISABLE the filter and say so — guessing here silently threw away a
  // whole Celsius log before this was fixed.
  const ectReq = requireUnit(channelUnits, "ect", "temperature", f.minEctUnit, "coolant temperature");
  const ectUnit = ectReq.ok ? ectReq.unit : null;
  let ectThreshold = null;
  if (!ectReq.ok) {
    warnings.push(`${ectReq.reason} — the warmed-up filter was disabled rather than guessed. Add units to the channel name, or set the threshold manually.`);
  } else {
    ectThreshold = {
      value: +convert(f.minEct, f.minEctUnit, ectUnit).toFixed(1),
      unit: ectUnit,
      from: `${f.minEct} ${f.minEctUnit}`,
      converted: ectUnit !== f.minEctUnit,
    };
  }

  // Power enrichment with no PE flag and no closed-loop flag: commanded
  // mixture stands in. Commanding richer than stoich IS power enrichment, so
  // this is a sound proxy — but it is an inference, so it is only used when
  // both real flags are absent, and it is reported rather than assumed.
  let peProxy = null;
  if (f.excludePe && ch.pe === undefined && ch.closedLoop === undefined && ch.commandedAfr !== undefined) {
    const cmdHeader = parsed.headers[ch.commandedAfr];
    const s = (scales || resolveScales(parsed, ch, {})).cmd;
    // Commanded AFR is divided by the PCM's stoich, never a hardcoded 14.7:
    // this PCM uses 14.12, so 14.12/14.7 = 0.9605 read every closed-loop row
    // as enrichment and the trim analysis kept 1 row of 21,078.
    const pcm = s.scale === "afr" ? resolveStoichs(parsed, ch, opts).pcm : null;
    if (s.scale === "afr" && !pcm) {
      warnings.push(`“${cmdHeader}” is commanded AFR but the PCM's stoichiometric ratio could not be established from this log, so it was not used to detect power enrichment. Set it under the wideband options to enable this.`);
    } else if (s.scale === "lambda" || s.scale === "eq" || s.scale === "afr") {
      const rich = v => (s.scale === "eq" ? v > 1.02 : s.scale === "afr" ? v / pcm.value < 0.98 : v < 0.98);
      peProxy = { column: cmdHeader, scale: s.scale, basis: s.basis, test: rich };
      warnings.push(`No power-enrichment or closed-loop flag in this log, so “${cmdHeader}” was used to detect PE instead: any sample commanding richer than stoichiometric is treated as power enrichment (${s.basis}). This is an inference — log Fuel System Status or a PE flag to remove the guesswork.`);
    }
  }

  for (let i = 0; i < parsed.rows.length; i++) {
    const row = parsed.rows[i];
    if (keyRoles.length && keyRoles.every(k => num(row, k) === null)) { rejected.noData++; continue; }
    if (peProxy) {
      const c = num(row, ch.commandedAfr);
      if (c !== null && peProxy.test(c)) { rejected.powerEnrich++; continue; }
    }
    const rpm = num(row, ch.rpm);
    if (rpm !== null && rpm < f.minRpm) { rejected.notRunning++; continue; }

    const ect = num(row, ch.ect);
    if (ectThreshold && ect !== null && ect < ectThreshold.value) { rejected.cold++; continue; }

    if (f.requireClosedLoop && loop) {
      const s = loop(row);
      if (!s) { rejected.loopUnknown++; continue; }
      if (!trimsValid(s)) { rejected.openLoop++; continue; }
    }
    if (f.excludePe && ch.pe !== undefined && isOn(row[ch.pe])) { rejected.powerEnrich++; continue; }

    // Look back across the whole window. Null-safe: a missing value is not a
    // zero, and treating it as one manufactured huge deltas against real data.
    const tNow = num(row, ch.time);
    let moved = false;
    for (let k = i - 1; k >= 0; k--) {
      const q = parsed.rows[k];
      const tq = num(q, ch.time);
      if (tNow !== null && tq !== null) { if (tNow - tq > windowSec) break; }
      else if (i - k > 1) break;              // no time column: previous row only
      const a1 = num(row, ch.tps), b1 = num(q, ch.tps);
      const a2 = rpm, b2 = num(q, ch.rpm);
      if ((a1 !== null && b1 !== null && Math.abs(a1 - b1) > f.maxTpsDelta) ||
          (a2 !== null && b2 !== null && Math.abs(a2 - b2) > f.maxRpmDelta)) { moved = true; break; }
    }
    if (moved) { rejected.transient++; continue; }

    const ltft = avgOf(row, ch.ltft), stft = avgOf(row, ch.stft);
    if (ltft === null && stft === null) { rejected.noTrimData++; continue; }
    if (hasL && hasS && (ltft === null) !== (stft === null)) { rejected.incompleteTrim++; continue; }
    if (idle.has(row)) { rejected.notCorrecting++; continue; }

    kept.push({ row, ltft: ltft ?? 0, stft: stft ?? 0, total: (ltft ?? 0) + (stft ?? 0) });
  }
  if (rejected.notCorrecting && !kept.length)
    warnings.push(`Every usable trim in this log sat at exactly 0 %, so the PCM was not correcting the fuel, or the channel was not reporting. That does not mean the tables are right.`);
  return { kept, rejected, filters: f, totalRows: parsed.rows.length, ectThreshold, warnings,
           peProxy: peProxy ? { column: peProxy.column, scale: peProxy.scale, basis: peProxy.basis } : null };
}

// ---------- 1D binning: trim vs a chosen axis (MAF Hz by default) ----------
export function binByAxis(kept, ch, axisRole = "mafHz", binSize = 500, minSamples = 20) {
  const axisIdx = ch[axisRole];
  if (axisIdx === undefined) return { error: `no ${axisRole} channel found in this log` };
  const bins = new Map();
  for (const k of kept) {
    const x = num(k.row, axisIdx);
    if (x === null) continue;
    const key = Math.floor(x / binSize) * binSize;
    if (!bins.has(key)) bins.set(key, { from: key, to: key + binSize, n: 0, ltft: 0, stft: 0, total: 0 });
    const b = bins.get(key);
    b.n++; b.ltft += k.ltft; b.stft += k.stft; b.total += k.total;
  }
  return {
    binSize, minSamples, axis: axisRole,
    bins: [...bins.values()].sort((a, b) => a.from - b.from).map(b => ({
      from: b.from, to: b.to, n: b.n,
      avgLtft: +(b.ltft / b.n).toFixed(2),
      avgStft: +(b.stft / b.n).toFixed(2),
      avgTotal: +(b.total / b.n).toFixed(2),
      // Positive trim = PCM adding fuel = MAF under-reporting airflow, so the
      // MAF table value for this cell should go UP by the same proportion.
      suggestedPct: +(b.total / b.n).toFixed(1),
      multiplier: +((100 + b.total / b.n) / 100).toFixed(4),
      enoughData: b.n >= minSamples,
    })),
  };
}

// The load axis must be binned in the units the CALIBRATION TABLE uses, not the
// units the log happened to record. GM VE and spark tables are indexed in kPa;
// this car logs manifold pressure in psi, so a 10-unit bin — correct for kPa —
// collapsed the entire 11–97 kPa range into two rows, 0 and 10 psi. Every
// load-resolved map was effectively one-dimensional and said nothing.
//
// Returns a function converting this channel's values to kPa, or null when the
// log does not state a unit — in which case we bin raw and say so, rather than
// guessing, exactly as the coolant threshold does.
export function loadToKpa(channelUnits, role = "map") {
  const r = requireUnit(channelUnits, role, "pressure", "kPa", "manifold pressure");
  return r.ok ? r.convert : null;
}

// ---------- 2D heat map: average value over an X/Y grid ----------
// yScale converts the Y value before binning (see loadToKpa).
export function heatmap(kept, ch, xRole, yRole, xBin, yBin, minSamples = 5, yScale = null, secOf = null) {
  const xi = ch[xRole], yi = ch[yRole];
  if (xi === undefined || yi === undefined) return { error: `need both ${xRole} and ${yRole} in the log` };
  const cells = new Map();
  for (const k of kept) {
    const x = num(k.row, xi);
    let y = num(k.row, yi);
    if (x === null || y === null) continue;
    if (yScale) y = yScale(y);
    const xk = Math.floor(x / xBin) * xBin, yk = Math.floor(y / yBin) * yBin;
    const key = `${xk}|${yk}`;
    if (!cells.has(key)) cells.set(key, { x: xk, y: yk, n: 0, sec: 0, sum: 0 });
    const c = cells.get(key);
    c.n++; c.sum += k.total; c.sec += secOf?.get(k.row) ?? 0;
  }
  const list = [...cells.values()].map(c => ({ x: c.x, y: c.y, n: c.n, ...(secOf ? { sec: +c.sec.toFixed(2) } : {}), avg: +(c.sum / c.n).toFixed(2), enoughData: c.n >= minSamples }));
  return {
    xRole, yRole, xBin, yBin, minSamples, cells: list,
    xs: [...new Set(list.map(c => c.x))].sort((a, b) => a - b),
    ys: [...new Set(list.map(c => c.y))].sort((a, b) => b - a),
  };
}

// ---------- wideband ----------
// Three scales are in play and two of them look identical in a log:
//   AFR    ~10–20      (gasoline; scale is fuel-dependent)
//   lambda ~0.7–1.3    1.0 = stoich, BELOW 1 = rich
//   EQ     ~0.7–1.4    1.0 = stoich, ABOVE 1 = rich   (GM's commanded EQ = 1/lambda)
// lambda and EQ cannot be told apart by range, so: use the unit in the header
// if it states one, otherwise infer AFR-vs-ratio from magnitude and SAY which
// assumption was made. Never quietly pick between lambda and EQ.
export function detectScale(header, sampleValues) {
  const full = String(header || "");
  // A declared unit outranks the channel name. Real case: an AEM channel named
  // "WB EQ Ratio 1" whose logged unit is λ — the name and the unit disagree,
  // and believing the name would inverse the mixture (λ 0.85 is rich, EQ 0.85
  // is lean). The unit comes from the logging tool; the name is user-typed.
  // PCM Logger's "(EQR)" is a stated unit too, 14.7 ÷ AFR, so above 1.00 = rich
  const UNIT = /\s*(?:\[([^\]]+)\]|\((eqr)\))\s*$/i, stated = full.match(UNIT);
  const declared = (stated?.[1] ?? stated?.[2])?.trim().toLowerCase() || null;
  const name = full.replace(UNIT, "").toLowerCase();
  const fromUnit = declared === null ? null
    : /^(λ|lambda)$/.test(declared) ? "lambda"
    : /^(eq|equiv)/.test(declared) ? "eq"
    : /^afr$/.test(declared) ? "afr" : null;
  const fromName = /\blambda\b|λ/.test(name) ? "lambda"
    : /\beq\b|equiv/.test(name) ? "eq"
    : /\bafr\b/.test(name) ? "afr" : null;

  if (fromUnit) {
    return fromName && fromName !== fromUnit
      ? { scale: fromUnit, basis: `declared unit “${declared}” — note the channel name says ${fromName.toUpperCase()}; the unit was trusted`, nameConflict: { name: fromName, unit: fromUnit } }
      : { scale: fromUnit, basis: `declared unit “${declared}”` };
  }
  // A NAME saying "equivalence ratio" does not say which way it runs. SAE
  // J1979 calls its commanded λ the "equivalence ratio" — HP Tuners logs it as
  // "Equivalence Ratio Commanded", below 1 rich — while GM's enhanced EQ is
  // fuel/air, above 1 rich. Believing the name inverted the mixture on any log
  // exported without units. resolveScales() decides it from the data instead.
  if (fromName === "eq")
    return { scale: "ratio-ambiguous", nameHint: "eq",
             basis: "the name says equivalence ratio but no unit is stated — λ and EQ run in opposite directions",
             assumedLambda: true };
  if (fromName) return { scale: fromName, basis: "stated in the channel name" };
  const vals = sampleValues.filter(Number.isFinite);
  if (!vals.length) return { scale: null, basis: "no numeric samples" };
  const med = vals.slice().sort((a, b) => a - b)[Math.floor(vals.length / 2)];
  if (med > 5) return { scale: "afr", basis: `from the size of the values, median ${med.toFixed(2)}` };
  return { scale: "ratio-ambiguous", basis: `values near 1.0 (median ${med.toFixed(3)}) — could be lambda or EQ; assuming lambda`, assumedLambda: true };
}

// ---------- the two stoichs ----------
// An AFR number is only meaningful alongside the stoichiometric ratio it was
// produced with, and a log carries AFRs produced with TWO different ones:
//
//   wideband AFR   = measured lambda x the CONTROLLER's display stoich.
//                    Lambda is what the sensor measures; the AFR shown is a
//                    presentation choice. a CAN wideband controller and most controllers
//                    default to 14.7 regardless of the fuel in the tank.
//   commanded AFR  = commanded lambda x the PCM's stoich. This car's PCM uses
//                    14.12 — derived from 7,024 paired closed-loop samples.
//
// Using one number for both is what broke. With only an AFR commanded channel,
// 14.12 / 14.7 = lambda 0.9605 in closed loop, so every closed-loop row read as
// power enrichment: trim analysis kept 1 row of 21,078, and the VE grid —
// silently — computed corrections from closed-loop cruise data.
//
// The fuel in the tank affects neither conversion. It is used only to turn a
// lambda back into an AFR for display.
export const WIDEBAND_DEFAULT_STOICH = 14.7;

export function resolveStoichs(parsed, ch, opts = {}) {
  const wb = opts.widebandStoich != null
    ? { value: +opts.widebandStoich, basis: "set manually" }
    : { value: WIDEBAND_DEFAULT_STOICH,
        basis: "controller default (14.7 gasoline display) — set it if your wideband displays another fuel" };
  if (opts.pcmStoich != null) return { wb, pcm: { value: +opts.pcmStoich, basis: "set manually" } };

  const sample = i => parsed.rows.map(r => num(r, i)).filter(v => v !== null);
  let lam = null, afr = null;
  for (const i of (detectCandidates(parsed.headers).commandedAfr || [])) {
    const s = detectScale(parsed.headers[i], sample(i).slice(0, 400));
    // at stoich λ and EQ are both 1.00, so direction does not matter here
    if (!lam && (s.scale === "lambda" || s.scale === "eq" || s.scale === "ratio-ambiguous")) lam = { i, scale: s.scale };
    if (!afr && s.scale === "afr") afr = { i };
  }
  if (!afr) return { wb, pcm: null };          // nothing commanded in AFR: nothing to convert

  // Best: the PCM states both, so its stoich is simply AFR / lambda.
  if (lam) {
    const ratios = [];
    for (const r of parsed.rows) {
      const a = num(r, afr.i), l0 = num(r, lam.i);
      if (a === null || l0 === null || l0 === 0) continue;
      // key on, engine off: commanded AFR shows a priming figure (5.4 on this
      // car) while commanded λ sits at 1.00 — not a stoich pair
      const rpm = num(r, ch.rpm);
      if (rpm !== null && rpm < 400) continue;
      const l = lam.scale === "eq" ? 1 / l0 : l0;
      if (Math.abs(l - 1) <= 0.02) ratios.push(a / l);   // closed-loop pairs only
    }
    if (ratios.length >= 20) {
      ratios.sort((x, y) => x - y);
      const v = ratios[Math.floor(ratios.length / 2)];
      return { wb, pcm: { value: +v.toFixed(3),
        basis: `derived from ${ratios.length} closed-loop samples: commanded AFR / commanded λ` } };
    }
  }
  // Otherwise: in closed loop the PCM commands exactly stoich, so the most
  // common commanded AFR there IS the stoich. Only rows that can be closed loop
  // count. Taken over the whole log, a short log that was mostly a pull gave
  // the pull's own 12.5 as "stoich", so the target read as λ 1.00 and an engine
  // 7 % lean of it raised nothing.
  const loop = makeLoopReader(parsed, ch), hasTps = ch.tps !== undefined, hasPe = ch.pe !== undefined;
  if (!loop && !hasTps && !hasPe) return { wb, pcm: null };   // nothing tells cruise from a pull
  const vals = parsed.rows.filter(r => {
    const rpm = num(r, ch.rpm), tps = num(r, ch.tps);
    return !(rpm !== null && rpm < 400) && !(hasPe && isOn(r[ch.pe])) && !(tps !== null && tps >= 50)
      && !(loop && loop(r)?.closed === false);
  }).map(r => num(r, afr.i)).filter(v => v !== null);
  if (vals.length >= 20) {
    const counts = new Map();
    for (const v of vals) { const k = v.toFixed(2); counts.set(k, (counts.get(k) || 0) + 1); }
    const [mode, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    // Nothing is commanded leaner than stoich for long, so if a leaner value
    // is common this plateau is enrichment, not stoich.
    const leaner = sample(afr.i).filter(v => v > +mode * 1.03).length;
    if (n / vals.length >= 0.4 && leaner < vals.length * 0.1)
      return { wb, pcm: { value: +mode,
        basis: `inferred: ${(100 * n / vals.length).toFixed(0)}% of commanded AFR outside enrichment sits at ${mode}, the closed-loop plateau` } };
  }
  return { wb, pcm: null };                    // refuse rather than assume 14.7
}

/** Everything is compared in lambda: 1.0 = stoich, <1 rich, >1 lean. */
export function toLambda(value, scale, stoich) {
  if (value == null || !Number.isFinite(value)) return null;
  if (scale === "afr") return stoich ? value / stoich : null;   // unknown stoich: refuse
  if (scale === "eq") return value === 0 ? null : 1 / value;
  return value;                       // lambda, or ratio assumed to be lambda
}

// ---------- λ or EQ, from the data ----------
// A ratio channel with no unit is λ (below 1 rich) or EQ (above 1 rich), and
// guessing wrong inverts every lean/rich verdict. Physics settles it where the
// log allows; only with no evidence at all is λ assumed, and said so loudly.
//   commanded: a paired commanded-AFR channel moves WITH λ and AGAINST EQ;
//              and no PCM commands lean at wide-open throttle.
//   wideband:  a narrowband O2 reading rich (> 0.6 V) means λ is lower; and
//              when the PCM commands rich, measured λ goes down.
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const cv = a => { const m = mean(a); return Math.sqrt(mean(a.map(v => (v - m) ** 2))) / Math.abs(m); };

function resolveCommandedRatio(parsed, ch, s) {
  const x = ch.commandedAfr;
  const others = (detectCandidates(parsed.headers).commandedAfr || []).filter(i => i !== x);
  for (const a of others) {
    const sa = detectScale(parsed.headers[a], parsed.rows.map(r => num(r, a)).filter(v => v !== null).slice(0, 400));
    if (sa.scale !== "afr") continue;
    // Stoich rows stay in: they are what gives the ratio something to vary
    // against. With no variation both products are constant and prove nothing.
    const q = [], p = [], vs = [];
    for (const r of parsed.rows) {
      const v = num(r, x), afr = num(r, a), rpm = num(r, ch.rpm);
      if (v === null || afr === null || v <= 0 || (rpm !== null && rpm < 400)) continue;
      q.push(afr / v); p.push(afr * v); vs.push(v);
    }
    if (q.length >= 20 && cv(vs) >= 0.01) {
      const cq = cv(q), cp = cv(p);
      if (cq < 0.02 && cq < cp / 2.5) return { scale: "lambda", basis: `no unit stated; λ, because it moves with “${parsed.headers[a]}” (commanded AFR ÷ it varies ${(cq * 100).toFixed(2)}%, × it varies ${(cp * 100).toFixed(2)}%, over ${q.length} rows)`, resolved: true };
      if (cp < 0.02 && cp < cq / 2.5) return { scale: "eq", basis: `no unit stated; EQ, because it moves against “${parsed.headers[a]}” (commanded AFR × it varies ${(cp * 100).toFixed(2)}%, ÷ it varies ${(cq * 100).toFixed(2)}%, over ${p.length} rows)`, resolved: true };
    }
  }
  if (ch.tps !== undefined && unitFits("tps", parsed.headers[ch.tps]).declared) {
    const wot = [];
    for (const r of parsed.rows) {
      const t = num(r, ch.tps), v = num(r, x);
      if (t !== null && v !== null && t >= 80 && Math.abs(v - 1) > 0.02) wot.push(v);
    }
    if (wot.length >= 10) {
      const med = wot.slice().sort((a, b) => a - b)[wot.length >> 1];
      if (med < 1) return { scale: "lambda", basis: `no unit stated; λ, because it falls below 1.00 at wide-open throttle (median ${med.toFixed(3)} over ${wot.length} samples) and no PCM commands lean there`, resolved: true };
      return { scale: "eq", basis: `no unit stated; EQ, because it rises above 1.00 at wide-open throttle (median ${med.toFixed(3)} over ${wot.length} samples) and no PCM commands lean there`, resolved: true };
    }
  }
  return s;
}

// the upstream narrowband O2 sensors, read in volts whether logged in V or mV
const narrowbands = parsed => parsed.headers.map((header, i) => ({ header, i, unit: detectUnit(header)?.unit }))
  .filter(({ header, unit }) => /\bo2\b/i.test(header) && /(b(ank)?\s*[12]\s*s(ensor)?\s*1)\b|b[12]s1/i.test(header) && (unit === "V" || unit === "mV"))
  .map(({ header, i, unit }) => ({ header, read: row => { const v = num(row, i); return v === null ? null : unit === "mV" ? v / 1000 : v; } }));

function resolveWidebandRatio(parsed, ch, s, cmdScale, opts) {
  const x = ch.widebandAfr;
  const plausible = v => v > 0.55 && v < 1.8;       // either reading; excludes the off/heating floor
  const o2 = narrowbands(parsed);
  if (o2.length) {
    const hi = [], lo = [];
    for (const r of parsed.rows) {
      const v = num(r, x);
      const volts = o2.map(s => s.read(r)).filter(w => w !== null);
      if (v === null || !plausible(v) || !volts.length) continue;
      const o = mean(volts);
      if (o > 0.6) hi.push(v); else if (o < 0.3) lo.push(v);
    }
    if (hi.length >= 50 && lo.length >= 50) {
      const mh = mean(hi), ml = mean(lo);
      const what = `${mh.toFixed(3)} when the narrowband O2 sensors read rich vs ${ml.toFixed(3)} when they read lean`;
      if (mh < ml * 0.995) return { scale: "lambda", basis: `no unit stated; λ, because it reads lower when the O2 sensors say rich (${what})`, resolved: true };
      if (mh > ml * 1.005) return { scale: "eq", basis: `no unit stated; EQ, because it reads higher when the O2 sensors say rich (${what})`, resolved: true };
    }
  }
  if (ch.commandedAfr !== undefined && cmdScale && ["lambda", "eq", "afr"].includes(cmdScale.scale)) {
    const pcm = cmdScale.scale === "afr" ? resolveStoichs(parsed, ch, opts).pcm : null;
    const rich = [], stoich = [];
    for (const r of parsed.rows) {
      const v = num(r, x);
      const c = toLambda(num(r, ch.commandedAfr), cmdScale.scale, pcm?.value);
      if (v === null || c === null || !plausible(v)) continue;
      if (c < 0.95) rich.push(v); else if (Math.abs(c - 1) <= 0.01) stoich.push(v);
    }
    if (rich.length >= 10 && stoich.length >= 20) {
      const mr = mean(rich), ms = mean(stoich);
      const what = `${mr.toFixed(3)} while rich was commanded vs ${ms.toFixed(3)} at stoich`;
      if (mr < ms * 0.99) return { scale: "lambda", basis: `no unit stated; λ, because it falls when the PCM commands rich (${what})`, resolved: true };
      if (mr > ms * 1.01) return { scale: "eq", basis: `no unit stated; EQ, because it rises when the PCM commands rich (${what})`, resolved: true };
    }
  }
  return s;
}

export function resolveScales(parsed, ch, opts = {}) {
  const sample = i => parsed.rows.map(r => num(r, i)).filter(v => v !== null).slice(0, 400);
  const out = { cmd: null, wb: null };
  if (ch.commandedAfr !== undefined) {
    out.cmd = opts.commandedScale ? { scale: opts.commandedScale, basis: "set manually" }
      : detectScale(parsed.headers[ch.commandedAfr], sample(ch.commandedAfr));
    if (out.cmd.scale === "ratio-ambiguous") out.cmd = resolveCommandedRatio(parsed, ch, out.cmd);
  }
  if (ch.widebandAfr !== undefined) {
    out.wb = opts.widebandScale ? { scale: opts.widebandScale, basis: "set manually" }
      : detectScale(parsed.headers[ch.widebandAfr], sample(ch.widebandAfr));
    if (out.wb.scale === "ratio-ambiguous") out.wb = resolveWidebandRatio(parsed, ch, out.wb, out.cmd, opts);
  }
  return out;
}

// ---------- does the stated setup agree with the data? ----------
// A declared unit or a manual setting is believed, and until 0.50.0 nothing
// checked it. A commanded channel labelled λ but logging EQ turned a 10 % lean
// engine into "0 lean samples, −20.5 %". These checks never change a scale —
// they say, loudly, that the data contradicts it. Each is worded both ways,
// because a wideband reading lean while rich is commanded may be a wrong scale
// and may be an engine running out of fuel.
export const SETUP_CHECK = {
  minRows: 20,
  wbLeanerPct: 3,       // measured this much LEANER while rich is commanded
  o2Pct: 3,             // the same against the narrowbands, which switch faster than a wideband answers
  closedLoopPct: 2,     // wideband off λ 1.00 in closed loop by more than this
  closedLoopRows: 200,
};
export function checkMixtureSetup(parsed, ch, scales, stoichs, opts = {}) {
  const S = { ...SETUP_CHECK, ...(opts.setupCheck || {}) };
  const out = [], bad = new Set();
  const name = role => `“${parsed.headers[ch[role]]}”`;
  const LABEL = { lambda: "λ", eq: "EQ", afr: "AFR" };
  const how = s => (s.basis === "set manually" ? "set to" : "read as");
  const push = (role, kind, text) => { bad.add(role); out.push({ role, kind, text }); };
  const running = r => { const v = num(r, ch.rpm); return v === null || v >= 400; };
  const med = a => a.slice().sort((x, y) => x - y)[a.length >> 1];

  // 1. magnitude: λ and EQ sit near 1, AFR near 14.7 — a factor of ~15 apart
  for (const [role, s] of [["commandedAfr", scales.cmd], ["widebandAfr", scales.wb]]) {
    if (ch[role] === undefined || !s?.scale) continue;
    const v = parsed.rows.filter(running).map(r => num(r, ch[role])).filter(x => x !== null && x > 0);
    if (v.length < S.minRows) continue;
    const m = med(v);
    if (s.scale === "afr" ? m < 3 : m > 5)
      push(role, "magnitude", `${name(role)} is ${how(s)} ${LABEL[s.scale] || "λ"}, but its values centre on ${m.toFixed(2)}, which is ${s.scale === "afr" ? "a λ or EQ figure" : "an AFR"}. Every lean/rich figure from it is wrong until its scale is corrected in the wideband options.`);
  }

  // 2. commanded direction: against a paired commanded AFR, or wide-open throttle
  const cmd = scales.cmd;
  if (ch.commandedAfr !== undefined && !bad.has("commandedAfr") && ["lambda", "eq"].includes(cmd?.scale) && !cmd.resolved) {
    const seen = resolveCommandedRatio(parsed, ch, null);
    if (seen && seen.scale !== cmd.scale)
      push("commandedAfr", "direction", `${name("commandedAfr")} is ${how(cmd)} ${LABEL[cmd.scale]}, but the log says it is ${LABEL[seen.scale]} (${seen.basis.replace(/^no unit stated; (λ|EQ), /, "")}). λ and EQ run in opposite directions, so lean and rich may be SWAPPED in every figure. Set the commanded scale in the wideband options.`);
  }

  // 3. measured direction: it must not go leaner when the PCM commands rich.
  // With the commanded channel itself in doubt it proves nothing, so then — or
  // with no enrichment in the log — the narrowbands are asked instead.
  if (ch.widebandAfr !== undefined && !bad.has("widebandAfr")) {
    const reader = makeWidebandReader(parsed, ch, scales.wb?.scale, stoichs?.wb?.value, { ...opts, widebandDelayMs: 0 });
    const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
    const inverted = (rich, ref, pct, what) => {
      if (rich.length < S.minRows || ref.length < S.minRows) return null;
      const a = avg(rich), b = avg(ref);
      if (a > b * (1 + pct / 100))
        push("widebandAfr", "direction", `${name("widebandAfr")} is ${how(scales.wb)} ${LABEL[scales.wb.scale] || "λ"}, and on that scale it gets LEANER ${what(a.toFixed(3), b.toFixed(3))}. Either its scale or wiring runs backwards, and lean and rich are SWAPPED in every figure, or the engine really goes lean there. Treat it as lean until you have settled which.`);
      return true;
    };
    let judged = null;
    if (ch.commandedAfr !== undefined && !bad.has("commandedAfr") && cmd?.scale) {
      const rich = [], ref = [];
      for (const r of parsed.rows) {
        const w = reader.read(r), c = toLambda(num(r, ch.commandedAfr), cmd.scale, stoichs?.pcm?.value);
        if (w === null || c === null || !running(r)) continue;
        if (c < 0.95) rich.push(w); else if (Math.abs(c - 1) <= 0.01) ref.push(w);
      }
      judged = inverted(rich, ref, S.wbLeanerPct, (a, b) => `when the PCM commands rich (λ ${a} against λ ${b} at stoichiometric)`);
    }
    const o2 = narrowbands(parsed);
    if (!judged && o2.length) {
      const hi = [], lo = [];
      for (const r of parsed.rows) {
        const w = reader.read(r), v = o2.map(s => s.read(r)).filter(x => x !== null);
        if (w === null || !v.length || !running(r)) continue;
        const o = avg(v);
        if (o > 0.6) hi.push(w); else if (o < 0.3) lo.push(w);
      }
      inverted(hi, lo, S.o2Pct, (a, b) => `when the narrowband O2 sensors read rich (λ ${a} against λ ${b} when they read lean)`);
    }
  }
  return out;
}

export function analyzeWideband(parsed, ch, channelUnits, opts = {}) {
  const wbIdx = ch.widebandAfr, cmdIdx = ch.commandedAfr;
  if (wbIdx === undefined) return { present: false, reason: "no wideband channel found in this log" };

  const fuel = FUELS[opts.fuel] || FUELS.gasoline;      // display only
  const stoichs = resolveStoichs(parsed, ch, opts);
  const col = i => parsed.rows.map(r => num(r, i)).filter(v => v !== null);
  const scales = opts.scales || resolveScales(parsed, ch, opts);
  const wbScale = scales.wb;
  const cmdScale = cmdIdx === undefined ? null : scales.cmd;

  // Two lean tests, because one was not enough. The absolute limit only catches
  // "leaner than stoichiometric at WOT", which is already catastrophic: a bin
  // commanding 0.85 and getting 0.95 — 11.8% leaner than asked, and enough to
  // hurt an engine — passed it, and the UI showed a green checkmark. Lean OF
  // TARGET is what matters, so that is the primary test; the absolute limit
  // stays as a backstop for when no commanded channel was logged.
  const leanLimit = opts.wotLeanLambda ?? LEAN_DEFAULTS.limitLambda;      // absolute backstop, λ
  const leanMargin = opts.wotLeanMarginPct ?? LEAN_DEFAULTS.marginPct;    // % leaner than commanded
  const wotTps = opts.wotTps ?? LEAN_DEFAULTS.wotTps;                 // % throttle counted as WOT

  const wotByRpm = new Map();
  // enrichment by RPM and manifold pressure, for the map of a whole tune
  const toKpa = ch.map === undefined ? null : loadToKpa(channelUnits, "map"), secOf = toKpa && secondsByRow(parsed, ch), wotCells = new Map();
  let wotSamples = 0, wotCompared = 0, leanWotSamples = 0, worstWot = null;
  const leanRuns = [];
  const clPairs = [];
  const loop = makeLoopReader(parsed, ch);
  const load = makeLoadTest(parsed, ch, channelUnits, { ...opts, scales });
  const wbReader = makeWidebandReader(parsed, ch, wbScale.scale, stoichs.wb.value, opts);
  let warmupExcluded = 0;
  const leanMafHz = [];      // where on the MAF table the lean samples sat
  const clProxy = ch.closedLoop === undefined && cmdIdx !== undefined
    && (cmdScale.scale === "lambda" || cmdScale.scale === "eq" || cmdScale.scale === "afr");

  for (const row of parsed.rows) {
    const wb = wbReader.read(row);
    if (wb === null) continue;
    // Power enrichment is the region that matters, whatever the throttle says.
    // Requiring TPS >= 80% or a PE flag found ZERO qualifying samples on a real
    // log with no PE channel and a 72.9% throttle peak — while 9 cells ran more
    // than 3% lean of commanded, up to +8.8%. Commanding richer than stoich IS
    // enrichment; used only when there is no working PE flag, and disclosed.
    // Fuel System Status narrows it: rich while closed loop is a transition
    // artefact, and rich in "OL - Not Ready" is warm-up enrichment — 549 rows
    // of one real log were cold start, judged as if they were a WOT pull.
    const L = load.test(row), { cmd, tps, rpm } = L, atWot = L.enrich;
    if (L.warmup) warmupExcluded++;
    if (rpm !== null && rpm < 400) continue;      // engine not running: the sensor reads air
    const pe = ch.pe !== undefined && isOn(row[ch.pe]);
    const status = loop ? loop(row) : null;
    // With no Fuel System Status channel, commanding stoichiometric IS the
    // closed-loop condition — the PCM only targets λ 1.00 when it is trimming
    // to the narrowband. Reported as an inference, never assumed silently.
    const cl = loop ? (status ? trimsValid(status) : null)
      : (clProxy && cmd !== null ? Math.abs(cmd - 1) <= 0.01 : null);

    if (atWot && rpm !== null) {
      // This is the region trims can't see and where lean actually hurts.
      const key = Math.floor(rpm / 500) * 500;
      if (!wotByRpm.has(key)) wotByRpm.set(key, { from: key, to: key + 500, n: 0, sumWb: 0,
                                                   pairN: 0, pairWb: 0, pairCmd: 0, leanest: null });
      const b = wotByRpm.get(key);
      b.n++; b.sumWb += wb;
      // The error must come from PAIRED samples. Averaging every wideband row
      // against only the rows that also carried commanded compared two
      // different populations, and inflated an on-target bin to 14.7% lean.
      if (cmd !== null) { b.pairN++; b.pairWb += wb; b.pairCmd += cmd; wotCompared++; }
      if (b.leanest === null || wb > b.leanest) b.leanest = wb;
      wotSamples++;
      const isLean = wb > leanLimit || (cmd !== null && wb > cmd * (1 + leanMargin / 100));
      const kpa = toKpa && cmd !== null && num(row, ch.map) !== null ? toKpa(num(row, ch.map)) : null;
      if (kpa !== null) {
        const y = Math.floor(kpa / 10) * 10, k = `${key}|${y}`, c = wotCells.get(k) || { x: key, y, n: 0, sec: 0, wb: 0, cmd: 0, lean: 0, leanest: 0 };
        c.n++; c.sec += secOf.get(row) ?? 0; c.wb += wb; c.cmd += cmd; c.lean += isLean ? 1 : 0; c.leanest = Math.max(c.leanest, wb);
        wotCells.set(k, c);
      }
      if (isLean) {
        leanWotSamples++;
        const hz = num(row, ch.mafHz);
        if (hz !== null) leanMafHz.push(hz);
        // contiguous lean samples (gaps under 1 s) form one run, for the timeline
        const t = num(row, ch.time ?? parsed.timeIdx);
        const last = leanRuns.at(-1);
        if (t !== null && last && t - last.tEnd <= 1) {
          last.tEnd = t; last.samples++;
          if (wb > last.worstLambda) Object.assign(last, { worstLambda: +wb.toFixed(3), commanded: cmd === null ? null : +cmd.toFixed(3), rpm });
        } else if (t !== null) leanRuns.push({ t, tEnd: t, samples: 1, worstLambda: +wb.toFixed(3), commanded: cmd === null ? null : +cmd.toFixed(3), rpm });
      }
      if (!worstWot || wb > worstWot.lambda) worstWot = { lambda: +wb.toFixed(3), rpm, tps, commanded: cmd === null ? null : +cmd.toFixed(3) };
    }
    if (cl === true && !pe && cmd !== null) clPairs.push({ wb, cmd });
  }

  const asAfr = l => +(l * fuel.stoich).toFixed(2);
  const wot = [...wotByRpm.values()].sort((a, b) => a.from - b.from).map(b => {
    const errorPct = b.pairN ? +((b.pairWb / b.pairCmd - 1) * 100).toFixed(1) : null;
    const avg = b.sumWb / b.n;
    return {
      from: b.from, to: b.to, n: b.n, pairedSamples: b.pairN,
      avgLambda: +avg.toFixed(3),
      avgAfr: asAfr(avg),
      commandedLambda: b.pairN ? +(b.pairCmd / b.pairN).toFixed(3) : null,
      commandedAfr: b.pairN ? asAfr(b.pairCmd / b.pairN) : null,
      errorPct,
      leanestLambda: +b.leanest.toFixed(3),
      leanOfTarget: errorPct !== null && errorPct > leanMargin,
      lean: avg > leanLimit || (errorPct !== null && errorPct > leanMargin),
    };
  });

  // Closed-loop cross-check: the narrowband can be happy while the wideband isn't.
  let closedLoopCheck = null;
  if (clPairs.length >= 20) {
    const avgWb = clPairs.reduce((s, p) => s + p.wb, 0) / clPairs.length;
    const avgCmd = clPairs.reduce((s, p) => s + p.cmd, 0) / clPairs.length;
    closedLoopCheck = {
      samples: clPairs.length,
      avgMeasuredLambda: +avgWb.toFixed(3), avgCommandedLambda: +avgCmd.toFixed(3),
      avgMeasuredAfr: asAfr(avgWb), avgCommandedAfr: asAfr(avgCmd),
      errorPct: +((avgWb / avgCmd - 1) * 100).toFixed(1),
    };
  }

  return {
    present: true,
    channel: parsed.headers[wbIdx],
    commandedChannel: cmdIdx === undefined ? null : parsed.headers[cmdIdx],
    scale: wbScale, commandedScale: cmdScale,
    fuel: { key: opts.fuel || "gasoline", ...fuel },
    stoichs,
    wotDefinition: { pePreferred: ch.pe !== undefined, tpsThresholdPct: wotTps,
                     leanLimitLambda: leanLimit, leanMarginPct: leanMargin,
                     enrichmentProxy: ch.pe === undefined && cmdIdx !== undefined
                       ? (loop ? "commanded mixture richer than λ 0.98 while Fuel System Status reports open loop, excluding warm-up — no PE channel was logged"
                               : "commanded mixture richer than λ 0.98 — no PE channel was logged") : null,
                     warmupExcluded },
    wotSamples, wotCompared, leanWotSamples,
    pcmStoichMissing: cmdScale?.scale === "afr" && !stoichs.pcm,
    worstWot,
    map: toKpa ? [...wotCells.values()].map(c => ({ x: c.x, y: c.y, n: c.n, sec: +c.sec.toFixed(2), lean: c.lean, leanest: +c.leanest.toFixed(3), errorPct: +((c.wb / c.cmd - 1) * 100).toFixed(1) })) : null,
    leanRuns,
    leanMafHz,
    sensorInvalid: wbReader.stats,
    delay: opts.widebandDelay || { ms: wbReader.delayMs, applied: wbReader.delayMs, basis: wbReader.delayMs ? "set by the caller" : "not compensated" },
    wot,
    closedLoopCheck,
    closedLoopBasis: ch.closedLoop !== undefined
      ? `Fuel System Status channel (${parsed.headers[ch.closedLoop]})`
      : clProxy ? `inferred: commanded mixture within 1% of stoichiometric (“${parsed.headers[cmdIdx]}”) — no Fuel System Status channel was logged`
      : null,
    units: { lambda: "λ (1.00 = stoich, below 1 rich)", afr: `AFR (stoich ${fuel.stoich} for ${fuel.label})`, error: "%" },
  };
}

// ---------- spark & knock ----------
// Different rules from fuelling: knock matters most exactly where the fuel
// filters throw data away (WOT, power enrichment), so this pass keeps those
// rows. Cells report MAX knock retard, never the average — averaging a 6°
// spike among zeros hides the event you needed to see.
// A cell without knock counts as clean only after this long in it. Seconds, not
// rows: loggers differ from 5 to 30 readings a second. And where load is high
// enough that knock is most likely.
export const KNOCK = { minSec: 1, loadKpa: 80, lightTps: 25 };

// How long each row stands for, in seconds: until the next one, and never
// longer than a reading may be held. Null when the log has no usable clock.
function rowSeconds(parsed, ti) {
  if (ti === undefined || ti === null || ti < 0) return null;
  const k = /\bms\b|millisec/i.test(parsed.headers[ti] || "") ? 1 / 1000 : 1;
  let prev = 0;
  return parsed.rows.map((r, i) => {
    const a = num(r, ti), b = i + 1 < parsed.rows.length ? num(parsed.rows[i + 1], ti) : null;
    if (a !== null && b !== null && b > a) prev = Math.min((b - a) * k, HOLD.minSec);
    else if (i + 1 < parsed.rows.length) return 0;      // a restarted or broken clock
    return prev;
  });
}

// The same, looked up by the row itself, for passes that keep only some rows.
function secondsByRow(parsed, ch) {
  const s = rowSeconds(parsed, ch.time ?? parsed.timeIdx);
  return new Map(parsed.rows.map((r, i) => [r, s ? s[i] : 0]));
}

export function analyzeSpark(parsed, ch, channelUnits, opts = {}) {
  const krIdx = ch.knockRetard;
  if (krIdx === undefined && ch.spark === undefined)
    return { present: false, reason: "no knock-retard or spark-advance channel in this log" };

  const yRole = ch.map !== undefined ? "map" : (ch.load !== undefined ? "load" : null);
  const rpmBin = opts.sparkRpmBin || 500;
  // 10 is a kPa bin, so the values must BE kPa. Without this a psi log gave
  // two rows for the whole range and the map said nothing.
  const yScale = yRole === "map" ? loadToKpa(channelUnits, "map") : null;
  const loadUnit = yRole === "map" ? (yScale ? "kPa" : (channelUnits?.map?.unit ?? null))
                                   : (channelUnits?.[yRole]?.unit ?? null);
  const loadBin = opts.sparkLoadBin || (yRole === "map" && !yScale ? 2 : 10);
  const krThreshold = opts.krThreshold ?? 0.1;     // ° of retard that counts as knock

  const krCells = new Map(), sparkCells = new Map(), secs = rowSeconds(parsed, ch.time ?? parsed.timeIdx);
  const events = [];
  let cur = null, krSamples = 0, worst = null, running = 0;
  // GM knock retard is applied instantly and then DECAYS back toward zero.
  // Only a rise is knock; an equal value is a held sample and a falling one is
  // recovery. Attributing every non-zero value smeared one real event across
  // every cell the engine passed through while retard recovered: on a real log,
  // knock in 2 cells was reported in 6, and the grid would have pulled timing
  // from four cells that never knocked.
  let prevKr = 0;
  const RISE = 0.04;   // GM retard moves in ~0.088° steps; anything above noise

  // GM logs retard as a positive number. A tool that logs it negative (as a
  // timing correction) would have had every event ignored — only values at or
  // above +0.1° counted. All-negative is read as magnitude; mixed signs are
  // read as logged and flagged, because positive may then mean advance.
  let krSign = 1, krSignNote = null;
  if (krIdx !== undefined) {
    let lo = Infinity, hi = -Infinity;
    for (const r of parsed.rows) { const v = num(r, krIdx); if (v !== null) { if (v < lo) lo = v; if (v > hi) hi = v; } }
    if (hi <= RISE && lo <= -krThreshold) {
      krSign = -1;
      krSignNote = `is logged as negative numbers (down to ${+lo.toFixed(2)}°), so its magnitude was read as knock retard. Confirm that negative means retard for this channel.`;
    } else if (lo <= -krThreshold && hi >= krThreshold) {
      krSignNote = `has both positive (up to ${+hi.toFixed(2)}°) and negative (down to ${+lo.toFixed(2)}°) values. Positive values were read as knock retard — if this channel logs retard as negative, knock has been missed. Check its sign convention.`;
    }
  }

  for (let i = 0; i < parsed.rows.length; i++) {
    const row = parsed.rows[i];
    const rpm = num(row, ch.rpm);
    if (rpm !== null && rpm < 500) { if (cur) { events.push(cur); cur = null; } prevKr = 0; continue; }
    running++;
    let y = yRole ? num(row, ch[yRole]) : null;
    if (y !== null && yScale) y = yScale(y);
    const krRaw = krIdx === undefined ? null : num(row, krIdx);
    const kr = krRaw === null ? null : krRaw * krSign;
    const adv = ch.spark === undefined ? null : num(row, ch.spark);
    const iat = num(row, ch.iat), ect = num(row, ch.ect), tps = num(row, ch.tps);

    if (rpm !== null && y !== null) {
      const key = `${Math.floor(rpm / rpmBin) * rpmBin}|${Math.floor(y / loadBin) * loadBin}`;
      if (kr !== null) {
        const c = krCells.get(key) || { x: Math.floor(rpm / rpmBin) * rpmBin, y: Math.floor(y / loadBin) * loadBin, n: 0, sec: 0, max: 0, hits: 0, light: 0, iatSum: 0, iatN: 0 };
        c.n++; c.sec += secs ? secs[i] : 0;
        // Credit the cell only where retard ROSE above its previous value.
        if (kr >= krThreshold && kr > prevKr + RISE) {
          if (kr > c.max) c.max = kr;
          c.hits++;
          if (tps !== null && tps < KNOCK.lightTps) c.light++;
          if (iat !== null) { c.iatSum += iat; c.iatN++; }   // IAT at the moment of knock
        }
        krCells.set(key, c);
      }
      if (adv !== null) {
        const c = sparkCells.get(key) || { x: Math.floor(rpm / rpmBin) * rpmBin, y: Math.floor(y / loadBin) * loadBin, n: 0, sum: 0, max: -Infinity };
        c.n++; c.sum += adv; if (adv > c.max) c.max = adv;
        sparkCells.set(key, c);
      }
    }

    // contiguous run of retard = one knock event
    if (kr !== null && kr >= krThreshold) {
      krSamples++;
      if (!cur) cur = { startRow: i, peakRow: i, samples: 0, peakKr: 0, rpmAt: rpm, rpmMin: rpm, rpmMax: rpm, load: y, iat, ect, tps, spark: adv };
      cur.samples++;
      if (kr > cur.peakKr) { cur.peakKr = kr; cur.peakRow = i; cur.rpmAt = rpm; cur.load = y; cur.iat = iat; cur.spark = adv; }
      if (rpm !== null) { cur.rpmMin = Math.min(cur.rpmMin ?? rpm, rpm); cur.rpmMax = Math.max(cur.rpmMax ?? rpm, rpm); }
      if (!worst || kr > worst.kr) worst = { kr: +kr.toFixed(2), rpm, load: y, iat, spark: adv, tps };
    } else if (cur) { events.push(cur); cur = null; }
    if (kr !== null) prevKr = kr;
  }
  if (cur) events.push(cur);

  const round = (v, d = 2) => (v == null ? null : +v.toFixed(d));
  const evs = events.map(e => ({
    samples: e.samples, peakKr: round(e.peakKr), rpm: e.rpmAt,
    t: num(parsed.rows[e.peakRow], ch.time ?? parsed.timeIdx),
    rpmRange: e.rpmMin === e.rpmMax ? `${e.rpmMin}` : `${e.rpmMin}–${e.rpmMax}`,
    load: round(e.load, 1), iat: round(e.iat, 1), ect: round(e.ect, 1),
    tps: round(e.tps, 1), sparkAtPeak: round(e.spark, 1),
    // Knock under light load rarely is knock — rough road and drivetrain
    // noise fool the sensors. Flag it for a human rather than judging it.
    suspectFalse: e.tps !== null && e.tps < KNOCK.lightTps,
  })).sort((a, b) => b.peakKr - a.peakKr);

  // The documented Gen 3 procedure: subtract the knock retard seen in a cell
  // from the corresponding High Octane spark cell. MAX, never mean — one hard
  // event is what matters, and averaging it away is how detonation gets tuned
  // around instead of out.
  const hotIat = opts.hotIatF ?? 100;              // °F above which IAT retard is the likelier cause
  // express the threshold in the log's own unit rather than converting every sample
  const iatReq = requireUnit(channelUnits, "iat", "temperature", "°F", "intake air temperature");
  const iatUnit = iatReq.ok ? iatReq.unit : null;
  const hotIatInLogUnit = iatReq.ok ? convert(hotIat, "°F", iatReq.unit) : null;
  const krList = [...krCells.values()].map(c => {
    const iatAvg = c.iatN ? c.iatSum / c.iatN : null;
    const iatSuspect = iatAvg !== null && hotIatInLogUnit !== null && iatAvg >= hotIatInLogUnit;
    return {
      ...c, max: round(c.max), sec: secs ? round(c.sec) : null,
      // no knock, and too little time there to call it clean
      thin: !c.max && (secs ? c.sec < KNOCK.minSec - 1e-6 : c.n < 10),
      lightOnly: c.hits > 0 && c.light === c.hits,
      // rounded to 0.5° — finer than the table resolution is false precision
      suggestedSparkDelta: c.max >= krThreshold ? -(Math.round(c.max * 2) / 2) : 0,
      iatWhileKnocking: iatAvg === null ? null : round(iatAvg),
      iatSuspect,
      advice: c.max < krThreshold ? null
        : iatSuspect
          ? "Knock here coincides with high intake air temperature — look at the IAT spark-retard table before pulling timing from the main table."
          : "Subtract this from the High Octane main spark cell, then re-log.",
    };
  });
  const sparkList = [...sparkCells.values()].map(c => ({ x: c.x, y: c.y, n: c.n, avg: round(c.sum / c.n, 1), max: round(c.max, 1) }));
  const axes = list => ({
    xs: [...new Set(list.map(c => c.x))].sort((a, b) => a - b),
    ys: [...new Set(list.map(c => c.y))].sort((a, b) => b - a),
  });

  return {
    present: true,
    hasKnockChannel: krIdx !== undefined,
    krSignNote, krSign,
    iatUnit,
    hasSparkChannel: ch.spark !== undefined,
    krChannel: krIdx === undefined ? null : parsed.headers[krIdx],
    sparkChannel: ch.spark === undefined ? null : parsed.headers[ch.spark],
    yRole, yUnit: loadUnit,
    rpmBin, loadBin, krThreshold,
    runningSamples: running,
    krSamples,
    eventCount: evs.length,
    worst,
    events: evs.slice(0, 25),
    coverage: krCells.size ? knockCoverage(krList, loadUnit === "kPa" && yRole === "map") : null,
    krMap: krCells.size ? { cells: krList, ...axes(krList), valueUnit: "° crank (max retard in cell)",
                            suggestionUnit: "° crank to subtract from the High Octane table",
                            iatUnit, hotIatThreshold: hotIatInLogUnit === null ? null : round(hotIatInLogUnit) } : null,
    sparkSuggestions: krList.filter(c => c.suggestedSparkDelta !== 0)
      .sort((a, b) => b.max - a.max)
      .map(c => ({ rpm: c.x, load: c.y, maxKr: c.max, delta: c.suggestedSparkDelta,
                   samples: c.hits, iat: c.iatWhileKnocking, iatSuspect: c.iatSuspect, advice: c.advice })),
    sparkMap: sparkCells.size ? { cells: sparkList, ...axes(sparkList), valueUnit: "° crank (average advance)" } : null,
    units: { kr: "° crank", spark: "° crank", load: yRole ? (channelUnits[yRole]?.unit ?? "unit not stated") : null },
  };
}

// ---------- wide-open pulls ----------
// One pull at a time, per 500 RPM: mixture against commanded, knock, spark and
// injector duty cycle side by side. The wideband section pools every enrichment
// sample in the log; a pull is where a fuel system runs out, and it runs out at
// the top, so the figures have to be read along the RPM climb.
//
// The throttle limit is 70 %, not the 80 % used elsewhere: on a real log,
// manifold pressure was already at atmospheric by 65–70 % throttle.
export const PULL = {
  minTps: 70,           // % throttle that counts as wide open
  minSec: 1.5,          // shorter is a stab, not a pull
  minRise: 500,         // RPM it must climb
  dropRpm: 200,         // RPM falling this far below its peak ends the pull (a shift)
  gapSec: 1,            // no data for this long ends it
  bandRpm: 500,
  fewSamples: 3,        // a band with fewer rows is marked
  dutyWarnPct: 85,      // injectors need time to close; above this they run out
  maxPulls: 20,
};

export function analyzePulls(parsed, ch, channelUnits, opts = {}) {
  const P = { ...PULL, ...(opts.pull || {}) };
  const definition = { minTps: P.minTps, minSec: P.minSec, minRise: P.minRise, dropRpm: P.dropRpm };
  const defText = `throttle at or above ${P.minTps} % for at least ${P.minSec} s while the engine climbs at least ${P.minRise} RPM`;
  const none = (reason, extra = {}) => ({ present: false, reason, definition, definitionText: defText, closest: [], ...extra });
  const ti = ch.time ?? parsed.timeIdx;
  if (ti === undefined || ti < 0) return none("no time column in this log");
  if (ch.rpm === undefined) return none("no engine speed channel in this log");
  if (ch.tps === undefined) return none("no throttle position channel in this log");

  // --- find them
  const rows = parsed.rows;
  const steps = [];
  for (let i = 1; i < rows.length; i++) { const d = num(rows[i], ti) - num(rows[i - 1], ti); if (d > 0) steps.push(d); }
  steps.sort((a, b) => a - b);
  const gap = Math.max(P.gapSec, 3 * (steps[steps.length >> 1] || 0));   // a slow logger's own interval is not a gap
  const breaks = parsed.resampled?.sessionBoundaries || [];
  const found = [], stabs = [];
  let seg = null, peakTps = null, tPrev = null;
  const close = () => {
    if (!seg) return;
    const s = { ...seg, sec: seg.tPeak - seg.t0, rise: seg.peak - seg.from };
    (s.sec >= P.minSec - 1e-6 && s.rise >= P.minRise ? found : stabs).push(s);
    seg = null;
  };
  const open = (i, t, rpm) => { seg = { i0: i, iPeak: i, t0: t, tPeak: t, tLast: t, from: rpm, peak: rpm }; };
  rows.forEach((row, i) => {
    const t = num(row, ti), tps = num(row, ch.tps), rpm = num(row, ch.rpm);
    if (t === null) return;
    if (tps !== null && (peakTps === null || tps > peakTps)) peakTps = tps;
    if (tPrev !== null && (t < tPrev || t - tPrev > gap || breaks.some(b => b > tPrev && b <= t))) close();
    tPrev = t;
    if (tps === null || rpm === null || tps < P.minTps) { close(); return; }
    if (!seg) { open(i, t, rpm); return; }
    if (rpm < seg.peak - P.dropRpm) { close(); open(i, t, rpm); return; }
    seg.tLast = t;
    // still falling after a shift, before the next climb: the pull starts at the bottom
    if (rpm < seg.from && seg.peak - seg.from < P.dropRpm) open(i, t, rpm);
    else if (rpm >= seg.peak) { seg.peak = rpm; seg.iPeak = i; seg.tPeak = t; }
  });
  close();

  const describe = s => ({ t: +s.t0.toFixed(2), sec: +(s.tLast - s.t0).toFixed(1), rpmFrom: Math.round(s.from), rpmTo: Math.round(s.peak) });
  const closest = stabs.sort((a, b) => b.rise - a.rise || b.sec - a.sec).slice(0, 3).map(describe);
  if (!found.length) return none(
    peakTps === null ? "the throttle channel has no readings"
      : !stabs.length ? `throttle never reached ${P.minTps} % (highest ${+peakTps.toFixed(1)} %)`
      : `${stabs.length === 1 ? "1 stretch" : `${stabs.length} stretches`} at ${P.minTps} % throttle or more, none long enough or climbing far enough`,
    { closest, peakTps: peakTps === null ? null : +peakTps.toFixed(1) });

  // --- measure them
  const scales = opts.scales || resolveScales(parsed, ch, opts);
  const stoichs = resolveStoichs(parsed, ch, opts);
  const margin = opts.wotLeanMarginPct ?? LEAN_DEFAULTS.marginPct, limit = opts.wotLeanLambda ?? LEAN_DEFAULTS.limitLambda;
  const hasWb = ch.widebandAfr !== undefined, hasCmd = ch.commandedAfr !== undefined, hasKr = ch.knockRetard !== undefined;
  const reader = hasWb ? makeWidebandReader(parsed, ch, scales.wb?.scale, stoichs.wb?.value, opts) : null;
  const toKpa = loadToKpa(channelUnits, "map");
  const krSign = opts.krSign ?? 1;
  // Every live pulse-width column, so the harder-worked bank is the one shown.
  // The unit has to be stated as ms: microseconds read as ms would be 1000×.
  const pw = (opts.injectorPwColumns || (ch.injectorPw === undefined ? [] : [ch.injectorPw]));
  const pwMs = pw.filter(i => detectUnit(parsed.headers[i] || "")?.unit === "ms");
  const dutyReason = !pw.length ? "no injector pulse width channel in this log"
    : !pwMs.length ? `“${parsed.headers[pw[0]]}” does not state its unit as ms` : null;
  const r1 = (v, d) => (v === null || v === undefined ? null : +v.toFixed(d));
  const RISE = 0.04, KR_MIN = opts.krThreshold ?? 0.1;

  const pulls = found.slice().sort((a, b) => b.rise - a.rise).slice(0, P.maxPulls).sort((a, b) => a.t0 - b.t0).map((s, n) => {
    const bands = new Map();
    const tot = { rows: 0, measured: 0, compared: 0, lean: 0, worst: null, kr: null, duty: null, dutyAtLean: null,
                  richAt: null, cmdSeen: 0, mapMax: null, tpsMin: null, iat: null, krSeen: 0 };
    // retard already decaying when the pull began is not knock in this pull
    let prevKr = 0;
    for (let k = s.i0 - 1; hasKr && k >= 0 && k > s.i0 - 20; k--) { const v = num(rows[k], ch.knockRetard); if (v !== null) { prevKr = v * krSign; break; } }
    for (let i = s.i0; i <= s.iPeak; i++) {
      const row = rows[i], rpm = num(row, ch.rpm), t = num(row, ti);
      if (rpm === null || t === null) continue;
      const from = Math.floor(rpm / P.bandRpm) * P.bandRpm;
      if (!bands.has(from)) bands.set(from, { from, n: 0, wbN: 0, wbSum: 0, pairN: 0, pairWb: 0, pairCmd: 0, cmdN: 0, cmdSum: 0, worst: null, lean: 0,
                                              kr: null, krNew: null, adv: 0, advN: 0, duty: null });
      const b = bands.get(from);
      b.n++; tot.rows++;
      const tps = num(row, ch.tps), iat = num(row, ch.iat);
      let map = num(row, ch.map);
      if (map !== null && toKpa) map = toKpa(map); else map = null;
      if (map !== null && (tot.mapMax === null || map > tot.mapMax)) tot.mapMax = map;
      if (tot.tpsMin === null || tps < tot.tpsMin) tot.tpsMin = tps;
      if (tot.iat === null && iat !== null) tot.iat = iat;

      let duty = null;
      for (const c of pwMs) {
        const ms = num(row, c);
        if (ms === null || ms < 0) continue;
        const d = ms * rpm / 1200;          // one injection per two revolutions: 120,000 ÷ RPM ms
        if (duty === null || d > duty) duty = d;
        if (!tot.duty || d > tot.duty.pct) tot.duty = { pct: d, rpm, ms, channel: parsed.headers[c] };
      }
      if (duty !== null && (b.duty === null || duty > b.duty)) b.duty = duty;

      const cmd = hasCmd ? toLambda(num(row, ch.commandedAfr), scales.cmd?.scale, stoichs.pcm?.value) : null;
      if (cmd !== null) { b.cmdN++; b.cmdSum += cmd; tot.cmdSeen++; if (tot.richAt === null && cmd < 0.98) tot.richAt = t; }
      const wb = reader ? reader.read(row) : null;
      if (wb !== null) {
        b.wbN++; b.wbSum += wb; tot.measured++;
        if (cmd !== null) { b.pairN++; b.pairWb += wb; b.pairCmd += cmd; tot.compared++; }
        if (b.worst === null || wb > b.worst) b.worst = wb;
        // the same two tests as the wideband section
        if (wb > limit || (cmd !== null && wb > cmd * (1 + margin / 100))) {
          b.lean++; tot.lean++;
          if (duty !== null && (tot.dutyAtLean === null || duty > tot.dutyAtLean)) tot.dutyAtLean = duty;
          const by = cmd !== null ? wb / cmd : wb;
          if (!tot.worst || by > tot.worst.by) tot.worst = { by, lambda: r1(wb, 3), commanded: r1(cmd, 3), rpm: Math.round(rpm) };
        }
      }
      const krRaw = hasKr ? num(row, ch.knockRetard) : null;
      if (krRaw !== null) {
        const kr = krRaw * krSign;
        tot.krSeen++;
        if (b.kr === null || kr > b.kr) b.kr = Math.max(0, kr);
        // only a RISE is knock; retard then decays through the bands above it
        if (kr >= KR_MIN && kr > prevKr + RISE) {
          if (b.krNew === null || kr > b.krNew) b.krNew = kr;
          if (!tot.kr || kr > tot.kr.deg) tot.kr = { deg: r1(kr, 2), rpm: Math.round(rpm) };
        }
        prevKr = kr;
      }
      const adv = num(row, ch.spark);
      if (adv !== null) { b.adv += adv; b.advN++; }
    }
    const dutyPct = tot.duty ? r1(tot.duty.pct, 1) : null;
    const sec = r1(s.sec, 1);
    const findings = [];
    const add = (level, text) => findings.push({ level, text: lambdaText(text) });
    const D = P.dutyWarnPct;

    if (!hasKr || !tot.krSeen) add("warn", "Knock was not logged, so nothing here shows whether this pull knocked.");
    else if (tot.kr) add("bad", `Knock: retard rose to ${tot.kr.deg}° at ${tot.kr.rpm} RPM. Resolve this before anything else.`);
    else add("ok", "No new knock retard.");

    if (tot.lean) add("bad", `Lean: ${tot.lean} of ${tot.measured} samples more than ${margin} % leaner than commanded, or leaner than λ ${limit}. Worst λ ${tot.worst.lambda}${tot.worst.commanded !== null ? ` against λ ${tot.worst.commanded} commanded` : ""} at ${tot.worst.rpm} RPM.`);
    else if (!tot.measured) add("warn", `Mixture NOT checked: ${hasWb ? "the wideband gave no usable reading during this pull" : "no wideband in this log"}.`);
    else if (!tot.compared) add("warn", `Mixture NOT checked against commanded: no usable commanded mixture. No sample was leaner than λ ${limit}, which does not show the engine is on target.`);
    else if (tot.compared < tot.rows * SAFETY.minCoverage) add("warn", `Mixture only partly checked: ${tot.compared} of ${tot.rows} samples could be compared with commanded. None of those was lean, but the rest is unknown.`);
    else add("ok", `No sample ran more than ${margin} % leaner than commanded (${tot.compared} of ${tot.rows} compared).`);

    if (tot.cmdSeen && tot.richAt === null) add("warn", "The PCM never commanded a rich mixture during this pull. Check the power-enrichment enable settings.");
    else if (tot.richAt !== null && tot.richAt - s.t0 >= 0.5) add("warn", `The PCM commanded rich only ${r1(tot.richAt - s.t0, 1)} s into the pull.`);

    if (dutyPct === null) add("warn", `Injector duty cycle not available: ${dutyReason || "no pulse width readings during this pull"}.`);
    else {
      const at = `${dutyPct} % at ${Math.round(tot.duty.rpm)} RPM (${r1(tot.duty.ms, 2)} ms, “${tot.duty.channel}”)`;
      if (tot.duty.pct >= 100) add("bad", `Injector duty cycle reached ${at}. At 100 % the injectors never close and cannot deliver more fuel.`);
      else if (tot.duty.pct > D) add("bad", `Injector duty cycle reached ${at}, above the ${D} % limit. The injectors are close to running out.`);
      else add("ok", `Injector duty cycle peaked at ${at}, under the ${D} % limit. It normally climbs with RPM, so this says nothing about higher RPM than the pull reached.`);
      if (tot.lean && tot.dutyAtLean !== null) add("note", tot.dutyAtLean > D
        ? `Duty cycle reached ${r1(tot.dutyAtLean, 1)} % on the lean samples, so too little injector is a likely cause.`
        : `Duty cycle was no more than ${r1(tot.dutyAtLean, 1)} % on the lean samples, so the injectors had time to spare there. Look at fuel pressure under load, the injector flow data and the airflow tables.`);
    }

    return {
      n: n + 1, t: r1(s.t0, 2), tEnd: r1(s.tPeak, 2), sec,
      rpmFrom: Math.round(s.from), rpmTo: Math.round(s.peak), samples: tot.rows,
      minTps: r1(tot.tpsMin, 1), maxMapKpa: r1(tot.mapMax, 1), iatStart: r1(tot.iat, 1),
      lean: tot.lean, measured: tot.measured, compared: tot.compared, worst: tot.worst && { lambda: tot.worst.lambda, commanded: tot.worst.commanded, rpm: tot.worst.rpm },
      knock: tot.kr, peakDutyPct: dutyPct, peakDutyRpm: tot.duty ? Math.round(tot.duty.rpm) : null, dutyHigh: tot.duty ? tot.duty.pct > D : null,
      findings,
      bands: [...bands.values()].sort((a, b) => a.from - b.from).map(b => ({
        from: b.from, to: b.from + P.bandRpm, n: b.n, few: b.n < P.fewSamples,
        lambda: b.wbN ? r1(b.wbSum / b.wbN, 3) : null,
        commanded: b.cmdN ? r1(b.cmdSum / b.cmdN, 3) : null,
        // paired rows only, as in the wideband section
        errorPct: b.pairN ? r1((b.pairWb / b.pairCmd - 1) * 100, 1) : null,
        leanest: r1(b.worst, 3), leanSamples: b.lean,
        kr: r1(b.kr, 2), krNew: r1(b.krNew, 2),
        spark: b.advN ? r1(b.adv / b.advN, 1) : null,
        dutyPct: r1(b.duty, 1), dutyHigh: b.duty === null ? null : b.duty > D,
      })),
    };
  });

  return {
    present: true, pulls, dropped: found.length - pulls.length, stabs: stabs.length, closest,
    definition, definitionText: defText, dutyWarnPct: P.dutyWarnPct, dutyReason,
    iatUnit: channelUnits.iat?.unit ?? null,
    units: { mixture: "λ", error: "% leaner than commanded (positive = lean)", kr: "° crank", spark: "° crank", duty: "%", rpm: "RPM", map: "kPa" },
  };
}

// ---------- safety checks ----------
// Every way this app knows that an engine can be lean, or can LOOK safe when
// nothing was measuring it, in one list. Each check ends as an alert, a
// warning, clear, or "unchecked" with the reason: a check that could not run is
// never shown as a pass. USER-GUIDE.md documents every title here, and
// scripts/test/safety.test.mjs fails if one is missing there or never fires.
export const SAFETY_CHECKS = [
  { id: "lean",            title: "Lean in enrichment",
    asks: "Did the engine get less fuel than the PCM asked for in enrichment?" },
  { id: "lean-load",       title: "Lean at high load outside enrichment",
    asks: "Was it lean at full load before enrichment came on?" },
  { id: "command",         title: "PCM commanding too lean at full load",
    asks: "Does the tune itself ask for enough fuel at full load?" },
  { id: "coverage",        title: "Enrichment with no mixture reading",
    asks: "Was a wideband watching during enrichment, with a target to compare?" },
  { id: "narrowband",      title: "Narrowband O2 lean under load",
    asks: "Did the factory O2 sensors go lean while the PCM asked for rich?" },
  { id: "second-wideband", title: "Second wideband reading lean",
    asks: "Does another wideband, perhaps on the other bank, see lean?" },
  { id: "too-rich",        title: "Wideband reading implausibly rich",
    asks: "Is the wideband too rich to believe? A failed sensor can look like that." },
  { id: "stuck",           title: "Wideband not moving",
    asks: "Is the wideband alive? A working one always moves a little." },
  { id: "setup",           title: "Mixture setup in doubt",
    asks: "Do the scales and stoich in use agree with the log?" },
  { id: "limits",          title: "Lean limits loosened",
    asks: "Are the lean warnings as sensitive as they should be?" },
  { id: "trim-lean",       title: "Large positive fuel trims",
    asks: "How lean would it be if the PCM were not correcting?" },
  { id: "ltft-stuck",      title: "Long-term trim not moving",
    asks: "Is the PCM learning, or does the channel not report?" },
  { id: "bank-split",      title: "One bank leaner than the other",
    asks: "Does one side of the engine need more fuel than the other?" },
  { id: "maf-conflict",    title: "MAF suggestion would lean out enrichment",
    asks: "Would following the trims make full load leaner?" },
  { id: "duty",            title: "Injector duty cycle too high",
    asks: "Are the injectors close to running out of time?" },
  { id: "fuel-pressure",   title: "Fuel pressure falling under load",
    asks: "Can the pump keep up under load?" },
];
// "Lean in enrichment" mid-sentence, but "PCM" and "MAF" stay capitals
const midSentence = s => (/^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s);
export const SAFETY = {
  runningRpm: 1000,       // load checks start here: cranking and key-on read atmospheric manifold pressure
  fullLoadKpa: 90,        // manifold pressure that counts as full load whatever the throttle says
  maxCommanded: 0.95,     // λ; a PCM asking for less fuel than this at full load is the fault
  commandSec: 1,          // for at least this long (enrichment may be delayed on purpose)
  o2LeanVolts: 0.45,      // a narrowband below this reads leaner than stoichiometric
  o2SettleSec: 0.3,       // after enrichment begins: the exhaust has to arrive
  o2WarnSec: 0.2, o2AlertSec: 1,
  o2MinKpa: 60,           // below this the throttle is closing and fuel may be cut on purpose
  ltftRows: 100, ltftSec: 60,
  minCoverage: 0.8,       // share of enrichment rows that must carry a reading
  minRows: 5,
  leanRows: 3,            // lean samples before full load outside enrichment, or a second wideband, is called lean
  conflictPct: 1,         // a trim suggestion taking out this much fuel or more can conflict with lean enrichment
  tooRichPct: 15,         // measured this much richer than commanded…
  tooRichLambda: 0.72,    // …or, with nothing commanded, richer than this
  tooRichRows: 5,
  stuckSec: 10,           // the very same wideband reading for this long while RPM moves
  stuckRpmRange: 200,
  looseMarginPct: 5, looseLambda: 1.0, looseTps: 90,
  trimWarnPct: 10, trimAlertPct: 20,
  bankSplitPct: 8,
  conflictRows: 3,        // lean samples in a MAF bin before its "take fuel out" suggestion is blocked
  dutyPct: PULL.dutyWarnPct, dutyRows: 3,
  pressureDropPct: 10, pressureRows: 3,
  diPsi: 150,             // above this it is a direct-injection rail, whose pressure is meant to vary
};

// Which rows are enrichment or full load. One definition, used by the wideband
// section and by every check below, so they cannot disagree about what counts.
export function makeLoadTest(parsed, ch, channelUnits, opts = {}) {
  const S = { ...SAFETY, ...(opts.safety || {}) };
  const scales = opts.scales || resolveScales(parsed, ch, opts);
  const stoichs = resolveStoichs(parsed, ch, opts);
  const wotTps = opts.wotTps ?? LEAN_DEFAULTS.wotTps;
  const toKpa = loadToKpa(channelUnits, "map");
  const loop = makeLoopReader(parsed, ch);
  const isWarmup = makeWarmupTest(parsed, ch, channelUnits, opts);
  const ti = ch.time ?? parsed.timeIdx;
  const command = row => (ch.commandedAfr === undefined ? null : toLambda(num(row, ch.commandedAfr), scales.cmd?.scale, stoichs.pcm?.value));
  // Rich while the status says closed loop is a transition artefact — for a
  // moment. Held for a second or more, the status channel is wrong, and
  // believing it would skip the lean check on the whole pull.
  const closedButRich = new Set();
  if (loop) {
    let run = [];
    const flush = () => { if (run.length && num(run.at(-1), ti) - num(run[0], ti) >= 1) run.forEach(r => closedButRich.add(r)); run = []; };
    for (const row of parsed.rows) {
      const c = command(row);
      if (c !== null && c < 0.95 && loop(row)?.closed) run.push(row); else flush();
    }
    flush();
  }
  const test = row => {
    const rpm = num(row, ch.rpm), tps = num(row, ch.tps), cmd = command(row);
    const out = { rpm, tps, cmd, enrich: false, fullLoad: false, warmup: false };
    // engine not turning: the sensor reads air and a foot on the floor is not a pull
    if (rpm === null || rpm < 400) return out;
    const status = loop ? loop(row) : null;
    const pe = ch.pe !== undefined && isOn(row[ch.pe]);
    let byCommand = (ch.pe === undefined || opts.peUnreliable) && cmd !== null && cmd < 0.98;
    if (byCommand && status && !closedButRich.has(row)) {
      const warm = isWarmup(status, row);
      if (status.closed || warm) { byCommand = false; out.warmup = warm && !status.closed; }
    }
    const wide = tps !== null && tps >= wotTps;
    out.enrich = pe || wide || byCommand;
    const map = toKpa ? num(row, ch.map) : null;
    out.fullLoad = rpm >= S.runningRpm && (wide || (map !== null && toKpa(map) >= S.fullLoadKpa));
    return out;
  };
  return { test, closedButRich: closedButRich.size, scales, stoichs, wotTps };
}

export function safetyChecks(parsed, ch, channelUnits, { opts = {}, wideband, filtered, mafBins, injectorPwColumns = [], otherWidebands = [] } = {}) {
  const S = { ...SAFETY, ...(opts.safety || {}) };
  const found = new Map();
  const set = (id, status, text) => found.set(id, { id, title: SAFETY_CHECKS.find(c => c.id === id).title, asks: SAFETY_CHECKS.find(c => c.id === id).asks, status, text: lambdaText(text) });
  const ti = ch.time ?? parsed.timeIdx;
  const load = makeLoadTest(parsed, ch, channelUnits, opts);
  const hasWb = !!wideband?.present, hasCmd = ch.commandedAfr !== undefined;
  const reader = hasWb ? makeWidebandReader(parsed, ch, load.scales.wb?.scale, load.stoichs.wb?.value, opts) : null;
  const margin = opts.wotLeanMarginPct ?? LEAN_DEFAULTS.marginPct, limit = opts.wotLeanLambda ?? LEAN_DEFAULTS.limitLambda;
  const pct = (v, d = 1) => `${v > 0 ? "+" : ""}${+v.toFixed(d)} %`;
  const noWb = "no wideband in this log";

  // one walk over the log, collecting what the checks need
  const hot = { rows: 0, measured: 0, compared: 0, rich: 0, worstRich: null, lean: 0, worstLean: null, full: 0 };
  const cmdRuns = []; let cmdRun = null;
  const flat = { v: null, t0: null, t1: null, lo: Infinity, hi: -Infinity }; let stuck = null;
  const closeFlat = () => {
    const sec = flat.t1 - flat.t0;
    if (flat.v !== null && sec >= S.stuckSec && flat.hi - flat.lo >= S.stuckRpmRange && (!stuck || sec > stuck.sec)) stuck = { sec, t: flat.t0, v: flat.v };
  };
  const nb = narrowbands(parsed).map(o => ({ ...o, rows: 0, t0: null, t1: null, best: null, sawRich: false }));
  const mapKpa = loadToKpa(channelUnits, "map");
  let richSince = null;
  const duty = { rows: 0, over: 0, peak: null }, fp = { easy: [], hard: [] };
  for (const row of parsed.rows) {
    const t = num(row, ti), L = load.test(row);
    if (L.rpm === null || L.rpm < 400) continue;
    const wb = reader ? reader.read(row) : null, busy = L.enrich || L.fullLoad;
    // A narrowband cannot say how rich, but in enrichment it must never read
    // lean — and it needs no wideband to say so.
    const asksRich = L.enrich && L.rpm >= S.runningRpm && (L.cmd === null ? L.tps !== null && L.tps >= load.wotTps : L.cmd < S.maxCommanded);
    richSince = asksRich ? richSince ?? t : null;
    const kpa = mapKpa && num(row, ch.map) !== null ? mapKpa(num(row, ch.map)) : null;
    const judge = asksRich && t - richSince >= S.o2SettleSec && (kpa === null ? L.tps !== null && L.tps >= load.wotTps : kpa >= S.o2MinKpa);
    for (const o of nb) {
      const v = o.read(row);
      if (v > 0.6) o.sawRich = true;
      if (judge && v !== null) o.rows++;
      if (!judge || v === null || v >= S.o2LeanVolts) { o.t0 = null; continue; }
      if (o.t0 === null) Object.assign(o, { t0: t, min: v, kpa, rpm: L.rpm });
      o.min = Math.min(o.min, v);
      if (!o.best || t - o.t0 > o.best.sec) o.best = { sec: t - o.t0, t: o.t0, min: o.min, rpm: o.rpm, kpa: o.kpa };
    }
    if (busy) {
      hot.rows++;
      if (L.fullLoad) hot.full++;
      if (wb !== null) {
        hot.measured++;
        if (L.cmd !== null) hot.compared++;
        if (L.cmd !== null ? wb < L.cmd * (1 - S.tooRichPct / 100) : wb < S.tooRichLambda) { hot.rich++; if (!hot.worstRich || wb < hot.worstRich.wb) hot.worstRich = { wb, cmd: L.cmd, rpm: L.rpm }; }
        // closed loop swings around λ 1.00, so here the margin applies to the limit too
        if (!L.enrich && wb > (L.cmd ?? limit) * (1 + margin / 100)) { hot.lean++; if (!hot.worstLean || wb > hot.worstLean.wb) hot.worstLean = { wb, cmd: L.cmd, rpm: L.rpm }; }
      }
    }
    if (L.fullLoad && L.cmd !== null && L.cmd > S.maxCommanded && t !== null) {
      if (cmdRun && t - cmdRun.t1 <= 0.5) { cmdRun.t1 = t; cmdRun.max = Math.max(cmdRun.max, L.cmd); } else cmdRuns.push(cmdRun = { t0: t, t1: t, max: L.cmd, rpm: L.rpm });
    } else if (L.cmd !== null) cmdRun = null;
    // the raw column: compensation would shift a flat stretch, not change it
    const rawWb = hasWb ? num(row, ch.widebandAfr) : null;
    if (rawWb !== null && t !== null) {
      if (rawWb !== flat.v) { closeFlat(); Object.assign(flat, { v: rawWb, t0: t, t1: t, lo: L.rpm, hi: L.rpm }); }
      else { flat.t1 = t; flat.lo = Math.min(flat.lo, L.rpm); flat.hi = Math.max(flat.hi, L.rpm); }
    }
    if (L.rpm >= S.runningRpm) {
      const d = Math.max(-1, ...injectorPwColumns.map(c => num(row, c)).filter(v => v !== null && v >= 0).map(ms => ms * L.rpm / 1200));
      if (d >= 0) { duty.rows++; if (d > S.dutyPct) duty.over++; if (!duty.peak || d > duty.peak.d) duty.peak = { d, rpm: L.rpm }; }
      const p = num(row, ch.fuelPressure);
      if (p !== null) (busy ? fp.hard : fp.easy).push(p);
    }
  }
  closeFlat();

  // --- the mixture itself
  if (!hasWb) for (const id of ["lean", "lean-load", "too-rich", "stuck"]) set(id, "unchecked", noWb);
  else {
    const w = wideband;
    if (w.leanWotSamples) set("lean", "alert", `${w.leanWotSamples} of ${w.wotSamples} enrichment samples ran more than ${margin} % leaner than commanded, or leaner than λ ${limit}. Leanest λ ${w.worstWot.lambda}${w.worstWot.commanded !== null ? ` against λ ${w.worstWot.commanded} commanded` : ""} at ${Math.round(w.worstWot.rpm)} RPM. Stop and find the cause before driving it hard or adding timing.`);
    else if (!w.wotSamples) set("lean", "unchecked", "no enrichment or wide-open throttle with a wideband reading in this log");
    else if (!w.wotCompared) set("lean", "unchecked", `nothing could be compared with commanded; only that no sample was leaner than λ ${limit}`);
    else set("lean", "clear", `${w.wotCompared} samples compared, none lean`);

    if (hot.lean >= S.leanRows) set("lean-load", "alert", `${hot.lean} samples at full load (wide-open throttle or ${S.fullLoadKpa} kPa and above) were lean while the PCM was not in enrichment. Leanest λ ${hot.worstLean.wb.toFixed(3)}${hot.worstLean.cmd !== null ? ` against λ ${hot.worstLean.cmd.toFixed(3)} commanded` : ""} at ${Math.round(hot.worstLean.rpm)} RPM.`);
    else set("lean-load", hot.full ? "clear" : "unchecked", hot.full ? "none found" : "no full load in this log");

    if (hot.rich >= S.tooRichRows) set("too-rich", "warn", `${hot.rich} enrichment or full-load samples read more than ${S.tooRichPct} % richer than commanded (richest λ ${hot.worstRich.wb.toFixed(3)}${hot.worstRich.cmd !== null ? ` against λ ${hot.worstRich.cmd.toFixed(3)}` : ""}). A sensor at its rich stop, a wiring fault or a wrong scale reads like this, and would hide a lean engine. Do not take it as proof of a safe mixture.`);
    else set("too-rich", hot.measured ? "clear" : "unchecked", hot.measured ? "none found" : "no enrichment or full load with a wideband reading in this log");

    if (stuck) set("stuck", "alert", `The wideband gave exactly the same reading (${+stuck.v.toFixed(3)}) for ${stuck.sec.toFixed(1)} s from ${stuck.t.toFixed(1)} s while engine speed changed. A working sensor never sits still. Figures from that stretch, lean or rich, mean nothing.`);
    else set("stuck", "clear", "the reading moves");
  }

  const leanO2 = nb.filter(o => o.best && o.best.sec >= S.o2WarnSec).sort((a, b) => b.best.sec - a.best.sec);
  if (!nb.length) set("narrowband", "unchecked", "no upstream O2 sensor voltage in this log");
  else if (!nb.some(o => o.rows)) set("narrowband", "unchecked", "no loaded enrichment long enough to judge");
  else if (leanO2.length) set("narrowband", leanO2[0].best.sec >= S.o2AlertSec ? "alert" : "warn", leanO2.map(o => `“${o.header}” fell to ${o.best.min.toFixed(3)} V for ${o.best.sec.toFixed(1)} s from ${o.best.t.toFixed(1)} s (${Math.round(o.best.rpm)} RPM${o.best.kpa !== null ? `, ${Math.round(o.best.kpa)} kPa` : ""})${o.sawRich ? "" : ", and it never read rich anywhere in the log, so the sensor may be dead"}.`).join(" ") + ` Below ${S.o2LeanVolts} V means leaner than stoichiometric while the PCM was asking for rich. A moment after the throttle snaps open points at transient fuelling; longer points at fuel delivery or a misfire.`);
  else set("narrowband", "clear", "rich throughout. This only rules out leaner than λ 1.00, not lean of commanded");

  // --- was anything watching?
  const share = n => Math.round(100 * n / hot.rows);
  if (hot.rows < S.minRows) set("coverage", "unchecked", "no enrichment or full load in this log");
  else if (!hasWb) set("coverage", "warn", `This log has ${hot.rows} enrichment or full-load samples and no wideband reading. Nothing here can tell you whether the engine was lean of commanded: fuel trims do not work there, and the narrowband O2 sensors only show leaner than λ 1.00.`);
  else if (hot.measured < hot.rows * S.minCoverage) set("coverage", "warn", `The wideband gave a usable reading on only ${hot.measured} of ${hot.rows} enrichment or full-load samples (${share(hot.measured)} %). The engine could have been lean during the rest. Check the sensor's power and wiring, then log again.`);
  else if (!hasCmd) set("coverage", "warn", `No commanded mixture was logged, so a lean engine is only caught once it passes λ ${limit}. At full load that is far too late: log the commanded equivalence ratio.`);
  else if (hot.compared < hot.rows * S.minCoverage) set("coverage", "warn", `Only ${hot.compared} of ${hot.rows} enrichment or full-load samples (${share(hot.compared)} %) could be compared with the commanded mixture. The rest were only checked against λ ${limit}.`);
  else set("coverage", "clear", `${share(hot.compared)} % of ${hot.rows} enrichment or full-load samples compared with commanded`);

  // --- is the target itself safe?
  const longest = cmdRuns.map(r => ({ ...r, sec: r.t1 - r.t0 })).sort((a, b) => b.sec - a.sec)[0];
  if (!hasCmd || (load.scales.cmd?.scale === "afr" && !load.stoichs.pcm)) set("command", "unchecked", "no usable commanded mixture in this log");
  else if (!hot.full) set("command", "unchecked", "no full load in this log");
  else if (longest && longest.sec >= S.commandSec) set("command", "alert", `At full load the PCM itself asked for a mixture as lean as λ ${longest.max.toFixed(3)} for ${longest.sec.toFixed(1)} s from ${longest.t0.toFixed(1)} s (${Math.round(longest.rpm)} RPM). An engine that matches that command is still lean for full load. Check the power-enrichment table, its enable conditions and its delay.`);
  else set("command", "clear", `never leaner than λ ${S.maxCommanded} for ${S.commandSec} s or more`);

  // --- a second sensor the main analysis does not use
  if (!otherWidebands.length) set("second-wideband", "unchecked", "only one wideband in this log, or none");
  else {
    const bad = otherWidebands.filter(o => o.lean >= S.leanRows).sort((a, b) => b.lean - a.lean);
    if (bad.length) set("second-wideband", "alert", bad.map(o => `“${o.channel}” read lean on ${o.lean} of ${o.samples} enrichment samples (leanest λ ${o.worst.lambda}${o.worst.commanded !== null ? ` against λ ${o.worst.commanded} commanded` : ""} at ${Math.round(o.worst.rpm)} RPM).`).join(" ") + " The sections below use only the first wideband, so this is not in their figures.");
    else if (otherWidebands.every(o => !o.samples)) set("second-wideband", "unchecked", "the second wideband has no reading in enrichment");
    else set("second-wideband", "clear", otherWidebands.map(o => `“${o.channel}”: ${o.samples} samples, none or almost none lean`).join("; "));
  }

  // --- the setup the figures rest on
  const assumed = [load.scales.cmd, load.scales.wb].some(s => s?.assumedLambda);
  if (!hasWb && !hasCmd) set("setup", "unchecked", "no mixture channels in this log");
  else if (wideband?.setupWarnings?.length || assumed) set("setup", "warn", [...(wideband?.setupWarnings || []).map(s => s.text), ...(assumed ? ["A mixture channel states no unit and nothing in the log shows which way it runs. It was read as λ; if it is EQ, lean and rich are SWAPPED."] : [])].join(" "));
  else set("setup", "clear", "the log agrees with the scales in use");
  const loose = [margin > S.looseMarginPct && `lean of commanded at ${margin} % (normally 3 %)`, limit > S.looseLambda && `absolute limit at λ ${limit} (normally 1.0)`, load.wotTps > S.looseTps && `wide-open throttle at ${load.wotTps} % (normally 80 %)`].filter(Boolean);
  if (loose.length) set("limits", "warn", `Settings make the lean warnings less sensitive: ${loose.join("; ")}. “No lean samples” means less than it normally does.`);
  else set("limits", "clear", `${margin} % lean of commanded, λ ${limit} absolute`);

  // --- what the trims say
  const bins = (mafBins?.bins || []).filter(b => b.enoughData), kept = filtered?.kept || [];
  const lt = [].concat(ch.ltft ?? []);
  const keptSec = kept.length ? num(kept.at(-1).row, ti) - num(kept[0].row, ti) : 0;
  if (!lt.length || kept.length < S.ltftRows || !(keptSec >= S.ltftSec)) set("ltft-stuck", "unchecked", "needs long-term trim and at least a minute of usable closed loop");
  else if (lt.every(i => new Set(kept.map(k => num(k.row, i)).filter(v => v !== null)).size <= 1)) set("ltft-stuck", "warn", `Long-term fuel trim read exactly ${pct(num(kept[0].row, lt[0]) ?? 0)} on all ${kept.length} usable samples over ${Math.round(keptSec)} s. Either the PCM is not learning, so no correction carries over into the next drive, or this channel does not report. Until you know which, total trim here is short-term trim only.`);
  else set("ltft-stuck", "clear", "it moves");
  if (!kept.length) { set("trim-lean", "unchecked", "no usable closed-loop trim data"); set("bank-split", "unchecked", "no usable closed-loop trim data"); }
  else {
    const high = bins.length ? bins.reduce((a, b) => (b.avgTotal > a.avgTotal ? b : a)) : { avgTotal: kept.reduce((a, k) => a + k.total, 0) / kept.length, from: null };
    const where = high.from === null ? "on average" : `at ${high.from}–${high.to} Hz`;
    if (high.avgTotal >= S.trimWarnPct) set("trim-lean", high.avgTotal >= S.trimAlertPct ? "alert" : "warn", `The PCM is adding ${pct(high.avgTotal)} fuel ${where} to reach its target, so without trims the engine is that lean. Open loop gets no such help, and a trim near its limit cannot add more. Look for an unmetered air leak, weak fuel delivery or a low MAF table.`);
    else set("trim-lean", "clear", `highest ${pct(high.avgTotal)} ${where}`);

    // banks are averaged for the MAF table, which hides one lean bank behind a rich one
    const bankOf = i => parsed.headers[i]?.match(/\bb(?:ank|k)?\s*([12])\b/i)?.[1];
    const cols = n => ["ltft", "stft"].map(r => [].concat(ch[r] ?? []).find(i => bankOf(i) === n)).filter(i => i !== undefined);
    const c1 = cols("1"), c2 = cols("2");
    if (!c1.length || c1.length !== c2.length) set("bank-split", "unchecked", "trims for both banks were not logged");
    else {
      const by = new Map();
      for (const k of kept) {
        const a = c1.map(i => num(k.row, i)), b = c2.map(i => num(k.row, i));
        if (a.includes(null) || b.includes(null)) continue;
        const hz = num(k.row, ch.mafHz), key = hz === null ? "all" : Math.floor(hz / (mafBins?.binSize || 500)) * (mafBins?.binSize || 500);
        const e = by.get(key) || { key, n: 0, d: 0, a: 0, b: 0 };
        const x = a.reduce((p, q) => p + q, 0), y = b.reduce((p, q) => p + q, 0);
        e.n++; e.d += x - y; e.a += x; e.b += y; by.set(key, e);
      }
      const list = [...by.values()].filter(e => e.n >= (mafBins?.minSamples || MIN_SAMPLES)).sort((p, q) => Math.abs(q.d / q.n) - Math.abs(p.d / p.n));
      const w = list[0];
      if (!w) set("bank-split", "unchecked", "too few samples with both banks live");
      else if (Math.abs(w.d / w.n) >= S.bankSplitPct) set("bank-split", "warn", `Bank ${w.d > 0 ? 1 : 2} needs ${Math.abs(w.d / w.n).toFixed(1)} % more fuel than bank ${w.d > 0 ? 2 : 1}${w.key === "all" ? "" : ` at ${w.key}–${w.key + (mafBins?.binSize || 500)} Hz`} (bank 1 ${pct(w.a / w.n)}, bank 2 ${pct(w.b / w.n)}). The trim table averages the banks, which hides this, and a wideband sees only the bank it sits in. Check that bank's injectors, O2 sensor and exhaust for leaks.`);
      else set("bank-split", "clear", `largest difference ${Math.abs(w.d / w.n).toFixed(1)} %`);
    }
  }

  // --- a suggestion that would make a lean engine leaner
  const clash = (mafBins?.bins || []).filter(b => b.leanConflict);
  if (clash.length) set("maf-conflict", "alert", `Do not apply the trim suggestion at ${clash.map(b => `${b.from}–${b.to} Hz (${pct(b.suggestedPct)})`).join(", ")}. It takes fuel out, and the wideband measured lean enrichment in the same MAF range (${clash.reduce((a, b) => a + b.leanConflict, 0)} samples). Cruise and full load share that part of the MAF table.`);
  else set("maf-conflict", bins.length && hasWb ? "clear" : "unchecked", bins.length && hasWb ? "no suggestion overlaps lean enrichment" : "needs both usable trim bins and a wideband");

  // --- fuel supply
  if (!duty.rows) set("duty", "unchecked", "no injector pulse width in ms in this log");
  else if (duty.over >= S.dutyRows) set("duty", "alert", `Injector duty cycle was above ${S.dutyPct} % on ${duty.over} samples, peaking at ${duty.peak.d.toFixed(1)} % at ${Math.round(duty.peak.rpm)} RPM. ${duty.peak.d >= 100 ? "At 100 % the injectors never close and cannot deliver more fuel." : "The injectors are close to running out, and the next step up in load goes lean."}`);
  else set("duty", "clear", `peak ${duty.peak.d.toFixed(1)} % at ${Math.round(duty.peak.rpm)} RPM`);

  const pu = channelUnits.fuelPressure?.unit ?? null;
  if (ch.fuelPressure === undefined) set("fuel-pressure", "unchecked", "no fuel pressure channel in this log");
  else if (fp.easy.length < 20 || fp.hard.length < S.pressureRows) set("fuel-pressure", "unchecked", "needs both cruise and enrichment or full load in the same log");
  else {
    const mid = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
    const ref = mid(fp.easy), psi = pu === "kPa" ? ref / 6.894757 : pu === "bar" ? ref * 14.5038 : ref;
    // the third-lowest reading, so one bad sample is not a failing pump
    const low = fp.hard.slice().sort((a, b) => a - b)[S.pressureRows - 1], drop = (1 - low / ref) * 100;
    if (!(ref > 0)) set("fuel-pressure", "unchecked", "the fuel pressure channel reads zero");
    else if (psi > S.diPsi) set("fuel-pressure", "unchecked", "this is a direct-injection rail, whose pressure is meant to vary");
    else if (drop >= S.pressureDropPct) set("fuel-pressure", "alert", `Fuel pressure fell ${drop.toFixed(0)} % under load: ${+ref.toFixed(1)} ${pu || "(unit not stated)"} at cruise, ${+low.toFixed(1)} under load. The injectors then deliver less than the PCM calculates, and the engine goes lean. Check the pump, filter, wiring voltage and regulator.`);
    else set("fuel-pressure", "clear", `${+ref.toFixed(1)} ${pu || "(unit not stated)"} at cruise, ${+low.toFixed(1)} under load`);
  }

  const checks = SAFETY_CHECKS.map(c => found.get(c.id));
  const count = s => checks.filter(c => c.status === s).length;
  return { checks, alerts: count("alert"), warnings: count("warn"), clear: count("clear"), unchecked: count("unchecked"),
           // any of these and a "none lean" line elsewhere must not wear a check mark
           doubts: checks.filter(c => ["coverage", "too-rich", "stuck", "setup", "limits", "command", "lean-load", "narrowband", "second-wideband"].includes(c.id) && (c.status === "alert" || c.status === "warn")).map(c => midSentence(c.title)),
           coverage: { rows: hot.rows, measured: hot.measured, compared: hot.compared, ok: found.get("coverage").status === "clear" },
           note: "“Clear” means this check found nothing in this log, not that the engine is safe. Draft readings." };
}

// ---------- which column plays which role ----------
// Roles were assigned by column order alone, which picked a channel because of
// where it sat rather than what it was. Two consequences that could hide
// exactly what this app exists to catch:
//   - "Air-Fuel Ratio Commanded [AFR]" matched the wideband pattern on its
//     unit, so commanded was compared with ITSELF: a constant −3.9% (the ratio
//     of the two stoichs) whatever the engine did, and lean never reported.
//   - "Throttle Position Sensor [V]" sat before "Throttle Position (SAE) [%]",
//     so throttle was read in volts: never ≥ 80% (no WOT), always < 25% (every
//     knock event labelled possible false knock), and transients let through.
// A candidate whose declared unit does not fit the role is now refused, a
// commanded/target channel can never be the measurement, and one column can
// never fill both mixture roles.
export const ROLE_UNITS = {
  tps: ["%"], ltft: ["%"], stft: ["%"], knockRetard: ["°"], spark: ["°"],
  mafHz: ["Hz"], rpm: ["RPM"], moduleVoltage: ["V"], injectorPw: ["ms"],
  map: "pressure", fuelPressure: "pressure", ect: "temperature", iat: "temperature", mafGs: "airflow", dynAir: "airflow",
  commandedAfr: ["λ", "AFR", "EQ", "eq"], widebandAfr: ["λ", "AFR", "EQ", "eq"],
};
const COMMANDED_WORDS = /command|\bcmd\b|target|desired|request/i;

export function unitFits(role, header) {
  const want = ROLE_UNITS[role];
  const u = detectUnit(header);
  // bracketed text that is not a recognised unit ("(wideband)", "(SAE)") is
  // part of the name, so it neither qualifies nor disqualifies a channel
  if (!want || !u || !u.unit || !u.known) return { fits: true, declared: false, unit: null };
  const fits = Array.isArray(want) ? want.some(w => w.toLowerCase() === u.unit.toLowerCase()) : u.quantity === want
    // psig is a pressure, but refused later with its own reason
    || (want === "pressure" && u.unit === "psig");
  return { fits, declared: true, unit: u.unit };
}

// Trims logged as multipliers (1.05 = +5%) would be summed as if they were
// percent. A % trim goes negative somewhere in any real log; a multiplier
// never does, and sits near 1.
function looksLikeMultiplier(parsed, idx) {
  let n = 0, inBand = 0;
  for (const r of parsed.rows) {
    const v = num(r, idx);
    if (v === null) continue;
    n++;
    if (v <= 0) return false;
    if (v > 0.7 && v < 1.3) inBand++;
  }
  return n >= 20 && inBand === n;
}

function rankPool(role, pool, parsed, taken) {
  const refused = [];
  const ok = [];
  for (const i of pool) {
    const h = parsed.headers[i];
    if (role === "fuelPressure" && COMMANDED_WORDS.test(h)) {
      refused.push({ column: h, why: "it is a commanded or target value, not a measurement" });
      continue;
    }
    if (role === "widebandAfr" && (COMMANDED_WORDS.test(h) || taken.has(i))) {
      refused.push({ column: h, why: "it is a commanded or target value, not a measurement" });
      continue;
    }
    const f = unitFits(role, h);
    if (!f.fits) { refused.push({ column: h, why: `its unit is ${f.unit}, and ${(ROLE_NAMES[role] || role).toLowerCase()} needs ${[].concat(ROLE_UNITS[role]).join(" or ")}` }); continue; }
    if ((role === "ltft" || role === "stft") && !f.declared && looksLikeMultiplier(parsed, i)) {
      refused.push({ column: h, why: "it states no unit and every value sits between 0.7 and 1.3 with none negative — it looks like a multiplier, not a percentage" });
      continue;
    }
    ok.push({ i, declared: f.declared, unit: f.unit });
  }
  // declared-and-fitting before unstated; for commanded, a ratio channel
  // before an AFR one, because AFR needs the PCM's stoich and a ratio does not
  const rank = c => (c.declared ? 0 : 2) + (role === "commandedAfr" && /^afr$/i.test(c.unit || "") ? 1 : 0);
  ok.sort((a, b) => rank(a) - rank(b));
  return { pool: ok.map(c => c.i), refused };
}

// Hand-typed settings that cannot be right are refused, not used: a stoich of
// 1.47 reads every mixture ten times lean, and a 5,000 ms "delay" pairs each
// row with a different part of the drive. The range covers every fuel the app
// lists (methanol is the lowest, 6.4) with room for natural gas (about 17).
export const SETTING_LIMITS = {
  widebandStoich: [5, 18, "the wideband's display stoich", "AFR"],
  pcmStoich: [5, 18, "the PCM's stoich", "AFR"],
  widebandDelayMs: [0, 2000, "the wideband delay", "ms"],
  // A limit typed wrong used to switch the lean warning off without a word:
  // 30 for 3 %, or an AFR (14.7) where λ was asked for.
  wotLeanMarginPct: [0, 10, "the lean-of-commanded limit", "%"],
  wotLeanLambda: [0.7, 1.1, "the absolute lean limit", "λ"],
  wotTps: [20, 100, "the wide-open throttle limit", "%"],
};
function sanitizeSettings(opts) {
  const clean = { ...opts }, notes = [];
  for (const [k, [lo, hi, label, unit]] of Object.entries(SETTING_LIMITS)) {
    if (clean[k] === undefined || clean[k] === null) continue;
    if (Number.isFinite(+clean[k]) && +clean[k] >= lo && +clean[k] <= hi) continue;
    notes.push(`${clean[k]} ${unit} was entered for ${label}, outside ${lo}–${hi} ${unit}. It was NOT used; the app's own figure was used instead.`);
    delete clean[k];
  }
  return { opts: clean, notes };
}

export function analyze(text, rawOpts = {}) {
  let { opts, notes: settingNotes } = sanitizeSettings(rawOpts);
  const raw = parseCsv(text);
  if (!raw.headers.length) return { error: "no data rows in this CSV" };
  // Interval-logged files have no row where all the needed channels coexist,
  // so they must be put on a common time base before anything else runs.
  const full = raw.sparse ? densify(raw, { intervalMs: opts.intervalMs || 100 }) : raw;
  let parsed = full;
  const chAll = { ...detectChannels(parsed.headers), ...(opts.channels || {}) };

  // A channel can be present in the header and carry no data at all — the
  // wideband was configured but never reported. Left in place, an empty
  // closed-loop flag reads as "not in closed loop" on every row and silently
  // rejects the entire log. Drop them and say so.
  // State channels report TEXT ("CL - Normal"). Counting only numbers called a
  // live Fuel System Status channel empty and threw away 4,057 samples.
  const STATE_ROLES = new Set(["closedLoop", "pe"]);
  const isSample = (v, textOk) => typeof v === "number" || (textOk && typeof v === "string" && v.trim() !== "");
  const hasDataFor = role => i => i !== undefined && parsed.rows.some(r => isSample(r[i], STATE_ROLES.has(role)));
  const candidates = detectCandidates(parsed.headers);
  const ch = {}, silentChannels = [], refusedChannels = [];
  const taken = new Set();
  for (const [role, idx] of Object.entries(chAll)) {
    const overridden = opts.channels && role in opts.channels;
    if (Array.isArray(idx)) {                       // trims: keep every live bank
      const ranked = overridden ? { pool: idx, refused: [] } : rankPool(role, idx, parsed, taken);
      for (const r of ranked.refused) refusedChannels.push({ role, ...r });
      const live = ranked.pool.filter(hasDataFor(role));
      if (live.length) ch[role] = live;
      else if (ranked.pool.length) silentChannels.push({ role, column: parsed.headers[ranked.pool[0]] });
      continue;
    }
    // Single-column role: prefer the first candidate that actually reported.
    // Three wideband channels were configured on this car and only the analog
    // one carried data — taking the first match would have found nothing.
    const ranked = overridden ? { pool: [idx], refused: [] } : rankPool(role, candidates[role] || [idx], parsed, taken);
    for (const r of ranked.refused) refusedChannels.push({ role, ...r });
    const pool = ranked.pool;
    if (!pool.length) continue;
    const hasData = hasDataFor(role);
    const live = pool.find(hasData);
    if (live !== undefined) {
      ch[role] = live;
      if (role === "commandedAfr") taken.add(live);
      for (const dead of pool.filter(i => i !== live && !hasData(i)))
        silentChannels.push({ role, column: parsed.headers[dead], superseded: parsed.headers[live] });
    } else silentChannels.push({ role, column: parsed.headers[pool[0]] });
  }

  // Unit per detected channel, read from its header. Unknown stays unknown.
  const channelUnits = {};
  for (const [role, idx] of Object.entries(ch)) {
    const i = Array.isArray(idx) ? idx[0] : idx;
    const header = parsed.headers[i];
    const u = header ? detectUnit(header) : null;
    // bracketed text that is not a unit we recognise ("(SAE)", "(wideband)") is
    // part of the name — reporting it as the unit told the user something false
    channelUnits[role] = { column: header, unit: u?.known === false ? null : (u?.unit ?? null), quantity: u?.quantity ?? null, convertible: !!u?.convertible };
  }

  // Rows written after the PCM stopped answering are removed before ANY
  // analysis sees them — every section below would otherwise treat them as data.
  const silence = findPcmSilence(full, ch, channelUnits, opts);
  if (silence.rows) parsed = { ...full, rows: full.rows.filter((_, i) => !silence.dead.has(i)) };

  // a Loop Status channel is used only when the trims back it up
  const loopProof = opts.channels && "closedLoop" in opts.channels ? null : checkLoopStatus(parsed, ch);
  if (loopProof && loopProof.verdict !== "agrees") { delete ch.closedLoop; delete channelUnits.closedLoop; }

  // λ or EQ decided once, from the data where possible, and used everywhere
  const scales = resolveScales(parsed, ch, opts);
  // A power-enrichment flag that stays off while the PCM commands rich is not a
  // working flag. Believing it skipped the lean check on every pull that stayed
  // under the wide-open throttle limit. Rows at each edge of a pull are only
  // the two channels being logged at different moments, hence the share.
  let badPe = null;
  if (ch.pe !== undefined && ch.commandedAfr !== undefined) {
    const { pe, ...noPe } = ch;
    const t = makeLoadTest(parsed, noPe, channelUnits, { ...opts, scales }).test;
    const ectReq = requireUnit(channelUnits, "ect", "temperature", DEFAULT_FILTERS.minEctUnit, "coolant temperature");
    const cold = ectReq.ok ? convert(DEFAULT_FILTERS.minEct, DEFAULT_FILTERS.minEctUnit, ectReq.unit) : null;
    const rich = parsed.rows.filter(r => { const L = t(r), e = num(r, ch.ect); return L.enrich && L.cmd !== null && L.cmd < 0.95 && !(cold !== null && e !== null && e < cold); });
    const off = rich.filter(r => !isOn(r[pe])).length, never = !parsed.rows.some(r => isOn(r[pe]));
    if (never ? off >= 5 : off >= 10 && off >= rich.length * 0.2) {
      badPe = { column: parsed.headers[pe], rows: off, of: rich.length, never };
      if (never) { delete ch.pe; delete channelUnits.pe; } else opts = { ...opts, peUnreliable: true };
    }
  }
  const missing = ["mafHz", "ltft", "stft", "ect", "closedLoop", "pe", "tps", "rpm"].filter(r => ch[r] === undefined);
  // the wideband's delay, decided once — a number in opts is the user's own
  const manualDelay = Number.isFinite(opts.widebandDelayMs) && opts.widebandDelayMs >= 0;
  // how often commanded λ was really logged — from the raw rows, before densify held it
  const rawIv = ch.commandedAfr !== undefined ? updateIntervals(raw, raw.timeIdx ?? ch.time ?? 0)[ch.commandedAfr] || 0 : 0;
  const widebandDelay = manualDelay
    ? { ms: opts.widebandDelayMs, applied: opts.widebandDelayMs, basis: opts.widebandDelayMs ? "set manually" : "turned off (set to 0)", manual: true }
    : estimateWidebandDelay(parsed, ch, scales, resolveStoichs(parsed, ch, opts), opts, rawIv);
  widebandDelay.summary = delaySummary(widebandDelay);
  const setup = checkMixtureSetup(parsed, ch, scales, resolveStoichs(parsed, ch, opts), opts);
  const ctx = { ...opts, scales, widebandDelayMs: widebandDelay.applied || 0, widebandDelay };
  const filtered = filterRows(parsed, ch, opts.filters, channelUnits, scales);
  filtered.warnings.unshift(...settingNotes, ...setup.map(s => s.text));
  if (badPe) filtered.warnings.push(`“${badPe.column}” ${badPe.never ? "never turned on" : "was off"}, yet the PCM commanded a rich mixture on ${badPe.rows}${badPe.never ? "" : ` of ${badPe.of}`} warm samples. The commanded mixture is used ${badPe.never ? "instead of" : "as well as"} the flag, so that enrichment is still checked for lean.`);
  if (loopProof?.verdict === "backwards") filtered.warnings.push(`“${loopProof.header}” looks backwards: short-term trim was working where it says open loop and resting at 0 where it says closed. PCM Logger is known to do this on a P01. The channel was NOT used.`);
  if (loopProof?.verdict === "unproven") filtered.warnings.push(`“${loopProof.header}” was not used, because the fuel trims in this log do not show whether it is the right way round. PCM Logger is known to have it backwards on a P01.`);
  for (const [s, role] of [[scales.cmd, "commandedAfr"], [scales.wb, "widebandAfr"]])
    if (s?.assumedLambda)
      filtered.warnings.push(`“${parsed.headers[ch[role]]}” states no unit and the log holds no evidence of which way it runs, so it was read as λ (below 1.00 = rich, the SAE convention). If it is EQ (above 1.00 = rich), every lean/rich figure is INVERTED — set its scale in the wideband options.`);
  for (const role of new Set(refusedChannels.map(r => r.role)))
    if (ch[role] === undefined)
      filtered.warnings.push(`No usable ${(ROLE_NAMES[role] || role).toLowerCase()} channel: ${refusedChannels.filter(r => r.role === role).map(r => `“${r.column}” was not used because ${r.why}`).join("; ")}.`);
  filtered.rejected = { pcmSilent: silence.rows, ...filtered.rejected };
  if (silence.rows) {
    const parts = [];
    if (silence.voltageRows) parts.push(`“${silence.voltageChannel}” below ${silence.minModuleVolts} V on ${silence.voltageRows.toLocaleString()} (key off or powering down)`);
    if (silence.frozenRuns.length) parts.push(`every channel identical for ${silence.frozenSec} s or more on ${silence.frozenRows.toLocaleString()} (${silence.frozenRuns.map(r => `${r.from.toFixed(1)}–${r.to.toFixed(1)} s`).join(", ")})`);
    filtered.warnings.push(`${silence.rows.toLocaleString()} rows were written after the PCM stopped reporting and were left out of every analysis — ${parts.join("; ")}${parts.length > 1 ? "; the two overlap" : ""}. The logger kept recording without fresh data.`);
  }
  for (const s of silentChannels)
    filtered.warnings.push(s.superseded
      // a dead channel that another live column covers is a note, not a gap
      ? `“${s.column}” was logged but contains no samples — “${s.superseded}” is being used as the ${(ROLE_NAMES[s.role] || s.role).toLowerCase()} channel instead. Worth removing the dead channel from the layout.`
      : `“${s.column}” was logged but contains no samples, so the ${s.role} check was skipped. The channel is in your scanner layout but the device never reported.`);
  const loopCheck = crossCheckLoop(parsed, ch, ctx);
  const wideband = analyzeWideband(parsed, ch, channelUnits, ctx);
  if (wideband.present) {
    const setupText = [...setup];
    // Closed loop holds the engine at λ 1.00 by the narrowbands, so a wideband
    // that averages something else there carries the same bias everywhere.
    const c = wideband.closedLoopCheck;
    if (!setup.length && c && c.samples >= SETUP_CHECK.closedLoopRows && Math.abs(c.errorPct) > SETUP_CHECK.closedLoopPct) {
      const fits = wideband.scale.scale === "afr" ? ` If it displays AFR on another stoich, ${(wideband.stoichs.wb.value * c.avgMeasuredLambda / c.avgCommandedLambda).toFixed(2)} would fit.` : "";
      setupText.push({ role: "widebandAfr", kind: "bias", text: `In closed loop “${wideband.channel}” averages ${Math.abs(c.errorPct)} % ${c.errorPct > 0 ? "LEANER" : "RICHER"} than the PCM holds (${c.samples.toLocaleString()} samples). The same bias is probably in the enrichment figures, where it ${c.errorPct > 0 ? "shows lean that is not there" : "HIDES the same amount of lean"}.${fits} Otherwise check the wideband's calibration, exhaust leaks and the O2 sensors.` });
      filtered.warnings.push(setupText.at(-1).text);
    }
    if (wideband.pcmStoichMissing) {
      setupText.push({ role: "commandedAfr", kind: "stoich", text: `“${wideband.commandedChannel}” is commanded AFR and the PCM's stoichiometric ratio could not be established from this log, so nothing could be compared with commanded. Set “PCM stoich” in the wideband options.` });
      filtered.warnings.push(setupText.at(-1).text);
    }
    wideband.setupWarnings = setupText;
    // what the shift changed, so a lean sample can never vanish unannounced
    if (ctx.widebandDelayMs) {
      const before = analyzeWideband(parsed, ch, channelUnits, { ...ctx, widebandDelayMs: 0 });
      wideband.delay.leanWithout = before.leanWotSamples;
      wideband.delay.summary += ` Samples lean of commanded: ${wideband.leanWotSamples} with the shift, ${before.leanWotSamples} without it.`;
    }
  }
  if (wideband.present && wideband.sensorInvalid?.implausible && !setup.some(s => s.role === "widebandAfr" && s.kind === "magnitude")) {
    const v = wideband.sensorInvalid;
    filtered.warnings.push(`“${wideband.channel}” read richer than λ ${v.minLambda} on ${v.implausible.toLocaleString()} samples — the controller was off or still heating, not the engine running that rich. Those samples, and ${v.settleSec} s after each stretch (${v.settling.toLocaleString()} more), were left out of the wideband and VE analysis.`);
  }
  if (loopCheck?.suspect)
    filtered.warnings.push(`“${loopCheck.channel}” and the commanded mixture disagree about closed loop on ${loopCheck.disagreePct}% of ${loopCheck.rows} rows (limit ${loopCheck.limitPct}%). The status channel is being trusted — check it is the right channel and that it logs as often as commanded λ before relying on the closed-/open-loop split.`);
  if (loopCheck?.unreadable)
    filtered.warnings.push(`“${loopCheck.channel}” had ${loopCheck.unreadable} ${loopCheck.unreadable === 1 ? "value that is" : "values that are"} not a recognised fuel system state (${loopCheck.unreadableValues.map(v => `“${v}”`).join(", ")}); those rows were treated as unknown loop state.`);
  const spark = analyzeSpark(parsed, ch, channelUnits, ctx);
  if (spark.krSignNote) filtered.warnings.push(`“${spark.krChannel}” ${spark.krSignNote}`);
  // both banks' pulse widths, unless the caller named the column
  const injectorPwColumns = opts.channels && "injectorPw" in opts.channels ? (ch.injectorPw === undefined ? [] : [ch.injectorPw])
    : rankPool("injectorPw", candidates.injectorPw || [], parsed, taken).pool.filter(hasDataFor("injectorPw"));
  const pulls = analyzePulls(parsed, ch, channelUnits, { ...ctx, krSign: spark.krSign, injectorPwColumns });
  const mafBins = {
    ...binByAxis(filtered.kept, ch, "mafHz", opts.binSize || 500, opts.minSamples || MIN_SAMPLES),
    axisUnit: channelUnits.mafHz?.unit ?? "Hz",
    valueUnit: "%",
    multiplierUnit: "dimensionless ratio",
  };
  // A suggestion to take fuel out, in a MAF range where enrichment measured lean
  for (const b of mafBins.bins || []) {
    const n = (wideband.leanMafHz || []).filter(hz => hz >= b.from && hz < b.to).length;
    b.leanConflict = b.enoughData && b.suggestedPct <= -SAFETY.conflictPct && n >= SAFETY.conflictRows ? n : 0;
  }
  const mafTable = opts.mafTable ? traceTable(opts.mafTable, parsed, filtered.kept, ch, channelUnits, wideband.leanMafHz, opts) : null;
  delete wideband.leanMafHz;
  // Any other live wideband (the other bank, a second sensor) is checked for
  // lean too: the sections use one, and a lean second bank went unmentioned.
  const otherWidebands = !wideband.present ? [] : rankPool("widebandAfr", candidates.widebandAfr || [], parsed, taken).pool
    .filter(i => i !== ch.widebandAfr && hasDataFor("widebandAfr")(i)).map(i => {
      const ch2 = { ...ch, widebandAfr: i };
      const s2 = { cmd: scales.cmd, wb: resolveScales(parsed, ch2, { ...opts, widebandScale: undefined }).wb };
      const w2 = analyzeWideband(parsed, ch2, channelUnits, { ...ctx, scales: s2 });
      return { channel: parsed.headers[i], samples: w2.wotSamples, lean: w2.leanWotSamples, worst: w2.worstWot };
    });
  const pwMs = injectorPwColumns.filter(i => detectUnit(parsed.headers[i] || "")?.unit === "ms");
  const safety = safetyChecks(parsed, ch, channelUnits, { opts: ctx, wideband, filtered, mafBins, injectorPwColumns: pwMs, otherWidebands });
  if (safety.doubts.length) for (const p of pulls.pulls || []) for (const f of p.findings)
    if (f.level === "ok" && /^No sample ran more than/.test(f.text)) { f.level = "note"; f.text += ` But see the safety checks (${safety.doubts.join("; ")}) before relying on that.`; }
  const yRole = ch.map !== undefined ? "map" : "load";
  const timeline = buildEvents(full, parsed, ch, channelUnits, { silence, spark, wideband, pulls, scales, opts: ctx });
  const math = opts.formulas ? mathChannels(parsed, ch, channelUnits, opts.formulas,
    { scales, stoichs: resolveStoichs(parsed, ch, opts), widebandDelayMs: ctx.widebandDelayMs, setup: wideband.setupWarnings || setup }) : null;
  return {
    headers: parsed.headers,
    safety,
    timeline,
    math,
    channels: Object.fromEntries(Object.entries(ch).map(([k, v]) =>
      [k, Array.isArray(v) ? v.map(i => parsed.headers[i]) : parsed.headers[v]])),
    channelUnits,
    missingChannels: missing,
    format: raw.format,
    resampled: parsed.resampled || null,
    // Shown, not buried: a wrong stoich silently rescales every lambda.
    pcmStoich: resolveStoichs(parsed, ch, opts).pcm,
    widebandStoich: resolveStoichs(parsed, ch, opts).wb,
    silentChannels,
    loopCheck,
    emptyChannels: parsed.headers
      .map((h, i) => (parsed.rows.some(r => isSample(r[i], true)) ? null : h))
      .filter(Boolean),
    rowCount: full.rows.length,
    pcmSilence: silence.rows ? { rows: silence.rows, voltageRows: silence.voltageRows, frozenRows: silence.frozenRows,
                                 frozenRuns: silence.frozenRuns, voltageChannel: silence.voltageChannel } : null,
    keptCount: filtered.kept.length,
    rejected: filtered.rejected,
    filters: filtered.filters,
    ectThreshold: filtered.ectThreshold,
    peProxy: filtered.peProxy,
    warnings: filtered.warnings,
    mafBins,
    mafTable,
    heat: {
      ...heatmap(filtered.kept, ch, "rpm", yRole, 500,
                 yRole === "map" && !loadToKpa(channelUnits, "map") ? 2 : 10, 5,
                 yRole === "map" ? loadToKpa(channelUnits, "map") : null, secondsByRow(parsed, ch)),
      xUnit: channelUnits.rpm?.unit ?? "RPM",
      yUnit: yRole === "map" && loadToKpa(channelUnits, "map") ? "kPa" : (channelUnits[yRole]?.unit ?? null),
      valueUnit: "%",
    },
    wideband,
    spark,
    pulls,
    airModels: analyzeAirModels(parsed, ch, channelUnits, opts),
    ve: analyzeVE(parsed, ch, channelUnits, ctx),
    scales,
    refusedChannels,
    note: "Draft readings for review. Suggestions are computed from filtered log data and must be applied by hand after you agree with them — nothing here writes to a tune.",
  };
}

// The same trims on the cells of the car's own MAF table (app/modules/maftable.mjs).
// `t` is { hz, gs, source } from the vehicle's files, or { reason }.
function traceTable(t, parsed, kept, ch, channelUnits, leanHz, opts) {
  const { file, kind, rev, xdf } = t.source || {}, about = { file, kind, rev, xdf, title: t.title };
  if (t.reason) return { ...about, reason: t.reason };
  if (ch.mafHz === undefined) return { ...about, reason: "this log has no MAF frequency channel" };
  const flow = requireUnit(channelUnits, "mafGs", "airflow", "g/s", "mass airflow");
  const r = traceMaf({ table: t, rows: parsed.rows, kept, leanHz, leanSpanHz: opts.binSize || 500, minSamples: opts.minSamples || MIN_SAMPLES, hzAt: row => num(row, ch.mafHz),
    gsAt: flow.ok ? row => { const v = num(row, ch.mafGs); return v === null ? null : flow.convert(v); } : null,
    conflictPct: SAFETY.conflictPct, conflictRows: SAFETY.conflictRows });
  return { ...about, ...r, minSamples: opts.minSamples || MIN_SAMPLES, minSteady: MAF_TRACE.minSteady, notes: r.reason ? [] : traceNotes(r, t.source) };
}

// ---------- MAF vs speed-density agreement (Gen 3) ----------
// Where the two air models disagree is where the MAF table and the VE table
// disagree. This needs no wideband and no open loop, because it compares two
// airflow estimates against each other rather than against measured fuelling —
// so it runs on an ordinary closed-loop cruise log, which VE correction cannot.
//
// Binned on the VE table's own axes (RPM x kPa) so a disagreement points at a
// cell you can actually go and look at.
//
// Draft readings. A divergence says the models differ, not which one is right.
export function analyzeAirModels(parsed, ch, channelUnits, opts = {}) {
  if (ch.dynAir === undefined || ch.mafGs === undefined)
    return { present: false, reason: "needs both a dynamic-airflow and a mass-airflow channel" };
  if (ch.rpm === undefined || ch.map === undefined)
    return { present: false, reason: "needs RPM and MAP to bin on the VE table's axes" };

  const dynReq = requireUnit(channelUnits, "dynAir", "airflow", "g/s", "dynamic airflow");
  const mafReq = requireUnit(channelUnits, "mafGs", "airflow", "g/s", "mass airflow");
  if (!dynReq.ok || !mafReq.ok)
    return { present: false, reason: (dynReq.ok ? mafReq : dynReq).reason };
  const dynGs = dynReq.convert, mafGs = mafReq.convert;

  const yScale = loadToKpa(channelUnits, "map");
  if (!yScale)
    return { present: false, reason: "manifold pressure has no unit, so it cannot be binned in kPa" };

  const rpmBin = opts.airRpmBin || 500, loadBin = opts.airLoadBin || 10;
  const minSamples = opts.minSamples || MIN_SAMPLES;
  const cells = new Map();
  let n = 0, sumDyn = 0, sumMaf = 0;

  for (const row of parsed.rows) {
    const rpm = num(row, ch.rpm), rawMap = num(row, ch.map);
    const d = num(row, ch.dynAir), m = num(row, ch.mafGs);
    if (rpm === null || rawMap === null || d === null || m === null) continue;
    if (rpm < 500) continue;
    const dg = dynGs(d), mg = mafGs(m);
    if (!(mg > 0)) continue;                       // no ratio against zero airflow
    const x = Math.floor(rpm / rpmBin) * rpmBin;
    const y = Math.floor(yScale(rawMap) / loadBin) * loadBin;
    const key = `${x}|${y}`;
    const c = cells.get(key) || { x, y, n: 0, dyn: 0, maf: 0 };
    c.n++; c.dyn += dg; c.maf += mg;
    cells.set(key, c);
    n++; sumDyn += dg; sumMaf += mg;
  }
  if (!n) return { present: false, reason: "no rows carried RPM, MAP and both airflow channels together" };

  const list = [...cells.values()].map(c => {
    const dyn = c.dyn / c.n, maf = c.maf / c.n;
    return { x: c.x, y: c.y, n: c.n,
             dynAirGs: +dyn.toFixed(3), mafGs: +maf.toFixed(3),
             // positive = the PCM's airflow exceeds what the MAF alone reports
             diffPct: +(((dyn / maf) - 1) * 100).toFixed(1),
             enoughData: c.n >= minSamples };
  });
  const usable = list.filter(c => c.enoughData);
  const worst = usable.slice().sort((a, b) => Math.abs(b.diffPct) - Math.abs(a.diffPct))[0] || null;

  return {
    present: true,
    dynAirChannel: parsed.headers[ch.dynAir], mafChannel: parsed.headers[ch.mafGs],
    rpmBin, loadBin, minSamples, samples: n,
    overallDiffPct: +(((sumDyn / sumMaf) - 1) * 100).toFixed(1),
    worst,
    cells: list,
    xs: [...new Set(list.map(c => c.x))].sort((a, b) => a - b),
    ys: [...new Set(list.map(c => c.y))].sort((a, b) => b - a),
    units: { airflow: "g/s", load: "kPa", rpm: "RPM", diff: "%" },
  };
}

// ---------- VE correction (Gen 3, open loop only) ----------
// The Gen 3 VE table is indexed RPM x MAP(kPa) and holds cylinder fill against
// theoretical maximum. The published procedure tunes it in OPEN LOOP from
// wideband error alone, applying the percentage error straight to the cell.
//
// Closed-loop data is deliberately refused. With the narrowband in control the
// PCM has already corrected the mixture through the fuel trims, so measured
// lambda sits at commanded by construction and the cell error reads as zero.
// Worse, on a MAF-primary tune those trims describe the MAF table, not the VE
// table — feeding them into VE would move the wrong table using a number that
// does not mean what it appears to.
//
// Direction: VE tells the PCM how much air is in the cylinder. Too high and it
// over-estimates air, injects too much fuel, and the mixture comes out RICH.
// So measured richer than commanded => reduce VE. factor = lambda_measured /
// lambda_commanded, applied multiplicatively.
export function analyzeVE(parsed, ch, channelUnits, opts = {}) {
  const wb = analyzeWideband(parsed, ch, channelUnits, opts);
  if (!wb.present) return { present: false, reason: `no usable wideband: ${wb.reason || "not found"}` };
  if (ch.commandedAfr === undefined)
    return { present: false, reason: "needs a commanded-mixture channel to compute the error against" };
  if (ch.rpm === undefined || ch.map === undefined)
    return { present: false, reason: "needs RPM and MAP to bin on the VE table's axes" };

  const yScale = loadToKpa(channelUnits, "map");
  if (!yScale) return { present: false, reason: "manifold pressure has no unit, so it cannot be binned in kPa" };

  const fuel = FUELS[opts.fuel || "gasoline"] || FUELS.gasoline;   // display only
  const stoichs = resolveStoichs(parsed, ch, opts);
  const wbScale = wb.scale.scale, cmdScale = wb.commandedScale?.scale;
  if (cmdScale === "afr" && !stoichs.pcm)
    return { present: false,
             reason: "commanded mixture is in AFR and the PCM's stoichiometric ratio could not be established from this log, so commanded lambda — and therefore open loop — cannot be determined without guessing" };
  const wbIdx = ch.widebandAfr, cmdIdx = ch.commandedAfr;
  const wbReader = makeWidebandReader(parsed, ch, wbScale, stoichs.wb.value, opts);

  const rpmBin = opts.veRpmBin || 500, loadBin = opts.veLoadBin || 10;
  const minSamples = opts.minSamples || MIN_SAMPLES;
  const cells = new Map();
  let openLoop = 0, closedLoopSkipped = 0, warmupSkipped = 0, decelSkipped = 0, faultSkipped = 0;
  const loop = makeLoopReader(parsed, ch);
  const isWarmup = makeWarmupTest(parsed, ch, channelUnits, opts);

  for (const row of parsed.rows) {
    const rpm = num(row, ch.rpm), rawMap = num(row, ch.map);
    const meas = wbReader.read(row);
    const cmd = toLambda(num(row, cmdIdx), cmdScale, stoichs.pcm?.value);
    if (rpm === null || rawMap === null || meas === null || cmd === null || rpm < 500) continue;

    // Open loop = the PCM is not trimming to the narrowband. Without Fuel
    // System Status, a commanded mixture away from stoichiometric marks it.
    // With it, the status decides — so a warm session with closed loop
    // disabled counts even at λ 1.00 — and adds vetoes: "OL - Accel/Decel" at
    // λ 1.00 is decel fuel cut (the wideband reads air, and the cell would be
    // "corrected" by 50%), and warm-up open loop is wall-wetting, not VE.
    const status = loop ? loop(row) : null;
    const nearStoich = Math.abs(cmd - 1) <= 0.02;
    if (status ? status.closed : nearStoich) { closedLoopSkipped++; continue; }
    if (status?.reason === "fault") { faultSkipped++; continue; }
    if (isWarmup(status, row)) { warmupSkipped++; continue; }
    if (status?.reason === "accelDecel" && nearStoich) { decelSkipped++; continue; }
    if (!(cmd > 0)) continue;

    const x = Math.floor(rpm / rpmBin) * rpmBin;
    const y = Math.floor(yScale(rawMap) / loadBin) * loadBin;
    const key = `${x}|${y}`;
    const c = cells.get(key) || { x, y, n: 0, sumFactor: 0, sumMeas: 0, sumCmd: 0 };
    c.n++; c.sumFactor += meas / cmd; c.sumMeas += meas; c.sumCmd += cmd;
    cells.set(key, c);
    openLoop++;
  }

  if (!openLoop) {
    return {
      present: false,
      closedLoopSkipped,
      reason: "no open-loop samples in this log, so no VE correction can be computed",
      fix: "Log a wide-open pull, or a drive with the MAF disabled, to get numbers here",
    };
  }

  const list = [...cells.values()].map(c => {
    const factor = c.sumFactor / c.n;
    return {
      x: c.x, y: c.y, n: c.n,
      avgMeasuredLambda: +(c.sumMeas / c.n).toFixed(3),
      avgCommandedLambda: +(c.sumCmd / c.n).toFixed(3),
      multiplier: +factor.toFixed(4),
      changePct: +((factor - 1) * 100).toFixed(1),
      enoughData: c.n >= minSamples,
    };
  });

  return {
    present: true,
    channel: parsed.headers[wbIdx], commandedChannel: parsed.headers[cmdIdx],
    scale: wb.scale, commandedScale: wb.commandedScale,
    fuel: { key: opts.fuel || "gasoline", ...fuel },
    openLoopSamples: openLoop, closedLoopSkipped, warmupSkipped, decelSkipped, faultSkipped,
    openLoopBasis: ch.closedLoop !== undefined
      ? `the Fuel System Status channel (${parsed.headers[ch.closedLoop]}), excluding warm-up and decel fuel cut`
      : "commanded mixture more than 2% from stoichiometric — no Fuel System Status channel was logged, so this is an inference",
    rpmBin, loadBin, minSamples,
    cells: list,
    xs: [...new Set(list.map(c => c.x))].sort((a, b) => a - b),
    ys: [...new Set(list.map(c => c.y))].sort((a, b) => b - a),
    units: { load: "kPa", rpm: "RPM", multiplier: "dimensionless ratio", change: "%" },
  };
}

// ---------- event timeline ----------
// Where in the log things happened, as markers a person can click. Borrowed
// from log viewers (Datazap, NorCal's LogApp): an event is only useful if you
// can see every channel at that instant, so each carries a snapshot.
// Built from what the analysis already found — nothing new is inferred here.
export const EVENT_TYPES = {
  knock:   { label: "Knock retard",                   short: "Knock",        severity: 3 },
  lean:    { label: "Lean of commanded (enrichment)", short: "Lean",         severity: 3 },
  pull:    { label: "Wide-open pull",                 short: "Pull",         severity: 0 },
  silent:  { label: "PCM not reporting",              short: "PCM silent",   severity: 1 },
  warmup:  { label: "Warm-up / O2 sensors not ready", short: "Warm-up",      severity: 1 },
  dfco:    { label: "Decel fuel cut",                 short: "Decel cut",    severity: 0 },
  wbOff:   { label: "Wideband off or heating",        short: "Wideband off", severity: 1 },
  session: { label: "New logging session",            short: "Session",      severity: 0 },
};
const MAX_EVENTS = 150;

export function buildEvents(full, parsed, ch, channelUnits, { silence, spark, wideband, pulls, scales, opts = {} } = {}) {
  const ti = ch.time ?? parsed.timeIdx;
  if (ti === undefined || ti < 0) return { events: [], types: EVENT_TYPES, durationSec: null };
  const times = parsed.rows.map(r => num(r, ti));
  const fullTimes = full.rows.map(r => num(r, ti));
  const t0 = fullTimes.find(t => t !== null) ?? 0;
  const tLast = [...fullTimes].reverse().find(t => t !== null) ?? t0;
  const nearest = t => {
    let lo = 0, hi = times.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if ((times[mid] ?? -Infinity) < t) lo = mid + 1; else hi = mid; }
    if (lo > 0 && Math.abs((times[lo - 1] ?? Infinity) - t) < Math.abs((times[lo] ?? Infinity) - t)) lo--;
    return parsed.rows[lo];
  };
  const snapshot = t => {
    const row = nearest(t);
    if (!row) return [];
    return parsed.headers.map((h, i) => ({ channel: h, value: row[i] }))
      .filter(x => x.value !== null && x.value !== undefined && x.value !== "")
      .map(x => ({ ...x, value: typeof x.value === "number" ? +x.value.toFixed(3) : x.value }));
  };
  const ev = (type, t, tEnd, detail, weight = 0) => ({ type, t: +t.toFixed(2), tEnd: tEnd != null ? +tEnd.toFixed(2) : null,
    label: EVENT_TYPES[type].label, severity: EVENT_TYPES[type].severity, detail, weight });
  const out = [];

  for (const e of spark?.events || []) if (e.t != null)
    out.push(ev("knock", e.t, null, `${e.peakKr}° retard at ${e.rpm} RPM${e.load != null ? `, ${e.load} ${spark.yUnit || ""}` : ""}`, e.peakKr));
  for (const r of wideband?.leanRuns || [])
    out.push(ev("lean", r.t, r.tEnd > r.t ? r.tEnd : null, `λ ${r.worstLambda}${r.commanded != null ? ` against λ ${r.commanded} commanded` : ""} at ${Math.round(r.rpm)} RPM, ${r.samples} sample${r.samples === 1 ? "" : "s"}`,
      r.commanded ? r.worstLambda / r.commanded : r.worstLambda));
  for (const p of pulls?.pulls || [])
    out.push(ev("pull", p.t, p.tEnd, `pull ${p.n}: ${p.rpmFrom}–${p.rpmTo} RPM in ${p.sec} s`, p.rpmTo - p.rpmFrom));
  for (const r of wideband?.sensorInvalid?.runs || [])
    out.push(ev("wbOff", r.t, r.tEnd > r.t ? r.tEnd : null, "readings richer than λ 0.60 — the controller, not the engine", r.tEnd - r.t));

  // PCM-silent stretches, from the rows removed before analysis
  if (silence?.dead?.size) {
    let start = null, prev = null;
    const close = () => { if (start !== null) out.push(ev("silent", start, prev > start ? prev : null, `no fresh data from ${start.toFixed(1)} s to ${prev.toFixed(1)} s`, prev - start)); start = null; };
    full.rows.forEach((r, i) => {
      const t = fullTimes[i];
      if (t === null) return;
      if (silence.dead.has(i)) { if (start === null) start = t; prev = t; } else close();
    });
    close();
  }

  // warm-up and decel-cut periods, from the loop status where it was logged
  const loop = makeLoopReader(parsed, ch);
  if (loop) {
    const isWarmup = makeWarmupTest(parsed, ch, channelUnits, opts);
    const cmdScale = scales?.cmd?.scale;
    const pcm = cmdScale === "afr" ? resolveStoichs(parsed, ch, opts).pcm?.value : null;
    const open = { warmup: null, dfco: null };
    const flush = (type, tEnd) => {
      const o = open[type]; if (!o) return;
      if (tEnd - o >= 1) out.push(ev(type, o, tEnd, `${(tEnd - o).toFixed(1)} s`, tEnd - o));
      open[type] = null;
    };
    parsed.rows.forEach((row, i) => {
      const t = times[i]; if (t === null) return;
      const s = loop(row);
      const cmd = ch.commandedAfr !== undefined ? toLambda(num(row, ch.commandedAfr), cmdScale, pcm) : null;
      const states = {
        warmup: !!s && isWarmup(s, row),
        dfco: !!s && !s.closed && s.reason === "accelDecel" && cmd !== null && Math.abs(cmd - 1) <= 0.02,
      };
      for (const type of ["warmup", "dfco"]) {
        if (states[type] && open[type] === null) open[type] = t;
        else if (!states[type] && open[type] !== null) flush(type, t);
      }
    });
    for (const type of ["warmup", "dfco"]) flush(type, times.filter(t => t !== null).at(-1) ?? 0);
  }

  for (const b of parsed.resampled?.sessionBoundaries || [])
    out.push(ev("session", b, null, "the logger restarted; time continues from the previous session", 0));

  // keep the most important of each type within the cap, then order by time
  const byType = {};
  for (const e of out) (byType[e.type] ??= []).push(e);
  const share = Math.max(10, Math.floor(MAX_EVENTS / Math.max(1, Object.keys(byType).length)));
  const kept = Object.values(byType).flatMap(list => list.sort((a, b) => b.weight - a.weight).slice(0, share));
  const dropped = out.length - kept.length;
  kept.sort((a, b) => a.t - b.t);
  for (const e of kept) { e.snapshot = snapshot(e.t); delete e.weight; }
  return { events: kept, dropped, types: EVENT_TYPES, startSec: +t0.toFixed(2), durationSec: +(tLast - t0).toFixed(2) };
}

// ---------- before / after: two logs compared ----------
// "Did v002 fix it?" — the question every revision exists to answer, and one
// only this app can ask directly, because every log here names its revision.
// Only like is compared with like: a MAF bin, a WOT RPM band, a knock count.
// Anything one log covers and the other does not is reported, not compared.
const revOf = file => String(file || "").match(/_(v\d{3})_/)?.[1] || null;

export function compareAnalyses(a, b, { fileA = "", fileB = "" } = {}) {
  const round = (v, d = 2) => (v == null ? null : +v.toFixed(d));
  const warnings = [];
  const binsA = new Map((a.mafBins?.bins || []).filter(x => x.enoughData).map(x => [x.from, x]));
  const binsB = new Map((b.mafBins?.bins || []).filter(x => x.enoughData).map(x => [x.from, x]));
  const maf = [...new Set([...binsA.keys(), ...binsB.keys()])].sort((x, y) => x - y).map(from => {
    const x = binsA.get(from), y = binsB.get(from);
    return { from, to: (x || y).to, nA: x?.n ?? null, nB: y?.n ?? null,
             trimA: x?.avgTotal ?? null, trimB: y?.avgTotal ?? null,
             delta: x && y ? round(y.avgTotal - x.avgTotal) : null,
             // closer to zero is better: the PCM is correcting less
             better: x && y ? Math.abs(y.avgTotal) < Math.abs(x.avgTotal) : null };
  });
  const onlyOne = maf.filter(m => m.delta === null).length;

  const wotA = new Map((a.wideband?.wot || []).map(x => [x.from, x]));
  const wotB = new Map((b.wideband?.wot || []).map(x => [x.from, x]));
  const wot = [...new Set([...wotA.keys(), ...wotB.keys()])].sort((x, y) => x - y).map(from => {
    const x = wotA.get(from), y = wotB.get(from);
    return { from, to: (x || y).to, nA: x?.n ?? null, nB: y?.n ?? null,
             errorA: x?.errorPct ?? null, errorB: y?.errorPct ?? null,
             leanA: x?.lean ?? null, leanB: y?.lean ?? null,
             delta: x?.errorPct != null && y?.errorPct != null ? round(y.errorPct - x.errorPct, 1) : null };
  });
  for (const [label, r] of [["Before", a], ["After", b]]) {
    for (const s of r.wideband?.setupWarnings || []) warnings.push(`${label}: ${s.text}`);
    if (r.wideband?.scale?.assumedLambda || r.wideband?.commandedScale?.assumedLambda)
      warnings.push(`${label}: a mixture channel states no unit and was read as λ. If it is EQ, lean and rich are SWAPPED in that log's figures, and the change between the logs means nothing.`);
  }
  // One line per check. The full advice is in each log's own analysis; here it
  // is enough to know which log, and the figure.
  const firedIn = r => (r.safety?.checks || []).filter(c => (c.status === "alert" || c.status === "warn") && c.id !== "setup");
  const first = t => t.split(/(?<=\.)\s+(?=[A-Z“])/)[0];
  for (const { id, title } of SAFETY_CHECKS) {
    const ca = firedIn(a).find(c => c.id === id), cb = firedIn(b).find(c => c.id === id);
    if (ca && cb) warnings.push(`Both: ${midSentence(title)}. Before: ${first(ca.text)} After: ${first(cb.text)}`);
    else if (ca || cb) warnings.push(`${ca ? "Before" : "After"}: ${midSentence(title)}. ${first((ca || cb).text)}`);
  }
  const wbs = [a, b].filter(r => r.wideband?.present).length;
  if (wbs < 2) warnings.push(`${wbs ? "Only one" : "Neither"} of the logs has a wideband, so enrichment cannot be compared.`);
  if (onlyOne) warnings.push(`${onlyOne} MAF range${onlyOne === 1 ? " has" : "s have"} enough samples in only one of the two logs, so ${onlyOne === 1 ? "it is" : "they are"} shown but not compared.`);

  const knock = s => ({ samples: s?.krSamples ?? null, events: s?.eventCount ?? null, worst: s?.worst?.kr ?? null, present: !!s?.hasKnockChannel });
  const cl = w => w?.closedLoopCheck ? { errorPct: w.closedLoopCheck.errorPct, samples: w.closedLoopCheck.samples } : null;

  return {
    a: { file: fileA, rev: revOf(fileA), rows: a.rowCount, usable: a.keptCount },
    b: { file: fileB, rev: revOf(fileB), rows: b.rowCount, usable: b.keptCount },
    maf, wot,
    knock: { a: knock(a.spark), b: knock(b.spark) },
    closedLoop: { a: cl(a.wideband), b: cl(b.wideband) },
    leanSamples: { a: a.wideband?.leanWotSamples ?? null, b: b.wideband?.leanWotSamples ?? null,
                   wotA: a.wideband?.wotSamples ?? null, wotB: b.wideband?.wotSamples ?? null },
    warnings,
    units: { trim: "%", error: "% leaner than commanded (positive = lean)", knock: "° crank", maf: "Hz", rpm: "RPM" },
  };
}

// ---------- math channels ----------
// Your User Math formulas, evaluated against a log. Borrowed from MegaLogViewer
// and LibreTune. VCM Scanner references ([50030.92]) resolve through the
// parameter-ID row HP Tuners exports carry; plain names (RPM, LTFT) through the
// channels the analysis already identified. Nothing is guessed: a formula with
// an input this log lacks is listed with the reason, never computed from zeros.
//
// Names that imply a SCALE are converted, never passed raw. The seed formula
// (WB_AFR − Commanded_AFR) / Commanded_AFR × 100 came out at 1376% on a real
// log: commanded was logged in λ (≈1.0) and subtracted from a wideband in AFR
// (≈14.7). Every *_AFR input is now λ × ONE stoich (the wideband's display
// stoich), so two AFRs always compare; *_LAMBDA inputs are plain λ.
const NAME_ROLES = {
  rpm: "rpm", ltft: "ltft", stft: "stft", ect: "ect", iat: "iat", tps: "tps", map: "map",
  maf_hz: "mafHz", maf: "mafGs", kr: "knockRetard", knock: "knockRetard", spark: "spark",
  ipw_ms: "injectorPw", ipw: "injectorPw", dynair: "dynAir", load: "load",
  wb_afr: { role: "widebandAfr", as: "afr" }, wb_lambda: { role: "widebandAfr", as: "lambda" },
  commanded_afr: { role: "commandedAfr", as: "afr" }, commanded_lambda: { role: "commandedAfr", as: "lambda" },
};

// A mixture channel can be λ (below 1 rich), EQ (ABOVE 1 rich) or AFR (about
// 14.7 × λ). Inside a formula those are three different numbers for the same
// mixture, and two of them run in opposite directions. The analysis settles the
// scale once and converts; a formula can still reach a mixture column raw —
// through a VCM Scanner reference ([2701]), a role name (widebandAfr), or a
// second wideband — so every mixture input is classified, and a formula that
// would compare two different scales is refused rather than computed.
const FAMILY_WORDS = { lambda: "λ (below 1.00 = rich)", eq: "EQ (ABOVE 1.00 = rich)", afr: "AFR" };
export const isMixtureHeader = h => {
  const u = detectUnit(h || "");
  if (u?.known) return /^(λ|afr|eq)$/i.test(u.unit);   // a declared unit settles it: "AEM Oil Pressure [psi]" is not
  return [...PATTERNS.widebandAfr, ...PATTERNS.commandedAfr].some(re => re.test(h || ""))
    && !/trim|fuel\s*sys|status|volt|press|temp|oil|boost/i.test(h || "");
};

// Checked when a formula is SAVED, before any log exists: what can be told
// from the names alone. The full check runs on every log in mathChannels.
export function mixtureLint(expression) {
  const c = compile(expression || "");
  if (!c.ok) return [];
  const vars = c.vars.map(v => v.toLowerCase());
  const out = [];
  const lam = vars.filter(v => v === "wb_lambda" || v === "commanded_lambda");
  const afr = vars.filter(v => v === "wb_afr" || v === "commanded_afr");
  if (lam.length && afr.length)
    out.push(`mixes λ (${lam.join(", ")}) with AFR (${afr.join(", ")}) — about 14.7× apart, so the result is a large figure that looks like a real rich or lean reading. Use all-λ or all-AFR names; it will not be computed as written.`);
  const raw = c.vars.filter(v => v === "widebandAfr" || v === "commandedAfr");
  if (raw.length)
    out.push(`${raw.join(", ")} reads the column exactly as logged, which may be λ, EQ (above 1.00 = rich) or AFR on either stoich. WB_LAMBDA / Commanded_LAMBDA (or WB_AFR / Commanded_AFR) are converted onto one scale first.`);
  if (c.refs.length && (lam.length || afr.length || raw.length))
    out.push("combines a scanner reference with a mixture input — if the reference is a wideband or commanded column, its scale is checked against the others on each log, and the formula is refused there if they differ.");
  return out;
}

export function mathChannels(parsed, ch, channelUnits, formulas, { scales = null, stoichs = null, widebandDelayMs = 0, setup = [] } = {}) {
  const computed = [], skipped = [];
  const ids = parsed.parameterIds || [];
  const sample = i => parsed.rows.map(r => num(r, i)).filter(v => v !== null).slice(0, 400);
  const trimCols = new Set([].concat(ch.ltft ?? [], ch.stft ?? []));
  // the analysis's own view of when the wideband can be believed, built once
  let wbReader = ch.widebandAfr !== undefined && scales?.wb?.scale
    ? makeWidebandReader(parsed, ch, scales.wb.scale, stoichs?.wb?.value, { widebandDelayMs }) : null;
  // a reader that can convert nothing (AFR with no stoich) would drop every row
  if (wbReader && !parsed.rows.some(r => wbReader.read(r) !== null)) wbReader = null;
  const loop = makeLoopReader(parsed, ch);

  for (const f of formulas || []) {
    const base = { id: f.id, name: f.name, expression: f.expression, unit: f.units || "" };
    const platform = f.platform || "any";
    if (platform !== "any") { skipped.push({ ...base, reason: `tagged for ${platform} — retag it as “any” once it is verified on this vehicle` }); continue; }
    const c = compile(f.expression);
    if (!c.ok) { skipped.push({ ...base, reason: `the formula ${c.error}` }); continue; }
    if (!c.vars.length && !c.refs.length) { skipped.push({ ...base, reason: "has no inputs" }); continue; }

    // resolve every input to a column (or the bank average for trims)
    const inputs = {}, caveats = [], missing = [], mixture = {};
    let directionWarn = false;
    // What scale a RAW mixture input is on: the analysis's decision for the
    // wideband and commanded columns, the column's own evidence for any other.
    const rawMixture = (label, cols) => {
      const role = cols.every(i => i === ch.widebandAfr) ? "wb" : cols.every(i => i === ch.commandedAfr) ? "cmd" : null;
      if (!role && !cols.some(i => isMixtureHeader(parsed.headers[i]))) return;
      const sc = role === "wb" ? scales?.wb : role === "cmd" ? scales?.cmd : detectScale(parsed.headers[cols[0]], sample(cols[0]));
      mixture[label] = { scale: sc?.scale ?? null, raw: true, role };
    };
    for (const r of c.refs) {
      const col = ids.indexOf(r.parameterID);
      if (col < 0) { missing.push(r.token); continue; }
      inputs[r.token] = [col];
      if (r.unitId) caveats.push(`${r.token}: unit code ${r.unitId} cannot be checked against the log's unit (${detectUnit(parsed.headers[col])?.unit || "not stated"})`);
      rawMixture(r.token, [col]);
    }
    const convertFor = {};
    for (const v of c.vars) {
      const spec = NAME_ROLES[v.toLowerCase()] || (ch[v] !== undefined ? v : null);
      const role = typeof spec === "object" && spec ? spec.role : spec;
      const idx = role ? ch[role] : undefined;
      if (idx === undefined) { missing.push(v); continue; }
      inputs[v] = [].concat(idx);
      if (spec?.as) {
        const sc = role === "widebandAfr" ? scales?.wb : scales?.cmd;
        const stoich = role === "widebandAfr" ? stoichs?.wb?.value : stoichs?.pcm?.value;
        const basis = stoichs?.wb?.value;
        if (!sc || !["lambda", "eq", "afr", "ratio-ambiguous"].includes(sc.scale) || (sc.scale === "afr" && !stoich) || (spec.as === "afr" && !basis)) {
          missing.push(`${v} (its scale or stoich could not be established)`); continue;
        }
        convertFor[v] = raw => { const l = toLambda(raw, sc.scale, stoich); return l === null ? null : spec.as === "afr" ? l * basis : l; };
        mixture[v] = { scale: spec.as, raw: false, assumed: sc.scale === "ratio-ambiguous" };
        if (spec.as === "afr") caveats.push(`${v} expressed as λ × ${basis} (the wideband's display stoich), so every AFR in the formula is on one basis`);
      } else rawMixture(v, inputs[v]);
    }
    if (missing.length) { skipped.push({ ...base, reason: `needs ${missing.join(", ")}, which this log does not have` }); continue; }

    // ---- mixture inputs: one scale per formula, or no result ----
    const mixed = Object.entries(mixture);
    const family = m => (m.scale === "ratio-ambiguous" ? "lambda" : m.scale);
    const unknown = mixed.filter(([, m]) => !m.scale);
    const families = [...new Set(mixed.filter(([, m]) => m.scale).map(([, m]) => family(m)))];
    const named = mixed.map(([k, m]) => `${k} is ${m.scale ? FAMILY_WORDS[family(m)] : "a mixture of unknown scale"}`).join(", ");
    if (unknown.length && mixed.length > 1) {
      skipped.push({ ...base, direction: true, reason: `cannot tell whether ${unknown.map(([k]) => k).join(", ")} is λ, EQ or AFR, so comparing it with the other mixture input could invert lean and rich (${named})` });
      continue;
    }
    if (families.length > 1) {
      const why = families.includes("eq") && families.length > 1
        ? "λ and EQ run in opposite directions, so a lean mixture would come out rich and a rich one lean"
        : "AFR is about 14.7 × λ, so the result is a scale error that reads as a large, plausible-looking rich or lean figure";
      skipped.push({ ...base, direction: true, reason: `mixes mixture scales — ${named}. ${why}. Use WB_LAMBDA and Commanded_LAMBDA (or WB_AFR and Commanded_AFR): the app converts both onto one scale` });
      continue;
    }
    // AFR against AFR is only fair on one stoich. The converted names and the
    // wideband's own AFR sit on the wideband's display stoich; the PCM's raw
    // commanded AFR sits on the PCM's (14.12 on this car against 14.7).
    const afrIn = mixed.filter(([, m]) => family(m) === "afr");
    if (afrIn.length > 1) {
      const wbS = stoichs?.wb?.value, pcmS = stoichs?.pcm?.value;
      const basisOf = m => (!m.raw || m.role === "wb") ? wbS : m.role === "cmd" ? pcmS : null;
      const bases = afrIn.map(([k, m]) => [k, basisOf(m)]);
      const known = bases.filter(([, b]) => b);
      const lo = Math.min(...known.map(([, b]) => b)), hi = Math.max(...known.map(([, b]) => b));
      if (known.length > 1 && (hi - lo) / lo > 0.005) {
        skipped.push({ ...base, direction: true, reason: `compares AFRs built on different stoichs (${known.map(([k, b]) => `${k}: ${b}`).join(", ")}): a row exactly on target would read ${(100 * (hi - lo) / lo).toFixed(1)} % off. Use WB_AFR and Commanded_AFR, which are put on one basis` });
        continue;
      }
      if (known.length < bases.length) { caveats.push(`compares AFR inputs whose stoich could not all be established (${bases.filter(([, b]) => !b).map(([k]) => k).join(", ")}) — if they differ, every figure is biased lean or rich by the difference`); directionWarn = true; }
    }
    for (const [k, m] of mixed) {
      if (m.raw && m.scale === "eq") { caveats.push(`${k} is EQ (fuel ÷ air): ABOVE 1.00 is rich — the opposite of λ. Read the sign of this result with that in mind`); directionWarn = true; }
      if (m.scale === "ratio-ambiguous" || m.assumed) {
        // the analysis says this loudly; a formula built on the same column must too
        caveats.push(`${k}: the log does not say whether this column is λ or EQ, and nothing in it settled the question — it was read as λ. If it is EQ, rich and lean are swapped in this result`);
        directionWarn = true;
      }
    }

    // a column whose scale the log contradicts is no better inside a formula
    for (const s of setup) if (Object.values(inputs).some(cols => cols.includes(ch[s.role]))) { caveats.push(s.text); directionWarn = true; }

    // ---- rows the wideband cannot speak for ----
    const usesWb = Object.values(inputs).some(cols => cols.includes(ch.widebandAfr));
    const usesTrim = Object.values(inputs).some(cols => cols.some(i => trimCols.has(i)));
    let sensorOff = 0, fuelCut = 0, held = null, heldT = null;
    const ti = ch.time ?? parsed.timeIdx;
    const excluded = row => {
      if (!usesWb || !wbReader) return false;
      // the status channel logs less often than the wideband: hold its last
      // value for up to 1 s, or fuel-cut rows between two samples slip through
      const t = num(row, ti), now = loop?.(row);
      if (now) { held = now; heldT = t; }
      const s = now || (held && t !== null && heldT !== null && t - heldT <= 1 ? held : null);
      // judge the reading this row will actually use — with a delay applied it
      // comes from a later row, and that is the one that may be heating
      const src = wbReader.source(row);
      if (!src || num(src, ch.widebandAfr) === null) return false;
      const l = wbReader.read(row);
      // controller off or heating reads absurdly RICH: a false rich, not data
      if (l === null) { sensorOff++; return true; }
      // decel fuel cut: the sensor reads air, a false LEAN. The same rule as
      // the VE analysis and the event timeline: "Accel/Decel" with λ 1.00
      // commanded. Accel enrichment commands rich, so a real lean tip-in —
      // worth seeing — is never taken for fuel cut.
      const cmd = ch.commandedAfr !== undefined ? toLambda(num(row, ch.commandedAfr), scales?.cmd?.scale, stoichs?.pcm?.value) : null;
      if (s && !s.closed && s.reason === "accelDecel" && cmd !== null && Math.abs(cmd - 1) <= 0.02) { fuelCut++; return true; }
      return false;
    };
    if (usesWb && loop && ch.commandedAfr === undefined) { caveats.push("no commanded mixture channel, so decel fuel cut could not be told from accel enrichment and was not left out — the leanest figures may be fuel cut, not combustion"); directionWarn = true; }
    if (usesWb && !loop) { caveats.push("no fuel-system status channel, so decel fuel cut could not be left out — the sensor reads air there, so the leanest figures may be fuel cut, not combustion"); directionWarn = true; }
    if (usesTrim) caveats.push("averaged over every row, open loop included, where the PCM is not adjusting trims — for MAF corrections use the MAF table, which uses warm, steady, closed-loop rows only");

    let n = 0, sum = 0, min = Infinity, max = -Infinity;
    for (const row of parsed.rows) {
      if (excluded(row)) continue;
      const env = {};
      for (const [k, cols] of Object.entries(inputs)) {
        // the wideband column is read where its reading for this row landed
        const vals = cols.map(i => { const r = i === ch.widebandAfr && wbReader ? wbReader.source(row) : row; return r ? num(r, i) : null; }).filter(x => x !== null);
        let v = vals.length === cols.length && vals.length ? vals.reduce((p, q) => p + q, 0) / vals.length : null;
        if (v !== null && convertFor[k]) v = convertFor[k](v);
        env[k] = v;
      }
      const v = c.eval(env);
      if (!Number.isFinite(v)) continue;
      n++; sum += v; if (v < min) min = v; if (v > max) max = v;
    }
    if (sensorOff) caveats.push(`${sensorOff.toLocaleString()} row${sensorOff === 1 ? "" : "s"} left out where the wideband was off, heating or settling (it reads falsely rich then)`);
    if (fuelCut) caveats.push(`${fuelCut.toLocaleString()} row${fuelCut === 1 ? "" : "s"} of decel fuel cut left out (the sensor reads air, falsely lean)`);
    if (!n) { skipped.push({ ...base, reason: "its inputs never appear together on one row of this log" }); continue; }
    computed.push({ ...base, samples: n, min: +min.toFixed(3), avg: +(sum / n).toFixed(3), max: +max.toFixed(3),
                    inputs: Object.fromEntries(Object.entries(inputs).map(([k, cols]) => [k, cols.map(i => parsed.headers[i]).join(" + ")])),
                    status: f.status || "unverified", caveats, directionWarning: directionWarn });
  }
  return { computed, skipped, note: "Computed from your formulas on this log's rows. Unverified formulas stay unverified — check one against a known value before trusting it." };
}
