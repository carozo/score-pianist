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

  const tempos = [];    // raw times, tagged with the part they came from
  const parts = [];
  const raw = [];       // per part: its own measure grid, to be lined up afterwards

  kids(root, "part").forEach((partEl, partIndex) => {
    const id = partEl.getAttribute("id");
    const notes = [];
    const dynMarks = []; // {t, v} or {t, wedge:'crescendo'|'diminuendo'|'stop'}
    const words = [];    // text directions: rit., a tempo, colla voce…
    const fermatas = []; // {t, dur, rest} — fermatas on notes and rests
    const openTies = new Map(); // key midi+staff → note
    let divisions = 1, tsLen = null, tsBeats = null, tsType = null, maxStaff = 1;
    let mStart = 0;
    const grid = []; // {start, len, ts, implicit, number}

    for (const m of kids(partEl, "measure")) {
      let cur = 0, maxCur = 0, lastStart = 0;
      for (const el of m.children) {
        switch (el.localName) {
          case "attributes": {
            const d = txt(el, "divisions"); if (d) divisions = parseFloat(d) || 1;
            const tm = kid(el, "time");
            if (tm && txt(tm, "beats")) {
              const beats = txt(tm, "beats").split("+").reduce((a, b) => a + (parseFloat(b) || 0), 0);
              tsLen = (beats * 4) / (parseFloat(txt(tm, "beat-type", "4")) || 4);
              tsBeats = beats; tsType = parseFloat(txt(tm, "beat-type", "4")) || 4;
            }
            break;
          }
          case "backup": cur -= parseFloat(txt(el, "duration", "0")) / divisions; break;
          case "forward": cur += parseFloat(txt(el, "duration", "0")) / divisions; maxCur = Math.max(maxCur, cur); break;
          case "sound": {
            const tp = el.getAttribute("tempo"); if (tp) tempos.push({ t: mStart + cur, bpm: parseFloat(tp), part: partIndex }); break;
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
                if (pm) tempos.push({ t, bpm: pm * mult * (kid(met, "beat-unit-dot") ? 1.5 : 1), part: partIndex });
              }
            }
            const snd = kid(el, "sound");
            if (snd) {
              if (snd.getAttribute("tempo")) tempos.push({ t, bpm: parseFloat(snd.getAttribute("tempo")), part: partIndex });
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
            const lyr = kid(el, "lyric");
            const n = { t: mStart + start, dur, midi, staff, voice: txt(el, "voice", "1"), part: id, fermata: !!(nt && kid(nt, "fermata")),
              breath: !!(art && (kid(art, "breath-mark") || kid(art, "caesura"))),
              mi: grid.length, off: start, // bar index and position in the bar as written (to find the note on the rendered score)
              lyric: lyr && txt(lyr, "text") ? { text: txt(lyr, "text"), syllabic: txt(lyr, "syllabic", "single"), extend: !!kid(lyr, "extend") } : null };
            maxStaff = Math.max(maxStaff, staff);
            notes.push(n);
            if (ties.includes("start")) openTies.set(key, n);
            break;
          }
        }
      }
      const len = Math.max(maxCur, cur);
      grid.push({ start: mStart, len, ts: tsLen, tsBeats, tsType, implicit: m.getAttribute("implicit") === "yes", number: m.getAttribute("number") });
      mStart += len;
    }
    raw.push({ grid, notes, dynMarks, words, fermatas, staves: maxStaff });
    parts.push({ id, name: names[id] || id });
  });

  // ---- Put every part on ONE shared grid of bars. Score recognition often gets a bar's length wrong
  // (a misread duration gives a 3¼- or 4-beat bar in 3/4). Timing parts separately makes them drift apart,
  // and letting the longest part win makes the piano stop for the extra beats. So:
  //   • a bar lasts what the time signature says; a part that came out longer is fitted back into it
  //     (the pulse stays steady), a part that came out shorter just ends early;
  //   • except when EVERY part is a whole multiple of the time signature (6 beats in 3/4): a missed barline
  //     affects all staves, so that's two printed bars merged into one and it keeps its full length.
  //     (One part alone at 2× is usually a chord read as notes one after the other: an error.)
  //   • pickup bars, short last bars and scores without a time signature use their real length.
  const nBars = Math.max(0, ...raw.map((r) => r.grid.length));
  const canon = [];
  for (let i = 0; i < nBars; i++) {
    const g = raw.map((r) => r.grid[i]).filter(Boolean);
    const ts = g.find((x) => x.ts)?.ts;
    const longest = Math.max(0, ...g.map((x) => x.len));
    let len;
    if (!ts) len = longest > 1e-6 ? longest : 4;
    else {
      const k = Math.round(longest / ts);
      const merged = k >= 2 && g.every((x) => Math.abs(x.len - k * ts) < 0.05);
      if (merged) len = longest;
      else if (longest < ts - 1e-6 && (i === 0 || i === nBars - 1 || g.some((x) => x.implicit))) len = longest || ts; // pickup / short ending
      else len = ts;
    }
    canon.push(len);
  }
  const canonStart = [];
  canon.reduce((acc, len, i) => (canonStart[i] = acc) + len, 0);
  const length = canon.reduce((a, b) => a + b, 0);
  const measureStarts = canon.map((len, i) => ({
    number: raw[0]?.grid[i]?.number ?? String(i + 1), t: canonStart[i], len,
    ts: raw.map((r) => r.grid[i]?.ts).find(Boolean) || null,
    tsBeats: raw.map((r) => r.grid[i]?.tsBeats).find(Boolean) || null,
    tsType: raw.map((r) => r.grid[i]?.tsType).find(Boolean) || null,
  }));

  const mapper = (grid) => (t, isEnd = false) => {
    if (!grid.length) return t;
    // an end time belongs to the bar it closes, a start time to the bar it opens
    let i = grid.findIndex((g) => (isEnd ? t <= g.start + g.len + 1e-9 : t < g.start + g.len - 1e-9));
    if (i < 0) i = grid.length - 1;
    const g = grid[i];
    if (i >= canon.length) return length + (t - g.start);
    const scale = g.len > canon[i] + 1e-6 ? canon[i] / g.len : 1; // squeeze an over-long bar
    return canonStart[i] + Math.min(canon[i], (t - g.start) * scale);
  };
  raw.forEach((r, pi) => {
    const map = mapper(r.grid);
    const remap = (x) => { const a = map(x.t), b = x.dur != null ? map(x.t + x.dur, true) : a; return { ...x, t: a, ...(x.dur != null ? { dur: Math.max(1e-3, b - a) } : {}) }; };
    const notes = r.notes.map(remap).sort((a, b) => a.t - b.t || a.midi - b.midi);
    Object.assign(parts[pi], {
      staves: r.staves,
      notes, dynamics: resolveDynamics(r.dynMarks.map((d) => ({ ...d, t: map(d.t) }))),
      words: r.words.map((w) => ({ ...w, t: map(w.t) })), fermatas: r.fermatas.map(remap), length,
    });
  });
  const tmp = tempos.map((x) => ({ t: mapper(raw[x.part]?.grid || [])(x.t), bpm: x.bpm })).sort((a, b) => a.t - b.t);
  return { title, parts, tempos: tmp.length ? dedupe(tmp) : [{ t: 0, bpm: 90 }], measureStarts, length };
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
