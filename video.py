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


def page_halves(pages: list[Image.Image], lay: dict) -> list[dict]:
    """Split every page in two, cutting in the gap between two systems (never through one).
    Returns [{page, y0, y1, x0, x1}] in reading order."""
    halves = []
    for p, img in enumerate(pages):
        systems = sorted([s for s in lay.get("systems", []) if s["page"] == p], key=lambda s: s["y0"])
        boxes = [b for b in lay["measures"] if b["page"] == p]
        pad = 40
        x0 = max(0, int(min((b["x0"] for b in boxes), default=0) - 110))
        x1 = min(img.width, int(max((b["x1"] for b in boxes), default=img.width) + 60))
        if x1 - x0 < img.width * 0.5:
            x0, x1 = 0, img.width
        if len(systems) >= 2:
            mid = (systems[0]["y0"] + systems[-1]["y1"]) / 2
            # cut a bit above the middle of the gap: the lower system's clefs and marks stick up into it
            gaps = [a["y1"] + 0.4 * (b["y0"] - a["y1"]) for a, b in zip(systems, systems[1:])]
            cut = int(min(gaps, key=lambda g: abs(g - mid)))
            top = 0 if p == 0 else max(0, int(systems[0]["y0"] - 160))
            bottom = min(img.height, int(systems[-1]["y1"] + 130))
            halves.append(dict(page=p, y0=top, y1=cut, x0=x0, x1=x1))
            halves.append(dict(page=p, y0=cut, y1=bottom, x0=x0, x1=x1))
        else:
            halves.append(dict(page=p, y0=0, y1=img.height, x0=x0, x1=x1))
    return halves


def render_half(img: Image.Image, h: dict) -> tuple[np.ndarray, tuple[float, int, int]]:
    """One half page, as large as fits the screen, on a paper card. Also returns how page pixels
    map to screen pixels: (scale, x offset, y offset)."""
    crop = img.crop((h["x0"], h["y0"], h["x1"], h["y1"]))
    sc = min((W - 80) / crop.width, (H - 50) / crop.height)
    im = crop.resize((max(1, int(crop.width * sc)), max(1, int(crop.height * sc))), Image.LANCZOS)
    canvas = Image.new("RGB", (W, H), BG)
    x, y = (W - im.width) // 2, (H - im.height) // 2
    canvas.paste(Image.new("RGB", im.size, (222, 214, 200)), (x + 6, y + 6))
    canvas.paste(im, (x, y))
    return np.asarray(canvas), (sc, x - h["x0"] * sc, y - h["y0"] * sc)


def draw_bar(frame: np.ndarray, rect: tuple[int, int, int, int], u: float) -> np.ndarray:
    """Highlight a bar and draw the cursor at fraction u through it."""
    x0, y0, x1, y1 = rect
    X0, X1, Y0, Y1 = max(0, x0), min(W, x1), max(0, y0), min(H, y1)
    if X1 <= X0 or Y1 <= Y0:
        return frame
    frame = frame.copy()
    reg = frame[Y0:Y1, X0:X1].astype(np.float32)
    frame[Y0:Y1, X0:X1] = (reg * 0.82 + HILITE * 0.18).astype(np.uint8)
    frame[Y0:Y0 + 3, X0:X1] = HILITE
    frame[Y1 - 3:Y1, X0:X1] = HILITE
    cx = int(x0 + 6 + (x1 - x0 - 12) * min(1.0, max(0.0, u)))
    if 0 <= cx < W - 3:
        frame[Y0:Y1, cx:cx + 3] = CURSOR
    return frame


# ------------------------------------------------------------------ main

def make_video(score_dir: Path, sources: list[Path], wav: Path, measure_secs: list[float], music_secs: float,
               title: str, composer: str, out: Path, max_staves: int = 99, intro: float = 4.0,
               outro: float = 3.0, log: Log = print, progress: Callable[[float], None] = lambda f: None,
               view_times: list[float] | None = None, bar_times: list[float] | None = None,
               view_crops: list[dict | None] | None = None, subtitle: str = "Piano accompaniment") -> Path:
    ff = ffmpeg_bin()
    if not ff:
        raise RuntimeError("ffmpeg isn't installed. On a Mac: brew install ffmpeg")
    n = len(measure_secs)
    pages, lay = prepare_layout(score_dir, sources, n, max_staves, log)
    boxes = lay["measures"]
    halves = page_halves(pages, lay)
    order = sorted(range(len(halves)), key=lambda hv: (halves[hv]["page"], halves[hv]["y0"]))
    auto_crops = [{k: int(halves[hv][k]) for k in ("x0", "y0", "x1", "y1")} for hv in order]
    custom_crops = bool(view_crops and len(view_crops) == len(order))
    if custom_crops:  # your own crops, view by view (in reading order)
        for i, c in enumerate(view_crops):
            if c:
                img = pages[halves[order[i]]["page"]]
                x0, x1 = sorted((max(0, int(c["x0"])), min(img.width, int(c["x1"]))))
                y0, y1 = sorted((max(0, int(c["y0"])), min(img.height, int(c["y1"]))))
                if x1 - x0 > 50 and y1 - y0 > 50:
                    halves[order[i]].update(x0=x0, y0=y0, x1=x1, y1=y1)
        log("Using your crops.")
    log(f"Showing the score half a page at a time ({len(halves)} views)…")
    rendered = [render_half(pages[h["page"]], h) for h in halves]
    views = [r[0] for r in rendered]
    xforms = [r[1] for r in rendered]

    def half_of(box):
        cy = (box["y0"] + box["y1"]) / 2
        on_page = [i for i in order if halves[i]["page"] == box["page"]]
        for i in on_page:
            if halves[i]["y0"] <= cy < halves[i]["y1"]:
                return i
        # outside every crop: the view whose crop is nearest
        return min(on_page, key=lambda i: min(abs(cy - halves[i]["y0"]), abs(cy - halves[i]["y1"])), default=0)

    measure_half = [half_of(b) for b in boxes]
    card = title_card(title, composer, subtitle)
    # Saved as a thumbnail too
    Image.fromarray(card).save(out.with_name("thumbnail.jpg"), quality=92)

    total = intro + music_secs + outro
    frames = int(math.ceil(total * FPS))
    auto_starts = list(measure_secs)
    if bar_times and len(bar_times) == n:
        measure_secs = [max(0.0, float(x)) for x in bar_times]
        for i in range(1, n):
            measure_secs[i] = max(measure_secs[i], measure_secs[i - 1] + 0.05)
        log("Using your bar timings.")
    starts = list(measure_secs) + [music_secs]

    def bar_rect(m):
        b = boxes[m]
        sc, ox, oy = xforms[measure_half[m]]
        return (int(ox + b["x0"] * sc), int(oy + b["y0"] * sc), int(ox + b["x1"] * sc), int(oy + b["y1"] * sc))
    # When to show each half page: just before its first bar (0.3 s), unless you set the times yourself.
    show_at = {}
    for m in range(n):
        hv = measure_half[m]
        if hv not in show_at:
            show_at[hv] = 0.0 if m == 0 else max(starts[m - 1], starts[m] - 0.3)
    for hv in range(len(halves)):          # a half with no bars mapped to it (e.g. a title-only half)
        show_at.setdefault(hv, None)
    auto = []
    last = 0.0
    for hv in order:
        t = show_at[hv] if show_at[hv] is not None else last
        last = max(last, t)
        auto.append(round(last, 2))
    times = auto
    if view_times and len(view_times) == len(order):
        times = [max(0.0, float(x)) for x in view_times]
        log("Using your page-turn times.")
    schedule = sorted((t, hv) for t, hv in zip(times, order))
    # remember the views (thumbnails + times) for the page-turn editor
    cache = score_dir / "video_cache"
    cache.mkdir(exist_ok=True)
    for i, hv in enumerate(order):
        Image.fromarray(views[hv]).resize((960, 540), Image.LANCZOS).save(cache / f"view-{i:02d}.jpg", quality=82)
    pos = {hv: i for i, hv in enumerate(order)}
    (cache / "views.json").write_text(json.dumps({
        "auto": auto, "times": times, "custom": bool(view_times and len(view_times) == len(order)),
        "crops": [{k: int(halves[hv][k]) for k in ("x0", "y0", "x1", "y1")} for hv in order],
        "autoCrops": auto_crops, "customCrops": custom_crops,
        "pageSizes": [[p.width, p.height] for p in pages],
        "views": [{"i": i, "page": halves[hv]["page"] + 1, "pageIndex": halves[hv]["page"],
                   "half": ("whole page" if sum(h["page"] == halves[hv]["page"] for h in halves) == 1
                            else "top half" if i == 0 or halves[order[i - 1]]["page"] != halves[hv]["page"] else "bottom half")}
                  for i, hv in enumerate(order)],
        "intro": intro, "music_secs": music_secs,
        # every printed bar: which view it's on, where (as a fraction of the 1920×1080 frame), and when it starts
        "bars": [{"view": pos[measure_half[m]], "rect": [v / d for v, d in zip(bar_rect(m), (W, H, W, H))]} for m in range(n)],
        "barTimes": [round(x, 3) for x in measure_secs], "autoBarTimes": [round(x, 3) for x in auto_starts],
        "customBars": bool(bar_times and len(bar_times) == n),
    }))
    log(f"Making the video: {total:.0f} s, {frames} frames…")

    cmd = [ff, "-y", "-loglevel", "error",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
           "-i", str(wav),
           "-filter_complex", f"[1:a]adelay={int(intro * 1000)}:all=1,apad[a]",
           "-map", "0:v", "-map", "[a]", "-t", f"{total:.3f}",
           "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

    FADE = 0.35
    first_view = views[schedule[0][1]]
    m = 0
    try:
        for k in range(frames):
            t = k / FPS
            if t < intro - 0.6:
                frame = card
            else:
                mt = t - intro
                cur = max((i for i, (st, _) in enumerate(schedule) if st <= max(0.0, mt)), default=0)
                view = views[schedule[cur][1]]
                since = mt - schedule[cur][0]
                if cur > 0 and since < FADE:  # quick cross-fade to the next half page
                    prev = views[schedule[cur - 1][1]].astype(np.float32)
                    a = since / FADE
                    frame = (prev * (1 - a) + view.astype(np.float32) * a).astype(np.uint8)
                else:
                    frame = view
                if t < intro:  # fade in from the title card
                    a = (t - (intro - 0.6)) / 0.6
                    frame = (card.astype(np.float32) * (1 - a) + first_view.astype(np.float32) * a).astype(np.uint8)
                if t > total - 1.0:  # fade out at the very end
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
