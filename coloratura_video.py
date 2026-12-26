"""Make a coloratura-practice video.

  audio   : the whole practice sequence rendered in the browser (count-ins and the vocal line, choir; never the piano)
  picture : a title card, then for every step the passage (drawn from the digital score), a banner with
            the passage and the step ("Vocalize on A · 50 % tempo"), the count-in, and the vowel of the
            note being sung in bright red right over that note.

The browser sends the plan (steps, note times, the vowel/syllable on each note), one picture per passage
and where each note is on it.
"""
from __future__ import annotations

import math
import subprocess
from pathlib import Path
from typing import Callable

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from PIL import ImageDraw as _D

from video import H, W, _fit_text, _font, ffmpeg_bin

FPS = 20  # plenty for a still score with a vowel that changes; fewer frames = a faster video

RED = (230, 20, 30)
BIG = (20, 110, 255)       # the big vowel at the top: blue, so it never looks like the red one on the notes
FAINT = (232, 150, 150)
INK = (40, 34, 30)
# blues, so a practice video never looks like one of the score (accompaniment) videos
ACCENT = (96, 165, 250)      # light blue: step counter, dots, count-in
NAVY = (12, 30, 60)          # title card
BANNER = (17, 45, 92)        # top banner
PALE = (236, 243, 253)       # around the score
INK_LIGHT = (240, 246, 255)
SUBTLE = (165, 195, 235)
DOT_OFF = (52, 80, 125)
BG = (236, 243, 253)


def title_card(title: str, composer: str, subtitle: str) -> np.ndarray:
    img = Image.new("RGB", (W, H), NAVY)
    d = _D.Draw(img)
    d.rectangle([60, 60, W - 60, H - 60], outline=ACCENT, width=2)
    f_t = _fit_text(d, title, W - 300, 110, bold=True)
    f_c = _fit_text(d, composer or "", W - 300, 58, italic=True)
    y = H // 2 - 120
    d.text((W // 2, y), title, font=f_t, fill=INK_LIGHT, anchor="mm")
    if composer:
        d.text((W // 2, y + 120), composer, font=f_c, fill=SUBTLE, anchor="mm")
    d.line([(W // 2 - 90, y + 190), (W // 2 + 90, y + 190)], fill=ACCENT, width=3)
    d.text((W // 2, y + 240), subtitle.upper(), font=_font(34), fill=ACCENT, anchor="mm")
    return np.asarray(img)
BANNER_H = 150
CAPTION_H = 110  # explanation strip at the bottom
MARGIN = 40


def _sans(size: int, bold: bool = True) -> ImageFont.ImageFont:
    names = (["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "Arial Bold.ttf", "DejaVuSans-Bold.ttf",
              "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"] if bold else
             ["/System/Library/Fonts/Supplemental/Arial.ttf", "Arial.ttf", "DejaVuSans.ttf",
              "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"])
    for n in names:
        try:
            return ImageFont.truetype(n, size)
        except OSError:
            continue
    return ImageFont.load_default()


def _wrap(d: ImageDraw.ImageDraw, text: str, font, width: int) -> list[str]:
    lines, cur = [], ""
    for w in text.split():
        t = f"{cur} {w}".strip()
        if d.textlength(t, font=font) <= width or not cur:
            cur = t
        else:
            lines.append(cur)
            cur = w
    return lines + ([cur] if cur else [])


def _labels(items: list[dict]) -> list[int]:
    """Indices of the notes where the text changes (or a new syllable starts): the faint labels."""
    out, prev = [], None
    for j, it in enumerate(items):
        if it.get("text") and (it["text"] != prev or (not it.get("red") and it.get("syl"))):
            out.append(j)
        prev = it.get("text") or prev
    return out


def make_video(plan: dict, images: dict[str, Path], wav: Path, title: str, composer: str, out: Path,
               intro: float = 4.0, outro: float = 2.5, log: Callable[[str], None] = print,
               progress: Callable[[float], None] = lambda f: None) -> dict:
    ff = ffmpeg_bin()
    if not ff:
        raise RuntimeError("ffmpeg isn't installed. On a Mac: brew install ffmpeg")
    steps = plan["steps"]
    if not steps:
        raise RuntimeError("Nothing to practise: no steps.")
    passages = plan["passages"]

    # the passage pictures, fitted under the banner
    area_w, area_h = W - 2 * MARGIN, H - BANNER_H - CAPTION_H - 2 * MARGIN - 40
    fitted = {}
    for pid, info in passages.items():
        img = Image.open(images[pid]).convert("RGB")
        sc = min(area_w / img.width, area_h / img.height, 1.25)
        im = img.resize((max(1, int(img.width * sc)), max(1, int(img.height * sc))), Image.LANCZOS)
        ox = (W - im.width) // 2
        oy = BANNER_H + 40 + MARGIN + (area_h - im.height) // 2
        notes = {int(k): (ox + v[0] * sc, oy + v[1] * sc, oy + v[2] * sc) for k, v in info["notes"].items()}
        fitted[pid] = (im, ox, oy, notes)

    f_name, f_label, f_small = _sans(40), _sans(56), _sans(28, bold=False)
    f_faint, f_now, f_count = _sans(34), _sans(78), _sans(260)
    f_lyr, f_lyr_now = _sans(36, bold=False), _sans(44)
    f_big = _sans(118)
    f_art = _sans(30)
    f_cap = _sans(32, bold=False)

    def base_for(k: int) -> Image.Image:
        s = steps[k]
        im, ox, oy, notes = fitted[s["passageId"]]
        frame = Image.new("RGB", (W, H), PALE)
        frame.paste(im, (ox, oy))
        d = ImageDraw.Draw(frame)
        d.rectangle([0, 0, W, BANNER_H], fill=BANNER)
        name = s["passageName"] if len(s["passageName"]) <= 48 else s["passageName"][:46] + "…"
        d.text((MARGIN, 34), name, font=f_name, fill=SUBTLE)
        d.text((MARGIN, 82), s["label"], font=f_label, fill=INK_LIGHT)
        d.text((W - MARGIN, 40), f"step {k + 1} / {len(steps)}", font=f_small, fill=ACCENT, anchor="ra")
        # progress dots for the steps of this passage
        same = [j for j, x in enumerate(steps) if x["passageId"] == s["passageId"]]
        for n, j in enumerate(same):
            cx = W - MARGIN - (len(same) - 1 - n) * 26 - 8
            d.ellipse([cx - 8, 104, cx + 8, 120], fill=ACCENT if j <= k else DOT_OFF)
        # what this step asks for, and why
        if s.get("explain"):
            d.rectangle([0, H - CAPTION_H, W, H], fill=(225, 236, 252))
            d.rectangle([0, H - CAPTION_H, 10, H], fill=(20, 110, 255))
            lines = _wrap(d, s["explain"], f_cap, W - 2 * MARGIN - 20)
            y0 = H - CAPTION_H / 2 - (len(lines) - 1) * 21
            for n_, ln in enumerate(lines[:3]):
                d.text((MARGIN + 10, y0 + n_ * 42), ln, font=f_cap, fill=(18, 40, 80), anchor="lm")
        # backward chaining: a line where this chunk starts
        if s.get("chainFrom") is not None and notes.get(int(s["chainFrom"])):
            p = notes[int(s["chainFrom"])]
            d.line([(p[0] - 22, p[1] - 44), (p[0] - 22, p[2] + 44)], fill=(20, 110, 255), width=5)
            d.text((p[0] - 16, p[1] - 44), "start", font=_sans(26), fill=(20, 110, 255), anchor="ls")
        # articulation under the notes (learning variations): > accent, • staccato
        for it in s["items"]:
            if it.get("accent") or it.get("stacc"):
                p = notes.get(int(it["i"]))
                if p:
                    d.text((p[0], p[2] + 34), ">" if it.get("accent") else "•", font=f_art, fill=(20, 110, 255), anchor="mt")
        # faint labels where the vowel/syllable changes
        for j in _labels(s["items"]):
            it = s["items"][j]
            p = notes.get(int(it["i"]))
            if p:
                if it.get("red"):
                    d.text((p[0], p[1] - 26), it["text"], font=f_faint, fill=FAINT, anchor="ms")
                else:
                    d.text((p[0], p[1] - 24), it["text"], font=f_lyr, fill=(120, 108, 98), anchor="ms")
        return frame

    bases: dict[int, Image.Image] = {}
    card = title_card(title, composer, "Coloratura practice")
    music = float(plan["total"])
    total = intro + music + outro
    frames = int(math.ceil(total * FPS))
    log(f"Making the practice video: {len(steps)} steps, {total / 60:.1f} min…")

    cmd = [ff, "-y", "-loglevel", "error",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
           "-i", str(wav),
           "-filter_complex", f"[1:a]adelay={int(intro * 1000)}:all=1,apad[a]",
           "-map", "0:v", "-map", "[a]", "-t", f"{total:.3f}",
           "-c:v", "libx264", "-preset", "ultrafast", "-crf", "21", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out)]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

    last_key, last_bytes = None, None
    card_bytes = card.tobytes()
    bg = np.array(BG, np.float32)
    k_step = 0
    try:
        for fr in range(frames):
            t = fr / FPS
            if t < intro - 0.5:
                proc.stdin.write(card_bytes)
            else:
                mt = max(0.0, t - intro)
                while k_step < len(steps) - 1 and mt >= steps[k_step]["t1"] + 0.6:
                    k_step += 1
                s = steps[k_step]
                cin = [c for c in s["clicks"] if c["time"] <= mt < s["play"]]
                count = cin[-1]["n"] if cin else None
                now = next((j for j, it in enumerate(s["items"]) if it["start"] <= mt < it["end"]), None)
                fade = None
                if t < intro:
                    fade = ("in", (t - (intro - 0.5)) / 0.5)
                elif t > total - 1.0:
                    fade = ("out", min(1.0, t - (total - 1.0)))
                key = (k_step, count, now, now is None and any(it["start"] > mt and it["start"] - mt < 1.2 for it in s["items"]), None if fade is None else round(fade[1], 2))
                if key != last_key:
                    if k_step not in bases:
                        bases = {k_step: base_for(k_step)}  # only keep the current one
                    frame = bases[k_step].copy()
                    d = ImageDraw.Draw(frame)
                    _, _, _, notes = fitted[s["passageId"]]
                    if now is not None:
                        it = s["items"][now]
                        p = notes.get(int(it["i"]))
                        if p and it.get("text"):
                            if it.get("red"):
                                d.text((p[0], p[1] - 24), it["text"], font=f_now, fill=RED, anchor="ms",
                                       stroke_width=3, stroke_fill=(255, 255, 255))
                            else:
                                d.text((p[0], p[1] - 22), it["text"], font=f_lyr_now, fill=INK, anchor="ms",
                                       stroke_width=2, stroke_fill=(255, 255, 255))
                    # the big vowel at the top of the picture (vowel modes only)
                    big = s["items"][now]["text"] if now is not None and s["items"][now].get("red") else None
                    if big is None and now is None and s["mode"] != "lyrics":
                        nxt = next((it for it in s["items"] if it["start"] > mt and it.get("text")), None)
                        big = nxt["text"] if nxt and nxt["start"] - mt < 1.2 else None  # coming up
                    if big:
                        cx = W - 330
                        d.rounded_rectangle([cx - 95, 8, cx + 95, BANNER_H - 8], radius=22, fill=(255, 255, 255))
                        d.text((cx, BANNER_H // 2 + 2), big, font=f_big, fill=BIG if now is not None else (150, 180, 230), anchor="mm")
                    if count is not None:
                        d.text((W // 2, H // 2 + 60), str(count), font=f_count, fill=ACCENT, anchor="mm",
                               stroke_width=6, stroke_fill=(255, 255, 255))
                    arr = np.asarray(frame)
                    if fade:
                        a = max(0.0, min(1.0, fade[1]))
                        if fade[0] == "in":
                            arr = (card.astype(np.float32) * (1 - a) + arr.astype(np.float32) * a).astype(np.uint8)
                        else:
                            arr = (arr.astype(np.float32) * (1 - a) + bg * a).astype(np.uint8)
                    last_key, last_bytes = key, arr.tobytes()
                proc.stdin.write(last_bytes)
            if fr % FPS == 0:
                progress(fr / frames)
        proc.stdin.close()
    except BrokenPipeError:
        pass
    err = proc.stderr.read().decode(errors="replace")
    if proc.wait() != 0:
        raise RuntimeError("ffmpeg failed: " + err[-600:])
    progress(1.0)
    Image.fromarray(card).save(out.with_name("coloratura_thumbnail.jpg"), quality=92)
    log(f"Video ready: {out.name} ({out.stat().st_size / 1e6:.1f} MB)")
    return {"seconds": total, "bytes": out.stat().st_size}
