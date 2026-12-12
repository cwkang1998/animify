"""Koharu's committed layer textures carry none of the master drawing's backdrop.

    python3 -m unittest discover -s scripts
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from extract_and_register_character import CHAR_DIR, MASTER_H, MASTER_W, boxes_mask, estimate_bg_color, load_rgb

# Master-pixel boxes where the long hair encloses the slate backdrop against the
# shoulders and upper arms (left and right of the body).
HAIR_GAP_BOXES = [(285, 300, 345, 570), (515, 300, 580, 570)]
# A texture pixel at least this opaque, this close to the backdrop colour (RGB
# distance) and no warmer than it (blue >= red) is backdrop.
OPAQUE = 250
BACKDROP_DISTANCE = 20.0
# Texture pixels tolerated per layer (about two master pixels at 2x), for edges the
# upscale blends toward the backdrop's tone.
TOLERATED = 8


def master_coords(texture_shape, bbox):
    """Master pixel (x, y) under the centre of every texture pixel of a layer placed at `bbox`."""
    x0, y0, x1, y1 = bbox
    ty, tx = np.mgrid[0:texture_shape[0], 0:texture_shape[1]]
    mx = np.floor(x0 + (tx + 0.5) * (x1 - x0) / texture_shape[1]).astype(int)
    my = np.floor(y0 + (ty + 0.5) * (y1 - y0) / texture_shape[0]).astype(int)
    return mx, my


class KoharuBackdropTest(unittest.TestCase):
    def test_no_layer_shows_backdrop_between_hair_and_arms(self):
        backdrop = estimate_bg_color(load_rgb("master_character.png"))
        gaps = boxes_mask((MASTER_H, MASTER_W), HAIR_GAP_BOXES)
        layers = json.loads((CHAR_DIR / "character.json").read_text())["layers"]
        found = {}
        for layer in layers:
            rgba = np.asarray(Image.open(CHAR_DIR / layer["file"]).convert("RGBA"))
            mx, my = master_coords(rgba.shape, layer["bbox"])
            on_canvas = (mx >= 0) & (mx < MASTER_W) & (my >= 0) & (my < MASTER_H)
            in_gap = np.zeros(on_canvas.shape, bool)
            in_gap[on_canvas] = gaps[my[on_canvas], mx[on_canvas]]
            rgb = rgba[:, :, :3].astype(np.float32)
            near = np.linalg.norm(rgb - backdrop, axis=-1) < BACKDROP_DISTANCE
            count = int((in_gap & (rgba[:, :, 3] >= OPAQUE) & near & (rgb[:, :, 2] >= rgb[:, :, 0])).sum())
            if count > TOLERATED:
                found[Path(layer["file"]).name] = count
        self.assertEqual(found, {}, f"opaque backdrop-coloured texture pixels per layer (backdrop {backdrop})")


if __name__ == "__main__":
    unittest.main()
