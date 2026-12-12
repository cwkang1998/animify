#!/usr/bin/env python3
"""
Build Koharu's layered character from her master drawing, in three steps:

1. Plates. Each body part is keyed off the slate studio background of its own plate
   image and registered (shift and scale) onto master_character.png. A plate
   includes what other parts hide.
2. Projection (layer_projection.py). Every pixel of the master goes to the layer
   that shows there. A layer keeps the master's pixels where it is visible and its
   colour-matched plate where it is hidden, so at rest the stack reproduces the drawing.
3. Face parts. The eyes are split into eye white, iris, highlights and lash line;
   the mouth and blush are lifted off the skin and the skin under them is filled in.
   Parts the drawing does not show (happy lashes, brows, other mouths) come from
   plate_expressions.png.

Writes the 33 layer textures and character.json to public/characters/koharu/, and
QA sheets to qa_output/.
"""

from __future__ import annotations

import itertools
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw

from imaging import (
    QA_DIR,
    ROOT,
    alpha_composite_on_rgb,
    bleed_colours,
    border_connected,
    contact_sheet,
    dilate,
    erode,
    extend_colours,
    gaussian_blur,
    keep_largest,
    luminance,
    make_checkerboard,
    upscale_rgba,
)
from layer_projection import (
    DARK_LINE_LUM,
    Box,
    PlateLayer,
    clean_skin,
    decompose_eye,
    hand_over_strands,
    lift_feature,
    owner_map,
    project_master,
)

RAW_DIR = ROOT / "raw_plates"
CHAR_DIR = ROOT / "public" / "characters" / "koharu"
OUT_CHAR_DIR = CHAR_DIR / "layers"

MASTER_W = 864
MASTER_H = 1152
# The character's vertical centre line in master pixels (ears are mirrored about it).
CENTRE_X = 431.5
# The point the head turns about, in master pixels.
HEAD_PIVOT = (CENTRE_X, 268.0)

# Layers that exist once per eye share one rig role; every other layer's role is its id.
PAIRED_EYE_ROLES = ("eye_sclera", "iris", "catchlight", "eyelash_open", "eyelash_happy")


def role_for(layer_id: str) -> str:
    for role in PAIRED_EYE_ROLES:
        if layer_id in (f"{role}_left", f"{role}_right"):
            return role
    return layer_id


# ---------------------------------------------------------------------------
# Source plates
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class PlateSpec:
    name: str
    file: str
    roi: Box  # part of the master the plate is matched against
    scale_range: Tuple[float, float]
    shift_range: int  # pixels searched each way in the coarse pass
    interior_holes: bool  # also key slate seen through holes inside the part (gaps in hair)
    leak_penalty: float  # score weight of plate pixels that fall outside the master's silhouette


PLATES = [
    PlateSpec("back_hair", "plate_back_hair.png", (240, 260, 625, 580), (0.94, 1.06), 20, True, 130.0),
    PlateSpec("bald_head", "plate_bald_head.png", (368, 244, 495, 305), (0.95, 1.05), 16, False, 95.0),
    PlateSpec("torso", "plate_torso.png", (335, 345, 530, 540), (0.92, 1.04), 20, False, 95.0),
    PlateSpec("skirt", "plate_skirt.png", (290, 495, 575, 725), (0.94, 1.06), 20, True, 130.0),
    PlateSpec("arms", "plate_arms.png", (195, 315, 670, 685), (0.94, 1.06), 20, True, 130.0),
    PlateSpec("legs", "plate_legs.png", (330, 695, 535, 1130), (0.94, 1.06), 20, True, 130.0),
    PlateSpec("scarf", "plate_scarf.png", (345, 285, 525, 498), (0.94, 1.06), 20, False, 95.0),
    PlateSpec("front_hair", "plate_front_hair.png", (330, 115, 535, 285), (0.94, 1.06), 20, True, 95.0),
]


# ---------------------------------------------------------------------------
# Layers
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class LayerSpec:
    id: str
    file: str
    z: float
    pivot: Tuple[float, float]  # normalized inside the layer's bbox, top-left origin
    grid: Tuple[int, int]
    plate: str  # source it is cut from: a PLATES name, "master" or "expressions" (for reference)


# Body layers, cut from the master with the plates filling in what each one hides.
BODY_LAYERS = [
    LayerSpec("back_hair", "01_back_hair.png", -0.22, (0.5, 0.14), (24, 32), "back_hair"),
    LayerSpec("leg_left", "02_leg_left.png", -0.14, (0.5, 0.08), (16, 28), "legs"),
    LayerSpec("leg_right", "03_leg_right.png", -0.14, (0.5, 0.08), (16, 28), "legs"),
    LayerSpec("arm_left", "04_arm_left.png", -0.09, (0.20, 0.08), (18, 28), "arms"),
    LayerSpec("arm_right", "05_arm_right.png", -0.09, (0.80, 0.08), (18, 28), "arms"),
    LayerSpec("skirt", "06_skirt.png", -0.05, (0.5, 0.06), (22, 20), "skirt"),
    LayerSpec("torso", "07_torso.png", 0.00, (0.5, 0.85), (20, 24), "torso"),
    LayerSpec("neck", "08_neck.png", 0.02, (0.5, 0.85), (16, 16), "bald_head"),
    LayerSpec("scarf_tail", "09_scarf_tail.png", 0.04, (0.45, 0.06), (16, 24), "scarf"),
    LayerSpec("scarf_wrap", "10_scarf_wrap.png", 0.06, (0.5, 0.50), (18, 16), "scarf"),
    LayerSpec("ear_left", "11_ear_left.png", 0.07, (0.28, 0.82), (16, 18), "master"),
    LayerSpec("ear_right", "12_ear_right.png", 0.07, (0.72, 0.82), (16, 18), "master"),
    LayerSpec("head_base", "13_head_base.png", 0.10, (0.5, 0.72), (20, 22), "bald_head"),
    LayerSpec("side_lock_left", "30_side_lock_left.png", 0.195, (0.30, 0.08), (16, 24), "front_hair"),
    LayerSpec("side_lock_right", "31_side_lock_right.png", 0.195, (0.70, 0.08), (16, 24), "front_hair"),
    LayerSpec("front_bangs", "32_front_bangs.png", 0.215, (0.5, 0.15), (22, 22), "front_hair"),
    LayerSpec("hair_bow", "33_hair_bow.png", 0.24, (0.45, 0.35), (16, 16), "expressions"),
]


@dataclass(frozen=True)
class FaceSpec:
    id: str
    file: str
    z: float
    clip_mask: Optional[str] = None  # layer whose alpha clips this one in the rig
    # Parts the drawing does not show come from plate_expressions.png: their box on the
    # sheet, and the box on the master they are fitted to. None: lifted from the drawing.
    sheet_box: Optional[Box] = None
    master_box: Optional[Box] = None


# Face layers in manifest order. Ids use the character's own left/right (her left eye
# is on the viewer's right); EYE_AREAS is keyed the same way.
FACE_LAYERS = [
    FaceSpec("blush", "14_blush.png", 0.115),
    FaceSpec("eye_sclera_left", "15_eye_sclera_left.png", 0.125),
    FaceSpec("iris_left", "17_iris_left.png", 0.135, clip_mask="eye_sclera_left"),
    FaceSpec("catchlight_left", "19_catchlight_left.png", 0.145, clip_mask="eye_sclera_left"),
    FaceSpec("eyelash_open_left", "21_eyelash_open_left.png", 0.155),
    FaceSpec("eye_sclera_right", "16_eye_sclera_right.png", 0.125),
    FaceSpec("iris_right", "18_iris_right.png", 0.135, clip_mask="eye_sclera_right"),
    FaceSpec("catchlight_right", "20_catchlight_right.png", 0.145, clip_mask="eye_sclera_right"),
    FaceSpec("eyelash_open_right", "22_eyelash_open_right.png", 0.155),
    FaceSpec("eyelash_happy_left", "23_eyelash_happy_left.png", 0.160,
             sheet_box=(585, 295, 865, 405), master_box=(442, 220, 488, 244)),
    FaceSpec("eyelash_happy_right", "24_eyelash_happy_right.png", 0.160,
             sheet_box=(160, 295, 440, 405), master_box=(375, 220, 421, 244)),
    FaceSpec("eyebrow_left", "25_eyebrow_left.png", 0.170,
             sheet_box=(585, 120, 865, 220), master_box=(446, 198, 486, 212)),
    FaceSpec("eyebrow_right", "26_eyebrow_right.png", 0.170,
             sheet_box=(160, 120, 440, 220), master_box=(377, 198, 417, 212)),
    FaceSpec("mouth_open", "28_mouth_open.png", 0.165,
             sheet_box=(400, 520, 625, 655), master_box=(416, 267, 447, 288)),
    FaceSpec("mouth_cat", "29_mouth_cat.png", 0.165,
             sheet_box=(705, 520, 925, 650), master_box=(417, 269, 446, 282)),
    FaceSpec("mouth_neutral", "27_mouth_neutral.png", 0.165),
]
# Face layers sit in a box centred on their bbox, with a uniform mesh.
FACE_PIVOT = (0.5, 0.5)
FACE_GRID = (16, 16)

# Where the face features sit in master_character.png.
EYE_AREAS: Dict[str, Box] = {"left": (444, 210, 492, 252), "right": (372, 210, 420, 252)}
MOUTH_AREA: Box = (416, 266, 449, 281)
BLUSH_AREAS: List[Box] = [(378, 247, 414, 266), (450, 247, 488, 266)]
# Blush opacity of the rig template's neutral expression (anime_humanoid.json).
NEUTRAL_BLUSH = 0.55
# Forehead and temples hidden by hair stay skin this far from the visible face.
SCALP_MARGIN = 10
# The hair bow: its box on plate_expressions.png, its turn to match the drawing, and
# the box it fills on the master.
HAIR_BOW_SHEET_BOX: Box = (360, 715, 665, 995)
HAIR_BOW_ROTATION = -14
HAIR_BOW_AREA: Box = (470, 152, 535, 232)
# Row where the bald-head plate is split into head and neck.
HEAD_NECK_SPLIT_Y = 292
# Layer textures are saved at a multiple of master resolution. Face parts are small
# and the closeup camera magnifies them most, so they get more.
BODY_TEXTURE_SCALE = 2
FEATURE_TEXTURE_SCALE = 4
# Transparent margin kept around each layer's visible pixels.
BODY_PAD = 8
FEATURE_PAD = 3


# ---------------------------------------------------------------------------
# Keying against the slate studio background
# ---------------------------------------------------------------------------

# Edge alpha at or below this is JPEG halo, not drawing; the rest is stretched to 0..1.
FRINGE_FLOOR = 0.16
# Alpha floor when un-mixing the slate out of edge pixels (keeps the division sane).
UNMIX_MIN_ALPHA = 0.28
# Alpha below this counts as transparent for the halo fix.
CLEAR_ALPHA = 0.15
# Pixels at least this opaque, and not beside a transparent one, are solid interior.
SOLID_ALPHA = 0.92
# Fringe pixels below this alpha always take the interior colour.
HALO_ALPHA = 0.75
# Warm dark brown of the line art, used to redraw an outline where a cut leaves an edge.
OUTLINE_RGB = (115, 76, 62)


def estimate_bg_color(rgb: np.ndarray) -> np.ndarray:
    """The slate background colour: the median of a 12px band around the image border."""
    border = np.concatenate([
        rgb[:12, :, :].reshape(-1, 3),
        rgb[-12:, :, :].reshape(-1, 3),
        rgb[:, :12, :].reshape(-1, 3),
        rgb[:, -12:, :].reshape(-1, 3),
    ], axis=0)
    return np.median(border, axis=0).astype(np.float32)


def key_slate_background(
    rgb: np.ndarray,
    low_thresh: float = 18.0,
    high_thresh: float = 52.0,
    allow_interior_holes: bool = False,
) -> np.ndarray:
    """
    Key the slate studio background out of `rgb` and return RGBA.

    Pixels closer than `low_thresh` to the slate colour are background (only those
    reachable from the border unless `allow_interior_holes`); alpha ramps up to
    `high_thresh` in a thin band beside them. Edge pixels are then un-mixed from the
    slate, and the outermost fringe takes the colour of the solid interior so dark
    outlines keep no light halo.
    """
    bg = estimate_bg_color(rgb)
    rgb_f = rgb.astype(np.float32)
    dist = np.linalg.norm(rgb_f - bg[None, None, :], axis=-1)

    if allow_interior_holes:
        sure_bg = dist < low_thresh
    else:
        sure_bg = border_connected(dist < high_thresh) & (dist < low_thresh)
    # The anti-aliased edge: only right beside the background, so light colours
    # inside the drawing (skin is close to the slate) stay opaque.
    soft_bg_zone = dilate(sure_bg, 2)

    alpha = np.ones(dist.shape, dtype=np.float32)
    alpha[sure_bg] = 0.0

    edge = soft_bg_zone & (~sure_bg)
    edge_a = np.clip((dist[edge] - low_thresh) / max(high_thresh - low_thresh, 1e-4), 0.0, 1.0)
    edge_a = np.clip((edge_a - FRINGE_FLOOR) / (1.0 - FRINGE_FLOOR), 0.0, 1.0)
    alpha[edge] = edge_a

    # A light, cool rim pixel right beside the transparent area (within 76 of the
    # slate colour, blue >= red - 4) is slate halo: fade it by its distance.
    rim_1px = dilate(alpha < 0.25, 1) & (alpha >= 0.25)
    rim_cool = rim_1px & (dist < 76.0) & (rgb_f[:, :, 2] >= rgb_f[:, :, 0] - 4.0)
    alpha[rim_cool] *= np.clip((dist[rim_cool] - 22.0) / 54.0, 0.0, 1.0)

    # Un-mix the slate colour from semi-transparent pixels.
    decontam_rgb = rgb_f.copy()
    semi = (alpha > 0.02) & (alpha < 0.995)
    a_safe = np.maximum(alpha[semi], UNMIX_MIN_ALPHA)[:, None]
    unmixed = (rgb_f[semi] - (1.0 - alpha[semi][:, None]) * bg[None, :]) / a_safe
    decontam_rgb[semi] = np.clip(unmixed, 0.0, 255.0)

    # The interior colour next to each fringe pixel: solid-core colours carried 3px out.
    near_clear = dilate(alpha < CLEAR_ALPHA, 2)
    solid_core = (alpha >= SOLID_ALPHA) & (~dilate(alpha < CLEAR_ALPHA, 1))
    ref_rgb = extend_colours(decontam_rgb, solid_core, 3)
    ref_valid = dilate(solid_core, 3)

    # A fringe pixel brighter than the interior next to it is slate halo on a dark
    # outline (as is any fringe pixel below HALO_ALPHA): pull it to the interior colour.
    fringe_fix = near_clear & (alpha > 0.01) & ref_valid
    lum_obs = decontam_rgb.mean(axis=-1)
    lum_ref = ref_rgb.mean(axis=-1)
    is_brighter_halo = fringe_fix & ((lum_obs > lum_ref + 6.0) | (alpha < HALO_ALPHA))
    decontam_rgb[is_brighter_halo] = (
        decontam_rgb[is_brighter_halo] * 0.12 + ref_rgb[is_brighter_halo] * 0.88
    )

    rgba = np.zeros((rgb.shape[0], rgb.shape[1], 4), dtype=np.uint8)
    rgba[:, :, :3] = np.clip(decontam_rgb, 0, 255).astype(np.uint8)
    rgba[:, :, 3] = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)

    rgba[rgba[:, :, 3] < 12, 3] = 0
    return bleed_colours(rgba, 3)


# ---------------------------------------------------------------------------
# Registration (dx, dy, scale) onto the master
# ---------------------------------------------------------------------------

# Registration score = inlier share * INLIER_WEIGHT - truncated colour error - leak penalty.
TRUNCATED_ERROR = 26.0  # per-pixel colour error is capped here, so hidden parts don't dominate
INLIER_DIFF = 16.0  # a pixel within this mean RGB difference of the master is an inlier
INLIER_WEIGHT = 45.0
# A candidate needs at least this many plate pixels over the master's silhouette.
MIN_OVERLAP_COARSE = 15
MIN_OVERLAP_FINE = 40


def transform_rgba(rgba: np.ndarray, dx: float, dy: float, scale: float, cx: float, cy: float) -> np.ndarray:
    """Scale an RGBA image about (cx, cy), then shift it by (dx, dy)."""
    im = Image.fromarray(rgba, mode="RGBA")
    # Inverse affine matrix mapping output (x', y') -> input (x, y)
    inv_s = 1.0 / scale
    a = inv_s
    b = 0.0
    c = cx - (cx + dx) * inv_s
    d = 0.0
    e = inv_s
    f = cy - (cy + dy) * inv_s
    warped = im.transform(
        (rgba.shape[1], rgba.shape[0]),
        Image.AFFINE,
        (a, b, c, d, e, f),
        resample=Image.BICUBIC,
    )
    return bleed_colours(np.array(warped), 3)


def auto_register_plate(plate_rgba: np.ndarray, master_rgba: np.ndarray, spec: PlateSpec) -> np.ndarray:
    """
    Align a keyed plate to the master inside `spec.roi`: a coarse grid search at half
    resolution, then a fine one around the best candidate. The colour error is
    truncated so parts the master hides (eyes, under the scarf) don't bias the fit,
    and plate pixels outside the master's silhouette are penalised.
    """
    x0, y0, x1, y1 = spec.roi
    rw, rh = x1 - x0, y1 - y0
    m_rgb = master_rgba[y0:y1, x0:x1, :3].astype(np.float32)
    m_alpha = master_rgba[y0:y1, x0:x1, 3] > 128

    py, px = np.where(plate_rgba[:, :, 3] > 128)
    cx = float(px.mean()) if len(px) else plate_rgba.shape[1] / 2.0
    cy = float(py.mean()) if len(py) else plate_rgba.shape[0] / 2.0

    # The coarse pass compares at half resolution.
    ds = 2
    rw_d, rh_d = max(16, rw // ds), max(16, rh // ds)
    m_small_rgb = np.array(
        Image.fromarray(master_rgba[y0:y1, x0:x1, :3]).resize((rw_d, rh_d), Image.BILINEAR)
    ).astype(np.float32)
    m_small_a = np.array(
        Image.fromarray(master_rgba[y0:y1, x0:x1, 3]).resize((rw_d, rh_d), Image.BILINEAR)
    ) > 128

    p_pil = Image.fromarray(plate_rgba)

    def score(dx: float, dy: float, sc: float, fine: bool) -> Optional[float]:
        """Match score of one candidate, or None if it barely overlaps the master."""
        inv_s = 1.0 / sc
        # Map output ROI pixel (ox, oy) -> full plate pixel (x0 + ox*step, y0 + oy*step) -> inverse affine
        step = 1.0 if fine else float(ds)
        tw, th = (rw, rh) if fine else (rw_d, rh_d)
        a = inv_s * step
        c = cx + (x0 - (cx + dx)) * inv_s
        e = inv_s * step
        f = cy + (y0 - (cy + dy)) * inv_s
        w_im = p_pil.transform((tw, th), Image.AFFINE, (a, 0, c, 0, e, f), resample=Image.BILINEAR)
        arr = np.array(w_im)
        pa = arr[:, :, 3] > 128
        ma = m_alpha if fine else m_small_a
        mrgb = m_rgb if fine else m_small_rgb
        overlap = pa & ma
        if int(overlap.sum()) < (MIN_OVERLAP_FINE if fine else MIN_OVERLAP_COARSE):
            return None
        diff = np.abs(arr[:, :, :3].astype(np.float32) - mrgb).mean(axis=-1)
        rob_err = np.minimum(diff[overlap], TRUNCATED_ERROR).mean()
        inlier_frac = float((diff[overlap] < INLIER_DIFF).mean())
        outside = int((pa & (~ma)).sum())
        leak_pen = (outside / max(int(pa.sum()), 1)) * spec.leak_penalty
        return inlier_frac * INLIER_WEIGHT - rob_err - leak_pen

    def search(scales: Iterable, dys: Iterable, dxs: Iterable, fine: bool) -> Tuple[Tuple[float, float, float], float]:
        """Best (dx, dy, scale) and its score; the first candidate wins ties."""
        best_score: Optional[float] = None
        best_params = (0.0, 0.0, 1.0)
        for sc, dy, dx in itertools.product(scales, dys, dxs):
            s = score(float(dx), float(dy), float(sc), fine)
            if s is not None and (best_score is None or s > best_score):
                best_score = s
                best_params = (float(dx), float(dy), float(sc))
        if best_score is None:
            raise ValueError(
                f"Registering {spec.name}: no candidate overlaps the master by "
                f"{MIN_OVERLAP_FINE if fine else MIN_OVERLAP_COARSE} pixels inside ROI {spec.roi}"
            )
        return best_params, best_score

    lo, hi = spec.scale_range
    shifts = range(-spec.shift_range, spec.shift_range + 1, 4)
    (bx, by, bs), _ = search(np.linspace(lo, hi, 7), shifts, shifts, fine=False)
    (dx, dy, sc), best_score = search(
        np.linspace(max(lo, bs - 0.025), min(hi, bs + 0.025), 5),
        np.linspace(by - 4, by + 4, 9),
        np.linspace(bx - 4, bx + 4, 9),
        fine=True,
    )
    print(f"  [Register] {spec.name:16s}: dx={dx:+5.1f}px, dy={dy:+5.1f}px, scale={sc:.4f}, score={float(best_score):.2f}")
    return transform_rgba(plate_rgba, dx, dy, sc, cx, cy)


# ---------------------------------------------------------------------------
# Splitting plates into body layers
# ---------------------------------------------------------------------------

def scale_alpha(rgba: np.ndarray, factor: np.ndarray) -> np.ndarray:
    """A copy of `rgba` with its alpha multiplied by `factor` (0..1 per pixel)."""
    out = rgba.copy()
    out[:, :, 3] = np.clip(rgba[:, :, 3].astype(np.float32) * factor, 0, 255).astype(np.uint8)
    return out


def remove_human_ears_from_bald_head(head_rgba: np.ndarray) -> np.ndarray:
    """
    Trim the small human ears off the sides of the bald-head plate (Koharu has fox
    ears on top), leaving a smooth cheek line.
    """
    out = head_rgba.copy()
    h, w, _ = out.shape
    alpha = out[:, :, 3]
    ys, xs = np.where(alpha > 128)
    if len(xs) == 0:
        return out
    cx = float(np.median(xs))
    y_top = int(ys.min())
    # Temple half-width, measured from y_top + 70 to y_top + 95 (just above the ears).
    temple_rows = np.where((ys >= y_top + 70) & (ys <= y_top + 95))[0]
    if len(temple_rows):
        half_w = float(np.percentile(np.abs(xs[temple_rows] - cx), 99))
    else:
        half_w = 68.0

    # Trim everything outside a smooth cheek profile through the ear zone. The profile
    # starts at the head's real width on the first trimmed row and narrows continuously
    # from there, so the cut leaves no step in the silhouette.
    yy, xx = np.mgrid[0:h, 0:w]
    y_band_top = y_top + 86
    y_chin = y_top + 188
    row_xs = xs[ys == y_band_top]
    start_hw = float(np.abs(row_xs - cx).max()) if len(row_xs) else half_w
    t = np.clip((yy - y_band_top) / max(y_chin - y_band_top, 1), 0.0, 1.0)
    ease_in = np.clip(t / 0.14, 0.0, 1.0)
    ease_in = ease_in * ease_in * (3.0 - 2.0 * ease_in)
    max_hw = start_hw * (1.0 - 0.18 * t - 0.28 * (t ** 2.1)) - (start_hw - half_w + 4.5) * ease_in
    in_ear_band = (yy >= y_band_top) & (yy <= y_chin - 10)
    outside_cheek = in_ear_band & (np.abs(xx - cx) > max_hw)
    out[outside_cheek, 3] = 0

    # Darken the new edge toward the outline colour so the cheek keeps a drawn line.
    clipped_edge = dilate(outside_cheek, 2) & (~outside_cheek) & (out[:, :, 3] > 100)
    out[clipped_edge, :3] = (out[clipped_edge, :3].astype(np.float32) * 0.55 + np.array(OUTLINE_RGB) * 0.45).astype(np.uint8)
    return bleed_colours(out, 3)


def split_head_and_neck(head_neck_rgba: np.ndarray, split_y: int) -> Tuple[np.ndarray, np.ndarray]:
    """
    Split the bald head-and-neck plate into the head (down to `split_y` plus a small
    chin curve) and the neck, which reaches 22px up behind the chin so turning the
    head never opens a gap.
    """
    h, w, _ = head_neck_rgba.shape
    yy, xx = np.mgrid[0:h, 0:w]

    chin_curve = split_y + 10.0 * np.exp(-((xx - CENTRE_X) / 26.0) ** 2)
    fade_h = np.clip((chin_curve + 2.0 - yy) / 3.0, 0.0, 1.0)

    # The neck fades in over 6px from split_y - 22; above split_y + 4 it is limited
    # to 22px either side of the centre line, so it stays behind the chin.
    neck_top = split_y - 22
    fade_n = np.clip((yy - neck_top) / 6.0, 0.0, 1.0)
    above_chin = yy < split_y + 4
    too_wide = above_chin & (np.abs(xx - CENTRE_X) > 22)
    fade_n[too_wide] = 0.0

    head = scale_alpha(head_neck_rgba, fade_h)
    neck = scale_alpha(head_neck_rgba, fade_n)
    return bleed_colours(head, 3), bleed_colours(neck, 3)


def split_front_bangs_and_sidelocks(front_hair_rgba: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Split the front-hair plate into overlapping layers: (front_bangs, side_lock_left,
    side_lock_right). The character's left lock hangs on the viewer's right.
    """
    h, w, _ = front_hair_rgba.shape
    yy, xx = np.mgrid[0:h, 0:w]

    # Side-locks fade in from y=182 to y=206, and from 28px to 46px out from the centre
    # line; their roots overlap the bangs, so swaying never shows a gap.
    lock_rows = np.clip((yy - 182.0) / 24.0, 0.0, 1.0)
    mask_lock_right = lock_rows * np.clip(((CENTRE_X - 28.0) - xx) / 18.0, 0.0, 1.0)
    mask_lock_left = lock_rows * np.clip((xx - (CENTRE_X + 28.0)) / 18.0, 0.0, 1.0)

    # The bangs keep everything except the lower lock tips: below y=218 (fully from
    # y=232) and more than 34px (fully 46px) from the centre line.
    lower_side = np.clip((yy - 218.0) / 14.0, 0.0, 1.0) * np.clip((np.abs(xx - CENTRE_X) - 34.0) / 12.0, 0.0, 1.0)
    mask_bangs = 1.0 - lower_side

    return (
        keep_largest(scale_alpha(front_hair_rgba, mask_bangs), 24),
        keep_largest(scale_alpha(front_hair_rgba, mask_lock_left), 24),
        keep_largest(scale_alpha(front_hair_rgba, mask_lock_right), 24),
    )


def split_scarf_wrap_and_tail(scarf_rgba: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """
    Split the scarf plate into the wrap around the neck and the tail hanging on the
    viewer's right, whose top tucks under the wrap.
    """
    h, w, _ = scarf_rgba.shape
    yy, xx = np.mgrid[0:h, 0:w]
    # Tail: right of x=446 (fully from x=458), from y=326 (fully from y=340) down.
    mask_tail = np.clip((xx - 446.0) / 12.0, 0.0, 1.0) * np.clip((yy - 326.0) / 14.0, 0.0, 1.0)
    # Wrap: fades out below y=350 (gone by y=362) right of x=446 (fully from x=456).
    wrap_cut = np.clip((yy - 350.0) / 12.0, 0.0, 1.0) * np.clip((xx - 446.0) / 10.0, 0.0, 1.0)
    mask_wrap = 1.0 - wrap_cut
    return bleed_colours(scale_alpha(scarf_rgba, mask_wrap), 3), bleed_colours(scale_alpha(scarf_rgba, mask_tail), 3)


def extract_fox_ears(master_rgba: np.ndarray, front_hair_rgba: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """
    Cut both fox ears out of the master, above the hair crown; returns (ear_left, ear_right).
    - The viewer's left ear (her right) is unobstructed in the master and taken as drawn.
    - The viewer's right ear (her left) is partly behind the hair bow: it is the other
      ear mirrored about CENTRE_X, with the master's own pixels wherever the ear shows
      there outside the bow.
    Both reach 10px behind the hair crown's rim, so a twitch never shows a gap.
    """
    h, w, _ = master_rgba.shape
    yy, xx = np.mgrid[0:h, 0:w]

    hair_inner = erode(front_hair_rgba[:, :, 3] > 100, 10)

    ear_r_mask = (xx >= 332) & (xx <= 414) & (yy >= 70) & (yy <= 186) & (~hair_inner) & (master_rgba[:, :, 3] > 20)
    ear_r_mask &= ~((xx > 404) & (yy > 126))
    ear_right = np.zeros_like(master_rgba)
    ear_right[ear_r_mask] = master_rgba[ear_r_mask]
    ear_right = keep_largest(ear_right, 24)

    src_x = np.round(2 * CENTRE_X - xx).astype(int)
    valid_x = (src_x >= 0) & (src_x < w)
    mirrored = np.zeros_like(master_rgba)
    mirrored[valid_x] = ear_right[yy[valid_x], src_x[valid_x]]

    r = master_rgba[:, :, 0].astype(int)
    g = master_rgba[:, :, 1].astype(int)
    bow_zone = (xx >= 466) & (xx <= 536) & (yy >= 148) & (yy <= 236)
    is_bow = dilate(bow_zone & ((r - g > 28) | (yy >= 158)), 4)

    ear_l_master_mask = (xx >= 449) & (xx <= 532) & (yy >= 70) & (yy <= 186) & (~hair_inner) & (~is_bow) & (master_rgba[:, :, 3] > 20)
    ear_l_master_mask &= ~((xx < 459) & (yy > 126))

    ear_left = mirrored.copy()
    ear_left[ear_l_master_mask] = master_rgba[ear_l_master_mask]
    ear_left = keep_largest(ear_left, 24)

    return ear_left, ear_right


def split_at_centre(rgba: np.ndarray, keep: str) -> np.ndarray:
    """Keep the viewer's left or right half of a plate that holds a pair (arms, legs)."""
    out = rgba.copy()
    centre = MASTER_W // 2
    if keep == "left":
        out[:, centre:, 3] = 0
    else:
        out[:, :centre, 3] = 0
    return out


def extract_expression_crop(exp_rgba: np.ndarray, box: Box, pad: int = 10) -> Image.Image:
    """Crop an item from the keyed expression sheet tightly."""
    x0, y0, x1, y1 = box
    sub = exp_rgba[y0:y1, x0:x1]
    ys, xs = np.where(sub[:, :, 3] > 4)
    if len(xs) == 0:
        raise ValueError(f"Empty expression crop {box}")
    cx0 = max(0, int(xs.min()) - pad)
    cy0 = max(0, int(ys.min()) - pad)
    cx1 = min(sub.shape[1], int(xs.max()) + 1 + pad)
    cy1 = min(sub.shape[0], int(ys.max()) + 1 + pad)
    crop = bleed_colours(sub[cy0:cy1, cx0:cx1], 3)
    return Image.fromarray(crop, mode="RGBA")


def hair_bow_plate(exp_rgba: np.ndarray) -> np.ndarray:
    """The bow from the expression sheet, turned to match the drawing and placed on the master canvas."""
    bow = extract_expression_crop(exp_rgba, HAIR_BOW_SHEET_BOX).rotate(HAIR_BOW_ROTATION, resample=Image.BICUBIC, expand=True)
    x0, y0, x1, y1 = HAIR_BOW_AREA
    canvas = Image.new("RGBA", (MASTER_W, MASTER_H), (0, 0, 0, 0))
    canvas.alpha_composite(bow.resize((x1 - x0, y1 - y0), Image.LANCZOS), (x0, y0))
    return bleed_colours(np.array(canvas), 3)


# ---------------------------------------------------------------------------
# Masks and boxes
# ---------------------------------------------------------------------------

def beside_rows(mask: np.ndarray, margin: int) -> np.ndarray:
    """Pixels left or right of `mask`'s extent on their own row, by more than `margin`."""
    out = np.zeros_like(mask)
    xs = np.arange(mask.shape[1])
    for y in np.where(mask.any(axis=1))[0]:
        cols = np.where(mask[y])[0]
        out[y] = (xs < cols.min() - margin) | (xs > cols.max() + margin)
    return out


def boxes_mask(shape: Tuple[int, int], boxes: Iterable[Box]) -> np.ndarray:
    """Mask of the union of `boxes`."""
    mask = np.zeros(shape, bool)
    for x0, y0, x1, y1 in boxes:
        mask[y0:y1, x0:x1] = True
    return mask


def tight_box(rgba: np.ndarray, pad: int, name: str) -> Box:
    """Box around the visible pixels of full-canvas layer `name`, padded and kept on the canvas."""
    ys, xs = np.where(rgba[:, :, 3] > 4)
    if len(xs) == 0:
        raise ValueError(f"Layer {name} has no visible pixels")
    h, w = rgba.shape[:2]
    return (max(0, int(xs.min()) - pad), max(0, int(ys.min()) - pad),
            min(w, int(xs.max()) + 1 + pad), min(h, int(ys.max()) + 1 + pad))


def crop_box(rgba: np.ndarray, box: Box) -> np.ndarray:
    return rgba[box[1]:box[3], box[0]:box[2]]


# ---------------------------------------------------------------------------
# Pipeline steps
# ---------------------------------------------------------------------------

def load_rgb(name: str) -> np.ndarray:
    return np.array(Image.open(RAW_DIR / name).convert("RGB"))


def key_and_register_plates(master_rgba: np.ndarray) -> Dict[str, np.ndarray]:
    """Every plate in PLATES keyed and aligned to the master, by plate name."""
    registered = {}
    for spec in PLATES:
        keyed = key_slate_background(load_rgb(spec.file), low_thresh=18.0, high_thresh=52.0,
                                     allow_interior_holes=spec.interior_holes)
        registered[spec.name] = auto_register_plate(keyed, master_rgba, spec)
    return registered


def build_body_plates(master_rgba: np.ndarray, registered: Dict[str, np.ndarray], exp_rgba: np.ndarray) -> List[PlateLayer]:
    """One full-canvas plate per body layer, split from the registered plates."""
    legs, arms = registered["legs"], registered["arms"]
    head_plate, neck_plate = split_head_and_neck(remove_human_ears_from_bald_head(registered["bald_head"]), HEAD_NECK_SPLIT_Y)
    scarf_wrap, scarf_tail = split_scarf_wrap_and_tail(registered["scarf"])
    ear_left, ear_right = extract_fox_ears(master_rgba, registered["front_hair"])
    front_bangs, side_lock_left, side_lock_right = split_front_bangs_and_sidelocks(registered["front_hair"])
    plate_rgba = {
        "back_hair": registered["back_hair"],
        "leg_left": split_at_centre(legs, keep="right"),
        "leg_right": split_at_centre(legs, keep="left"),
        "arm_left": split_at_centre(arms, keep="right"),
        "arm_right": split_at_centre(arms, keep="left"),
        "skirt": registered["skirt"],
        "torso": registered["torso"],
        "neck": neck_plate,
        "scarf_tail": scarf_tail,
        "scarf_wrap": scarf_wrap,
        "ear_left": ear_left,
        "ear_right": ear_right,
        "head_base": head_plate,
        "side_lock_left": side_lock_left,
        "side_lock_right": side_lock_right,
        "front_bangs": front_bangs,
        "hair_bow": hair_bow_plate(exp_rgba),
    }
    return [PlateLayer(spec.id, spec.z, plate_rgba[spec.id]) for spec in BODY_LAYERS]


def cut_body_layers(master_rgba: np.ndarray, plates: List[PlateLayer]) -> Tuple[Dict[str, np.ndarray], Dict[str, np.ndarray]]:
    """Project the master onto the plates: (id -> RGBA canvas, id -> mask where that layer shows)."""
    master_f = master_rgba[:, :, :3].astype(np.float32)
    labels, solid = owner_map(plates, master_rgba[:, :, 3].astype(np.float32) / 255.0)
    # The lash lines and mouth stay on the face; strands may run up to them.
    dark_lines = dilate(luminance(master_f) < DARK_LINE_LUM, 2)
    keep = boxes_mask(labels.shape, [MOUTH_AREA]) | (boxes_mask(labels.shape, EYE_AREAS.values()) & dark_lines)
    labels = hand_over_strands(labels, master_f, plates, "head_base", ["front_bangs", "side_lock_left", "side_lock_right"], keep)
    return project_master(master_rgba, plates, labels, solid)


def lift_face_features(
    master_rgba: np.ndarray, head_base: np.ndarray, face: np.ndarray
) -> Tuple[np.ndarray, Dict[str, Tuple[np.ndarray, Box]]]:
    """
    Lift the eyes, mouth and blush off the face (`face`: where head_base shows) and
    fill in the skin under them. Returns the finished head_base canvas (a new array)
    and, per face layer id drawn in the master, its RGBA crop and box.
    """
    master_f = master_rgba[:, :, :3].astype(np.float32)
    # First pass: skin under the whole feature boxes, to see what is drawn on top of it.
    rough_area = boxes_mask(face.shape, [*EYE_AREAS.values(), MOUTH_AREA, *BLUSH_AREAS])
    rough_skin = clean_skin(master_f, face, rough_area)

    eyes = {side: decompose_eye(master_f, rough_skin, face, area) for side, area in EYE_AREAS.items()}
    mouth_region = boxes_mask(face.shape, [MOUTH_AREA]) & face
    blush_region = boxes_mask(face.shape, BLUSH_AREAS) & face

    # Second pass: fill skin only under what the feature layers take, so hair strands
    # and shading elsewhere in the boxes stay on the face, then lift the mouth and
    # blush against that same skin so the stack adds back up to the drawing.
    rough_mouth = lift_feature(master_f, rough_skin, mouth_region)
    taken = blush_region | dilate(rough_mouth[:, :, 3] > 4, 1)
    for eye in eyes.values():
        taken |= eye.drawn
    skin = clean_skin(master_f, face, taken)
    mouth = lift_feature(master_f, skin, mouth_region)
    blush = lift_feature(master_f, skin, blush_region, floor=0.03)
    # The blush layer is shown at the neutral expression's strength, so store it
    # stronger by that factor: neutral then matches the drawing exactly.
    blush[:, :, 3] = np.clip(blush[:, :, 3].astype(np.float32) / NEUTRAL_BLUSH, 0, 255).astype(np.uint8)

    head = head_base.copy()
    fill = taken & face
    head[fill, :3] = np.round(skin[fill]).astype(np.uint8)
    # Under the hair, away from the face, the head is hair-coloured: a turn that
    # slides the bangs a little shows forehead, never a bald scalp.
    # Beside the face (from eye level down) the head's sides are hair-coloured too.
    sides = beside_rows(face, 2)
    sides[: min(area[1] for area in EYE_AREAS.values())] = False
    scalp = (head[:, :, 3] > 0) & (~dilate(face, SCALP_MARGIN) | sides)
    hair_tone = gaussian_blur(master_f, 3.0)
    head[scalp, :3] = np.round(hair_tone[scalp]).astype(np.uint8)

    parts: Dict[str, Tuple[np.ndarray, Box]] = {}
    for layer_id, canvas in (("blush", blush), ("mouth_neutral", mouth)):
        box = tight_box(canvas, FEATURE_PAD, layer_id)
        parts[layer_id] = (crop_box(canvas, box), box)
    for side, eye in eyes.items():
        parts[f"eye_sclera_{side}"] = (eye.sclera, eye.box)
        parts[f"iris_{side}"] = (eye.iris, eye.box)
        parts[f"catchlight_{side}"] = (eye.catchlight, eye.box)
        parts[f"eyelash_open_{side}"] = (eye.lash, eye.box)
    return head, parts


def save_texture(crop: np.ndarray, path: Path, scale: int, smooth_edges: bool) -> None:
    """Save a layer texture at `scale` times master resolution."""
    big = upscale_rgba(bleed_colours(crop, 3), scale, smooth_edges)
    Image.fromarray(bleed_colours(big, 3), mode="RGBA").save(path)


def layer_entry(layer_id: str, filename: str, bbox: Box, z: float, pivot: Tuple[float, float],
                grid: Tuple[int, int], clip_mask: Optional[str] = None) -> Dict:
    """One layer of character.json."""
    entry = {
        "id": layer_id,
        "role": role_for(layer_id),
        "file": f"layers/{filename}",  # relative to the character folder
        "bbox": [int(v) for v in bbox],  # [x0, y0, x1, y1] in master pixels
        "z": z,
        "pivot": [round(pivot[0], 4), round(pivot[1], 4)],  # normalized inside bbox, top-left origin
        "grid": [grid[0], grid[1]],
    }
    if clip_mask:
        entry["clipMask"] = clip_mask
    return entry


def save_layers_and_manifest(
    projected: Dict[str, np.ndarray], face_parts: Dict[str, Tuple[np.ndarray, Box]], exp_rgba: np.ndarray
) -> List[Dict]:
    """Write every layer texture and character.json; returns the manifest's layer entries."""
    layers_meta: List[Dict] = []
    for spec in BODY_LAYERS:
        canvas = projected[spec.id]
        box = tight_box(canvas, BODY_PAD, spec.id)
        save_texture(crop_box(canvas, box), OUT_CHAR_DIR / spec.file, BODY_TEXTURE_SCALE, smooth_edges=True)
        layers_meta.append(layer_entry(spec.id, spec.file, box, spec.z, spec.pivot, spec.grid))

    for spec in FACE_LAYERS:
        if spec.sheet_box is None:
            crop, box = face_parts[spec.id]
            save_texture(crop, OUT_CHAR_DIR / spec.file, FEATURE_TEXTURE_SCALE, smooth_edges=False)
        else:
            # A sheet part keeps its master box's width and centre; the height follows
            # the part's own proportions, so it is not stretched.
            sheet_crop = extract_expression_crop(exp_rgba, spec.sheet_box)
            sheet_crop.save(OUT_CHAR_DIR / spec.file)
            x0, y0, x1, y1 = spec.master_box
            height = max(1, round((x1 - x0) * sheet_crop.height / sheet_crop.width))
            top = round((y0 + y1 - height) / 2)
            box = (x0, top, x1, top + height)
        layers_meta.append(layer_entry(spec.id, spec.file, box, spec.z, FACE_PIVOT, FACE_GRID, spec.clip_mask))
    print(f"Total character layers exported: {len(layers_meta)}")

    manifest = {
        "version": 2,
        "name": "Koharu",
        "template": "anime_humanoid",
        "worldHeight": 1.84,
        "masterWidth": MASTER_W,
        "masterHeight": MASTER_H,
        "headPivot": list(HEAD_PIVOT),
        "layers": layers_meta,
    }
    manifest_path = CHAR_DIR / "character.json"
    manifest_path.write_text(json.dumps(manifest, indent=1))
    print(f"Wrote manifest to {manifest_path}")
    return layers_meta


# ---------------------------------------------------------------------------
# QA sheets
# ---------------------------------------------------------------------------

# Face closeup shown at 200% in the face comparison.
QA_FACE_BOX: Box = (310, 75, 555, 345)


def neutral_composite(layers_meta: List[Dict]) -> np.ndarray:
    """
    The saved layers stacked at rest with the neutral expression, the way the rig
    draws them: sheet-only parts hidden, clip masks applied and the blush at its
    neutral strength.
    """
    hidden = {spec.id for spec in FACE_LAYERS if spec.sheet_box is not None}
    placed: Dict[str, np.ndarray] = {}
    comp = Image.new("RGBA", (MASTER_W, MASTER_H), (0, 0, 0, 0))
    for layer in sorted(layers_meta, key=lambda l: l["z"]):
        if layer["id"] in hidden:
            continue
        x0, y0, x1, y1 = layer["bbox"]
        im = Image.open(CHAR_DIR / layer["file"]).convert("RGBA").resize((x1 - x0, y1 - y0), Image.LANCZOS)
        canvas = Image.new("RGBA", (MASTER_W, MASTER_H), (0, 0, 0, 0))
        canvas.paste(im, (x0, y0))
        rgba = np.array(canvas)
        alpha = rgba[:, :, 3].astype(np.float32)
        if "clipMask" in layer:
            alpha *= placed[layer["clipMask"]][:, :, 3] / 255.0
        if layer["id"] == "blush":
            alpha *= NEUTRAL_BLUSH
        rgba[:, :, 3] = np.round(alpha).astype(np.uint8)
        placed[layer["id"]] = rgba
        comp.alpha_composite(Image.fromarray(rgba, mode="RGBA"))
    return np.array(comp)


def side_by_side(left: Image.Image, right: Image.Image, titles: Tuple[str, str], gap: int) -> Image.Image:
    """Two images next to each other on a dark strip, each titled above."""
    out = Image.new("RGB", (left.width + gap + right.width, max(left.height, right.height) + 36), (18, 20, 26))
    out.paste(left, (0, 36))
    out.paste(right, (left.width + gap, 36))
    draw = ImageDraw.Draw(out)
    draw.text((16, 10), titles[0], fill=(240, 244, 255))
    draw.text((left.width + gap + 16, 10), titles[1], fill=(140, 255, 190))
    return out


def write_qa_sheets(master_rgba: np.ndarray, layers_meta: List[Dict]) -> None:
    """A contact sheet of every layer, and the master next to the reconstructed stack (full and face)."""
    items = [(Path(l["file"]).stem, Image.open(CHAR_DIR / l["file"]).convert("RGBA")) for l in layers_meta]
    contact_sheet(items, cols=6, cell=(220, 240)).save(QA_DIR / "qa_character_sprites_checkerboard.png")

    chk = make_checkerboard(MASTER_W, MASTER_H, tile=20)
    master_vis = alpha_composite_on_rgb(master_rgba, chk)
    rig_vis = alpha_composite_on_rgb(neutral_composite(layers_meta), chk)
    rig_title = f"RECONSTRUCTED {len(layers_meta)}-LAYER RIG"

    fx0, fy0, fx1, fy1 = QA_FACE_BOX
    zoom = ((fx1 - fx0) * 2, (fy1 - fy0) * 2)
    face_master = Image.fromarray(master_vis[fy0:fy1, fx0:fx1]).resize(zoom, Image.LANCZOS)
    face_rig = Image.fromarray(rig_vis[fy0:fy1, fx0:fx1]).resize(zoom, Image.LANCZOS)
    side_by_side(face_master, face_rig, ("MASTER FACE (200%)", f"{rig_title} FACE (200%)"), gap=12).save(
        QA_DIR / "qa_face_comparison.png")
    side_by_side(Image.fromarray(master_vis), Image.fromarray(rig_vis), ("MASTER CHARACTER (keyed)", rig_title), gap=16).save(
        QA_DIR / "qa_full_comparison.png")
    print("Saved QA images in", QA_DIR)


def main() -> None:
    OUT_CHAR_DIR.mkdir(parents=True, exist_ok=True)
    QA_DIR.mkdir(parents=True, exist_ok=True)

    print("=== Step 1: Keying the master and registering the plates ===")
    master_rgba = key_slate_background(load_rgb("master_character.png"), low_thresh=14.0, high_thresh=34.0)
    Image.fromarray(master_rgba, mode="RGBA").save(QA_DIR / "master_character_keyed.png")
    registered = key_and_register_plates(master_rgba)

    print("=== Step 2: Keying the expression sheet ===")
    exp_rgba = key_slate_background(load_rgb("plate_expressions.png"), low_thresh=16.0, high_thresh=48.0)

    print("=== Step 3: Plates for every body layer ===")
    plates = build_body_plates(master_rgba, registered, exp_rgba)

    print("=== Step 4: Cutting body layers from the master ===")
    projected, owned = cut_body_layers(master_rgba, plates)

    print("=== Step 5: Lifting face features off the skin ===")
    projected["head_base"], face_parts = lift_face_features(master_rgba, projected["head_base"], owned["head_base"])

    print("=== Step 6: Saving layers and manifest ===")
    layers_meta = save_layers_and_manifest(projected, face_parts, exp_rgba)

    print("=== Step 7: QA sheets ===")
    write_qa_sheets(master_rgba, layers_meta)


if __name__ == "__main__":
    main()
