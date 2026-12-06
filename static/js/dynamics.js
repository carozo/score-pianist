// The "pianist's ear": turns voice loudness into a piano dynamic level (0..1).
//
// Musical rules it follows:
//  • Loudness is measured relative to *this singer's* calibrated soft/loud range.
//  • Fast-ish attack, slower release, so consonants and vibrato don't make the piano flicker.
//  • Look-ahead: in a crescendo/diminuendo the pianist leans slightly ahead of the voice.
//  • "Support" mode keeps the piano a step under the voice so it never covers it.
//  • In rests the pianist holds the phrase level, then drifts back to what the score asks for.
//  • The written dynamics are blended in by the "Follow voice" amount (0 = play the score, 1 = pure ear).

export const DYN_NAMES = [
  [0.17, "pp"], [0.28, "p"], [0.42, "mp"], [0.56, "mf"], [0.7, "f"], [0.84, "ff"], [1.01, "fff"],
];
export const dynName = (v) => DYN_NAMES.find(([lim]) => v < lim)[1];

export class DynamicsEngine {
  constructor() {
    this.calib = { quietDb: -50, loudDb: -18 };
    this.mode = "support";         // support | mirror | score
    this.follow = 0.75;            // 0..1
    this.anticipation = 0.5;       // 0..1
    this.headphones = false;
    this.bleedDb = -20;            // mic level of the piano relative to its own output (measured)
    this.reset();
  }

  reset() {
    this.dbSmooth = -90;
    this.voiceLevel = 0;
    this.singing = false;
    this.lastSungAt = -1e9;
    this.phraseLevel = null;
    this.out = null;
    this.hist = []; // [{time, level}] for trend
  }

  _cleanDb(db, pianoDb) {
    if (this.headphones || pianoDb == null || pianoDb < -80) return db;
    // Subtract the estimated piano bleed in the power domain.
    const p = 10 ** (db / 10) - 10 ** ((pianoDb + this.bleedDb) / 10);
    return p > 1e-12 ? 10 * Math.log10(p) : -120;
  }

  /**
   * @param now   seconds
   * @param dt    seconds since last call
   * @param frame {db, freq, clarity} from VoiceListener or null
   * @param pianoDb current piano output level (dBFS) for bleed compensation
   * @param scoreLevel written dynamic level from the score at the current position (0..1)
   */
  update(now, dt, frame, pianoDb, scoreLevel) {
    const { quietDb, loudDb } = this.calib;
    let voiced = false, db = -120;
    if (frame) {
      db = this._cleanDb(frame.db, pianoDb);
      const inRange = frame.freq > 70 && frame.freq < 1200;
      voiced = db > quietDb - 8 && frame.clarity > 0.55 && inRange;
    }
    if (voiced) this.lastSungAt = now;
    this.singing = now - this.lastSungAt < 0.25; // hangover bridges consonants

    if (this.singing && db > -100) {
      const tau = db > this.dbSmooth ? 0.06 : 0.35;
      this.dbSmooth += (db - this.dbSmooth) * (1 - Math.exp(-dt / tau));
      const lin = (this.dbSmooth - quietDb) / Math.max(6, loudDb - quietDb);
      this.voiceLevel = clamp(0.12 + 0.82 * lin, 0, 1);
      this.hist.push({ time: now, level: this.voiceLevel });
    }
    this.hist = this.hist.filter((h) => now - h.time < 0.6);
    const trend = slope(this.hist); // level units per second

    // What the voice is asking for
    let voiceTarget;
    const silence = now - this.lastSungAt;
    if (this.singing) {
      voiceTarget = this.voiceLevel + this.anticipation * clamp(trend, -1.5, 1.5) * 0.25;
      this.phraseLevel = voiceTarget;
    } else if (this.phraseLevel != null) {
      // hold the phrase for a moment, then relax toward the written dynamic
      const k = clamp((silence - 1.2) / 2.5, 0, 1);
      voiceTarget = this.phraseLevel + (scoreLevel - this.phraseLevel) * k;
    } else {
      voiceTarget = scoreLevel;
    }

    let target;
    if (this.mode === "score") target = scoreLevel;
    else {
      const shaped = this.mode === "support"
        ? (this.singing ? voiceTarget - 0.08 : voiceTarget) // stay under the singer; fill in rests
        : voiceTarget;
      target = scoreLevel + (shaped - scoreLevel) * this.follow;
    }
    target = clamp(target, 0.05, 1);

    // Rate-limit: a real pianist can't jump from pp to ff between two notes
    if (this.out == null) this.out = target;
    const maxStep = 1.6 * dt;
    this.out += clamp(target - this.out, -maxStep, maxStep);

    return {
      db, voiced, singing: this.singing, voiceLevel: this.voiceLevel, trend,
      target, level: this.out, velocity: 0.1 + 0.85 * this.out, name: dynName(this.out),
    };
  }
}

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
function slope(h) {
  if (h.length < 4) return 0;
  const n = h.length, mt = h.reduce((s, p) => s + p.time, 0) / n, ml = h.reduce((s, p) => s + p.level, 0) / n;
  let num = 0, den = 0;
  for (const p of h) { num += (p.time - mt) * (p.level - ml); den += (p.time - mt) ** 2; }
  return den > 0 ? num / den : 0;
}
