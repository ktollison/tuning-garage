// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// Uploading datalogs, one or a batch: the app proposes a date, a tune and a
// name for each, and nothing is filed until you say so. The proposals are made
// in app/modules/logimport.mjs. Uses $, esc, jsq, api, flash from index.html.

let IMPORT = null;      // { vehicle, files, info, set, off, plan, errors, busy }

async function importPick(list) {
  const files = [...list];
  if (!files.length) return;
  const mine = IMPORT = { vehicle: VEHICLE, files, info: [], set: {}, off: new Set(), plan: null, errors: {}, busy: "" };
  const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
  try {
    for (const [i, f] of files.entries()) {
      mine.busy = `Reading ${i + 1} of ${files.length}: ${f.name}`; importDraw();
      const d = new Date(f.lastModified), known = /\.(csv|hpl)$/i.test(f.name) && f.size <= STATE.maxLogBytes;
      mine.info.push({ name: f.name, size: f.size, modified: [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, "0")).join("-"),
        head: /\.csv$/i.test(f.name) ? await f.slice(0, 4096).text() : "", sha256: known ? hex(await crypto.subtle.digest("SHA-256", await f.arrayBuffer())) : null });
      if (IMPORT !== mine) return;
    }
    await importPlan(mine);
  } catch (e) { if (IMPORT === mine) { IMPORT = null; importDraw(); } flash("Could not read the files: " + e.message); }
}
async function importPlan(mine = IMPORT) {
  const ask = mine.asked = (mine.asked || 0) + 1;
  const r = await api("/api/logbatch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ vehicle: mine.vehicle, files: mine.info, set: mine.set }) });
  if (IMPORT !== mine || ask !== mine.asked) return;      // a newer answer is on its way
  mine.plan = r; mine.busy = ""; importDraw();
}
async function importSet(key, field, value) {
  IMPORT.set[key] = { ...IMPORT.set[key], [field]: value };
  // a tune chosen for one date says nothing about another
  if (field === "date") delete IMPORT.set[key].rev;
  try { await importPlan(); } catch (e) { flash(e.message); }
}
function importToggle(key, on) { if (on) IMPORT.off.delete(key); else IMPORT.off.add(key); importDraw(); }
function importCancel() { IMPORT = null; importDraw(); }
const importChosen = () => IMPORT.plan.logs.filter(l => !l.skip && !IMPORT.off.has(l.key));

async function importFile() {
  const mine = IMPORT, logs = importChosen(), done = new Set();
  if (mine.busy || logs.some(l => !l.ready)) return;
  mine.errors = {};
  let filed = 0;
  for (const [n, l] of logs.entries()) {
    mine.busy = `Filing ${n + 1} of ${logs.length}…`; importDraw();
    for (const f of l.files.filter(f => !f.skip)) {
      const qs = new URLSearchParams({ vehicle: mine.vehicle, kind: "datalog", name: f.name, date: l.date, rev: l.rev, desc: l.as });
      try { await api(`/api/upload?${qs}`, { method: "POST", body: mine.files[f.i] }); done.add(f.i); filed++; }
      catch (e) { mine.errors[l.key] = `${f.name}: ${e.message}`; }
    }
  }
  const failed = Object.keys(mine.errors).length;
  flash(`Filed ${filed} file${filed === 1 ? "" : "s"}${failed ? `; ${failed} log${failed === 1 ? "" : "s"} could not be filed` : ""}`);
  if (!failed) { if (IMPORT === mine) IMPORT = null; return load(); }
  // keep what did not go in, with the reason, ready to try again
  const keep = mine.files.map((_, i) => i).filter(i => !done.has(i));
  mine.files = keep.map(i => mine.files[i]); mine.info = keep.map(i => mine.info[i]);
  await load();
  await importPlan(mine).catch(e => flash(e.message));
}

function importHtml() {
  if (!IMPORT || IMPORT.vehicle !== VEHICLE) return "";
  if (!IMPORT.plan || IMPORT.busy) return `<div class="note" role="status">${esc(IMPORT.busy)}</div>`;
  const { logs, revisions } = IMPORT.plan, chosen = importChosen(), stuck = chosen.filter(l => !l.ready).length, look = chosen.filter(l => l.ready && l.check).length;
  const warn = t => `<div class="note" style="color:var(--warn)">⚠ ${esc(t)}</div>`;
  const name = x => /^v\d/.test(x) ? x : x.charAt(0).toUpperCase() + x.slice(1);
  return `<table class="import"><tr><th></th><th>Log</th><th>Recorded on</th><th>Tune in the car</th><th>Conditions</th></tr>
    ${logs.map(l => l.skip
      ? `<tr class="lowdata"><td></td><td>${l.files.map(f => esc(f.name)).join("<br>")}</td><td colspan="3">Skipped: ${esc([...new Set(l.files.map(f => f.skip))].join("; "))}</td></tr>`
      : `<tr><td><input type="checkbox" style="width:auto" aria-label="${esc(`File ${l.files[0].name}`)}" ${IMPORT.off.has(l.key) ? "" : "checked"} onchange="importToggle(${jsq(l.key)}, this.checked)"></td>
        <td>${l.files.map(f => esc(f.name) + (f.skip ? ` <span class="note">(${esc(f.skip)})</span>` : "")).join("<br>")}
          ${l.as ? `<div class="note">→ ${esc(`${l.date}_${l.rev}_${l.as}`)}</div>` : ""}
          ${l.notes.map(n => warn(name(n))).join("")}${IMPORT.errors[l.key] ? warn(IMPORT.errors[l.key]) : ""}</td>
        <td><input type="date" aria-label="Recorded on" value="${esc(l.date || "")}" onchange="importSet(${jsq(l.key)}, 'date', this.value)"><div class="note">${esc(name(l.dateFrom))}</div></td>
        <td><select aria-label="Tune in the car" onchange="importSet(${jsq(l.key)}, 'rev', this.value)">${l.rev ? "" : `<option value="" selected>choose…</option>`}${revisions.map(r => `<option value="${esc(r)}" ${r === l.rev ? "selected" : ""}>${esc(r)}${r === "v000" ? " (stock)" : ""}</option>`).join("")}</select>
          ${l.rev ? `<div class="note">${esc(name(l.revFrom))}</div>` : warn(name(l.revFrom))}</td>
        <td><input aria-label="Conditions" value="${esc(l.desc)}" onchange="importSet(${jsq(l.key)}, 'desc', this.value)"></td></tr>`).join("")}</table>
    ${stuck ? warn(`${stuck} log${stuck === 1 ? " needs" : "s need"} a date or a tune before filing.`) : look ? warn(`${look} log${look === 1 ? " has" : "s have"} a date or tune worth checking.`) : ""}
    <div class="actions" style="margin-top:8px"><button class="btn primary" ${chosen.length && !stuck ? "" : "disabled"} onclick="importFile()">File ${chosen.length} log${chosen.length === 1 ? "" : "s"}</button>
      <button class="btn" onclick="importCancel()">Cancel</button></div>`;
}
function importDraw() { const el = $("#import"); if (el) el.innerHTML = importHtml(); }
function importForm() {
  return `<div class="card" ondragover="event.preventDefault()" ondrop="event.preventDefault();importPick(event.dataTransfer.files)"><h2>Upload datalogs</h2>
    <label for="logFiles">Choose files, or drop them here (.csv and .hpl, as many as you like)</label>
    <input type="file" id="logFiles" multiple accept=".csv,.hpl" onchange="importPick(this.files);this.value=''">
    <div id="import" style="margin-top:10px">${importHtml()}</div>
    <div class="note">Each log's date is read from the file, and its tune from the flash log. Check both: that link is what makes a log useful later.
      A <code>.csv</code> and <code>.hpl</code> of the same name are filed together; only the <code>.csv</code> can be analysed here
      (<a href="#" onclick="TAB='library';location.hash='library';render();setTimeout(()=>viewDoc('reference/vcm-scanner-csv-export.md'),50);return false">how to export CSV from VCM Scanner</a>).</div>
  </div>`;
}
