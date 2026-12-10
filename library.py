"""Score library: every processed score lives in library/<id>/

  library/<id>/meta.json          title, dates, source files, engine, saved settings
  library/<id>/score.musicxml     current MusicXML
  library/<id>/versions/          earlier MusicXML (kept when you upload a corrected one)
  library/<id>/original/          the PDF / photos it came from

Deleting moves a score to library/.trash/ instead of erasing it.
"""
from __future__ import annotations

import json
import re
import shutil
import threading
import time
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).parent / "library"
ROOT.mkdir(exist_ok=True)
_LOCK = threading.Lock()
_ID = re.compile(r"^[0-9a-f]{12}$")


def _dir(score_id: str) -> Path:
    if not _ID.match(score_id or ""):
        raise KeyError(score_id)
    d = ROOT / score_id
    if not (d / "meta.json").exists():
        raise KeyError(score_id)
    return d


def clean_title(filename: str) -> str:
    stem = Path(filename).stem
    stem = re.sub(r"^\d{3}-", "", stem)                      # upload index prefix
    stem = re.sub(r"[_-][0-9a-f]{16,}$", "", stem)            # long hashes from download sites
    stem = re.sub(r"^(www\.)?[\w-]+\.(info|com|net|org)[-_]", "", stem)  # site-name prefixes
    stem = re.sub(r"[_]+", " ", stem).strip(" -")
    if " " not in stem:
        stem = stem.replace("-", " ")
    return stem[:1].upper() + stem[1:] if stem else "Untitled score"


# Surname (as it appears in file names / score headers) → how to print it on a title card.
COMPOSERS = {
    "bellini": "Vincenzo Bellini", "donizetti": "Gaetano Donizetti", "verdi": "Giuseppe Verdi", "rossini": "Gioachino Rossini",
    "puccini": "Giacomo Puccini", "mozart": "Wolfgang Amadeus Mozart", "handel": "George Frideric Handel",
    "haendel": "George Frideric Handel", "händel": "George Frideric Handel", "bach": "Johann Sebastian Bach",
    "schubert": "Franz Schubert", "schumann": "Robert Schumann", "brahms": "Johannes Brahms", "mendelssohn": "Felix Mendelssohn",
    "beethoven": "Ludwig van Beethoven", "haydn": "Joseph Haydn", "faure": "Gabriel Fauré", "fauré": "Gabriel Fauré",
    "debussy": "Claude Debussy", "ravel": "Maurice Ravel", "gounod": "Charles Gounod", "massenet": "Jules Massenet",
    "bizet": "Georges Bizet", "duparc": "Henri Duparc", "hahn": "Reynaldo Hahn", "poulenc": "Francis Poulenc",
    "tosti": "Francesco Paolo Tosti", "caccini": "Giulio Caccini", "giordani": "Giuseppe Giordani", "pergolesi": "Giovanni Battista Pergolesi",
    "scarlatti": "Alessandro Scarlatti", "caldara": "Antonio Caldara", "durante": "Francesco Durante", "carissimi": "Giacomo Carissimi",
    "vivaldi": "Antonio Vivaldi", "monteverdi": "Claudio Monteverdi", "purcell": "Henry Purcell", "dowland": "John Dowland",
    "paisiello": "Giovanni Paisiello", "stradella": "Alessandro Stradella", "marcello": "Benedetto Marcello",
    "wolf": "Hugo Wolf", "strauss": "Richard Strauss", "mahler": "Gustav Mahler", "grieg": "Edvard Grieg",
    "tchaikovsky": "Pyotr Ilyich Tchaikovsky", "rachmaninoff": "Sergei Rachmaninoff", "rachmaninov": "Sergei Rachmaninoff",
    "granados": "Enrique Granados", "falla": "Manuel de Falla", "obradors": "Fernando Obradors", "turina": "Joaquín Turina",
    "montsalvatge": "Xavier Montsalvatge", "rodrigo": "Joaquín Rodrigo", "ginastera": "Alberto Ginastera",
    "guastavino": "Carlos Guastavino", "piazzolla": "Astor Piazzolla", "fabini": "Eduardo Fabini", "villa-lobos": "Heitor Villa-Lobos",
    "villalobos": "Heitor Villa-Lobos", "barber": "Samuel Barber", "copland": "Aaron Copland", "britten": "Benjamin Britten",
    "quilter": "Roger Quilter", "vaughan": "Ralph Vaughan Williams", "lehar": "Franz Lehár", "offenbach": "Jacques Offenbach",
    "cilea": "Francesco Cilea", "mascagni": "Pietro Mascagni", "leoncavallo": "Ruggero Leoncavallo", "respighi": "Ottorino Respighi",
    "gluck": "Christoph Willibald Gluck", "lully": "Jean-Baptiste Lully", "rameau": "Jean-Philippe Rameau",
    "chausson": "Ernest Chausson", "satie": "Erik Satie", "delibes": "Léo Delibes", "saint-saens": "Camille Saint-Saëns",
    "saint-saëns": "Camille Saint-Saëns", "dvorak": "Antonín Dvořák", "dvořák": "Antonín Dvořák", "liszt": "Franz Liszt",
    "chopin": "Frédéric Chopin", "mompou": "Federico Mompou", "toldra": "Eduard Toldrà", "toldrà": "Eduard Toldrà",
    "nin": "Joaquín Nin", "ponce": "Manuel M. Ponce", "lara": "Agustín Lara", "buchardo": "Carlos López Buchardo",
}


def display_title(title: str) -> str:
    """Tidy an OCR/OMR title for a title card: fix doubled quotes, and calm down ALL CAPS."""
    t = re.sub(r"['’`´]{2,}", "’", title or "").replace("'", "’").strip()
    t = re.sub(r"\s+", " ", t)
    letters = [c for c in t if c.isalpha()]
    if letters and sum(c.isupper() for c in letters) / len(letters) > 0.8:
        t = t.lower()
        t = t[:1].upper() + t[1:]
        t = re.sub(r"([.!?]\s+)(\w)", lambda m: m.group(1) + m.group(2).upper(), t)
    t = re.sub(r"’\s+", "’", t)
    return t


def guess_composer(xml: str, names: list[str]) -> str:
    """Composer from the MusicXML <creator type="composer">, else a known name in the file name / score text."""
    try:
        root = ET.fromstring(xml.encode("utf-8"))
        for el in root.iter():
            if isinstance(el.tag, str) and el.tag.split("}")[-1] == "creator" and el.get("type") == "composer" and (el.text or "").strip():
                return el.text.strip()
        words = " ".join((el.text or "") for el in root.iter()
                         if isinstance(el.tag, str) and el.tag.split("}")[-1] in ("credit-words", "words"))
    except ET.ParseError:
        words = ""
    hay = (" ".join(names) + " " + words).lower()
    for key in sorted(COMPOSERS, key=len, reverse=True):
        if re.search(r"(?<![a-zà-ÿ])" + re.escape(key) + r"(?![a-zà-ÿ])", hay):
            return COMPOSERS[key]
    return ""


def xml_info(xml: str) -> dict:
    info = {"title": None, "parts": [], "measures": 0, "staves": 0}
    try:
        root = ET.fromstring(xml.encode("utf-8"))
        strip = lambda t: t.split("}", 1)[-1]
        for el in root.iter():
            tag = strip(el.tag) if isinstance(el.tag, str) else ""
            if tag in ("work-title", "movement-title") and (el.text or "").strip() and not info["title"]:
                info["title"] = el.text.strip()
            elif tag == "part-name" and (el.text or "").strip():
                info["parts"].append(el.text.strip())
        for part in (e for e in root if isinstance(e.tag, str) and strip(e.tag) == "part"):
            st = next((int(x.text) for x in part.iter() if isinstance(x.tag, str) and strip(x.tag) == "staves" and (x.text or "").isdigit()), 1)
            info["staves"] += st
        first_part = next((e for e in root if isinstance(e.tag, str) and strip(e.tag) == "part"), None)
        if first_part is not None:
            info["measures"] = sum(1 for m in first_part if strip(m.tag) == "measure")
    except ET.ParseError:
        pass
    return info


def _write_meta(d: Path, meta: dict) -> None:
    tmp = d / "meta.json.tmp"
    tmp.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(d / "meta.json")


def create(xml: str, sources: list[Path], engine: str | None) -> dict:
    sid = uuid.uuid4().hex[:12]
    d = ROOT / sid
    (d / "original").mkdir(parents=True)
    names = []
    for p in sources:
        name = re.sub(r"^\d{3}-", "", p.name)
        shutil.copy(p, d / "original" / name)
        names.append(name)
    (d / "score.musicxml").write_text(xml, encoding="utf-8")
    info = xml_info(xml)
    now = time.time()
    meta = {
        "id": sid,
        "title": display_title(info["title"] or clean_title(sources[0].name if sources else "score")),
        "composer": guess_composer(xml, names),
        "created": now, "updated": now, "opened": now,
        "sources": names, "engine": engine,
        "parts": info["parts"], "measures": info["measures"],
        "settings": {},
    }
    _write_meta(d, meta)
    return meta


def list_scores() -> list[dict]:
    out = []
    for m in ROOT.glob("*/meta.json"):
        try:
            out.append(json.loads(m.read_text(encoding="utf-8")))
        except Exception:
            continue
    return sorted(out, key=lambda m: m.get("opened", m.get("updated", 0)), reverse=True)


def get(score_id: str) -> dict:
    d = _dir(score_id)
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    if "composer" not in meta:  # scores saved before titles/composers existed
        xml = (d / "score.musicxml").read_text(encoding="utf-8")
        meta = update(score_id, {"composer": guess_composer(xml, meta.get("sources", [])),
                                 "title": display_title(meta.get("title", ""))}, bump=False)
    return meta


def sources(score_id: str) -> list[Path]:
    """The original files (PDF / images) in upload order."""
    d = _dir(score_id) / "original"
    meta = json.loads((_dir(score_id) / "meta.json").read_text(encoding="utf-8"))
    return [d / n for n in meta.get("sources", []) if (d / n).exists() and (d / n).suffix.lower() != ".musicxml"
            and (d / n).suffix.lower() not in (".xml", ".mxl", ".mid", ".midi", ".kar")]


def staves_per_system(score_id: str) -> int:
    return max(1, xml_info((_dir(score_id) / "score.musicxml").read_text(encoding="utf-8"))["staves"])


def path(score_id: str, name: str) -> Path:
    return _dir(score_id) / name


def musicxml(score_id: str, touch: bool = True) -> str:
    d = _dir(score_id)
    if touch:
        update(score_id, {"opened": time.time()}, bump=False)
    return (d / "score.musicxml").read_text(encoding="utf-8")


def update(score_id: str, patch: dict, bump: bool = True) -> dict:
    with _LOCK:
        d = _dir(score_id)
        meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
        if "title" in patch and str(patch["title"]).strip():
            meta["title"] = str(patch["title"]).strip()[:200]
        if "composer" in patch:
            meta["composer"] = str(patch["composer"] or "").strip()[:200]
        for k in ("video", "youtube", "coloratura", "coloraturaVideo"):
            if k in patch:
                meta[k] = patch[k]
        if isinstance(patch.get("settings"), dict):
            meta["settings"] = {**meta.get("settings", {}), **patch["settings"]}
        if "opened" in patch:
            meta["opened"] = patch["opened"]
        if bump:
            meta["updated"] = time.time()
        _write_meta(d, meta)
        return meta


def replace_musicxml(score_id: str, xml: str, keep_settings: bool = False) -> dict:
    d = _dir(score_id)
    versions = d / "versions"
    versions.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    shutil.copy(d / "score.musicxml", versions / f"score-{stamp}.musicxml")
    (d / "score.musicxml").write_text(xml, encoding="utf-8")
    info = xml_info(xml)
    meta = update(score_id, {})
    meta.update({"parts": info["parts"], "measures": info["measures"]})
    if not keep_settings:
        meta["corrected"] = True
        meta["settings"].pop("roles", None)  # parts may have changed
    _write_meta(d, meta)
    return meta


def original_path(score_id: str, name: str) -> Path:
    d = _dir(score_id) / "original"
    p = (d / name).resolve()
    if p.parent != d.resolve() or not p.exists():
        raise KeyError(name)
    return p


def delete(score_id: str) -> None:
    d = _dir(score_id)
    trash = ROOT / ".trash"
    trash.mkdir(exist_ok=True)
    shutil.move(str(d), str(trash / f"{score_id}-{int(time.time())}"))
