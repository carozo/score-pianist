"""Find where each bar (measure) sits on the original score pages.

Works on any printed score image (PDF pages or photos of reasonably flat pages):

  1. staff lines   = rows that are dark across most of the page
  2. staves        = groups of 5 evenly spaced staff lines
  3. systems       = staves joined by the vertical line at their left edge
  4. barlines      = thin vertical lines covering the full height of the staves
                     (must agree across staves, so note stems aren't mistaken for barlines)
  5. bars          = the spaces between consecutive barlines, in reading order

`find_measures(images, n_measures)` returns one box per MusicXML measure. If the number of bars
found on the page differs from the MusicXML count, it distributes the measures over the detected
systems proportionally, so the highlight still moves through the right line of music.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from PIL import Image, ImageOps


@dataclass
class Staff:
    lines: list[float]          # y of the 5 lines
    x0: int
    x1: int

    @property
    def top(self): return self.lines[0]
    @property
    def bottom(self): return self.lines[-1]
    @property
    def space(self): return (self.lines[-1] - self.lines[0]) / 4


@dataclass
class System:
    page: int
    staves: list[Staff]
    bars: list[tuple[int, int]] = field(default_factory=list)  # (x0, x1) per bar

    @property
    def top(self): return min(s.top for s in self.staves)
    @property
    def bottom(self): return max(s.bottom for s in self.staves)
    @property
    def x0(self): return min(s.x0 for s in self.staves)
    @property
    def x1(self): return max(s.x1 for s in self.staves)


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """[start, end) runs of True in a 1-D boolean array."""
    if not mask.any():
        return []
    d = np.diff(np.concatenate([[0], mask.astype(np.int8), [0]]))
    return list(zip(np.where(d == 1)[0], np.where(d == -1)[0]))


def _open_1d(dark: np.ndarray, length: int, axis: int) -> np.ndarray:
    """Morphological opening with a straight line of `length` px: keeps only long straight strokes."""
    a = dark if axis == 1 else dark.T
    h, w = a.shape
    if length >= w:
        return np.zeros_like(dark)
    c = np.zeros((h, w + 1), dtype=np.int32)
    np.cumsum(a, axis=1, out=c[:, 1:])
    full = (c[:, length:] - c[:, :-length]) == length          # window [x, x+length) all dark
    out = np.zeros((h, w + 1), dtype=np.int32)
    # dilate back: every pixel covered by some full window
    starts = np.zeros((h, w + 1), dtype=np.int32)
    starts[:, :full.shape[1]] += full
    starts[:, length:length + full.shape[1]] -= full
    out = np.cumsum(starts, axis=1)[:, :w] > 0
    return out if axis == 1 else out.T


def _staves(dark: np.ndarray) -> list[Staff]:
    h, w = dark.shape
    horiz = _open_1d(dark, max(20, w // 12), axis=1)
    strength = horiz.sum(axis=1)
    # a line may still straddle two pixel rows: look at the best of each row and its neighbours
    sm = np.maximum(strength, np.maximum(np.roll(strength, 1), np.roll(strength, -1)))
    ys = []
    for a, b in _runs(sm > w * 0.15):
        if b - a > max(6, h // 200):
            continue
        seg = strength[a:b]
        ys.append(a + float((np.arange(b - a) * seg).sum() / max(1, seg.sum())))
    staves, used = [], set()
    for i, y in enumerate(ys):
        if i in used:
            continue
        for j in range(i + 1, min(i + 4, len(ys))):
            sp = ys[j] - y
            if sp < 3 or sp > h / 40:
                continue
            idx = [i]
            for k in range(1, 5):
                target = y + k * sp
                m = min(range(i + 1, min(i + 12, len(ys))), key=lambda q: abs(ys[q] - target), default=None)
                if m is None or abs(ys[m] - target) > 0.25 * sp:
                    break
                idx.append(m)
            if len(idx) == 5:
                lines = [ys[q] for q in idx]
                rows = [int(round(v)) for v in lines]
                # horizontal extent from the raw image: columns dark on ≥ 4 of the 5 lines
                span = np.zeros(w, dtype=np.int8)
                for r in rows:
                    span += dark[max(0, r - 1):r + 2].any(axis=0)
                cols = np.where(span >= 4)[0]
                if len(cols) < w * 0.2:
                    continue
                staves.append(Staff(lines=lines, x0=int(cols[0]), x1=int(cols[-1])))
                used.update(idx)
                break
    return sorted(staves, key=lambda s: s.top)


def _connected(vert: np.ndarray, a: Staff, b: Staff) -> bool:
    """Is there a vertical line joining staff a to staff b near their left edge?"""
    y0, y1 = int(a.bottom), int(b.top)
    if y1 <= y0:
        return True
    x0 = min(a.x0, b.x0)
    if y1 - y0 > a.space * 12:          # too far apart to be one system
        return False
    xs = [x for x in range(max(0, x0 - 4), min(vert.shape[1], x0 + int(3 * a.space) + 1))
          if vert[y0:y1 + 1, x].mean() > 0.9]
    # a real system line is thin; a wide dark band is a scan shadow at the page edge
    return 0 < len(xs) <= max(4, a.space * 0.8)


def _barlines(dark: np.ndarray, vert: np.ndarray, staves: list[Staff]) -> list[int]:
    n = len(staves)
    w = dark.shape[1]
    votes = np.zeros(w, dtype=np.int16)
    for st in staves:
        y0, y1 = int(round(st.top)), int(round(st.bottom))
        cover = vert[y0:y1 + 1].mean(axis=0)
        v = cover > 0.9
        v[:max(0, st.x0 - 3)] = False
        v[st.x1 + 4:] = False
        # barlines of different staves can be printed a pixel or two apart
        tol = max(2, int(st.space * 0.25))
        vd = v.copy()
        for k in range(1, tol + 1):
            vd[k:] |= v[:-k]
            vd[:-k] |= v[k:]
        votes += vd.astype(np.int16)
    need = n if n <= 2 else n - 1
    space = np.mean([s.space for s in staves])
    xs = []
    for a, b in _runs(votes >= need):
        if b - a > space * 1.2:
            continue
        xs.append((a + b - 1) / 2)
    merged = []
    for x in xs:
        if merged and x - merged[-1] < space * 1.5:
            merged[-1] = x  # double barline / end bar: keep the right one
        else:
            merged.append(x)
    return [int(round(x)) for x in merged]


def _bars_from(xs: list[int], x0: int, x1: int, space: float) -> list[tuple[int, int]]:
    if not xs or xs[0] - x0 > space * 2:
        xs = [x0] + xs
    if x1 - xs[-1] > space * 3:
        xs = xs + [x1]
    return [(a, b) for a, b in zip(xs, xs[1:]) if b - a > space * 2]


def deskew(img: Image.Image) -> tuple[Image.Image, float]:
    """Straighten a scanned page: pick the small rotation that makes staff lines most horizontal."""
    g = ImageOps.grayscale(img)
    small = g.resize((max(1, g.width // 3), max(1, g.height // 3)))
    best, best_angle = -1.0, 0.0
    for angle in np.arange(-2.0, 2.01, 0.1):
        r = np.asarray(small.rotate(angle, resample=Image.BILINEAR, fillcolor=255)) < 150
        score = float(np.var(r.sum(axis=1)))
        if score > best:
            best, best_angle = score, float(angle)
    # refine
    for angle in np.arange(best_angle - 0.1, best_angle + 0.101, 0.02):
        r = np.asarray(small.rotate(angle, resample=Image.BILINEAR, fillcolor=255)) < 150
        score = float(np.var(r.sum(axis=1)))
        if score > best:
            best, best_angle = score, float(angle)
    if abs(best_angle) < 0.03:
        return img, 0.0
    return img.convert("RGB").rotate(best_angle, resample=Image.BICUBIC, fillcolor=(255, 255, 255)), best_angle


def analyse_page(img: Image.Image, page: int, max_staves: int = 99) -> list[System]:
    """`img` should already be deskewed (see deskew). max_staves = staves in one full system of this score."""
    g = ImageOps.grayscale(img)
    dark = np.asarray(g) < 150
    staves = _staves(dark)
    if not staves:
        return []
    space = float(np.median([s.space for s in staves]))
    vert = _open_1d(dark, max(6, int(space * 3)), axis=0)
    # 1) join staves linked by a vertical line at the left (system line / grand-staff barline)
    groups: list[list[Staff]] = []
    for st in staves:
        if groups and len(groups[-1]) < max_staves and _connected(vert, groups[-1][-1], st):
            groups[-1].append(st)
        else:
            groups.append([st])
    # 2) also join neighbouring groups whose barlines line up (editions without a system line)
    def bl(gr): return _barlines(dark, vert, gr)
    merged: list[list[Staff]] = []
    for gr in groups:
        if merged:
            a, b = bl(merged[-1]), bl(gr)
            gap = gr[0].top - merged[-1][-1].bottom
            if a and b and gap < space * 12 and len(merged[-1]) + len(gr) <= max_staves:
                hits = sum(any(abs(x - y) <= max(3, space * 0.4) for y in b) for x in a)
                if hits >= 0.7 * min(len(a), len(b)) and min(len(a), len(b)) >= 2:
                    merged[-1] = merged[-1] + gr
                    continue
        merged.append(gr)
    systems = []
    for gr in merged:
        sy = System(page=page, staves=gr)
        sp = float(np.mean([s.space for s in gr]))
        sy.bars = _bars_from(_barlines(dark, vert, gr), sy.x0, sy.x1, sp)
        systems.append(sy)
    return systems


def find_measures(images: list[Image.Image], n_measures: int, max_staves: int = 99) -> dict:
    """→ {"measures": [{"page", "x0", "x1", "y0", "y1"}] * n_measures, "exact": bool, "systems": [...]}"""
    systems: list[System] = []
    for p, img in enumerate(images):
        systems += analyse_page(img, p, max_staves)
    systems = [s for s in systems if s.bars]
    found = sum(len(s.bars) for s in systems)
    # Close miss (a stem taken for a barline, or a faint barline missed): fix the most suspicious bars.
    if 0 < abs(found - n_measures) <= max(3, n_measures // 25):
        while found > n_measures:   # merge the narrowest bar into its narrower neighbour
            si, bi = min(((i, j) for i, s in enumerate(systems) for j in range(len(s.bars)) if len(s.bars) > 1),
                         key=lambda ij: systems[ij[0]].bars[ij[1]][1] - systems[ij[0]].bars[ij[1]][0])
            bars = systems[si].bars
            nb = [k for k in (bi - 1, bi + 1) if 0 <= k < len(bars)]
            k = min(nb, key=lambda q: bars[q][1] - bars[q][0])
            a_, b_ = sorted((bi, k))
            bars[a_:b_ + 1] = [(bars[a_][0], bars[b_][1])]
            found -= 1
        while found < n_measures:   # split the widest bar in half
            si, bi = max(((i, j) for i, s in enumerate(systems) for j in range(len(s.bars))),
                         key=lambda ij: systems[ij[0]].bars[ij[1]][1] - systems[ij[0]].bars[ij[1]][0])
            x0, x1 = systems[si].bars[bi]
            m = (x0 + x1) // 2
            systems[si].bars[bi:bi + 1] = [(x0, m), (m, x1)]
            found += 1
    boxes = []
    if found == n_measures:
        for s in systems:
            pad = (s.staves[0].space or 8) * 2.5
            for a, b in s.bars:
                boxes.append(dict(page=s.page, x0=a, x1=b, y0=s.top - pad, y1=s.bottom + pad))
        exact = True
    else:
        # distribute the MusicXML measures over the detected systems in proportion to the bars seen
        exact = False
        weights = np.array([max(1, len(s.bars)) for s in systems], dtype=float)
        counts = np.floor(weights / weights.sum() * n_measures).astype(int) if len(systems) else np.array([])
        rem = n_measures - counts.sum()
        for k in np.argsort(-(weights / weights.sum() * n_measures - counts))[:rem]:
            counts[k] += 1
        for s, c in zip(systems, counts):
            pad = (s.staves[0].space or 8) * 2.5
            if c <= 0:
                continue
            edges = np.linspace(s.bars[0][0], s.bars[-1][1], c + 1)
            # snap to real barlines where we have them
            real = [a for a, _ in s.bars] + [s.bars[-1][1]]
            if len(real) == c + 1:
                edges = real
            for a, b in zip(edges, edges[1:]):
                boxes.append(dict(page=s.page, x0=float(a), x1=float(b), y0=s.top - pad, y1=s.bottom + pad))
    return {
        "measures": boxes[:n_measures],
        "exact": exact,
        "found": found,
        "systems": [dict(page=s.page, staves=len(s.staves), bars=len(s.bars), y0=s.top, y1=s.bottom) for s in systems],
    }
