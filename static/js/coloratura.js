// Coloratura practice tab: mark passages on the digital score, practise them slowly → up to tempo
// on VOCALIZE (A or O), on their vowels and with the lyrics, with the vowels shown in red as you sing.
import { parseMusicXML, guessRoles } from "./musicxml.js";
import { DEFAULT_SETTINGS, TEMPOS, VARIATIONS, vocalEvents, passageSyllables, settingsFor, buildPlan, PracticePlayer, renderPlan } from "./practice.js";
import { toWav } from "./render.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const OSMD = globalThis.opensheetmusicdisplay;
const COLORS = ["#c9763a", "#2f6f8c", "#7a4ea3", "#3d8a4f", "#b0413e", "#8a6d1d"];

const S = {
  id: null, meta: null, score: null, voicePart: null, pianoParts: [], evs: [], staffIdx: 0,
  passages: [], settings: { ...DEFAULT_SETTINGS }, mode: "edit", selected: null,
  osmd: null, view: null, // view: what's rendered: {from, to} bars or null for the whole score
  pos: new Map(),         // vocal note index → {x, top, bottom, sys}
  plan: null, drag: null,
};
const player = new PracticePlayer();

async function api(url, method = "GET", body) {
  const isForm = body instanceof FormData;
  const r = await fetch(url, { method, body: isForm ? body : body ? JSON.stringify(body) : undefined,
    headers: body && !isForm ? { "Content-Type": "application/json" } : {} });
  if (!r.ok) throw new Error((await r.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300));
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
}

// ---------------------------------------------------------------- library & loading
async function loadLibrary() {
  const list = await api("api/scores").catch(() => []);
  $("scoreSelect").innerHTML = `<option value="">Choose a score from your library…</option>` +
    list.map((m) => `<option value="${m.id}">${esc(m.title)}${m.coloratura?.passages?.length ? ` · ${m.coloratura.passages.length} passage(s)` : ""}</option>`).join("");
  $("scoreHint").hidden = list.length > 0;
  let last = null; try { last = JSON.parse(localStorage.getItem("sp.coloLast")); } catch {}
  if (last && list.some((m) => m.id === last)) { $("scoreSelect").value = last; openScore(last); }
}
$("scoreSelect").onchange = () => $("scoreSelect").value && openScore($("scoreSelect").value);

async function openScore(id) {
  player.stop();
  const [meta, xml] = await Promise.all([api(`api/scores/${id}`), api(`api/scores/${id}/musicxml`)]);
  const score = parseMusicXML(xml);
  const roles = meta.settings?.roles || (() => {
    const g = guessRoles(score.parts);
    return Object.fromEntries(score.parts.map((p) => [p.id, g.piano.includes(p.id) ? "piano" : g.voice.includes(p.id) ? "voice" : "off"]));
  })();
  const voicePart = score.parts.find((p) => roles[p.id] === "voice") || score.parts[0];
  Object.assign(S, {
    id, meta, score, voicePart, pianoParts: [], // the coloratura tab never plays the piano: just the voice
    evs: vocalEvents(voicePart),
    staffIdx: score.parts.slice(0, score.parts.indexOf(voicePart)).reduce((n, p) => n + (p.staves || 1), 0),
    passages: (meta.coloratura?.passages || []).map((p) => ({ ...p, override: p.override && repsDefault3({ ...p.override }) })),
    settings: repsDefault3({ ...DEFAULT_SETTINGS, ...(meta.coloratura?.settings || {}) }),
    selected: null, plan: null, view: undefined,
  });
  const tempo = meta.settings?.tempo ?? 100;
  $("tempo").value = tempo; $("tempoVal").textContent = tempo + "%";
  try { localStorage.setItem("sp.coloLast", JSON.stringify(id)); } catch {}
  $("pieceTitle").textContent = meta.title + (meta.composer ? ` · ${meta.composer}` : "");
  $("ytTitle").value = ""; $("ytTitle").dataset.auto = "1";
  renderSettings($("globalSettings"), S.settings, () => { save(); refreshPlanIfPracticing(); }, true);
  renderPassages();
  await setMode(S.mode, true);
  showVideo();
}

// each tempo is repeated 3 times by default; settings saved before that (1×) move to 3× once
function repsDefault3(st) {
  if (!st.repsV2) { if (!st.reps || st.reps === 1) st.reps = 3; st.repsV2 = true; }
  return st;
}

let saveT;
function save() {
  clearTimeout(saveT);
  const id = S.id, data = { passages: S.passages, settings: S.settings };
  saveT = setTimeout(() => api(`api/scores/${id}`, "PATCH", { coloratura: data }).catch(() => {}), 400);
}

// ---------------------------------------------------------------- rendering the score
async function render(view) {
  const key = view ? `${view.from}-${view.to}` : "all";
  if (S.view === key && S.osmd) return computePositions();
  S.view = key;
  $("empty").hidden = true;
  const box = $("osmd");
  box.innerHTML = "";
  S.osmd = new OSMD.OpenSheetMusicDisplay(box, {
    backend: "svg", autoResize: false, drawTitle: !view, drawPartNames: true, drawLyrics: true,
  });
  await S.osmd.load(await voiceXml());
  if (view) drawBars(S.osmd, view.from, view.to);
  S.osmd.zoom = view ? 1.25 : 1;
  S.osmd.render();
  computePositions();
}

/** Only the vocal line is drawn in this tab (the piano would just be in the way): a copy of the score
 *  with the other parts taken out. */
let voiceXmlCache = null;
async function voiceXml() {
  const key = `${S.id}:${S.voicePart.id}:${S.meta?.updated}`;
  if (voiceXmlCache?.key === key) return voiceXmlCache.xml;
  const doc = new DOMParser().parseFromString(await api(`api/scores/${S.id}/musicxml`), "application/xml");
  const keep = S.voicePart.id;
  doc.querySelectorAll("part-list > score-part, part-list > part-group").forEach((el) => {
    if (el.tagName === "part-group" || el.getAttribute("id") !== keep) el.remove();
  });
  doc.querySelectorAll("score-partwise > part").forEach((el) => { if (el.getAttribute("id") !== keep) el.remove(); });
  const xml = new XMLSerializer().serializeToString(doc);
  voiceXmlCache = { key, xml };
  return xml;
}

/** Draw only bars a..b, given by POSITION in the score (0 = first bar). The renderer's own "measure number"
 *  options go by the bar's number, which is off by one when the piece starts with a pickup bar (numbered 0). */
function drawBars(osmd, a, b) {
  const sms = osmd.Sheet.SourceMeasures;
  const num = (i) => sms[Math.max(0, Math.min(sms.length - 1, i))].MeasureNumber;
  const r = osmd.EngravingRules;
  r.MinMeasureToDrawIndex = a; r.MaxMeasureToDrawIndex = b;
  r.MinMeasureToDrawNumber = num(a); r.MaxMeasureToDrawNumber = num(b);
}

/** Where each vocal note sits on the rendered score (in px, relative to #paper). */
function computePositions(osmd = S.osmd, host = $("paper")) {
  const map = new Map();
  if (!osmd?.GraphicSheet) return map;
  const unit = 10 * osmd.zoom;
  const svg = osmd.container?.querySelector("svg") || host.querySelector("svg");
  const hr = host.getBoundingClientRect(), sr = svg ? svg.getBoundingClientRect() : hr;
  const dx = sr.left - hr.left, dy = sr.top - hr.top;
  const rows = new Map(); // written bar index → graphical measure of the voice staff
  for (const row of osmd.GraphicSheet.MeasureList) {
    const gm = row?.[0];  // only the vocal line is drawn
    const sm = (row || []).find(Boolean)?.parentSourceMeasure;
    if (gm && sm) rows.set(sm.measureListIndex, gm);
  }
  S.evs.forEach((ev, i) => {
    const gm = rows.get(ev.mi);
    if (!gm) return;
    const se = gm.staffEntries.find((e) => Math.abs(e.relInMeasureTimestamp.RealValue * 4 - ev.off) < 0.02);
    const note = se?.graphicalVoiceEntries?.[0]?.notes?.[0];
    if (!se || !note) return;
    const top = gm.PositionAndShape.AbsolutePosition.y;
    map.set(i, {
      x: dx + note.PositionAndShape.AbsolutePosition.x * unit + 0.6 * unit,
      top: dy + top * unit, bottom: dy + (top + 4) * unit,
      sys: gm.ParentMusicSystem?.Id ?? Math.round(top),
    });
  });
  if (osmd === S.osmd) S.pos = map;
  return map;
}

// ---------------------------------------------------------------- modes
$("modeSeg").addEventListener("click", (e) => { const m = e.target.dataset.mode; if (m) setMode(m); });
async function setMode(mode, force = false) {
  if (!S.id) return;
  if (mode === S.mode && !force) return;
  player.stop(); updateTransport();
  S.mode = mode;
  document.querySelectorAll("#modeSeg button").forEach((b) => b.classList.toggle("on", b.dataset.mode === mode));
  document.body.classList.toggle("practicing", mode === "practice");
  $("stepStrip").hidden = mode !== "practice";
  if (mode === "edit") {
    await render(null);
    $("stepLabel").textContent = "Click and drag across the vocal line to mark a passage";
    $("stepExplain").hidden = true;
    $("stepSub").textContent = `${S.passages.length} passage(s) · the red letters only appear while practising`;
    drawEditOverlay();
  } else {
    const p = selectedPassage() || S.passages[0];
    if (!p) { $("stepLabel").textContent = "Mark a passage first (✎ Mark passages)."; $("stepSub").textContent = ""; await render(null); drawEditOverlay(); return; }
    S.selected = p.id; renderPassages();
    buildPlanFor(S.plan?.scope || "all");
    await showStep(S.plan.steps[0], true);
  }
  updateTransport();
}

// ---------------------------------------------------------------- editor: click & drag
const ov = $("overlay");
function nearestNote(px, py) {
  let best = null, bd = Infinity;
  for (const [i, p] of S.pos) {
    const vy = py < p.top - 60 ? p.top - 60 - py : py > p.bottom + 70 ? py - p.bottom - 70 : 0;
    const d = Math.abs(px - p.x) + vy * 6;
    if (d < bd) { bd = d; best = i; }
  }
  return bd < 400 ? best : null;
}
const localXY = (e) => { const r = $("paper").getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
ov.addEventListener("pointerdown", (e) => {
  if (S.mode !== "edit" || !S.pos.size) return;
  const [x, y] = localXY(e);
  const hit = passageAt(x, y);
  const i = nearestNote(x, y);
  if (i == null && !hit) return;
  S.drag = { a: i, b: i, x, y, hit, moved: false };
  ov.setPointerCapture(e.pointerId);
  e.preventDefault();
});
ov.addEventListener("pointermove", (e) => {
  if (!S.drag) return;
  const [x, y] = localXY(e);
  if (Math.abs(x - S.drag.x) + Math.abs(y - S.drag.y) > 6) S.drag.moved = true;
  const i = nearestNote(x, y);
  if (i != null) S.drag.b = i;
  if (S.drag.moved) drawEditOverlay();
});
ov.addEventListener("pointerup", () => {
  const d = S.drag; S.drag = null;
  if (!d) return;
  if (!d.moved) { if (d.hit) { S.selected = d.hit.id; renderPassages(); drawEditOverlay(); } return; }
  if (d.a == null || d.b == null) return drawEditOverlay();
  const a = Math.min(d.a, d.b), b = Math.max(d.a, d.b);
  if (b - a < 1) return drawEditOverlay();
  const n = S.passages.length + 1;
  const p = { id: Math.random().toString(36).slice(2, 9), name: `Passage ${n}`, a, b, lyrics: "", override: null };
  S.passages.push(p);
  S.passages.sort((x, y) => x.a - y.a);
  S.selected = p.id;
  save(); renderPassages(); drawEditOverlay();
});

function bands(a, b) {
  // one rectangle per line of music the passage spans
  const groups = new Map();
  for (let i = a; i <= b; i++) {
    const p = S.pos.get(i); if (!p) continue;
    const g = groups.get(p.sys) || { x0: Infinity, x1: -Infinity, top: p.top, bottom: p.bottom };
    g.x0 = Math.min(g.x0, p.x); g.x1 = Math.max(g.x1, p.x);
    groups.set(p.sys, g);
  }
  return [...groups.values()].map((g) => ({ x: g.x0 - 14, y: g.top - 38, w: g.x1 - g.x0 + 30, h: g.bottom - g.top + 56 }));
}
function passageAt(x, y) {
  return S.passages.find((p) => bands(p.a, p.b).some((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h));
}
const colorOf = (p) => COLORS[S.passages.indexOf(p) % COLORS.length];
function drawEditOverlay() {
  if (S.mode !== "edit") return;
  let html = "";
  for (const p of S.passages) {
    const c = colorOf(p), sel = p.id === S.selected;
    bands(p.a, p.b).forEach((r, k) => {
      html += `<div class="pband${sel ? " sel" : ""}" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px;--c:${c}">${k === 0 ? `<span>${esc(p.name)}</span>` : ""}</div>`;
    });
  }
  if (S.drag?.moved && S.drag.a != null) {
    const a = Math.min(S.drag.a, S.drag.b), b = Math.max(S.drag.a, S.drag.b);
    bands(a, b).forEach((r) => { html += `<div class="pband drag" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px"></div>`; });
  }
  ov.innerHTML = html;
}

// ---------------------------------------------------------------- passages panel
const selectedPassage = () => S.passages.find((p) => p.id === S.selected);
const barNo = (i) => S.score.measureStarts[S.evs[i]?.mi]?.number ?? (S.evs[i]?.mi ?? 0) + 1;
function vowelPreview(p) {
  const syl = passageSyllables(S.evs, p);
  if (!syl.some((x) => x.text)) return "";
  const runs = [];
  for (const s of syl) { const v = s.vowel || "·"; if (runs.length && runs.at(-1).v === v && !s.start) runs.at(-1).n++; else runs.push({ v, n: 1 }); }
  return runs.map((r) => (r.n > 1 ? `${r.v}×${r.n}` : r.v)).join(" ");
}
function scoreLyrics(p) {
  return S.evs.slice(p.a, p.b + 1).filter((n) => n.lyric).map((n) => n.lyric.text + (["begin", "middle"].includes(n.lyric.syllabic) ? "-" : "")).join(" ").replace(/- /g, "-");
}
function renderPassages() {
  $("passCount").textContent = S.passages.length || "";
  $("btnPracticeAll").disabled = !S.passages.length;
  $("btnVideo").disabled = !S.passages.length;
  $("passHint").hidden = S.passages.length > 0;
  if (S.mode === "edit") $("stepSub").textContent = `${S.passages.length} passage(s) · the red letters only appear while practising`;
  $("passList").innerHTML = S.passages.map((p) => {
    const sel = p.id === S.selected, fromScore = scoreLyrics(p), prev = vowelPreview(p);
    return `<li class="pcard${sel ? " sel" : ""}" data-id="${p.id}" style="--c:${colorOf(p)}">
      <div class="phead"><i class="dot"></i><input class="pname" value="${esc(p.name)}" />
        <button class="ghost pplay" title="Practise this passage, with feedback (Practice tab)">🎯</button>
        <button class="ghost pgear${p.override ? " on" : ""}" title="Own settings for this passage">⚙</button>
        <button class="ghost pdel" title="Delete">×</button></div>
      <div class="muted small">bars ${barNo(p.a)}–${barNo(p.b)} · ${p.b - p.a + 1} notes</div>
      <label class="small">Lyrics <input class="text plyrics" value="${esc(p.lyrics || "")}" placeholder="${esc(fromScore ? "from the score: " + fromScore : "optional, e.g. glo*12 ri a")}" /></label>
      ${prev ? `<div class="vprev" title="Vowel per note">${esc(prev)}</div>` : `<div class="muted small">No lyrics: only VOCALIZE (A or O). <span class="hint">Type syllables; <b>glo*12</b> holds “glo” over 12 notes, <b>_</b> holds one more note.</span></div>`}
      ${p.override ? `<div class="settings own" data-own="${p.id}"></div>` : ""}
    </li>`;
  }).join("");
  for (const p of S.passages) if (p.override) {
    const box = document.querySelector(`[data-own="${p.id}"]`);
    if (box) renderSettings(box, p.override, () => { save(); refreshPlanIfPracticing(); }, false, p);
  }
}
$("passList").addEventListener("click", async (e) => {
  const li = e.target.closest(".pcard"); if (!li) return;
  const p = S.passages.find((x) => x.id === li.dataset.id);
  if (e.target.closest(".pdel")) {
    if (!confirm(`Delete “${p.name}”?`)) return;
    S.passages = S.passages.filter((x) => x !== p); if (S.selected === p.id) S.selected = null;
    save(); renderPassages(); drawEditOverlay(); return;
  }
  if (e.target.closest(".pgear")) {
    p.override = p.override ? null : { ...settingsFor({}, S.settings) };
    save(); renderPassages(); refreshPlanIfPracticing(); return;
  }
  if (e.target.closest(".pplay")) { location.href = `session.html?score=${S.id}&passage=${p.id}`; return; }
  if (e.target.closest("input, select, label, .settings")) return;
  S.selected = p.id; renderPassages();
  if (S.mode === "edit") { drawEditOverlay(); scrollToPassage(p); }
  else { buildPlanFor(p.id); showStep(S.plan.steps[0], true); }
});
$("passList").addEventListener("input", (e) => {
  const li = e.target.closest(".pcard"); if (!li) return;
  const p = S.passages.find((x) => x.id === li.dataset.id);
  if (e.target.classList.contains("pname")) { p.name = e.target.value; save(); drawEditOverlay(); }
  if (e.target.classList.contains("plyrics")) {
    p.lyrics = e.target.value; save();
    const prev = vowelPreview(p);
    const box = li.querySelector(".vprev");
    if (box && prev) box.textContent = prev; else { clearTimeout(li._t); li._t = setTimeout(renderPassages, 900); }
  }
});
function scrollToPassage(p) {
  const r = bands(p.a, p.b)[0]; if (!r) return;
  $("scoreWrap").scrollTo({ top: Math.max(0, paperOffset() + r.y - 120), behavior: "smooth" });
}

// ---------------------------------------------------------------- settings controls
function renderSettings(box, st, onChange, isGlobal, passage) {
  const lyr = passage ? passageSyllables(S.evs, passage).some((x) => x.text) : true;
  box.innerHTML = `
    <div class="srow"><span class="slabel">Tempo</span>${TEMPOS.map((t) => `<label class="chip-check"><input type="checkbox" data-tempo="${t}" ${st.tempos?.includes(t) ? "checked" : ""}/>${t === 1 ? "normal" : Math.round(t * 100) + "%"}</label>`).join("")}</div>
    <div class="srow"><label class="chip-check wide"><input type="checkbox" data-k="vocalize" ${st.vocalize ? "checked" : ""}/>VOCALIZE (A or O)</label>
      <span class="seg mini-seg">${["A", "O"].map((v) => `<button data-vv="${v}" class="${st.vocalizeVowel === v ? "on" : ""}" title="Letter shown in red">${v}</button>`).join("")}</span></div>
    <div class="srow"><label class="chip-check wide ${lyr ? "" : "dis"}"><input type="checkbox" data-k="vowels" ${st.vowels ? "checked" : ""} ${lyr ? "" : "disabled"}/>Just the vowels</label>
      <label class="chip-check wide ${lyr ? "" : "dis"}"><input type="checkbox" data-k="lyrics" ${st.lyrics ? "checked" : ""} ${lyr ? "" : "disabled"}/>Full lyrics</label></div>
    ${isGlobal ? `<div class="muted small">Vowels and lyrics only apply to passages that have lyrics.</div>` : lyr ? "" : `<div class="muted small">Add lyrics to this passage to practise its vowels and words.</div>`}
    <div class="srow"><span class="slabel" title="The slowest tempo once, then one more time for each faster tempo">Repeats: 1×, 2×, 3×… up to</span><select data-k="reps">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${+st.reps === n ? "selected" : ""}>${n}×</option>`).join("")}</select>
      <label class="chip-check"><input type="checkbox" data-k="countIn" ${st.countIn ? "checked" : ""}/>Count-in</label></div>
    <div class="srow">      <label class="chip-check"><input type="checkbox" data-k="guide" ${st.guide ? "checked" : ""}/>Melody (choir) <span class="muted">· off = a click per note</span></label></div>
    <div class="svar">
      <div class="slabel">Learning variations <span class="muted">· first, before the legato tempos</span></div>
      <div class="srow">${VARIATIONS.map(([k, name]) => `<label class="chip-check"><input type="checkbox" data-k="${k}" ${st[k] ? "checked" : ""}/>${name}</label>`).join("")}</div>
      <div class="srow"><span class="small muted">at</span><select data-k="varTempo">${[0.5, 0.75, 0.9].map((t) => `<option value="${t}" ${+st.varTempo === t ? "selected" : ""}>${Math.round(t * 100)}%</option>`).join("")}</select>
        <span class="small muted">tempo,</span><select data-k="varReps">${[1, 2, 3, 4].map((n) => `<option value="${n}" ${+st.varReps === n ? "selected" : ""}>${n}×</option>`).join("")}</select><span class="small muted">each</span></div>
    </div>`;
  box.onchange = (e) => {
    const t = e.target;
    if (t.dataset.tempo) {
      const v = +t.dataset.tempo;
      st.tempos = t.checked ? [...new Set([...(st.tempos || []), v])].sort((a, b) => a - b) : (st.tempos || []).filter((x) => x !== v);
    } else if (["reps", "varReps", "varTempo"].includes(t.dataset.k)) st[t.dataset.k] = +t.value;
    else if (t.dataset.k) st[t.dataset.k] = t.checked;
    onChange();
  };
  box.onclick = (e) => {
    const v = e.target.dataset.vv; if (!v) return;
    st.vocalizeVowel = v;
    box.querySelectorAll("[data-vv]").forEach((b) => b.classList.toggle("on", b.dataset.vv === v));
    onChange();
  };
}

// ---------------------------------------------------------------- practice
function buildPlanFor(scope) {
  const list = scope === "all" ? S.passages : S.passages.filter((p) => p.id === scope);
  S.plan = buildPlan(S.score, { voicePart: S.voicePart, pianoParts: [], passages: list, global: S.settings, tempoScale: +$("tempo").value / 100 });
  S.plan.scope = scope;
  $("stepStrip").innerHTML = S.plan.steps.map((s, k) => `<li data-k="${k}" style="--c:${colorOf(S.passages.find((p) => p.id === s.passageId))}">
    <b>${k + 1}</b> ${esc(s.passageName)}<br><span>${esc(s.label)}</span></li>`).join("");
}
function refreshPlanIfPracticing() {
  if (S.mode !== "practice" || player.playing) return;
  buildPlanFor(S.plan?.scope || "all");
  showStep(S.plan.steps[0], true);
}
async function practice(scope) {
  if (S.mode !== "practice") { S.plan = { scope }; await setMode("practice"); }
  buildPlanFor(scope);
  if (!S.plan.steps.length) return;
  $("btnPlay").textContent = "Loading…";
  try { await player.start(S.plan, 0); } catch (e) { alert("Couldn't start the sound: " + e.message); }
  updateTransport();
}
$("btnPracticeAll").onclick = () => { location.href = `session.html?score=${S.id}`; };
$("btnPlay").onclick = () => (player.playing ? (player.stop(), updateTransport()) : practice(S.plan?.scope || "all"));
$("btnStop").onclick = () => { player.stop(); updateTransport(); };
$("stepStrip").addEventListener("click", async (e) => {
  const li = e.target.closest("li"); if (!li) return;
  const step = S.plan.steps[+li.dataset.k];
  await showStep(step, true);
  try { await player.start(S.plan, Math.max(0, step.t0 - 0.2)); } catch {}
  updateTransport();
});
player.onEnd = () => updateTransport();
function updateTransport() {
  $("btnPlay").disabled = !S.passages.length;
  $("btnStop").disabled = !player.playing;
  $("btnPlay").textContent = player.playing ? "❚❚ Pause" : "▶ Listen";
}
$("tempo").oninput = () => { $("tempoVal").textContent = $("tempo").value + "%"; };
$("tempo").onchange = () => refreshPlanIfPracticing();

let shown = null;
async function showStep(step, force = false) {
  if (!step) return;
  const p = S.passages.find((x) => x.id === step.passageId);
  if (!p) return;
  const from = S.evs[p.a].mi, to = S.evs[p.b].mi;  // bar positions (0 = first bar), not printed numbers
  if (force || !shown || shown.passageId !== step.passageId) {
    shown = step;
    await render({ from, to });
  }
  shown = step;
  const k = S.plan.steps.indexOf(step);
  $("stepLabel").innerHTML = `<span class="pdot" style="background:${colorOf(p)}"></span>${esc(step.passageName)}: <b>${esc(step.label)}</b>`;
  $("stepSub").textContent = `Step ${k + 1} of ${S.plan.steps.length}`;
  $("stepExplain").textContent = step.explain || "";
  $("stepExplain").hidden = !step.explain;
  document.querySelectorAll("#stepStrip li").forEach((li) => li.classList.toggle("now", +li.dataset.k === k));
  document.querySelector(`#stepStrip li[data-k="${k}"]`)?.scrollIntoView({ block: "nearest", inline: "center" });
  // faint labels where the vowel (or syllable) changes; one bright marker follows the note being sung
  let html = "", prev = null;
  step.items.forEach((it) => {
    const pos = S.pos.get(it.i);
    const changed = it.text && (it.text !== prev || (!it.red && it.syl));
    if (it.text) prev = it.text;
    if (!pos || !changed) return;
    html += `<span class="vw ${it.red ? "red" : "lyr"}" data-i="${it.i}" style="left:${pos.x}px;top:${pos.top - 12}px">${esc(it.text)}</span>`;
  });
  // backward chaining: a line where this chunk starts
  const cf = step.chainFrom != null && S.pos.get(step.chainFrom);
  if (cf) html += `<span class="chainfrom" style="left:${cf.x - 14}px;top:${cf.top - 34}px;height:${cf.bottom - cf.top + 60}px"><b>start</b></span>`;
  // articulation marks under the notes: > accent, · staccato
  for (const it of step.items) {
    const pos = S.pos.get(it.i);
    if (pos && (it.accent || it.stacc)) html += `<span class="artic" style="left:${pos.x}px;top:${pos.bottom + 8}px">${it.accent ? "&gt;" : "•"}</span>`;
  }
  ov.innerHTML = html + `<span class="vnow" id="vnow" hidden></span>`;
  S.nowJ = -2;
  S.lineSys = null;
  if (force) $("scoreWrap").scrollTo({ top: 0 });
}

// real-time: the vowel of the note being sung lights up
function frame() {
  requestAnimationFrame(frame);
  if (S.mode !== "practice" || !S.plan || !player.playing) return;
  const t = player.time;
  const steps = S.plan.steps;
  let step = steps.find((s) => t < s.t1 + 0.6) || steps.at(-1);
  if (step !== shown) showStep(step);
  const cin = step.clicks.filter((c) => c.time <= t && t < step.play).at(-1);
  $("countIn").hidden = !cin;
  if (cin) $("countIn").textContent = cin.n;
  let now = -1;
  step.items.forEach((it, j) => { if (t >= it.start && t < it.end) now = j; });
  // the big vowel at the top (vowel modes): the one being sung, or the next one, faded, just before it starts
  const nowIt = step.items[now];
  const next = now < 0 && step.mode !== "lyrics" ? step.items.find((it) => it.start > t && it.start - t < 1.2) : null;
  const big = nowIt?.red ? nowIt.text : next?.text || "";
  const bv = $("bigVowel");
  if (bv.textContent !== big || bv.classList.contains("soon") !== !nowIt) {
    bv.textContent = big; bv.hidden = !big; bv.classList.toggle("soon", !nowIt);
  }
  if (now === S.nowJ) return;
  S.nowJ = now;
  const el = $("vnow"); if (!el) return;
  const it = step.items[now], pos = it && S.pos.get(it.i);
  if (!pos || !it.text) { el.hidden = true; return; }
  ov.querySelectorAll(".vw.hide").forEach((x) => x.classList.remove("hide"));
  ov.querySelector(`.vw[data-i="${it.i}"]`)?.classList.add("hide");
  el.hidden = false;
  el.className = "vnow " + (it.red ? "red" : "lyr");
  el.textContent = it.text;
  el.style.left = pos.x + "px"; el.style.top = (pos.top - 14) + "px";
  followLine(pos);
}

const paperOffset = () => $("paper").getBoundingClientRect().top - $("scoreWrap").getBoundingClientRect().top + $("scoreWrap").scrollTop;

// keep the line being sung in view (scroll once per line, a little ahead)
function followLine(pos) {
  const wrap = $("scoreWrap"), paperTop = paperOffset();
  const y = paperTop + pos.top - 90, view = wrap.scrollTop, h = wrap.clientHeight;
  if (S.lineSys === pos.sys && y > view && paperTop + pos.bottom + 220 < view + h) return;
  S.lineSys = pos.sys;
  if (y < view || paperTop + pos.bottom + 220 > view + h) wrap.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
}
requestAnimationFrame(frame);

// ---------------------------------------------------------------- video
async function excerptImage(p) {
  // render the passage's bars on their own, as a picture, and find its notes on it.
  // Only the vocal line is drawn, so try a few line widths and keep the one that fills the video frame best.
  const AREA = [1840, 780];
  const xmlText = await voiceXml();
  let best = null;
  for (const w of [800, 1100, 1500, 2000, 2700]) {
    const host = document.createElement("div");
    Object.assign(host.style, { position: "fixed", left: "-10000px", top: "0", width: w + "px", background: "#fff" });
    document.body.appendChild(host);
    const inner = document.createElement("div"); host.appendChild(inner);
    const o = new OSMD.OpenSheetMusicDisplay(inner, { backend: "svg", autoResize: false, drawTitle: false, drawPartNames: false, drawLyrics: true,
    });
    await o.load(xmlText);
    drawBars(o, S.evs[p.a].mi, S.evs[p.b].mi);
    o.zoom = 1.6; o.render();
    const r = inner.querySelector("svg").getBoundingClientRect();
    const fit = Math.min(AREA[0] / r.width, AREA[1] / r.height);
    if (!best || fit > best.fit) { best?.host.remove(); best = { fit, host, inner, o }; } else host.remove();
  }
  const { host, inner, o } = best;
  const pos = computePositions(o, host);
  const svg = inner.querySelector("svg");
  const W = Math.ceil(svg.getBoundingClientRect().width), H = Math.ceil(svg.getBoundingClientRect().height);
  const xml = new XMLSerializer().serializeToString(svg);
  const img = new Image();
  await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml); });
  const c = document.createElement("canvas"); c.width = W * 2; c.height = H * 2;
  const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.scale(2, 2); g.drawImage(img, 0, 0, W, H);
  const blob = await new Promise((r) => c.toBlob(r, "image/png"));
  host.remove();
  const notes = {};
  for (let i = p.a; i <= p.b; i++) { const q = pos.get(i); if (q) notes[i] = [q.x * 2, q.top * 2, q.bottom * 2]; }
  return { blob, notes, size: [W * 2, H * 2] };
}

function setVid(f, text) {
  $("vidProgress").hidden = f == null; if (f != null) $("vidProgress").value = f;
  $("vidStatus").textContent = text || "";
}
$("btnVideo").onclick = async () => {
  const which = document.querySelector('input[name="vidWhich"]:checked').value;
  const scope = which === "all" ? "all" : S.selected;
  if (!scope) return alert("Select a passage first (click its card).");
  const list = scope === "all" ? S.passages : S.passages.filter((p) => p.id === scope);
  // the video only ever has the vocal line (choir) and the count-in: never the piano
  const vocalOnly = { piano: false, guide: true };
  const vlist = list.map((p) => ({ ...p, override: p.override ? { ...p.override, ...vocalOnly } : null }));
  const plan = buildPlan(S.score, { voicePart: S.voicePart, pianoParts: [], passages: vlist,
    global: { ...S.settings, ...vocalOnly }, tempoScale: +$("tempo").value / 100 });
  if (!plan.steps.length) return;
  $("btnVideo").disabled = true;
  try {
    player.stop(); updateTransport();
    setVid(0.02, "Drawing the passages…");
    const fd = new FormData(), pics = {};
    for (const p of list) {
      const ex = await excerptImage(p);
      pics[p.id] = { notes: ex.notes, size: ex.size, name: p.name };
      fd.append("images", ex.blob, `${p.id}.png`);
    }
    setVid(0.1, "Recording the practice (melody and count-ins)…");
    const ab = await renderPlan(plan, (f, t) => setVid(0.1 + f * 0.3, t));
    fd.append("audio", toWav(ab), "practice.wav");
    fd.append("plan", JSON.stringify({ steps: plan.steps.map((s) => ({ ...s })), total: plan.total, passages: pics }));
    fd.append("which", scope === "all" ? "all" : scope);
    setVid(0.42, "Making the video…");
    const { task } = await api(`api/scores/${S.id}/coloratura/video`, "POST", fd);
    for (;;) {
      await new Promise((r) => setTimeout(r, 900));
      const t = await api(`api/tasks/${task}`);
      setVid(0.42 + 0.58 * t.progress, t.log.at(-1) || "Working…");
      if (t.status === "error") throw new Error(t.error);
      if (t.status === "done") break;
    }
    setVid(null, "✓ Practice video ready.");
    S.meta = await api(`api/scores/${S.id}`);
    showVideo();
  } catch (e) { setVid(null, ""); alert("Couldn't make the video: " + e.message); }
  finally { $("btnVideo").disabled = !S.passages.length; }
};

let yt = null;
async function showVideo() {
  const v = S.meta?.coloraturaVideo;
  $("vidPreview").hidden = !v;
  if (!v) return;
  const src = `api/scores/${S.id}/coloratura/video?v=${Math.round(v.created)}`;
  if (!$("vidPlayer").src.endsWith(src)) $("vidPlayer").src = src;
  $("vidDownload").href = src;
  $("vidDownload").download = `${S.meta.title} - coloratura practice.mp4`.replace(/[\\/:*?"<>|]+/g, "");
  $("vidInfo").textContent = `${v.label} · ${Math.floor(v.seconds / 60)}:${String(Math.round(v.seconds % 60)).padStart(2, "0")} · ${(v.bytes / 1e6).toFixed(0)} MB`;
  if ($("ytTitle").dataset.auto === "1") $("ytTitle").value = `${S.meta.title}${S.meta.composer ? " – " + S.meta.composer.split(" ").slice(-1)[0] : ""} | Coloratura practice (slow to tempo, vowels)`;
  try { yt = await api("api/youtube/status"); } catch { yt = null; }
  $("ytState").innerHTML = !yt ? "" : yt.connected ? `Connected to YouTube${yt.channel ? ` as <b>${esc(yt.channel)}</b>` : ""}.` : `Connect YouTube in the <a href="index.html">Pianist tab</a> (section 5) to upload.`;
  $("btnUpload").disabled = !yt?.connected;
  $("ytUploaded").innerHTML = v.youtube ? `✓ On YouTube (${esc(v.youtube.privacy)}): <a href="${esc(v.youtube.url)}" target="_blank">${esc(v.youtube.url)}</a>` : "";
}
$("ytTitle").addEventListener("input", () => ($("ytTitle").dataset.auto = "0"));
$("btnUpload").onclick = async () => {
  const title = $("ytTitle").value.trim(), privacy = $("ytPrivacy").value;
  if (!confirm(`Upload “${title}” to your YouTube channel${yt?.channel ? ` (${yt.channel})` : ""} as ${privacy.toUpperCase()}?`)) return;
  $("btnUpload").disabled = true;
  try {
    const description = `Coloratura practice for “${S.meta.title}”${S.meta.composer ? " by " + S.meta.composer : ""}: each passage slow and then up to tempo, ` +
      `vocalized and on its vowels, with the vowels in red over the notes.\n\nMade with Score Pianist.`;
    const { task } = await api(`api/scores/${S.id}/youtube`, "POST", { title, privacy, description, file: "coloratura" });
    for (;;) {
      await new Promise((r) => setTimeout(r, 900));
      const t = await api(`api/tasks/${task}`);
      setVid(t.progress, `Uploading… ${Math.round(t.progress * 100)}%`);
      if (t.status === "error") throw new Error(t.error);
      if (t.status === "done") break;
    }
    setVid(null, "✓ Uploaded.");
    S.meta = await api(`api/scores/${S.id}`);
    showVideo();
  } catch (e) { setVid(null, ""); alert("Upload failed: " + e.message); }
  finally { $("btnUpload").disabled = !yt?.connected; }
};

window.addEventListener("resize", () => { if (!S.osmd) return; computePositions(); S.mode === "edit" ? drawEditOverlay() : shown && showStep(shown); });
loadLibrary();
Object.assign(window, { colo: { S, player }, __excerpt: (p) => excerptImage(p) });
