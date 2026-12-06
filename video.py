"""Make a "piano accompaniment" video from a score in the library.

  audio   : the piano part as written, rendered in the browser (Tone.js, same piano as the app)
  picture : a title card (title + composer), then the ORIGINAL score pages (so the lyrics are there),
            two pages side by side, a highlight on the current bar with a moving cursor, and a smooth
            slide to the next page when the music gets there.

The browser sends the audio (WAV) and the time each measure starts; this module finds the bars on
the pages (layout.py), draws the frames and pipes them to ffmpeg.
"""
from __future__ import annotations

import json
import math
import shutil
import subprocess
from pathlib import Path
from typing import Callable

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

import layout

W, H = 1920, 1080
FPS = 25
PAGE_H = 1036          # pages are shown at this height
GAP = 36               # between pages
BG = (244, 239, 230)   # warm paper-ish background
HILITE = np.array([201, 118, 58], dtype=np.float32)
CURSOR = (140, 47, 43)
DIM = np.array(BG, dtype=np.float32) * 0.65

Log = Callable[[str], None]


def ffmpeg_bin() -> str | None:
    return shutil.which("ffmpeg")


# ------------------------------------------------------------------ pages & layout

def load_pages(sources: list[Path], dpi: int = 200) -> list[Image.Image]:
    pages: list[Image.Image] = []
    for src in sources:
        ext = src.suffix.lower()
        if ext == ".pdf":
            from pdf2image import convert_from_path
            pages += [p.convert("RGB") for p in convert_from_path(str(src), dpi=dpi)]
        elif ext in {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"}:
            pages.append(ImageOps.exif_transpose(Image.open(src)).convert("RGB"))
    return pages


def prepare_layout(score_dir: Path, sources: list[Path], n_measures: int, max_staves: int, log: Log) -> tuple[list[Image.Image], dict]:
    """Deskewed pages + measure boxes, cached in <score>/video_cache/."""
    cache = score_dir / "video_cache"
    meta_f = cache / "layout.json"
    if meta_f.exists():
        meta = json.loads(meta_f.read_text())
        if meta.get("n_measures") == n_measures:
            pages = [Image.open(cache / f"page-{i:03d}.png").convert("RGB") for i in range(meta["pages"])]
            return pages, meta
    log("Reading the original pages…")
    raw = load_pages(sources)
    if not raw:
        raise RuntimeError("This score has no original PDF or images to show in the video.")
    log(f"Straightening {len(raw)} page(s) and finding the bars…")
    pages = [layout.deskew(p)[0].convert("RGB") for p in raw]
    found = layout.find_measures(pages, n_measures, max_staves)
    if len(found["measures"]) < n_measures:
        raise RuntimeError(f"Could only place {len(found['measures'])} of {n_measures} bars on the pages.")
    log(f"Bars on the pages: {found['found']} found for {n_measures} in the score"
        + ("" if found["exact"] else " (spread evenly over the lines of music)"))
    cache.mkdir(exist_ok=True)
    for i, p in enumerate(pages):
        p.save(cache / f"page-{i:03d}.png")
    meta = {"n_measures": n_measures, "pages": len(pages), **found}
    meta_f.write_text(json.dumps(meta, default=float))
    return pages, meta


# ------------------------------------------------------------------ drawing helpers

def _font(size: int, bold: bool = False, italic: bool = False) -> ImageFont.ImageFont:
    names = []
    if bold:
        names += ["Georgia Bold.ttf", "/System/Library/Fonts/Supplemental/Georgia Bold.ttf", "DejaVuSerif-Bold.ttf",
                  "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf"]
    elif italic:
        names += ["Georgia Italic.ttf", "/System/Library/Fonts/Supplemental/Georgia Italic.ttf", "DejaVuSerif-Italic.ttf",
                  "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Italic.ttf"]
    names += ["Georgia.ttf", "/System/Library/Fonts/Supplemental/Georgia.ttf", "/Library/Fonts/Georgia.ttf",
              "DejaVuSerif.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf"]
    for n in names:
        try:
            return ImageFont.truetype(n, size)
        except OSError:
            continue
    return ImageFont.load_default()


def _fit_text(draw, text, max_w, size, **kw):
    while size > 24:
        f = _font(size, **kw)
        if draw.textlength(text, font=f) <= max_w:
            return f
        size -= 4
    return _font(size, **kw)


def title_card(title: str, composer: str, subtitle: str = "Piano accompaniment") -> np.ndarray:
    img = Image.new("RGB", (W, H), (29, 26, 23))
    d = ImageDraw.Draw(img)
    # a thin frame
    d.rectangle([60, 60, W - 60, H - 60], outline=(201, 118, 58), width=2)
    f_t = _fit_text(d, title, W - 300, 110, bold=True)
    f_c = _fit_text(d, composer or "", W - 300, 58, italic=True)
    f_s = _font(34)
    y = H // 2 - 120
    d.text((W // 2, y), title, font=f_t, fill=(251, 248, 242), anchor="mm")
    if composer:
        d.text((W // 2, y + 120), composer, font=f_c, fill=(217, 205, 186), anchor="mm")
    d.line([(W // 2 - 90, y + 190), (W // 2 + 90, y + 190)], fill=(201, 118, 58), width=3)
    d.text((W // 2, y + 240), subtitle.upper(), font=f_s, fill=(201, 118, 58), anchor="mm")
    return np.asarray(img)


def build_strip(pages: list[Image.Image]) -> tuple[np.ndarray, list[tuple[int, float]]]:
    """All pages side by side at display height. Returns the strip and (x_offset, scale) per page."""
    scaled, info, x = [], [], GAP
    for p in pages:
        sc = PAGE_H / p.height
        im = p.resize((max(1, int(p.width * sc)), PAGE_H), Image.LANCZOS)
        scaled.append(im)
        info.append((x, sc))
        x += im.width + GAP
    strip = Image.new("RGB", (max(x, W), H), BG)
    y0 = (H - PAGE_H) // 2
    for im, (px, _) in zip(scaled, info):
        # soft shadow + page
        sh = Image.new("RGB", (im.width, im.height), (222, 214, 200))
        strip.paste(sh, (px + 6, y0 + 6))
        strip.paste(im, (px, y0))
    return np.asarray(strip).copy(), info


def camera_for_page(info, page: int, n_pages: int, page_w: list[int]) -> float:
    """x of the strip shown at the left edge so that `page` (and the next one) are centred."""
    left = min(page, max(0, n_pages - 2))
    x0 = info[left][0] - GAP
    right = min(left + 1, n_pages - 1)
    x1 = info[right][0] + page_w[right] + GAP
    span = x1 - x0
    return x0 - (W - span) / 2


# ------------------------------------------------------------------ main

def make_video(score_dir: Path, sources: list[Path], wav: Path, measure_secs: list[float], music_secs: float,
               title: str, composer: str, out: Path, max_staves: int = 99, intro: float = 4.0,
               outro: float = 3.0, log: Log = print, progress: Callable[[float], None] = lambda f: None) -> Path:
    ff = ffmpeg_bin()
    if not ff:
        raise RuntimeError("ffmpeg isn't installed. On a Mac: brew install ffmpeg")
    n = len(measure_secs)
    pages, lay = prepare_layout(score_dir, sources, n, max_staves, log)
    boxes = lay["measures"]
    strip, info = build_strip(pages)
    page_w = [int(p.width * (PAGE_H / p.height)) for p in pages]
    y_off = (H - PAGE_H) // 2
    card = title_card(title, composer)
    # Saved as a thumbnail too
    Image.fromarray(card).save(out.with_name("thumbnail.jpg"), quality=92)

    total = intro + music_secs + outro
    frames = int(math.ceil(total * FPS))
    starts = list(measure_secs) + [music_secs]
    log(f"Making the video: {total:.0f} s, {frames} frames…")

    cmd = [ff, "-y", "-loglevel", "error",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
           "-i", str(wav),
           "-filter_complex", f"[1:a]adelay={int(intro * 1000)}:all=1,apad[a]",
           "-map", "0:v", "-map", "[a]", "-t", f"{total:.3f}",
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

    cam = camera_for_page(info, boxes[0]["page"], len(pages), page_w)
    cam_from, cam_to, slide_t0 = cam, cam, -1.0
    SLIDE = 0.8
    m = 0
    try:
        for k in range(frames):
            t = k / FPS
            if t < intro - 0.6:
                frame = card
            else:
                mt = max(0.0, t - intro)
                while m + 1 < n and starts[m + 1] <= mt:
                    m += 1
                b = boxes[m]
                target = camera_for_page(info, b["page"], len(pages), page_w)
                if target != cam_to:
                    cam_from, cam_to, slide_t0 = cam, target, t
                if slide_t0 >= 0 and t - slide_t0 < SLIDE:
                    u = (t - slide_t0) / SLIDE
                    u = u * u * (3 - 2 * u)  # ease in-out
                    cam = cam_from + (cam_to - cam_from) * u
                else:
                    cam = cam_to
                cx = int(round(cam))
                frame = np.full((H, W, 3), BG, dtype=np.uint8)
                sx0, sx1 = max(0, cx), min(strip.shape[1], cx + W)
                if sx1 > sx0:
                    frame[:, sx0 - cx:sx1 - cx] = strip[:, sx0:sx1]
                # dim the neighbouring pages peeking in at the sides
                left = min(b["page"], max(0, len(pages) - 2))
                right = min(left + 1, len(pages) - 1)
                vx0 = int(info[left][0] - GAP / 2 - cx)
                vx1 = int(info[right][0] + page_w[right] + GAP / 2 - cx)
                if vx0 > 0:
                    frame[:, :vx0] = (frame[:, :vx0] * 0.35 + DIM).astype(np.uint8)
                if vx1 < W:
                    frame[:, vx1:] = (frame[:, vx1:] * 0.35 + DIM).astype(np.uint8)
                if mt <= music_secs:
                    px, sc = info[b["page"]]
                    x0 = int(px + b["x0"] * sc) - cx
                    x1 = int(px + b["x1"] * sc) - cx
                    y0 = int(y_off + b["y0"] * sc)
                    y1 = int(y_off + b["y1"] * sc)
                    X0, X1, Y0, Y1 = max(0, x0), min(W, x1), max(0, y0), min(H, y1)
                    if X1 > X0 and Y1 > Y0:
                        reg = frame[Y0:Y1, X0:X1].astype(np.float32)
                        frame[Y0:Y1, X0:X1] = (reg * 0.8 + HILITE * 0.2).astype(np.uint8)
                        frame[Y0:Y0 + 3, X0:X1] = HILITE
                        frame[Y1 - 3:Y1, X0:X1] = HILITE
                        # cursor moving through the bar
                        dur = max(0.05, starts[m + 1] - starts[m])
                        u = min(1.0, (mt - starts[m]) / dur)
                        cxl = int(x0 + 6 + (x1 - x0 - 12) * u)
                        if 0 <= cxl < W - 3:
                            frame[Y0:Y1, cxl:cxl + 3] = CURSOR
                # fade in from the title card
                if t < intro:
                    a = (t - (intro - 0.6)) / 0.6
                    frame = (card.astype(np.float32) * (1 - a) + frame.astype(np.float32) * a).astype(np.uint8)
                # fade to background at the very end
                if t > total - 1.0:
                    a = (t - (total - 1.0))
                    frame = (frame.astype(np.float32) * (1 - a) + np.array(BG, np.float32) * a).astype(np.uint8)
            proc.stdin.write(frame.tobytes())
            if k % FPS == 0:
                progress(k / frames)
        proc.stdin.close()
    except BrokenPipeError:
        pass
    err = proc.stderr.read().decode(errors="replace")
    if proc.wait() != 0:
        raise RuntimeError("ffmpeg failed: " + err[-600:])
    progress(1.0)
    log(f"Video ready: {out.name} ({out.stat().st_size / 1e6:.1f} MB)")
    return out
