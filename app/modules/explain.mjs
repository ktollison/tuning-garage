// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// What each part of an analysis means, written once. The page shows it, the
// saved reports print it, and scripts/check-kit-docs.mjs holds the User Guide
// to it. Limits come from the constants the analysis itself uses, so the words
// cannot quote a number the code has moved on from.
//
// Shape of a section, kept short on purpose:
//   line  one or two sentences, always visible: what this is
//   read  how to read it, folded away on the page
//   next  what to do about it

import { SAFETY_CHECKS, SAFETY, PULL, KNOCK, LEAN_DEFAULTS, SETUP_CHECK, WIDEBAND_VALID, WIDEBAND_DELAY, WIDEBAND_DEFAULT_STOICH,
  PCM_SILENCE, RESTART, HOLD, ROLE_NAMES, MIN_SAMPLES, SETTING_LIMITS, TRIM_IDLE } from "./loganalysis.mjs";
import { GRAPH } from "./loggraph.mjs";
import { FUELING } from "./fuelmap.mjs";
import { MAF_TRACE } from "./maftable.mjs";

export { SAFETY_CHECKS, ROLE_NAMES };

export const EXPLAIN = {
  safety: {
    title: "Safety checks",
    line: "Is the engine lean, is something about to make it lean, and would this log even show it?",
    read: [
      "Alert: evidence of a lean engine, or of something that makes one.",
      "Warning: a lesser sign, or a log that cannot be trusted to show lean.",
      "Could not check: a channel or condition was missing. This is not a pass.",
      "Clear: nothing found in this log. It does not prove the engine is safe.",
    ],
    next: "Deal with anything listed here before using the numbers below.",
  },
  timeline: {
    title: "Event timeline",
    line: "When things happened during the drive, so a number below can be traced to a moment.",
    read: [
      "Events that line up often share a cause: knock and lean together point at fuel before timing.",
      "“Decel fuel cut” is normal. The PCM shuts the injectors off when you lift, so the mixture reads very lean.",
    ],
    next: "Look at the few seconds before an event as well as the event.",
  },
  graph: {
    pageOnly: true,        // a picture to move around in; a saved report has no use for it
    title: "Log graph",
    line: "Any channel against time, as the logger recorded it. Lay another log over it to see what a change did.",
    read: [
      "Each strip fits its scale to what is on screen, so a small wiggle can fill it. Read the numbers at the left before calling it big.",
      "λ and AFR go up when lean. EQ goes the other way. Each mixture strip says which it is.",
      `A line breaks where the channel stopped reporting: after ${HOLD.factor} of its usual intervals, or ${HOLD.minSec} s if that is longer.`,
      "Nothing is filtered out here. Cold running, fuel cut and key-off are all drawn, though the figures below leave them out.",
      "Two logs line up at one moment only. Away from it, speed and gear may differ, so compare like with like.",
    ],
    next: "Click an event above to jump to it, then look at what moved first.",
  },
  quality: {
    title: "Data quality",
    line: "Which rows could be used for fuel trims, and why the rest were left out.",
    read: [
      "Trims are the PCM correcting itself, so they only mean something while it is correcting: warm, closed loop, steady throttle, no enrichment.",
      "Losing many rows is normal. Losing nearly all of them is the finding: the drive had too little steady cruising.",
    ],
    next: "Short of usable rows? Warm the engine fully, then hold several steady speeds for a minute each.",
  },
  trims: {
    title: "Fuel trim by MAF frequency",
    line: "Trim is the fuel the PCM adds (+) or takes out (−) to reach its target. It is grouped by MAF frequency because the MAF table is laid out that way.",
    read: [
      "Plus: the MAF table reads low there, so that cell goes up by the same percentage. Minus: it goes down.",
      "Short-term trim (STFT) reacts within seconds, long-term trim (LTFT) is what it has learned, and the total is both together.",
      `A range with fewer than ${MIN_SAMPLES} samples is shown but gets no suggestion.`,
      "Plus everywhere points at fuel supply. Plus mainly at low airflow points at an air leak. Plus in one range points at the MAF table.",
    ],
    next: "Change one range by hand, save it as a new revision, then log the same drive again.",
  },
  mafTable: {
    title: "On the MAF table (g/s)",
    pageOnly: true,
    line: "The same trims on the cells of your car's own MAF table. New value is what the PCM was using in that cell, changed by its trim.",
    read: [
      `“In the PCM” is checked against the airflow the log recorded. Within ${MAF_TRACE.matchPct} % of the file, the file's value is used. Otherwise it is worked out from the log and marked ≈.`,
      "That check matters: a trim corrects the table that was running. Put on another tune's table, it gives a wrong number that looks exact.",
      `A cell needs ${MIN_SAMPLES} trim samples and ${MAF_TRACE.minSteady} steady airflow rows before it gets a new value.`,
      "“Out of line” means the new value would break the steady rise of the table. Blend it with the cells on both sides.",
      "“Do not apply” means the trim would take fuel out where enrichment already ran lean.",
    ],
    next: "Check “Fueling by tune” first: if your logs disagree, do not change the table from one of them. Then enter the cells by hand in a new revision and log again.",
  },
  pulls: {
    title: "Wide-open pulls",
    line: `A pull is throttle at or above ${PULL.minTps} % for at least ${PULL.minSec} s while the engine climbs at least ${PULL.minRise} RPM. This is where a bad tune does its damage.`,
    read: [
      "Error is measured against commanded λ: plus is leaner than asked, minus is richer.",
      "λ and spark are averages for the RPM band. Leanest λ, knock retard and duty cycle are the worst reading in it, because one bad moment is enough.",
      `Injector duty cycle is the share of time the injectors are open: pulse width (ms) × RPM ÷ 1200. Above ${PULL.dutyWarnPct} % they are close to running out. If the logged pulse width leaves out the injector's opening time, the true figure is higher.`,
      "Lean with high duty points at injector size. Lean with low duty points at fuel pressure, injector data or the airflow tables.",
    ],
    next: "Read knock first, then lean, then duty. Fix the cause before making another pull.",
  },
  knock: {
    title: "Spark and knock",
    line: "Knock is the last of the mixture exploding instead of burning smoothly. When the PCM hears it, it pulls timing; that is knock retard, in degrees of crankshaft rotation.",
    read: [
      "Maps show the highest retard in each cell, not the average. An average would hide one hard event among quiet samples.",
      `“?” means no knock, but under ${KNOCK.minSec} s of readings there. That is untested, not clean.`,
      "Retard at high load is real until proven otherwise. At light load it is often the sensor hearing the road.",
      "Knock with hot intake air points at heat, so the IAT spark-retard table comes before the main timing table.",
      "Logged spark is a blend of the High and Low Octane tables, so it cannot be pinned on one of them.",
    ],
    next: "Resolve knock before fuelling work and before adding timing anywhere.",
  },
  knockMap: {
    pageOnly: true,        // a picture of several logs; each log's own report carries its knock
    title: "Knock by tune",
    line: "Every log of one tune on one map: where it has knocked, where it has run clean, and where you have no proof yet.",
    read: [
      "A number is the highest retard seen there in any log, in degrees. One knock outweighs any amount of clean running.",
      `A dot is clean: ${KNOCK.minSec} s or more there without knock. “?” is less than that, and a blank was never reached.`,
      "Knock in several logs is a pattern. In one log of many it may be heat, a tank of poor fuel or a rough road, so look at that log.",
      "Clean is only as good as the conditions. Cool-weather logs do not prove a hot day.",
    ],
    next: "Open the log that knocked. Then plan the next drive to fill in the “?” cells, adding load a little at a time.",
  },
  fuelMap: {
    pageOnly: true,        // several logs at once; each log's own report carries its fueling
    title: "Fueling by tune",
    line: "Two maps from every log of one tune: the wideband against commanded under load, and the trims in closed loop. Plus is lean on both.",
    read: [
      `Under load, each cell shows its leanest log, because one lean pull can hurt an engine. Lean means more than ${LEAN_DEFAULTS.marginPct} % leaner than commanded, or leaner than λ ${LEAN_DEFAULTS.limitLambda.toFixed(2)}, and shows however brief it was.`,
      "Trims are averaged over the logs that agree. Plus means the PCM had to add fuel there, minus that it took fuel out.",
      `“≠” means the logs differ by more than ${FUELING.agreePts} points, so an average would fit none of them. Weather, fuel, a repair or a different tune file can all do it.`,
      `“?” is under ${FUELING.minSec} s of readings, and a blank has no usable readings.`,
      "The wideband is not mapped in closed loop. The trims hold the mixture on target there, however wrong the tables are.",
    ],
    next: "Fix anything lean under load first. Settle the “≠” cells before changing a table by the trims.",
  },
  wideband: {
    title: "Wideband",
    line: "Trims stop working in open loop and at wide-open throttle. There, only a wideband can say whether the engine got the mixture the PCM asked for.",
    read: [
      "λ 1.00 is exactly enough air to burn the fuel. Below is rich, above is lean. Full load is run rich on purpose, to keep the pistons cool.",
      `Lean is judged against commanded: more than ${LEAN_DEFAULTS.marginPct} % leaner is flagged unless you change it, so λ 0.95 is lean when 0.85 was asked for. λ ${LEAN_DEFAULTS.limitLambda.toFixed(2)} is the backstop.`,
      `The closed-loop check compares the wideband with the factory O2 sensors at cruise. More than ${SETUP_CHECK.closedLoopPct} % apart means one of them is wrong, and the same error is probably in the full-load figures.`,
      "The delay line says how far behind the engine the sensor reads, and whether the rows were shifted to match.",
    ],
    next: "Lean at high load: stop, then check fuel pressure, injector capacity and the airflow tables, in that order.",
  },
  airModels: {
    title: "MAF vs speed-density",
    line: "The PCM estimates airflow two ways: the MAF sensor, and the VE table with manifold pressure (speed-density). This shows where they disagree.",
    read: [
      "Plus: the PCM's dynamic airflow, which blends both, is higher than the MAF alone.",
      "Agreement means both tables tell the same story, not that the story is right.",
      "It needs no wideband and no open loop, so an ordinary cruise log is enough.",
    ],
    next: "Use it to choose where to look. Trims or a wideband then say which table is wrong.",
  },
  ve: {
    title: "VE correction",
    line: "VE (volumetric efficiency) is how well the cylinders fill at each RPM and manifold pressure. Measured against commanded λ in open loop shows how far each cell is off.",
    read: [
      "Multiply the cell by the ratio: above 1 adds fuel, below 1 takes it out.",
      "Closed-loop rows are left out. There the trims hold the mixture on target however wrong VE is, so the error would read as zero.",
      "If enrichment also reads lean in the wideband section, that is the same error seen twice, not a second one.",
      "This only describes VE if the PCM was using VE. With a working MAF, steady-state error belongs mostly to the MAF table.",
    ],
    next: "Confirm the wideband is right first, then change one region at a time.",
  },
  math: {
    title: "Math channels",
    line: "Your own formulas from User Math, worked out on this log's rows.",
    read: [
      "“Unverified” means nobody has checked the formula against a known value yet.",
      "A formula with a missing input is listed with the reason. It is never filled in with zeros.",
    ],
    next: "Check a formula by hand on one row before trusting it.",
  },
  units: {
    title: "Units read from the log",
    line: "Every channel was read in the unit shown. A wrong unit gives confident, wrong numbers everywhere, so it is worth a glance.",
    read: ["“Not stated” means the log's header gives no unit. Any filter that needs one is switched off rather than guessed."],
    next: "If a unit is wrong, fix it in the scanner's channel list and export again.",
  },
  compare: {
    title: "Before and after",
    line: "Did the change work? Only conditions both logs covered are compared; the rest is shown but not judged.",
    read: [
      "Closer to zero is better for trims and for enrichment error.",
      "“None measured” is not the same as none lean: that log had nothing to check.",
      "Different weather, fuel or road also move these numbers. A small change may not be yours.",
    ],
    next: "If it worked, keep the revision and move to the next range. If not, go back one revision.",
  },
  stockMatch: {
    pageOnly: true,        // on the analysis card; the saved compare shows both files in full
    title: "Against stock",
    line: "Which parts of this file are still exactly the same as your archived stock read, compared byte for byte.",
    read: [
      "A changed segment should be one you meant to edit. Its checksum is stored inside it, so 2 of the changed bytes are usually that.",
      "EngineCal and Fuel hold engine tuning, TransCal holds shifting, and the Diag segments hold trouble-code settings. Speedo is gearing and tire size.",
      "A PCM read back after a flash that matches stock does not have your tune in it.",
    ],
    next: "To see which tables changed, use Compare two bins with a definition for this OS.",
  },
  factoryCheck: {
    pageOnly: true,        // on the analysis card
    title: "Factory check",
    line: "Which parts of this file are as GM released them, judged by a published fingerprint for each part number. No stock file is needed.",
    read: [
      "“Not factory” on a file you call stock means somebody changed that part before you read it. On your own tune it should be a part you edited.",
      "“Not listed” is not a warning. The list covers about 8,600 parts, and nobody has recorded this one.",
      "The list was gathered by hobbyists. A changed part has about 1 chance in 65,000 of passing anyway.",
    ],
    next: "To see which tables differ, compare the file with a stock read of the same OS.",
  },
  binCompare: {
    title: "Bin compare",
    line: "What differs between two PCM files, first by region and then by table.",
    read: [
      "A cal ID names the calibration in that region. A change in the EEPROM region alone is identity (VIN, serial), not tuning.",
      "SHA-256 is a fingerprint: the same value means the same file, byte for byte.",
      "With a definition for this OS, changes are named as tables (a grid of values) and settings (a single value, or a switch that is on or off).",
      "A definition covers only part of the file. “Changed but not named” counts the bytes it knows nothing about, so the list above it is not the whole story.",
    ],
    next: "Anything listed that you did not mean to change is worth explaining before you flash.",
  },
  vehicle: {
    reportOnly: true,      // the Overview tab shows the history itself
    title: "Vehicle history",
    line: "The record of this car: what it started with, every revision, and what was flashed when.",
    read: [
      "The baseline is the untouched stock read. Its SHA-256 fingerprint shows it has not changed since.",
      "Gaps are revisions nobody flashed or logged, and logs that name a revision not on file.",
    ],
    next: "Close the gaps while you still remember the answers.",
  },
};

// Why a row was left out. One list for the page and the report.
export const REJECTS = {
  pcmSilent: ["PCM not reporting", "the key was off but the logger kept writing"],
  noData: ["No data in row", "between sessions, or before a channel first reported"],
  notRunning: ["Engine not running", "nothing to measure"],
  cold: ["Not warmed up", "a cold engine runs rich on purpose"],
  openLoop: ["Open loop", "the PCM is not correcting, so trims mean nothing"],
  loopUnknown: ["Loop state unknown", "no status reading yet"],
  powerEnrich: ["Power enrichment", "rich on purpose, trims not in use"],
  transient: ["Throttle or RPM moving", "fuel and air have not settled"],
  incompleteTrim: ["Only one trim channel live", "a total needs both"],
  noTrimData: ["No trim data in row", "nothing to average"],
  notCorrecting: ["Trims held at exactly 0", "the PCM had stopped correcting, usually on deceleration; not the same as being on target"],
};

// Terms a report may use. `find` decides whether a report needs the entry.
export const GLOSSARY = [
  { term: "λ (lambda)", find: /λ/, text: "Air-fuel mixture against the chemically exact amount. 1.00 is exact, below is rich, above is lean. The same on every fuel." },
  { term: "AFR", find: /\bAFR\b/, text: "Air-fuel ratio by weight. λ times the fuel's stoich, so the same λ is a different AFR on another fuel." },
  { term: "EQ", find: /\bEQ\b/, text: "Equivalence ratio: 1 ÷ λ. It runs the other way, so above 1.00 is rich." },
  { term: "Stoich", find: /\bstoich/i, text: "The AFR at λ 1.00: 14.7 for gasoline, 9.765 for E85." },
  { term: "Commanded", find: /\bcommanded\b/i, text: "The mixture the PCM asked for. What the engine got is measured." },
  { term: "Closed loop", find: /closed[- ]loop/i, text: "The PCM reads the O2 sensors and corrects the fuel as it goes." },
  { term: "Open loop", find: /open[- ]loop/i, text: "The PCM fuels from its tables alone, with no correction. Used cold and at full load." },
  { term: "STFT, LTFT", find: /\b[SL]TFT\b/, text: "Short- and long-term fuel trim: the correction right now, and the correction it has learned." },
  { term: "Power enrichment (PE)", find: /enrichment|\bPE\b/i, text: "Extra fuel at high load, for power and to keep the pistons cool." },
  { term: "Wide-open throttle (WOT)", find: /wide[- ]open|\bWOT\b/i, text: "Throttle fully, or nearly fully, open." },
  { term: "MAF", find: /\bMAF\b/, text: "Mass airflow sensor. It reports a frequency (Hz), and the MAF table turns that into airflow." },
  { term: "MAP, kPa", find: /\bMAP\b|\bkPa\b/, text: "Manifold pressure, a measure of load. About 100 kPa at sea level is full load without boost." },
  { term: "VE", find: /\bVE\b/, text: "Volumetric efficiency: how completely the cylinders fill with air, by RPM and manifold pressure." },
  { term: "Narrowband, wideband", find: /narrowband|wideband/i, text: "A narrowband O2 sensor only tells rich from lean. A wideband measures how rich or how lean." },
  { term: "Knock retard", find: /\bknock\b/i, text: "Timing the PCM pulls when it hears knock, in degrees of crankshaft rotation." },
  { term: "Injector duty cycle", find: /\bduty\b/i, text: "The share of time the injectors are open. At 100 % no more fuel is available." },
  { term: "IAT, ECT", find: /\bIAT\b|\bECT\b/, text: "Intake air and engine coolant temperature." },
  { term: "Bank", find: /\bbank\b/i, text: "One side of a V engine. Each has its own O2 sensor and trims." },
];
export const termsIn = text => GLOSSARY.filter(g => g.find.test(text));

// What the User Guide says in prose, tied to the number in the code. `near`
// picks the paragraph, list item or table row; every entry of `says` must be
// in it. Change a limit and the docs check names the sentence to correct.
const title = id => `**${SAFETY_CHECKS.find(c => c.id === id).title}**`;
export const DOC_FACTS = [
  { near: "**Wide-open pulls.** A pull is", says: [`${PULL.minTps} %`, `${PULL.minSec} s`, `${PULL.minRise} RPM`] },
  { near: "**Knock by tune**", says: [`${KNOCK.minSec} s`, `${KNOCK.loadKpa} kPa`] },
  { near: "**Fueling by tune**", says: [`${FUELING.agreePts} points`, `${FUELING.minSec} s`, `${LEAN_DEFAULTS.marginPct} %`] },
  { near: "**The log decides the starting point.**", says: [`${MAF_TRACE.matchPct} % of the file`] },
  { near: "**No new value** without", says: [`${MIN_SAMPLES} trim samples`, `${MAF_TRACE.minSteady} steady airflow rows`] },
  { near: "Rows where every trim is held at exactly 0", says: [`${TRIM_IDLE.minSec} s`] },
  { near: "**Log graph.**", says: [`${HOLD.factor} of its usual intervals`, `${HOLD.minSec} s`, `${GRAPH.maxChannels} channels`] },
  { near: "**Injector duty cycle** is the share", says: ["÷ 1200", `${PULL.dutyWarnPct} %`] },
  { near: "Lean is judged against **what the PCM commanded**", says: [`${LEAN_DEFAULTS.marginPct}%`, `λ ${LEAN_DEFAULTS.limitLambda.toFixed(1)}`, `${LEAN_DEFAULTS.wotTps}%`] },
  { near: "**Two stoichiometric ratios**", says: [String(WIDEBAND_DEFAULT_STOICH)] },
  { near: "**Wideband delay.**", says: [`at least ${WIDEBAND_DELAY.minEvents}`, `rich for ${WIDEBAND_DELAY.holdSec} s`, `${WIDEBAND_DELAY.maxAutoSec * 1000} ms`] },
  { near: "**Setup warnings** appear", says: [`${SETUP_CHECK.closedLoopPct} %`] },
  { near: "**Rows the PCM never sent.**", says: [`${PCM_SILENCE.minModuleVolts} V`, `${PCM_SILENCE.frozenSec} s`] },
  { near: "**Wideband readings richer than", says: [`λ ${WIDEBAND_VALID.minLambda.toFixed(2)}`, `${WIDEBAND_VALID.settleSec} s`] },
  { near: "\"Not ready\" counts as warm-up", says: [`${RESTART.warmupSec} s`] },
  { near: title("lean"), says: [`${LEAN_DEFAULTS.marginPct} %`, `λ ${LEAN_DEFAULTS.limitLambda.toFixed(1)}`] },
  { near: title("second-wideband"), says: [`${SAFETY.leanRows} or more`] },
  { near: title("maf-conflict"), says: [`${SAFETY.conflictPct} %`] },
  { near: title("lean-load"), says: [`${SAFETY.leanRows} or more`, `${SAFETY.fullLoadKpa} kPa`] },
  { near: title("narrowband"), says: [`${SAFETY.o2LeanVolts} V`, `${SAFETY.o2WarnSec} s`, `${SAFETY.o2SettleSec} s`, `${SAFETY.o2AlertSec} s`] },
  { near: title("bank-split"), says: [`${SAFETY.bankSplitPct} %`] },
  { near: title("trim-lean"), says: [`${SAFETY.trimWarnPct} %`, `${SAFETY.trimAlertPct} %`] },
  { near: title("command"), says: [`λ ${SAFETY.maxCommanded}`, `${SAFETY.commandSec} s`] },
  { near: title("duty"), says: [`${SAFETY.dutyPct} %`, `${SAFETY.dutyRows} or more`] },
  { near: title("fuel-pressure"), says: [`${SAFETY.pressureDropPct} %`] },
  { near: title("coverage"), says: [`${SAFETY.minCoverage * 100} %`] },
  { near: title("stuck"), says: [`${SAFETY.stuckSec} s`] },
  { near: title("ltft-stuck"), says: [`${SAFETY.ltftRows} or more`, `${SAFETY.ltftSec} s`] },
  { near: title("too-rich"), says: [`${SAFETY.tooRichRows} or more`, `${SAFETY.tooRichPct} %`, `λ ${SAFETY.tooRichLambda}`] },
  { near: title("limits"), says: [`${SAFETY.looseMarginPct} %`, `λ ${SAFETY.looseLambda.toFixed(1)}`, `${SAFETY.looseTps} %`] },
  { near: "The three lean limits can be changed", says: Object.entries(SETTING_LIMITS).filter(([k]) => /^wot/.test(k)).map(([, [lo, hi]]) => `${lo}–${hi}`) },
].map(f => ({ doc: "USER-GUIDE.md", ...f }));
