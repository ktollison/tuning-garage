// Trims the PCM is not using sit at exactly 0 while the status still says closed
// loop. Averaged in, they make a wrong table look right, lean or rich.

import { analyze, TRIM_IDLE } from "../../app/modules/loganalysis.mjs";

const t = (c, m) => { console.log((c ? "✓ " : "✗ ") + m); if (!c) process.exitCode = 1; };
// rows: [count, short-term trims (cycled; an array gives both banks), long-term trim]
const log = (rows, { step = 0.1, lt = true, gapAt = -1 } = {}) => {
  let i = 0, off = 0;
  const out = [`Time (s),Engine Speed (RPM),MAF Frequency (Hz),MAP (kPa),STFT Bank 1 (%),STFT Bank 2 (%),${lt ? "LTFT Bank 1 (%)," : ""}ECT (F),TPS (%),Fuel System #1 Status`];
  for (const [n, st, l = 0] of rows) for (let j = 0; j < n; j++) {
    if (i === gapAt) off = -i * step;
    const s = [].concat(st[j % st.length]);
    out.push([(i++ * step + off).toFixed(2), 1800, 3700, 45, s[0], s[1] ?? s[0], ...(lt ? [l] : []), 195, 10, "CL - Normal"].join(","));
  }
  return analyze(out.join("\n"));
};
const bin = r => r.mafBins.bins?.find(b => b.from === 3500);
const lean = [8, 10, 9, 11], rich = [-8, -10, -9, -11], off = [0];

console.log("— held at 0 —");
{
  const l = log([[60, lean], [60, off]]), r = log([[60, rich], [60, off]]);
  t(Math.abs(bin(l).avgTotal - 9.5) < 0.1 && l.rejected.notCorrecting === 60, `a lean table still reads lean (${bin(l).avgTotal} %, not half of it)`);
  t(Math.abs(bin(r).avgTotal + 9.5) < 0.1, `and a rich one rich (${bin(r).avgTotal} %)`);
  t(bin(l).suggestedPct > 9 && bin(r).suggestedPct < -9, "so the suggested MAF change is the full one, with the same sign");
  const all = log([[80, off]]);
  t(all.keptCount === 0 && all.warnings.some(w => /exactly 0 %/.test(w) && /does not mean the tables are right/.test(w)), "a log that never corrects says so instead of calling the tables perfect");
}

console.log("— passing through 0 —");
{
  const r = log([[90, [3, 0, -3, 0, 0, 3]]]);
  t(r.rejected.notCorrecting === 0 && r.keptCount === 90, "a trim that swings through 0 keeps every row");
  const n = Math.round(TRIM_IDLE.minSec / 0.1);
  t(log([[30, lean], [n, off], [30, lean]]).rejected.notCorrecting === 0, `zeros for under ${TRIM_IDLE.minSec} s are kept`);
  t(log([[30, lean], [n + 1, off], [30, lean]]).rejected.notCorrecting === n + 1, `and left out from ${TRIM_IDLE.minSec} s`);
  t(log([[30, lean], [2, off], [30, lean]], { step: 1 }).rejected.notCorrecting === 0, "a slow logger's two zeros are not called held");
  t(log([[30, lean], [6, off]], { step: 1 }).rejected.notCorrecting === 6, "but six are");
}

console.log("— 0 on one channel only —");
{
  t(log([[60, off, 6]]).rejected.notCorrecting === 0, "a long-term trim still in use keeps its rows");
  t(log([[60, [[0, 5]]]]).rejected.notCorrecting === 0, "so does the other bank");
  const opposite = log([[60, [[4, -4]]]]);
  t(opposite.rejected.notCorrecting === 0 && bin(opposite).avgTotal === 0, "and banks that only average to 0 are correcting");
  t(log([[30, lean], [4, off], [4, off], [30, lean]], { gapAt: 34 }).rejected.notCorrecting === 0, "zeros either side of a restarted clock are not joined");
}
