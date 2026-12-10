"""MIDI → MusicXML, so a MIDI file can be used like any other score (no extra libraries).

- one part per track that has notes (format 0 files: one part per channel); drums are skipped
- bars from the time-signature events, key from the key-signature event (sharps or flats to match)
- note lengths rounded to the nearest 1/24 of a quarter (32nds, triplets), split into written values
  with ties across beats/bars; overlapping lines on one staff become separate voices
- a part that covers both clefs (a piano track) gets two staves, split at middle C
- lyrics stored in the MIDI (lyric / text events at the note's time) are attached to the notes
"""
from __future__ import annotations

import struct
from dataclasses import dataclass, field
from xml.sax.saxutils import escape

DIV = 24  # divisions per quarter note

# written values (in 24ths of a quarter): (duration, type, dots, triplet)
VALUES = [(144, "whole", 1, False), (96, "whole", 0, False), (72, "half", 1, False), (48, "half", 0, False),
          (36, "quarter", 1, False), (32, "half", 0, True), (24, "quarter", 0, False), (18, "eighth", 1, False),
          (16, "quarter", 0, True), (12, "eighth", 0, False), (9, "16th", 1, False), (8, "eighth", 0, True),
          (6, "16th", 0, False), (4, "16th", 0, True), (3, "32nd", 0, False), (2, "32nd", 0, True),
          (1, "64th", 0, True)]

STEPS_SHARP = ["C", "C", "D", "D", "E", "F", "F", "G", "G", "A", "A", "B"]
ALTER_SHARP = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0]
STEPS_FLAT = ["C", "D", "D", "E", "E", "F", "G", "G", "A", "A", "B", "B"]
ALTER_FLAT = [0, -1, 0, -1, 0, 0, -1, 0, -1, 0, -1, 0]
GM_NAMES = {0: "Piano", 52: "Choir", 53: "Voice", 54: "Voice", 85: "Voice", 40: "Violin", 73: "Flute"}


@dataclass
class Note:
    start: int
    end: int
    midi: int
    vel: int
    lyric: str | None = None


@dataclass
class Track:
    name: str = ""
    program: int | None = None
    channel: int | None = None
    notes: list[Note] = field(default_factory=list)
    lyrics: list[tuple[int, str]] = field(default_factory=list)


def _varlen(data: bytes, i: int) -> tuple[int, int]:
    v = 0
    while True:
        b = data[i]
        i += 1
        v = (v << 7) | (b & 0x7F)
        if not b & 0x80:
            return v, i


def parse(data: bytes):
    if data[:4] != b"MThd":
        raise ValueError("Not a MIDI file")
    hlen = struct.unpack(">I", data[4:8])[0]
    fmt, ntr, division = struct.unpack(">HHH", data[8:14])
    if division & 0x8000:
        raise ValueError("SMPTE-timed MIDI files aren't supported")
    i = 8 + hlen
    tempos, timesigs, keys, tracks = [], [], [], []
    for _ in range(ntr):
        while data[i:i + 4] != b"MTrk":  # skip unknown chunks
            i += 8 + struct.unpack(">I", data[i + 4:i + 8])[0]
        ln = struct.unpack(">I", data[i + 4:i + 8])[0]
        j, end = i + 8, i + 8 + ln
        i = end
        t, status = 0, 0
        by_ch: dict[int, Track] = {}
        name, prog = "", {}
        open_: dict[tuple[int, int], list[tuple[int, int]]] = {}
        lyrics: list[tuple[int, str]] = []
        texts: list[tuple[int, str]] = []
        while j < end:
            d, j = _varlen(data, j)
            t += d
            b = data[j]
            if b == 0xFF:
                typ = data[j + 1]
                ln2, j = _varlen(data, j + 2)
                body = data[j:j + ln2]
                j += ln2
                if typ == 0x51 and ln2 == 3:
                    tempos.append((t, 60_000_000 / int.from_bytes(body, "big")))
                elif typ == 0x58 and ln2 >= 2:
                    timesigs.append((t, body[0], 2 ** body[1]))
                elif typ == 0x59 and ln2 >= 1:
                    keys.append((t, struct.unpack("b", body[:1])[0]))
                elif typ == 0x03:
                    name = body.decode("latin-1", "replace").strip()
                elif typ == 0x05:
                    lyrics.append((t, body.decode("latin-1", "replace")))
                elif typ == 0x01:
                    texts.append((t, body.decode("latin-1", "replace")))
                elif typ == 0x2F:
                    break
                continue
            if b in (0xF0, 0xF7):
                ln2, j = _varlen(data, j + 1)
                j += ln2
                continue
            if b & 0x80:
                status = b
                j += 1
            kind, ch = status & 0xF0, status & 0x0F
            n1 = 2 if kind in (0x80, 0x90, 0xA0, 0xB0, 0xE0) else 1
            args = data[j:j + n1]
            j += n1
            if kind == 0xC0:
                prog[ch] = args[0]
            elif kind == 0x90 and args[1] > 0:
                open_.setdefault((ch, args[0]), []).append((t, args[1]))
            elif kind in (0x80, 0x90):
                st = open_.get((ch, args[0]))
                if st:
                    s, v = st.pop(0)
                    tr = by_ch.setdefault(ch, Track(channel=ch))
                    if t > s:
                        tr.notes.append(Note(s, t, args[0], v))
        # karaoke files keep the words as text events starting with letters; use them if there are no lyrics
        if not lyrics and sum(1 for _, x in texts if x and not x.startswith("@")) > 8:
            lyrics = [(tt, x) for tt, x in texts if x and not x.startswith("@")]
        for ch, tr in by_ch.items():
            tr.name, tr.program = name, prog.get(ch)
            tr.lyrics = lyrics
            tracks.append(tr)
    tracks = [tr for tr in tracks if tr.notes and tr.channel != 9]
    return division, tempos, timesigs, keys, tracks


# ------------------------------------------------------------------ building the score

def _split_value(d: int) -> list[tuple[int, str, int, bool]]:
    out = []
    while d > 0:
        v = next(v for v in VALUES if v[0] <= d)
        out.append(v)
        d -= v[0]
    return out


def _pitch(midi: int, flats: bool) -> str:
    pc, octave = midi % 12, midi // 12 - 1
    step, alter = (STEPS_FLAT[pc], ALTER_FLAT[pc]) if flats else (STEPS_SHARP[pc], ALTER_SHARP[pc])
    a = f"<alter>{alter}</alter>" if alter else ""
    return f"<pitch><step>{step}</step>{a}<octave>{octave}</octave></pitch>"


def _is_voice(tr: Track) -> bool:
    n = (tr.name or "").lower()
    if any(w in n for w in ("voice", "voz", "vocal", "sopran", "alto", "tenor", "bass", "bajo", "mezzo", "canto",
                            "singer", "melod", "solo", "stimme", "chant")) and "piano" not in n:
        return True
    if tr.program in (52, 53, 54, 85):
        return True
    chords = sum(1 for a, b in zip(tr.notes, tr.notes[1:]) if a.start == b.start)
    return bool(tr.lyrics) and chords < len(tr.notes) * 0.05


def to_musicxml(data: bytes, title: str = "") -> str:
    division, tempos, timesigs, keys, tracks = parse(data)
    if not tracks:
        raise ValueError("The MIDI file has no notes")
    q = lambda tick: int(round(tick * DIV / division))  # noqa: E731
    for tr in tracks:
        for n in tr.notes:
            n.start, n.end = q(n.start), max(q(n.start) + 1, q(n.end))
        tr.notes.sort(key=lambda n: (n.start, -n.midi))
        # lyrics → the first note starting at (or just after) the lyric's time
        if tr.lyrics:
            starts = sorted({n.start for n in tr.notes})
            first = {}
            for n in tr.notes:
                first.setdefault(n.start, n)
            for tt, txt in tr.lyrics:
                txt = txt.replace("\r", "").replace("\n", "").replace("/", "").replace("\\", "").strip()
                if not txt:
                    continue
                s = q(tt)
                cand = next((x for x in starts if x >= s - 2), None)
                if cand is not None and cand - s <= DIV and first[cand].lyric is None:
                    first[cand].lyric = txt
    # voices first, then the rest (piano…)
    order = {id(tr): k for k, tr in enumerate(tracks)}
    tracks.sort(key=lambda tr: (not _is_voice(tr), order[id(tr)]))

    # bars
    sigs = sorted({(q(t), b, d) for t, b, d in timesigs}) or [(0, 4, 4)]
    if sigs[0][0] > 0:
        sigs.insert(0, (0, 4, 4))
    last = max(n.end for tr in tracks for n in tr.notes)
    bars = []  # (start, length, beats, beat_type, sig_changed)
    t, k, prev = 0, 0, None
    while t < last:
        while k + 1 < len(sigs) and sigs[k + 1][0] <= t:
            k += 1
        _, b, d = sigs[k]
        ln = b * DIV * 4 // d
        if k + 1 < len(sigs) and sigs[k + 1][0] < t + ln:  # a change mid-bar: short bar
            ln = sigs[k + 1][0] - t
        bars.append((t, ln, b, d, (b, d) != prev))
        prev = (b, d)
        t += ln
    fifths = keys[0][1] if keys else 0
    flats = fifths < 0
    tempo_marks = sorted({(q(t), round(bpm)) for t, bpm in tempos}) or [(0, 120)]

    parts_xml, plist = [], []
    used_names: dict[str, int] = {}
    for pi, tr in enumerate(tracks, 1):
        voice = _is_voice(tr)
        base = tr.name or ("Voice" if voice else GM_NAMES.get(tr.program or 0, "Piano"))
        used_names[base] = used_names.get(base, 0) + 1
        name = base if used_names[base] == 1 else f"{base} {used_names[base]}"
        low = sum(1 for n in tr.notes if n.midi < 57)
        two = not voice and low > len(tr.notes) * 0.08 and low < len(tr.notes) * 0.92
        pid = f"P{pi}"
        plist.append(f'<score-part id="{pid}"><part-name>{escape(name)}</part-name></score-part>')
        staves = {1: [], 2: []}
        for n in tr.notes:
            staves[2 if two and n.midi < 60 else 1].append(n)
        out = [f'<part id="{pid}">']
        for bi, (bs, bl, beats, btype, changed) in enumerate(bars):
            be = bs + bl
            m = [f'<measure number="{bi + 1}">']
            if bi == 0 or changed:
                attrs = [f"<divisions>{DIV}</divisions>"] if bi == 0 else []
                if bi == 0:
                    attrs.append(f"<key><fifths>{fifths}</fifths></key>")
                attrs.append(f"<time><beats>{beats}</beats><beat-type>{btype}</beat-type></time>")
                if bi == 0:
                    if two:
                        attrs.append("<staves>2</staves>")
                        attrs.append('<clef number="1"><sign>G</sign><line>2</line></clef>'
                                     '<clef number="2"><sign>F</sign><line>4</line></clef>')
                    else:
                        lowp = sorted(n.midi for n in tr.notes)[len(tr.notes) // 2] < 55
                        attrs.append("<clef><sign>F</sign><line>4</line></clef>" if lowp else
                                     "<clef><sign>G</sign><line>2</line></clef>")
                m.append("<attributes>" + "".join(attrs) + "</attributes>")
            if pi == 1:
                for tt, bpm in tempo_marks:
                    if bs <= tt < be:
                        if tt > bs:
                            m.append(f"<forward><duration>{tt - bs}</duration></forward>")
                        m.append(f'<direction placement="above"><direction-type><metronome><beat-unit>quarter'
                                 f'</beat-unit><per-minute>{bpm}</per-minute></metronome></direction-type>'
                                 f'<sound tempo="{bpm}"/></direction>')
                        if tt > bs:
                            m.append(f"<backup><duration>{tt - bs}</duration></backup>")
            first_voice = True
            vno = 0
            for st in ((1, 2) if two else (1,)):
                # the notes sounding in this bar, cut at the barlines
                segs = []
                for n in staves[st]:
                    if n.end <= bs or n.start >= be:
                        continue
                    s, e = max(n.start, bs), min(n.end, be)
                    segs.append((s, e, n, n.start < bs, n.end > be))
                # chords = same start and end; then lines (voices) that never overlap
                chords: dict[tuple[int, int], list] = {}
                for sg in segs:
                    chords.setdefault((sg[0], sg[1]), []).append(sg)
                lines: list[list] = []
                for key in sorted(chords):
                    for ln in lines:
                        if ln[-1][0][1] <= key[0]:
                            ln.append(chords[key])
                            break
                    else:
                        lines.append([chords[key]])
                if not lines:
                    lines = [[]]
                for li, line in enumerate(lines[:4]):
                    vno += 1
                    if not first_voice:
                        m.append(f"<backup><duration>{bl}</duration></backup>")
                    first_voice = False
                    m.extend(_voice_xml(line, li, vno, st if two else 0, bs, be, beats, btype, flats))
            m.append("</measure>")
            out.append("".join(m))
        out.append("</part>")
        parts_xml.append("".join(out))
    _fix_syllabic(parts_xml)
    head = ('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 '
            'Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n<score-partwise version="4.0">')
    work = f"<work><work-title>{escape(title)}</work-title></work>" if title else ""
    return (head + work + "<identification><encoding><software>Score Pianist MIDI import</software></encoding>"
            "</identification><part-list>" + "".join(plist) + "</part-list>" + "".join(parts_xml) + "</score-partwise>")


LEVEL = {"eighth": 1, "16th": 2, "32nd": 3, "64th": 4}
TRIP = "<time-modification><actual-notes>3</actual-notes><normal-notes>2</normal-notes></time-modification>"


def _voice_xml(line, li, vno, staff, bs, be, beats, btype, flats) -> list[str]:
    """One voice of one bar: rests, notes/chords split into written values, ties, beams, triplet brackets."""
    stf = f"<staff>{staff}</staff>" if staff else ""
    ev = []  # {"pos","dv","typ","dots","trip","rest","forward","notes"}
    pos = bs
    for chord in line + [None]:
        cs = chord[0][0] if chord else be
        if cs > pos:
            if li > 0:
                ev.append({"forward": cs - pos, "pos": pos})
            elif pos == bs and cs == be:
                ev.append({"measure_rest": be - bs, "pos": pos})
            else:
                p = pos
                for dv, typ, dots, trip in _split_value(cs - pos):
                    ev.append({"pos": p, "dv": dv, "typ": typ, "dots": dots, "trip": trip, "rest": True})
                    p += dv
        if not chord:
            break
        s, e = chord[0][0], chord[0][1]
        pieces = _split_value(e - s)
        p = s
        for pk, (dv, typ, dots, trip) in enumerate(pieces):
            notes = []
            for _, _, n, tie_in, tie_out in sorted(chord, key=lambda x: -x[2].midi):
                notes.append((n, tie_in or pk > 0, tie_out or pk < len(pieces) - 1, n.lyric if pk == 0 and not tie_in else None))
            ev.append({"pos": p, "dv": dv, "typ": typ, "dots": dots, "trip": trip, "rest": False, "notes": notes})
            p += dv
        pos = e
    # beams: notes of an eighth or shorter, inside one beat, with no rest between
    beat = 36 if (btype == 8 and beats % 3 == 0) else (24 if btype <= 4 else 12)
    groups, cur = [], []
    for x in ev:
        ok = x.get("notes") and LEVEL.get(x["typ"]) and (x["pos"] - bs) // beat == (x["pos"] + x["dv"] - 1 - bs) // beat
        if ok and cur and (cur[-1]["pos"] + cur[-1]["dv"] == x["pos"]) and (cur[0]["pos"] - bs) // beat == (x["pos"] - bs) // beat:
            cur.append(x)
        else:
            if len(cur) > 1:
                groups.append(cur)
            cur = [x] if ok else []
    if len(cur) > 1:
        groups.append(cur)
    for g in groups:
        for k, x in enumerate(g):
            lv = LEVEL[x["typ"]]
            beams = []
            for L in range(1, lv + 1):
                pv = k > 0 and LEVEL[g[k - 1]["typ"]] >= L
                nx = k < len(g) - 1 and LEVEL[g[k + 1]["typ"]] >= L
                kind = ("continue" if pv and nx else "end" if pv else "begin" if nx else
                        ("backward hook" if k > 0 else "forward hook"))
                beams.append(f'<beam number="{L}">{kind}</beam>')
            x["beams"] = "".join(beams)
    # triplet brackets
    open_ = None
    for x in ev:
        if "dv" not in x:
            continue
        if x["trip"]:
            if open_ is None:
                open_ = {"unit": x["dv"], "acc": 0}
                x["tuplet"] = "start"
            open_["acc"] += x["dv"]
            if open_["acc"] >= 3 * open_["unit"]:
                x["tuplet"] = "stop" if x.get("tuplet") != "start" else None
                open_ = None
        elif open_ is not None:
            open_ = None
    out = []
    for x in ev:
        if "forward" in x:
            out.append(f"<forward><duration>{x['forward']}</duration><voice>{vno}</voice>{stf}</forward>")
            continue
        if "measure_rest" in x:
            out.append(f'<note><rest measure="yes"/><duration>{x["measure_rest"]}</duration><voice>{vno}</voice>{stf}</note>')
            continue
        tup = f'<tuplet type="{x["tuplet"]}" bracket="yes"/>' if x.get("tuplet") else ""
        tail = f"<type>{x['typ']}</type>" + "<dot/>" * x["dots"] + (TRIP if x["trip"] else "")
        if x["rest"]:
            out.append(f"<note><rest/><duration>{x['dv']}</duration><voice>{vno}</voice>{tail}{stf}"
                       + (f"<notations>{tup}</notations>" if tup else "") + "</note>")
            continue
        for ci, (n, tin, tout, lyric) in enumerate(x["notes"]):
            ties = ('<tie type="stop"/>' if tin else "") + ('<tie type="start"/>' if tout else "")
            nots = ('<tied type="stop"/>' if tin else "") + ('<tied type="start"/>' if tout else "") + (tup if ci == 0 else "")
            lyr = ""
            if lyric and ci == 0:
                txt, syl = (lyric[:-1], "begin") if lyric.endswith("-") else (lyric, "single")
                lyr = f'<lyric number="1"><syllabic>{syl}</syllabic><text>{escape(txt)}</text></lyric>'
            out.append("<note>" + ("<chord/>" if ci else "") + _pitch(n.midi, flats) +
                       f"<duration>{x['dv']}</duration>{ties}<voice>{vno}</voice>{tail}{stf}"
                       + (x.get("beams", "") if ci == 0 else "")
                       + (f"<notations>{nots}</notations>" if nots else "") + lyr + "</note>")
    return out


def _fix_syllabic(parts: list[str]) -> None:
    """A syllable after one that ended with '-' is 'middle' or 'end', not 'single'."""
    import re
    for k, p in enumerate(parts):
        out, cont = [], False
        for chunk in re.split(r"(<syllabic>\w+</syllabic>)", p):
            mm = re.fullmatch(r"<syllabic>(\w+)</syllabic>", chunk)
            if mm:
                s = mm.group(1)
                if cont:
                    s = "middle" if s == "begin" else "end"
                cont = s in ("begin", "middle")
                chunk = f"<syllabic>{s}</syllabic>"
            out.append(chunk)
        parts[k] = "".join(out)


if __name__ == "__main__":
    import sys
    from pathlib import Path
    src = Path(sys.argv[1])
    xml = to_musicxml(src.read_bytes(), src.stem)
    (Path(sys.argv[2]) if len(sys.argv) > 2 else src.with_suffix(".musicxml")).write_text(xml, encoding="utf-8")
