// Practice tab: sing your coloratura passages with pitch & rhythm feedback, adaptive tempo, a score per session,
// and the notes you miss most (and the false notes you keep repeating).
import { DEFAULT_SETTINGS, settingsFor, buildPlan, PracticePlayer } from "./practice.js";
import { PITCH, Listener, judgeStep, addToStats, troubleNotes, foldCents, pcName, noteName, wrongName } from "./scoring.js";
import { api, loadScore, ScoreView } from "./scoreview.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const pct = (x) => (x == null ? "–" : `${Math.round(x * 100)}%`);
const PASS = { pitch: 0.75, rhythm: 0.75, heard: 0.7 };
const passed = (j) => j.pitch >= PASS.pitch && (j.rhythm == null || j.rhythm >= PASS.rhythm) && j.heard >= PASS.heard;

const S = { sc: null, settings: null, passages: [], log: { sessions: [], levels: {} }, running: false, stopReq: false, step: null, nowJ: -2 };
const view = new ScoreView($("paper"), $("osmd"));
const player = new PracticePlayer();
const listener = new Listener();
const ov = $("overlay");

// ---------------------------------------------------------------- loading
async function loadLibrary() {
  const list = await api("api/scores").catch(() => []);
  const withPassages = list.filter((m) => m.coloratura?.passages?.length);
  $("scoreSelect").innerHTML = `<option value="">Choose a score…</option>` +
    withPassages.map((m) => `<option value="${m.id}">${esc(m.title)} · ${m.coloratura.passages.length} passage(s)</option>`).join("");
  const q = new URLSearchParams(location.search);
  let want = q.get("score");
  if (!want) try { want = JSON.parse(localStorage.getItem("sp.coloLast")); } catch {}
  if (want && withPassages.some((m) => m.id === want)) { $("scoreSelect").value = want; await openScore(want, q.get("passage")); }
}
$("scoreSelect").onchange = () => $("scoreSelect").value && openScore($("scoreSelect").value);

async function openScore(id, onlyPassage = null) {
  if (S.running) return;
  S.sc = await loadScore(id);
  const c = S.sc.meta.coloratura || {};
  S.settings = { ...DEFAULT_SETTINGS, ...(c.settings || {}) };
  if (!S.settings.repsV2 && (!S.settings.reps || S.settings.reps === 1)) S.settings.reps = 3;
  S.passages = (c.passages || []).map((p) => ({ ...p, on: !onlyPassage || p.id === onlyPassage }));
  S.log = await api(`api/scores/${id}/practice`).catch(() => ({ sessions: [], levels: {} }));
  $("pieceTitle").textContent = S.sc.meta.title + (S.sc.meta.composer ? ` · ${S.sc.meta.composer}` : "");
  renderPassages(); renderHistory();
  $("btnStart").disabled = !S.passages.length;
  const first = S.passages.find((p) => p.on) || S.passages[0];
  if (first) await showPassage(first);
  setBar("Ready", "Tick the passages to practise, then ▶ Start session.");
}

const midiOf = (i) => S.sc.evs[i].midi;
const barsOf = (p) => [S.sc.evs[p.a].mi, S.sc.evs[p.b].mi];
async function showPassage(p) {
  $("empty").hidden = true;
  await view.show(S.sc, ...barsOf(p));
  ov.innerHTML = "";
}

// ---------------------------------------------------------------- side panel
function lastResult(pid) {
  for (let k = S.log.sessions.length - 1; k >= 0; k--) { const r = S.log.sessions[k].passages?.[pid]; if (r && r.pitch != null) return r; }
  return null;
}
function renderPassages() {
  $("passList").innerHTML = S.passages.map((p) => {
    const lv = S.log.levels[p.id], last = lastResult(p.id);
    const tr = troubleNotes(S.log.sessions, p.id, midiOf);
    return `<li class="pcard sess-card" data-id="${p.id}">
      <label class="check"><input type="checkbox" ${p.on ? "checked" : ""} data-on /> <b>${esc(p.name)}</b></label>
      <div class="muted small">${lv ? `best tempo passed: <b>${Math.round(lv * 100)}%</b>` : "not practised yet"}${last ? ` · last: pitch ${pct(last.pitch)}, rhythm ${pct(last.rhythm)}` : ""}</div>
      ${tr.length ? `<button class="ghost small trouble-btn" data-trouble>⚠ ${tr.length} trouble note${tr.length > 1 ? "s" : ""}</button>` : ""}
    </li>`;
  }).join("") || `<li class="muted small">This score has no passages yet: mark some in the <a href="coloratura.html">Coloratura</a> tab.</li>`;
}
$("passList").addEventListener("change", (e) => {
  const li = e.target.closest(".pcard"); if (!li || !e.target.matches("[data-on]")) return;
  S.passages.find((p) => p.id === li.dataset.id).on = e.target.checked;
  $("btnStart").disabled = !S.passages.some((p) => p.on);
});
$("passList").addEventListener("click", async (e) => {
  const li = e.target.closest(".pcard"); if (!li || S.running || e.target.closest("input, label")) return;
  const p = S.passages.find((x) => x.id === li.dataset.id);
  await showPassage(p);
  if (e.target.closest("[data-trouble]")) showTrouble(p);
  else setBar(p.name, "Tick it and ▶ Start session to practise it.");
});

function renderHistory() {
  const ss = S.log.sessions.slice(-12).reverse();
  $("histList").innerHTML = ss.length ? ss.map((s) => {
    const ps = Object.values(s.passages || {});
    const avg = (k) => { const v = ps.map((p) => p[k]).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    const d = new Date(s.date);
    return `<li><b>${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</b>
      <span class="muted small">${ps.length} passage${ps.length > 1 ? "s" : ""} · ${s.noMic ? "practised without the mic" : `pitch ${pct(avg("pitch"))} · rhythm ${pct(avg("rhythm"))}`}</span></li>`;
  }).join("") : `<li class="muted small">No sessions yet.</li>`;
}

// ---------------------------------------------------------------- the bar above the score
function setBar(label, sub = "", explain = "") {
  $("stepLabel").innerHTML = label;
  $("stepSub").textContent = sub;
  $("stepExplain").textContent = explain; $("stepExplain").hidden = !explain;
}
function showResult(j) {
  const chips = [`<span class="chip ${j.pitch >= PASS.pitch ? "ok" : "bad"}">Pitch ${pct(j.pitch)}</span>`];
  if (j.rhythm != null) chips.push(`<span class="chip ${j.rhythm >= PASS.rhythm ? "ok" : "bad"}">Rhythm ${pct(j.rhythm)}</span>`);
  if (j.rushing) chips.push(`<span class="chip warn">${j.rushing}</span>`);
  if (j.heard < PASS.heard) chips.push(`<span class="chip warn">heard only ${pct(j.heard)} of the notes: closer to the mic?</span>`);
  chips.push(passed(j) ? `<span class="chip pass">✓ passed</span>` : `<span class="chip">not yet</span>`);
  $("stepResult").innerHTML = chips.join("");
  $("stepResult").hidden = false;
}

// ---------------------------------------------------------------- drawing a step on the score
function drawStep(step) {
  let html = "", prev = null;
  for (const it of step.items) {
    const pos = view.pos.get(it.i);
    const changed = it.text && (it.text !== prev || (!it.red && it.syl));
    if (it.text) prev = it.text;
    if (pos && changed) html += `<span class="vw ${it.red ? "red" : "lyr"}" data-i="${it.i}" style="left:${pos.x}px;top:${pos.top - 12}px">${esc(it.text)}</span>`;
    if (pos && (it.accent || it.stacc)) html += `<span class="artic" style="left:${pos.x}px;top:${pos.bottom + 8}px">${it.accent ? "&gt;" : "•"}</span>`;
  }
  const cf = step.chainFrom != null && view.pos.get(step.chainFrom);
  if (cf) html += `<span class="chainfrom" style="left:${cf.x - 14}px;top:${cf.top - 34}px;height:${cf.bottom - cf.top + 60}px"><b>start</b></span>`;
  ov.innerHTML = html + `<span class="vnow" id="vnow" hidden></span>`;
  S.nowJ = -2;
}
/** colour every note by how it went; wrong notes show what was sung; early/late marks */
function drawJudged(j) {
  let html = "";
  for (const r of j.notes) {
    const pos = view.pos.get(r.i); if (!pos) continue;
    html += `<span class="jdot ${r.status}" style="left:${pos.x}px;top:${pos.bottom + 30}px" title="${r.dev != null ? (r.dev > 0 ? "+" : "") + r.dev + "¢" : "not heard"}"></span>`;
    if (r.sung != null) html += `<span class="jsung" style="left:${pos.x}px;top:${pos.bottom + 44}px">${wrongName(r.sung, r.target)}</span>`;
    if (r.timing && r.timing !== "on") html += `<span class="jtime" style="left:${pos.x}px;top:${pos.top - 40}px">${r.timing === "early" ? "◂" : "▸"}</span>`;
  }
  ov.insertAdjacentHTML("beforeend", html);
}
function showTrouble(p) {
  const tr = troubleNotes(S.log.sessions, p.id, midiOf);
  let html = "";
  for (const t of tr) {
    const pos = view.pos.get(t.i); if (!pos) continue;
    html += `<span class="tring" style="left:${pos.x}px;top:${pos.head}px" title="${esc(t.notes.join(", "))}"></span>`;
  }
  ov.innerHTML = html;
  const lines = tr.slice(0, 6).map((t) => `bar ${S.sc.score.measureStarts[S.sc.evs[t.i].mi]?.number ?? ""}, ${noteName(t.target)}: missed ${pct(t.miss)} of ${t.tries} tries${t.notes.length ? " · " + t.notes.join(", ") : ""}`);
  setBar(`⚠ ${esc(p.name)}: the notes you miss most`, "", lines.map((l) => "• " + l).join("\n") || "Nothing stands out yet.");
}

// ---------------------------------------------------------------- live: vowel, count-in, pitch needle
function frame() {
  requestAnimationFrame(frame);
  const step = S.step;
  if (!step || !player.playing) { $("countIn").hidden = true; return; }
  const t = player.heard;
  const cin = step.clicks.filter((c) => c.time <= t && t < step.play).at(-1);
  $("countIn").hidden = !cin; if (cin) $("countIn").textContent = cin.n;
  let now = -1;
  step.items.forEach((it, j) => { if (t >= it.start && t < it.end) now = j; });
  const it = step.items[now];
  // big vowel and the red one over the note
  const nxt = now < 0 && step.mode !== "lyrics" ? step.items.find((x) => x.start > t && x.start - t < 1.2) : null;
  const big = it?.red ? it.text : nxt?.text || "";
  const bv = $("bigVowel");
  if (bv.textContent !== big || bv.classList.contains("soon") !== !it) { bv.textContent = big; bv.hidden = !big; bv.classList.toggle("soon", !it); }
  if (now !== S.nowJ) {
    S.nowJ = now;
    const el = $("vnow"), pos = it && view.pos.get(it.i);
    if (el) {
      if (!pos || !it.text) el.hidden = true;
      else { el.hidden = false; el.className = "vnow " + (it.red ? "red" : "lyr"); el.textContent = it.text; el.style.left = pos.x + "px"; el.style.top = pos.top - 14 + "px"; }
    }
    if (pos) follow(pos);
  }
  // pitch needle: how far the voice is from the note being sung (or the next one)
  const target = it ? midiOf(it.i) : nxt ? midiOf(nxt.i) : null;
  const f = listener.last;
  const dot = $("needleDot");
  if (target != null && f && f.clarity > 0.75 && f.db > -52) {
    const c = foldCents(f.freq, target);
    const cc = Math.max(-100, Math.min(100, c));
    dot.style.left = 50 + cc / 2 + "%";
    dot.className = Math.abs(c) <= PITCH.good ? "good" : Math.abs(c) <= PITCH.ok ? "off" : "wrong";
    $("needleTxt").textContent = Math.abs(c) <= PITCH.ok ? `${c > 0 ? "+" : ""}${Math.round(c)}¢` : `${wrongName(target + Math.round(c / 100), target)} (not ${pcName(target)})`;
  } else { dot.className = "idle"; $("needleTxt").textContent = target != null ? noteName(target) : "—"; }
}
requestAnimationFrame(frame);
function follow(pos) {
  const wrap = $("scoreWrap");
  const off = $("paper").getBoundingClientRect().top - wrap.getBoundingClientRect().top + wrap.scrollTop;
  const y = off + pos.top - 90;
  if (y < wrap.scrollTop || off + pos.bottom + 160 > wrap.scrollTop + wrap.clientHeight) wrap.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
}

// ---------------------------------------------------------------- the session
/** one step of a passage's plan as a stand-alone plan starting at 0.3 s */
function subPlan(plan, k, { guide = true } = {}) {
  const st = plan.steps[k], sh = st.t0 - 0.3;
  const step = { ...st, t0: 0.3, t1: st.t1 - sh, play: st.play - sh,
    items: st.items.map((x) => ({ ...x, start: x.start - sh, end: x.end - sh })), clicks: st.clicks.map((c) => ({ ...c, time: c.time - sh })) };
  // without the melody guide, each note gets a click instead
  const events = plan.events.filter((e) => e.s === k)
    .map((e) => (!guide && e.type === "voice" ? { s: k, type: "tick", time: e.time } : e))
    .map((e) => ({ ...e, time: e.time - sh }));
  return { steps: [step], events, total: step.t1 + 0.3 };
}
const isLegato = (st) => st.soundKey.endsWith("|legato");
const baseLabel = (st) => st.label.replace(/ · \d+\/\d+$/, "");

async function runStep(plan, k, label, progress) {
  const st = plan.steps[k];
  const guideMode = $("optGuide").value;
  const seenKey = st.soundKey + "|" + baseLabel(st);
  const guide = guideMode === "always" || (guideMode === "first" && !S.seen.has(seenKey));
  S.seen.add(seenKey);
  const sp = subPlan(plan, k, { guide });
  S.step = sp.steps[0];
  setBar(`<span class="pdot"></span>${esc(st.passageName)}: <b>${esc(label)}</b>`, progress, st.explain);
  $("stepResult").hidden = true;
  drawStep(S.step);
  if (useMic()) listener.record(() => player.heard);
  const finished = await player.playToEnd(sp);
  listener.stopRecording();
  S.step = null;
  $("bigVowel").hidden = true;
  if (!finished || S.stopReq) return null;
  if (!useMic()) {  // just practising along: nothing to judge
    $("stepStrip").insertAdjacentHTML("beforeend", `<li><span>${esc(label)}</span><br>✓ sung</li>`);
    $("stepStrip").lastElementChild.scrollIntoView({ block: "nearest", inline: "end" });
    await wait(700);
    return { noMic: true };
  }
  const j = judgeStep(sp.steps[0].items, listener.frames, midiOf);
  drawJudged(j);
  showResult(j);
  addStrip(label, j);
  await wait(passed(j) ? 1800 : 2800);  // a moment to look at the result
  return j;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function addStrip(label, j) {
  $("stepStrip").insertAdjacentHTML("beforeend", `<li class="${passed(j) ? "ok" : "bad"}"><span>${esc(label)}</span><br><b>${pct(j.pitch)}</b> pitch · <b>${pct(j.rhythm)}</b> rhythm</li>`);
  $("stepStrip").lastElementChild.scrollIntoView({ block: "nearest", inline: "end" });
}

async function practisePassage(p, rec) {
  const st = settingsFor(p, S.settings);
  const plan = buildPlan(S.sc.score, { voicePart: S.sc.voicePart, pianoParts: [], passages: [p], global: { ...st, piano: false }, tempoScale: (S.sc.meta.settings?.tempo ?? 100) / 100 });
  await showPassage(p);
  const stats = {}, results = [];
  const run = async (k, label, prog) => {
    const j = await runStep(plan, k, label, prog);
    if (!j) return null;
    if (j.noMic) { results.push({ label, kind: plan.steps[k].soundKey.split("|").at(-1), tempo: plan.steps[k].tempo }); return j; }
    addToStats(stats, j);
    results.push({ label, kind: plan.steps[k].soundKey.split("|").at(-1), tempo: plan.steps[k].tempo, pitch: j.pitch, rhythm: j.rhythm, passed: passed(j) });
    return j;
  };
  const steps = plan.steps;
  const adaptive = useMic() && $("optAdaptive").checked;  // adapting needs to hear you
  let level = S.log.levels[p.id] || 0, best = 0;
  if (!adaptive) {
    for (let k = 0; k < steps.length && !S.stopReq; k++) {
      const j = await run(k, steps[k].label, `Step ${k + 1} of ${steps.length}`);
      if (j && isLegato(steps[k]) && passed(j)) best = Math.max(best, steps[k].tempo);
    }
  } else {
    // learning variations: in order; once two repeats in a row are right, skip the rest of that variation
    const vars = steps.map((s, k) => k).filter((k) => !isLegato(steps[k]));
    let streak = 0;
    for (let n = 0; n < vars.length && !S.stopReq; n++) {
      const k = vars[n], prevK = vars[n - 1];
      if (prevK != null && steps[prevK].soundKey !== steps[k].soundKey) streak = 0;
      if (streak >= 2 && steps[prevK]?.soundKey === steps[k].soundKey) continue;
      const j = await run(k, steps[k].label, "Learning variations");
      streak = j && passed(j) ? streak + 1 : 0;
    }
    // legato: per sung option, start one tempo below the best passed, up to 3 tries per tempo, stop where it fails
    const modes = [...new Set(steps.filter(isLegato).map((s) => s.mode))];
    for (const mode of modes) {
      const tempos = [...new Set(steps.filter((s) => isLegato(s) && s.mode === mode).map((s) => s.tempo))].sort((a, b) => a - b);
      let start = 0;
      if (level) { const top = tempos.filter((t) => t <= level + 1e-6).length - 1; start = Math.max(0, top - 1); }
      for (let ti = start; ti < tempos.length && !S.stopReq; ti++) {
        const k = steps.findIndex((s) => isLegato(s) && s.mode === mode && s.tempo === tempos[ti]);
        let ok = false;
        for (let a = 1; a <= 3 && !ok && !S.stopReq; a++) {
          const j = await run(k, `${baseLabel(steps[k])}${a > 1 ? ` · try ${a}/3` : ""}`, `Tempo ${ti + 1} of ${tempos.length}`);
          ok = !!j && passed(j);
        }
        if (!ok) break;
        if (mode === modes[0]) best = Math.max(best, tempos[ti]);
      }
    }
  }
  const avg = (key) => { const v = results.map((r) => r[key]).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  rec.passages[p.id] = { name: p.name, pitch: avg("pitch"), rhythm: avg("rhythm"), level: best || null, steps: results, notes: stats, noMic: !useMic() };
  if (best > (S.log.levels[p.id] || 0)) S.log.levels[p.id] = best;
  return rec.passages[p.id];
}

async function startSession() {
  const chosen = S.passages.filter((p) => p.on);
  if (!chosen.length || S.running) return;
  try {
    await player.load();
    if (useMic()) await listener.start({ deviceId: $("micSelect").value || undefined, headphones: $("optPhones").checked });
  } catch (e) { alert("Couldn't start the microphone: " + e.message); return; }
  S.running = true; S.stopReq = false; S.seen = new Set();
  document.body.classList.add("running");
  $("btnStart").disabled = true; $("btnStop").disabled = false; $("needle").hidden = !useMic();
  $("stepStrip").innerHTML = ""; $("summary").hidden = true;
  const rec = { id: Math.random().toString(36).slice(2, 10), date: new Date().toISOString(), adaptive: useMic() && $("optAdaptive").checked, noMic: !useMic(), passages: {} };
  try {
    for (const p of chosen) {
      if (S.stopReq) break;
      const r = await practisePassage(p, rec);
      S.log.sessions = [...S.log.sessions.filter((x) => x.id !== rec.id), rec];
      await api(`api/scores/${S.sc.id}/practice`, "POST", { session: rec, levels: r.level ? { [p.id]: S.log.levels[p.id] } : {} }).catch(() => {});
    }
  } finally {
    listener.stop(); player.stop();
    S.running = false; document.body.classList.remove("running");
    $("btnStart").disabled = false; $("btnStop").disabled = true; $("needle").hidden = true;
    renderPassages(); renderHistory();
    if (Object.keys(rec.passages).length) showSummary(rec);
  }
}
$("btnStart").onclick = startSession;
$("btnStop").onclick = () => { S.stopReq = true; player.stop(); };

function showSummary(rec) {
  const rows = Object.entries(rec.passages).map(([pid, r]) => {
    const tr = troubleNotes(S.log.sessions, pid, midiOf);
    return `<tr><td><b>${esc(r.name)}</b></td><td>${pct(r.pitch)}</td><td>${pct(r.rhythm)}</td><td>${r.level ? Math.round(r.level * 100) + "%" : "–"}</td>
      <td>${r.steps.length}</td><td>${!r.noMic && tr.length ? `⚠ ${tr.length}` : "–"}</td></tr>`;
  }).join("");
  $("summary").innerHTML = `<div class="summary-card"><h3>Session done 🎉</h3>
    <table><tr><th>Passage</th><th>Pitch</th><th>Rhythm</th><th>Best tempo passed</th><th>Steps</th><th>Trouble notes</th></tr>${rows}</table>
    <p class="muted small">${rec.noMic ? "Practised without the microphone: no scores this time. Saved in your history." : "Saved. Click a passage on the left to see its trouble notes on the score."}</p>
    <button id="sumClose">Close</button></div>`;
  $("summary").hidden = false;
  $("sumClose").onclick = () => { $("summary").hidden = true; };
}

// ---------------------------------------------------------------- full screen, mic list
$("btnFull").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : $("stage").requestFullscreen?.());
document.addEventListener("fullscreenchange", () => setTimeout(() => view.osmd && view.locate(S.sc), 300));
(async () => {
  const devs = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) || [];
  const mics = devs.filter((d) => d.kind === "audioinput" && d.label);
  if (mics.length) $("micSelect").innerHTML = `<option value="">Default microphone</option>` + mics.map((d) => `<option value="${d.deviceId}">${esc(d.label)}</option>`).join("");
})();
const useMic = () => $("optMic").checked;
function micUI() {
  $("micOpts").classList.toggle("disabled", !useMic());
  $("micOpts").querySelectorAll("input, select").forEach((el) => { el.disabled = !useMic(); });
}
$("optMic").addEventListener("change", micUI);
for (const id of ["optMic", "optAdaptive", "optGuide", "optPhones"]) {
  const el = $(id), key = "sp.sess." + id;
  try { const v = localStorage.getItem(key); if (v != null) el.type === "checkbox" ? (el.checked = v === "1") : (el.value = v); } catch {}
  el.onchange = () => { try { localStorage.setItem(key, el.type === "checkbox" ? (el.checked ? "1" : "0") : el.value); } catch {} };
}
micUI();
loadLibrary();
Object.assign(window, { sess: { S, player, listener, view } });
