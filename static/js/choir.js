// A soft "aah" choir for the vocal line (practice guide in the app, and the timing editor's recording).
// Built from Tone.js parts so it works live and in offline rendering:
//   detuned saw voices (an ensemble) → gentle vibrato → "ah" vowel formants → chorus → reverb
const Tone = globalThis.Tone;

// Formants of an open "ah", roughly between a female and a male voice
const FORMANTS = [
  { f: 800, q: 5, g: 1.0 },
  { f: 1200, q: 7, g: 0.55 },
  { f: 2600, q: 10, g: 0.22 },
];

/** Creates the choir, connected to `destination`. Await `choir.ready` before rendering offline. */
export function createChoir(destination = Tone.getDestination(), { volume = -6 } = {}) {
  const synth = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "fatsawtooth", count: 3, spread: 22 },
    envelope: { attack: 0.18, decay: 0.25, sustain: 0.85, release: 0.7 },
  });
  synth.maxPolyphony = 24;
  // a quicker-speaking voice for articulated practice (staccato, accents): short attack and release
  const crisp = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "fatsawtooth", count: 3, spread: 22 },
    envelope: { attack: 0.025, decay: 0.12, sustain: 0.7, release: 0.12 },
  });
  crisp.maxPolyphony = 24;
  const vibrato = new Tone.Vibrato({ frequency: 5.3, depth: 0.09 });
  const vowel = new Tone.Gain(1);
  FORMANTS.forEach(({ f, q, g }) => {
    const bp = new Tone.Filter({ type: "bandpass", frequency: f, Q: q });
    const gain = new Tone.Gain(g * 2.2); // band-pass filters take a lot of level away
    vibrato.connect(bp); bp.connect(gain); gain.connect(vowel);
  });
  // a little of the plain sound for body
  const body = new Tone.Filter({ type: "lowpass", frequency: 1100, rolloff: -24 });
  const bodyGain = new Tone.Gain(0.35);
  vibrato.connect(body); body.connect(bodyGain); bodyGain.connect(vowel);

  const chorus = new Tone.Chorus({ frequency: 1.2, delayTime: 3.5, depth: 0.6, wet: 0.45 }).start();
  const reverb = new Tone.Reverb({ decay: 3.2, wet: 0.35 });
  const out = new Tone.Volume(volume);
  synth.connect(vibrato);
  crisp.connect(vibrato);
  vowel.chain(chorus, reverb, out, destination);

  return {
    ready: reverb.ready || Promise.resolve(),
    output: out,
    /** sing a note; velocity 0..1; crisp = articulated (quick attack/release, for staccato and accents) */
    sing(note, dur, time, velocity = 0.7, crispNote = false) {
      if (crispNote) crisp.triggerAttackRelease(note, Math.max(0.05, dur), time, velocity);
      else synth.triggerAttackRelease(note, Math.max(0.12, dur), time, velocity);
    },
    releaseAll(time) { synth.releaseAll(time); crisp.releaseAll(time); },
    set volume(db) { out.volume.value = db; },
  };
}
