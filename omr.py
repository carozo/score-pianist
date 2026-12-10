#!/usr/bin/env python3
"""
omr.py — turn images or PDFs of sheet music into a single MusicXML file.

Engines (tried in the order given by --engine / OMR_ENGINE, default "auto"):
  audiveris  Best for clean printed scores and multi-page PDFs (Java app, must be on PATH
             or set AUDIVERIS_BIN). https://github.com/Audiveris/audiveris
  homr       Vision-transformer OMR, robust to phone photos. `pip install homr`
  oemer      Older deep-learning OMR, slower. `pip install oemer`

Usage:
  python omr.py score.pdf -o score.musicxml
  python omr.py page1.jpg page2.jpg --engine homr -o out.musicxml
  python omr.py song.mxl -o song.musicxml          # just unpacks compressed MusicXML
"""
from __future__ import annotations

import argparse
import copy
import glob
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Callable

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"}
XML_EXT = {".musicxml", ".xml"}
MXL_EXT = {".mxl"}
PDF_EXT = {".pdf"}
MIDI_EXT = {".mid", ".midi", ".kar"}

Log = Callable[[str], None]


def _default_log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- utilities

def read_mxl(path: Path) -> str:
    """Return the MusicXML text inside a compressed .mxl archive."""
    with zipfile.ZipFile(path) as z:
        root_name = None
        if "META-INF/container.xml" in z.namelist():
            c = ET.fromstring(z.read("META-INF/container.xml"))
            rf = c.find(".//{*}rootfile")
            if rf is not None:
                root_name = rf.get("full-path")
        if not root_name:
            root_name = next(n for n in z.namelist()
                             if n.endswith((".xml", ".musicxml")) and not n.startswith("META-INF"))
        return z.read(root_name).decode("utf-8")


def pdf_to_images(pdf: Path, out_dir: Path, dpi: int = 300, log: Log = _default_log) -> list[Path]:
    from pdf2image import convert_from_path  # uses poppler's pdftoppm
    log(f"Rasterizing {pdf.name} at {dpi} dpi…")
    pages = convert_from_path(str(pdf), dpi=dpi, grayscale=True)
    paths = []
    for i, page in enumerate(pages, 1):
        p = out_dir / f"page-{i:03d}.png"
        page.save(p)
        paths.append(p)
    log(f"  {len(paths)} page(s)")
    return paths


def preprocess_image(src: Path, out_dir: Path, log: Log = _default_log) -> Path:
    """Grayscale, upscale small photos, normalize contrast. Keeps it gentle — OMR models
    are trained on fairly natural images, so heavy binarization usually hurts."""
    from PIL import Image, ImageOps
    img = Image.open(src)
    img = ImageOps.exif_transpose(img).convert("L")
    w, h = img.size
    if max(w, h) < 2000:  # phone screenshots / small scans: staff lines too thin otherwise
        scale = 2000 / max(w, h)
        img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
        log(f"  upscaled {src.name} ×{scale:.2f}")
    img = ImageOps.autocontrast(img, cutoff=1)
    out = out_dir / (src.stem + "-prep.png")
    img.save(out)
    return out


# --------------------------------------------------------------------------- engines

def _run(cmd: list[str], log: Log, cwd: Path | None = None, timeout: int = 1800) -> None:
    log("$ " + " ".join(cmd))
    proc = subprocess.Popen(cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    assert proc.stdout
    for line in proc.stdout:
        line = line.rstrip()
        if line:
            log("  " + line[-300:])
    rc = proc.wait(timeout=timeout)
    if rc != 0:
        raise RuntimeError(f"{cmd[0]} exited with code {rc}")


def _newest(pattern_dir: Path, exts: tuple[str, ...]) -> Path | None:
    files = [Path(f) for e in exts for f in glob.glob(str(pattern_dir / f"**/*{e}"), recursive=True)]
    return max(files, key=lambda f: f.stat().st_mtime) if files else None


def engine_available(name: str) -> bool:
    if name == "homr":
        return shutil.which("homr") is not None
    if name == "oemer":
        return shutil.which("oemer") is not None
    if name == "audiveris":
        return _audiveris_bin() is not None
    return False


def _audiveris_bin() -> str | None:
    env = os.environ.get("AUDIVERIS_BIN")
    if env and Path(env).exists():
        return env
    for cand in ("audiveris", "Audiveris",
                 "/Applications/Audiveris.app/Contents/MacOS/Audiveris"):
        p = shutil.which(cand) or (cand if Path(cand).exists() else None)
        if p:
            return p
    return None


def run_homr(image: Path, work: Path, log: Log) -> str:
    tmp = work / f"homr-{image.stem}"
    tmp.mkdir(exist_ok=True)
    local = tmp / image.name
    shutil.copy(image, local)
    _run(["homr", str(local)], log, cwd=tmp)
    out = _newest(tmp, (".musicxml",))
    if not out:
        raise RuntimeError("homr produced no MusicXML")
    return out.read_text(encoding="utf-8")


def run_oemer(image: Path, work: Path, log: Log) -> str:
    tmp = work / f"oemer-{image.stem}"
    tmp.mkdir(exist_ok=True)
    _run(["oemer", "-o", str(tmp), str(image)], log, cwd=tmp)
    out = _newest(tmp, (".musicxml", ".xml"))
    if not out:
        raise RuntimeError("oemer produced no MusicXML")
    return out.read_text(encoding="utf-8")


def run_audiveris(source: Path, work: Path, log: Log) -> str:
    """Audiveris reads PDFs and images directly, and handles multi-page books itself."""
    tmp = work / f"audiveris-{source.stem}"
    tmp.mkdir(exist_ok=True)
    _run([_audiveris_bin(), "-batch", "-export", "-output", str(tmp), "--", str(source)], log)
    out = _newest(tmp, (".mxl", ".musicxml", ".xml"))
    if not out:
        raise RuntimeError("Audiveris produced no MusicXML")
    return read_mxl(out) if out.suffix == ".mxl" else out.read_text(encoding="utf-8")


ENGINES = {"homr": run_homr, "oemer": run_oemer, "audiveris": run_audiveris}


# --------------------------------------------------------------------------- merging

def _strip_ns(xml: str) -> ET.Element:
    root = ET.fromstring(xml.encode("utf-8"))
    for el in root.iter():
        if isinstance(el.tag, str) and el.tag.startswith("{"):
            el.tag = el.tag.split("}", 1)[1]
    return root


def merge_musicxml(pages: list[str]) -> str:
    """Concatenate score-partwise documents page after page. Parts are matched by order
    (OMR engines name them P1, P2… per page). A page with fewer parts just adds rests
    nowhere — we keep its measures only for the parts it has."""
    if len(pages) == 1:
        return pages[0]
    base = _strip_ns(pages[0])
    base_parts = base.findall("part")
    counters = []
    for p in base_parts:
        nums = [int(m.get("number")) for m in p.findall("measure") if (m.get("number") or "").isdigit()]
        counters.append(max(nums) if nums else len(p.findall("measure")))
    for xml in pages[1:]:
        doc = _strip_ns(xml)
        for i, part in enumerate(doc.findall("part")):
            if i >= len(base_parts):
                break
            for m in part.findall("measure"):
                m2 = copy.deepcopy(m)
                counters[i] += 1
                m2.set("number", str(counters[i]))
                # a page break is natural here; drop repeated clef/key/time only if identical? keep — harmless
                base_parts[i].append(m2)
    body = ET.tostring(base, encoding="unicode")
    return ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
            '"http://www.musicxml.org/dtds/partwise.dtd">\n' + body)


# --------------------------------------------------------------------------- voice line read as its own system

def _measure_len(m: ET.Element) -> int:
    """Length of a measure in divisions (the furthest point any voice reaches)."""
    pos = end = 0
    for el in m:
        if el.tag == "note":
            if el.find("grace") is not None or el.find("chord") is not None:
                continue
            pos += int(el.findtext("duration") or 0)
        elif el.tag == "backup":
            pos -= int(el.findtext("duration") or 0)
        elif el.tag == "forward":
            pos += int(el.findtext("duration") or 0)
        end = max(end, pos)
    return end


def _staves_used(m: ET.Element) -> set[str]:
    return {n.findtext("staff") or "1" for n in m.findall("note")}


def split_voice_systems(xml: str, log: Log = _default_log) -> str:
    """Fix scores where a voice staff above the piano was read as a separate system.

    In a song whose voice enters after a piano introduction, the first systems have 2 staves; homr then
    reads the 1-staff voice line as its own system and writes its bars BEFORE the piano bars under it
    (voice bars 15-20, then piano bars 21-26 for the same music). This puts every such voice line back
    on top of its piano system, as a separate "Voice" part, with rests where the voice is silent.
    Scores that don't look like that come back unchanged."""
    root = _strip_ns(xml)
    parts = root.findall("part")
    if len(parts) != 1:
        return xml
    measures = parts[0].findall("measure")
    # systems: a new one at <print new-system/> or at a page start (attributes with divisions)
    systems: list[list[ET.Element]] = []
    for i, m in enumerate(measures):
        pr = m.find("print")
        page = any(a.find("divisions") is not None for a in m.findall("attributes"))
        if i == 0 or (pr is not None and (pr.get("new-system") == "yes" or pr.get("new-page") == "yes")) or page:
            systems.append([])
        systems[-1].append(m)
    kinds = []
    for sy in systems:
        used = set().union(*(_staves_used(m) for m in sy))
        kinds.append("one" if used <= {"1"} else "two")
    # a 1-staff system followed by a 2-staff system = a voice line and its piano
    pairs = {i: i + 1 for i in range(len(systems) - 1) if kinds[i] == "one" and kinds[i + 1] == "two"}
    if not pairs or sum(kinds[i] == "two" for i in range(len(systems))) < 2:
        return xml
    voice_of = {v: k for k, v in pairs.items()}  # piano system → its voice system

    divisions, time_attr, key_attr = 1, None, None
    voice_div = None
    piano_ms: list[ET.Element] = []
    voice_ms: list[ET.Element] = []
    pending: list[ET.Element] = []        # divisions/key/time met in a voice system, for the piano part
    mismatched = 0

    def track(m: ET.Element) -> None:
        nonlocal divisions, time_attr, key_attr
        for a in m.findall("attributes"):
            if a.find("divisions") is not None:
                divisions = int(a.findtext("divisions"))
            if a.find("time") is not None:
                time_attr = copy.deepcopy(a.find("time"))
            if a.find("key") is not None:
                key_attr = copy.deepcopy(a.find("key"))

    def voice_measure(src: ET.Element | None, length: int, div: int) -> ET.Element:
        nonlocal voice_div
        vm = ET.Element("measure")
        attrs = ET.SubElement(vm, "attributes")
        if voice_div != div:
            ET.SubElement(attrs, "divisions").text = str(div)
            voice_div = div
        if not voice_ms:
            if key_attr is not None:
                attrs.append(copy.deepcopy(key_attr))
            if time_attr is not None:
                attrs.append(copy.deepcopy(time_attr))
            clef = ET.SubElement(attrs, "clef")
            ET.SubElement(clef, "sign").text = "G"
            ET.SubElement(clef, "line").text = "2"
        if src is None:
            n = ET.SubElement(vm, "note")
            ET.SubElement(n, "rest", {"measure": "yes"})
            ET.SubElement(n, "duration").text = str(max(1, length))
            ET.SubElement(n, "voice").text = "1"
        else:
            for el in src:
                if el.tag == "print":
                    continue
                if el.tag == "attributes":
                    for c in list(el):
                        if c.tag in ("staves", "part-symbol", "divisions"):
                            el.remove(c)
                        elif c.tag == "clef":
                            if c.get("number") not in (None, "1"):
                                el.remove(c)
                            else:
                                c.attrib.pop("number", None)
                    if len(el):
                        for c in el:
                            if c.tag != "clef" or attrs.find("clef") is None:
                                attrs.append(copy.deepcopy(c))
                    continue
                el2 = copy.deepcopy(el)
                st = el2.find("staff")
                if st is not None:
                    el2.remove(st)
                vm.append(el2)
        if not len(attrs):
            vm.remove(attrs)
        return vm

    for si, sy in enumerate(systems):
        if si in pairs:            # a voice line: kept for the piano system after it
            for m in sy:
                track(m)
                for a in m.findall("attributes"):
                    keep = [copy.deepcopy(c) for c in a if c.tag in ("divisions", "key", "time")]
                    if keep:
                        pending.extend(keep)
            continue
        vsys = systems[voice_of[si]] if si in voice_of else None
        vdivs = []
        if vsys:
            d = divisions
            for m in vsys:  # the voice line's divisions (same page as its piano, normally the same)
                for a in m.findall("attributes"):
                    if a.find("divisions") is not None:
                        d = int(a.findtext("divisions"))
                vdivs.append(d)
            if len(vsys) != len(sy):
                mismatched += 1
        for k, m in enumerate(sy):
            if pending:
                a = ET.Element("attributes")
                for c in pending:
                    if a.find(c.tag) is None:
                        a.append(c)
                m.insert(0, a)
                pending = []
            track(m)
            pm = copy.deepcopy(m)
            piano_ms.append(pm)
            src = vsys[k] if vsys and k < len(vsys) else None
            voice_ms.append(voice_measure(copy.deepcopy(src) if src is not None else None,
                                          _measure_len(m), vdivs[k] if src is not None else divisions))

    for i, (vm, pm) in enumerate(zip(voice_ms, piano_ms), 1):
        vm.set("number", str(i))
        pm.set("number", str(i))
    # rebuild: part-list with Voice + Piano
    plist = root.find("part-list")
    old = plist.find("score-part")
    vpart_def = ET.Element("score-part", {"id": "PV"})
    ET.SubElement(vpart_def, "part-name").text = "Voice"
    plist.insert(list(plist).index(old), vpart_def)
    root.remove(parts[0])
    vp = ET.Element("part", {"id": "PV"})
    vp.extend(voice_ms)
    pp = ET.Element("part", {"id": old.get("id")})
    pp.extend(piano_ms)
    root.append(vp)
    root.append(pp)
    log(f"The voice line had been read as separate systems: put {len(pairs)} voice line(s) back over the piano "
        f"({len(piano_ms)} bars{f', {mismatched} line(s) with a different number of bars' if mismatched else ''}).")
    body = ET.tostring(root, encoding="unicode")
    return ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" '
            '"http://www.musicxml.org/dtds/partwise.dtd">\n' + body)


def _title_from_name(p: Path) -> str:
    stem = p.stem.split("-", 1)[1] if p.stem[:3].isdigit() and "-" in p.stem else p.stem
    return stem.replace("_", " ").strip()


# --------------------------------------------------------------------------- main entry

def process(inputs: list[Path], engine: str = "auto", log: Log = _default_log,
            work_dir: Path | None = None) -> str:
    """Return MusicXML text for the given files (in page order)."""
    inputs = [Path(p) for p in inputs]
    midis = [p for p in inputs if p.suffix.lower() in MIDI_EXT]
    if midis:  # notes from the MIDI; any PDF/images uploaded with it are kept for the video
        import midi
        log(f"Reading the MIDI file {midis[0].name}…")
        xml = midi.to_musicxml(midis[0].read_bytes(), _title_from_name(midis[0]))
        if len(inputs) > 1:
            log("The PDF/images you uploaded with it are kept as the pages for the video.")
        return xml
    if len(inputs) == 1 and inputs[0].suffix.lower() in XML_EXT:
        log("Input is already MusicXML.")
        return inputs[0].read_text(encoding="utf-8")
    if len(inputs) == 1 and inputs[0].suffix.lower() in MXL_EXT:
        log("Unpacking compressed MusicXML (.mxl).")
        return read_mxl(inputs[0])

    engine = (engine or os.environ.get("OMR_ENGINE") or "auto").lower()
    order = ["audiveris", "homr", "oemer"] if engine == "auto" else [engine]
    available = [e for e in order if engine_available(e)]
    if not available:
        raise RuntimeError(
            "No OMR engine found. Install one:\n"
            "  pip install homr            (good for photos)\n"
            "  or install Audiveris        (best for printed PDFs) and set AUDIVERIS_BIN\n"
            "Or upload a MusicXML/.mxl exported from MuseScore.")

    own_tmp = work_dir is None
    work = Path(work_dir or tempfile.mkdtemp(prefix="omr-"))
    work.mkdir(parents=True, exist_ok=True)
    try:
        last_err: Exception | None = None
        for name in available:
            log(f"Engine: {name}")
            try:
                if name == "audiveris":
                    # Audiveris handles PDFs and images natively.
                    pages = [run_audiveris(src, work, log) for src in inputs]
                else:
                    images: list[Path] = []
                    for src in inputs:
                        ext = src.suffix.lower()
                        if ext in PDF_EXT:
                            images += pdf_to_images(src, work, log=log)
                        elif ext in IMAGE_EXT:
                            images.append(src)
                        else:
                            raise ValueError(f"Unsupported file type: {src.name}")
                    images = [preprocess_image(p, work, log) for p in images]
                    pages = []
                    for k, img in enumerate(images, 1):
                        log(f"Recognizing page {k}/{len(images)}…")
                        pages.append(ENGINES[name](img, work, log))
                log(f"Merging {len(pages)} page(s).")
                merged = merge_musicxml(pages)
                return split_voice_systems(merged, log) if name == "homr" else merged
            except Exception as e:  # try the next engine
                last_err = e
                log(f"{name} failed: {e}")
        raise RuntimeError(f"All OMR engines failed. Last error: {last_err}")
    finally:
        if own_tmp:
            shutil.rmtree(work, ignore_errors=True)


def main() -> None:
    ap = argparse.ArgumentParser(description="Sheet music image/PDF → MusicXML")
    ap.add_argument("inputs", nargs="+", type=Path, help="PDF, images (in page order), .mxl or .musicxml")
    ap.add_argument("-o", "--output", type=Path, default=Path("score.musicxml"))
    ap.add_argument("--engine", default=os.environ.get("OMR_ENGINE", "auto"),
                    choices=["auto", "audiveris", "homr", "oemer"])
    args = ap.parse_args()
    xml = process(args.inputs, engine=args.engine)
    args.output.write_text(xml, encoding="utf-8")
    print(f"Wrote {args.output}")


if __name__ == "__main__":
    main()
