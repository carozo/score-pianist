// Score following: figure out *where in the vocal line* the singer is, and steer the piano.
//
//   mic frames ──► NoteSegmenter (vibrato-proof) ──► sung onsets {time, midi}
//                                                        │  (drop onsets that are just the piano bleeding into the mic)
//   vocal part notes ─────────────────────────► ScoreFollower  (pitch + order + timing window)
//                                                        │
//                       tempo estimate, gentle position correction, "wait / hold" cap
//                                                        ▼
//                                                     Pianist
//
// Design rule: when in doubt, do nothing. A wrong jump is far worse than a slightly late piano,
// so big corrections need two notes that agree, and an unmatched singer never freezes the piano.
//
// Modes
//   flow : the piano keeps its own steady tempo (the Tempo slider). It *speeds up* only when you
//          lead, i.e. your notes start before the piano gets there. It never drags behind a late singer;
//          instead it *waits* for you where a real accompanist would: entrances after a rest,
//          fermatas / breath marks, rit. / colla voce, long held notes, and where the piano is silent.
//   wait : never plays a vocal note's beat before you sing it (recitative, first read-throughs).
//   off  : fixed tempo.

const STRETCH_WORDS = /\b(rit|ritard|ritenuto|rall|allarg|colla voce|col canto|ad lib|a piacere|senza (tempo|misura)|recit|morendo|calando|smorz|lunga|fermata|cédez|retenu)/i;

const midiOf = (f) => 69 + 12 * Math.log2(f / 440);
const SMOOTH = 9;        // frames (≈180 ms) — one full vibrato cycle (5–7 Hz), so vibrato averages out
const CHANGE_ST = 0.8;   // semitones away from the current note to count as a new note
const CHANGE_FRAMES = 3;

/** Turns 50 Hz pitch frames into note onsets, ignoring vibrato and scoops. */
export class NoteSegmenter {
  constructor() { this.reset(); }
  reset() {
    this.cur = null;        // {midi, start, frames: []}
    this.raw = [];          // recent voiced midi values (for smoothing)
    this.pending = [];
    this.unvoicedSince = null;
    this.silenceBefore = 10;
    this.dbHist = [];
  }

  push(time, frame, voiced) {
    this.dbHist.push(frame?.db ?? -120); if (this.dbHist.length > 6) this.dbHist.shift();
    if (!voiced || !frame?.freq) {
      if (this.unvoicedSince == null) this.unvoicedSince = time;
      // a consonant/breath gap (≥ 2 frames) means the next sound is a new syllable, even on the same pitch
      if (time - this.unvoicedSince > 0.03) { this.cur = null; this.pending = []; this.raw = []; }
      return null;
    }
    const gapEnded = this.unvoicedSince != null;
    if (gapEnded && !this.cur) this.silenceBefore = time - this.unvoicedSince;
    this.unvoicedSince = null;
    const m = midiOf(frame.freq);
    if (!isFinite(m)) return null;
    this.raw.push(m); if (this.raw.length > SMOOTH) this.raw.shift();
    const sm = trimmedMean(this.raw);

    if (!this.cur) {
      // fresh attack: singers often scoop into the note, so take the pitch from frames 3–5, time from frame 1
      this.pending.push({ t: time - 0.025, m });
      if (this.pending.length < 5) return null;
      const nm = median(this.pending.slice(2).map((x) => x.m));
      this.cur = { midi: nm, start: this.pending[0].t, frames: this.pending.map((x) => x.m) };
      this.pending = [];
      return { time: this.cur.start, midi: nm, kind: "attack", silenceBefore: this.silenceBefore ?? 10 };
    }
    if (Math.abs(sm - this.cur.midi) > CHANGE_ST) {
      this.pending.push({ t: time - 0.09, m: sm });
      const p = this.pending;
      if (p.length >= CHANGE_FRAMES) {
        // wait until the pitch has *settled* (not mid-slide), then date the onset from where it left
        const last = p.slice(-CHANGE_FRAMES).map((x) => x.m);
        const same = last.every((x) => Math.sign(x - this.cur.midi) === Math.sign(last[0] - this.cur.midi));
        if (same && Math.max(...last) - Math.min(...last) < 0.3) {
          const nm = median(last);
          this.cur = { midi: nm, start: p[0].t, frames: [...last] };
          this.pending = [];
          return { time: this.cur.start, midi: nm, kind: "change", silenceBefore: 0 };
        }
        if (p.length > 15) this.pending.shift();
      }
      return null;
    }
    this.pending = [];
    this.cur.frames.push(sm); if (this.cur.frames.length > 50) this.cur.frames.shift();
    this.cur.midi = median(this.cur.frames.slice(-25));
    // same pitch re-articulated ("la-la" on one note): a clear dip in level, then back up
    const h = this.dbHist;
    if (!gapEnded && h.length >= 6 && time - this.cur.start > 0.2) {
      const dip = Math.min(h[2], h[3]), before = Math.max(h[0], h[1]), now = h[5];
      if (before - dip > 9 && now - dip > 9) {
        this.cur = { midi: sm, start: time - 0.04, frames: [sm] };
        this.dbHist = [now];
        return { time: this.cur.start, midi: sm, kind: "repeat", silenceBefore: 0 };
      }
    }
    return null;
  }

  get sustaining() { return this.cur ? this.cur.midi : null; }
}

export class ScoreFollower {
  constructor(pianist) {
    this.pianist = pianist;
    this.mode = "flow";
    this.headphones = false;
    this.seg = new NoteSegmenter();
    this.events = [];
    this.log = [];
    this.reset(0);
  }

  /**
   * @param notes   vocal line [{t, dur, midi, fermata?, breath?}]
   * @param context {piano: [notes], words: [{t, text}]}
   */
  setEvents(notes, { piano = [], words = [], voiceFermatas = [], pianoFermatas = [] } = {}) {
    const byT = new Map();
    for (const n of notes) if (!byT.has(n.t) || byT.get(n.t).midi < n.midi) byT.set(n.t, n);
    const evs = [...byT.values()].sort((a, b) => a.t - b.t).map((n) => ({ ...n }));
    const durs = evs.map((e) => e.dur).sort((a, b) => a - b);
    const medDur = durs[Math.floor(durs.length / 2)] || 1;
    evs.forEach((e, j) => {
      const r = waitReason(evs, j, piano, words, medDur, voiceFermatas, pianoFermatas);
      e.wait = r?.[0] || null; e.strong = !!r?.[1];
    });
    this.events = evs;
    this.waitCount = evs.filter((e) => e.wait).length;
    this.reset(this.pianist.pos ?? 0);
  }

  reset(startQ) {
    this.seg?.reset();
    this.idx = -1;
    for (let i = 0; i < this.events.length; i++) if (this.events[i].t < startQ - 1e-6) this.idx = i;
    this.startQ = startQ;
    this.matches = [];
    this.misses = 0;
    this.octave = null;       // learned octave offset (e.g. tenor reading treble clef)
    this.factor = 1;
    this.leadCount = 0;       // consecutive notes where you were ahead of the piano
    this.singerFactor = 1;    // your own tempo / written (used to predict where you are, not to drive the piano)
    if (this.pianist) this.pianist.followFactor = 1;
    this.state = "idle";
    this.lastMatchAt = -1e9;
    this.holding = false;
    this.lastOnset = null;
    this.tentative = null;    // an unconfirmed far match waiting for a second note to agree
    this.entranceGiveUp = false;
    this.giveUpAt = -Infinity;
    this.fermataReleased = false;
    this.singingSince = null;
    this.lastVoicedAt = -1e9;
    this._applyCap();
  }

  _log(msg) {
    this.log.push(msg);
    if (this.log.length > 40) this.log.shift();
  }

  get next() { return this.events[this.idx + 1]; }
  get current() { return this.events[this.idx]; }
  _spq(q) { return 60 / (this.pianist.writtenBpmAt(q) * this.factor); }
  _singerSpq(q) { return 60 / (this.pianist.writtenBpmAt(q) * this.singerFactor); }

  _pitchDist(sung, written) {
    let best = Infinity;
    const offs = this.octave == null ? [0, -12, 12, -24, 24] : [this.octave, this.octave - 12, this.octave + 12];
    for (const k of offs) {
      const d = Math.abs(sung - (written + k)) + (this.octave != null && k !== this.octave ? 0.5 : 0);
      if (d < best) best = d;
    }
    return best;
  }

  /** score position the piano/singer should be at, at time T */
  _expectedQ(T, now) {
    const m = this.matches.at(-1);
    if (!m) return this.pianist.pos - (now - T) / this._spq(this.pianist.pos);
    const q = m.q + (T - m.T) / this._singerSpq(m.q);
    // you can't be past the next entrance/pause without singing it (rests don't advance you)
    const w = this.events.find((e, j) => j > this.idx && e.wait);
    return w ? Math.min(q, w.t) : q;
  }

  _applyCap() {
    const p = this.pianist;
    if (!p) return;
    const nx = this.next;
    if (this.mode === "off" || !nx) { p.cap = Infinity; return; }
    // giving up on placing you only skips minor wait points, never the important ones
    const nextStrong = () => this.events.find((e, j) => j > this.idx && e.strong && e.t > this.giveUpAt + 1e-6 && e.t >= p.pos - 1e-6);
    let cap;
    if (this.mode === "wait") cap = this.entranceGiveUp ? nextStrong()?.t ?? Infinity : nx.t;
    else if (this.entranceGiveUp) cap = nextStrong()?.t ?? Infinity;
    else if (!this.matches.length) cap = nx.t;
    else cap = this._flowCap(nx);
    // a fermata in your line: the piano holds the end of it until you release it or move on
    const cur = this.current;
    if (cur?.fermata && !this.fermataReleased && this.lastOnset?.matched === this.idx) cap = Math.min(cap, cur.t + cur.dur);
    if (cap < p.pos - 1e-6) cap = Infinity; // never yank the piano backwards
    p.cap = cap;
  }

  _flowCap(nx) {
    const p = this.pianist;
    // …but skip wait points you've probably already passed (we may just have missed a note)
    const youQ = this._expectedQ(this._now ?? 0, this._now ?? 0);
    const firstWait = this.events.findIndex((e, j) => j > this.idx && e.wait);
    const w = this.events.find((e, j) => j > this.idx && e.wait && e.t >= p.pos - 1e-6 &&
      (j === firstWait && this.misses < 2 || j === this.idx + 1 || e.strong || e.t > youQ + 0.25));
    return w ? w.t : Infinity;
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === "off") { this.factor = 1; this.pianist.followFactor = 1; this.holding = false; }
    this._applyCap();
  }

  update(now, frame, voiced, listening = true) {
    const p = this.pianist;
    this._now = now;
    if (this.mode === "off" || !this.events.length) { this.state = "off"; p.cap = Infinity; return this.status(); }
    if (!listening) { this.state = "nomic"; p.cap = Infinity; return this.status(); }

    // "unplaced singing" clock: you're singing, but not the note we think you're on
    const sus = this.seg.sustaining;
    const onKnownNote = sus != null && this.current && this._pitchDist(sus, this.current.midi) < 1;
    if (voiced) this.lastVoicedAt = now;
    if (voiced && !onKnownNote) this.singingSince ??= now;
    else if (onKnownNote || now - this.lastVoicedAt > 0.3) this.singingSince = null;

    const onset = this.seg.push(now, frame, voiced);
    if (onset) this._onOnset(onset, now);

    const nx = this.next;
    const cur = this.current;
    if (cur?.fermata && !this.fermataReleased && this.lastOnset?.matched === this.idx && !voiced && now - this.lastVoicedAt > 0.25) {
      this.fermataReleased = true; this._log(`you released the fermata on ${name(cur.midi)}`);
    }
    // Never freeze forever: if you've been singing ~1.5 s at a wait point and nothing matched, go on.
    if (p.playing && p.pos >= p.cap - 1e-3 && this.singingSince != null
        && now - this.singingSince > 2 && now - this.lastMatchAt > 2 && !this.entranceGiveUp) {
      this.entranceGiveUp = true;
      this.giveUpAt = p.cap;
      this._log("couldn't place your singing: continuing to the next entrance / fermata");
    }
    this._applyCap();

    if (nx && p.playing && p.pos >= p.cap - 1e-3) this.state = this.matches.length ? "waiting" : "entrance";
    else if (this.misses >= 4) this.state = "lost";
    else if (now - this.lastMatchAt < 2.5) this.state = "following";
    else this.state = p.playing ? "listening" : "idle";
    return this.status();
  }

  _isBleed(o) {
    if (this.headphones) return false;
    // while the piano waits for your entrance, anything it's still ringing is suspect;
    // otherwise only notes it *just* struck (dense accompaniments ring every pitch class)
    const waiting = this.pianist.pos >= this.pianist.cap - 0.05;
    const recent = (waiting ? this.pianist.soundingNotes?.(o.time - 0.08, o.time + 0.35) : this.pianist.recentNotes?.(o.time - 0.08, o.time + 0.35)) || [];
    return recent.some((r) => { const d = Math.abs(((o.midi - r.midi) % 12 + 12) % 12); return Math.min(d, 12 - d) < 0.6; });
  }

  _onOnset(o, now) {
    this.lastOnset = { ...o, matched: null };
    const evs = this.events;
    if (this._isBleed(o)) {
      // could be you, could be the piano in the mic: only trust it if it's exactly the note we expect next
      const nx = this.next, waiting = this.pianist.pos >= this.pianist.cap - 0.05;
      if (waiting || !(nx && this._pitchDist(o.midi, nx.midi) < 0.6 && this.matches.length)) { this._log(`ignored ${name(o.midi)} (piano in the mic?)`); return; }
    }
    const lost = this.misses >= 4;
    // when lost, trust the piano's clock (it kept going at your tempo) rather than the last match
    const pianoQ = this.pianist.pos - (now - o.time) / this._spq(this.pianist.pos);
    const expected = lost ? pianoQ : this._expectedQ(o.time, now);
    const span = this.idx < 0 || !this.matches.length ? 8 : 3;
    const cands = [];
    let from = this.idx + 1, to = Math.min(evs.length - 1, this.idx + span);
    if (lost) {
      from = Math.max(0, evs.findIndex((e) => e.t >= pianoQ - 4)); to = evs.findLastIndex((e) => e.t <= pianoQ + 4);
    }
    for (let j = from; j <= to; j++) {
      const pd = this._pitchDist(o.midi, evs[j].midi);
      if (pd > 1.0) continue;
      const restBefore = j > 0 ? evs[j].t - (evs[j - 1].t + evs[j - 1].dur) : Infinity;
      if (restBefore >= 0.5 && (o.silenceBefore ?? 10) < 0.15) continue; // entrances start from silence
      const dq = evs[j].t - expected; // + : that note is later in the score than where we think you are
      if (this.matches.length && (dq > 2.5 || dq < -4)) continue; // implausible timing
      const skip = lost ? Math.round(Math.abs(dq)) : j - this.idx - 1;
      const cost = pd + 0.8 * skip + (this.matches.length ? Math.min(1.5, Math.abs(dq) * 0.3) : 0);
      cands.push({ j, cost, pd, skip, dq });
    }
    cands.sort((a, b) => a.cost - b.cost);
    let best = cands[0];
    // a pending guess + this note being the one right after it = the guess was right
    const t0 = this.tentative;
    const restOk = (j) => !(j > 0 && evs[j].t - (evs[j - 1].t + evs[j - 1].dur) >= 0.5 && (o.silenceBefore ?? 10) < 0.15);
    const chainWindow = t0 && evs[t0.j + 1] ? 3 + 2.5 * (evs[t0.j + 1].t - evs[t0.j].t) * this._singerSpq(evs[t0.j].t) : 0;
    if (t0 && evs[t0.j + 1] && restOk(t0.j + 1) && this._pitchDist(o.midi, evs[t0.j + 1].midi) < 0.8 && o.time - t0.T < chainWindow) {
      best = { j: t0.j + 1, cost: 0, pd: this._pitchDist(o.midi, evs[t0.j + 1].midi), skip: 1, dq: 0, chain: true };
    }

    if (!best || best.cost > 2.2) {
      const onSame = this.current && this._pitchDist(o.midi, this.current.midi) < 0.8;
      if (!onSame) { this.misses++; this._log(`sang ${name(o.midi)}: no match near ${this.next ? name(this.next.midi) : "end"}${this.misses >= 4 ? " (lost)" : ""}`); }
      return;
    }

    // Confident = the very next note, in tune. Anything else (skips, relocating) needs a 2nd note to agree.
    const atWaitPoint = Math.abs(evs[best.j].t - this.pianist.cap) < 1e-6 && this.pianist.pos >= this.pianist.cap - 0.05;
    const confident = !best.chain && best.pd < 0.7 && (
      (best.skip === 0 && (this.matches.length > 0 || this.idx >= 0 || best.j === 0)) ||
      (best.skip === 1 && this.matches.length > 0 && Math.abs(best.dq) < 1) ||   // one missed note, timing fits
      atWaitPoint ||                                                              // exactly where the piano is waiting
      // an entrance after a rest, sung from silence on the right pitch, is unmistakable
      (best.skip <= 3 && o.kind === "attack" && (o.silenceBefore ?? 0) >= 0.3 && best.j > 0 &&
        evs[best.j].t - (evs[best.j - 1].t + evs[best.j - 1].dur) >= 1 - 1e-6));
    if (!confident) {
      const t = this.tentative;
      if (t && best.chain) {
        this._log(`confirmed jump to note #${t.j + 1} (${name(evs[t.j].midi)} → ${name(evs[best.j].midi)})`);
        // the earlier guess only counts as a timing point if it was clearly in tune
        if (t.pd < 0.6) this._accept(t.j, t.T, now, false);
        this._accept(best.j, o.time, now, true);
        this.tentative = null;
        this.lastOnset.matched = best.j;
      } else {
        // a single first note is fine to wait on (entrance), but don't move the piano yet
        this.tentative = { j: best.j, T: o.time, pd: best.pd };
        this._log(`sang ${name(o.midi)}: maybe note #${best.j + 1}, waiting for the next note to confirm`);
        if (!this.matches.length && best.skip === 0) { this._accept(best.j, o.time, now, false); this.lastOnset.matched = best.j; }
      }
      return;
    }
    this.tentative = null;
    if (this.octave == null) this.octave = Math.round((o.midi - evs[best.j].midi) / 12) * 12;
    this._accept(best.j, o.time, now, true);
    this.lastOnset.matched = best.j;
  }

  _accept(j, T, now, steer) {
    const ev = this.events[j], prev = this.matches.at(-1);
    if (prev) {
      const expectedDur = (ev.t - prev.q) * this._spq(prev.q);
      const ratio = (T - prev.T) / Math.max(0.05, expectedDur);
      if (ratio > 2.2 || ratio < 0.35) this.matches = []; // fermata / breath / restart: don't skew tempo
    }
    this.matches.push({ T, q: ev.t });
    this.matches = this.matches.filter((m) => T - m.T < 6).slice(-6);
    this.idx = j;
    this.misses = 0;
    this.holding = false;
    this.entranceGiveUp = false;
    this.giveUpAt = -Infinity;
    this.fermataReleased = false;
    this.lastMatchAt = now;
    this._log(`♪ ${name(ev.midi)} = note #${j + 1}`);
    if (steer) {
      const lead = this._lead(ev, T, now);
      this.leadCount = lead > 0.12 ? this.leadCount + 1 : 0;
      this._estimateTempo();
      this._correctPosition(lead, ev, T, now);
    }
    this._applyCap();
  }

  _estimateTempo() {
    const m = this.matches;
    if (m.length < 3 || m.at(-1).q - m[0].q < 1.5) return;
    const n = m.length, mt = m.reduce((s, x) => s + x.T, 0) / n, mq = m.reduce((s, x) => s + x.q, 0) / n;
    let num = 0, den = 0;
    m.forEach((x, i) => { const w = 0.6 + (0.4 * i) / (n - 1); num += w * (x.T - mt) * (x.q - mq); den += w * (x.T - mt) ** 2; });
    if (den <= 0) return;
    const written = this.pianist.writtenBpmAt(m.at(-1).q) / 60;
    const f = Math.max(0.5, Math.min(1.8, num / den / written)); // your tempo, relative to the piano's base
    this.singerFactor += (f - this.singerFactor) * 0.6;
    let goal;
    if (this.leadCount >= 3 && f > this.factor) goal = f;                  // you keep pushing: go with you
    else if (this.factor > 1) goal = Math.max(1, Math.min(this.factor, f)); // you settled: ease back toward base
    else return;
    // at most +12 % per note, so one odd note can't yank the tempo
    const step = Math.max(-0.05, Math.min(0.08, (goal - this.factor) * 0.5));
    if (Math.abs(step) > 0.005) {
      this.factor *= 1 + step;
      this.pianist.followFactor = this.factor;
      if (step > 0.02) this._log(`you're leading: tempo → ${Math.round(this.factor * 100)}%`);
    }
  }

  /** how far ahead of the piano you are, in beats (+ = you're ahead) */
  _lead(ev, T, now) {
    const p = this.pianist;
    return ev.t + (now - T) / this._spq(ev.t) - p.pos;
  }

  _correctPosition(lead, ev, T, now) {
    const p = this.pianist;
    if (!p.playing) return;
    // You're ahead → the piano plays a touch faster until it's with you (it NEVER skips notes).
    // You're behind → it keeps its tempo (and waits for you at wait points).
    // A "lead" of more than 2 beats is more likely a listening mistake than real: ignore it.
    if (lead > 2) {
      const prev = this.bigLead;
      this.bigLead = lead;
      if (!(prev != null && Math.abs(prev - lead) < 0.75)) { this._log(`you seem ${lead.toFixed(1)} beats ahead: checking with your next note`); return; }
      this._log(`confirmed you're ${lead.toFixed(1)} beats ahead: piano catches up (no notes skipped)`);
      this.bigLead = null;
      p.catchUpBy(lead);
      return;
    }
    this.bigLead = null;
    if (lead > 0.12) { p.catchUpBy(lead); if (lead > 0.4) this._log(`you're ahead: piano catches up ${lead.toFixed(2)} beats`); }
  }

  status() {
    return {
      state: this.state, mode: this.mode, factor: this.factor,
      sung: this.seg.sustaining, expected: this.next?.midi ?? null, current: this.current?.midi ?? null,
      idx: this.idx, total: this.events.length,
      reason: this.current?.fermata && !this.fermataReleased && Math.abs(this.pianist.cap - (this.current.t + this.current.dur)) < 1e-6
        ? "you to release the fermata" : this.next?.wait || (this.matches.length ? null : "your first note"),
    };
  }
}

/**
 * Why a real accompanist would wait for the singer before vocal note j: [reason, strong] or null.
 * "Strong" wait points are never skipped, even when the app can't place your singing.
 */
function waitReason(evs, j, piano, words, medDur, voiceFermatas = [], pianoFermatas = []) {
  const e = evs[j], prev = evs[j - 1];
  if (!prev) return ["your entrance", true];
  const prevEnd = prev.t + prev.dur;
  if (voiceFermatas.some((f) => f.rest && f.t >= prevEnd - 0.01 && f.t < e.t)) return ["you after the pause (fermata)", true];
  if (prev.fermata) return ["you after the fermata", true];
  if (e.fermata) return ["you to reach the fermata", true];
  if (e.t - prevEnd >= 1 - 1e-6) return ["your entrance after a rest", true];
  if (prev.breath) return ["your breath", true];
  const w = words.find((w) => w.t >= prev.t - 0.01 && w.t <= e.t + 0.01 && STRETCH_WORDS.test(w.text));
  if (w) return ["the " + w.text, true];
  if (pianoFermatas.some((f) => f.t + f.dur > e.t - 1 && f.t + f.dur <= e.t + 0.01)) return ["you after the piano's fermata", true];
  // the piano comes back in with you after its own silence (general pause, recitative chords…)
  const pianoStartsHere = piano.some((n) => Math.abs(n.t - e.t) < 0.05);
  const pianoRestedBefore = !piano.some((n) => n.t < e.t - 0.05 && n.t + n.dur > e.t - 1 + 1e-6);
  if (pianoStartsHere && pianoRestedBefore) return ["you (the piano comes back in with you)", true];
  if (prev.dur >= Math.max(2, 2 * medDur)) return ["the end of your long note", false];
  const pianoBusy = piano.some((n) => (n.t > e.t - 0.5 && n.t <= e.t + 1e-6) || (n.t < e.t && n.t + n.dur > e.t + 1e-6));
  if (!pianoBusy) return ["you (the piano is silent here)", false];
  return null;
}

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const name = (m) => { const r = Math.round(m); return NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1); };
function trimmedMean(a) {
  if (a.length < 4) return median(a);
  const s = [...a].sort((x, y) => x - y).slice(1, -1);
  return s.reduce((x, y) => x + y, 0) / s.length;
}
function median(a) { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }
