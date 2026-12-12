#!/usr/bin/env python3
"""
Split master_background.png (1248x832) into six depth planes, from bg_01_sky to
bg_06_foreground_frame. Each plane is cut out with hand-set polygons refined by
colour tests; the back planes have what the front planes hide filled in, so
parallax reveals painted background rather than holes.

Writes the planes and scene.json to public/scenes/sakura_street/, and a QA contact
sheet to qa_output/.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from imaging import QA_DIR, ROOT, bleed_colours, contact_sheet, dilate, erode, luminance

RAW_BG = ROOT / "raw_plates" / "master_background.png"
SCENE_DIR = ROOT / "public" / "scenes" / "sakura_street"
OUT_BG_DIR = SCENE_DIR / "planes"


@dataclass(frozen=True)
class PlaneSpec:
    id: str
    label: str
    z: float
    sway: float
    grid: Tuple[int, int]
    sway_mask: Optional[str] = None


# Back to front. Drives the build order, scene.json and the QA sheet.
PLANES = [
    PlaneSpec("bg_01_sky", "Far Sky & Horizon", -5.0, 0.0, (16, 16)),
    PlaneSpec("bg_02_far_buildings", "Distant Hillside Town", -3.8, 0.0, (16, 16)),
    PlaneSpec("bg_03_mid_street", "Midground Cafe & Street", -2.4, 0.0, (20, 16)),
    PlaneSpec("bg_04_street_props", "Lamp, Chalkboard & Bench", -1.55, 0.08, (18, 16), "edges"),
    PlaneSpec("bg_05_tree_canopy", "Sakura Tree Canopy", -0.95, 0.55, (22, 16), "top"),
    PlaneSpec("bg_06_foreground_frame", "Foreground Blossoms", -0.45, 0.85, (16, 16), "edges"),
]

# Share of the horizontal scanline fill in inpaint_region (the rest is vertical).
HORIZONTAL_WEIGHT = 0.72


def blur_float(arr: np.ndarray, radius: float) -> np.ndarray:
    """Pillow Gaussian blur of a 0..1 float mask (quantised to 8 bits on the way)."""
    im = Image.fromarray(np.clip(arr * 255.0, 0, 255).astype(np.uint8), mode="L")
    return np.array(im.filter(ImageFilter.GaussianBlur(radius=radius))).astype(np.float32) / 255.0


def poly_mask(w: int, h: int, pts: List[Tuple[int, int]]) -> np.ndarray:
    im = Image.new("L", (w, h), 0)
    ImageDraw.Draw(im).polygon(pts, fill=255)
    return np.array(im) > 127


def inpaint_region(rgb: np.ndarray, hole_mask: np.ndarray) -> np.ndarray:
    """
    Fill `hole_mask` (grown by 2px) by scanline interpolation: each hole pixel is
    interpolated along its row and along its column from the nearest known pixels,
    the two are blended (rows weigh more, which keeps brick courses, awning stripes
    and cobblestone rows straight), mixed with a blurred copy to hide streaks, and
    feathered into the surroundings.
    """
    h, w, _ = rgb.shape
    mask = dilate(hole_mask, 2)
    out = rgb.astype(np.float32).copy()
    if not np.any(mask):
        return rgb.copy()

    horiz = out.copy()
    for y in range(h):
        row_m = mask[y]
        if not np.any(row_m):
            continue
        valid_x = np.where(~row_m)[0]
        if len(valid_x) == 0:
            continue
        bad_x = np.where(row_m)[0]
        for c in range(3):
            horiz[y, bad_x, c] = np.interp(bad_x, valid_x, out[y, valid_x, c])

    vert = out.copy()
    for x in range(w):
        col_m = mask[:, x]
        if not np.any(col_m):
            continue
        valid_y = np.where(~col_m)[0]
        if len(valid_y) == 0:
            continue
        bad_y = np.where(col_m)[0]
        for c in range(3):
            vert[bad_y, x, c] = np.interp(bad_y, valid_y, out[valid_y, x, c])

    filled = horiz * HORIZONTAL_WEIGHT + vert * (1.0 - HORIZONTAL_WEIGHT)
    filled_pil = Image.fromarray(np.clip(filled, 0, 255).astype(np.uint8), mode="RGB")
    smooth = np.array(filled_pil.filter(ImageFilter.GaussianBlur(radius=3.5))).astype(np.float32)

    m_soft = blur_float(mask.astype(np.float32), radius=2.0)[:, :, None]
    result = out * (1.0 - m_soft) + (filled * 0.45 + smooth * 0.55) * m_soft
    return np.clip(result, 0, 255).astype(np.uint8)


def with_alpha(rgb: np.ndarray, alpha: np.ndarray) -> np.ndarray:
    """RGBA from uint8 RGB and a 0..1 alpha, colours bled into the clear areas."""
    return bleed_colours(np.dstack([rgb, np.clip(alpha * 255.0, 0, 255).astype(np.uint8)]), 3)


# ---------------------------------------------------------------------------
# Depth regions: polygons in master_background.png pixel coordinates
# ---------------------------------------------------------------------------

@dataclass
class Regions:
    sky_valley: np.ndarray  # sky and far hills: everything behind the rooflines
    far_town: np.ndarray  # distant hillside town and far street bend
    blue_sky: np.ndarray
    fg_frame: np.ndarray  # close-up blossoms in two corners
    tree_canopy: np.ndarray  # overhanging blossom boughs
    street_props: np.ndarray  # lamp post, chalkboard, flower pots, bench


def find_regions(bg_rgb: np.ndarray) -> Regions:
    H, W, _ = bg_rgb.shape
    rgb_f = bg_rgb.astype(np.float32)
    r, g, b = rgb_f[:, :, 0], rgb_f[:, :, 1], rgb_f[:, :, 2]
    lum = luminance(rgb_f)

    # Sky and far-hills valley, tracing the rooflines on the left and right.
    sky_valley = poly_mask(W, H, [
        (0, 0),
        (1068, 0),
        (920, 146),
        (912, 165),
        (885, 165),
        (830, 224),
        (772, 224),
        (745, 360),
        (718, 395),
        (685, 392),
        (612, 410),
        (560, 412),
        (518, 365),
        (465, 330),
        (445, 258),
        (360, 260),
        (352, 212),
        (312, 212),
        (256, 206),
        (215, 162),
        (0, 80),
    ])

    # Distant hillside town and far street valley.
    far_town = poly_mask(W, H, [
        (462, 340),
        (540, 355),
        (630, 345),
        (725, 342),
        (775, 360),
        (770, 580),
        (705, 618),
        (555, 618),
        (478, 595),
    ])

    # Foreground frame: close-up blossom clusters in the bottom-left (x=0..268,
    # y=680..832) and top-right (x=1090..1248, y=0..125) corners. Colour tests keep
    # petals and leaves and drop the grey curb stones.
    fg_bl_zone = poly_mask(W, H, [
        (0, 680), (65, 688), (112, 706), (170, 718), (220, 754), (268, 782), (242, 832), (0, 832)
    ])
    is_sakura_petal = (r > 188) & (g > 135) & (b > 125) & ((r - b) > 10) & ((r - g) > 10)
    is_sakura_center = (r > 145) & (g < 145) & ((r - b) > 22) & ((r - g) > 24)
    is_sakura_leaf = (g > 85) & (r > 82) & ((g - b) > 24)
    is_blossom = is_sakura_petal | is_sakura_center | is_sakura_leaf
    fg_bl_mask = erode(dilate(fg_bl_zone & is_blossom, 3), 2)

    fg_tr_zone = poly_mask(W, H, [
        (1090, 0), (1248, 0), (1248, 125), (1182, 110), (1130, 84), (1092, 42)
    ])
    fg_tr_mask = erode(dilate(fg_tr_zone & is_blossom, 2), 1)
    fg_frame = fg_bl_mask | fg_tr_mask

    # Tree canopy, upper left (x=0..545, y=0..250): against the sky everything that
    # is not sky or cloud; against the walls only pink blossom, dark branches and leaves.
    canopy_l_zone = poly_mask(W, H, [
        (0, 0), (545, 0), (538, 92), (435, 148), (342, 196), (262, 224), (165, 220), (80, 250), (0, 245)
    ])
    is_blue_sky = (b > r + 10) & (b > 155)
    is_bright_cloud = (lum > 218) & (np.abs(r - b) < 28) & (g > 205)
    canopy_l_sky = canopy_l_zone & sky_valley & (~is_blue_sky) & (~is_bright_cloud)
    is_dark_branch = (lum < 84) & (r < 105) & (g < 80) & (b < 72) & poly_mask(W, H, [(0, 0), (245, 0), (190, 118), (45, 195), (0, 210)])
    # Pink-white petals only, not the orange-tan brick or grey stone.
    is_bright_pink = (r > 212) & (g > 165) & (b > 156) & ((r - g) > 10)
    canopy_l_wall = canopy_l_zone & (~sky_valley) & (is_bright_pink | is_dark_branch | is_sakura_leaf)
    canopy_l_mask = erode(dilate(canopy_l_sky | canopy_l_wall, 2), 1)

    # Tree canopy, upper right: the same tests, minus the foreground corner.
    canopy_r_zone = poly_mask(W, H, [
        (905, 0), (1248, 0), (1248, 170), (1185, 162), (1110, 128), (1035, 96), (945, 82), (905, 42)
    ])
    canopy_r_mask = canopy_r_zone & (~fg_tr_mask) & (
        (sky_valley & (~is_blue_sky) & (~is_bright_cloud))
        | ((~sky_valley) & (is_bright_pink | is_sakura_leaf))
    )
    canopy_r_mask = erode(dilate(canopy_r_mask, 2), 1)
    tree_canopy = canopy_l_mask | canopy_r_mask

    # Street props. Left lamp post with hanging flower baskets (x=238..374, y=286..740):
    # dark iron, the lit lantern and the baskets, not the cream wall behind the arms.
    lamp_pole_zone = poly_mask(W, H, [
        (285, 286), (324, 286), (332, 372), (318, 396), (316, 675), (328, 728),
        (322, 740), (284, 740), (278, 728), (291, 675), (291, 396), (278, 372)
    ])
    lamp_arms_zone = poly_mask(W, H, [
        (240, 384), (370, 384), (374, 466), (238, 466)
    ])
    is_iron = (lum < 105) & (np.abs(r - b) < 35)
    is_lantern_glow = (r > 195) & (g > 155) & (b > 75) & poly_mask(W, H, [(286, 318), (322, 318), (319, 365), (289, 365)])
    is_cream_wall = (lum > 155) & (r > 160) & (g > 152) & (b > 130) & (np.abs(r - b) < 42)
    is_basket = lamp_arms_zone & (~is_cream_wall) & (
        (lum < 128)
        | ((g > r - 8) & (g > b + 16))
        | ((r > 165) & (g < 148) & (b < 138))
    )
    lamp_mask = (lamp_pole_zone & (is_iron | is_lantern_glow)) | is_basket
    lamp_mask = erode(dilate(lamp_mask, 2), 1)

    # Chalkboard A-frame on the right (x=826..908, y=597..712).
    chalk_zone = poly_mask(W, H, [
        (835, 597), (894, 597), (908, 706), (896, 710), (888, 690),
        (855, 690), (855, 712), (845, 712), (840, 692), (826, 702)
    ])
    is_cobble_bright = (r > 165) & (g > 142) & (b > 112) & (lum > 148)
    chalk_mask = erode(dilate(chalk_zone & (~is_cobble_bright), 2), 1)

    # Terracotta flower pots next to the chalkboard (x=896..1006, y=594..705).
    pots_zone = poly_mask(W, H, [
        (896, 610), (945, 594), (998, 624), (1006, 668), (995, 704), (956, 705), (946, 696), (912, 697), (896, 650)
    ])
    pots_mask = pots_zone & (~is_cobble_bright)

    # Wooden bench and the corner flower pot (x=1064..1248, y=624..818), minus the
    # street seen between its slats.
    bench_zone = poly_mask(W, H, [
        (1118, 624), (1248, 646), (1248, 818), (1186, 810), (1168, 782),
        (1124, 742), (1076, 742), (1064, 690), (1096, 676)
    ])
    is_bench_gap = (lum > 152) & (r > 158) & (g > 138) & (b > 108) & poly_mask(W, H, [(1080, 710), (1215, 730), (1210, 812), (1078, 750)])
    bench_mask = erode(dilate(bench_zone & (~is_bench_gap), 2), 1)

    street_props = lamp_mask | chalk_mask | pots_mask | bench_mask
    return Regions(sky_valley, far_town, is_blue_sky, fg_frame, tree_canopy, street_props)


# ---------------------------------------------------------------------------
# Planes
# ---------------------------------------------------------------------------

def sky_plane(bg_rgb: np.ndarray, regions: Regions) -> np.ndarray:
    """
    Opaque sky: each row's visible sky stretched across the row, fading into a plain
    blue-to-haze gradient away from the visible part. Rows with too little sky
    (below the rooflines) take the gradient alone.
    """
    H, W, _ = bg_rgb.shape
    rgb_f = bg_rgb.astype(np.float32)
    r, b = rgb_f[:, :, 0], rgb_f[:, :, 2]
    is_roof_or_wall = (luminance(rgb_f) < 175) & ((r - b) > 22)
    sky_valid = regions.sky_valley & (~regions.tree_canopy) & (~regions.fg_frame) & (~is_roof_or_wall)

    sky_out = bg_rgb.astype(np.float32).copy()
    sky_grad = np.zeros((H, 3), dtype=np.float32)
    for y in range(H):
        t = min(1.0, y / 410.0)
        sky_grad[y] = np.array([98, 152, 212]) * (1 - t) + np.array([245, 218, 180]) * t
    for y in range(H):
        vx = np.where(sky_valid[y])[0]
        if len(vx) >= 32:
            row_interp = np.zeros((W, 3), dtype=np.float32)
            for c in range(3):
                row_interp[:, c] = np.interp(np.arange(W), vx, bg_rgb[y, vx, c])
            dist_out = np.maximum(0.0, np.maximum(vx[0] - np.arange(W), np.arange(W) - vx[-1]))
            fade = np.clip(dist_out / 140.0, 0.0, 0.85)[:, None]
            sky_out[y] = row_interp * (1.0 - fade) + sky_grad[y] * fade
        else:
            sky_out[y] = sky_grad[y]
    # Soften the filled-in parts.
    sky_blur = np.array(Image.fromarray(np.clip(sky_out, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(radius=9.0))).astype(np.float32)
    sky_m = blur_float((~sky_valid).astype(np.float32), radius=5.0)[:, :, None]
    sky_final = np.clip(sky_out * (1.0 - sky_m * 0.85) + sky_blur * (sky_m * 0.85), 0, 255).astype(np.uint8)
    return np.dstack([sky_final, np.full((H, W), 255, dtype=np.uint8)])


def far_buildings_plane(bg_rgb: np.ndarray, regions: Regions) -> np.ndarray:
    """
    The distant town and far street bend, extended 36px behind the midground's edges
    (inpainted) so panning reveals more town, but not up into the sky.
    """
    H, W, _ = bg_rgb.shape
    yy, xx = np.mgrid[0:H, 0:W]
    far_tight = regions.far_town & (~(regions.blue_sky & (yy < 395)))
    far_padded = dilate(far_tight, 36) & (yy >= 342)
    far_rgb = inpaint_region(bg_rgb, ~far_tight)
    return with_alpha(far_rgb, blur_float(far_padded.astype(np.float32), radius=2.0))


def mid_street_plane(bg_rgb: np.ndarray, regions: Regions) -> np.ndarray:
    """
    Midground buildings and the street, with the sky and far valley cut out and the
    surfaces behind props, canopy and foreground blossoms inpainted.
    """
    H, W, _ = bg_rgb.shape
    yy, xx = np.mgrid[0:H, 0:W]
    far_cutout = regions.sky_valley | poly_mask(W, H, [
        (510, 365), (750, 360), (748, 560), (685, 578), (578, 578), (518, 565)
    ])
    mid_solid = ~far_cutout
    occluders = (regions.street_props | regions.tree_canopy | regions.fg_frame) & mid_solid
    mid_inpainted = inpaint_region(bg_rgb, occluders)
    # Soft (1.2px blur) edge along the roofline cutout.
    mid_alpha = blur_float(mid_solid.astype(np.float32), radius=1.2)
    # Where the far street meets the midground road (x=505..755, y=545..600) the
    # midground fades in from y=552 to y=590, so the two roads blend.
    road_blend = (yy >= 545) & (yy <= 600) & (xx >= 505) & (xx <= 755)
    if np.any(road_blend):
        t = np.clip((yy[road_blend] - 552.0) / 38.0, 0.0, 1.0)
        mid_alpha[road_blend] = np.maximum(mid_alpha[road_blend], t)
    return with_alpha(mid_inpainted, mid_alpha)


def cutout_plane(bg_rgb: np.ndarray, mask: np.ndarray, radius: float) -> np.ndarray:
    """The background itself, shown only inside `mask` (edges softened by `radius`)."""
    return with_alpha(bg_rgb, blur_float(mask.astype(np.float32), radius=radius))


def plane_entry(plane: PlaneSpec) -> Dict:
    """One plane of scene.json."""
    entry = {"id": plane.id, "label": plane.label, "file": f"planes/{plane.id}.png", "z": plane.z, "sway": plane.sway}
    if plane.sway_mask:
        entry["swayMask"] = plane.sway_mask
    entry["grid"] = list(plane.grid)
    return entry


def main() -> None:
    OUT_BG_DIR.mkdir(parents=True, exist_ok=True)
    QA_DIR.mkdir(parents=True, exist_ok=True)

    bg_rgb = np.array(Image.open(RAW_BG).convert("RGB"))
    H, W, _ = bg_rgb.shape
    regions = find_regions(bg_rgb)

    builders = {
        "bg_01_sky": lambda: sky_plane(bg_rgb, regions),
        "bg_02_far_buildings": lambda: far_buildings_plane(bg_rgb, regions),
        "bg_03_mid_street": lambda: mid_street_plane(bg_rgb, regions),
        "bg_04_street_props": lambda: cutout_plane(bg_rgb, regions.street_props, 0.8),
        "bg_05_tree_canopy": lambda: cutout_plane(bg_rgb, regions.tree_canopy, 1.0),
        "bg_06_foreground_frame": lambda: cutout_plane(bg_rgb, regions.fg_frame, 1.0),
    }
    images: Dict[str, np.ndarray] = {}
    for plane in PLANES:
        print(f"Building {plane.id} (z = {plane.z}m)...")
        images[plane.id] = builders[plane.id]()
        Image.fromarray(images[plane.id], mode="RGBA").save(OUT_BG_DIR / f"{plane.id}.png")

    manifest = {
        "version": 2,
        "name": "Sakura Street",
        "width": W,
        "height": H,
        "refZ": -2.4,
        "groundOffsetY": -0.02,
        "particles": {"kind": "petals", "count": 26, "colors": ["#ffdce6", "#ffbfd3", "#ffbfd3"]},
        "planes": [plane_entry(plane) for plane in PLANES],
    }
    (SCENE_DIR / "scene.json").write_text(json.dumps(manifest, indent=1))

    items = [(f"{plane.id} (z={plane.z}m)", Image.fromarray(images[plane.id], mode="RGBA")) for plane in PLANES]
    contact_sheet(items, cols=3, cell=(420, 310)).save(QA_DIR / "qa_background_planes_checkerboard.png")
    print(f"Saved {len(PLANES)} background planes and the QA contact sheet.")


if __name__ == "__main__":
    main()
