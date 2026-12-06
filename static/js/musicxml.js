// MusicXML (score-partwise) → timed note events. Times are in quarter notes.
// Handles: divisions, chords, backup/forward, ties, grace (skipped), tempo, dynamics, wedges.

const STEP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
export const DYN_LEVELS = {
  pppp: 0.08, ppp: 0.14, pp: 0.22, p: 0.32, mp: 0.45, mf: 0.57,
  f: 0.7, ff: 0.82, fff: 0.92, ffff: 0.97, fp: 0.32, sfp: 0.32,
};

const kids = (el, name) => [...el.children].filter((c) => c.localName === name);
const kid = (el, name) => [...el.children].find((c) => c.localName === name);
const txt = (el, name, d = null) => { const k = el && kid(el, name); return k ? k.textContent.trim() : d; };

export function parseMusicXML(xmlText, DOMParserImpl = globalThis.DOMParser) {
  const doc = new DOMParserImpl().parseFromString(xmlText, "application/xml");
  const root = doc.documentElement;
  if (!root || root.localName === "parsererror" || doc.getElementsByTagName("parsererror").length)
    throw new Error("Could not parse MusicXML");
  if (root.localName !== "score-partwise")
    throw new Error(`Unsupported MusicXML root <${root.localName}> (need score-partwise)`);

  const title = txt(kid(root, "work") || root, "work-title") || txt(root, "movement-title") || "Untitled";
  const names = {};
  const pl = kid(root, "part-list");
  if (pl) for (const sp of kids(pl, "score-part")) names[sp.getAttribute("id")] = txt(sp, "part-name", sp.getAttribute("id"));

  const tempos = [];
  const measureStarts = []; // from the first part
  const parts = [];

  kids(root, "part").forEach((partEl, partIndex) => {
    const id = partEl.getAttribute("id");
    const notes = [];
    const dynMarks = []; // {t, v} or {t, wedge:'crescendo'|'diminuendo'|'stop'}
    const words = [];    // text directions: rit., a tempo, colla voce…
    const fermatas = []; // {t, dur, rest} — fermatas on notes and rests
    const openTies = new Map(); // key midi+staff → note
    let divisions = 1;
    let mStart = 0;

    for (const m of kids(partEl, "measure")) {
      if (partIndex === 0) measureStarts.push({ number: m.getAttribute("number"), t: mStart });
      let cur = 0, maxCur = 0, lastStart = 0;
      for (const el of m.children) {
        switch (el.localName) {
          case "attributes": {
            const d = txt(el, "divisions"); if (d) divisions = parseFloat(d) || 1; break;
          }
          case "backup": cur -= parseFloat(txt(el, "duration", "0")) / divisions; break;
          case "forward": cur += parseFloat(txt(el, "duration", "0")) / divisions; maxCur = Math.max(maxCur, cur); break;
          case "sound": {
            const tp = el.getAttribute("tempo"); if (tp) tempos.push({ t: mStart + cur, bpm: parseFloat(tp) }); break;
          }
          case "direction": {
            const off = parseFloat(txt(el, "offset", "0")) / divisions;
            const t = mStart + cur + off;
            for (const dt of kids(el, "direction-type")) {
              const dyn = kid(dt, "dynamics");
              if (dyn) for (const c of dyn.children) if (DYN_LEVELS[c.localName] != null) dynMarks.push({ t, v: DYN_LEVELS[c.localName] });
              for (const wd of kids(dt, "words")) if (wd.textContent.trim()) words.push({ t, text: wd.textContent.trim() });
              const w = kid(dt, "wedge");
              if (w) dynMarks.push({ t, wedge: w.getAttribute("type") });
              const met = kid(dt, "metronome");
              if (met && !kid(el, "sound")) {
                const pm = parseFloat(txt(met, "per-minute", ""));
                const unit = txt(met, "beat-unit", "quarter");
                const mult = { half: 2, quarter: 1, eighth: 0.5, whole: 4 }[unit] || 1;
                if (pm) tempos.push({ t, bpm: pm * mult * (kid(met, "beat-unit-dot") ? 1.5 : 1) });
              }
            }
            const snd = kid(el, "sound");
            if (snd) {
              if (snd.getAttribute("tempo")) tempos.push({ t, bpm: parseFloat(snd.getAttribute("tempo")) });
              const sd = snd.getAttribute("dynamics");
              if (sd && !dynMarks.some((d) => d.t === t && d.v != null)) dynMarks.push({ t, v: Math.min(1, parseFloat(sd) / 127) });
            }
            break;
          }
          case "note": {
            if (kid(el, "grace") || kid(el, "cue")) break;
            const dur = parseFloat(txt(el, "duration", "0")) / divisions;
            const isChord = !!kid(el, "chord");
            const start = isChord ? lastStart : cur;
            if (!isChord) { lastStart = cur; cur += dur; maxCur = Math.max(maxCur, cur); }
            const ntf = kid(el, "notations");
            if (ntf && kid(ntf, "fermata") && !isChord) fermatas.push({ t: mStart + start, dur, rest: !kid(el, "pitch") });
            const p = kid(el, "pitch");
            if (!p) break; // rest / unpitched
            const midi = 12 * (parseInt(txt(p, "octave", "4")) + 1) + STEP[txt(p, "step", "C")] + Math.round(parseFloat(txt(p, "alter", "0")));
            const staff = parseInt(txt(el, "staff", "1"));
            const ties = kids(el, "tie").map((t) => t.getAttribute("type"));
            const key = `${midi}:${staff}`;
            if (ties.includes("stop") && openTies.has(key)) {
              const prev = openTies.get(key);
              prev.dur = start + mStart + dur - prev.t;
              const ntc = kid(el, "notations"); if (ntc && kid(ntc, "fermata")) prev.fermata = true;
              if (!ties.includes("start")) openTies.delete(key);
              break;
            }
            const nt = kid(el, "notations");
            const art = nt && kid(nt, "articulations");
            const n = { t: mStart + start, dur, midi, staff, voice: txt(el, "voice", "1"), part: id, fermata: !!(nt && kid(nt, "fermata")),
              breath: !!(art && (kid(art, "breath-mark") || kid(art, "caesura"))) };
            notes.push(n);
            if (ties.includes("start")) openTies.set(key, n);
            break;
          }
        }
      }
      mStart += Math.max(maxCur, cur);
    }
    notes.sort((a, b) => a.t - b.t || a.midi - b.midi);
    parts.push({ id, name: names[id] || id, notes, dynamics: resolveDynamics(dynMarks), words, fermatas, length: mStart });
  });

  tempos.sort((a, b) => a.t - b.t);
  const length = Math.max(0, ...parts.map((p) => p.length));
  return { title, parts, tempos: tempos.length ? dedupe(tempos) : [{ t: 0, bpm: 90 }], measureStarts, length };
}

function dedupe(tempos) {
  const out = [];
  for (const t of tempos) { if (out.length && Math.abs(out.at(-1).t - t.t) < 1e-6) out[out.length - 1] = t; else out.push(t); }
  return out;
}

// Turn marks + hairpins into a list of {t, v} breakpoints (linear between them).
function resolveDynamics(marks) {
  marks.sort((a, b) => a.t - b.t);
  const pts = [];
  let level = null, wedgeStart = null;
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    if (m.v != null) {
      if (wedgeStart && wedgeStart.closedAt != null && m.t <= wedgeStart.closedAt + 0.01) {
        pts.push({ t: wedgeStart.closedAt, v: m.v, hold: true }); // hairpin lands on the next marking
        wedgeStart = null;
      }
      level = m.v; pts.push({ t: m.t, v: m.v, hold: true });
    } else if (m.wedge === "crescendo" || m.wedge === "diminuendo") {
      const base = level ?? 0.5;
      pts.push({ t: m.t, v: base, hold: false });
      wedgeStart = { t: m.t, kind: m.wedge, base };
    } else if (m.wedge === "stop" && wedgeStart) {
      const nextMark = marks.slice(i + 1).find((x) => x.v != null);
      if (nextMark && nextMark.t - m.t < 0.5) { wedgeStart.closedAt = m.t; continue; }
      const v = Math.max(0.05, Math.min(1, wedgeStart.base + (wedgeStart.kind === "crescendo" ? 0.18 : -0.18)));
      pts.push({ t: m.t, v, hold: true }); level = v; wedgeStart = null;
    }
  }
  return pts;
}

export function valueAt(points, t, fallback = 0.5) {
  if (!points.length) return fallback;
  if (t <= points[0].t) return points[0].v;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (t < b.t) {
      // markings are steps; a hairpin start ramps linearly to the next point
      return a.hold === false ? a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t) : a.v;
    }
  }
  return points.at(-1).v;
}

export function tempoAt(tempos, t) {
  let bpm = tempos[0].bpm;
  for (const x of tempos) { if (x.t <= t + 1e-9) bpm = x.bpm; else break; }
  return bpm;
}

export const midiToName = (m) => ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"][m % 12] + (Math.floor(m / 12) - 1);

// Guess which parts are the singer vs the piano.
export function guessRoles(parts) {
  const isPiano = (n) => /pian|pno|klav|acc|keyboard|organ|harp/i.test(n);
  const isVoice = (n) => /voice|vox|sopr|alto|tenor|bass(?!o)|bar(i|y)ton|mezzo|canto|voz|sing|vocal|melod/i.test(n);
  const piano = parts.filter((p) => isPiano(p.name)).map((p) => p.id);
  const voice = parts.filter((p) => isVoice(p.name) && !isPiano(p.name)).map((p) => p.id);
  if (piano.length) return { piano, voice };
  if (parts.length > 1) return { piano: parts.slice(1).map((p) => p.id), voice: [parts[0].id] };
  return { piano: parts.map((p) => p.id), voice: [] };
}
