// "As written" performance of the piano part, rendered offline to a WAV, plus the time each
// measure starts (so the video can follow the score). Uses the same Salamander piano as the app.
import { tempoAt, valueAt, midiToName } from "./musicxml.js";
import { createChoir } from "./choir.js";

const Tone = globalThis.Tone;
// Bump whenever how the music is recorded changes, so older recordings are flagged as out of date.
// 3 = steady bars (time signature) + choir melody
export const RENDER_VERSION = 3;
const SALAMANDER = "https://tonejs.github.io/audio/salamander/";
const SAMPLE_NOTES = ["A0", "C1", "D#1", "F#1", "A1", "C2", "D#2", "F#2", "A2", "C3", "D#3", "F#3", "A3",
  "C4", "D#4", "F#4", "A4", "C5", "D#5", "F#5", "A5", "C6", "D#6", "F#6", "A6", "C7", "D#7", "F#7", "A7", "C8"];

/**
 * Score time (quarters) → seconds, following the written tempo (× tempoScale) and pausing at fermatas
 * (about as long again as written, 0.8–3 s), like a pianist playing it straight.
 */
export function buildTimeline(score, { pianoParts, voiceParts, tempoScale = 1 }) {
  const fermatas = [...pianoParts, ...voiceParts].flatMap((p) => p.fermatas || []);
  const holdsRaw = fermatas.map((f) => ({ q: f.t + f.dur, dur: f.dur }));
  const holds = [];
  for (const h of holdsRaw.sort((a, b) => a.q - b.q)) if (!holds.some((x) => Math.abs(x.q - h.q) < 0.05)) holds.push({ ...h });
  // integrate the tempo map
  const marks = [...score.tempos].sort((a, b) => a.t - b.t);
  const baseSec = (q) => {
    let s = 0;
    marks.forEach((m, i) => {
      const a = i === 0 ? 0 : m.t, b = Math.min(q, i + 1 < marks.length ? marks[i + 1].t : Infinity);
      if (b > a) s += ((b - a) * 60) / (m.bpm * tempoScale);
    });
    return s;
  };
  holds.forEach((h) => { h.secs = Math.max(0.8, Math.min(3, (h.dur * 60) / (tempoAt(score.tempos, h.q) * tempoScale))); });
  const qToSec = (q, { includeHoldAt = false } = {}) =>
    baseSec(q) + holds.reduce((s, h) => s + (h.q < q - 1e-6 || (includeHoldAt && Math.abs(h.q - q) < 1e-6) ? h.secs : 0), 0);
  return { qToSec, holds, end: (q) => qToSec(q, { includeHoldAt: true }) };
}

/** Render the piano part as written. Returns {wav: Blob, measureSecs, musicSecs}. */
export async function renderAsWritten(score, { pianoParts, voiceParts, tempoScale = 1, onProgress = () => {} }) {
  const tl = buildTimeline(score, { pianoParts, voiceParts, tempoScale });
  const notes = pianoParts.flatMap((p) => p.notes).sort((a, b) => a.t - b.t);
  const dyn = pianoParts.find((p) => p.dynamics.length)?.dynamics || voiceParts.find((p) => p.dynamics.length)?.dynamics || [];
  const musicSecs = tl.end(score.length) + 0.01;
  // Times of the bars as PRINTED: a recognised bar that's twice the time signature is two bars on the page.
  const measureSecs = [];
  for (const m of score.measureStarts) {
    const k = m.ts ? Math.max(1, Math.round(m.len / m.ts)) : 1;
    for (let j = 0; j < k; j++) measureSecs.push(tl.qToSec(m.t + (j * m.len) / k));
  }
  const tail = 3;
  onProgress(0.02, "Loading the piano…");

  const buffer = await Tone.Offline(async () => {
    const out = new Tone.Volume(-4);
    const reverb = new Tone.Reverb({ decay: 2.2, wet: 0.16 });
    await reverb.ready;
    const filter = new Tone.Filter({ type: "lowpass", frequency: 9000, rolloff: -12 });
    const urls = Object.fromEntries(SAMPLE_NOTES.map((n) => [n, n.replace("#", "s") + ".mp3"]));
    const sampler = new Tone.Sampler({ urls, baseUrl: SALAMANDER, release: 1.1 });
    sampler.chain(filter, out, reverb, Tone.getDestination());
    await Tone.loaded();
    // group chords so the top note sings a little
    const byOnset = new Map();
    for (const n of notes) (byOnset.get(n.t) || byOnset.set(n.t, []).get(n.t)).push(n);
    for (const [t, group] of byOnset) {
      const when = tl.qToSec(t);
      const level = valueAt(dyn, t, 0.5);
      const vel = 0.1 + 0.85 * level;
      filter.frequency.setValueAtTime(1800 + 9000 * vel * vel, when);
      const top = Math.max(...group.map((n) => n.midi)), bottom = Math.min(...group.map((n) => n.midi));
      for (const n of group) {
        const shade = n.midi === top ? 1.06 : n.midi === bottom ? 1.0 : 0.88;
        const dur = Math.max(0.05, tl.end(n.t + n.dur) - when) * 0.97;
        sampler.triggerAttackRelease(midiToName(n.midi), dur, when, Math.min(1, vel * shade));
      }
    }
  }, musicSecs + tail, 2, 44100);
  // The vocal line, sung by a soft choir, only for the timing editor (the video stays piano-only).
  const voiceNotes = voiceParts.flatMap((p) => p.notes).sort((a, b) => a.t - b.t);
  let withVoice = null;
  if (voiceNotes.length) {
    onProgress(0.6, "Recording the vocal line for the timing editor…");
    const vbuf = await Tone.Offline(async () => {
      const choir = createChoir(Tone.getDestination(), { volume: -4 });
      await choir.ready;
      for (const n of voiceNotes) {
        const when = tl.qToSec(n.t);
        choir.sing(midiToName(n.midi), (tl.end(n.t + n.dur) - when) * 0.95, when, 0.75);
      }
    }, musicSecs + tail, 2, 44100);
    withVoice = toWav(mix(buffer.get(), vbuf.get()));
  }
  onProgress(0.9, "Packing the audio…");
  return { wav: toWav(buffer.get()), wavWithVoice: withVoice, measureSecs, musicSecs };
}

function mix(a, b) {
  const len = Math.min(a.length, b.length), ch = Math.min(2, a.numberOfChannels);
  const out = { numberOfChannels: ch, length: len, sampleRate: a.sampleRate, data: [] };
  for (let c = 0; c < ch; c++) {
    const x = a.getChannelData(c), y = b.getChannelData(Math.min(c, b.numberOfChannels - 1)), z = new Float32Array(len);
    for (let i = 0; i < len; i++) z[i] = x[i] + y[i];
    out.data.push(z);
  }
  out.getChannelData = (c) => out.data[c];
  return out;
}

export function toWav(ab) {
  const ch = Math.min(2, ab.numberOfChannels), len = ab.length, sr = ab.sampleRate;
  const data = new DataView(new ArrayBuffer(44 + len * ch * 2));
  const w = (o, s) => [...s].forEach((c, i) => data.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF"); data.setUint32(4, 36 + len * ch * 2, true); w(8, "WAVE"); w(12, "fmt ");
  data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, ch, true);
  data.setUint32(24, sr, true); data.setUint32(28, sr * ch * 2, true); data.setUint16(32, ch * 2, true);
  data.setUint16(34, 16, true); w(36, "data"); data.setUint32(40, len * ch * 2, true);
  const chans = [...Array(ch)].map((_, i) => ab.getChannelData(i));
  let peak = 0;
  for (const c of chans) for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(c[i]));
  const gain = peak > 0.98 ? 0.98 / peak : 1; // never clip
  let o = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < ch; c++) {
    const v = Math.max(-1, Math.min(1, chans[c][i] * gain));
    data.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true); o += 2;
  }
  return new Blob([data], { type: "audio/wav" });
}
