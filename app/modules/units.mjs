// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Units — one place where a number gets its unit, and the only place a
// conversion happens. Pure functions, no deps.
//
// Two standing rules from the repo, enforced here:
//   1. Every value states its unit.
//   2. Nothing is silently converted — a converted value always carries the
//      unit it came from, and an unknown unit is reported as unknown rather
//      than assumed.

// Quantities we can convert. Anything not listed (%, Hz, RPM, °crank, ms, V,
// g, lb) is already unambiguous in this domain: label it, never convert it.
export const QUANTITIES = {
  temperature: { canonical: "°F", units: ["°F", "°C"] },
  pressure:    { canonical: "kPa", units: ["kPa", "psi", "inHg", "bar"] },
  // HP Tuners logs mass airflow in lb/min but the derived airflow channels
  // (Dynamic Airflow, Idle Desired Airflow, Injector Flow Rate) in lb/h.
  airflow:     { canonical: "g/s", units: ["g/s", "lb/min", "lb/h"] },
  speed:       { canonical: "mph", units: ["mph", "km/h"] },
};

// Exact factors relative to each family's canonical unit.
const TO_CANONICAL = {
  "kPa": v => v,
  "psi": v => v * 6.894757293168361,
  "inHg": v => v * 3.386388640341,
  "bar": v => v * 100,
  "g/s": v => v,
  "lb/min": v => v * (453.59237 / 60),
  "lb/h":   v => v * (453.59237 / 3600),
  "mph": v => v,
  "km/h": v => v / 1.609344,
};
const FROM_CANONICAL = {
  "kPa": v => v,
  "psi": v => v / 6.894757293168361,
  "inHg": v => v / 3.386388640341,
  "bar": v => v / 100,
  "g/s": v => v,
  "lb/min": v => v / (453.59237 / 60),
  "lb/h":   v => v / (453.59237 / 3600),
  "mph": v => v,
  "km/h": v => v * 1.609344,
};

export function quantityOf(unit) {
  for (const [q, def] of Object.entries(QUANTITIES)) if (def.units.includes(unit)) return q;
  return null;
}

/** Convert an ABSOLUTE measurement. Temperature has an offset, so this is not
 *  the same as converting a difference — see convertDelta. */
export function convert(value, from, to) {
  if (value == null || !Number.isFinite(value)) return null;
  // An unknown unit is not a licence to skip the conversion. Returning the
  // value untouched hands back a number wearing the WRONG unit — a psi reading
  // labelled kPa is out by 6.9x, and nothing anywhere says so. Both sides
  // absent is different: nothing is known and nothing is claimed, so a no-op
  // is honest. One side absent is always a bug at the call site.
  if (!from !== !to)
    throw new Error(`refusing to convert with an unknown unit (${from ?? "unknown"} -> ${to ?? "unknown"}) — `
      + `an unconverted value would be returned as if it were already ${to ?? from}`);
  if (from === to || (!from && !to)) return value;
  const q = quantityOf(from);
  if (!q || q !== quantityOf(to)) throw new Error(`cannot convert ${from} to ${to}`);
  if (q === "temperature") {
    const c = from === "°F" ? (value - 32) * 5 / 9 : value;
    return to === "°F" ? c * 9 / 5 + 32 : c;
  }
  return FROM_CANONICAL[to](TO_CANONICAL[from](value));
}

/** Convert a DIFFERENCE between two measurements. A 10 °F change is a 5.56 °C
 *  change, not -12.2 °C — the offset must not be applied twice. */
export function convertDelta(value, from, to) {
  if (value == null || !Number.isFinite(value)) return null;
  // An unknown unit is not a licence to skip the conversion. Returning the
  // value untouched hands back a number wearing the WRONG unit — a psi reading
  // labelled kPa is out by 6.9x, and nothing anywhere says so. Both sides
  // absent is different: nothing is known and nothing is claimed, so a no-op
  // is honest. One side absent is always a bug at the call site.
  if (!from !== !to)
    throw new Error(`refusing to convert with an unknown unit (${from ?? "unknown"} -> ${to ?? "unknown"}) — `
      + `an unconverted value would be returned as if it were already ${to ?? from}`);
  if (from === to || (!from && !to)) return value;
  const q = quantityOf(from);
  if (!q || q !== quantityOf(to)) throw new Error(`cannot convert ${from} to ${to}`);
  if (q === "temperature") return from === "°F" ? value * 5 / 9 : value * 9 / 5;
  return FROM_CANONICAL[to](TO_CANONICAL[from](value));
}

// Unit spellings seen in VCM Scanner / PCM Logger / MegaLogViewer exports.
// Order matters: longer, more specific patterns first.
const UNIT_PATTERNS = [
  [/\b(deg\s*)?[°]?\s*F\b|fahrenheit/i, "°F"],
  [/\b(deg\s*)?[°]?\s*C\b|celsius|centigrade/i, "°C"],
  [/\bkpa\b|kilopascal/i, "kPa"],
  // psig is GAUGE pressure — relative to an atmosphere the log does not
  // record — so it is recognised (below) but never converted to absolute.
  [/\bpsia?\b(?!\s*g)/i, "psi"],
  [/\bin\.?\s*hg\b|inches\s*hg/i, "inHg"],
  [/\bbar\b/i, "bar"],
  [/\blb\s*\/?\s*min\b|lbs?\/min|pounds?\s*per\s*min/i, "lb/min"],
  // after lb/min so "lb/min" can never be read as an hourly rate
  [/\blb\s*\/?\s*(h|hr|hour)\b|lbs?\/(h|hr)|pounds?\s*per\s*(h|hr|hour)\b/i, "lb/h"],
  [/\bg\s*\/\s*s(ec)?\b|grams?\s*per\s*sec|\bgps\b/i, "g/s"],
  [/\bkm\s*\/?\s*h\b|kph|km\/hr/i, "km/h"],
  [/\bmph\b|miles\s*per\s*hour/i, "mph"],
];

// Units we recognise but never convert — knowing them still beats guessing.
const PASSTHROUGH = [
  [/\bpsig\b|\bpsi\s*gauge\b/i, "psig"],
  [/\bhz\b|hertz/i, "Hz"], [/\brpm\b/i, "RPM"], [/%|percent/i, "%"],
  [/\bdeg(rees)?\b|[°](?!\s*[FC])/i, "°"], [/\bms\b|millisec/i, "ms"],
  [/\bmv\b|millivolt/i, "mV"], [/\b(volts?|v)\b/i, "V"], [/\bkpa?\/s\b/i, "kPa/s"], [/\bafr\b/i, "AFR"],
  [/^λ$|\blambda\b/i, "λ"], [/^(eqr?|equiv\w*)$/i, "EQ"], [/\bsec(onds?)?\b|\bs\b/i, "s"],
];

/**
 * Pull the unit out of a column header like "ECT (F)" or "MAF Frequency (Hz)".
 * Only looks inside brackets — a bare word in a channel name is a name, not a
 * unit ("Bank" must never be read as "bar").
 * Returns {unit, quantity, convertible} or null when the header states none.
 */
export function detectUnit(header) {
  const inBrackets = String(header).match(/[([]([^)\]]{1,12})[)\]]\s*$/);
  if (!inBrackets) return null;
  const text = inBrackets[1].trim();
  for (const [re, unit] of UNIT_PATTERNS) {
    if (re.test(text)) return { unit, quantity: quantityOf(unit), convertible: true, known: true };
  }
  for (const [re, unit] of PASSTHROUGH) {
    if (re.test(text)) return { unit, quantity: null, convertible: false, known: true };
  }
  // stated but not a unit we know — "(wideband)", "(SAE)" are often just names
  return { unit: text, quantity: null, convertible: false, known: false };
}

/** The single place a number becomes a string with its unit attached. */
export function format(value, unit, decimals = 2) {
  if (value == null || !Number.isFinite(value)) return "—";
  const n = Number(value).toFixed(decimals).replace(/\.?0+$/, "");
  return unit ? `${n} ${unit}` : n;
}

export const DEFAULT_PREFERENCES = {
  units: { temperature: "°F", pressure: "kPa", airflow: "g/s", speed: "mph" },
};

/** Preferred display unit for a quantity, falling back to the canonical one. */
export function preferredUnit(quantity, prefs = DEFAULT_PREFERENCES) {
  if (!quantity) return null;
  return prefs?.units?.[quantity] || QUANTITIES[quantity]?.canonical || null;
}

/**
 * The one place an analysis states the units it needs.
 *
 * Four near-identical guards had grown up around `convert` — the coolant
 * threshold, the load axis, the airflow comparison, the IAT threshold — each
 * hand-checking "is the channel there, does it state a unit, is it the right
 * quantity" before daring to convert. Duplicated invariants are how this
 * codebase has been bitten before, so there is now one.
 *
 * Returns a converter, or a refusal carrying a reason fit to show a person.
 * Never returns a pass-through on unknown units: that is the failure this
 * exists to prevent.
 */
export function requireUnit(channelUnits, role, quantity, targetUnit, label = role) {
  const u = channelUnits?.[role];
  if (!u || u.column === undefined && u.unit === undefined)
    return { ok: false, reason: `no ${label} channel in this log` };
  if (!u.unit)
    return { ok: false,
             reason: `${label} (“${u.column ?? role}”) states no unit in its header, so it cannot be used without guessing` };
  if (u.unit === "psig")
    return { ok: false,
             reason: `${label} is gauge pressure (psig), relative to an atmospheric pressure this log does not record — it cannot be converted to absolute without guessing. Log absolute pressure (kPa or psi)` };
  if (quantity && u.quantity !== quantity)
    return { ok: false,
             reason: `${label} is in ${u.unit}, which is not a ${quantity} unit` };
  if (u.unit === targetUnit) return { ok: true, unit: u.unit, converted: false, convert: v => v };
  try {
    // prove the conversion works now rather than throwing mid-analysis
    convert(1, u.unit, targetUnit);
  } catch {
    return { ok: false, reason: `${label} is in ${u.unit}, which cannot be converted to ${targetUnit}` };
  }
  return { ok: true, unit: u.unit, converted: true, convert: v => convert(v, u.unit, targetUnit) };
}
