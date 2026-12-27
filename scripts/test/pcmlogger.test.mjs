// Logs saved by PCM Logger (bundled with PCM Hammer). The layout comes from its
// own LogFileWriter.cs and parameter list: a clock column, an elapsed time such
// as "00:01:23.4567890", names like "Long Term FT Left Bank (%)", and on/off
// channels as words. Read as numbers, every timestamp was 0 and no row counted.
import { analyze, parseCsv, detectChannels, detectScale, checkLoopStatus, LOOP_PROOF } from "../../app/modules/loganalysis.mjs";
import { detectUnit } from "../../app/modules/units.mjs";
import { indexLog } from "../../app/modules/loggraph.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
const pad = (n, w = 2) => String(n).padStart(w, "0");
const span = ms => `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(((ms % 60000) / 1000).toFixed(7), 10)}`;
const NAMES = ["Engine Speed (RPM)", "MAF Sensor Frequency (Hz)", "MAF Sensor (g/s)", "Short Term FT Left Bank (%)", "Long Term FT Left Bank (%)",
  "Short Term FT Right Bank (%)", "Long Term FT Right Bank (%)", "ECT Sensor (°F)", "Throttle Position (%)", "MAP Sensor (kPa)", "Loop Status (Boolean)"];
// the first 300 of 1,500 rows are open loop: trims rest at 0
const OPEN = 300, openLoop = i => i < OPEN;
function log({ loop = i => openLoop(i) ? "Open" : "Closed", stft = i => openLoop(i) ? 0 : -6 + i % 3, prefix = "", names = NAMES, startMs = 0 } = {}) {
  const rows = [`Clock Time, Elapsed Time, ${names.map(n => prefix + n).join(", ")}`];
  for (let i = 0; i < 1500; i++) rows.push([`2026-12-20 15:${pad(Math.floor(i / 600))}:${pad(Math.floor(i / 10) % 60)}Z`, span(startMs + i * 100),
    1500 + i % 7, 4000 + i % 50, "22.10", stft(i).toFixed(2), "0.00", stft(i).toFixed(2), "0.00", "190.40", "15.00", "45.00", loop(i)].slice(0, names.length + 2).join(", "));
  return rows.join("\n") + "\n";
}

console.log("— time —");
{
  const p = parseCsv(log());
  t(p.rows[0][1] === 0 && p.rows[600][1] === 60 && p.rows[1499][1] === 149.9, `elapsed time is read as seconds (${p.rows[600][1]}, ${p.rows[1499][1]})`);
  t(p.rows[0][0] === "2026-12-20 15:00:00Z", "the clock column stays text, not the number 2026");
  t(parseCsv(log({ startMs: 3599950 })).rows[1][1] === 3600.05, "past an hour");
  t(parseCsv("Elapsed Time, A\n1.02:00:00, 5\n1.02:00:01.5, 6\n").rows[1][0] === 93601.5, "past a day");
  t(parseCsv("Time (s),RPM,Note\n0.1,800,5\n0.2,810,-3\n").rows[1].join() === "0.2,810,-3", "ordinary seconds and negative numbers are unchanged");
  const g = indexLog(log());
  t(!g.error && g.startSec === 0 && g.endSec === 149.9 && !g.channels.some(c => /Clock/.test(c.name)), "the log graph draws it against seconds, without a clock line");
}

console.log("— channels —");
for (const prefix of ["", "PID 000C: "]) {
  const r = analyze(log({ prefix }));
  t(["rpm", "mafHz", "mafGs", "ect", "tps", "map", "closedLoop"].every(k => r.channels[k]) && r.channels.stft.length === 2 && r.channels.ltft.length === 2,
    `every channel is recognised${prefix ? ", with the newer version's PID in front" : ""}`);
  t(r.keptCount === 1200 && r.rejected.openLoop === 300, `the closed-loop rows are used (${r.keptCount}) and the open-loop ones are not (${r.rejected.openLoop})`);
  const bin = r.mafBins.bins.find(b => b.enoughData);
  t(bin?.suggestedPct === -5, `and the trims give a suggestion (${bin?.suggestedPct} %)`);
}
{
  const ch = h => { const c = detectChannels(h); return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, h[[].concat(v)[0]]])); };
  t(ch(["Desired Idle Speed (RPM)", "Engine Speed (RPM)"]).rpm === "Engine Speed (RPM)", "desired idle speed is not engine speed");
  t(ch(["Start Up ECT (°C)", "ECT Sensor (°C)"]).ect === "ECT Sensor (°C)", "start-up coolant is not coolant now");
  t(ch(["Injector PWM Left Bank Average (ms)"]).injectorPw && ch(["Ignition 1 Signal (Volts)"]).moduleVoltage, "pulse width and supply voltage are found");
  t(detectUnit("MAF (high precision) (g/sec)")?.unit === "g/s", "g/sec is grams per second, not seconds");
  t(ch(["Target Equivalence Ratio (EQR)"]).commandedAfr && detectScale("Target Equivalence Ratio (EQR)", [1]).scale === "eq" && detectScale("Target A/F Ratio (EQR)", [1]).scale === "eq",
    "EQR is read as EQ, above 1.00 = rich, and never guessed as λ");
  t(detectScale("Target A/F Ratio (AFR)", [14.7]).scale === "afr", "and AFR as AFR");
}

console.log("— a loop status that may be backwards —");
{
  const back = analyze(log({ loop: i => openLoop(i) ? "Closed" : "Open" }));
  t(!back.channels.closedLoop && back.warnings.some(w => /looks backwards/.test(w) && /NOT used/.test(w)), "a backwards one is left out, and the log says so");
  t(back.keptCount === 1200, `so the closed-loop rows still count (${back.keptCount})`);
  t(back.missingChannels.includes("closedLoop"), "and it is listed as missing");
  const allOpen = analyze(log({ loop: () => "Open", stft: i => -6 + i % 3 }));
  t(allOpen.warnings.some(w => /looks backwards/.test(w)), "open loop on every row with the trims working is backwards too");
  const still = analyze(log({ loop: () => "Closed", stft: () => 0 }));
  t(!still.channels.closedLoop && still.warnings.some(w => /do not show whether/.test(w)), "trims that never move prove nothing, so it is not used");
  const noTrims = analyze(log({ names: NAMES.slice(0, 3).concat("Loop Status (Boolean)"), loop: () => "Closed" }));
  t(!noTrims.channels.closedLoop, "nor is it without a trim to check it against");
  t(!analyze(log()).warnings.some(w => /Loop Status/.test(w)), "one the trims agree with is used without comment");
  const chosen = analyze(log({ loop: i => openLoop(i) ? "Closed" : "Open" }), { channels: { closedLoop: 12 } });
  t(chosen.channels.closedLoop === "Loop Status (Boolean)", "a channel the user picked is left to the user");
  const p = parseCsv("Time,Fuel System #1 Status,STFT (%)\n0,CL - Normal,0\n1,CL - Normal,0\n2,CL - Normal,0\n");
  t(checkLoopStatus(p, detectChannels(p.headers)) === null, "HP Tuners' fuel system status is not put through this");
  t(LOOP_PROOF.share === 0.5 && LOOP_PROOF.minRows === 20, "the limits are the documented ones");
}
