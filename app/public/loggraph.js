// Tuning Garage — Copyright (C) 2026 Kevin Tollison
// Free software under the GNU General Public License v3 or later, WITHOUT ANY
// WARRANTY. See LICENSE and NOTICE.md. Read DISCLAIMER.md before tuning.

// The log graph: one strip per channel, one time axis, a second log laid over
// the first. The page holds every sample of the channels on screen, so scrolling
// and sliding need no round trip. Uses $, esc, jsq and api from index.html.

// ---------- arithmetic, tested in scripts/test/loggraph.test.mjs ----------
const LogGraph = {
  // index of the first sample at or after t
  seek(ts, t) { let lo = 0, hi = ts.length; while (lo < hi) { const m = (lo + hi) >> 1; if (ts[m] < t) lo = m + 1; else hi = m; } return lo; },

  // The reading standing at time t, or null once it is too old to mean anything
  valueAt(s, t) {
    const i = LogGraph.seek(s.t, t), k = s.t[i] === t ? i : i - 1;
    return k >= 0 && t - s.t[k] <= s.holdSec ? s.v[k] : null;
  },

  // Lines to draw between two times, at most four points per pixel column: the
  // first, lowest, highest and last sample there. A one-sample spike therefore
  // always shows, however far out you zoom. A gap longer than the reading may
  // be held starts a new line. Times are in the series' own clock.
  lines(s, from, to, px) {
    const { t, v, holdSec } = s, out = [];
    let i = Math.max(0, LogGraph.seek(t, from) - 1);
    const end = Math.min(t.length, LogGraph.seek(t, to) + 1), per = (to - from) / px;
    let line = [], col = null, b = null;
    const flush = () => { if (b) for (const k of [...new Set([b.first, b.lo, b.hi, b.last])].sort((x, y) => x - y)) line.push([t[k], v[k]]); b = null; };
    for (; i < end; i++) {
      if (i && line.length + (b ? 1 : 0) && t[i] - t[i - 1] > holdSec) { flush(); out.push(line); line = []; col = null; }
      const c = Math.floor((t[i] - from) / per);
      if (c !== col) { flush(); col = c; b = { first: i, lo: i, hi: i, last: i }; }
      else { if (v[i] < v[b.lo]) b.lo = i; if (v[i] > v[b.hi]) b.hi = i; b.last = i; }
    }
    flush();
    if (line.length) out.push(line);
    return out;
  },

  // lowest and highest value drawn, with a little room; never a zero height
  range(lines) {
    let lo = Infinity, hi = -Infinity;
    for (const l of lines) for (const [, v] of l) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (lo > hi) return null;
    const pad = (hi - lo) * 0.06 || Math.abs(hi) * 0.02 || 1;
    return [lo - pad, hi + pad];
  },

  // round numbers inside a range, with the decimals needed to tell them apart;
  // always two or more, since one figure says nothing about the scale
  ticks(lo, hi, about) {
    const raw = (hi - lo) / about, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map(m => m * mag).find(x => x >= raw);
    const dp = Math.max(0, -Math.floor(Math.log10(step) + 1e-9)), out = [];
    for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-9; k++) out.push((k * step + 0).toFixed(dp));
    return out.length > 1 || about > 50 ? out : LogGraph.ticks(lo, hi, about * 2);
  },

  // keep a window inside the limits without changing its length unless it must
  clamp(from, to, min, max) {
    const w = Math.min(to - from, max - min);
    const f = Math.min(Math.max(from, min), max - w);
    return [f, f + w];
  },
};

// ---------- the graph on the page ----------
// shift: seconds added to the other log's clock to put it on this log's
let G = null;
const GRAPH_H = 92, GRAPH_L = 54, GRAPH_R = 8;

async function graphOpen(rel, other = "", at = null) {
  const el = $("#loggraph");
  el.innerHTML = `<div class="note">Drawing…</div>`;
  G = { rel, other: "", shift: 0, data: new Map(), order: [], meta: null, from: 0, to: 1, cursor: null, settings: graphSettings(rel) };
  try { await graphFetch(null); } catch (e) { el.innerHTML = `<div class="note" style="color:var(--warn)">${esc(e.message)}</div>`; G = null; return; }
  [G.from, G.to] = [G.meta.startSec, G.meta.endSec];
  if (other) await graphOverlay(other); else graphShell();
  if (at !== null) graphAt(at);
}
// the analysis's own settings, so λ and EQ are read here as they are above
function graphSettings(rel) {
  return LOG_FILTERS.path === rel ? Object.fromEntries(Object.entries(LOG_FILTERS).filter(([k, v]) => k !== "path" && v !== "" && v != null)) : {};
}
async function graphFetch(ids) {
  const mine = G, qs = { ...G.settings, path: G.rel, ...(G.other ? { with: G.other } : {}), ...(ids ? { channels: ids.join(",") } : {}) };
  const d = await api(`/api/loggraph?${new URLSearchParams(qs)}`);
  if (mine !== G) return;                                  // another log was opened meanwhile
  if (!d.ok) throw new Error(d.reason);
  const { series, ...meta } = d;
  G.meta = meta;
  for (const s of series) { G.data.set(s.i, s); if (!G.order.includes(s.i)) G.order.push(s.i); }
}
async function graphAdd(i) {
  if (i === "" || G.order.length >= G.meta.maxChannels) return;
  try { await graphFetch([Number(i)]); graphShell(); } catch (e) { flash(e.message); }
}
function graphRemove(i) { G.order = G.order.filter(x => x !== i); G.data.delete(i); graphShell(); }
async function graphOverlay(other) {
  const was = G.other;
  G.other = other;
  try { await graphFetch(G.order.length ? G.order : null); } catch (e) { G.other = was; flash(e.message); graphShell(); return; }
  G.shift = other ? G.meta.startSec - G.meta.other.startSec : 0;
  graphShell();
  if (other && G.meta.pulls.length && G.meta.other.pulls.length) graphPulls(0, 0); else graphView(G.from, G.to);
  graphDraw(true);
}
// the same moment in both: the start of a wide-open pull
function graphPulls(a, b) {
  const pa = G.meta.pulls[a], pb = G.meta.other.pulls[b];
  Object.assign(G, { pullA: a, pullB: b, shift: pa.t - pb.t });
  const len = Math.max(pa.tEnd - pa.t, pb.tEnd - pb.t);
  graphView(pa.t - 2, pa.t + len + 2);
}
function graphLimits() {
  const o = G.meta.other;
  return o ? [Math.min(G.meta.startSec, o.startSec + G.shift), Math.max(G.meta.endSec, o.endSec + G.shift)] : [G.meta.startSec, G.meta.endSec];
}
function graphView(from, to) {
  if (to - from < 0.5) { const m = (from + to) / 2; from = m - 0.25; to = m + 0.25; }
  [G.from, G.to] = LogGraph.clamp(from, to, ...graphLimits());
  graphDraw();
}
function graphZoom(k, at = G.cursor !== null && G.cursor >= G.from && G.cursor <= G.to ? G.cursor : (G.from + G.to) / 2) {
  graphView(at - (at - G.from) * k, at + (G.to - at) * k);
}
const graphPan = part => graphView(G.from + (G.to - G.from) * part, G.to + (G.to - G.from) * part);
function graphAt(t) {
  if (!G) return;
  G.cursor = t; graphView(t - 10, t + 10);
  $("#loggraph").scrollIntoView({ behavior: NO_SCROLL ? "auto" : "smooth", block: "nearest" });
}
function graphSlide(v) { const s = Number(v); if (Number.isFinite(s)) { G.shift = s + G.meta.startSec - G.meta.other.startSec; graphDraw(); } }
const graphMoved = () => G.shift - (G.meta.startSec - G.meta.other.startSec);       // 0 = both logs start together

function graphNames() {
  const a = revNum(G.rel.split("/").pop()), b = revNum((G.other || "").split("/").pop());
  return !G.other || a === b ? ["This log", "Other log"] : b < a ? ["After", "Before"] : ["Before", "After"];
}
const graphKey = k => `<span class="gkey g${k}"></span>`;
const graphNum = v => v === null ? "no reading" : String(+v.toPrecision(6));

function graphShell() {
  const { meta } = G, v = vh(), [na, nb] = graphNames(), ch = i => meta.channels.find(c => c.i === i);
  const live = meta.channels.filter(c => c.samples && !G.order.includes(c.i)), empty = meta.channels.filter(c => !c.samples).length;
  const others = (v?.datalogs || []).map(f => `vehicles/${v.id}/datalogs/${f.name}`).filter(p => /\.csv$/i.test(p) && p !== G.rel);
  const opt = (value, text, on) => `<option value="${esc(value)}"${on ? " selected" : ""}>${esc(text)}</option>`;
  const pulls = list => list.map((p, k) => [k, `pull ${p.n}: ${p.rpmFrom}–${p.rpmTo} RPM at ${p.t} s`]);
  const full = G.order.length >= meta.maxChannels;
  $("#loggraph").innerHTML = `
    <div class="row" style="align-items:flex-end;margin:6px 0 10px">
      <div><label for="gAdd">Add a channel</label><select id="gAdd" onchange="graphAdd(this.value)"${full ? " disabled" : ""}>
        ${opt("", full ? `${meta.maxChannels} shown, the most at once` : "choose…", true)}${live.map(c => opt(c.i, c.name + (c.unit ? ` (${c.unit})` : ""))).join("")}</select></div>
      ${others.length ? `<div><label for="gOther">Lay another log over it</label><select id="gOther" onchange="graphOverlay(this.value)">
        ${opt("", "none", !G.other)}${others.map(p => opt(p, p.split("/").pop(), p === G.other)).join("")}</select></div>` : ""}
    </div>
    ${G.other ? `<div class="note">${graphKey("a")} ${esc(na)}: ${esc(G.rel.split("/").pop())} &nbsp; ${graphKey("b")} ${esc(nb)}: ${esc(G.other.split("/").pop())}</div>
    <div class="row" style="align-items:flex-end;margin:0 0 8px">
      <div style="flex:2"><label for="gSlide">Slide the ${esc(nb.toLowerCase())}${/log/.test(nb) ? "" : " log"} to line them up</label><input id="gSlide" type="range" step="0.01" oninput="graphSlide(this.value)" onchange="graphDraw(true)"></div>
      <div style="flex:0 1 130px"><label for="gShift">Moved by (s)</label><input id="gShift" type="number" step="0.1" onchange="graphSlide(this.value);graphDraw(true)"></div>
    </div>
    ${meta.pulls.length && meta.other.pulls.length ? `<div class="row" style="align-items:flex-end;margin:0 0 8px">
      ${[["A", na, meta.pulls, G.pullA], ["B", nb, meta.other.pulls, G.pullB]].map(([k, n, list, on]) => `<div><label for="gPull${k}">${esc(n)}: wide-open pull</label>
        <select id="gPull${k}">${pulls(list).map(([i, text]) => opt(i, text, i === on)).join("")}</select></div>`).join("")}
      <div style="flex:0 0 auto;min-width:0"><button class="btn" onclick="graphPulls(+$('#gPullA').value, +$('#gPullB').value);graphDraw(true)">Line up these pulls</button></div></div>` : ""}` : ""}
    <div class="actions gbar"><button class="btn" onclick="graphZoom(0.5)">Zoom in</button> <button class="btn" onclick="graphZoom(2)">Zoom out</button>
      <button class="btn" onclick="graphView(...graphLimits())">Whole log</button> <span class="note" id="gWhen" aria-live="polite"></span></div>
    <div id="gStrips" tabindex="0" role="group" aria-label="Log graph. Left and right arrows scroll, plus and minus zoom, shift with an arrow moves the reading line.">
      ${G.order.map(i => { const c = ch(i), s = G.data.get(i);
        return `<div class="gstrip"><div class="ghead"><b>${esc(c.name)}</b> <span class="note">${esc(c.unit || "unit not stated")}${c.lean ? `, ${c.lean} is lean` : ""}</span>
          <span class="gval"><span id="gVal${i}"></span> <button class="ghost" aria-label="${esc(`Remove ${c.name}`)}" title="Remove" onclick="graphRemove(${i})">✕</button></span></div>
          ${c.note ? `<div class="note">${esc(c.note)}</div>` : ""}
          ${s.why ? `<div class="note" style="color:var(--warn)">${esc(nb)} not drawn: ${esc(s.why)}.</div>` : ""}
          ${s.otherName || s.convertedFrom ? `<div class="note">${esc(nb)}: ${esc([s.otherName && `its channel is “${s.otherName}”`, s.convertedFrom && `converted from ${s.convertedFrom}`].filter(Boolean).join(", "))}.</div>` : ""}
          <svg class="chart" id="gPlot${i}" height="${GRAPH_H}" aria-hidden="true"></svg></div>`; }).join("") || `<div class="empty">Add a channel to draw it.</div>`}
      <svg class="chart" id="gAxis" height="20" aria-hidden="true"></svg>
    </div>
    <input id="gPos" type="range" min="0" max="1000" aria-label="Scroll through the log" oninput="graphScroll(this.value)">
    ${empty || meta.textChannels ? `<div class="note">${[empty && `${empty} channel${empty === 1 ? "" : "s"} recorded nothing`, meta.textChannels && `${meta.textChannels} hold${meta.textChannels === 1 ? "s" : ""} words rather than numbers`].filter(Boolean).join(", and ")}; not listed.</div>` : ""}`;
  graphBind();
  graphDraw(true);
}
function graphScroll(p) {
  const [min, max] = graphLimits(), w = G.to - G.from;
  graphView(min + (max - min - w) * p / 1000, min + (max - min - w) * p / 1000 + w);
}

function graphDraw(recentre = false) {
  const box = $("#gStrips");
  if (!G || !box) return;
  const W = Math.max(280, box.clientWidth), px = W - GRAPH_L - GRAPH_R, x = t => GRAPH_L + (t - G.from) / (G.to - G.from) * px;
  const inside = t => t >= G.from && t <= G.to, times = LogGraph.ticks(G.from, G.to, Math.max(3, W / 130)).filter(inside);
  for (const i of G.order) {
    const s = G.data.get(i), la = LogGraph.lines(s.a, G.from, G.to, px);
    const lb = s.b ? LogGraph.lines(s.b, G.from - G.shift, G.to - G.shift, px).map(l => l.map(([t, v]) => [t + G.shift, v])) : [];
    const r = LogGraph.range([...la, ...lb]), svg = $(`#gPlot${i}`);
    svg.setAttribute("width", W);
    if (!r) { svg.innerHTML = `<text x="${GRAPH_L}" y="${GRAPH_H / 2}">no readings here</text>`; continue; }
    const y = v => 6 + (r[1] - v) / (r[1] - r[0]) * (GRAPH_H - 12);
    const path = (lines, k) => lines.map(l => l.length === 1 ? `<circle class="g${k}" cx="${x(l[0][0]).toFixed(1)}" cy="${y(l[0][1]).toFixed(1)}" r="2"/>`
      : `<polyline class="g${k}" points="${l.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(" ")}"/>`).join("");
    svg.innerHTML = `<clipPath id="gClip${i}"><rect x="${GRAPH_L}" y="0" width="${px}" height="${GRAPH_H}"/></clipPath>
      ${LogGraph.ticks(r[0], r[1], 3).map(v => `<line class="ggrid" x1="${GRAPH_L}" x2="${W - GRAPH_R}" y1="${y(+v)}" y2="${y(+v)}"/><text x="${GRAPH_L - 6}" y="${y(+v) + 4}" text-anchor="end">${v}</text>`).join("")}
      <g clip-path="url(#gClip${i})">${G.meta.boundaries.filter(inside).map(b => `<line class="gnew" x1="${x(b)}" x2="${x(b)}" y1="0" y2="${GRAPH_H}"><title>the logger restarted here</title></line>`).join("")}
      ${path(lb, "b")}${path(la, "a")}</g><line class="gcur" y1="0" y2="${GRAPH_H}"/>`;
  }
  const axis = $("#gAxis");
  axis.setAttribute("width", W);
  axis.innerHTML = times.map(t => `<text x="${x(+t)}" y="14" text-anchor="${x(+t) > W - 34 ? "end" : "middle"}">${t} s</text>`).join("");
  const [min, max] = graphLimits(), spare = max - min - (G.to - G.from), pos = $("#gPos");
  pos.disabled = spare < 1e-6;
  if (document.activeElement !== pos) pos.value = spare < 1e-6 ? 0 : (G.from - min) / spare * 1000;
  if (G.other) {
    const moved = +graphMoved().toFixed(2), slide = $("#gSlide"), half = Math.max(1, (G.to - G.from) / 2);
    // the slider covers half a screen either way, and recentres when let go, so
    // it stays fine enough to line up a pull in an hour-long log
    if (recentre) { slide.min = (moved - half).toFixed(2); slide.max = (moved + half).toFixed(2); slide.value = moved; }
    $("#gShift").value = moved;
  }
  graphCursor();
}

function graphCursor() {
  const W = Math.max(280, $("#gStrips").clientWidth), t = G.cursor, on = t !== null && t >= G.from && t <= G.to;
  const x = on ? GRAPH_L + (t - G.from) / (G.to - G.from) * (W - GRAPH_L - GRAPH_R) : 0, [na, nb] = graphNames();
  for (const l of document.querySelectorAll("#gStrips .gcur")) { l.setAttribute("x1", x); l.setAttribute("x2", x); l.style.display = on ? "" : "none"; }
  $("#gWhen").textContent = !on ? `${G.from.toFixed(1)} to ${G.to.toFixed(1)} s. Point at the graph to read values; drag to scroll.`
    : `At ${t.toFixed(2)} s${G.other ? `; ${nb.toLowerCase()} at ${(t - G.shift).toFixed(2)} s on its own clock` : ""}`;
  for (const i of G.order) {
    const s = G.data.get(i), unit = G.meta.channels.find(c => c.i === i).unit;
    const one = v => esc(graphNum(v) + (v !== null && unit ? ` ${unit}` : ""));
    $(`#gVal${i}`).innerHTML = !on ? "" : !G.other ? one(LogGraph.valueAt(s.a, t))
      : `${graphKey("a")}<span title="${esc(na)}">${one(LogGraph.valueAt(s.a, t))}</span> ${s.b ? `${graphKey("b")}<span title="${esc(nb)}">${one(LogGraph.valueAt(s.b, t - G.shift))}</span>` : ""}`;
  }
}

function graphBind() {
  const box = $("#gStrips");
  const timeAt = e => { const r = box.getBoundingClientRect(); return G.from + (e.clientX - r.left - GRAPH_L) / (Math.max(280, r.width) - GRAPH_L - GRAPH_R) * (G.to - G.from); };
  const point = t => { G.cursor = Math.min(Math.max(t, G.from), G.to); graphCursor(); };
  let drag = null;
  box.addEventListener("pointerdown", e => { if (e.button || e.target.closest("button")) return; drag = { x: e.clientX, from: G.from, to: G.to, moved: false }; });
  box.addEventListener("pointermove", e => {
    if (drag && !(e.buttons & 1)) drag = null;
    if (drag && (drag.moved || Math.abs(e.clientX - drag.x) > 4)) {
      if (!drag.moved) { drag.moved = true; box.setPointerCapture(e.pointerId); }
      const dt = (drag.x - e.clientX) / (box.clientWidth - GRAPH_L - GRAPH_R) * (drag.to - drag.from);
      graphView(drag.from + dt, drag.to + dt);
    } else point(timeAt(e));
  });
  for (const end of ["pointerup", "pointercancel"]) box.addEventListener(end, () => { const moved = drag?.moved; drag = null; if (moved) graphDraw(true); });
  box.addEventListener("wheel", e => {
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); graphZoom(Math.exp(Math.max(-50, Math.min(50, e.deltaY)) * 0.01), timeAt(e)); }
    else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { e.preventDefault(); graphPan(e.deltaX / box.clientWidth); }
  }, { passive: false });
  box.addEventListener("keydown", e => {
    if (e.target !== box || e.ctrlKey || e.metaKey || e.altKey) return;
    const dir = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (dir && e.shiftKey) point((G.cursor ?? (G.from + G.to) / 2) + dir * (G.to - G.from) / 200);
    else if (dir) graphPan(dir / 10);
    else if (e.key === "+" || e.key === "=") graphZoom(0.5);
    else if (e.key === "-") graphZoom(2);
    else return;
    e.preventDefault();
  });
}
if (typeof window !== "undefined") window.addEventListener("resize", () => graphDraw());
