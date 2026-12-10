import { parseMusicXML, guessRoles, valueAt, tempoAt, midiToName } from "./musicxml.js";
import { VoiceListener } from "./voice.js";
import { DynamicsEngine, dynName } from "./dynamics.js";
import { Pianist } from "./pianist.js";
import { ScoreFollower } from "./follower.js";
import { syllabify, countTokens } from "./syllabify.js";
import { initVideoUI } from "./video-ui.js";

const $ = (id) => document.getElementById(id);
const Tone = globalThis.Tone;
const OSMD = globalThis.opensheetmusicdisplay;

const state = {
  score: null,          // parsed
  currentId: null,      // library id of the open score (null = sample / unsaved)
  library: [],
  xml: null,
  roles: {},            // partId → 'piano' | 'voice' | 'off'
  scoreDyn: [],         // dynamic breakpoints used as "written" level
  cursorTimes: [],      // quarter-note time of each OSMD cursor step
  cursorIdx: 0,
  measureRects: [],
  lastFrame: null,
  dyn: { level: 0.5, voiceLevel: 0, singing: false, name: "–" },
  history: [],
};

const pianist = new Pianist();
const engine = new DynamicsEngine();
const follower = new ScoreFollower(pianist);
follower.setMode(store0("timing", "flow"));
function store0(k, d) { try { return JSON.parse(localStorage.getItem("sp." + k)) ?? d; } catch { return d; } }
let voice = null;
let osmd = null;

// ---------------------------------------------------------------- persistence
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem("sp." + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("sp." + k, JSON.stringify(v)); } catch {} },
};
Object.assign(engine.calib, store.get("calib", {}));
engine.bleedDb = store.get("bleed", engine.bleedDb);
showCalib();

// ---------------------------------------------------------------- OMR / loading
async function loadEngines() {
  try {
    const r = await fetch("api/engines");
    const e = await r.json();
    $("engines").innerHTML = Object.entries(e).map(([k, v]) => `<span class="${v ? "yes" : "no"}">${k}</span>`).join("");
    if (!Object.values(e).some(Boolean))
      $("engines").innerHTML += `<span class="muted">No OMR engine installed: MusicXML/.mxl uploads still work.</span>`;
  } catch {
    $("engines").textContent = "Server not reachable: you can still open MusicXML files.";
  }
}

async function handleFiles(files) {
  files = [...files];
  if (!files.length) return;
  const one = files.length === 1 ? files[0] : null;

  const log = $("log");
  log.hidden = false; log.textContent = "Uploading…\n";
  const fd = new FormData();
  files.forEach((f) => fd.append("files", f));
  fd.append("engine", $("engine").value);
  let id;
  try {
    const r = await fetch("api/jobs", { method: "POST", body: fd });
    if (!r.ok) throw new Error(await r.text());
    id = (await r.json()).id;
  } catch (e) {
    // Server not running: MusicXML can still be opened locally (just not saved)
    if (one && /\.(musicxml|xml)$/i.test(one.name)) { log.hidden = true; state.currentId = null; return loadXml(await one.text(), one.name); }
    log.textContent += "Upload failed: " + e.message; return;
  }

  for (;;) {
    await new Promise((r) => setTimeout(r, 1200));
    const j = await (await fetch(`api/jobs/${id}`)).json();
    log.textContent = j.log.join("\n"); log.scrollTop = log.scrollHeight;
    if (j.status === "done") {
      await refreshLibrary();
      if (j.score_id) return openScore(j.score_id);
      return loadXml(await (await fetch(`api/jobs/${id}/score`)).text(), files[0].name);
    }
    if (j.status === "error") return;
  }
}

async function loadXml(xml, name = "score", settings = {}) {
  pianist.stop();
  let score;
  try { score = parseMusicXML(xml); }
  catch (e) { alert("Couldn't read this MusicXML: " + e.message); return; }
  state.xml = xml; state.score = score;
  $("pieceTitle").textContent = state.currentId ? name : score.title !== "Untitled" ? score.title : name;
  const blob = new Blob([xml], { type: "application/xml" });
  const a = $("download"); a.href = URL.createObjectURL(blob); a.hidden = false;
  a.download = name.replace(/\.[^.]+$/, "") + ".musicxml";

  const roles = guessRoles(score.parts);
  state.roles = Object.fromEntries(score.parts.map((p) => [p.id, roles.piano.includes(p.id) ? "piano" : roles.voice.includes(p.id) ? "voice" : "off"]));
  // restore what you chose last time for this score
  if (settings.roles) for (const [pid, r] of Object.entries(settings.roles)) if (pid in state.roles) state.roles[pid] = r;
  $("guide").checked = !!settings.guide;
  const tempo = settings.tempo ?? 100;
  $("tempo").value = tempo; $("tempo").dispatchEvent(new Event("input"));
  $("startBar").value = 1;
  renderParts();
  await renderScore(xml);
  applyRoles();
  $("btnPlay").disabled = false; $("btnStop").disabled = false;
  $("startBar").max = score.measureStarts.length;
}

function renderParts() {
  const s = state.score;
  $("parts").innerHTML = s.parts.map((p) => `
    <div class="part"><span>${escapeHtml(p.name)} <span class="muted small">· ${p.notes.length} notes</span></span>
      <select data-part="${p.id}">
        <option value="piano" ${state.roles[p.id] === "piano" ? "selected" : ""}>🎹 Piano plays</option>
        <option value="voice" ${state.roles[p.id] === "voice" ? "selected" : ""}>🎤 I sing</option>
        <option value="off" ${state.roles[p.id] === "off" ? "selected" : ""}>Silent</option>
      </select></div>`).join("");
  $("parts").querySelectorAll("select").forEach((sel) => sel.addEventListener("change", () => {
    state.roles[sel.dataset.part] = sel.value; applyRoles(); saveSettings();
  }));
}

function applyRoles() {
  const s = state.score;
  const piano = s.parts.filter((p) => state.roles[p.id] === "piano");
  const voiceParts = s.parts.filter((p) => state.roles[p.id] === "voice");
  const guide = $("guide").checked ? voiceParts.flatMap((p) => p.notes) : [];
  const wasPlaying = pianist.playing, pos = pianist.pos;
  // fermatas in the piano part become holds, unless the voice has its own fermata there (then it follows you)
  const voiceF = voiceParts.flatMap((p) => p.fermatas || []);
  const pianoF = piano.flatMap((p) => p.fermatas || []);
  const holds = pianoF
    .filter((f) => !voiceF.some((v) => Math.abs(v.t + v.dur - (f.t + f.dur)) < 0.1 && !v.rest))
    .map((f) => ({ q: f.t + f.dur, dur: f.dur, rest: f.rest }))
    .filter((h, i, a) => a.findIndex((x) => Math.abs(x.q - h.q) < 0.05) === i);
  pianist.setScore(piano.flatMap((p) => p.notes), s.tempos, guide, holds);
  pianist.length = s.length;
  follower.setEvents(voiceParts[0]?.notes || [], {
    piano: piano.flatMap((p) => p.notes),
    words: [...piano, ...voiceParts].flatMap((p) => p.words || []),
    voiceFermatas: voiceF, pianoFermatas: pianoF,
  });
  $("btnLyrics").disabled = !state.currentId || !voiceParts.length;
  // Written dynamics: piano part's own markings, else the singer's
  state.scoreDyn = piano.find((p) => p.dynamics.length)?.dynamics || voiceParts.find((p) => p.dynamics.length)?.dynamics || [];
  if (wasPlaying) pianist.play(pos); else pianist.seek(pos);
}

// ---------------------------------------------------------------- score display + following
async function renderScore(xml) {
  $("empty").hidden = true;
  if (!osmd) {
    osmd = new OSMD.OpenSheetMusicDisplay($("osmd"), {
      autoResize: true, backend: "svg", drawTitle: true, drawPartNames: true, drawLyrics: true,
      followCursor: false, // we scroll ourselves (smoother, keeps a line of context above)
      cursorsOptions: [{ type: 0, color: "#c9763a", alpha: 0.6, follow: false }],
    });
  }
  await osmd.load(xml);
  osmd.zoom = $("zoom").value / 100;
  osmd.render();
  osmd.cursor.show();
  indexCursor();
  computeMeasureRects();
  updateFollow(true);
}

function indexCursor() {
  const c = osmd.cursor;
  c.reset();
  const times = [];
  let guard = 0;
  while (!c.Iterator.EndReached && guard++ < 50000) {
    times.push({ t: c.Iterator.currentTimeStamp.RealValue * 4, m: c.Iterator.CurrentMeasureIndex });
    c.next();
  }
  c.reset();
  state.cursorTimes = times;
  state.cursorIdx = 0;
}

// Rectangles (in px, relative to #paper) for each measure across all staves
function computeMeasureRects() {
  state.measureRects = [];
  try {
    const unit = 10 * osmd.zoom;
    const svg = $("osmd").querySelector("svg");
    const paper = $("paper").getBoundingClientRect();
    const off = svg ? svg.getBoundingClientRect() : paper;
    const dx = off.left - paper.left, dy = off.top - paper.top;
    osmd.GraphicSheet.MeasureList.forEach((staves, i) => {
      const ms = staves.filter(Boolean);
      if (!ms.length) return;
      const first = ms[0].PositionAndShape, last = ms.at(-1).PositionAndShape;
      const x = first.AbsolutePosition.x * unit, y = first.AbsolutePosition.y * unit;
      const w = first.Size.width * unit;
      const yb = (last.AbsolutePosition.y + last.Size.height) * unit;
      state.measureRects[i] = { x: x + dx - 4, y: y + dy - 14, w: w + 8, h: yb - y + 28 };
    });
  } catch (e) { console.warn("measure rects", e); }
}

function moveCursorTo(q) {
  const T = state.cursorTimes;
  if (!T.length) return;
  let target = state.cursorIdx;
  while (target + 1 < T.length && T[target + 1].t <= q + 1e-6) target++;
  while (target > 0 && T[target].t > q + 1e-6) target--;
  if (target < state.cursorIdx) { osmd.cursor.reset(); state.cursorIdx = 0; }
  while (state.cursorIdx < target) { osmd.cursor.next(); state.cursorIdx++; }
}

function updateFollow(force = false) {
  if (!osmd || !state.cursorTimes.length) return;
  moveCursorTo(pianist.pos);
  const m = state.cursorTimes[state.cursorIdx]?.m ?? 0;
  const r = state.measureRects[m];
  // only touch the page when the bar changes: every DOM write repaints the (large) score
  if (m === state.lastBar && !force) return;
  state.lastBar = m;
  const hi = $("barHi");
  if (r && (pianist.playing || force || pianist.pos > 0)) {
    hi.hidden = false;
    Object.assign(hi.style, { left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px" });
  } else hi.hidden = true;
  if (pianist.playing) $("startBar").value = m + 1;

  if ($("autoscroll").checked && r && (pianist.playing || force)) {
    const wrap = $("scoreWrap");
    const desired = Math.max(0, $("paper").offsetTop + r.y - wrap.clientHeight * 0.22); // current line in the upper third
    // scroll once per new line of music (smoothly, by the browser), not a little on every frame
    if (Math.abs(desired - (state.scrollTarget ?? wrap.scrollTop)) > 40 || force) {
      state.scrollTarget = desired;
      wrap.scrollTo({ top: desired, behavior: force ? "auto" : "smooth" });
    }
  }
}

// click a bar → start there
$("paper").addEventListener("click", (ev) => {
  if (!state.score || !state.measureRects.length) return;
  const p = $("paper").getBoundingClientRect();
  const x = ev.clientX - p.left, y = ev.clientY - p.top;
  const i = state.measureRects.findIndex((r) => r && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
  if (i < 0) return;
  const t = state.score.measureStarts[i]?.t ?? 0;
  $("startBar").value = i + 1;
  pianist.followFactor = pianist.playing ? pianist.followFactor : 1;
  pianist.seek(t); follower.reset(t);
  if (pianist.playing) pianist.play(t); else updateFollow(true);
});

// ---------------------------------------------------------------- transport
async function play() {
  if (!state.score) return;
  if (!pianist.ready) {
    $("btnPlay").textContent = "Loading piano…";
    await Tone.start();
    await pianist.load();
  }
  const bar = Math.max(1, +$("startBar").value || 1);
  const t = state.score.measureStarts[bar - 1]?.t ?? 0;
  engine.reset();
  pianist.followFactor = 1;
  pianist.seek(t);
  follower.reset(t);
  await pianist.play(t);
  $("btnPlay").textContent = "❚❚ Pause";
}
function pause() { pianist.stop(); $("btnPlay").textContent = "▶ Play"; }
$("btnPlay").onclick = () => (pianist.playing ? pause() : play());
$("btnStop").onclick = () => { pause(); pianist.seek(0); follower.reset(0); pianist.followFactor = 1; $("startBar").value = 1; state.cursorIdx = 0; osmd?.cursor.reset(); updateFollow(true); };
pianist.onEnd = () => { $("btnPlay").textContent = "▶ Play"; };
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && !/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) { e.preventDefault(); $("btnPlay").click(); }
});
$("tempo").oninput = (e) => { pianist.tempoScale = e.target.value / 100; $("tempoVal").textContent = e.target.value + "%"; };
$("tempo").onchange = () => saveSettings();
$("zoom").onchange = () => { if (!osmd) return; osmd.zoom = $("zoom").value / 100; osmd.render(); indexCursor(); computeMeasureRects(); updateFollow(true); };
window.addEventListener("resize", () => setTimeout(() => { if (osmd) { indexCursor(); computeMeasureRects(); updateFollow(true); } }, 400));
$("guide").onchange = () => { if (state.score) { applyRoles(); saveSettings(); } };

// ---------------------------------------------------------------- pianist settings
const bindRange = (id, out, fn) => { const el = $(id); const f = () => { $(out).textContent = el.value + "%"; fn(el.value / 100); }; el.oninput = f; f(); };
bindRange("follow", "followVal", (v) => (engine.follow = v));
bindRange("anticipation", "antVal", (v) => (engine.anticipation = v));
$("mode").onchange = (e) => (engine.mode = e.target.value);
$("timing").value = follower.mode;
$("btnLog").onclick = (e) => { e.stopPropagation(); $("followLog").hidden = !$("followLog").hidden; };
$("timing").onchange = (e) => { follower.setMode(e.target.value); store.set("timing", e.target.value); };
$("headphones").onchange = async (e) => {
  engine.headphones = e.target.checked;
  follower.headphones = e.target.checked;
  if (voice?.active) await startMic(); // re-open mic: echo cancellation only needed on speakers
};

// ---------------------------------------------------------------- microphone
async function startMic() {
  const ctx = Tone.getContext().rawContext;
  voice ??= new VoiceListener(ctx);
  await Tone.start();
  try {
    await voice.start({ deviceId: $("micSelect").value || undefined, echoCancellation: !engine.headphones });
  } catch (e) { alert("Microphone unavailable: " + e.message); return; }
  $("btnMic").classList.add("on"); $("btnMic").textContent = "🎤 Listening";
  $("btnCalib").disabled = false; $("btnBleed").disabled = false;
  const devs = await VoiceListener.devices();
  const sel = $("micSelect"), cur = sel.value;
  sel.innerHTML = `<option value="">Default microphone</option>` + devs.map((d) => `<option value="${d.deviceId}">${escapeHtml(d.label || "Microphone")}</option>`).join("");
  sel.value = cur;
}
$("btnMic").onclick = async () => {
  if (voice?.active) { voice.stop(); $("btnMic").classList.remove("on"); $("btnMic").textContent = "🎤 Listen"; return; }
  await startMic();
};
$("micSelect").onchange = () => voice?.active && startMic();

// calibration: record soft then loud singing
let calibrator = null;
$("btnCalib").onclick = () => runCalibration();
async function runCalibration() {
  const box = $("calibBox"); box.hidden = false;
  const step = (title, secs) => new Promise((resolve) => {
    const samples = []; const t0 = performance.now();
    box.innerHTML = `<div class="big">${title}</div><div class="muted small">Sustain an “ah” on a comfortable note.</div><progress max="1" value="0"></progress>`;
    calibrator = (f) => {
      if (f.clarity > 0.6 && f.db > -75) samples.push(f.db);
      const k = (performance.now() - t0) / (secs * 1000);
      box.querySelector("progress").value = k;
      if (k >= 1) { calibrator = null; resolve(samples); }
    };
  });
  const countIn = async (msg) => { box.innerHTML = `<div class="big">${msg}</div>`; await new Promise((r) => setTimeout(r, 1400)); };
  await countIn("Get ready: soft first…");
  const soft = await step("Sing <i>pp</i>: very softly", 3);
  await countIn("Now loud…");
  const loud = await step("Sing <i>f</i>: full voice", 3);
  if (soft.length < 10 || loud.length < 10) { box.innerHTML = "Didn't hear enough singing. Check the mic and try again."; return; }
  const q = (a, p) => [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
  const quietDb = q(soft, 0.3), loudDb = Math.max(q(loud, 0.85), quietDb + 8);
  Object.assign(engine.calib, { quietDb, loudDb });
  store.set("calib", engine.calib);
  box.innerHTML = `✓ Calibrated. Your range spans ${(loudDb - quietDb).toFixed(0)} dB.`;
  showCalib();
  setTimeout(() => (box.hidden = true), 4000);
}
function showCalib() {
  $("calibInfo").textContent = `Range: soft ${engine.calib.quietDb.toFixed(0)} dB · loud ${engine.calib.loudDb.toFixed(0)} dB · room bleed ${engine.bleedDb.toFixed(0)} dB`;
}

// room bleed: how loud the piano is in the mic compared with its own output
$("btnBleed").onclick = async () => {
  if (!pianist.ready) { $("btnBleed").textContent = "Loading piano…"; await pianist.load(); }
  $("btnBleed").textContent = "Stay quiet…";
  const diffs = [];
  calibrator = (f) => { const p = pianist.levelDb; if (p > -45) diffs.push(f.db - p); };
  await pianist.playBleedProbe(2.5);
  await new Promise((r) => setTimeout(r, 2800));
  calibrator = null;
  $("btnBleed").textContent = "Measure room";
  if (diffs.length < 10) return alert("Couldn't measure: is the mic on?");
  diffs.sort((a, b) => a - b);
  engine.bleedDb = diffs[Math.floor(diffs.length * 0.75)] + 2; // a little headroom
  store.set("bleed", engine.bleedDb);
  showCalib();
};

// ---------------------------------------------------------------- the ear: 50 Hz control loop
let lastT = performance.now() / 1000;
setInterval(() => {
  const now = performance.now() / 1000, dt = Math.min(0.1, now - lastT); lastT = now;
  const frame = voice?.active ? voice.read() : null;
  if (frame && calibrator) calibrator(frame);
  const scoreLevel = valueAt(state.scoreDyn, pianist.pos, 0.5);
  const r = engine.update(now, dt, calibrator ? null : frame, pianist.playing ? pianist.levelDb : null, scoreLevel);
  state.dyn = { ...r, scoreLevel };
  state.follow = follower.update(now, calibrator ? null : frame, !calibrator && r.voiced, !!voice?.active);
  state.history.push({ t: now, v: r.singing ? r.voiceLevel : null, p: r.level, s: scoreLevel });
  while (state.history.length && now - state.history[0].t > 12) state.history.shift();
}, 20);
pianist.getVelocity = () => state.dyn.velocity ?? 0.5;

// ---------------------------------------------------------------- UI loop
let lastUi = 0;
const setText = (el, v) => { if (el.textContent !== v) el.textContent = v; };
const setWidth = (el, v) => { const w = v.toFixed(1) + "%"; if (el.style.width !== w) el.style.width = w; };
function frame(ts = 0) {
  requestAnimationFrame(frame);
  if (ts - lastUi < 33) return; // ~30 fps is plenty for meters, and leaves the page free for the music
  lastUi = ts;
  const d = state.dyn;
  setText($("dynLabel"), d.name ?? "–");
  $("dynSub").textContent = d.singing ? (d.trend > 0.25 ? "piano · crescendo" : d.trend < -0.25 ? "piano · diminuendo" : "piano · following") : "piano dynamic";
  setWidth($("mVoice"), d.singing ? d.voiceLevel * 100 : 0);
  setWidth($("mPiano"), (d.level ?? 0) * 100);
  setWidth($("mScore"), (d.scoreLevel ?? 0) * 100);
  $("singing").classList.toggle("on", !!d.singing);
  if (state.score) setText($("bpm"), Math.round(pianist.bpm) + " bpm");
  const fs = state.follow;
  if (fs) {
    const labels = {
      off: "Timing: fixed tempo", idle: "Timing: " + ({ flow: "follow me", wait: "wait for me" }[fs.mode] || ""),
      listening: "Listening for you…", entrance: "Waiting for your first note", waiting: `Waiting for ${fs.reason || "you"}`,
      nomic: "Turn on 🎤 Listen so the piano can follow you",
      following: `Following you · ${Math.round(fs.factor * 100)}% tempo`, holding: "Holding with you", lost: "Lost you, searching…",
    };
    const chip = $("followChip");
    setText(chip, !follower.events.length && fs.mode !== "off" ? "Mark a part as “I sing” to follow you" : labels[fs.state] || fs.state);
    if (chip.className !== "chip " + fs.state) chip.className = "chip " + fs.state;
    chip.title = follower.events.length ? `The piano waits for you at ${follower.waitCount} places in this score (entrances, fermatas, long notes, rit., piano rests). Elsewhere it keeps going at your tempo.` : "";
    const nm = (m) => m == null ? "–" : midiToName(Math.round(m));
    const html = voice?.active && fs.mode !== "off" && follower.events.length
      ? `you <b>${fs.sung != null ? nm(fs.sung) : "–"}</b> · next <b>${nm(fs.expected)}</b> · ${Math.max(0, fs.idx + 1)}/${fs.total}` : "";
    if ($("notesNow").innerHTML !== html) $("notesNow").innerHTML = html;
  }
  if (pianist.playing) updateFollow();
  drawSpark();
  const lg = $("followLog");
  if (!lg.hidden) { const txt = follower.log.slice(-14).join("\n") || "Sing something…"; if (lg.textContent !== txt) { lg.textContent = txt; lg.scrollTop = lg.scrollHeight; } }
}
requestAnimationFrame(frame);

function drawSpark() {
  const c = $("spark"), g = c.getContext("2d");
  const cw = Math.round(c.clientWidth * devicePixelRatio), ch = Math.round(c.clientHeight * devicePixelRatio);
  if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; } // resizing a canvas is expensive: only when needed
  const W = cw, H = ch;
  g.clearRect(0, 0, W, H);
  const h = state.history; if (h.length < 2) return;
  const t1 = h.at(-1).t, x = (t) => W - ((t1 - t) / 12) * W, y = (v) => H - 4 - v * (H - 8);
  g.strokeStyle = "#ddd4c4"; g.lineWidth = 1;
  for (const lv of [0.28, 0.56, 0.84]) { g.beginPath(); g.moveTo(0, y(lv)); g.lineTo(W, y(lv)); g.stroke(); }
  const line = (key, color, width, dash = []) => {
    g.strokeStyle = color; g.lineWidth = width * devicePixelRatio; g.setLineDash(dash); g.beginPath();
    let pen = false;
    for (const p of h) { if (p[key] == null) { pen = false; continue; } pen ? g.lineTo(x(p.t), y(p[key])) : g.moveTo(x(p.t), y(p[key])); pen = true; }
    g.stroke(); g.setLineDash([]);
  };
  line("s", "#8a8172", 1.5, [4 * devicePixelRatio, 4 * devicePixelRatio]);
  line("v", "#2f6f8c", 2);
  line("p", "#8c2f2b", 2.5);
}

// ---------------------------------------------------------------- wiring
const input = $("fileInput"), drop = $("drop");
input.onchange = () => handleFiles(input.files);
["dragenter", "dragover"].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((e) => drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (ev) => handleFiles(ev.dataTransfer.files));
$("btnSample").onclick = async () => { state.currentId = null; renderLibrary(); videoUI.refresh(); loadXml(await (await fetch("samples/sample.musicxml")).text(), "sample"); };

// ---------------------------------------------------------------- library
let saveTimer = null;
function saveSettings() {
  if (!state.currentId) return;
  clearTimeout(saveTimer);
  const id = state.currentId;
  saveTimer = setTimeout(() => api(`api/scores/${id}`, "PATCH", {
    settings: { roles: state.roles, tempo: +$("tempo").value, guide: $("guide").checked },
  }).catch(() => {}), 500);
}

async function api(url, method = "GET", body) {
  const r = await fetch(url, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(await r.text());
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
}

async function refreshLibrary() {
  try { state.library = await api("api/scores"); } catch { state.library = []; }
  renderLibrary();
}

const fmtDate = (ts) => {
  const d = new Date(ts * 1000), today = new Date();
  return d.toDateString() === today.toDateString() ? "today " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
};

function renderLibrary() {
  const q = $("libSearch").value.trim().toLowerCase();
  const all = state.library;
  $("libCount").textContent = all.length ? all.length : "";
  $("libSearch").hidden = all.length < 6;
  const items = all.filter((m) => !q || m.title.toLowerCase().includes(q));
  const list = $("libList");
  if (!all.length) { list.innerHTML = `<li class="muted small">No saved scores yet. Everything you upload is saved here.</li>`; return; }
  list.innerHTML = items.map((m) => `
    <li class="lib-item ${m.id === state.currentId ? "active" : ""}" data-id="${m.id}">
      <div class="t">${escapeHtml(m.title)}</div>
      <div class="m">${m.measures ? m.measures + " bars · " : ""}${m.parts?.length ? m.parts.length + (m.parts.length > 1 ? " parts" : " part") + " · " : ""}${fmtDate(m.created)}${m.corrected ? '<span class="badge">corrected</span>' : ""}</div>
      <button class="more" title="More">⋯</button>
    </li>`).join("") || `<li class="muted small">No matches.</li>`;
}

async function openScore(id) {
  pianist.stop(); $("btnPlay").textContent = "▶ Play";
  const meta = state.library.find((m) => m.id === id) || await api(`api/scores/${id}`);
  const xml = await api(`api/scores/${id}/musicxml`);
  state.currentId = id;
  try { localStorage.setItem("sp.last", JSON.stringify(id)); } catch {}
  renderLibrary();
  await loadXml(xml, meta.title, meta.settings || {});
  videoUI.refresh().catch(() => {});
  $("download").href = `api/scores/${id}/musicxml`;
  $("download").download = meta.title.replace(/[\\/:*?"<>|]+/g, "") + ".musicxml";
}

function closeMenus() { document.querySelectorAll(".lib-menu").forEach((m) => m.remove()); }
document.addEventListener("click", (e) => { if (!e.target.closest(".lib-menu, .more")) closeMenus(); });

$("libSearch").oninput = renderLibrary;
$("libList").addEventListener("click", (e) => {
  const li = e.target.closest(".lib-item"); if (!li) return;
  const id = li.dataset.id, meta = state.library.find((m) => m.id === id);
  if (e.target.closest(".lib-menu") || e.target.closest("input")) return;
  if (!e.target.closest(".more")) { if (id !== state.currentId) openScore(id); return; }
  e.stopPropagation();
  const open = document.querySelector(`.lib-menu[data-for="${id}"]`); closeMenus(); if (open) return;
  const menu = document.createElement("div");
  menu.className = "lib-menu"; menu.dataset.for = id;
  const safe = meta.title.replace(/[\\/:*?"<>|]+/g, "");
  menu.innerHTML = `
    <button data-act="rename">✎ Rename</button>
    <a href="api/scores/${id}/musicxml" download="${escapeHtml(safe)}.musicxml">⤓ Download MusicXML</a>
    ${(meta.sources || []).map((n) => `<a href="api/scores/${id}/original/${encodeURIComponent(n)}" target="_blank">📄 Original: ${escapeHtml(n.length > 28 ? n.slice(0, 25) + "…" : n)}</a>`).join("")}
    <button data-act="replace">⟳ Replace notes (MusicXML or MIDI)…</button>
    <hr /><button data-act="delete" class="danger">🗑 Delete</button>`;
  // fixed-position so the scrolling list doesn't clip it
  const r = e.target.closest(".more").getBoundingClientRect();
  document.body.appendChild(menu);
  const top = Math.min(r.bottom + 4, innerHeight - menu.offsetHeight - 8);
  Object.assign(menu.style, { position: "fixed", top: top + "px", left: Math.max(8, r.right - menu.offsetWidth) + "px", right: "auto" });
  menu.onclick = async (ev) => {
    const act = ev.target.dataset.act; if (!act) return;
    closeMenus();
    if (act === "rename") startRename(li, meta);
    if (act === "replace") { replaceTarget = id; $("replaceInput").value = ""; $("replaceInput").click(); }
    if (act === "delete" && confirm(`Delete “${meta.title}” from the library?\n(It's moved to library/.trash, so it can be recovered.)`)) {
      await api(`api/scores/${id}`, "DELETE");
      if (state.currentId === id) state.currentId = null;
      refreshLibrary();
    }
  };
});

function startRename(li, meta) {
  const t = li.querySelector(".t");
  t.innerHTML = `<input class="rename" value="${escapeHtml(meta.title)}" />`;
  const inp = t.querySelector("input"); inp.focus(); inp.select();
  let done = false;
  const finish = async (save) => {
    if (done) return; done = true;
    const title = inp.value.trim();
    if (save && title && title !== meta.title) {
      await api(`api/scores/${meta.id}`, "PATCH", { title });
      if (meta.id === state.currentId) $("pieceTitle").textContent = title;
    }
    refreshLibrary();
  };
  inp.onkeydown = (e) => { if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); e.stopPropagation(); };
  inp.onblur = () => finish(true);
}

let replaceTarget = null;
$("replaceInput").onchange = async () => {
  const f = $("replaceInput").files[0]; if (!f || !replaceTarget) return;
  const fd = new FormData(); fd.append("file", f);
  const r = await fetch(`api/scores/${replaceTarget}/musicxml`, { method: "POST", body: fd });
  if (!r.ok) return alert("Couldn't replace: " + (await r.text()));
  await refreshLibrary();
  openScore(replaceTarget);
};

// ---------------------------------------------------------------- lyrics editor
async function openLyrics() {
  if (!state.currentId) return;
  const voiceParts = state.score.parts.filter((p) => state.roles[p.id] === "voice");
  const parts = voiceParts.length ? voiceParts : state.score.parts;
  $("lyrPart").innerHTML = parts.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("");
  $("lyrLang").value = store.get("lyrLang", "it");
  await loadLyricsText();
  $("lyricsModal").hidden = false;
  $("lyrText").focus();
}
async function loadLyricsText() {
  const r = await api(`api/scores/${state.currentId}/lyrics?part=${encodeURIComponent($("lyrPart").value)}`);
  $("lyrText").value = r.text; state.lyrNotes = r.notes; updateLyrCount();
}
function updateLyrCount() {
  const n = countTokens($("lyrText").value), notes = state.lyrNotes ?? 0, el = $("lyrCount");
  el.textContent = `${n} syllables for ${notes} notes` + (n === notes ? " ✓" : n < notes ? ` (${notes - n} notes left without text)` : ` (${n - notes} too many)`);
  el.className = "lyr-count " + (n === notes ? "ok" : "warn");
}
$("btnLyrics").onclick = openLyrics;
$("lyrPart").onchange = loadLyricsText;
$("lyrText").oninput = updateLyrCount;
$("lyrLang").onchange = () => store.set("lyrLang", $("lyrLang").value);
$("lyrSplit").onclick = () => { $("lyrText").value = syllabify($("lyrText").value, $("lyrLang").value); updateLyrCount(); };
$("lyrCancel").onclick = () => ($("lyricsModal").hidden = true);
$("lyricsModal").addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") $("lyricsModal").hidden = true; });
$("lyrSave").onclick = async () => {
  try {
    await api(`api/scores/${state.currentId}/lyrics`, "POST", { part: $("lyrPart").value, text: $("lyrText").value });
  } catch (e) { return alert("Couldn't save lyrics: " + e.message); }
  $("lyricsModal").hidden = true;
  const wasBar = +$("startBar").value;
  await openScore(state.currentId);
  $("startBar").value = wasBar;
};

function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

const videoUI = initVideoUI({
  getId: () => state.currentId,
  getScore: () => state.score,
  getRoles: () => state.roles,
  getTempoScale: () => +$("tempo").value / 100,
  onMetaChanged: () => refreshLibrary(),
});
videoUI.refresh();
loadEngines();
refreshLibrary().then(() => {
  let last = null; try { last = JSON.parse(localStorage.getItem("sp.last")); } catch {}
  if (last && state.library.some((m) => m.id === last)) openScore(last);
});
// for debugging in the console
Object.assign(window, { sp: { state, pianist, engine, tempoAt, dynName } });
