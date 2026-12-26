// Draw the vocal line of a library score (or a few bars of it) and find where each vocal note sits.
// Used by the Practice tab (the Coloratura tab has its own copy of the same logic).
import { parseMusicXML, guessRoles } from "./musicxml.js";
import { vocalEvents } from "./practice.js";

const OSMD = globalThis.opensheetmusicdisplay;

export async function api(url, method = "GET", body) {
  const r = await fetch(url, { method, body: body ? JSON.stringify(body) : undefined, headers: body ? { "Content-Type": "application/json" } : {} });
  if (!r.ok) throw new Error((await r.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300));
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.text();
}

/** Load a library score: meta, parsed score, its voice part and vocal events, and a voice-only MusicXML. */
export async function loadScore(id) {
  const [meta, xml] = await Promise.all([api(`api/scores/${id}`), api(`api/scores/${id}/musicxml`)]);
  const score = parseMusicXML(xml);
  const roles = meta.settings?.roles || (() => {
    const g = guessRoles(score.parts);
    return Object.fromEntries(score.parts.map((p) => [p.id, g.piano.includes(p.id) ? "piano" : g.voice.includes(p.id) ? "voice" : "off"]));
  })();
  const voicePart = score.parts.find((p) => roles[p.id] === "voice") || score.parts[0];
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  doc.querySelectorAll("part-list > score-part, part-list > part-group").forEach((el) => {
    if (el.tagName === "part-group" || el.getAttribute("id") !== voicePart.id) el.remove();
  });
  doc.querySelectorAll("score-partwise > part").forEach((el) => { if (el.getAttribute("id") !== voicePart.id) el.remove(); });
  return { id, meta, score, voicePart, evs: vocalEvents(voicePart), voiceXml: new XMLSerializer().serializeToString(doc) };
}

/** A rendered excerpt (bars a..b by position) of the vocal line, with note positions relative to `host`. */
export class ScoreView {
  constructor(host, box) { this.host = host; this.box = box; this.pos = new Map(); this.key = null; }
  async show(sc, a, b, zoom = 1.25) {
    const key = `${sc.id}:${a}-${b}:${zoom}`;
    if (this.key === key && this.osmd) { this.locate(sc); return; }
    this.key = key;
    this.box.innerHTML = "";
    this.osmd = new OSMD.OpenSheetMusicDisplay(this.box, { backend: "svg", autoResize: false, drawTitle: false, drawPartNames: false, drawLyrics: true });
    await this.osmd.load(sc.voiceXml);
    const sms = this.osmd.Sheet.SourceMeasures, r = this.osmd.EngravingRules;
    const num = (i) => sms[Math.max(0, Math.min(sms.length - 1, i))].MeasureNumber;  // a pickup bar is numbered 0
    r.MinMeasureToDrawIndex = a; r.MaxMeasureToDrawIndex = b; r.MinMeasureToDrawNumber = num(a); r.MaxMeasureToDrawNumber = num(b);
    this.osmd.zoom = zoom;
    this.osmd.render();
    this.locate(sc);
  }
  locate(sc) {
    const osmd = this.osmd, map = new Map();
    const unit = 10 * osmd.zoom;
    const svg = this.box.querySelector("svg");
    const hr = this.host.getBoundingClientRect(), sr = svg.getBoundingClientRect();
    const dx = sr.left - hr.left, dy = sr.top - hr.top;
    const rows = new Map();
    for (const row of osmd.GraphicSheet.MeasureList) {
      const gm = row?.[0], sm = (row || []).find(Boolean)?.parentSourceMeasure;
      if (gm && sm) rows.set(sm.measureListIndex, gm);
    }
    sc.evs.forEach((ev, i) => {
      const gm = rows.get(ev.mi); if (!gm) return;
      const se = gm.staffEntries.find((e) => Math.abs(e.relInMeasureTimestamp.RealValue * 4 - ev.off) < 0.02);
      const note = se?.graphicalVoiceEntries?.[0]?.notes?.[0]; if (!note) return;
      const top = gm.PositionAndShape.AbsolutePosition.y;
      map.set(i, { x: dx + note.PositionAndShape.AbsolutePosition.x * unit + 0.6 * unit, top: dy + top * unit, bottom: dy + (top + 4) * unit,
        head: dy + note.PositionAndShape.AbsolutePosition.y * unit, sys: gm.ParentMusicSystem?.Id ?? Math.round(top) });
    });
    this.pos = map;
  }
}
