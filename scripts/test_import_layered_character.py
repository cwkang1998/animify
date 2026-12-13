"""Behaviour of import_layered_character.py, driven through its command line.

    python3 -m unittest discover -s scripts
"""

from __future__ import annotations

import contextlib
import io
import json
import shutil
import struct
import sys
import tempfile
import unittest
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Dict, List, Optional, Tuple
from unittest import mock

import jsonschema
import numpy as np
from PIL import Image

import import_layered_character as importer

REPO = Path(__file__).resolve().parent.parent
TEMPLATE = REPO / "public" / "rig_templates" / "anime_humanoid.json"
SCHEMA = REPO / "public" / "schemas" / "character.schema.json"

# The manifest layout the importer promises.
TRIM_MARGIN = 8
LAYER_PAD = 4
Z_RANGE = (-0.25, 0.25)

Box = Tuple[int, int, int, int]


# ---------------------------------------------------------------------------
# Running the importer
# ---------------------------------------------------------------------------

def make_root(tmp: Path) -> Path:
    """A stand-in repository root holding only the rig template."""
    root = tmp / "repo"
    (root / "public" / "rig_templates").mkdir(parents=True)
    shutil.copy(TEMPLATE, root / "public" / "rig_templates" / TEMPLATE.name)
    return root


def run_importer(root: Path, *args) -> str:
    """Run the command line with `args` against `root`; returns what it printed."""
    out = io.StringIO()
    with mock.patch.object(importer, "ROOT", root), \
            mock.patch.object(sys, "argv", ["import_layered_character.py", *map(str, args)]), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        code = importer.main()
    if code != 0:
        raise AssertionError(f"importer exited with {code}:\n{out.getvalue()}")
    return out.getvalue()


def character_dir(root: Path, char_id: str) -> Path:
    return root / "public" / "characters" / char_id


def load_manifest(root: Path, char_id: str) -> Dict:
    return json.loads((character_dir(root, char_id) / "character.json").read_text())


def bone(manifest: Dict, name: str) -> Dict:
    return next(b for b in manifest["skeleton"] if b["name"] == name)


def read_rgba(path: Path) -> np.ndarray:
    with Image.open(path) as im:
        return np.asarray(im.convert("RGBA"))


def save_rgba(path: Path, rgba: np.ndarray) -> None:
    Image.fromarray(rgba).save(path)


def crop_canvas(rgba: np.ndarray, box: Box) -> np.ndarray:
    """`rgba` inside `box`, transparent where the box leaves the canvas."""
    h, w = rgba.shape[:2]
    out = np.zeros((box[3] - box[1], box[2] - box[0], 4), np.uint8)
    x0, y0, x1, y1 = max(0, box[0]), max(0, box[1]), min(w, box[2]), min(h, box[3])
    if x1 > x0 and y1 > y0:
        out[y0 - box[1]:y1 - box[1], x0 - box[0]:x1 - box[0]] = rgba[y0:y1, x0:x1]
    return out


def shift(box: Box, dx: int, dy: int) -> Box:
    return box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy


def contains(outer, inner) -> bool:
    return outer[0] <= inner[0] and outer[1] <= inner[1] and outer[2] >= inner[2] and outer[3] >= inner[3]


# ---------------------------------------------------------------------------
# A minimal layered PSD writer (8-bit RGB, Adobe's PSD file format)
# ---------------------------------------------------------------------------

@dataclass
class PsdLayer:
    name: str
    rgba: np.ndarray = field(default_factory=lambda: np.zeros((0, 0, 4), np.uint8))
    left: int = 0
    top: int = 0
    opacity: int = 255
    hidden: bool = False
    unicode_name: Optional[str] = None  # written as a `luni` block
    section: int = 0  # `lsct` type: 1 open folder, 2 closed folder, 3 the divider closing a group

    @property
    def shown_name(self) -> str:
        return self.unicode_name or self.name


def pack_bits(row: bytes) -> bytes:
    """PackBits: repeats as (257 - n, byte), literal stretches as (n - 1, bytes...)."""
    out = bytearray()
    i, n = 0, len(row)
    while i < n:
        run = 1
        while i + run < n and run < 128 and row[i + run] == row[i]:
            run += 1
        if run > 1:
            out += bytes([257 - run, row[i]])
            i += run
            continue
        start = i
        while i < n and i - start < 128 and not (i + 1 < n and row[i + 1] == row[i]):
            i += 1
        out.append(i - start - 1)
        out += row[start:i]
    return bytes(out)


def encode_channel(plane: np.ndarray, compression: int) -> bytes:
    h = plane.shape[0]
    if compression == 0:
        body = plane.tobytes()
    elif compression == 1:
        rows = [pack_bits(plane[y].tobytes()) for y in range(h)]
        body = struct.pack(f">{h}H", *(len(r) for r in rows)) + b"".join(rows)
    elif compression == 2:
        body = zlib.compress(plane.tobytes())
    elif compression == 3:
        deltas = np.diff(plane, axis=1, prepend=np.zeros((h, 1), np.uint8))  # wraps mod 256
        body = zlib.compress(deltas.tobytes())
    else:
        raise ValueError(compression)
    return struct.pack(">H", compression) + body


def pascal_name(name: str) -> bytes:
    raw = name.encode("latin-1")
    data = bytes([len(raw)]) + raw
    return data + b"\0" * (-len(data) % 4)


def tagged_block(key: bytes, data: bytes) -> bytes:
    return b"8BIM" + key + struct.pack(">I", len(data)) + data


def write_psd(path: Path, width: int, height: int, layers: List[PsdLayer], compression: int = 0,
              depth: int = 8, mode: int = 3, negative_count: bool = False) -> None:
    """Layers bottom to top. Channels go transparency first (-1, 0, 1, 2), as Photoshop writes them.
    `negative_count` writes the layer count negated, as Photoshop does when the merged image has alpha."""
    out = bytearray(b"8BPS" + struct.pack(">H6xHIIHH", 1, 3, height, width, depth, mode))
    out += struct.pack(">I", 0)  # colour mode data
    out += struct.pack(">I", 0)  # image resources
    if layers:
        records, pixels = bytearray(), bytearray()
        for layer in layers:
            h, w = layer.rgba.shape[:2]
            chunks = [(cid, encode_channel(layer.rgba[:, :, plane], compression) if h and w
                       else struct.pack(">H", 0)) for cid, plane in ((-1, 3), (0, 0), (1, 1), (2, 2))]
            records += struct.pack(">iiiiH", layer.top, layer.left, layer.top + h, layer.left + w, len(chunks))
            for cid, chunk in chunks:
                records += struct.pack(">hI", cid, len(chunk))
            blocks = b""
            if layer.unicode_name:
                encoded = layer.unicode_name.encode("utf-16-be")
                blocks += tagged_block(b"luni", struct.pack(">I", len(encoded) // 2) + encoded)
            if layer.section:
                blocks += tagged_block(b"lsct", struct.pack(">I", layer.section))
            extra = struct.pack(">II", 0, 0) + pascal_name(layer.name) + blocks  # no mask, no blending ranges
            records += b"8BIMnorm" + struct.pack(">BBBxI", layer.opacity, 0, 0x02 if layer.hidden else 0, len(extra))
            records += extra
            for _, chunk in chunks:
                pixels += chunk
        info = struct.pack(">h", -len(layers) if negative_count else len(layers)) + records + pixels
        info += b"\0" * (len(info) % 2)
        section = struct.pack(">I", len(info)) + info + struct.pack(">I", 0)  # no global layer mask
        out += struct.pack(">I", len(section)) + section
    else:
        out += struct.pack(">I", 0)
    out += struct.pack(">H", 0) + bytes(3 * width * height)  # flat composite, raw
    path.write_bytes(bytes(out))


def psd_pixels(rng: np.random.Generator, h: int, w: int, alpha) -> np.ndarray:
    rgba = np.empty((h, w, 4), np.uint8)
    rgba[:, :, :3] = rng.integers(0, 256, 3, dtype=np.uint8)  # flat colour: PackBits repeats
    rgba[::3, :, :3] = rng.integers(0, 256, (len(range(0, h, 3)), w, 3), dtype=np.uint8)  # noise: literals
    rgba[:, :, 3] = alpha
    return rgba


PSD_W, PSD_H = 40, 32


def psd_fixture() -> Tuple[int, int, List[PsdLayer]]:
    rng = np.random.default_rng(11)
    hair_alpha = np.full((16, 164), 255, np.uint8)
    hair_alpha[10:] = 128
    hair_alpha[:4, -4:] = 0
    blush_alpha = np.array([255, 200, 150, 50], np.uint8)[np.arange(24) % 4]
    return PSD_W, PSD_H, [
        PsdLayer("back_hair", psd_pixels(rng, 16, 164, hair_alpha), left=-150, top=4),
        PsdLayer("</Layer group>", section=3),
        PsdLayer("Layer 2", psd_pixels(rng, 10, 20, 255), left=10, top=2, unicode_name="頭 head_base"),
        PsdLayer("eye_sclera_left", psd_pixels(rng, 4, 8, 255), left=16, top=14),
        PsdLayer("Face", section=1),
        PsdLayer("</Layer group>", section=3),
        PsdLayer("arm_left", psd_pixels(rng, 18, 16, 255), left=30, top=20),
        PsdLayer("Arms", psd_pixels(rng, 6, 6, 255), left=2, top=24, section=2),  # a folder record carrying pixels
        PsdLayer("mouth_open", psd_pixels(rng, 4, 8, 255), left=14, top=22, hidden=True),
        PsdLayer("sketch", psd_pixels(rng, 8, 8, 255), hidden=True),
        PsdLayer("blush", psd_pixels(rng, 6, 24, blush_alpha), left=8, top=16, opacity=102),
    ]


def on_canvas(layer: PsdLayer, width: int, height: int) -> np.ndarray:
    """What the layer shows on the document canvas, its opacity applied."""
    canvas = np.zeros((height, width, 4), np.uint8)
    h, w = layer.rgba.shape[:2]
    x0, y0 = max(0, layer.left), max(0, layer.top)
    x1, y1 = min(width, layer.left + w), min(height, layer.top + h)
    region = layer.rgba[y0 - layer.top:y1 - layer.top, x0 - layer.left:x1 - layer.left].copy()
    region[:, :, 3] = np.round(region[:, :, 3] * (layer.opacity / 255))
    canvas[y0:y1, x0:x1] = region
    return canvas


# ---------------------------------------------------------------------------
# A PNG folder, end to end
# ---------------------------------------------------------------------------

CANVAS_W, CANVAS_H = 120, 160

# File name, the layer id it should become, the rectangle it is drawn in (x0, y0, x1, y1).
PNG_ART = [
    ("01_back_hair.png", "back_hair", (30, 20, 90, 80)),
    ("2_head_base.png", "head_base", (35, 25, 85, 85)),
    ("10_eye_sclera_left.png", "eye_sclera_left", (45, 50, 57, 58)),
    ("11 Iris Left.png", "iris_left", (48, 51, 55, 58)),
    ("12_arm_left.png", "arm_left", (20, 90, 34, 155)),
    ("13_arm_left_bracelet.png", "arm_left_bracelet", (18, 120, 36, 126)),
    ("14_blush.png", "blush", (40, 62, 80, 68)),
    ("15_hat.png", "hat", (40, 10, 80, 22)),
]
RECTS = {layer_id: rect for _, layer_id, rect in PNG_ART}
BLUSH_ALPHA = np.array([66, 100, 200], np.uint8)
# anime_humanoid shows blush at the `blush` param's resting value, 0.55.
BLUSH_REST_OPACITY = 0.55


def rect_layer(rng: np.random.Generator, rect: Box, alpha=None, size=(CANVAS_W, CANVAS_H)) -> np.ndarray:
    x0, y0, x1, y1 = rect
    rgba = np.zeros((size[1], size[0], 4), np.uint8)
    rgba[y0:y1, x0:x1, :3] = rng.integers(0, 256, (y1 - y0, x1 - x0, 3), dtype=np.uint8)
    rgba[y0:y1, x0:x1, 3] = rng.choice(np.array([64, 160, 255], np.uint8), (y1 - y0, x1 - x0)) if alpha is None else alpha
    return rgba


class PngFolderImportTest(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        tmp = Path(cls._tmp.name)
        cls.root = make_root(tmp)
        art_dir = tmp / "art"
        art_dir.mkdir()
        rng = np.random.default_rng(1)
        cls.source: Dict[str, np.ndarray] = {}  # expected layer id -> full-canvas RGBA
        for file, layer_id, rect in reversed(PNG_ART):
            alpha = BLUSH_ALPHA[np.arange(rect[2] - rect[0]) % 3] if layer_id == "blush" else None
            cls.source[layer_id] = rect_layer(rng, rect, alpha)
            save_rgba(art_dir / file, cls.source[layer_id])

        rects = list(RECTS.values())
        cls.trim = (max(0, min(r[0] for r in rects) - TRIM_MARGIN), max(0, min(r[1] for r in rects) - TRIM_MARGIN),
                    min(CANVAS_W, max(r[2] for r in rects) + TRIM_MARGIN),
                    min(CANVAS_H, max(r[3] for r in rects) + TRIM_MARGIN))

        run_importer(cls.root, art_dir, "--id", "mia_chan")
        cls.out = character_dir(cls.root, "mia_chan")
        cls.manifest = load_manifest(cls.root, "mia_chan")
        cls.layers = cls.manifest["layers"]
        cls.by_id = {e["id"]: e for e in cls.layers}

        run_importer(cls.root, art_dir, "--id", "mia_joint", "--name", "Mia Mae", "--head-joint", "60.5,70.25")
        cls.joint_manifest = load_manifest(cls.root, "mia_joint")

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def in_master(self, rect: Box) -> Box:
        return shift(rect, -self.trim[0], -self.trim[1])

    def test_layers_stack_in_natural_file_name_order(self):
        # A plain string sort would put 10_ and 11 before 2_.
        self.assertEqual([e["id"] for e in self.layers],
                         ["back_hair", "head_base", "eye_sclera_left", "iris_left",
                          "arm_left", "arm_left_bracelet", "blush", "hat"])

    def test_z_spreads_evenly_from_bottom_to_top(self):
        n = len(self.layers)
        for i, entry in enumerate(self.layers):
            self.assertAlmostEqual(entry["z"], Z_RANGE[0] + (Z_RANGE[1] - Z_RANGE[0]) * i / (n - 1), delta=1e-4)

    def test_names_become_ids_and_roles(self):
        self.assertEqual({e["id"]: e["role"] for e in self.layers}, {
            "back_hair": "back_hair",
            "head_base": "head_base",
            "eye_sclera_left": "eye_sclera",
            "iris_left": "iris",
            "arm_left": "arm_left",
            "arm_left_bracelet": "arm_left",
            "blush": "blush",
            "hat": "hat",  # no such role: kept, drawn static
        })

    def test_manifest_header(self):
        m = self.manifest
        self.assertEqual((m["version"], m["name"], m["template"]), (3, "Mia Chan", "anime_humanoid"))
        self.assertEqual(self.joint_manifest["name"], "Mia Mae")

    def test_canvas_is_trimmed_to_the_art_plus_a_margin(self):
        x0, y0, x1, y1 = self.trim
        self.assertEqual((self.manifest["masterWidth"], self.manifest["masterHeight"]), (x1 - x0, y1 - y0))

    def test_a_lone_layer_box_is_its_art_padded(self):
        for layer_id in ("back_hair", "hat"):
            x0, y0, x1, y1 = self.in_master(RECTS[layer_id])
            self.assertEqual(self.by_id[layer_id]["bbox"], [x0 - LAYER_PAD, y0 - LAYER_PAD, x1 + LAYER_PAD, y1 + LAYER_PAD])

    def test_suffixed_layer_shares_its_role_layer_box(self):
        arm, bracelet = self.by_id["arm_left"], self.by_id["arm_left_bracelet"]
        self.assertEqual(arm["bbox"], bracelet["bbox"])
        for layer_id in ("arm_left", "arm_left_bracelet"):
            self.assertTrue(contains(arm["bbox"], self.in_master(RECTS[layer_id])), layer_id)

    def test_iris_is_clipped_by_the_eye_white_in_a_shared_square_box(self):
        white, iris = self.by_id["eye_sclera_left"], self.by_id["iris_left"]
        self.assertEqual(iris.get("clipMask"), "eye_sclera_left")
        self.assertNotIn("clipMask", white)
        self.assertEqual(iris["bbox"], white["bbox"])
        x0, y0, x1, y1 = white["bbox"]
        self.assertEqual(x1 - x0, y1 - y0)
        white_art = self.in_master(RECTS["eye_sclera_left"])
        self.assertTrue(contains(white["bbox"], white_art))
        self.assertTrue(contains(white["bbox"], self.in_master(RECTS["iris_left"])))
        self.assertGreater(x1 - x0, max(white_art[2] - white_art[0], white_art[3] - white_art[1]))

    def test_layer_pngs_hold_the_source_art_at_their_bbox(self):
        written = {p.relative_to(self.out).as_posix() for p in (self.out / "layers").iterdir()}
        self.assertEqual(written, {e["file"] for e in self.layers})
        for entry in self.layers:
            with self.subTest(entry["id"]):
                source = self.source[entry["id"]]
                png = read_rgba(self.out / entry["file"])
                box = entry["bbox"]
                self.assertEqual(png.shape[:2], (box[3] - box[1], box[2] - box[0]))
                expected = crop_canvas(source, shift(tuple(box), self.trim[0], self.trim[1]))
                self.assertEqual((expected[:, :, 3] > 0).sum(), (source[:, :, 3] > 0).sum(), "art outside the bbox")
                alpha = expected[:, :, 3].astype(np.float64)
                if entry["id"] == "blush":
                    alpha = np.minimum(255, np.round(alpha / BLUSH_REST_OPACITY))
                np.testing.assert_array_equal(png[:, :, 3], alpha.astype(np.uint8))
                shown = expected[:, :, 3] > 0
                np.testing.assert_array_equal(png[shown][:, :3], expected[shown][:, :3])

    def test_blush_is_stored_stronger_by_its_resting_opacity(self):
        png = read_rgba(self.out / self.by_id["blush"]["file"])
        # Drawn at 66, 100, 200: divided by 0.55 that is 120, 181.8 and 363.6 (capped).
        self.assertEqual(set(np.unique(png[:, :, 3]).tolist()) - {0}, {120, 182, 255})

    def test_manifests_validate_against_the_character_schema(self):
        validator = jsonschema.Draft7Validator(json.loads(SCHEMA.read_text()))
        for manifest in (self.manifest, self.joint_manifest):
            self.assertEqual([e.message for e in validator.iter_errors(manifest)], [])
            self.assertNotIn("headPivot", manifest)

    def test_the_head_bone_sits_at_the_chin_of_head_base(self):
        x0, y0, x1, y1 = self.by_id["head_base"]["bbox"]
        hx, hy = bone(self.manifest, "head")["at"]
        self.assertTrue(x0 <= hx <= x1, (hx, x0, x1))
        self.assertTrue((y0 + y1) / 2 <= hy <= y1, (hy, y0, y1))
        self.assertEqual(bone(self.manifest, "neck")["tip"], [hx, hy])

    def test_given_head_joint_is_moved_into_the_trimmed_canvas(self):
        joint = [60.5 - self.trim[0], 70.25 - self.trim[1]]
        self.assertEqual(bone(self.joint_manifest, "head")["at"], joint)
        self.assertEqual(bone(self.joint_manifest, "neck")["tip"], joint)
        others = lambda m: [b for b in m["skeleton"] if b["name"] not in ("head", "neck")]
        self.assertEqual(others(self.joint_manifest), others(self.manifest))

    def test_pivots_and_grids_are_left_to_the_template(self):
        for entry in self.layers:
            self.assertNotIn("pivot", entry)
            self.assertNotIn("grid", entry)


# ---------------------------------------------------------------------------
# Rejected and skipped input
# ---------------------------------------------------------------------------

class ImporterInputTest(unittest.TestCase):
    SIZE = (64, 64)
    HEAD = (16, 16, 48, 48)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.root = make_root(self.tmp)
        self.art = self.tmp / "art"
        self.art.mkdir()
        self.rng = np.random.default_rng(3)

    def add_png(self, file: str, rect: Box, size=SIZE, alpha=None) -> None:
        save_rgba(self.art / file, rect_layer(self.rng, rect, alpha, size))

    def test_layers_that_become_the_same_id_are_rejected(self):
        self.add_png("01_head_base.png", self.HEAD)
        self.add_png("02_iris_left.png", (20, 20, 30, 30))
        self.add_png("03 Iris Left.png", (22, 22, 32, 32))
        with self.assertRaises(ValueError):
            run_importer(self.root, self.art, "--id", "mia")
        self.assertFalse(character_dir(self.root, "mia").exists())

    def test_pngs_of_different_sizes_are_rejected(self):
        # A 1 px wide layer still broadcasts against 64 x 64 ones, so only a size check stops it.
        for size, rect in (((64, 48), (10, 10, 40, 40)), ((1, 64), (0, 10, 1, 40))):
            with self.subTest(size=size):
                for png in self.art.iterdir():
                    png.unlink()
                self.add_png("01_head_base.png", self.HEAD)
                self.add_png("02_back_hair.png", rect, size=size)
                with self.assertRaises(ValueError):
                    run_importer(self.root, self.art, "--id", "mia")
                self.assertFalse(character_dir(self.root, "mia").exists())

    def test_an_existing_character_is_replaced_only_with_force(self):
        self.add_png("01_back_hair.png", (8, 8, 56, 40))
        self.add_png("02_head_base.png", self.HEAD)
        run_importer(self.root, self.art, "--id", "mia")
        out = character_dir(self.root, "mia")
        before = (out / "character.json").read_bytes()

        (self.art / "01_back_hair.png").unlink()
        with self.assertRaises(ValueError):
            run_importer(self.root, self.art, "--id", "mia")
        self.assertEqual((out / "character.json").read_bytes(), before)

        run_importer(self.root, self.art, "--id", "mia", "--force")
        layers = load_manifest(self.root, "mia")["layers"]
        self.assertEqual([e["id"] for e in layers], ["head_base"])
        written = {p.relative_to(out).as_posix() for p in (out / "layers").iterdir()}
        self.assertEqual(written, {e["file"] for e in layers})

    def test_an_opaque_full_canvas_layer_is_skipped_as_background(self):
        save_rgba(self.art / "00_paper.png", np.full((self.SIZE[1], self.SIZE[0], 4), 255, np.uint8))
        self.add_png("01_head_base.png", self.HEAD)
        run_importer(self.root, self.art, "--id", "mia")
        manifest = load_manifest(self.root, "mia")
        self.assertEqual([e["id"] for e in manifest["layers"]], ["head_base"])
        side = self.HEAD[2] - self.HEAD[0] + 2 * TRIM_MARGIN
        self.assertEqual((manifest["masterWidth"], manifest["masterHeight"]), (side, side))

    def test_art_with_nothing_visible_is_rejected(self):
        save_rgba(self.art / "01_head_base.png", np.zeros((64, 64, 4), np.uint8))
        with self.assertRaises(ValueError):
            run_importer(self.root, self.art, "--id", "mia")

    def test_art_must_be_a_psd_or_a_folder(self):
        self.add_png("01_head_base.png", self.HEAD)
        for art in (self.tmp / "missing", self.art / "01_head_base.png"):
            with self.subTest(art.name), self.assertRaises(ValueError):
                run_importer(self.root, art, "--id", "mia")

    def test_id_is_required_and_limited_to_folder_safe_characters(self):
        self.add_png("01_head_base.png", self.HEAD)
        for args in ((self.art,), (self.art, "--id", "Mia"), (self.art, "--id", "mia chan"), (self.art, "--id", "../mia")):
            with self.subTest(args[1:]), self.assertRaises(SystemExit):
                run_importer(self.root, *args)
        self.assertFalse((self.root / "public" / "characters").exists())

    def test_unknown_template_is_rejected(self):
        self.add_png("01_head_base.png", self.HEAD)
        with self.assertRaises(ValueError):
            run_importer(self.root, self.art, "--id", "mia", "--template", "no_such_template")

    def test_art_without_head_base_still_gets_a_skeleton_and_takes_a_head_joint(self):
        self.add_png("01_back_hair.png", (8, 8, 56, 40))
        printed = run_importer(self.root, self.art, "--id", "mia")
        self.assertIn("--head-joint", printed)
        self.assertIn("head", [b["name"] for b in load_manifest(self.root, "mia")["skeleton"]])
        run_importer(self.root, self.art, "--id", "mia", "--force", "--head-joint", "32,30")
        self.assertEqual(bone(load_manifest(self.root, "mia"), "head")["at"], [32 - (8 - TRIM_MARGIN), 30 - (8 - TRIM_MARGIN)])

    def test_art_import_without_node_fails_before_writing(self):
        self.add_png("01_head_base.png", self.HEAD)
        with mock.patch.object(importer.shutil, "which", return_value=None), \
                self.assertRaisesRegex(ValueError, "Node.js"):
            run_importer(self.root, self.art, "--id", "mia")
        self.assertFalse(character_dir(self.root, "mia").exists())

    def test_list_roles_prints_every_template_role_and_writes_nothing(self):
        printed = run_importer(self.root, "--list-roles")
        roles = json.loads(TEMPLATE.read_text())["roles"]
        self.assertLessEqual(set(roles), {line.strip() for line in printed.splitlines()})
        self.assertFalse((self.root / "public" / "characters").exists())


# ---------------------------------------------------------------------------
# Reading PSDs
# ---------------------------------------------------------------------------

class PsdImportTest(unittest.TestCase):

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.root = make_root(self.tmp)

    def write_fixture(self, compression: int = 0) -> Path:
        width, height, layers = psd_fixture()
        path = self.tmp / f"mia_{compression}.psd"
        write_psd(path, width, height, layers, compression)
        return path

    def read_art(self, path: Path) -> List[importer.ArtLayer]:
        with contextlib.redirect_stdout(io.StringIO()):
            return importer.read_art(path)

    def test_layers_are_read_bottom_to_top_on_the_full_canvas(self):
        width, height, fixture = psd_fixture()
        pixel_layers = [layer for layer in fixture if not layer.section]
        for compression in (0, 1, 2, 3):
            with self.subTest(compression=compression):
                layers = self.read_art(self.write_fixture(compression))
                self.assertEqual([(a.name, a.hidden) for a in layers],
                                 [(p.shown_name, p.hidden) for p in pixel_layers])
                for art, layer in zip(layers, pixel_layers):
                    np.testing.assert_array_equal(art.rgba, on_canvas(layer, width, height), err_msg=layer.shown_name)

    def test_a_negative_layer_count_reads_the_same_layers(self):
        width, height, fixture = psd_fixture()
        path = self.tmp / "negative.psd"
        write_psd(path, width, height, fixture, 1, negative_count=True)
        self.assertEqual([a.name for a in self.read_art(path)], [p.shown_name for p in fixture if not p.section])

    def test_a_truncated_psd_is_rejected(self):
        path = self.write_fixture(1)
        path.write_bytes(path.read_bytes()[:-(3 * PSD_W * PSD_H + 200)])  # cut into the layers' pixels
        with self.assertRaises(ValueError):
            run_importer(self.root, path, "--id", "mia")
        self.assertFalse(character_dir(self.root, "mia").exists())

    def test_layer_opacity_is_applied_to_alpha(self):
        blush = next(a for a in self.read_art(self.write_fixture()) if a.name == "blush")
        # Drawn at 255, 200, 150 and 50 with the layer at 40%.
        self.assertEqual(set(np.unique(blush.rgba[:, :, 3]).tolist()), {0, 102, 80, 60, 20})

    def test_import_keeps_hidden_role_layers_and_drops_hidden_strays_and_groups(self):
        run_importer(self.root, self.write_fixture(1), "--id", "mia")
        manifest = load_manifest(self.root, "mia")
        self.assertEqual([e["id"] for e in manifest["layers"]],
                         ["back_hair", "head_base", "eye_sclera_left", "arm_left", "mouth_open", "blush"])

    def test_only_8_bit_rgb_documents_are_read(self):
        width, height, layers = psd_fixture()
        for depth, mode in ((16, 3), (8, 1), (8, 4)):
            with self.subTest(depth=depth, mode=mode):
                path = self.tmp / f"art_{depth}_{mode}.psd"
                write_psd(path, width, height, layers, depth=depth, mode=mode)
                with self.assertRaises(ValueError):
                    run_importer(self.root, path, "--id", "mia")

    def test_a_flattened_psd_is_rejected(self):
        path = self.tmp / "flat.psd"
        write_psd(path, PSD_W, PSD_H, [])
        with self.assertRaises(ValueError):
            run_importer(self.root, path, "--id", "mia")
        self.assertFalse(character_dir(self.root, "mia").exists())


# ---------------------------------------------------------------------------
# Installing a character package (docs/character-format.md)
# ---------------------------------------------------------------------------

SHIPPED_KOHARU = REPO / "public" / "characters" / "koharu"
# What an installed manifest's "$schema" points to, per the format spec.
SCHEMA_REF = "../../schemas/character.schema.json"


def package_manifest() -> Dict:
    """A small valid manifest: a head, a left eye white and the iris it clips, on a body column with an ear."""
    return {
        "version": 3,
        "name": "Mia",
        "template": "anime_humanoid",
        "masterWidth": 64,
        "masterHeight": 96,
        "skeleton": [
            {"name": "root", "at": [32, 94]},
            {"name": "neck", "parent": "root", "at": [32, 70], "tip": [32, 58]},
            {"name": "head", "parent": "neck", "at": [32, 58], "tip": [32, 8]},
            {"name": "ear.L", "parent": "head", "at": [50, 12], "tip": [54, 4], "physics": "ear"},
        ],
        "layers": [
            {"id": "head_base", "role": "head_base", "file": "layers/head.png", "bbox": [8, 8, 56, 60], "z": 0},
            {"id": "eye_sclera_left", "role": "eye_sclera", "file": "layers/eye.png", "bbox": [36, 24, 48, 36],
             "z": 0.1},
            {"id": "iris_left", "role": "iris", "file": "layers/iris.png", "bbox": [36, 24, 48, 36], "z": 0.2,
             "clipMask": "eye_sclera_left"},
        ],
    }


def write_texture(path: Path, size: Tuple[int, int], rng: np.random.Generator) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    save_rgba(path, rng.integers(0, 256, (size[1], size[0], 4), dtype=np.uint8))


def write_package(folder: Path, manifest: Dict, rng: np.random.Generator) -> Path:
    """A package folder holding `manifest` and, for each layer, a PNG twice its bbox's size."""
    for layer in manifest["layers"]:
        x0, y0, x1, y1 = layer["bbox"]
        write_texture(folder / layer["file"], (2 * (x1 - x0), 2 * (y1 - y0)), rng)
    (folder / "character.json").write_text(json.dumps(manifest, indent=1))
    return folder


def zip_folder(folder: Path, zip_path: Path, top: str = "") -> Path:
    """Zip every file under `folder`, inside a top-level folder `top` when given."""
    with zipfile.ZipFile(zip_path, "w") as zf:
        for file in sorted(folder.rglob("*")):
            if file.is_file():
                zf.write(file, (PurePosixPath(top) / file.relative_to(folder).as_posix()).as_posix())
    return zip_path


def files_under(folder: Path) -> Dict[str, bytes]:
    return {p.relative_to(folder).as_posix(): p.read_bytes() for p in folder.rglob("*") if p.is_file()}


class PackageInstallTest(unittest.TestCase):

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.root = make_root(self.tmp)
        self.characters = self.root / "public" / "characters"
        self.rng = np.random.default_rng(5)

    def assert_installed(self, char_id: str, manifest: Dict, package_files: Dict[str, bytes]) -> None:
        """The install holds exactly the manifest (with its $schema) and the files it references."""
        installed = files_under(character_dir(self.root, char_id))
        referenced = {layer["file"] for layer in manifest["layers"]}
        self.assertEqual(set(installed), referenced | {"character.json"})
        for file in referenced:
            self.assertEqual(installed[file], package_files[file], file)
        self.assertEqual(json.loads(installed["character.json"]), {"$schema": SCHEMA_REF, **manifest})

    def assert_nothing_installed(self) -> None:
        self.assertEqual(list(self.characters.iterdir()) if self.characters.exists() else [], [])

    def test_a_folder_package_installs_its_manifest_and_referenced_files_only(self):
        manifest = package_manifest()
        package = write_package(self.tmp / "mia", manifest, self.rng)
        (package / "notes.txt").write_text("not part of the character")
        write_texture(package / "layers" / "unused.png", (4, 4), self.rng)
        printed = run_importer(self.root, package)
        self.assert_installed("mia", manifest, files_under(package))
        self.assertIn("?character=mia", printed)
        self.assertNotIn("WARNING", printed)

    def test_a_package_may_sit_inside_a_single_top_level_folder(self):
        manifest = package_manifest()
        package = write_package(self.tmp / "download" / "mia", manifest, self.rng)
        run_importer(self.root, self.tmp / "download")
        self.assert_installed("download", manifest, files_under(package))

    def test_zip_and_animify_packages_install_like_folders(self):
        manifest = package_manifest()
        package = write_package(self.tmp / "mia", manifest, self.rng)
        for name, top in (("zipped.zip", ""), ("packed.animify", ""), ("nested.ZIP", "mia")):
            with self.subTest(name):
                run_importer(self.root, zip_folder(package, self.tmp / name, top))
                self.assert_installed(Path(name).stem, manifest, files_under(package))

    def test_the_shipped_koharu_round_trips_through_a_zip(self):
        archive = zip_folder(SHIPPED_KOHARU, self.tmp / "koharu.zip")
        run_importer(self.root, archive, "--id", "koharu_copy")
        original, installed = files_under(SHIPPED_KOHARU), files_under(character_dir(self.root, "koharu_copy"))
        self.assertEqual(set(installed), set(original))
        for file in original:
            if file != "character.json":
                self.assertEqual(installed[file], original[file], file)
        copy, source = json.loads(installed["character.json"]), json.loads(original["character.json"])
        self.assertEqual(copy.pop("$schema"), SCHEMA_REF)
        source.pop("$schema", None)
        self.assertEqual(copy, source)

    def test_each_invalid_package_is_rejected_and_installs_nothing(self):
        outside = self.tmp / "outside.png"
        write_texture(outside, (96, 104), self.rng)

        def set_layer(index: int, key: str, value):
            return lambda m, folder: m["layers"][index].__setitem__(key, value)

        def drop(key: str):
            return lambda m, folder: m.pop(key)

        def write_file(rel: str, data: bytes):
            return lambda m, folder: (folder / rel).write_bytes(data)

        def jpeg_as_png(m, folder):
            Image.new("RGB", (96, 104), "red").save(folder / "layers" / "head.png", format="JPEG")

        cases = {
            "manifest is not JSON": write_file("character.json", b'{"version": 3,'),
            "manifest is not an object": write_file("character.json", b"[]"),
            "version 1": lambda m, folder: m.update(version=1),
            "version 2": lambda m, folder: m.update(version=2),
            "version 4": lambda m, folder: m.update(version=4),
            "no version": drop("version"),
            "no name": drop("name"),
            "no template": drop("template"),
            "no masterWidth": drop("masterWidth"),
            "no masterHeight": drop("masterHeight"),
            "no skeleton": drop("skeleton"),
            "no layers": drop("layers"),
            "name is a number": lambda m, folder: m.update(name=7),
            "masterWidth is a string": lambda m, folder: m.update(masterWidth="64"),
            "a version 2 headPivot": lambda m, folder: m.update(headPivot=[32, 48]),
            "empty skeleton": lambda m, folder: m.update(skeleton=[]),
            "bone joint has one number": lambda m, folder: m["skeleton"][1].update(at=[32]),
            "two bones share a name": lambda m, folder: m["skeleton"][1].update(name="root", parent="root"),
            "two roots": lambda m, folder: m["skeleton"][1].pop("parent"),
            "parent listed after its child": lambda m, folder: m["skeleton"].reverse(),
            "unknown physics preset": lambda m, folder: m["skeleton"][3].update(physics="tail"),
            "physics bone without a tip": lambda m, folder: m["skeleton"][3].pop("tip"),
            "layers is an object": lambda m, folder: m.update(layers={}),
            "layer without z": lambda m, folder: m["layers"][0].pop("z"),
            "duplicate layer id": set_layer(2, "id", "eye_sclera_left"),
            "absolute file path": set_layer(0, "file", str(outside)),
            "file path with ..": set_layer(0, "file", "../outside.png"),
            "file path with .. inside": set_layer(0, "file", "layers/../../outside.png"),
            "missing file": set_layer(0, "file", "layers/missing.png"),
            "file that is not an image": write_file("layers/head.png", b"just text"),
            "file that is a JPEG": jpeg_as_png,
            "bbox with x0 == x1": set_layer(0, "bbox", [8, 8, 8, 60]),
            "bbox with y0 > y1": set_layer(0, "bbox", [8, 60, 56, 8]),
            "bbox of three numbers": set_layer(0, "bbox", [8, 8, 56]),
            "clipMask names no layer": set_layer(2, "clipMask", "eye_sclera_right"),
            "unknown template": lambda m, folder: m.update(template="robot"),
            "template name with a path": lambda m, folder: m.update(template="../rig_templates/anime_humanoid"),
        }
        for label, mutate in cases.items():
            with self.subTest(label):
                folder = self.tmp / "mia"
                shutil.rmtree(folder, ignore_errors=True)
                manifest = package_manifest()
                write_package(folder, manifest, self.rng)
                mutate(manifest, folder)
                if not label.startswith("manifest is not"):
                    (folder / "character.json").write_text(json.dumps(manifest))
                for package in (folder, zip_folder(folder, self.tmp / "mia.zip")):
                    with self.assertRaises(ValueError):
                        run_importer(self.root, package, "--id", "mia")
                    self.assert_nothing_installed()

    def test_every_problem_of_a_kind_is_reported_at_once(self):
        """Shape problems (the JSON Schema) are reported together; once the shape is
        right, content problems (files, references) are reported together."""
        cases = {
            "shape": ({"version": 4, "layers.0.bbox": [8, 8, 56], "layers.1.z": "high"},
                      ("version", "layers/0/bbox", "layers/1/z")),
            "content": ({"layers.0.file": "layers/missing.png", "layers.2.clipMask": "ghost",
                         "layers.1.bbox": [48, 24, 36, 36]},
                        ("layers/missing.png", "ghost", "x0 < x1")),
        }
        for label, (changes, expected) in cases.items():
            with self.subTest(label):
                manifest = package_manifest()
                package = write_package(self.tmp / label, manifest, self.rng)
                for path, value in changes.items():
                    *keys, last = [int(k) if k.isdigit() else k for k in path.split(".")]
                    target = manifest
                    for key in keys:
                        target = target[key]
                    target[last] = value
                (package / "character.json").write_text(json.dumps(manifest))
                with self.assertRaises(ValueError) as caught:
                    run_importer(self.root, package, "--id", "mia")
                for problem in expected:
                    self.assertIn(problem, str(caught.exception))

    def test_an_old_format_or_a_missing_skeleton_says_what_to_do(self):
        old = package_manifest()
        old.update(version=2, headPivot=[32, 48])
        del old["skeleton"]
        no_skeleton = package_manifest()
        del no_skeleton["skeleton"]
        for label, manifest, advice in (("old", old, "Re-import the character from its layers"),
                                        ("unrigged", no_skeleton, "no skeleton")):
            with self.subTest(label):
                package = write_package(self.tmp / label, manifest, self.rng)
                with self.assertRaises(ValueError) as caught:
                    run_importer(self.root, package, "--id", "mia")
                self.assertIn(advice, str(caught.exception))
                self.assert_nothing_installed()

    def test_a_zip_entry_that_escapes_the_package_is_rejected(self):
        package = write_package(self.tmp / "mia", package_manifest(), self.rng)
        for entry in ("../evil.png", "layers/../../evil.png", "/tmp/evil.png", "..\\evil.png"):
            with self.subTest(entry):
                archive = zip_folder(package, self.tmp / "mia.zip")
                with zipfile.ZipFile(archive, "a") as zf:
                    zf.writestr(zipfile.ZipInfo(entry), (package / "layers" / "head.png").read_bytes())
                with self.assertRaises(ValueError):
                    run_importer(self.root, archive)
                self.assert_nothing_installed()
                self.assertEqual([p for p in self.tmp.rglob("evil.png")], [])

    def test_unknown_roles_and_stretched_textures_only_warn(self):
        manifest = package_manifest()
        manifest["layers"] += [
            {"id": "hat", "role": "hat", "file": "layers/hat.png", "bbox": [12, 0, 52, 12], "z": 0.3},
            {"id": "tail", "role": "tail", "file": "layers/tail.png", "bbox": [50, 60, 62, 90], "z": -0.1},
        ]
        manifest["rig"] = {"roles": {"tail": {"skin": ["root"]}}}
        package = write_package(self.tmp / "mia", manifest, self.rng)
        write_texture(package / "layers" / "eye.png", (24, 48), self.rng)  # bbox is 12 x 12
        printed = run_importer(self.root, package)
        self.assert_installed("mia", manifest, files_under(package))
        warnings = [line for line in printed.splitlines() if "WARNING" in line]
        self.assertEqual(len(warnings), 2, printed)
        self.assertIn('"hat"', warnings[0])
        self.assertIn("layers/eye.png", warnings[1])

    def test_an_installed_character_is_replaced_only_with_force(self):
        manifest = package_manifest()
        package = write_package(self.tmp / "mia", manifest, self.rng)
        run_importer(self.root, package)
        before = files_under(character_dir(self.root, "mia"))

        manifest["layers"].pop()  # the iris
        (package / "layers" / "iris.png").unlink()
        (package / "character.json").write_text(json.dumps(manifest))
        with self.assertRaises(ValueError):
            run_importer(self.root, package)
        self.assertEqual(files_under(character_dir(self.root, "mia")), before)

        broken = dict(manifest, version=1)
        (package / "character.json").write_text(json.dumps(broken))
        with self.assertRaises(ValueError):
            run_importer(self.root, package, "--force")
        self.assertEqual(files_under(character_dir(self.root, "mia")), before)

        (package / "character.json").write_text(json.dumps(manifest))
        run_importer(self.root, package, "--force")
        self.assert_installed("mia", manifest, files_under(package))
        self.assertEqual([p.name for p in self.characters.iterdir()], ["mia"])

    def test_package_id_follows_the_id_rules_and_art_options_are_refused(self):
        manifest = package_manifest()
        package = write_package(self.tmp / "Mia Chan", manifest, self.rng)
        for args in ((), ("--id", "Mia"), ("--id", "mia", "--name", "Mia"), ("--id", "mia", "--template", "anime_humanoid"),
                     ("--id", "mia", "--head-joint", "1,2")):
            with self.subTest(args), self.assertRaises(SystemExit):
                run_importer(self.root, package, *args)
        self.assert_nothing_installed()
        run_importer(self.root, package, "--id", "mia_chan")
        self.assert_installed("mia_chan", manifest, files_under(package))


if __name__ == "__main__":
    unittest.main()
