"""
Cut a character's layers out of its master illustration.

Each layer starts as a *plate*: a full-canvas RGBA image of that part on its own,
including the area other parts hide. Stacked at rest, the layers must look exactly
like the master drawing, so every layer takes the master's pixels wherever it is the
part you see, and keeps plate pixels only where higher layers cover it (the area that
is revealed when the rig moves). Those hidden plate pixels are colour-matched to the
master so nothing changes colour when it comes into view.

Face features get the same treatment one level down: they are lifted off the face
as separate layers and the skin under them is filled in, so an eye can blink or a
mouth can change shape without the drawing's original eye or mouth showing through.

Everything works on float arrays in master pixel space (one canvas per layer).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Tuple

import numpy as np

from imaging import (
    close_mask,
    convex_hull,
    color_to_alpha,
    dilate,
    erode,
    extend_colours,
    fill_holes,
    gaussian_blur,
    inpaint,
    label_components,
    largest_component,
    luminance,
    saturation,
    to_rgba,
    unmix,
)

Box = Tuple[int, int, int, int]  # x0, y0, x1, y1 (exclusive)

# Line art: pixels darker than this luminance are drawn lines (lashes, outlines).
DARK_LINE_LUM = 80
# Alpha below this counts as empty (outside the drawing, or no plate there).
TRACE_ALPHA = 0.02


# ---------------------------------------------------------------------------
# Body layers: master where visible, colour-matched plate where hidden
# ---------------------------------------------------------------------------

@dataclass
class PlateLayer:
    id: str
    z: float
    rgba: np.ndarray  # uint8 HxWx4, full master canvas


MAX_NEAREST_LABEL_STEPS = 80
# A layer must leave at least this share of a pixel visible to own it.
MIN_VISIBLE_SHARE = 0.05


def stack_order(plates: List[PlateLayer]) -> List[int]:
    """Plate indices from bottom to top. Equal z: the later plate is on top."""
    return sorted(range(len(plates)), key=lambda i: (plates[i].z, i))


def owner_map(plates: List[PlateLayer], master_alpha: np.ndarray) -> Tuple[np.ndarray, List[np.ndarray]]:
    """
    Decide which layer is the visible part at every pixel of the master.

    Returns (labels, solid) where labels[y, x] is an index into `plates` (-1 outside
    the drawing) and solid[i] is plate i's alpha with small keying holes closed.
    """
    solid = []  # per plate: its alpha (0..1) with keying holes filled to fully opaque
    for p in plates:
        a = p.rgba[:, :, 3].astype(np.float32) / 255.0
        # Holes inside a plate are keying errors; under other layers they would show as gaps.
        solid.append(np.maximum(a, fill_holes(close_mask(a > 0.5, 3)).astype(np.float32)))

    h, w = master_alpha.shape
    cover = np.ones((h, w), np.float32)  # how much of each pixel the layers above leave visible
    best = np.zeros((h, w), np.float32)  # the largest visible share any layer has had so far
    labels = np.full((h, w), -1, np.int32)
    for idx in reversed(stack_order(plates)):
        weight = solid[idx] * cover
        take = weight > best
        best[take] = weight[take]
        labels[take] = idx
        cover *= 1.0 - solid[idx]
    labels[best < MIN_VISIBLE_SHARE] = -1

    # Pixels of the drawing no plate covers take the label of their nearest neighbour.
    inside = master_alpha > TRACE_ALPHA
    for _ in range(MAX_NEAREST_LABEL_STEPS):
        missing = inside & (labels < 0)
        if not missing.any():
            break
        padded = np.pad(labels, 1, constant_values=-1)
        for neighbour in (padded[:-2, 1:-1], padded[2:, 1:-1], padded[1:-1, :-2], padded[1:-1, 2:]):
            fill = missing & (labels < 0) & (neighbour >= 0)
            labels[fill] = neighbour[fill]
    unlabelled = int((inside & (labels < 0)).sum())
    if unlabelled:
        print(f"  WARNING: {unlabelled} drawing pixels are far from every plate and were dropped")
    labels[~inside] = -1
    return labels, solid


def match_colours(plate_rgb: np.ndarray, master_rgb: np.ndarray, region: np.ndarray, sigma: float = 4.0) -> np.ndarray:
    """
    Shift the plate's colours toward the master's with a smooth correction field
    measured where both show the same part, carried into the rest by diffusion.
    """
    if region.sum() < 50:
        return plate_rgb
    weight = region.astype(np.float32)
    diff = np.clip(master_rgb - plate_rgb, -70.0, 70.0) * weight[:, :, None]
    num = gaussian_blur(diff, sigma)
    den = gaussian_blur(weight, sigma)
    measured = den > 0.15
    field = np.zeros_like(plate_rgb)
    field[measured] = num[measured] / den[measured][:, None]
    field = inpaint(field, measured)
    return np.clip(plate_rgb + field, 0.0, 255.0)


# Face pixels brighter than this are bare skin.
SKIN_LUM = 200
# A face pixel darkened by more than this (as alpha over the skin) may be a hair strand.
STRAND_DARKENING = 0.16


def hand_over_strands(
    labels: np.ndarray,
    master_rgb: np.ndarray,
    plates: List[PlateLayer],
    base: str,
    claimers: List[str],
    keep: np.ndarray,
    reach: int = 40,
) -> np.ndarray:
    """
    Hair drawn across the face belongs to the hair, but a hair plate that ends short
    leaves those strand tips owned by the face, where they would slide against the
    hair when the head turns. Pixels of `base` that are darker than its skin and
    connect to one of the `claimers` are handed to that claimer. `keep` marks pixels
    that stay with the base however they look (eyes, mouth).
    """
    ids = [p.id for p in plates]
    base_idx = ids.index(base)
    face = labels == base_idx
    lum = luminance(master_rgb)
    skin_like = face & (lum > SKIN_LUM) & ~keep
    skin = gaussian_blur(inpaint(master_rgb, skin_like), 2.0)
    _, darkening = lift_darkening(master_rgb, skin)
    candidate = face & (darkening > STRAND_DARKENING) & ~keep

    out = labels.copy()
    claim_ids = np.array([ids.index(c) for c in claimers])
    for _ in range(reach):
        padded = np.pad(out, 1, constant_values=-1)
        grown = False
        for neighbour in (padded[:-2, 1:-1], padded[2:, 1:-1], padded[1:-1, :-2], padded[1:-1, 2:]):
            take = candidate & (out == base_idx) & np.isin(neighbour, claim_ids)
            if take.any():
                out[take] = neighbour[take]
                grown = True
        if not grown:
            break
    return out


# The cross-fade band: where a plate's alpha lies strictly between these values,
# shrunk by FADE_BAND_ERODE pixels (drops thin anti-aliased rims) then grown by FADE_BAND_GROW.
FADE_BAND_ALPHA = (0.04, 0.96)
FADE_BAND_ERODE = 2
FADE_BAND_GROW = 3


def fade_bands(
    plates: List[PlateLayer],
    plate_alpha: List[np.ndarray],
    labels: np.ndarray,
    solid: List[np.ndarray],
    rank: np.ndarray,
    owner_rank: np.ndarray,
) -> Tuple[List[np.ndarray], np.ndarray]:
    """
    Where a plate was cut from a larger one, its alpha ramps over a wide band. There
    the layers cross-fade instead of meeting at a hard line: each shows the master
    with its plate's alpha, so a small relative shift reads as soft, not as a cut.

    Returns (fade, fade_backer): fade[i] marks plate i's cross-fade band, and
    fade_backer[y, x] is the plate right beneath the topmost fade at that pixel (the
    one that shows through it), -1 where there is no fade. A fade with nothing
    beneath it would leave a see-through patch, so it is dropped.
    """
    lo, hi = FADE_BAND_ALPHA
    fade = []
    for i, a in enumerate(plate_alpha):
        band = dilate(erode((a > lo) & (a < hi), FADE_BAND_ERODE), FADE_BAND_GROW)
        fade.append(band & (owner_rank >= 0) & (owner_rank <= rank[i]) & (a > TRACE_ALPHA))

    fade_backer = np.full(labels.shape, -1, np.int32)
    for j in stack_order(plates):  # bottom first, so the top fade wins
        beneath = np.full(labels.shape, -1, np.int32)
        beneath_rank = np.full(labels.shape, -1, np.int32)
        for k in range(len(plates)):
            take = fade[j] & (rank[k] < rank[j]) & ((solid[k] > 0.5) | (labels == k)) & (rank[k] > beneath_rank)
            beneath[take] = k
            beneath_rank[take] = rank[k]
        fade[j] &= beneath >= 0
        fade_backer[fade[j]] = beneath[fade[j]]
    return fade, fade_backer


def project_master(
    master_rgba: np.ndarray, plates: List[PlateLayer], labels: np.ndarray, solid: List[np.ndarray]
) -> Tuple[Dict[str, np.ndarray], Dict[str, np.ndarray]]:
    """
    Rebuild every plate so the stack reproduces the master at rest, given who owns
    each pixel (`owner_map`, optionally adjusted by `hand_over_strands`).
    Returns (id -> RGBA canvas, id -> mask of the pixels where that layer is the visible part).
    """
    master_rgb = master_rgba[:, :, :3].astype(np.float32)
    master_a = master_rgba[:, :, 3].astype(np.float32) / 255.0
    plate_alpha = [p.rgba[:, :, 3].astype(np.float32) / 255.0 for p in plates]

    # clean_rgb[i]: plate i's own colours, matched to the master, for the parts it hides.
    clean_rgb = []
    for i, plate in enumerate(plates):
        plate_rgb = plate.rgba[:, :, :3].astype(np.float32)
        same_part = erode((labels == i) & (master_a > 0.95) & (plate_alpha[i] > 0.95), 1)
        clean_rgb.append(match_colours(plate_rgb, master_rgb, same_part))
    rank = np.empty(len(plates), np.int32)  # 0 = bottom
    rank[stack_order(plates)] = np.arange(len(plates))
    owner_rank = np.where(labels >= 0, rank[np.maximum(labels, 0)], -1)
    # under_rgb: at every pixel, the clean colour of the layer that owns it.
    under_rgb = np.zeros_like(master_rgb)
    for i in range(len(plates)):
        under_rgb[labels == i] = clean_rgb[i][labels == i]

    fade, fade_backer = fade_bands(plates, plate_alpha, labels, solid, rank, owner_rank)

    result: Dict[str, np.ndarray] = {}
    for i, plate in enumerate(plates):
        own = labels == i
        above = owner_rank > rank[i]
        below = (owner_rank >= 0) & (owner_rank < rank[i])
        # Pixels where this layer's edge meets a lower layer mix both colours: this
        # layer keeps that edge, un-mixed from the lower layer's clean colour...
        seam = dilate(own, 1) & below
        seam_rgb, seam_a = unmix(master_rgb, under_rgb, extend_colours(master_rgb, own, 2))
        # ...and where a higher layer's edge sits on this one, this layer is clean.
        under_upper_edge = own & dilate(above, 1)
        hidden = above | under_upper_edge

        alpha = np.zeros_like(master_a)
        rgb = np.zeros_like(master_rgb)
        shown = own & ~under_upper_edge
        alpha[shown] = master_a[shown]
        rgb[shown] = master_rgb[shown]
        alpha[seam] = seam_a[seam] * master_a[seam]
        rgb[seam] = seam_rgb[seam]
        alpha[hidden] = np.maximum(solid[i][hidden], master_a[hidden] * own[hidden])
        rgb[hidden] = clean_rgb[i][hidden]

        # Only the layer showing through a fade takes the master's colour there.
        under_fade = fade_backer == i
        alpha[under_fade] = np.maximum(solid[i][under_fade], master_a[under_fade] * own[under_fade])
        rgb[under_fade] = master_rgb[under_fade]
        alpha[fade[i]] = plate_alpha[i][fade[i]] * master_a[fade[i]]
        rgb[fade[i]] = master_rgb[fade[i]]
        result[plate.id] = to_rgba(rgb, alpha)
    owned = {p.id: labels == i for i, p in enumerate(plates)}
    return result, owned


# ---------------------------------------------------------------------------
# Face features: lifted off the skin, skin filled in underneath
# ---------------------------------------------------------------------------

@dataclass
class EyeLayers:
    box: Box
    sclera: np.ndarray  # RGBA crops of `box`, 1x master scale
    iris: np.ndarray
    catchlight: np.ndarray
    lash: np.ndarray
    drawn: np.ndarray  # full-canvas mask of the pixels these layers take over from the face


def clean_skin(master_rgb: np.ndarray, face: np.ndarray, features: np.ndarray) -> np.ndarray:
    """Master RGB with the feature pixels replaced by skin diffused in from around them."""
    known = face & ~features
    skin = inpaint(master_rgb, known)
    out = master_rgb.copy()
    fill = features & face
    out[fill] = skin[fill]
    # A light blur inside the filled area hides the diffusion's faint banding.
    soft = gaussian_blur(out, 1.2)
    out[fill] = soft[fill]
    return out


def lift_darkening(rgb: np.ndarray, skin_rgb: np.ndarray, floor: float = 0.0) -> Tuple[np.ndarray, np.ndarray]:
    """
    What is drawn darker than the skin, as (colour, alpha) over `skin_rgb`. Features
    only ever darken the skin, so anything lighter is ignored: that keeps skin noise
    and highlights from turning into pale specks. Alpha at or below `floor` becomes
    0 and the rest is stretched back to 0..1.
    """
    colour, alpha = color_to_alpha(np.minimum(rgb, skin_rgb), skin_rgb)
    return colour, np.clip((alpha - floor) / (1.0 - floor), 0.0, 1.0)


def lift_feature(master_rgb: np.ndarray, skin_rgb: np.ndarray, region: np.ndarray, floor: float = 0.06) -> np.ndarray:
    """A feature drawn on the skin (line, blush) as a full-canvas RGBA layer limited to `region`."""
    colour, alpha = lift_darkening(master_rgb, skin_rgb, floor)
    return to_rgba(colour, alpha * region)


# decompose_eye thresholds.
EYE_DRAWN_DIFF = 40    # a pixel differing from the skin by more than this (any channel) is drawn
EYE_WHITE_LUM = 180    # eye white is at least this bright...
EYE_WHITE_BLUE = 16    # ...and its blue is at most this far below its red (skin is warmer)
IRIS_ASPECT = 1.14     # anime irises are this much taller than wide
SHINE_INSIDE = 0.95    # highlights lie inside this fraction of the iris ellipse
IRIS_TOP_SHADE = 0.35  # how much the iris hidden under the upper lash darkens at its top


def decompose_eye(master_rgb: np.ndarray, skin_rgb: np.ndarray, face: np.ndarray, area: Box, pad: int = 6) -> EyeLayers:
    """
    Split one drawn eye into an eye white, a complete iris, its highlights and the
    lash line, all in one square box centred on the eye opening.

    `area` bounds the eye with its lashes; `skin_rgb` is the face with the whole area
    filled with skin, used to tell what is drawn on top of it.
    """
    x0, y0, x1, y1 = area
    rgb = master_rgb[y0:y1, x0:x1]
    skin = skin_rgb[y0:y1, x0:x1]
    on_face = face[y0:y1, x0:x1]
    lum = luminance(rgb)
    h, w = lum.shape

    # The eye body (lash band + opening): what differs from skin, minus thin strands.
    drawn = (np.abs(rgb - skin).max(axis=-1) > EYE_DRAWN_DIFF) & on_face
    body = fill_holes(largest_component(dilate(erode(drawn, 1), 1)))

    # Down each column the upper lash is the first dark run; the opening is below it.
    dark = lum < DARK_LINE_LUM
    opening = np.zeros_like(body)
    for x in range(w):
        ys = np.where(body[:, x])[0]
        if len(ys) == 0:
            continue
        y, end = ys[0], ys[-1]
        while y <= end and not dark[y, x]:
            y += 1
        while y <= end and dark[y, x]:
            y += 1
        opening[y:end + 1, x] = body[y:end + 1, x]
    # A bright highlight right under the lash ends the scan early and bites a notch
    # out of the top; an eye opening is convex, so fill it out to its hull.
    opening = convex_hull(largest_component(opening))
    if not opening.any():
        raise ValueError(f"decompose_eye: no eye opening found in area {area}")

    # Eye white is near-neutral (blue close to red), unlike skin.
    white = (rgb[..., 2] > rgb[..., 0] - EYE_WHITE_BLUE) & (lum > EYE_WHITE_LUM) & opening
    iris_seen = opening & ~white
    cols = np.where(iris_seen.sum(axis=0) >= 3)[0]
    rows = np.where(iris_seen.sum(axis=1) >= 2)[0]
    if len(cols) == 0 or len(rows) == 0:
        raise ValueError(f"decompose_eye: no iris found in the eye opening of area {area}")
    icx = (cols.min() + cols.max() + 1) / 2.0
    irx = (cols.max() + 1 - cols.min()) / 2.0
    iry = irx * IRIS_ASPECT
    icy = rows.max() + 1 - iry
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32) + 0.5
    ell = np.sqrt(((xx - icx) / irx) ** 2 + ((yy - icy) / iry) ** 2)
    in_iris = ell < 1.0
    iris_alpha = np.clip((1.0 - ell) * irx + 0.5, 0.0, 1.0)

    # Highlights are white blobs lying wholly inside the iris; they become their own
    # layer. White that reaches outside the fitted iris is eye white showing past
    # the iris edge.
    blobs = label_components(white)
    shine = np.zeros_like(white)
    for k in range(1, blobs.max() + 1):
        blob = blobs == k
        if ell[blob].max() < SHINE_INSIDE:
            shine |= blob
    shine_grown = dilate(shine, 1)
    shine_alpha = np.clip((lum - 200.0) / 45.0, 0.0, 1.0) * shine_grown * in_iris
    sclera_white = white & ~shine
    # The opening's top rows are the soft underside of the lash line, not iris.
    under_lash = opening & ~np.pad(opening, ((2, 0), (0, 0)))[:-2]
    iris_known = in_iris & opening & ~under_lash & ~shine_grown & ~sclera_white
    iris_rgb = inpaint(rgb, iris_known)
    # The iris hidden under the upper lash darkens toward the top, as anime irises do.
    hidden_top = in_iris & ~opening & (yy < icy)
    shade = np.clip((icy - yy) / iry, 0.0, 1.0)[:, :, None] * IRIS_TOP_SHADE
    iris_rgb = np.where(hidden_top[:, :, None], iris_rgb * (1.0 - shade), iris_rgb)

    # The eye white keeps its drawn shading; only iris, highlights and lash get filled.
    sclera_known = (
        opening & ~in_iris & ~shine_grown & ~under_lash
        & (lum > 140) & (saturation(rgb) < 0.2) & (rgb[..., 2] > rgb[..., 0] - EYE_WHITE_BLUE)
    )
    sclera_rgb = inpaint(rgb, sclera_known) if sclera_known.sum() > 6 else np.full_like(rgb, 250.0)

    # Inside the visible opening the iris edge is the drawn one, un-mixed from the
    # eye white; the fitted ellipse only completes it where the lids hide it.
    visible = erode(opening, 1) & ~under_lash
    drawn_rgb, drawn_alpha = unmix(rgb, sclera_rgb, iris_rgb)
    iris_alpha = np.where(visible, np.minimum(drawn_alpha, dilate(in_iris, 1)), iris_alpha)
    iris_rgb = np.where((visible & (drawn_alpha > 0.04))[:, :, None], drawn_rgb, iris_rgb)
    sclera_alpha = gaussian_blur(dilate(opening, 1).astype(np.float32), 0.5)

    # Lash line: everything drawn darker than the skin near the eye body, outside the opening.
    colour, lash_alpha = lift_darkening(rgb, skin, floor=0.06)
    inner = opening & ~under_lash
    lash_alpha *= 1.0 - np.clip(gaussian_blur(inner.astype(np.float32), 0.7) * 1.6, 0.0, 1.0)
    lash_alpha = np.where(lash_alpha < 0.12, 0.0, lash_alpha)
    lash_alpha *= on_face & dilate(body, 5)

    layers = {
        "sclera": to_rgba(sclera_rgb, sclera_alpha),
        "iris": to_rgba(iris_rgb, iris_alpha),
        "catchlight": to_rgba(np.full_like(rgb, 255.0), shine_alpha),
        "lash": to_rgba(colour, lash_alpha),
    }

    # Re-frame everything into a square box centred on the opening, so blinks squash
    # toward the middle of the eye and gaze offsets are symmetric.
    oy, ox = np.where(opening)
    ccx = x0 + (ox.min() + ox.max() + 1) / 2.0
    ccy = y0 + (oy.min() + oy.max() + 1) / 2.0
    half = int(np.ceil(max(x1 - x0, y1 - y0) / 2.0)) + pad
    box = (int(round(ccx)) - half, int(round(ccy)) - half, int(round(ccx)) + half, int(round(ccy)) + half)
    framed = {k: reframe(v, area, box) for k, v in layers.items()}

    taken = np.zeros(face.shape, bool)
    taken[y0:y1, x0:x1] = dilate((lash_alpha > TRACE_ALPHA) | dilate(opening, 1), 1) & on_face
    return EyeLayers(box=box, drawn=taken, **framed)


def reframe(crop: np.ndarray, src: Box, dst: Box) -> np.ndarray:
    """Place an RGBA crop taken at `src` into a transparent canvas covering `dst`."""
    out = np.zeros((dst[3] - dst[1], dst[2] - dst[0], 4), np.uint8)
    sx0, sy0 = max(src[0], dst[0]), max(src[1], dst[1])
    sx1, sy1 = min(src[2], dst[2]), min(src[3], dst[3])
    out[sy0 - dst[1]:sy1 - dst[1], sx0 - dst[0]:sx1 - dst[0]] = crop[sy0 - src[1]:sy1 - src[1], sx0 - src[0]:sx1 - src[0]]
    return out
