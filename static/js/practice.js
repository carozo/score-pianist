// Coloratura practice: passages, syllables/vowels, the practice plan, and the sound (live + offline).
import { tempoAt, valueAt, midiToName } from "./musicxml.js";
import { createChoir } from "./choir.js";

const Tone = globalThis.Tone;
const SALAMANDER = "https://tonejs.github.io/audio/salamander/";
const SAMPLE_NOTES = ["A0", "C1", "D#1", "F#1", "A1", "C2", "D#2", "F#2", "A2", "C3", "D#3", "F#3", "A3",
  "C4", "D#4", "F#4", "A4", "C5", "D#5", "F#5", "A5", "C6", "D#6", "F#6", "A6", "C7", "D#7", "F#7", "A7", "C8"];

export const TEMPOS = [0.5, 0.75, 0.9, 1];
/** What each kind of step asks of the singer, and why (shown in practice and in the video). */
export const EXPLAIN = {
  longShort: "Pairs of notes as long–short. Lean on the long note and let the short one spring into the next: every note gets placed on purpose.",
  shortLong: "Now short–long: the quick note leads into the long one. Together with long–short, each note gets its turn to be the long one.",
  regroup: (g) => `An accent every ${g} notes, across the beat. It stops you singing the run on autopilot: you have to know every single note.`,
  accentPulse: "A small accent on each beat, from the breath, not the throat. It anchors the run to the pulse, so it doesn't rush or blur.",
  staccato: "Short, separate notes, each with a light impulse from the breath. It builds agility and keeps the support active. Keep it light.",
  chain: "Backward chaining: start with the end, then add the chunk before it. You always finish on music you already know well. Start at the blue line.",
  vocalize: "Legato on the vowel: connect every note and keep the vowel the same from top to bottom. The tempo goes up step by step.",
  vowels: "Just the vowels of the words: keep each vowel through all its notes, as legato as on a single vowel.",
  lyrics: "With the words: keep the line as legato as on the vowels, consonants quick and light.",
};

export const VARIATIONS = [
  ["chain", "Backward chaining"], ["longShort", "Long–short (dotted)"], ["shortLong", "Short–long (dotted)"],
  ["regroup", "Regrouped"], ["accentPulse", "Accent on the beat"], ["staccato", "Staccato"],
];
export const DEFAULT_SETTINGS = {
  tempos: [0.5, 0.75, 0.9, 1],
  vocalize: true, vocalizeVowel: "A",   // VOCALIZE (A or O): the red letter shown
  vowels: false, lyrics: false,         // only offered when the passage has lyrics
  reps: 3, countIn: true, guide: true, piano: false, // no piano in coloratura practice: just the voice
  // learning variations: done first, at one slower tempo, `varReps` times each (then the legato tempo ladder)
  longShort: false, shortLong: false, regroup: false, accentPulse: false, staccato: false, chain: false,
  varTempo: 0.5, varReps: 3,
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

    const syl0 = (k) => syl[k] || { text: "", vowel: "", start: false };
    const textFor = (m, k) => (m.mode === "vocalize" ? st.vocalizeVowel : m.mode === "vowels" ? syl0(k).vowel : syl0(k).text);

    /** one step: `spec` = the notes to sing, [{k, t, dur, sound?, accent?, stacc?}] in written quarters */
    const addStep = (m, tf, label, spec, from, key) => {
      const spq = 60 / (writtenBpm * tf);
      const step = { passageId: passage.id, passageName: passage.name, mode: m.mode, tempo: tf, label, items: [], clicks: [],
        soundKey: [passage.id, tf, !!st.guide, !!st.countIn, !!st.piano, tempoScale, key].join("|") };
      const ek = String(key).startsWith("chain") ? "chain" : key === "legato" ? m.mode : key;
      step.explain = typeof EXPLAIN[ek] === "function" ? EXPLAIN[ek](groupBy) : EXPLAIN[ek] || "";
      if (String(key).startsWith("chain") && spec[0].k > 0) step.chainFrom = passage.a + spec[0].k;  // where this chunk starts
      step.t0 = clock;
      if (st.countIn) {
        const n = Math.max(1, Math.round(barQ / clickQ));
        for (let k = 0; k < n; k++) {
          const time = clock + k * clickQ * spq;
          step.clicks.push({ time, n: n - k });
          events.push({ type: "click", time, accent: k === 0, s: steps.length });
        }
        clock += n * clickQ * spq;
      }
      const at = (q) => clock + (q - from) * spq;
      step.play = clock;
      const end = Math.max(...spec.map((x) => x.t + x.dur));
      if (st.piano && key === "legato") for (const n of piano) {
        if (n.t < from - 1e-6 || n.t >= end - 1e-6) continue;
        const e2 = Math.min(n.t + n.dur, end + barQ * 0.5);
        events.push({ s: steps.length, type: "piano", time: at(n.t), dur: Math.max(0.05, (e2 - n.t) * spq * 0.97), midi: n.midi, vel: 0.1 + 0.85 * valueAt(dyn, n.t, 0.5) });
      }
      const articulated = spec.some((x) => x.accent != null || x.stacc);
      for (const x of spec) {
        step.items.push({ i: passage.a + x.k, start: at(x.t), end: at(x.t + x.dur), text: textFor(m, x.k), red: m.mode !== "lyrics",
          syl: !!syl0(x.k).start, accent: !!x.accent, stacc: !!x.stacc });
        if (!st.guide) events.push({ s: steps.length, type: "tick", time: at(x.t), accent: !!x.accent });  // no melody: a click on each note
        else events.push({ s: steps.length, type: "voice", time: at(x.t), midi: notes[x.k].midi, crisp: articulated,
          dur: Math.max(0.06, (x.sound ?? x.dur) * spq * (articulated ? 0.9 : 0.95)),
          vel: x.accent ? 1 : x.accent === false ? 0.42 : 0.65 });
      }
      clock = at(end) + 0.25;
      step.t1 = clock;
      steps.push(step);
      clock += gap;
    };

    // ---- learning variations first (they're for learning the notes), at one slower tempo, a few times each
    const base = () => notes.map((n, k) => ({ k, t: n.t, dur: n.dur }));
    const inBeat = (q) => Math.floor((q - qStart) / clickQ + 1e-6);
    const onBeat = (q) => Math.abs((q - qStart) / clickQ - Math.round((q - qStart) / clickQ)) < 1e-3;
    const dotted = (longFirst) => {
      const sp = base();
      for (let k = 0; k + 1 < sp.length; k++) {
        const x = sp[k], y = sp[k + 1], d = x.dur;
        if (Math.abs(y.dur - d) > 1e-6 || d > clickQ / 2 + 1e-6 || Math.abs(y.t - (x.t + d)) > 1e-6 || inBeat(x.t) !== inBeat(y.t)) continue;
        x.dur = longFirst ? d * 1.5 : d * 0.5; y.t = x.t + x.dur; y.dur = 2 * d - x.dur;
        k++;  // next pair
      }
      return sp;
    };
    const perBeat = (() => {  // how many notes the run usually has per beat (4 in 4s, 3 in triplets…)
      const c = {}; for (const n of notes) c[inBeat(n.t)] = (c[inBeat(n.t)] || 0) + 1;
      const f = {}; Object.values(c).forEach((v) => { if (v > 1) f[v] = (f[v] || 0) + 1; });
      return +Object.entries(f).sort((a, b) => b[1] - a[1])[0]?.[0] || 4;
    })();
    const groupBy = perBeat % 3 === 0 ? 4 : 3;  // regroup across the beat: 4s in 3s, 3s/6s in 4s
    const vm = modes[0];
    const vt = st.varTempo || 0.5, vr = Math.max(1, st.varReps || 3);
    const variations = [];
    if (st.longShort) variations.push(["longShort", "Long–short", dotted(true)]);
    if (st.shortLong) variations.push(["shortLong", "Short–long", dotted(false)]);
    if (st.regroup) {
      let c = 0;
      variations.push(["regroup", `Regrouped in ${groupBy}s`, base().map((x, k) => {
        if (k > 0 && notes[k - 1].dur >= clickQ - 1e-6) c = 0;  // start counting again after a long note
        return { ...x, accent: c++ % groupBy === 0 };
      })]);
    }
    if (st.accentPulse) variations.push(["accentPulse", "Accent on the beat", base().map((x) => ({ ...x, accent: onBeat(x.t) }))]);
    if (st.staccato) variations.push(["staccato", "Staccato", base().map((x) => ({ ...x, stacc: true, sound: Math.min(x.dur * 0.5, 0.5) }))]);
    if (st.chain) {
      // backward chaining: up to 4 chunks of about the same number of notes, each starting on a beat;
      // sing the last chunk, then the last two… then the whole run
      const starts = notes.map((n, k) => k).filter((k) => k > 0 && inBeat(notes[k].t) !== inBeat(notes[k - 1].t));
      const nChunks = Math.max(1, Math.min(4, Math.floor(notes.length / 4), starts.length + 1));
      const cuts = [0];
      for (let c = 1; c < nChunks; c++) {
        const target = (c * notes.length) / nChunks;
        const best = starts.filter((k) => k > cuts.at(-1)).sort((x, y) => Math.abs(x - target) - Math.abs(y - target))[0];
        if (best != null && best < notes.length - 1) cuts.push(best);
      }
      cuts.sort((x, y) => x - y);
      const nC = cuts.length;
      for (let c = nC - 1; c >= 0; c--) {
        const k0 = cuts[c];
        const from = qStart + inBeat(notes[k0].t) * clickQ;
        const spec = base().slice(k0);
        const label = c === 0 ? "Backward chaining · the whole run" : `Backward chaining · last ${nC - c} of ${nC}`;
        addStep(vm, vt, `${label} · ${pct(vt)} tempo`, spec, from, `chain${c}`);
      }
    }

    for (const [id, name, spec] of variations)
      for (let r = 0; r < vr; r++) addStep(vm, vt, `${name} · ${pct(vt)} tempo${vr > 1 ? ` · ${r + 1}/${vr}` : ""}`, spec, qStart, id);
    // ---- then legato, through the tempos; repeats ramp up: the slowest once, then one more per tempo, up to `reps`
    const repsAt = (ti) => Math.max(1, Math.min(st.reps || 1, ti + 1));
    for (const m of modes) for (const [ti, tf] of tempos.entries()) for (let r = 0, nr = repsAt(ti); r < nr; r++)
      addStep(m, tf, `${m.label} · ${pct(tf)} tempo${nr > 1 ? ` · ${r + 1}/${nr}` : ""}`, base(), qStart, "legato");
  }
  events.sort((a, b) => a.time - b.time);
  return { steps, events, total: clock };
}

// ---------------------------------------------------------------- sound
function makeInstruments(destination, { piano = false } = {}) {
  // the piano samples are only loaded when a piano is actually played (coloratura practice is voice only)
  let sampler = null, reverb = null;
  if (piano) {
    const urls = Object.fromEntries(SAMPLE_NOTES.map((n) => [n, n.replace("#", "s") + ".mp3"]));
    const out = new Tone.Volume(-4);
    reverb = new Tone.Reverb({ decay: 2.2, wet: 0.16 });
    sampler = new Tone.Sampler({ urls, baseUrl: SALAMANDER, release: 1.1 });
    sampler.chain(out, reverb, destination);
  }
  const choir = createChoir(destination, { volume: -8 });
  const click = new Tone.Synth({ oscillator: { type: "triangle" }, envelope: { attack: 0.001, decay: 0.06, sustain: 0, release: 0.02 }, volume: -6 });
  click.connect(destination);
  // a lighter, woodblock-like tick for each note when the melody is off (distinct from the count-in click)
  const tick = new Tone.MembraneSynth({ pitchDecay: 0.008, octaves: 2, envelope: { attack: 0.001, decay: 0.05, sustain: 0, release: 0.02 }, volume: -10 });
  tick.connect(destination);
  return { sampler, choir, click, tick, ready: Promise.all([reverb?.ready, choir.ready]) };
}

function play(inst, e, when) {
  if (e.type === "piano") inst.sampler?.triggerAttackRelease(midiToName(e.midi), e.dur, when, e.vel);
  else if (e.type === "voice") inst.choir.sing(midiToName(e.midi), e.dur, when, e.vel ?? 0.65, !!e.crisp);
  else if (e.type === "click") inst.click.triggerAttackRelease(e.accent ? "G6" : "C6", 0.03, when, e.accent ? 0.9 : 0.6);
  else if (e.type === "tick") inst.tick.triggerAttackRelease(e.accent ? "A6" : "E6", 0.02, when, e.accent ? 0.7 : 0.4);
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
  /** Plan time of what the singer is hearing right now (the audio clock, minus the output delay). */
  get heard() {
    if (!this.playing) return this.stoppedAt ?? 0;
    const raw = Tone.getContext().rawContext;
    return raw.currentTime - this.t0 - (raw.outputLatency || raw.baseLatency || 0);
  }
  /** Play a plan and resolve when it ends (or is stopped). */
  playToEnd(plan) {
    return new Promise(async (resolve) => {
      this.onEnd = () => resolve(true);
      this._stopResolve = () => resolve(false);
      await this.start(plan, 0);
    });
  }
  _tick() {
    const now = Tone.now(), horizon = now - this.t0 + 0.3;
    const ev = this.plan.events;
    while (this.idx < ev.length && ev[this.idx].time < horizon) {
      const e = ev[this.idx++];
      play(this.inst, e, Math.max(now, this.t0 + e.time));
    }
    if (now - this.t0 > this.plan.total + 0.5) { this._stopResolve = null; this.stop(); this.onEnd?.(); }
  }
  stop() {
    if (!this.playing) return;
    const r = this._stopResolve; this._stopResolve = null;
    setTimeout(() => r?.(), 0);
    this.stoppedAt = this.time;
    this.playing = false;
    clearInterval(this.timer);
    this.inst?.sampler?.releaseAll(Tone.now());
    this.inst?.choir.releaseAll(Tone.now());
  }
}

/** The whole practice sequence as a WAV (for the video). */
export async function renderPlan(plan, onProgress = () => {}) {
  // Steps that sound the same (same passage and tempo: only the vowel on screen changes, or a repeat) are
  // recorded once and copied, which is most of them. Each piece keeps a tail for the reverb/release.
  const SR = 44100, TAIL = 2.5;
  const piano = plan.events.some((e) => e.type === "piano");
  const byKey = new Map();
  plan.steps.forEach((st, i) => { if (!byKey.has(st.soundKey)) byKey.set(st.soundKey, i); });
  const total = Math.ceil((plan.total + 2) * SR);
  const out = [new Float32Array(total), new Float32Array(total)];
  let done = 0;
  for (const [key, first] of byKey) {
    const st = plan.steps[first];
    onProgress(0.05 + 0.85 * (done / byKey.size), `Recording the practice… ${done + 1}/${byKey.size}`);
    const evs = plan.events.filter((e) => e.s === first);
    const len = st.t1 - st.t0 + TAIL;
    const buf = await Tone.Offline(async () => {
      const inst = makeInstruments(Tone.getDestination(), { piano });
      await Promise.all([Tone.loaded(), inst.ready]);
      for (const e of evs) play(inst, e, Math.max(0, e.time - st.t0));
    }, len, 2, SR);
    const ab = buf.get();
    plan.steps.forEach((s2) => {
      if (s2.soundKey !== key) return;
      const at = Math.round(s2.t0 * SR);
      for (let c = 0; c < 2; c++) {
        const src = ab.getChannelData(Math.min(c, ab.numberOfChannels - 1)), dst = out[c];
        const n = Math.min(src.length, total - at);
        for (let i = 0; i < n; i++) dst[at + i] += src[i];
      }
    });
    done++;
  }
  onProgress(0.95, "Packing the audio…");
  return { numberOfChannels: 2, length: total, sampleRate: SR, getChannelData: (c) => out[c] };
}
