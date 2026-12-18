// Math channels must never turn lean into rich. A mixture can be logged as λ
// (below 1 rich), EQ (ABOVE 1 rich) or AFR on one of two stoichs; a formula
// that compares two of those as raw numbers is refused, and every reading the
// sensor cannot vouch for is left out — on synthetic logs with known answers.

import { analyze, mixtureLint } from "../../app/modules/loganalysis.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const hpt = (names, units, rows, ids) => `HP Tuners CSV Log File\n\n[Channel Information]\n${(ids || names.map((_, i) => i)).join(",")}\n${names.join(",")}\n${units.join(",")}\n\n[Channel Data]\n${rows.join("\n")}\n`;
const run = (names, units, rows, formulas, ids) => analyze(hpt(names, units, rows, ids), { formulas });
const got = (r, id) => r.math.computed.find(x => x.id === id);
const skip = (r, id) => r.math.skipped.find(x => x.id === id);
const f = (id, expression) => ({ id, name: id, expression, platform: "any" });

// 5 % lean everywhere: wideband λ 1.05 against commanded λ 1.00
const N = ["Offset", "Engine RPM (SAE)", "Wideband [λ]", "Equivalence Ratio Commanded [λ]", "Fuel System #1 Status (SAE)"];
const U = ["s", "rpm", "λ", "λ", ""];
const lean = Array.from({ length: 40 }, (_, i) => `${(i * 0.1).toFixed(1)},2000,1.05,1.00,CL - Normal`);

console.log("— the converted names agree on direction —");
{
  const r = run(N, U, lean, [f("lam", "(WB_LAMBDA - Commanded_LAMBDA) / Commanded_LAMBDA * 100"),
                             f("afr", "(WB_AFR - Commanded_AFR) / Commanded_AFR * 100")]);
  t(Math.abs(got(r, "lam")?.avg - 5) < 0.01, `λ error on a 5 % lean log is +5 % (${got(r, "lam")?.avg})`);
  t(Math.abs(got(r, "afr")?.avg - 5) < 0.01, `AFR error on the same log is also +5 % — same sign, same size (${got(r, "afr")?.avg})`);
}
{
  // the same lean mixture, logged by a controller that reports EQ (fuel/air)
  const n = ["Offset", "Engine RPM (SAE)", "Wideband EQ [EQ]", "Equivalence Ratio Commanded [λ]", "Fuel System #1 Status (SAE)"];
  const rows = Array.from({ length: 40 }, (_, i) => `${(i * 0.1).toFixed(1)},2000,${(1 / 1.05).toFixed(5)},1.00,CL - Normal`);
  const r = run(n, ["s", "rpm", "EQ", "λ", ""], rows, [f("lam", "(WB_LAMBDA - Commanded_LAMBDA) / Commanded_LAMBDA * 100")]);
  t(Math.abs(got(r, "lam")?.avg - 5) < 0.01, `an EQ wideband is converted, so the same lean log still reads +5 % (${got(r, "lam")?.avg})`);
}

console.log("— formulas that would invert or rescale are refused —");
{
  const r = run(N, U, lean, [f("mix", "WB_LAMBDA - Commanded_AFR")]);
  t(skip(r, "mix")?.direction && /λ/.test(skip(r, "mix").reason) && /AFR/.test(skip(r, "mix").reason),
    "λ against AFR is refused, naming both scales");
}
{
  // a second wideband column logged as EQ, reached raw through its scanner ID
  const n = [...N, "AEM EQ [EQ]"], ids = [0, 1, 2, 3, 4, 2701];
  const rows = lean.map(l => `${l},${(1 / 1.05).toFixed(5)}`);
  const r = run(n, [...U, "EQ"], rows, [f("inv", "([2701] - Commanded_LAMBDA) * 100")], ids);
  t(skip(r, "inv")?.direction && /opposite directions/.test(skip(r, "inv").reason),
    "an EQ column reached raw, against a λ name, is refused: they run in opposite directions");
}
{
  // raw AFR columns on two different stoichs: wideband 14.7, PCM 14.12
  const n = ["Offset", "Engine RPM (SAE)", "Wideband AFR [AFR]", "Commanded AFR [AFR]", "Fuel System #1 Status (SAE)"];
  const rows = Array.from({ length: 40 }, (_, i) => `${(i * 0.1).toFixed(1)},2000,14.7,14.12,CL - Normal`);
  const r = analyze(hpt(n, ["s", "rpm", "AFR", "AFR", ""], rows), { formulas: [f("raw", "(widebandAfr - commandedAfr) / commandedAfr * 100"), f("ok", "(WB_AFR - Commanded_AFR) / Commanded_AFR * 100")], pcmStoich: 14.12 });
  const s = skip(r, "raw");
  t(s?.direction && /stoich/.test(s.reason), `raw AFRs on different stoichs are refused (${s ? "refused" : "computed " + got(r, "raw")?.avg})`);
  t(got(r, "ok") && Math.abs(got(r, "ok").avg) < 0.01, `the converted names put both on one basis: on target reads 0 % (${got(r, "ok")?.avg})`);
}

console.log("— readings the sensor cannot vouch for are left out —");
{
  // controller heating (reads λ 0.5, falsely rich) and decel fuel cut (reads air, falsely lean)
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => `${(i * 0.1).toFixed(1)},900,0.50,1.00,OL - Not Ready`),
    ...Array.from({ length: 40 }, (_, i) => `${(1 + i * 0.1).toFixed(1)},2000,1.05,1.00,CL - Normal`),
    ...Array.from({ length: 10 }, (_, i) => `${(5 + i * 0.1).toFixed(1)},1800,3.00,1.00,OL - Accel/Decel`),
  ];
  const r = run(N, U, rows, [f("err", "(WB_LAMBDA - Commanded_LAMBDA) / Commanded_LAMBDA * 100")]);
  const c = got(r, "err");
  t(c && c.min >= 4.99 && c.max <= 5.01, `heating and fuel-cut rows are left out: min ${c?.min}, max ${c?.max} (both 5)`);
  t(c?.caveats.some(x => /heating/.test(x)) && c?.caveats.some(x => /fuel cut/.test(x)), "and the result says how many of each were left out");
}

console.log("— direction caveats on what cannot be refused —");
{
  const n = ["Offset", "Engine RPM (SAE)", "Wideband EQ [EQ]"];
  const rows = Array.from({ length: 30 }, (_, i) => `${(i * 0.1).toFixed(1)},2000,1.10`);
  const r = run(n, ["s", "rpm", "EQ"], rows, [f("eq", "widebandAfr * 100")]);
  t(got(r, "eq")?.directionWarning && got(r, "eq").caveats.some(x => /ABOVE 1.00 is rich/.test(x)), "a raw EQ input carries an above-1-is-rich caveat");
}
{
  const n = ["Offset", "Engine RPM (SAE)", "Long Term Fuel Trim Bank 1 (SAE)", "Short Term Fuel Trim Bank 1 (SAE)"];
  const rows = Array.from({ length: 30 }, (_, i) => `${(i * 0.1).toFixed(1)},2000,3,1`);
  const r = run(n, ["s", "rpm", "%", "%"], rows, [f("tft", "LTFT + STFT")]);
  t(got(r, "tft")?.avg === 4 && got(r, "tft").caveats.some(x => /closed-loop/.test(x)), "trim formulas say they average every row, and point at the MAF table");
}
{
  const n = ["Offset", "Engine RPM (SAE)", "Wideband [λ]", "AEM Oil Pressure [psi]"];
  const rows = Array.from({ length: 30 }, (_, i) => `${(i * 0.1).toFixed(1)},2000,1.00,45`);
  const r = run(n, ["s", "rpm", "λ", "psi"], rows, [f("oil", "WB_LAMBDA * [3]")], [0, 1, 2, 3]);
  t(got(r, "oil"), "a non-mixture column named after the wideband brand (AEM Oil Pressure [psi]) is not mistaken for a mixture");
}

console.log("— checked when a formula is saved —");
{
  t(mixtureLint("WB_LAMBDA - Commanded_AFR").some(w => /14\.7/.test(w)), "λ with AFR is flagged at save");
  t(mixtureLint("widebandAfr - commandedAfr").some(w => /EQ/.test(w)), "raw mixture columns are flagged at save");
  t(mixtureLint("(WB_AFR - Commanded_AFR) / Commanded_AFR * 100").length === 0, "the converted AFR error formula saves clean");
  t(mixtureLint("LTFT + STFT").length === 0, "a formula with no mixture input saves clean");
}
