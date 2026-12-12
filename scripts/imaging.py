"""Image helpers shared by the asset pipeline scripts (NumPy + Pillow, no SciPy)."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Sequence, Tuple

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

# Repository paths shared by the pipeline scripts.
ROOT = Path(__file__).resolve().parent.parent
QA_DIR = ROOT / "qa_output"

Box = Tuple[int, int, int, int]  # x0, y0, x1, y1 (exclusive)


def gaussian_blur(arr: np.ndarray, sigma: float) -> np.ndarray:
    """Separable Gaussian blur of an HxW or HxWxC float array (edges clamped)."""
    out = arr.astype(np.float32)
    if sigma <= 0:
        return out
    radius = max(1, int(np.ceil(sigma * 3)))
    taps = np.arange(-radius, radius + 1, dtype=np.float32)
    kernel = np.exp(-taps * taps / (2 * sigma * sigma))
    kernel /= kernel.sum()
    for axis in (0, 1):
        pad = [(0, 0)] * out.ndim
        pad[axis] = (radius, radius)
        padded = np.pad(out, pad, mode="edge")
        acc = np.zeros_like(out)
        n = out.shape[axis]
        for i, weight in enumerate(kernel):
            window = [slice(None)] * out.ndim
            window[axis] = slice(i, i + n)
            acc += weight * padded[tuple(window)]
        out = acc
    return out

def morph(mask: np.ndarray, radius: int, op: str) -> np.ndarray:
    """Binary dilate ('max') or erode ('min') with a square of side 2*radius+1."""
    if op not in ("max", "min"):
        raise ValueError(f"morph: unknown op {op!r} (expected 'max' or 'min')")
    if radius <= 0:
        return mask.copy()
    im = Image.fromarray(mask.astype(np.uint8) * 255, mode="L")
    size = 2 * radius + 1
    im = im.filter(ImageFilter.MaxFilter(size) if op == "max" else ImageFilter.MinFilter(size))
    return np.array(im) > 127

def dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    """Grow `mask` by `radius` pixels (square neighbourhood)."""
    return morph(mask, radius, "max")

def erode(mask: np.ndarray, radius: int) -> np.ndarray:
    """Shrink `mask` by `radius` pixels (square neighbourhood)."""
    return morph(mask, radius, "min")

def close_mask(mask: np.ndarray, radius: int) -> np.ndarray:
    """Morphological closing: fills holes and gaps narrower than about 2*radius."""
    return erode(dilate(mask, radius), radius)

def inpaint(img: np.ndarray, known: np.ndarray, smooth_iterations: int = 10) -> np.ndarray:
    """
    Fill the pixels where `known` is False by smooth diffusion from the known pixels.

    Multi-scale: holes are filled on a half-size copy first (recursively), which gives
    large holes a sensible starting value, then relaxed at full size.
    """
    squeeze = img.ndim == 2
    out = (img[:, :, None] if squeeze else img).astype(np.float32).copy()
    known = known.astype(bool)
    if known.all() or not known.any():
        return out[:, :, 0] if squeeze else out

    h, w = known.shape
    if h <= 4 or w <= 4:
        out[~known] = out[known].mean(axis=0)
        return out[:, :, 0] if squeeze else out

    weight = known.astype(np.float32)
    ph, pw = h + (h % 2), w + (w % 2)
    img_p = np.zeros((ph, pw, out.shape[2]), np.float32)
    wt_p = np.zeros((ph, pw), np.float32)
    img_p[:h, :w] = out * weight[:, :, None]
    wt_p[:h, :w] = weight
    sum_img = img_p.reshape(ph // 2, 2, pw // 2, 2, -1).sum(axis=(1, 3))
    sum_wt = wt_p.reshape(ph // 2, 2, pw // 2, 2).sum(axis=(1, 3))
    small = sum_img / np.maximum(sum_wt, 1e-6)[:, :, None]
    small = inpaint(small, sum_wt > 0, smooth_iterations)

    coarse = np.repeat(np.repeat(small, 2, axis=0), 2, axis=1)[:h, :w]
    out[~known] = coarse[~known]
    unknown = ~known
    for _ in range(smooth_iterations):
        padded = np.pad(out, ((1, 1), (1, 1), (0, 0)), mode="edge")
        avg = (padded[:-2, 1:-1] + padded[2:, 1:-1] + padded[1:-1, :-2] + padded[1:-1, 2:]) * 0.25
        out[unknown] = avg[unknown]
    return out[:, :, 0] if squeeze else out

def color_to_alpha(rgb: np.ndarray, under: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """
    Split `rgb` into a colour drawn with some alpha over `under`:
    rgb = alpha * colour + (1 - alpha) * under, using the smallest alpha that keeps
    the colour in range. Lines and blush lift off the skin with soft edges intact.
    """
    diff = rgb - under
    with np.errstate(divide="ignore", invalid="ignore"):
        toward_black = np.where(diff < 0, -diff / np.maximum(under, 1e-3), 0.0)
        toward_white = np.where(diff > 0, diff / np.maximum(255.0 - under, 1e-3), 0.0)
    alpha = np.clip(np.maximum(toward_black, toward_white).max(axis=-1), 0.0, 1.0)
    colour = under + diff / np.maximum(alpha, 1e-4)[:, :, None]
    return np.clip(colour, 0.0, 255.0), alpha

def unmix(rgb: np.ndarray, under: np.ndarray, over: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """
    Split `rgb` into `over` drawn with some alpha on `under`, when both colours are
    known roughly: alpha is how far `rgb` lies from `under` toward `over`. The colour
    is solved so the result over `under` gives back `rgb`, then clamped to within 80
    of `over` per channel; where that clamp applies the recomposition is no longer exact.
    """
    span = over - under
    span_sq = (span * span).sum(axis=-1)
    alpha = np.clip(((rgb - under) * span).sum(axis=-1) / np.maximum(span_sq, 1.0), 0.0, 1.0)
    alpha = np.where(span_sq < 144.0, 1.0, alpha)  # near-identical colours: either will do
    alpha = np.where(alpha < 0.04, 0.0, alpha)
    colour = under + (rgb - under) / np.maximum(alpha, 1e-3)[:, :, None]
    colour = np.clip(colour, over - 80.0, over + 80.0)
    return np.clip(colour, 0.0, 255.0), alpha

def extend_colours(rgb: np.ndarray, mask: np.ndarray, steps: int) -> np.ndarray:
    """`rgb` with the colours inside `mask` carried `steps` pixels outward (8-neighbour average)."""
    out = rgb.astype(np.float32).copy()
    valid = mask.copy()
    h, w = valid.shape
    for _ in range(steps):
        pad_rgb = np.pad(out * valid[:, :, None], ((1, 1), (1, 1), (0, 0)))
        pad_valid = np.pad(valid.astype(np.float32), 1)
        acc = np.zeros_like(out)
        cnt = np.zeros((h, w), np.float32)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dy or dx:
                    acc += pad_rgb[1 + dy:1 + dy + h, 1 + dx:1 + dx + w]
                    cnt += pad_valid[1 + dy:1 + dy + h, 1 + dx:1 + dx + w]
        fill = ~valid & (cnt > 0)
        out[fill] = acc[fill] / cnt[fill][:, None]
        valid |= fill
    return out


def bleed_colours(rgba: np.ndarray, steps: int = 3) -> np.ndarray:
    """
    Carry edge colours outward so texture filtering never pulls in dark halos. The RGB
    of every pixel with alpha <= 24 is replaced (where an opaque neighbour reaches it),
    not only that of fully transparent ones.
    """
    out = rgba.copy()
    rgb = extend_colours(rgba[:, :, :3], rgba[:, :, 3] > 24, steps)
    out[:, :, :3] = np.clip(rgb, 0, 255).astype(np.uint8)
    return out

def luminance(rgb: np.ndarray) -> np.ndarray:
    return rgb[..., 0] * 0.299 + rgb[..., 1] * 0.587 + rgb[..., 2] * 0.114

def saturation(rgb: np.ndarray) -> np.ndarray:
    hi = rgb.max(axis=-1)
    lo = rgb.min(axis=-1)
    return (hi - lo) / np.maximum(hi, 1.0)

def to_rgba(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    """Float RGB (0..255) + alpha (0..1) to a uint8 RGBA array."""
    out = np.dstack([np.clip(rgb, 0, 255), np.clip(alpha, 0, 1) * 255.0])
    return np.round(out).astype(np.uint8)

def label_components(mask: np.ndarray) -> np.ndarray:
    """4-connected component labels of a mask (0 = background). A pure-Python flood fill: slow on big masks."""
    labels = np.zeros(mask.shape, np.int32)
    current = 0
    h, w = mask.shape
    for y, x in zip(*np.where(mask)):
        if labels[y, x]:
            continue
        current += 1
        stack = [(y, x)]
        labels[y, x] = current
        while stack:
            cy, cx = stack.pop()
            for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not labels[ny, nx]:
                    labels[ny, nx] = current
                    stack.append((ny, nx))
    return labels

def largest_component(mask: np.ndarray) -> np.ndarray:
    labels = label_components(mask)
    if labels.max() == 0:
        return mask.copy()
    sizes = np.bincount(labels.ravel())
    sizes[0] = 0
    return labels == sizes.argmax()


def keep_largest(rgba: np.ndarray, min_alpha: int = 24) -> np.ndarray:
    """Clear everything but the largest opaque piece of an RGBA image (drops stray fragments)."""
    out = rgba.copy()
    out[~largest_component(rgba[:, :, 3] >= min_alpha), 3] = 0
    return bleed_colours(out)

def border_connected(mask: np.ndarray) -> np.ndarray:
    """Pixels of `mask` reachable from the image border through `mask` (4-connected)."""
    reached = np.pad(np.zeros_like(mask), 1, constant_values=True)
    passable = np.pad(mask, 1, constant_values=True)
    while True:
        grown = reached.copy()
        grown[1:] |= reached[:-1]
        grown[:-1] |= reached[1:]
        grown[:, 1:] |= reached[:, :-1]
        grown[:, :-1] |= reached[:, 1:]
        grown &= passable
        if (grown == reached).all():
            return reached[1:-1, 1:-1]
        reached = grown


def convex_hull(mask: np.ndarray) -> np.ndarray:
    """The smallest convex shape covering every pixel of `mask` (pixel corners included)."""
    ys, xs = np.nonzero(mask)
    if len(ys) == 0:
        return mask.copy()
    corners = {(x + dx, y + dy) for x, y in zip(xs.tolist(), ys.tolist()) for dx in (0, 1) for dy in (0, 1)}
    points = sorted(corners)

    def half(pts):
        hull = []
        for p in pts:
            while len(hull) >= 2 and (
                (hull[-1][0] - hull[-2][0]) * (p[1] - hull[-2][1]) - (hull[-1][1] - hull[-2][1]) * (p[0] - hull[-2][0])
            ) <= 0:
                hull.pop()
            hull.append(p)
        return hull[:-1]

    polygon = half(points) + half(points[::-1])  # Andrew's monotone chain
    canvas = Image.new("L", (mask.shape[1], mask.shape[0]), 0)
    ImageDraw.Draw(canvas).polygon([(x - 0.5, y - 0.5) for x, y in polygon], fill=255)
    return (np.asarray(canvas) > 0) | mask


def fill_holes(mask: np.ndarray) -> np.ndarray:
    """`mask` with every enclosed hole filled."""
    return ~border_connected(~mask)

def upscale_rgba(rgba: np.ndarray, scale: int, smooth_edges: bool = False) -> np.ndarray:
    """
    Lanczos upscale in premultiplied space, so transparent pixels never bleed colour.

    `smooth_edges` rebuilds hard silhouettes as smooth contours: alpha that steps
    pixel by pixel shows as a staircase when the camera zooms in, so where the alpha
    jumps from clear to opaque it is blurred and re-steepened around 50%. Genuinely
    translucent areas (soft shading, fades) are left as they are.
    """
    alpha = rgba[:, :, 3].astype(np.float32) / 255.0
    size = (rgba.shape[1] * scale, rgba.shape[0] * scale)

    def resize(channel: np.ndarray) -> np.ndarray:
        return np.array(Image.fromarray(channel.astype(np.float32), mode="F").resize(size, Image.LANCZOS))

    big_a = np.clip(resize(alpha), 0.0, 1.0)
    big_rgb = np.dstack([resize(rgba[:, :, c].astype(np.float32) * alpha) for c in range(3)])
    big_rgb = big_rgb / np.maximum(big_a, 1e-3)[:, :, None]
    if smooth_edges:
        steep = np.clip((gaussian_blur(big_a, 0.7 * scale) - 0.5) * 2.6 + 0.5, 0.0, 1.0)
        hard_edge = dilate(big_a > 0.9, scale) & ~erode(big_a >= 0.1, scale)
        big_a = np.where(hard_edge, steep, big_a)
    return to_rgba(big_rgb, big_a)


def tight_box(rgba: np.ndarray, pad: int, name: str, min_alpha: int = 4) -> Box:
    """Box around the pixels of full-canvas layer `name` with alpha above `min_alpha`,
    padded and kept on the canvas."""
    ys, xs = np.where(rgba[:, :, 3] > min_alpha)
    if len(xs) == 0:
        raise ValueError(f"Layer {name} has no visible pixels")
    h, w = rgba.shape[:2]
    return (max(0, int(xs.min()) - pad), max(0, int(ys.min()) - pad),
            min(w, int(xs.max()) + 1 + pad), min(h, int(ys.max()) + 1 + pad))


def reframe(crop: np.ndarray, src: Box, dst: Box) -> np.ndarray:
    """Place an RGBA crop taken at `src` into a transparent canvas covering `dst`."""
    out = np.zeros((dst[3] - dst[1], dst[2] - dst[0], 4), np.uint8)
    sx0, sy0 = max(src[0], dst[0]), max(src[1], dst[1])
    sx1, sy1 = min(src[2], dst[2]), min(src[3], dst[3])
    out[sy0 - dst[1]:sy1 - dst[1], sx0 - dst[0]:sx1 - dst[0]] = crop[sy0 - src[1]:sy1 - src[1], sx0 - src[0]:sx1 - src[0]]
    return out


def make_checkerboard(w: int, h: int, tile: int = 16) -> np.ndarray:
    """Dark checkerboard for QA sheets, so transparency and edge halos are visible."""
    yy, xx = np.mgrid[0:h, 0:w]
    board = np.zeros((h, w, 3), dtype=np.uint8)
    board[((xx // tile) + (yy // tile)) % 2 == 0] = (24, 26, 34)
    board[((xx // tile) + (yy // tile)) % 2 == 1] = (38, 42, 54)
    return board


def alpha_composite_on_rgb(fg_rgba: np.ndarray, bg_rgb: np.ndarray) -> np.ndarray:
    a = fg_rgba[:, :, 3:4].astype(np.float32) / 255.0
    out = fg_rgba[:, :, :3].astype(np.float32) * a + bg_rgb.astype(np.float32) * (1.0 - a)
    return np.clip(out, 0, 255).astype(np.uint8)


def contact_sheet(items: Sequence[Tuple[str, Image.Image]], cols: int, cell: Tuple[int, int]) -> Image.Image:
    """
    QA sheet of RGBA images, each fitted into its own cell on the dark checkerboard
    with its label underneath.
    """
    cell_w, cell_h = cell
    fit_w, fit_h = cell_w - 20, cell_h - 40  # 10px side margins, room for the label
    rows = math.ceil(len(items) / cols)
    sheet = Image.fromarray(make_checkerboard(cols * cell_w, rows * cell_h, tile=14), mode="RGB")
    draw = ImageDraw.Draw(sheet)
    for idx, (label, im) in enumerate(items):
        row, col = divmod(idx, cols)
        ox, oy = col * cell_w, row * cell_h
        scale = min(fit_w / im.width, fit_h / im.height)
        fitted = im.resize((max(1, int(im.width * scale)), max(1, int(im.height * scale))), Image.LANCZOS)
        sheet.paste(fitted, (ox + (cell_w - fitted.width) // 2, oy + 10 + (fit_h - fitted.height) // 2), fitted)
        draw.rectangle([ox, oy, ox + cell_w - 1, oy + cell_h - 1], outline=(70, 78, 96), width=1)
        draw.text((ox + 10, oy + cell_h - 24), label, fill=(235, 240, 250))
    return sheet
