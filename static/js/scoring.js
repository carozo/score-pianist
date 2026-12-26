// Practice scoring: listen while a step plays, then judge every note for pitch and rhythm,
// and keep per-note statistics across sessions (the notes you miss most, the false notes you repeat).
import { VoiceListener } from "./voice.js";

const Tone = globalThis.Tone;
const NAMES_SHARP = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "B♭", "B"];
export const noteName = (m) => NAMES_SHARP[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
export const pcName = (m) => NAMES_SHARP[((m % 12) + 12) % 12];
const SHARP = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
const FLAT = ["C", "D♭", "D", "E♭", "E", "F", "G♭", "G", "A♭", "A", "B♭", "B"];
/** the note that was sung instead of `target`, spelled the way a singer hears it: lower → ♭, higher → ♯ */
export function wrongName(sung, target) {
  const pc = ((sung % 12) + 12) % 12;
  if (SHARP[pc].length === 1) return SHARP[pc];
  return sung < target ? FLAT[pc] : SHARP[pc];
}

/** cents from the target, folded into one octave (singing an octave away isn't a wrong note) */
export function foldCents(freq, midi) {
  const c = 1200 * Math.log2(freq / (440 * 2 ** ((midi - 69) / 12)));
  return ((((c + 600) % 1200) + 1200) % 1200) - 600;
}

export const PITCH = { good: 40, ok: 65 };   // cents: in tune / a bit off (still counts most); beyond = wrong note

/** Listens to the microphone and keeps time-stamped pitch frames in the plan's time. */
export class Listener {
  constructor() { this.frames = []; this.voice = null; this.timer = null; }
  async start({ deviceId, headphones }) {
    const ctx = Tone.getContext().rawContext;
    this.voice ??= new VoiceListener(ctx);
    // without headphones the guide comes back through the mic: echo cancellation takes it out
    await this.voice.start({ deviceId, echoCancellation: !headphones });
    this.ctx = ctx;
  }
  /** Record frames against `clock()` = plan time the singer is hearing now. */
  record(clock) {
    this.stopRecording();
    this.frames = [];
    const win = 2048 / this.ctx.sampleRate / 2;   // the analysis window is centred this far back
    const inLat = 0.02;                           // typical input delay (not reported by browsers)
    this.timer = setInterval(() => {
      const f = this.voice?.read();
      if (!f) return;
      this.last = f;
      this.frames.push({ t: clock() - win - inLat, db: f.db, freq: f.clarity > 0.75 && f.db > -52 ? f.freq : 0, clarity: f.clarity });
    }, 12);
  }
  stopRecording() { clearInterval(this.timer); this.timer = null; }
  stop() { this.stopRecording(); this.voice?.stop(); }
  get active() { return !!this.voice?.active; }
}

/**
 * Judge one step. items: [{i, start, end, stacc}] (plan times), midi(i) → the written note.
 * Returns per-note results and the step's pitch/rhythm scores.
 */
export function judgeStep(items, frames, midi) {
  const res = items.map((it) => {
    const d = it.end - it.start;
    // the steady part of the note: skip the attack (scoops, the consonant) and the very end
    const a = it.start + Math.min(0.35 * d, 0.12), b = it.stacc ? it.start + 0.6 * d : it.end - Math.min(0.1 * d, 0.05);
    const target = midi(it.i);
    const cents = frames.filter((f) => f.freq && f.t >= a && f.t <= b).map((f) => foldCents(f.freq, target)).sort((x, y) => x - y);
    if (cents.length < 2) return { i: it.i, status: "miss", target };
    const dev = cents[Math.floor(cents.length / 2)];
    const ad = Math.abs(dev);
    const status = ad <= PITCH.good ? "good" : ad <= PITCH.ok ? "off" : "wrong";
    return { i: it.i, status, dev: Math.round(dev), target, sung: status === "wrong" ? target + Math.round(dev / 100) : null };
  });

  // rhythm: when does each new pitch arrive, compared to when it should?
  const onsets = [];
  items.forEach((it, k) => {
    const target = midi(it.i);
    if (k > 0 && midi(items[k - 1].i) === target) return;  // repeated note: no pitch change to time
    const prev = items[k - 1];
    const from = prev ? prev.start + 0.3 * (prev.end - prev.start) : it.start - 0.3;
    const to = Math.min(it.end, it.start + 0.6);
    let found = null;
    for (let j = 0; j + 1 < frames.length; j++) {
      const f = frames[j], g = frames[j + 1];
      if (f.t < from || !f.freq) continue;
      if (f.t > to) break;
      if (Math.abs(foldCents(f.freq, target)) < 70 && g.freq && Math.abs(foldCents(g.freq, target)) < 70) { found = f.t; break; }
    }
    if (found != null) onsets.push({ k, err: found - it.start, tol: Math.max(0.05, 0.3 * Math.min(it.end - it.start, prev ? prev.end - prev.start : 1)) });
  });
  // a constant delay (latency, or simply singing a hair behind) isn't a rhythm problem: judge evenness
  const errs = onsets.map((o) => o.err).sort((x, y) => x - y);
  const med = errs.length ? errs[Math.floor(errs.length / 2)] : 0;
  for (const o of onsets) {
    const e = o.err - med;
    res[o.k].timing = Math.abs(e) <= o.tol ? "on" : e < 0 ? "early" : "late";
    res[o.k].onset = Math.round(e * 1000);
  }
  // rushing / dragging: does the error drift across the run?
  let trend = 0;
  if (onsets.length >= 6) {
    const n = onsets.length, mx = onsets.reduce((s, o) => s + o.k, 0) / n, my = onsets.reduce((s, o) => s + o.err, 0) / n;
    const num = onsets.reduce((s, o) => s + (o.k - mx) * (o.err - my), 0), den = onsets.reduce((s, o) => s + (o.k - mx) ** 2, 0);
    trend = den ? (num / den) * n : 0;  // seconds gained/lost over the run
  }
  const pitch = res.length ? res.reduce((s, r) => s + (r.status === "good" ? 1 : r.status === "off" ? 0.75 : 0), 0) / res.length : 0;
  const timed = res.filter((r) => r.timing);
  const rhythm = timed.length ? timed.filter((r) => r.timing === "on").length / timed.length : null;
  const heard = res.filter((r) => r.status !== "miss").length / Math.max(1, res.length);
  return { notes: res, pitch, rhythm, heard, trend, rushing: trend < -0.08 ? "rushing" : trend > 0.08 ? "dragging" : null };
}

/** Add a step's note results to a passage's running stats { i: {n, good, off, wrong, miss, dev, devN, sung:{midi:n}, early, late, timed} } */
export function addToStats(stats, judged) {
  for (const r of judged.notes) {
    const s = (stats[r.i] ??= { n: 0, good: 0, off: 0, wrong: 0, miss: 0, dev: 0, devN: 0, sung: {}, early: 0, late: 0, timed: 0 });
    s.n++; s[r.status]++;
    if (r.dev != null && r.status !== "wrong") { s.dev += r.dev; s.devN++; }
    if (r.sung != null) s.sung[r.sung] = (s.sung[r.sung] || 0) + 1;
    if (r.timing) { s.timed++; if (r.timing === "early") s.early++; if (r.timing === "late") s.late++; }
  }
  return stats;
}

/** Merge stats of many sessions and find the trouble notes of a passage. */
export function troubleNotes(sessions, passageId, midi, { minTries = 3 } = {}) {
  const all = {};
  for (const ses of sessions) {
    const st = ses.passages?.[passageId]?.notes;
    if (!st) continue;
    for (const [i, s] of Object.entries(st)) {
      const a = (all[i] ??= { n: 0, good: 0, off: 0, wrong: 0, miss: 0, dev: 0, devN: 0, sung: {}, early: 0, late: 0, timed: 0 });
      for (const k of ["n", "good", "off", "wrong", "miss", "dev", "devN", "early", "late", "timed"]) a[k] += s[k] || 0;
      for (const [m, c] of Object.entries(s.sung || {})) a.sung[m] = (a.sung[m] || 0) + c;
    }
  }
  const out = [];
  for (const [i, a] of Object.entries(all)) {
    if (a.n < minTries) continue;
    const miss = (a.wrong + a.miss + 0.25 * a.off) / a.n;
    const notes = [];
    const [wm, wc] = Object.entries(a.sung).sort((x, y) => y[1] - x[1])[0] || [];
    const target = midi(+i);
    if (wc >= 3 && wc >= 0.3 * a.n) notes.push(`you often sing ${wrongName(+wm, target)} instead of ${pcName(target)}`);
    const avg = a.devN >= 4 ? a.dev / a.devN : 0;
    if (avg <= -25) notes.push(`consistently flat (${Math.round(avg)}¢)`);
    if (avg >= 25) notes.push(`consistently sharp (+${Math.round(avg)}¢)`);
    if (a.timed >= 4 && a.early / a.timed >= 0.4) notes.push("often early");
    if (a.timed >= 4 && a.late / a.timed >= 0.4) notes.push("often late");
    if (miss >= 0.35 || notes.length) out.push({ i: +i, miss, tries: a.n, notes, target });
  }
  return out.sort((x, y) => y.miss - x.miss);
}
