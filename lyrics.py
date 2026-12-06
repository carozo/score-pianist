"""Read / write lyrics on a MusicXML part.

Text format (same idea as MuseScore lyric entry):
  * words separated by spaces or new lines
  * syllables inside a word separated by "-"        Ca-ro mio ben
  * "_" on its own = keep singing the previous syllable on the next note (melisma)
"""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET

ORDER_AFTER_LYRIC = ("play", "listen")


def _local(tag) -> str:
    return tag.split("}", 1)[-1] if isinstance(tag, str) else ""


def _child(el, name):
    return next((c for c in el if _local(c.tag) == name), None)


def _parse(xml: str) -> tuple[ET.Element, str]:
    # keep the XML declaration / DOCTYPE header so other programs still recognise the file
    m = re.match(r"\s*(<\?xml[^>]*>\s*)?(<!DOCTYPE[^>]*>\s*)?", xml)
    header = (m.group(1) or '<?xml version="1.0" encoding="UTF-8"?>\n') + (m.group(2) or "")
    return ET.fromstring(xml.encode("utf-8")), header


def _part(root, part_id):
    for p in root:
        if _local(p.tag) == "part" and p.get("id") == part_id:
            return p
    raise KeyError(part_id)


def singable_notes(part) -> list[ET.Element]:
    """Notes that start a sung syllable: pitched, not rests, not chord tones, not grace, not tie continuations."""
    out = []
    for m in part:
        if _local(m.tag) != "measure":
            continue
        for n in m:
            if _local(n.tag) != "note":
                continue
            if _child(n, "rest") is not None or _child(n, "chord") is not None or _child(n, "grace") is not None:
                continue
            if _child(n, "pitch") is None:
                continue
            ties = [t.get("type") for t in n if _local(t.tag) == "tie"]
            if "stop" in ties:
                continue
            out.append(n)
    return out


def tokenize(text: str) -> list[tuple[str, str]]:
    """→ [(syllable, syllabic)] where syllabic ∈ single|begin|middle|end, or ("_", "extend")."""
    toks = []
    for word in text.split():
        if word == "_":
            toks.append(("_", "extend"))
            continue
        parts = [p for p in word.split("-") if p != ""]
        if not parts:
            continue
        if len(parts) == 1:
            toks.append((parts[0], "single"))
        else:
            for i, p in enumerate(parts):
                toks.append((p, "begin" if i == 0 else "end" if i == len(parts) - 1 else "middle"))
    return toks


def get_text(xml: str, part_id: str) -> dict:
    root, _ = _parse(xml)
    notes = singable_notes(_part(root, part_id))
    words, cur, pending_extends = [], "", 0
    for n in notes:
        lyr = next((l for l in n if _local(l.tag) == "lyric" and l.get("number", "1") in ("1", "")), None)
        if lyr is None:
            if words or cur:
                pending_extends += 1
            continue
        text_el = _child(lyr, "text")
        syl = (_child(lyr, "syllabic").text if _child(lyr, "syllabic") is not None else "single") or "single"
        t = (text_el.text or "").strip() if text_el is not None else ""
        if pending_extends:
            (words.append(cur) if cur else None)
            cur = ""
            words.extend(["_"] * pending_extends)
            pending_extends = 0
        if syl in ("single", "begin"):
            if cur:
                words.append(cur)
            cur = t
        else:
            cur = (cur + "-" if cur else "") + t
        if syl in ("single", "end"):
            words.append(cur)
            cur = ""
    if cur:
        words.append(cur)
    # one line per ~8 words keeps the editor readable
    lines = [" ".join(words[i:i + 8]) for i in range(0, len(words), 8)]
    return {"text": "\n".join(lines), "notes": len(notes)}


def set_text(xml: str, part_id: str, text: str) -> tuple[str, dict]:
    root, header = _parse(xml)
    notes = singable_notes(_part(root, part_id))
    # remove existing verse-1 lyrics on that part
    for m in _part(root, part_id):
        for n in m:
            for l in [l for l in n if _local(l.tag) == "lyric" and l.get("number", "1") in ("1", "")]:
                n.remove(l)
    toks = tokenize(text)
    ni, last = 0, None
    for syl, kind in toks:
        if ni >= len(notes):
            break
        n = notes[ni]
        ni += 1
        if kind == "extend":
            if last is not None and _child(last, "extend") is None:
                ET.SubElement(last, "extend")
            continue
        lyr = ET.Element("lyric", {"number": "1"})
        ET.SubElement(lyr, "syllabic").text = kind
        ET.SubElement(lyr, "text").text = syl
        # schema order: lyric goes before <play>/<listen>, after everything else
        idx = next((i for i, c in enumerate(n) if _local(c.tag) in ORDER_AFTER_LYRIC), len(n))
        n.insert(idx, lyr)
        last = lyr
    used = min(len(toks), len(notes))
    stats = {"syllables": len(toks), "notes": len(notes), "unused_syllables": max(0, len(toks) - len(notes)),
             "notes_without_text": max(0, len(notes) - used)}
    return header + ET.tostring(root, encoding="unicode"), stats
