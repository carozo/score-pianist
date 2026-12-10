// Sampled grand piano (Salamander, via Tone.js) + a look-ahead scheduler whose velocity
// is decided at the last moment by the dynamics engine.
import { midiToName, tempoAt } from "./musicxml.js";
import { createChoir } from "./choir.js";

const Tone = globalThis.Tone;
const SALAMANDER = "https://tonejs.github.io/audio/salamander/";
const SAMPLE_NOTES = ["A0", "C1", "D#1", "F#1", "A1", "C2", "D#2", "F#2", "A2", "C3", "D#3", "F#3", "A3",
  "C4", "D#4", "F#4", "A4", "C5", "D#5", "F#5", "A5", "C6", "D#6", "F#6", "A6", "C7", "D#7", "F#7", "A7", "C8"];

export class Pianist {
  constructor() {
    this.ready = false;
    this.playing = false;
    this.notes = [];
    this.guideNotes = [];
    this.tempos = [{ t: 0, bpm: 90 }];
    this.tempoScale = 1;
    this.followFactor = 1;   // set by the score follower: your tempo / written tempo
    this.cap = Infinity;     // the follower can stop the piano at a vocal entrance
    this.catchUp = 0;        // beats to gain by playing a little faster (never by skipping notes)
    this.pos = 0;            // quarters
    this.nextIdx = 0;
    this.nextGuide = 0;
    this.onEnd = null;
    this.getVelocity = () => 0.5;
    this.guideVelocity = 0.6;
    this.lookahead = 0.25;   // schedule this far ahead, so a busy moment in the page never makes notes late
    this.recent = [];        // notes the piano just played, so the follower can ignore them in the mic
    this.wallClock = () => performance.now() / 1000;
  }

  async load() {
    const urls = Object.fromEntries(SAMPLE_NOTES.map((n) => [n, n.replace("#", "s") + ".mp3"]));
    // Softer notes on a real piano are darker: track a low-pass to velocity.
    this.tone = new Tone.Filter({ type: "lowpass", frequency: 9000, rolloff: -12 });
    this.meter = new Tone.Meter({ smoothing: 0.6 });
    this.out = new Tone.Volume(-4);
    this.reverb = new Tone.Reverb({ decay: 2.2, wet: 0.16 });
    await new Promise((resolve, reject) => {
      this.sampler = new Tone.Sampler({ urls, baseUrl: SALAMANDER, release: 1.1, onload: resolve, onerror: reject });
    });
    this.sampler.chain(this.tone, this.out, this.reverb, Tone.getDestination());
    this.out.connect(this.meter);
    // the practice guide sings the vocal line with a soft choir (also measured, for the mic's bleed filter)
    this.choir = createChoir(Tone.getDestination(), { volume: -12 });
    this.choir.output.connect(this.meter);
    await this.choir.ready;
    this.ready = true;
  }

  _remember(midi, when, dur = 0.5) {
    const wall = this.wallClock() + (when - Tone.now());
    this.recent.push({ midi, at: wall, end: wall + dur + 0.4 });
    if (this.recent.length > 64) this.recent.splice(0, this.recent.length - 64);
  }
  /** notes started between wall-clock times a and b */
  recentNotes(a, b) { return this.recent.filter((r) => r.at >= a && r.at <= b); }
  /** notes started before b that are still ringing after a */
  soundingNotes(a, b) { return this.recent.filter((r) => r.at <= b && r.end >= a); }

  get ctx() { return Tone.getContext().rawContext; }
  get levelDb() { const v = this.meter?.getValue(); return typeof v === "number" ? v : -120; }
  writtenBpmAt(q) { return tempoAt(this.tempos, q) * this.tempoScale; }
  get bpm() { return this.writtenBpmAt(this.pos) * this.followFactor; }

  /** catch up by `beats` by playing slightly faster for a moment. Every note is still played. */
  catchUpBy(beats) { this.catchUp = Math.max(this.catchUp, beats); }

  /** holds: [{q}] places where the piano part has a fermata (q = where the held note/rest ends) */
  setScore(notes, tempos, guideNotes = [], holds = []) {
    this.holds = [...holds].sort((a, b) => a.q - b.q);
    this.notes = [...notes].sort((a, b) => a.t - b.t);
    this.guideNotes = [...guideNotes].sort((a, b) => a.t - b.t);
    this.tempos = tempos;
    this.seek(0);
  }

  seek(q) {
    this.pos = q;
    this.catchUp = 0;
    this.holdUntil = 0;
    (this.holds || []).forEach((h) => (h.done = h.q <= q + 1e-6));
    this.nextIdx = this.notes.findIndex((n) => n.t >= q - 1e-6);
    if (this.nextIdx < 0) this.nextIdx = this.notes.length;
    this.nextGuide = this.guideNotes.findIndex((n) => n.t >= q - 1e-6);
    if (this.nextGuide < 0) this.nextGuide = this.guideNotes.length;
  }

  async play(fromQ = this.pos) {
    await Tone.start();
    this.seek(fromQ);
    this.playing = true;
    this.lastTime = Tone.now();
    clearInterval(this.timer);
    this.timer = setInterval(() => this._tick(), 20);
  }

  stop() {
    this.playing = false;
    clearInterval(this.timer);
    this.sampler?.releaseAll(Tone.now() + 0.05);
    this.choir?.releaseAll(Tone.now() + 0.05);
  }

  _tick() {
    const now = Tone.now();
    const dt = now - this.lastTime;
    this.lastTime = now;
    // catching up = up to 30 % faster for a moment, easing off as the gap closes
    const boost = this.catchUp > 0.01 ? Math.min(0.3, 0.06 + this.catchUp * 0.5) : 0;
    const spq = 60 / this.bpm / (1 + boost); // seconds per quarter (right now)
    const before = this.pos;
    if (now < (this.holdUntil || 0)) {
      // holding a fermata in the piano part: time stands still, the held notes ring on
    } else {
      let next = Math.min(this.pos + dt / spq, this.cap);
      const h = (this.holds || []).find((x) => !x.done && x.q > this.pos - 1e-6 && x.q <= next + 1e-6);
      if (h) {
        h.done = true; next = h.q;
        // about as long again as written, between 0.8 and 3 s
        this.holdUntil = now + Math.max(0.8, Math.min(3, (h.dur || 1) * spq));
      }
      this.pos = next;
    }
    if (boost) this.catchUp = Math.max(0, this.catchUp - (this.pos - before) * (boost / (1 + boost)));
    const horizon = Math.min(this.pos + this.lookahead / spq, this.cap - 1e-6);

    const vel = this.getVelocity();
    // Brightness follows dynamics
    this.tone.frequency.rampTo(1800 + 9000 * vel * vel, 0.08);

    const due = [];
    while (this.nextIdx < this.notes.length && this.notes[this.nextIdx].t < horizon) due.push(this.notes[this.nextIdx++]);
    // Voice the chord: top note sings a little, inner voices recede
    const byOnset = new Map();
    for (const n of due) (byOnset.get(n.t) || byOnset.set(n.t, []).get(n.t)).push(n);
    for (const [t, group] of byOnset) {
      const top = Math.max(...group.map((n) => n.midi));
      const bottom = Math.min(...group.map((n) => n.midi));
      const when = now + Math.max(0, (t - this.pos) * spq);
      for (const n of group) {
        const shade = n.midi === top ? 1.06 : n.midi === bottom ? 1.0 : 0.88;
        const v = Math.min(1, vel * shade * (0.97 + Math.random() * 0.06));
        const held = (this.holds || []).some((x) => Math.abs(x.q - (n.t + n.dur)) < 0.05 && !x.rest);
        const ring = n.dur * spq * 0.97 + (held ? 3 : 0); // notes under a fermata ring through the hold
        this.sampler.triggerAttackRelease(midiToName(n.midi), Math.max(0.05, ring), when, v);
        this._remember(n.midi, when, n.dur * spq);
      }
    }
    while (this.nextGuide < this.guideNotes.length && this.guideNotes[this.nextGuide].t < horizon) {
      const n = this.guideNotes[this.nextGuide++];
      const when = now + Math.max(0, (n.t - this.pos) * spq);
      this.choir.sing(midiToName(n.midi), n.dur * spq * 0.95, when, this.guideVelocity);
      this._remember(n.midi, when, n.dur * spq);
    }
    if (this.nextIdx >= this.notes.length && this.nextGuide >= this.guideNotes.length && this.pos > this.endQ) {
      this.stop();
      this.onEnd?.();
    }
  }

  set length(q) { this.endQ = q; }

  // Play a few chords so we can measure how much piano leaks into the mic.
  async playBleedProbe(seconds = 2.5) {
    await Tone.start();
    const now = Tone.now() + 0.05;
    const chords = [["C3", "G3", "E4", "C5"], ["F2", "C4", "A4"], ["G2", "D4", "B4"], ["C3", "E4", "G4", "C5"]];
    chords.forEach((c, i) => c.forEach((n) => this.sampler.triggerAttackRelease(n, seconds / 4, now + (i * seconds) / 4, 0.6)));
  }
}
