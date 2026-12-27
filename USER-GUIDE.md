# Tuning Garage — User Guide

*Last checked against **v0.60.0**.*

A file-based system for tracking DIY engine tuning: versioned tune files,
session logs, datalog analysis, and a learning tracker, with a local web app on
top. It sits **around** your tuning tools — HP Tuners, PCMHammer,
UniversalPatcher, TunerPro — and never replaces them.

---

## 1. Read this first

> **Engine tuning can destroy expensive hardware, quickly.** A lean mixture or
> too much ignition advance under load can hole a piston before you can lift.
> An interrupted write can leave a control module unrecoverable — this project
> exists partly because its author lost three of them.
>
> **This software produces draft readings, not advice.** Every number it shows
> is arithmetic performed on data you supplied and definition files written by
> strangers. Either can be wrong.
>
> **It never writes to your vehicle.** Every change is applied by you, by hand,
> in your tuning software, on your authority.
>
> Full text: **[DISCLAIMER.md](DISCLAIMER.md)** — read it before your first flash.

---

## 2. What this is, and what it isn't

**It is** the layer that remembers: which file is in the car, what changed
between two revisions, what the last datalog actually said, what you'd already
learned six months ago and forgot.

**It is not** an editor, a flashing tool, or an autotuner. It does not open a
serial port. Table edits happen in HP Tuners or TunerPro; writes happen in
PCMHammer or your commercial suite; checksum repair happens in
UniversalPatcher.

The rules it enforces exist because each one has cost somebody something:

| Rule | Why |
|---|---|
| The stock read is sacred | An archived baseline is the difference between a five-minute recovery and a subscription, an internet connection and an afternoon |
| Never edit a revision in place | `v003` is the record of what was actually flashed. A change is `v004` |
| One change at a time | Two changes at once and you can't attribute the result to either |
| Every datalog names its revision | A log you can't tie to a tune is a log you can't act on |
| Prove your write adapter | See the disclaimer. Three modules |

---

## 3. Install

About fifteen minutes, three tools: **Git**, **Node.js LTS** and the **GitHub CLI**.

- **Windows** — follow **[SETUP-WINDOWS.md](SETUP-WINDOWS.md)**, which lists every
  installer option that matters (there are several, and the defaults aren't all
  right). An HTML version with clickable links is at `SETUP-WINDOWS.html`.
- **macOS** — follow **[SETUP-MAC.md](SETUP-MAC.md)**. Short version:
  `brew install git node gh`.
- **Linux** — your package manager for the same three tools, then follow the
  macOS guide from step 2; only the launchd autostart section does not apply.

Both guides walk you through **creating your own private repository**, which is
the step that matters most. The short version, in a browser:

> Open <https://github.com/ktollison/tuning-garage>, click **`Use this
> template`** → **`Create a new repository`**, name it `Tuning`, and select
> **`Private`**. Then `gh repo clone YOUR-USERNAME/Tuning Tuning`.

Why it has to be private:

> Your repo will hold calibration files containing **your VIN**, plus your
> datalogs and notes. It must be **private**. Git keeps history, so deleting a
> file later does not take it back — get this right at the start.

Then run the launcher (`start-tuning.sh` / `start-tuning.cmd`), which pulls from
your remote first and waits for the server before opening
<http://127.0.0.1:4590>.

On a Mac you can have it start at login and stay up on its own:

```bash
sh scripts/autostart-macos.sh install
```

That installs a launchd agent which relaunches the server if it exits. Check it
with `sh scripts/autostart-macos.sh status`, which tells you both whether the
agent is loaded and whether the port is answering. Remove it with `uninstall`.

The app binds to localhost only, refuses requests from other websites, and has
**zero dependencies** — no `npm install`, nothing phoning home. Your data stays
in your own git repo.

---

## 4. Your first fifteen minutes

### Add your vehicle

**Garage → Add a vehicle.** It scaffolds the folder structure, a profile from
the template, and an empty tune changelog.

![The Garage tab](guide/images/garage.png)

Every other tab works on whichever vehicle is selected here. Add as many as you
like — each keeps its own baseline, revisions, logs, sessions and history.

### Archive the stock read — before anything else

Read your PCM with PCMHammer (a **full** read) and upload it on the **Tunes**
tab. If your PCM is supported by both, archive **both formats**: the raw `.bin`
from PCMHammer and the `.hpt` base from HP Tuners. Two independent tools reading
the same module is also a cross-check that the read is good.

![The Tunes tab](guide/images/tunes.png)

**Check that the read is good before you upload it.** PCMHammer compares what it read
with the PCM at the end, and its log must say "The contents of the file match the
contents of the PCM." It saves the file even when they do not match, with only a
"Do not use this file" line in the log. If neither line is there, run its Verify.
Good checksums are not proof of a good read, because they do not cover every byte.

This is the single most valuable thing in the repository. With it, returning to
stock is a five-minute local flash. Without it, "stock" has to come from the
manufacturer — a subscription, an internet connection, and a working
in-vehicle programming session.

### See what the app knows about your bin

Click **analyze** on any `.bin`.

![Bin analysis](guide/images/bin-analysis.png)

For a Gen III GM P01/P59 the app reads the file itself: PCM type, OS ID, each
segment's calibration ID, **every checksum verified**, a SHA-256 fingerprint,
and the VIN out of the EEPROM block. If the VIN doesn't match the vehicle
profile you get a loud warning — that check exists because a donor bin once
sailed through as somebody's baseline.

Checksum *verification* happens here. Checksum *repair* is UniversalPatcher's
job, deliberately.

**Factory check.** Each part of the file is compared with GM's published fingerprint
for its part number, so you can tell whether a file is stock without having a stock
file. Do this with your first read: "not factory" there means the car was tuned
before you got to it. "Not listed" only means nobody has recorded that part.

**Against stock.** A revision's `.bin` is also compared with your archived stock
read, byte for byte. Each segment shows "matches stock" or how many bytes changed,
so a change you did not mean to make stands out. It warns when anything outside the
calibration differs, which changing tables never does. Read the PCM back after a
flash and you can see whether the tune is really in it: a read that matches stock
means it is not. Only a `.bin` can be checked this way; a `.hpt` cannot be read here.

Checking in a `.bin` revision opens this analysis straight away, with a warning if
its checksums fail or its VIN is not this car's.

---

## 5. The full workflow

What follows is one complete cycle, in order.

### Step 1 — Make your change, in your tuning software

Open the baseline in HP Tuners or TunerPro, make **one** change, save it under
a new name. The app doesn't edit tunes.

### Step 2 — Check the revision in

**Tunes → Check in a new revision.** Upload the file, describe the change, and
the app names it (`v001_2026-03-09_maf-cal-pass1.bin`) and writes the changelog
entry.

**"What changed" is drafted for you** when the file is a `.bin`. The app compares it
with the base you name, or with stock, and lists each table, setting and on/off
switch that differs, with where and by how much. Nothing is saved until you check in, and text
you typed yourself is never replaced.

- It is a draft. Read every line: a change you did not mean to make is the most
  useful thing it can show you.
- **"Not named"** counts changed bytes your XDF does not cover. It may know less
  than half of the file, so those lines matter.
- With no XDF for the OS, it names the changed segments instead of tables.
- A base kept only as `.hpt` cannot be compared. The draft is then against stock,
  and says so.

Have the same tune as both `.hpt` and `.bin`? Use **Check in as → v001** for the
second one. They share a revision number and one changelog entry — never two
numbers for the same tune. Lines the entry left blank are filled in from the form;
lines already written are left alone.

### Step 3 — See exactly what changed

**Compare two bins.** Byte counts per region, and when a definition for that OS
is in your `definitions/` folder, the actual tables:

![Table-level bin compare](guide/images/bin-compare.png)

"24 bytes differ in EngineCal" becomes "MAF Airflow: 13 of 85 cells, 12.10 → 12.83
g/s at 3,250 Hz". Single-value settings and on/off switches are listed too, and changed bytes the
definition does not cover are counted. This is the answer to *"what did I actually do?"* three weeks later.

### Step 4 — Work the pre-flash checklist

**Tunes → mark as flashed** on the revision opens it. Every box must be ticked,
and the server re-checks — this is a gate, not a formality.

![The pre-flash checklist](guide/images/preflight-checklist.png)

It lives in `templates/pre-flash-checklist.md`; edit that file and the app's
checklist changes with it. Add whatever your platform demands.

### Step 5 — Flash, then record it

Flash in PCMHammer or your suite. Come back, complete the checklist, and the
app records the date, revision, adapter and notes to the vehicle's flash log,
updates "currently flashed", and ticks your first-flash milestone.

The Overview then distinguishes **what's in the car** from **the newest file on
disk** — and warns when they differ:

![Overview](guide/images/overview.png)

### Step 6 — Drive it and capture a datalog

Log with VCM Scanner (or PCM Logger). Then **export a CSV** — `Scan → Export`;
see [reference/vcm-scanner-csv-export.md](reference/vcm-scanner-csv-export.md)
for the channel list worth logging and why the context channels matter.

PCM Logger saves a CSV as it records, so there is nothing to export. Its **Loop
Status** channel can be backwards on a P01, so the app uses it only when the fuel
trims in the same log agree with it, and says so when they do not.

Drop both the `.hpl` and the `.csv` on **Upload datalogs** in the **Datalogs**
tab, for one log or a whole day's. The proprietary format stays readable in HP
Tuners; the CSV is what the app and every other tool can read.

For each log the app proposes, and you check before anything is filed:

- **Date:** from the log itself, else its file name, else the file's own date,
  which copying can change. An unset logger clock is pointed out.
- **Tune in the car:** the last one in the flash log before that date. For a log
  from the day of a flash, the app asks, since either tune is possible.
- **Conditions:** a few words from the file name, such as `cruise`.

A log already filed is skipped.

### Step 7 — Read the analysis

Click **analyze trims**.

![Trim analysis](guide/images/trim-analysis.png)

Read it top to bottom, because it's ordered by how much it should change your
mind. Every section opens with one line saying what it is. **How to read this**
under it has the detail: what the numbers mean, and what to do next. The
glossary at the bottom covers the terms. A saved report carries the same text
at its end, under "How to read this report", with only the terms it uses.

**Safety checks first.** A box at the top lists everything that could mean a
lean engine, or a log that cannot show one. If it says anything, deal with that
before reading further. Each check is explained in
[The safety checks](#the-safety-checks) below.

**Then data quality.** How many rows survived filtering, and what was thrown
away. Trims only mean something warmed up, in closed loop, off power enrichment
and at steady state; everything else is noise that produces confident, wrong
corrections. If most of your log was rejected, that's the finding — go capture
a better log.

**Log Fuel System Status.** It is how the app knows closed loop from open loop,
and power enrichment from warm-up. Without it the app guesses from commanded
lambda and says so, and the guess counts a cold start as power enrichment. With
it, the trim section shows how often the guess and the real status agree. Under
95% agreement is flagged, because that usually means the wrong channel or a
status channel logged far less often than commanded lambda. Two differences
are expected and not counted against the channel: "not ready" while the O2
sensors heat, and decel fuel cut, both with stoich still commanded.

"Not ready" counts as warm-up while the coolant is cold, and for up to 120 s
after any engine start until closed loop is first reached, which covers a hot
restart. Outside those cases a warm, not-ready engine means closed loop was
switched off in the tune, and VE correction uses those rows.

**How channels are chosen.** A column is only used for a role if its unit fits:
throttle and trims in %, pressures in a pressure unit, temperatures in °F or
°C. Throttle logged in volts is not read as percent; if no fitting channel
exists, the role is reported missing and the reason is given. A commanded or
target channel is never used as the wideband. Gauge pressure (psig) is refused,
because absolute pressure can't be worked out without the atmospheric reading.
Unitless trims sitting near 1.0 are refused as multipliers.

**λ or EQ.** These run in opposite directions: λ below 1.00 is rich, EQ above
1.00 is rich. A unit in the header decides it. A name alone does not, because
HP Tuners' "Equivalence Ratio Commanded" is λ. Without a unit, the app works it
out from the log:

- the commanded AFR channel moves with λ and against EQ;
- no PCM commands lean at wide-open throttle;
- the narrowband O2 sensors read high when the wideband reads rich.

The basis is shown next to the channel. Only with no evidence at all does it
assume λ, with a warning that every figure inverts if that's wrong.

**Two kinds of row are left out of everything, with a warning:**

- **Rows the PCM never sent.** A logger can keep writing after the key goes
  off. Rows with module voltage below 8 V, or with every channel unchanged for
  30 s or more, are dropped. The "Left out" table shows them as "PCM not
  reporting".
- **Wideband readings richer than λ 0.60,** and the 2 s after each stretch. No
  running engine sits there; it is the controller switched off or still heating
  (an AEM on the ProLink analog input reads 7.31 AFR with no power). A reading
  pegged lean is kept, because that may be the engine.

**Then fuel trim by MAF frequency**, with sample counts. Positive trim means
the PCM is adding fuel, so the MAF table reads low there and that cell should go
up by that percentage. Bins with too few samples are greyed out and excluded
from the suggestion.

**On the MAF table (g/s)** puts the same trims on the cells of your own MAF table
and gives each one a new value in g/s instead of a percentage. It needs a full
`.bin` read (the log's tune, or stock) and an XDF for that OS in
`definitions/<OS>/`.

- **The log decides the starting point.** A trim corrects the table the PCM was
  running, which may not be the one in the file. Where logged airflow is
  within 1 % of the file, the file's value is used. Where it is not, the PCM's value is
  worked out from the log and marked ≈, and the page says which range differs.
- **No new value** without 20 trim samples and 10 steady airflow rows in the cell.
  Log "Mass Airflow" next to the MAF frequency.
- **"Do not apply"** marks a cell that would lose fuel near where enrichment ran
  lean. **"Out of line"** marks a value that would break the steady rise of the
  table: blend it with its neighbors.
- **Two logs can disagree.** Check "Fueling by tune" before changing the table
  from one of them.

Rows where every trim is held at exactly 0 for 0.5 s or more are left out. The PCM
has stopped correcting there, usually on deceleration, and averaging them in would
pull the result toward 0 and hide part of a lean or rich error. A trim that only
swings through 0 is kept. If a log has nothing else, the app says so: trims that
never move do not mean the tables are right.

**Then pulls, knock and wideband** — and if any of them has something to say, it
outranks the trims above it:

![Knock and wideband on a WOT pull](guide/images/wot-analysis.png)

- **Wide-open pulls.** A pull is throttle at or
  above 70 % for at least 1.5 s while the engine climbs at least 500 RPM; an
  upshift starts a new one. Each has a table per 500 RPM band: measured and
  commanded λ, the error between them, the leanest reading, knock retard,
  spark and injector duty cycle. If the log has no pull, the section says why
  and lists the closest attempts.
  **Injector duty cycle** is the share of the time the injectors are open:
  pulse width (ms) × RPM ÷ 1200, for one injection per engine cycle. Above 85 %
  they are close to running out. Lean with high duty points at injector
  capacity; lean with low duty points elsewhere — fuel pressure under load, the
  injector flow data or the airflow tables. It normally climbs with RPM, so a
  pull that stops at 4,000 RPM says nothing about 6,000. Log injector pulse
  width for both banks to get it.
- **Spark and knock** comes before the wideband section, because knock breaks
  pistons. Cells show the **maximum** retard, never the
  average — a 5° event inside a cell of 30 quiet samples averages to nothing and
  disappears. Retard under light throttle is flagged as possible false knock
  (the sensor hearing the road); retard at high load is real until proven
  otherwise.
- **Wideband** covers what trims cannot: open loop, power enrichment and
  wide-open throttle. Lean is judged against **what the PCM commanded** — a
  warning fires more than 3% leaner than asked, with λ 1.0 as a backstop — so
  λ 0.95 when 0.85 was commanded is caught even though it is richer than
  stoichiometric. Enrichment counts whether or not the throttle reached 80%:
  the power-enrichment flag, throttle at 80% or more, or the PCM commanding rich
  once warm. A flag or loop status that contradicts the commanded mixture is
  overruled, with a warning. Rows with the engine not turning (below 400 RPM)
  are left out, because the sensor is reading air.
  Lean at high load is a stop-and-investigate: check fuel supply and injector
  capacity before adding any timing.
- **Two stoichiometric ratios**, shown at the top of the wideband section. Your
  wideband's AFR is lambda × the stoich its controller displays (14.7 on most,
  whatever fuel you run); the PCM's commanded AFR is lambda × the PCM's own
  stoich, which the app derives from the log: commanded AFR ÷ commanded λ when
  both are logged, otherwise the commanded AFR it holds in cruise. If it cannot
  tell cruise from a pull it says so instead of guessing; type the PCM stoich
  then. If your wideband is set to display
  another fuel, change "Wideband displays AFR at" — not the fuel setting, which
  only changes how AFR is shown.
- **Wideband delay.** The exhaust takes time to reach the sensor, so a
  wideband reports the mixture of a moment ago — compared row for row, every
  step into enrichment would read lean until it caught up. The app measures
  the delay from the log's own steps into enrichment (at least 3, each held
  rich for 2 s) and pairs each row with the reading that belongs to it, in the
  wideband, VE and math-channel results alike. The line at the top of the
  section says what was measured, its ± (half the commanded channel's logging
  interval — HP Tuners logs commanded λ only about every 200 ms), and the
  shift applied. Leave "Wideband delay" blank to measure it, type a number of
  milliseconds to set it, or 0 to turn it off. A lean reading that lasts
  seconds is not a delay: it survives any delay you set.
  A measured delay over 700 ms is shown but not applied, since it may be real
  lean at every entry. When a shift is applied, the line gives the lean-sample
  count with and without it.
- **Setup warnings** appear at the top of the section when the log contradicts
  the setup: a channel that runs the opposite way to its λ or EQ label (lean
  and rich would be swapped), λ values under an AFR label, a wideband more than
  2 % off in closed loop, or commanded AFR with no PCM stoich to convert it.
  Nothing is changed for you: correct the scale, the wideband's display stoich
  or the PCM stoich in the options and re-run. If the wideband goes leaner
  while rich is commanded, treat the engine as lean until you know which it is.
- **The closed-loop cross-check** catches the nasty case where trims look happy
  but the wideband disagrees, which means the O2s or the commanded table are
  suspect and the corrections above shouldn't be trusted yet.

**Units read from the log** lists every channel with the unit it was read in. It
is worth a glance on the first log from a new setup: a wrong unit gives
confident, wrong numbers everywhere.

Three more sections appear when the log supports them. All are binned on
**RPM × kPa** — the axes GM indexes the VE and spark tables on — so a cell here
is a cell you can go and look at.

- **MAF vs speed-density** compares the PCM's two airflow estimates against each
  other. Because it compares models rather than fuelling, it needs no wideband
  and no open loop — it is the one VE-relevant view an ordinary closed-loop
  cruise log will give you. Where they diverge is where the MAF table and the VE
  table disagree.
- **Suggested spark change** turns knock retard into the subtraction to make,
  using the maximum in each cell. **If knock coincides with high intake air
  temperature the suggestion is withheld**, because the IAT retard table is then
  the likelier fix and pulling timing would be treating the symptom. Logged
  advance is a blend of the High and Low Octane tables, so it can never be
  attributed to one of them.
- **VE correction** gives a multiplier per cell from measured against commanded
  lambda. It is computed from **open-loop samples only** and refuses outright on
  a closed-loop log — with the trims in control the mixture sits at commanded
  however wrong VE is, so the error reads as zero, and on a MAF-primary tune
  those trims describe the MAF table anyway. Log a WOT pull, or a session with
  the MAF disabled, to get numbers here.

**One tune, all its logs**, on the Datalogs tab, has two maps of RPM × kPa.

**Knock by tune** puts the knock from every log of one revision on one map. A number is the highest knock retard seen there in any log. A dot
is clean, meaning 1 s or more there without knock. A “?” is less than that, so it
is untested, not clean, and a blank was never reached. The line below the map says
how long you have spent at 80 kPa and above, where knock is likeliest. Logs that
cannot be added in, such as one with no knock channel, are named with the reason.
The knock map of a single log marks its “?” cells the same way.

**Fueling by tune** does the same for the mixture, and plus is lean on both of its
maps. Under load it shows the wideband against commanded, and each cell shows its
leanest log: anything more than 3 % leaner than commanded counts, however brief.
In closed loop it shows the trims, averaged over the logs that agree. Where they
differ by more than 5 points the cell shows “≠”, because an average would fit none
of them; find out what changed before you correct a table. A “?” is under 1 s of
readings. Every log is read with automatic settings, so a scale or stoich you set
by hand for one log is not used here.

Four more tools sit on the same page:

- **Event timeline.** A strip across the log with one lane per kind of event:
  knock, lean of commanded, wide-open pulls, wideband off, PCM not reporting,
  warm-up, decel fuel cut and session restarts. Click a marker to see every
  channel's value at that moment, or *Show on the graph* to go there.
- **Log graph.** Up to 6 channels against time, one strip each. Drag to scroll,
  zoom with the buttons, and point at the graph to read every channel at that
  moment. *Lay another log over it* draws a second log in orange: if both hold a
  wide-open pull the first two are lined up for you, and otherwise the logs start
  together. Slide it, or type the seconds, to line up anything else. A channel is
  only laid over its match in the same unit. Where one log is in λ and the other
  in EQ it is converted, and where a log does not say which it uses it is not
  drawn, because lean would look rich. Each strip fits its scale to what is on
  screen, so read the numbers before calling a wiggle big. A line breaks where the
  channel stopped reporting for 3 of its usual intervals, or 1 s if that is longer.

  ![Log graph of a pull that goes lean and knocks](guide/images/log-graph.png)

- **Math channels.** Your User Math formulas, evaluated on this log. VCM Scanner
  references like `[50030.92]` resolve through the parameter IDs HP Tuners
  writes into its CSV; names like `RPM` or `LTFT` resolve to the channels the
  analysis found. AFR inputs (`WB_AFR`, `Commanded_AFR`) are put on one stoich
  before they are compared. A formula whose inputs the log lacks is listed with
  the reason, never computed from zeros.
- **Before and after.** Under "Compare with another log", pick another CSV of
  the same vehicle: trim per MAF bin, enrichment error per RPM band and knock,
  side by side with the change. The older revision is "before". Only conditions
  both logs covered are compared; the rest is shown and labelled. Lean sample
  counts are shown for both, and any safety check that fired on either log is
  named at the top.

Scales, stoich, wideband delay and the lean limits belong to the log you set
them on. Opening another log puts them back to automatic, so a setting that was
right for one log cannot swap lean and rich on the next. In a comparison, scales,
stoich and delay stay with the log you set them on, while the lean limits judge
both logs alike.

**Export** any analysis or comparison: *Save to repo* writes a Markdown report
into `vehicles/<vehicle>/reports/`, versioned like everything else; *Download
.md* gives you the file; *Print / PDF* opens a print view where your browser's
"Save as PDF" makes the PDF.

### The safety checks

These run on every log and appear at the top of the analysis, in the saved
report and in the comparison. Each ends one of four ways:

- **Alert** (red): evidence of a lean engine, or of something that makes one.
- **Warning** (amber): the log cannot be trusted to show lean, or a lesser sign.
- **Clear**: the check ran and found nothing in this log. That is not proof the
  engine is safe.
- **Could not check**: a channel or condition was missing, and it says which.
  This is never counted as clear.

While one of these puts the mixture in doubt, the "no lean samples" lines lose
their check mark and point back here.

**Is the engine lean?**

| Check | Fires when | What to do |
|---|---|---|
| **Lean in enrichment** | Any enrichment sample is more than 3 % leaner than commanded, or leaner than λ 1.0 | Stop. Check fuel pressure under load, injector capacity and the airflow tables before adding timing |
| **Lean at high load outside enrichment** | 3 or more samples at 90 kPa or above (or wide-open throttle) are lean while the PCM is not enriching | Find out why enrichment did not start: throttle and load thresholds, delay |
| **Narrowband O2 lean under load** | An upstream O2 sensor stays below 0.45 V for 0.2 s or more in loaded enrichment, starting 0.3 s in. An alert from 1 s | Needs no wideband. Just after the throttle opens, look at transient fuelling; if it lasts, fuel delivery or a misfire |
| **Second wideband reading lean** | Another live wideband has 3 or more lean enrichment samples. The sections below use only the first | Treat that bank as lean |
| **One bank leaner than the other** | Trims for the two banks differ by 8 % or more in one MAF range. The trim table averages the banks, which hides it | Check that bank's injectors, O2 sensor and exhaust leaks |
| **Large positive fuel trims** | Average trim in a MAF range is +10 % or more. An alert from 20 % | The engine is that lean without correction. Look for an air leak, weak fuel delivery or a low MAF table |

**Is something about to make it lean?**

| Check | Fires when | What to do |
|---|---|---|
| **PCM commanding too lean at full load** | The PCM asks for leaner than λ 0.95 at full load for 1 s or more. An engine that matches that command still counts | Check the power-enrichment table and what enables it |
| **MAF suggestion would lean out enrichment** | Trims suggest taking out 1 % fuel or more in a MAF range where enrichment measured lean. The suggestion is blocked and left out of the copied table | Do not apply it. Fix the enrichment error first |
| **Injector duty cycle too high** | Above 85 % on 3 or more samples, in a pull or not | Larger injectors or less load; at 100 % no more fuel is available |
| **Fuel pressure falling under load** | Pressure under load is 10 % or more below cruise. Not judged on direct-injection rails, whose pressure varies by design | Check pump, filter, wiring voltage and regulator |

**Would this log show it?**

| Check | Fires when | What to do |
|---|---|---|
| **Enrichment with no mixture reading** | There is no wideband or no commanded mixture, or fewer than 80 % of enrichment samples have both | Fix the sensor or add the channel, then log again |
| **Wideband not moving** | Exactly the same reading for 10 s or more while engine speed changes | Check the sensor, controller and wiring. Ignore figures from that stretch |
| **Wideband reading implausibly rich** | 5 or more samples are over 15 % richer than commanded, or below λ 0.72 with nothing commanded | A failed or misread sensor looks like this and hides lean. Verify it before trusting it |
| **Mixture setup in doubt** | The log contradicts a scale or stoich, or a channel's direction had to be assumed | See **Setup warnings** above |
| **Lean limits loosened** | Lean of commanded set above 5 %, the absolute limit above λ 1.0, or wide-open throttle above 90 % | Put them back, unless you meant it |
| **Long-term trim not moving** | Long-term trim is the same number on 100 or more usable samples over 60 s or more | Either the PCM is not learning or the channel does not report. Find out which |

The three lean limits can be changed in the wideband options, within a range:
0–10 % for lean of commanded, λ 0.7–1.1 for the absolute limit and 20–100 % for
wide-open throttle. Anything outside is refused with a warning and the default
is used, so a limit typed as 30 or 14.7 cannot switch the warning off.

**What they cannot see.** A wideband that reads a steady few percent rich with
no closed-loop driving in the log to check it against; a single lean cylinder,
because the sensor averages a whole bank; anything between logged samples; and
any load or RPM you did not drive. These checks read a finished log. Nothing
here watches the engine live or can cut a pull short, so keep a gauge in view.

### Step 8 — Apply one change, then log the session

Take **one** suggestion, apply it by hand in your tuning software, and check the
result in as the next revision. Then write the session up on the **Sessions**
tab: what you believed, what you changed, what you expect the next log to show.

That last part is the one people skip and later wish they hadn't.

### Step 9 — Commit and push

Hit **Commit & push**. Your history is now backed up and, if you work on two
machines, waiting for you on the other one.

---

## 6. The rest of the app

**Timeline** — the whole history of a vehicle in one column, and more usefully,
the *gaps*: revisions never flashed, revisions with no datalog, and datalogs
pointing at a revision that was never checked in.

![Timeline](guide/images/timeline.png)

**Progression** — a 30-concept learning tracker. Click a status to cycle
⬜ → 🟡 → 🟢. Only mark something green when you'd trust yourself to do it
unassisted.

![Progression](guide/images/progression.png)

**User Math** — your formula repository. Write formulas by hand, or upload a
`.MathParameter.xml` exported from VCM Scanner's Math Lab and it decodes the
expression against your channel dictionary. Export any entry back out as a
Math Lab file.

![User Math](guide/images/user-math.png)

**Scanner** — channel lists, charts, graphs and layouts, stored under their
original names so they load straight back into VCM Scanner. Channel lists are
just numeric parameter IDs, so the app harvests a **dictionary** from whatever
labels appear in your charts and layouts and uses it to name channels
everywhere else. IDs it hasn't learned are shown as unknown, never guessed.

![Scanner](guide/images/scanner.png)

**Library** — donor and practice bins (explicitly *not* any vehicle's
baseline), XDF definitions filed by OS, and every reference document rendered
inline.

![Library](guide/images/library.png)

**Platforms** — PCM and adapter matrices for the platforms the app knows about.

**Reports** — besides log analyses, the Overview exports a **vehicle history**
(profile, baseline fingerprints, revisions with their changelog entries, the
flash log and any gaps), the bin compare exports what changed, and each session
has a PDF link. Every report states its units, ends with the draft-reading note,
and never contains a VIN.

**Sharing a log with the project** — the **share** link beside a CSV scrubs it
on your machine, packages it outside the repository, and shows exactly what
would be posted before anything leaves. With the GitHub CLI signed in, **Post
it for me** uploads the scrubbed log as a *secret* gist (unlisted, but readable
by anyone with the link) and opens the issue with it linked. Without it, **Open
GitHub's form** fills in everything except the file, and you drag the scrubbed
file in. Real logs are what improve the analyser.

---

## 7. Units

Every displayed number states its unit. Log channels take their unit from the
column header; XDF tables keep the definition's units so they match TunerPro;
computed values like fuel trim are always %. The correction multiplier is a
**dimensionless ratio**, not a percentage.

Set display preferences on the Datalogs tab. Anything converted names the unit
it was recorded in — nothing is silently reformatted — and a channel with no
unit in its header is shown as "not stated" rather than assumed.

This matters more than it sounds. The warmed-up filter once compared a
hard-coded `160` against whatever the log used, so a Celsius log had every row
of a fully warm engine discarded as "cold" and returned nothing, silently. Full
contract: [reference/units.md](reference/units.md).

---

## 8. Two machines

Tuning usually happens on a Windows laptop; reading and planning often happen
elsewhere. Git is the sync:

- **Finishing on a machine:** Commit & push.
- **Starting on a machine:** the launcher pulls, or hit **Sync**.
- If a machine is behind, the app shows **⇣ N behind GitHub** and warns you.
- A new release is installed on one machine (section 9); the others get it by
  syncing.

Sync only fast-forwards; it will never silently merge two divergent histories,
because binary tune files cannot be merged.

---

## 9. Updating to a new release

"Use this template" made your repository a copy with **no shared history** with
the project, so `git pull` only ever syncs your own machines. It cannot bring
you a new release. The update script does that.

**Know when there is one.** Your version is in the app's header. On
<https://github.com/ktollison/tuning-garage>, click **Watch → Custom →
Releases** to be told about new ones, or run:

```bash
node scripts/update.mjs --check
```

**Update.** On one machine, Commit & push your work first, then in your Tuning
folder (`cd ~/Tuning` on a Mac, `cd %USERPROFILE%\Tuning` on Windows):

```bash
node scripts/update.mjs
```

It shows the release notes and every file it will change, and asks before
doing anything. Then:

| What | What happens to it |
|---|---|
| Your data — `vehicles/`, `PROGRESSION.md`, `data/user-math.json`, `data/preferences.json`, `vcm-scanner/` configs, `definitions/<OS>/` | **Never touched** |
| A project file you never edited | Replaced with the new version |
| A project file you edited | The release is merged into your version |
| An edit that collides with the release | Yours stays; the new version is saved beside it as `<file>.new` |

It then runs the tests. If they pass it commits "Update Tuning Garage to
x.y.z"; if they fail it undoes every change and tells you. Left with a `.new`
file? Compare the two, keep what you want, and delete the `.new` file.

**Finish.** Press **Commit & push**. The launcher restarts the app by itself
when the version changes. Your **other machines** need no update run: the
launcher pulls the update like any other commit, or press **Sync**.

**Updating from v0.43.0 or earlier?** The script arrived in v0.44.0, so fetch
it once, then run it as above. On a Mac:

```bash
curl -fsSL -o scripts/update.mjs https://raw.githubusercontent.com/ktollison/tuning-garage/main/scripts/update.mjs
```

On Windows (Command Prompt):

```bash
curl -fsSL -o scripts\update.mjs https://raw.githubusercontent.com/ktollison/tuning-garage/main/scripts/update.mjs
```

`--to 0.44.0` installs a specific release instead of the newest.

---

## 10. Troubleshooting

| Symptom | Cause |
|---|---|
| Commit fails: "Author identity unknown" | `git config --global user.name` / `user.email` were never set |
| `'&&' is not a valid statement separator` | PowerShell — run each command on its own line |
| Browser opens to "can't connect" | The launcher waits for the server; if it persists, wait and refresh |
| Analysis says most rows were filtered | Usually correct. Check the rejection table: cold, open loop, PE, or transient |
| Update says "You have uncommitted changes" | Commit & push first, then run it again |
| Update says "Could not reach the project" | No internet, or GitHub is down — try again later |
| Update says the tests failed | Nothing was changed. Report it on [Discussions](https://github.com/ktollison/tuning-garage/discussions) |
| The header still shows the old version after updating | Restart the app: run the launcher again |
| Bin analysis says "no platform module recognises this file" | Not a Gen III GM bin, or a partial read. A P01 full read is exactly 524,288 bytes |
| A table from an XDF looks scrambled | Its row/column flag is probably wrong, and TunerPro will show the same. XDFs exported by UniversalPatcher before 0.23.18 can have this |
| Compare shows byte counts but no tables | No XDF for that OS in `definitions/<OS>/` |

---

## 11. Cheat sheet

```
Archive the stock read              before touching anything
One change per revision             or you can't attribute the result
Every datalog names its revision    or it's unusable later
Checklist before every write        the server enforces it
Knock outranks fuelling             hardware vs fuel economy
Safety checks before anything else  "could not check" is not a pass
Data quality before conclusions     check what was filtered out
Apply by hand, then re-log          nothing here writes to a tune
Commit and push after each session  the remote is the backup
```

**Regenerating these screenshots** after a UI change:

```bash
node scripts/make-demo.mjs /tmp/tuning-demo
TUNING_REPO=/tmp/tuning-demo node app/server.mjs &
sh scripts/make-screenshots.sh
```

Everything pictured above is a fictional demo vehicle with synthetic files —
no real vehicle data appears in this guide.
