// Coloratura practice: passages, syllables/vowels, the practice plan, and the sound (live + offline).
import { tempoAt, valueAt, midiToName } from "./musicxml.js";
import { createChoir } from "./choir.js";

const Tone = globalThis.Tone;
const SALAMANDER = "https://tonejs.github.io/audio/salamander/";
const SAMPLE_NOTES = ["A0", "C1", "D#1", "F#1", "A1", "C2", "D#2", "F#2", "A2", "C3", "D#3", "F#3", "A3",
  "C4", "D#4", "F#4", "A4", "C5", "D#5", "F#5", "A5", "C6", "D#6", "F#6", "A6", "C7", "D#7", "F#7", "A7", "C8"];

export const TEMPOS = [0.5, 0.75, 0.9, 1];
export const DEFAULT_SETTINGS = {
  tempos: [0.5, 0.75, 0.9, 1],
  vocalize: true, vocalizeVowel: "A",   // VOCALIZE (A or O): the red letter shown
  vowels: false, lyrics: false,         // only offered when the passage has lyrics
  reps: 3, countIn: true, guide: true, piano: false, // no piano in coloratura practice: just the voice
};

// ---------------------------------------------------------------- the vocal line as single notes
/** Vocal notes in time order, one per onset (top note of a chord), keeping their written position. */
export function vocalEvents(part) {
  const byT = new Map();
  for (const n of part.notes) if (!byT.has(n.t) || byT.get(n.t).midi < n.midi) byT.set(n.t, n);
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

// ---------------------------------------------------------------- syllables & vowels
const VOWEL_BASE = { a: "A", á: "A", à: "A", â: "A", ä: "A", e: "E", é: "E", è: "E", ê: "E", ë: "E", i: "I", í: "I", ì: "I", î: "I", ï: "I",
  o: "O", ó: "O", ò: "O", ô: "O", ö: "O", u: "U", ú: "U", ù: "U", û: "U", ü: "U" };
const STRENGTH = { A: 3, O: 2, E: 2, I: 1, U: 1 };

/** The vowel a syllable is sung on: "glo" → O, "ria" → A, "fui" → I, "ciel" → E. */
export function vowelOf(syllable) {
  const s = (syllable || "").toLowerCase();
  const found = [...s].map((c, i) => ({ c, i, v: VOWEL_BASE[c] })).filter((x) => x.v);
  if (!found.length) return s.endsWith("y") ? "I" : "";
  if (found.length === 1) return found[0].v;
  const accented = found.find((x) => "áéíóúàèìòù".includes(x.c));
  if (accented) return accented.v;
  // "gu"/"qu" + vowel: the u is silent
  const real = found.filter((x) => !(x.c === "u" && (s[x.i - 1] === "q" || s[x.i - 1] === "g") && x.i + 1 < s.length && VOWEL_BASE[s[x.i + 1]]));
  const pool = real.length ? real : found;
  const strong = pool.filter((x) => STRENGTH[x.v] >= 2);
  if (strong.length) return strong[0].v;      // diphthong: the open vowel carries the note
  return pool[pool.length - 1].v;             // two closed vowels (iu / ui): the second one
}

/**
 * Syllable sung on each note of the passage.
 * typed lyrics: "glo*12 ri a" (syllable held over 12 notes), "_" = hold the previous syllable one more note,
 * "a-ma-re" hyphens split syllables; the last syllable is held over any notes left.
 * Otherwise the lyrics written in the score are used (held through melismas).
 */
export function passageSyllables(evs, passage) {
  const notes = evs.slice(passage.a, passage.b + 1);
  const typed = (passage.lyrics || "").trim();
  if (typed) {
    const out = [];
    for (const tok of typed.split(/[\s\-–]+/).filter(Boolean)) {
      if (tok === "_") { out.push(out.length ? { ...out.at(-1), start: false } : { text: "", start: true }); continue; }
      const m = tok.match(/^(.*?)\*(\d+)$/);
      const text = m ? m[1] : tok, count = m ? Math.max(1, +m[2]) : 1;
      for (let k = 0; k < count; k++) out.push({ text, start: k === 0 });
    }
    while (out.length < notes.length && out.length) out.push({ ...out.at(-1), start: false });
    return out.slice(0, notes.length).map((x) => ({ ...x, vowel: vowelOf(x.text) }));
  }
  // from the score
  let current = null;
  for (let i = passage.a - 1; i >= 0 && !current; i--) if (evs[i].lyric) current = evs[i].lyric.text;
  const out = notes.map((n) => {
    if (n.lyric) { current = n.lyric.text; return { text: current, start: true }; }
    return { text: current || "", start: false };
  });
  return out.map((x) => ({ ...x, vowel: vowelOf(x.text) }));
}

export const passageHasLyrics = (evs, p) => passageSyllables(evs, p).some((x) => x.text);

// ---------------------------------------------------------------- the plan
const pct = (t) => `${Math.round(t * 100)}%`;

/** Settings for one passage: the global ones unless the passage overrides them. */
export const settingsFor = (passage, global) => ({ ...DEFAULT_SETTINGS, ...global, ...(passage.override || {}) });

/**
 * Build the practice plan for a list of passages.
 * For every vocalization mode, every selected tempo (slow → fast), `reps` times.
 * Returns {steps, total, events: [{type: piano|voice|click, time, ...}]}
 */
export function buildPlan(score, { voicePart, pianoParts, passages, global, tempoScale = 1, gap = 1.4 }) {
  const evs = vocalEvents(voicePart);
  const dyn = pianoParts.find((p) => p.dynamics?.length)?.dynamics || voicePart.dynamics || [];
  const piano = pianoParts.flatMap((p) => p.notes).sort((a, b) => a.t - b.t);
  const ms = score.measureStarts;
  const barAt = (q) => { let k = 0; for (let i = 0; i < ms.length; i++) if (ms[i].t <= q + 1e-6) k = i; return k; };
  const steps = [], events = [];
  let clock = 0.5;

  for (const passage of passages) {
    const st = settingsFor(passage, global);
    const syl = passageSyllables(evs, passage);
    const hasLyrics = syl.some((x) => x.text);
    const modes = [];
    if (st.vocalize) modes.push({ mode: "vocalize", label: `Vocalize on ${st.vocalizeVowel}` });
    if (st.vowels && hasLyrics) modes.push({ mode: "vowels", label: "Just the vowels" });
    if (st.lyrics && hasLyrics) modes.push({ mode: "lyrics", label: "Full lyrics" });
    if (!modes.length) modes.push({ mode: "vocalize", label: `Vocalize on ${st.vocalizeVowel}` });
    const tempos = [...(st.tempos?.length ? st.tempos : [1])].sort((a, b) => a - b);

    const notes = evs.slice(passage.a, passage.b + 1);
    if (!notes.length) continue;
    const first = notes[0], last = notes.at(-1);
    const bar = ms[barAt(first.t)];
    const qStart = bar.t;                                   // from the downbeat of the passage's first bar
    const qEnd = last.t + last.dur;
    const compound = bar.tsType === 8 && bar.tsBeats % 3 === 0;
    const clickQ = compound ? 1.5 : bar.tsType ? 4 / bar.tsType : 1;
    const barQ = bar.ts || bar.len || 4;
    const writtenBpm = tempoAt(score.tempos, qStart) * tempoScale;

    // repeats ramp up: the slowest tempo once, then one more for each faster tempo, up to `reps` (3)
    const repsAt = (ti) => Math.max(1, Math.min(st.reps || 1, ti + 1));
    for (const m of modes) for (const [ti, tf] of tempos.entries()) for (let r = 0, nr = repsAt(ti); r < nr; r++) {
      const spq = 60 / (writtenBpm * tf);
      const step = { passageId: passage.id, passageName: passage.name, mode: m.mode, tempo: tf,
        label: `${m.label} · ${pct(tf)} tempo${nr > 1 ? ` · ${r + 1}/${nr}` : ""}`, items: [], clicks: [] };
      step.t0 = clock;
      if (st.countIn) {
        const n = Math.max(1, Math.round(barQ / clickQ));
        for (let k = 0; k < n; k++) {
          const time = clock + k * clickQ * spq;
          step.clicks.push({ time, n: n - k });
          events.push({ type: "click", time, accent: k === 0 });
        }
        clock += n * clickQ * spq;
      }
      const at = (q) => clock + (q - qStart) * spq;
      step.play = clock;
      if (st.piano) for (const n of piano) {
        if (n.t < qStart - 1e-6 || n.t >= qEnd - 1e-6) continue;
        const end = Math.min(n.t + n.dur, qEnd + barQ * 0.5);
        events.push({ type: "piano", time: at(n.t), dur: Math.max(0.05, (end - n.t) * spq * 0.97), midi: n.midi, vel: 0.1 + 0.85 * valueAt(dyn, n.t, 0.5) });
      }
      notes.forEach((n, k) => {
        const s = syl[k] || { text: "", vowel: "" };
        const text = m.mode === "vocalize" ? st.vocalizeVowel : m.mode === "vowels" ? s.vowel : s.text;
        step.items.push({ i: passage.a + k, start: at(n.t), end: at(n.t + n.dur), text, red: m.mode !== "lyrics", syl: !!s.start });
        if (st.guide) events.push({ type: "voice", time: at(n.t), dur: Math.max(0.08, n.dur * spq * 0.95), midi: n.midi });
      });
      clock = at(qEnd) + 0.25;
      step.t1 = clock;
      steps.push(step);
      clock += gap;
    }
  }
  events.sort((a, b) => a.time - b.time);
  return { steps, events, total: clock };
}

// ---------------------------------------------------------------- sound
function makeInstruments(destination) {
  const urls = Object.fromEntries(SAMPLE_NOTES.map((n) => [n, n.replace("#", "s") + ".mp3"]));
  const out = new Tone.Volume(-4);
  const reverb = new Tone.Reverb({ decay: 2.2, wet: 0.16 });
  const sampler = new Tone.Sampler({ urls, baseUrl: SALAMANDER, release: 1.1 });
  sampler.chain(out, reverb, destination);
  const choir = createChoir(destination, { volume: -8 });
  const click = new Tone.Synth({ oscillator: { type: "triangle" }, envelope: { attack: 0.001, decay: 0.06, sustain: 0, release: 0.02 }, volume: -6 });
  click.connect(destination);
  return { sampler, choir, click, ready: Promise.all([reverb.ready, choir.ready]) };
}

function play(inst, e, when) {
  if (e.type === "piano") inst.sampler.triggerAttackRelease(midiToName(e.midi), e.dur, when, e.vel);
  else if (e.type === "voice") inst.choir.sing(midiToName(e.midi), e.dur, when, 0.65);
  else if (e.type === "click") inst.click.triggerAttackRelease(e.accent ? "G6" : "C6", 0.03, when, e.accent ? 0.9 : 0.6);
}

/** Live player with a small look-ahead scheduler (stops cleanly, nothing left queued). */
export class PracticePlayer {
  constructor() { this.inst = null; this.playing = false; }
  async load() {
    if (this.inst) return;
    await Tone.start();
    this.inst = makeInstruments(Tone.getDestination());
    await Promise.all([Tone.loaded(), this.inst.ready]);
  }
  async start(plan, fromTime = 0) {
    await this.load();
    this.stop();
    this.plan = plan;
    this.t0 = Tone.now() + 0.15 - fromTime;
    this.idx = plan.events.findIndex((e) => e.time >= fromTime);
    if (this.idx < 0) this.idx = plan.events.length;
    this.playing = true;
    this.timer = setInterval(() => this._tick(), 25);
  }
  get time() { return this.playing ? Tone.now() - this.t0 : this.stoppedAt ?? 0; }
  _tick() {
    const now = Tone.now(), horizon = now - this.t0 + 0.3;
    const ev = this.plan.events;
    while (this.idx < ev.length && ev[this.idx].time < horizon) {
      const e = ev[this.idx++];
      play(this.inst, e, Math.max(now, this.t0 + e.time));
    }
    if (now - this.t0 > this.plan.total + 0.5) { this.stop(); this.onEnd?.(); }
  }
  stop() {
    if (!this.playing) return;
    this.stoppedAt = this.time;
    this.playing = false;
    clearInterval(this.timer);
    this.inst?.sampler.releaseAll(Tone.now());
    this.inst?.choir.releaseAll(Tone.now());
  }
}

/** The whole practice sequence as a WAV (for the video). */
export async function renderPlan(plan, onProgress = () => {}) {
  onProgress(0.05, "Recording the practice…");
  const buf = await Tone.Offline(async () => {
    const inst = makeInstruments(Tone.getDestination());
    await Promise.all([Tone.loaded(), inst.ready]);
    for (const e of plan.events) play(inst, e, e.time);
  }, plan.total + 2, 2, 44100);
  onProgress(0.9, "Packing the audio…");
  return buf.get();
}
