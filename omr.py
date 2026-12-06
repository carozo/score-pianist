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


# --------------------------------------------------------------------------- main entry

def process(inputs: list[Path], engine: str = "auto", log: Log = _default_log,
            work_dir: Path | None = None) -> str:
    """Return MusicXML text for the given files (in page order)."""
    inputs = [Path(p) for p in inputs]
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
                return merge_musicxml(pages)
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
