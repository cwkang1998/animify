"""
Bring a character drawn in layers into Animify.

    python3 scripts/import_layered_character.py ART --id ID [--name NAME]
        [--template anime_humanoid] [--head-joint X,Y] [--force] [--list-roles]
    python3 scripts/import_layered_character.py PACKAGE [--id ID] [--force]

PACKAGE is an Animify character package (docs/character-format.md): a folder, or
a .zip or .animify file, holding character.json at its root or inside a single
top-level folder, plus every file it references. It is checked, then installed
as it is: only character.json and the files it references are copied. ID
defaults to the package's file or folder name.

ART is a .psd file or a folder of PNGs that all share one canvas size. Each layer
is one part, named after a role in the rig template (run with --list-roles to see
them), for example `back_hair`, `arm_left`, `head_base`, `iris_left`, `mouth_open`.
A role name plus a suffix also works (`front_bangs_2`, `eye_sclera_left`); the
longest matching role wins. Unknown names are imported but drawn without motion.

Stacking order is the PSD's layer order, or the PNG file names' order (number
them: `01_back_hair.png`, `02_leg_left.png`, ...; leading numbers are dropped from
names). Hidden layers with a role are imported, so keep alternate mouths and eyes
in the file; hidden layers without one (sketches, guides) are skipped, and so is
an opaque background layer. PSD groups are ignored, only layer names count. A PSD
layer's own opacity is applied; group opacity, fill, blend modes, masks, clipping
and effects are not, so bake them into the pixels first. PSDs must be 8-bit RGB.

Writes public/characters/ID/ (character.json and layers/*.png). The skeleton is
built from the layers by scripts/autorig.ts, the app's own autorig, so Node.js must
be on the PATH; --head-joint moves the head bone's joint, which autorig puts just
below the head_base layer's chin. Skinning and mesh grids come from the template's
roles; irises and highlights are clipped by the eye white with the same side
suffix. Parts that move as one share a box, so their deformer masks line up: each
eye white with its iris, highlight and lash, and a role's layer with its suffixed
extras (arm_left with arm_left_bracelet).
"""

from __future__ import annotations

import argparse
import io
import json
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
import zlib
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Dict, List, Optional, Tuple

import jsonschema
import numpy as np
from PIL import Image

from imaging import ROOT, Box, bleed_colours, reframe, tight_box

# Height of the trimmed canvas in world units, the size the stage cameras frame:
# with it an imported Koharu stands exactly as tall as the built-in one.
WORLD_HEIGHT = 1.72
# Empty canvas kept around the character after trimming, in pixels.
TRIM_MARGIN = 8
# Padding around each layer's visible pixels, in pixels.
LAYER_PAD = 4
# Clipped eye parts share a square box this much larger than the eye white, so the
# iris has room to move with the gaze.
EYE_BOX_GROWTH = 1.3
# Layers are spread evenly over this z range, bottom to top.
Z_RANGE = (-0.25, 0.25)
# A pixel with alpha at or below this counts as empty.
EMPTY_ALPHA = 4
# A layer opaque over this share of the canvas is a background, not a part.
BACKGROUND_COVER = 0.9

DEFAULT_TEMPLATE = "anime_humanoid"
SAFE_ID = re.compile(r"[a-z0-9_-]+")
MANIFEST = "character.json"
# Where an installed manifest finds its JSON Schema, relative to itself.
SCHEMA_REF = "../../schemas/character.schema.json"
SCHEMA_PATH = Path(__file__).resolve().parent.parent / "public" / "schemas" / "character.schema.json"
AUTORIG = Path(__file__).resolve().parent / "autorig.ts"
FORMAT_VERSION = 3
PACKAGE_SUFFIXES = (".zip", ".animify")
# A texture is stretched to its bbox; warn when that changes its aspect ratio by
# more than this share and by more than the bbox's rounding to whole pixels.
ASPECT_TOLERANCE = 0.05


@dataclass
class ArtLayer:
    name: str  # as drawn
    rgba: np.ndarray  # full canvas, uint8
    hidden: bool = False


@dataclass
class Part:
    id: str
    role: str
    rgba: np.ndarray
    box: Box = (0, 0, 0, 0)
    clip_mask: Optional[str] = None


# ---------------------------------------------------------------------------
# Reading the art
# ---------------------------------------------------------------------------

class PsdReader:
    """Reads the pixel layers of an 8-bit RGB Photoshop file (.psd, not .psb).

    Pillow's PSD reader assumes channel data comes in R, G, B, A order, but
    Photoshop usually writes alpha first, so layers come out scrambled; this
    reader goes by the channel ids instead."""

    def __init__(self, data: bytes):
        self.data = data
        self.pos = 0

    def take(self, n: int) -> bytes:
        if self.pos + n > len(self.data):
            raise ValueError("PSD file is truncated")
        chunk = self.data[self.pos:self.pos + n]
        self.pos += n
        return chunk

    def u8(self) -> int:
        return self.take(1)[0]

    def u16(self) -> int:
        return struct.unpack(">H", self.take(2))[0]

    def i16(self) -> int:
        return struct.unpack(">h", self.take(2))[0]

    def u32(self) -> int:
        return struct.unpack(">I", self.take(4))[0]

    def i32(self) -> int:
        return struct.unpack(">i", self.take(4))[0]


def unpack_bits(data: bytes, size: int) -> bytes:
    """Decode one PackBits-compressed row."""
    out = bytearray()
    i = 0
    while i < len(data) and len(out) < size:
        n = data[i]
        i += 1
        if n < 128:  # n + 1 literal bytes
            out += data[i:i + n + 1]
            i += n + 1
        elif n > 128:  # the next byte, repeated 257 - n times
            if i >= len(data):
                break
            out += bytes([data[i]]) * (257 - n)
            i += 1
    return bytes(out[:size])


def decode_channel(data: bytes, compression: int, h: int, w: int) -> np.ndarray:
    if compression == 0:
        return np.frombuffer(data[:h * w], np.uint8).reshape(h, w)
    if compression == 1:
        counts = struct.unpack(f">{h}H", data[:2 * h])
        rows, pos = [], 2 * h
        for count in counts:
            rows.append(unpack_bits(data[pos:pos + count], w))
            pos += count
        return np.frombuffer(b"".join(rows), np.uint8).reshape(h, w)
    if compression in (2, 3):
        plane = np.frombuffer(zlib.decompress(data), np.uint8)[:h * w].reshape(h, w)
        # Compression 3 stores each row as differences from the pixel to its left.
        return np.cumsum(plane, axis=1, dtype=np.uint8) if compression == 3 else plane
    raise ValueError(f"unknown PSD compression {compression}")


def read_psd(path: Path) -> List[ArtLayer]:
    """Pixel layers of a PSD, bottom to top, each on the full canvas, with the
    layer's opacity applied. Group markers are skipped."""
    r = PsdReader(path.read_bytes())
    if r.take(4) != b"8BPS" or r.u16() != 1:
        raise ValueError(f"{path} is not a PSD file (PSB is not supported)")
    r.take(6)
    _channels, height, width, depth, mode = r.u16(), r.u32(), r.u32(), r.u16(), r.u16()
    if depth != 8 or mode != 3:
        raise ValueError(f"{path}: only 8-bit RGB documents are supported (save a copy as 8-bit RGB)")
    r.take(r.u32())  # colour mode data
    r.take(r.u32())  # image resources
    if r.u32() == 0 or r.u32() == 0:  # layer and mask section, then its layer info
        raise ValueError(f"{path} has no layers (it was saved flattened)")
    count = abs(r.i16())

    records = []
    for _ in range(count):
        top, left, bottom, right = r.i32(), r.i32(), r.i32(), r.i32()
        channels = [(r.i16(), r.u32()) for _ in range(r.u16())]
        r.take(4)  # "8BIM"
        blend = r.take(4).decode("latin-1")
        opacity, clipped, flags, _filler = r.u8(), r.u8(), r.u8(), r.u8()
        extra_length = r.u32()
        extra_end = r.pos + extra_length
        mask_length = r.u32()
        r.take(mask_length)  # layer mask
        r.take(r.u32())  # blending ranges
        name_len = r.u8()
        name = r.take(name_len).decode("latin-1")
        r.take((-(name_len + 1)) % 4)
        is_group_marker = False
        while r.pos + 12 <= extra_end:  # tagged blocks
            r.take(4)
            key, size = r.take(4), r.u32()
            block_end = r.pos + size
            if key == b"luni":  # the full Unicode name
                name = r.take(2 * r.u32()).decode("utf-16-be")
            elif key in (b"lsct", b"lsdk"):  # a group's start or end marker
                is_group_marker = r.u32() in (1, 2, 3)
            r.pos = block_end
        r.pos = extra_end
        records.append(dict(name=name, box=(left, top, right, bottom), channels=channels, blend=blend,
                            opacity=opacity, clipped=clipped, hidden=bool(flags & 2), masked=mask_length > 0,
                            group_marker=is_group_marker))

    layers = []
    for rec in records:
        name = rec["name"]
        x0, y0, x1, y1 = rec["box"]
        planes: Dict[int, np.ndarray] = {}
        h, w = y1 - y0, x1 - x0
        for channel_id, length in rec["channels"]:
            chunk = r.take(length)
            if channel_id in (-1, 0, 1, 2) and h > 0 and w > 0:
                try:
                    planes[channel_id] = decode_channel(chunk[2:], struct.unpack(">H", chunk[:2])[0], h, w)
                except (IndexError, ValueError, struct.error, zlib.error) as err:
                    raise ValueError(f'{path}: could not read the pixels of layer "{name}" ({err})') from err
        if rec["group_marker"] or h <= 0 or w <= 0 or not all(c in planes for c in (0, 1, 2)):
            continue
        if rec["blend"] not in ("norm", "pass"):
            print(f'  note: "{name}" uses a blend mode ({rec["blend"]}); it is imported as a normal layer')
        if rec["clipped"]:
            print(f'  note: "{name}" is clipped to the layer below in the PSD; it is imported unclipped')
        if rec["masked"]:
            print(f'  note: "{name}" has a layer mask, which is not applied; apply it in your editor first')
        opacity = rec["opacity"]
        alpha = planes.get(-1, np.full((h, w), 255, np.uint8)).astype(np.float32) * (opacity / 255.0)
        canvas = np.zeros((height, width, 4), np.uint8)
        cx0, cy0, cx1, cy1 = max(0, x0), max(0, y0), min(width, x1), min(height, y1)
        if cx1 <= cx0 or cy1 <= cy0:
            continue
        sub = (slice(cy0 - y0, cy1 - y0), slice(cx0 - x0, cx1 - x0))
        for i, c in enumerate((0, 1, 2)):
            canvas[cy0:cy1, cx0:cx1, i] = planes[c][sub]
        canvas[cy0:cy1, cx0:cx1, 3] = np.round(alpha[sub]).astype(np.uint8)
        layers.append(ArtLayer(name, canvas, rec["hidden"]))
    return layers


def read_png_folder(path: Path) -> List[ArtLayer]:
    """The folder's PNGs in file-name order, bottom to top (numbers compared as numbers,
    so 2_ comes before 10_)."""
    def natural(file: Path) -> List:
        return [(0, int(t), "") if t.isdigit() else (1, 0, t) for t in re.split(r"(\d+)", file.name.lower())]
    files = sorted((f for f in path.iterdir() if f.suffix.lower() == ".png"), key=natural)
    layers = []
    for file in files:
        rgba = np.asarray(Image.open(file).convert("RGBA"))
        if layers and rgba.shape != layers[0].rgba.shape:
            raise ValueError(f"{file.name} is {rgba.shape[1]}x{rgba.shape[0]}; every layer must share one canvas size")
        layers.append(ArtLayer(file.stem, rgba))
    return layers


def read_art(path: Path) -> List[ArtLayer]:
    if not path.exists():
        raise ValueError(f"{path} does not exist")
    if path.is_dir():
        layers = read_png_folder(path)
    elif path.suffix.lower() == ".psd":
        layers = read_psd(path)
    else:
        raise ValueError(f"{path}: expected a .psd file or a folder of PNGs")
    kept = []
    for layer in layers:
        alpha = layer.rgba[:, :, 3]
        if not (alpha > EMPTY_ALPHA).any():
            continue
        if (alpha > 250).mean() > BACKGROUND_COVER:
            print(f'  note: skipping "{layer.name}": it covers the whole canvas, so it is a background, not a part')
            continue
        kept.append(layer)
    if not kept:
        raise ValueError(f"{path}: no visible layers")
    return kept


# ---------------------------------------------------------------------------
# Naming
# ---------------------------------------------------------------------------

def load_template(name: str) -> Dict:
    path = ROOT / "public" / "rig_templates" / f"{name}.json"
    if not path.exists():
        raise ValueError(f'no rig template "{name}" in {path.parent.relative_to(ROOT)}')
    return json.loads(path.read_text())


def normalise(name: str) -> str:
    """Lower case, underscores, and no leading stacking number: "03 Iris Left" -> iris_left."""
    return re.sub(r"^\d+_", "", re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_"))


def role_for_name(name: str, roles: List[str]) -> Optional[str]:
    """The role a layer name refers to: the name itself, or its longest role prefix."""
    if name in roles:
        return name
    prefixes = [r for r in roles if name.startswith(r + "_")]
    return max(prefixes, key=len) if prefixes else None


def name_parts(layers: List[ArtLayer], roles: List[str]) -> List[Part]:
    parts: List[Part] = []
    seen: Dict[str, str] = {}
    for layer in layers:
        layer_id = normalise(layer.name)
        role = role_for_name(layer_id, roles)
        if role is None and layer.hidden:
            print(f'  note: skipping hidden layer "{layer.name}": it matches no role')
            continue
        if not layer_id:
            raise ValueError(f'Layer "{layer.name}" has no usable name')
        if layer_id in seen:
            raise ValueError(f'Layers "{seen[layer_id]}" and "{layer.name}" both become "{layer_id}"; rename one')
        seen[layer_id] = layer.name
        if role is None:
            print(f'  WARNING: "{layer.name}" matches no role in the template, so it will not move. To make it'
                  f' move with a part, prefix it with that role (for a hat: head_base_hat)')
            role = layer_id
        parts.append(Part(layer_id, role, layer.rgba))
    if not parts:
        raise ValueError("no layers left to import")
    return parts


# ---------------------------------------------------------------------------
# Layout
# ---------------------------------------------------------------------------

def trim_canvas(parts: List[Part]) -> Box:
    """Crop every layer to the character's own extent (plus a margin), so her feet
    sit at the bottom of the canvas. Returns the kept box in the art's pixels."""
    union = np.zeros(parts[0].rgba.shape[:2], bool)
    for part in parts:
        union |= part.rgba[:, :, 3] > EMPTY_ALPHA
    ys, xs = np.nonzero(union)
    h, w = union.shape
    x0, y0 = max(0, int(xs.min()) - TRIM_MARGIN), max(0, int(ys.min()) - TRIM_MARGIN)
    x1, y1 = min(w, int(xs.max()) + 1 + TRIM_MARGIN), min(h, int(ys.max()) + 1 + TRIM_MARGIN)
    for part in parts:
        part.rgba = part.rgba[y0:y1, x0:x1]
    return x0, y0, x1, y1


def square_around(box: Box, growth: float) -> Box:
    """A square centred on `box`, `growth` times its longer side. It may extend past
    the canvas: textures are padded to fit."""
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    half = int(np.ceil(max(box[2] - box[0], box[3] - box[1]) * growth / 2))
    return (int(round(cx)) - half, int(round(cy)) - half, int(round(cx)) + half, int(round(cy)) + half)


def union_box(boxes: List[Box]) -> Box:
    return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))


def lay_out(parts: List[Part], template: Dict) -> None:
    """Give every part its box. Parts that move as one share a box, because pivots
    and deformer masks are fractions of the box: an eye white with the iris,
    highlight and lash of the same side (a square, with room for the gaze), and a
    role's layer with its suffixed extras (arm_left with arm_left_bracelet)."""
    for part in parts:
        part.box = tight_box(part.rgba, LAYER_PAD, part.id, EMPTY_ALPHA)

    by_id = {p.id: p for p in parts}
    leader: Dict[str, str] = {}  # part id -> id of the part whose box it shares
    for part in parts:
        role = template["roles"].get(part.role, {})
        suffix = part.id[len(part.role):]  # iris_left -> _left
        clip_role = (role.get("eye") or {}).get("clipRole")
        box_role = clip_role or role.get("boxWith")
        if box_role:
            target = box_role + suffix
            if target in by_id:
                leader[part.id] = target
                if clip_role:
                    part.clip_mask = target
            elif clip_role:
                print(f'  WARNING: "{part.id}" has no "{target}" layer to clip it; it is drawn unclipped')
        elif suffix and part.role in by_id:
            leader[part.id] = part.role

    groups: Dict[str, List[Part]] = {}
    for part in parts:
        root = part.id
        while root in leader:
            root = leader[root]
        groups.setdefault(root, []).append(part)
    for members in groups.values():
        if len(members) < 2:
            continue
        shared = union_box([p.box for p in members])
        if any(p.clip_mask for p in members):
            shared = square_around(shared, EYE_BOX_GROWTH)
        for p in members:
            p.box = shared


def neutral_opacity(role: Dict, params: Dict[str, float]) -> Optional[float]:
    """The role's opacity at the resting expression, if it depends only on expression params."""
    linear = role.get("opacity")
    if not linear or any(k != "const" and k not in params for k in linear):
        return None
    return sum(v * (1.0 if k == "const" else params[k]) for k, v in linear.items())


def match_resting_opacity(parts: List[Part], template: Dict) -> None:
    """A layer the rig shows partly transparent at rest (blush at 55%) is stored
    stronger by that factor, so at rest it looks as drawn."""
    for part in parts:
        opacity = neutral_opacity(template["roles"].get(part.role, {}), template["params"])
        if opacity is None or not 0 < opacity < 1:
            continue
        alpha = part.rgba[:, :, 3].astype(np.float32) / opacity
        if alpha.max() > 255.5:
            print(f'  note: "{part.id}" is drawn stronger than the rig can show at rest; its densest pixels are capped')
        part.rgba = part.rgba.copy()
        part.rgba[:, :, 3] = np.clip(np.round(alpha), 0, 255).astype(np.uint8)


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------

def find_node() -> str:
    node = shutil.which("node")
    if node is None:
        raise ValueError("node is not on the PATH: the skeleton is built by scripts/autorig.ts,"
                         " which needs Node.js 22.18 or newer (https://nodejs.org)")
    return node


def run_autorig(manifest: Path) -> None:
    """Fill the manifest's skeleton from its layers with scripts/autorig.ts, in place."""
    done = subprocess.run([find_node(), str(AUTORIG), str(manifest), "--write"], capture_output=True, text=True)
    if done.returncode != 0:
        raise ValueError(f"scripts/autorig.ts failed on {manifest}:\n{done.stderr.strip() or done.stdout.strip()}")


def json_number(v: float) -> str:
    """A number as JSON.stringify writes it: 432, not 432.0."""
    return json.dumps(int(v) if float(v).is_integer() else v)


def move_head_joint(manifest: Path, joint: Tuple[float, float]) -> None:
    """Put the head bone's joint (and the neck's tip, which meets it) at `joint`. Edits
    autorig's one-bone-per-line text so the file keeps its layout."""
    point = f"[{json_number(joint[0])}, {json_number(joint[1])}]"
    text = manifest.read_text()
    for bone, key in (("head", "at"), ("neck", "tip")):
        text, count = re.subn(rf'(\{{ "name": "{bone}",[^\n]*?"{key}": )\[[^\]]*\]', rf"\g<1>{point}", text)
        if count != 1:
            raise ValueError(f'{manifest}: autorig wrote no "{bone}" bone with a "{key}" to move')
    manifest.write_text(text)


def write_character(parts: List[Part], out_dir: Path, name: str, template_name: str,
                    size: Tuple[int, int]) -> Path:
    layers_dir = out_dir / "layers"
    if layers_dir.exists():
        shutil.rmtree(layers_dir)
    layers_dir.mkdir(parents=True)

    entries = []
    z0, z1 = Z_RANGE
    for index, part in enumerate(parts):
        filename = f"{index + 1:02d}_{part.id}.png"
        canvas = (0, 0, part.rgba.shape[1], part.rgba.shape[0])
        Image.fromarray(bleed_colours(reframe(part.rgba, canvas, part.box)), mode="RGBA").save(layers_dir / filename)
        entry = {
            "id": part.id,
            "role": part.role,
            "file": f"layers/{filename}",
            "bbox": [int(v) for v in part.box],
            "z": round(z0 + (z1 - z0) * index / max(len(parts) - 1, 1), 4),
        }
        if part.clip_mask:
            entry["clipMask"] = part.clip_mask
        entries.append(entry)

    manifest = {
        "$schema": SCHEMA_REF,
        "version": FORMAT_VERSION,
        "name": name,
        "template": template_name,
        "worldHeight": WORLD_HEIGHT,
        "masterWidth": size[0],
        "masterHeight": size[1],
        "layers": entries,
    }
    path = out_dir / "character.json"
    path.write_text(json.dumps(manifest, indent=1))
    run_autorig(path)
    return path


# ---------------------------------------------------------------------------
# Character packages
# ---------------------------------------------------------------------------

def is_ignorable(name: str) -> bool:
    """Files archivers and Finder add next to the package (__MACOSX/, .DS_Store)."""
    first = name.split("/", 1)[0]
    return first == "__MACOSX" or PurePosixPath(name).name.startswith(".")


def escapes(name: str) -> bool:
    """Whether a path in the package is absolute or climbs out of it with `..`."""
    return (name.startswith(("/", "\\")) or re.match(r"[A-Za-z]:", name) is not None
            or ".." in re.split(r"[/\\]", name))


def folder_package_root(path: Path) -> Optional[Path]:
    if (path / MANIFEST).is_file():
        return path
    entries = [p for p in path.iterdir() if not is_ignorable(p.name)]
    if len(entries) == 1 and (entries[0] / MANIFEST).is_file():
        return entries[0]
    return None


def is_package(path: Path) -> bool:
    if path.is_dir():
        return folder_package_root(path) is not None
    return path.suffix.lower() in PACKAGE_SUFFIXES


class Package:
    """The files of a character package, a folder or a zip, by their path in the package."""

    def __init__(self, path: Path):
        self.path = path
        self.zip: Optional[zipfile.ZipFile] = None
        # Problems with the package as a whole, reported with the manifest's.
        self.problems: List[str] = []
        if not path.exists():
            raise ValueError(f"{path} does not exist")
        if path.is_dir():
            self.root = folder_package_root(path)
            return
        try:
            self.zip = zipfile.ZipFile(path)
        except zipfile.BadZipFile as err:
            raise ValueError(f"{path}: not a zip file ({err})") from err
        names = self.zip.namelist()
        self.problems = [f'zip entry "{n}" points outside the package' for n in names if escapes(n)]
        tops = {n.split("/", 1)[0] for n in names if not is_ignorable(n)}
        top = tops.pop() if len(tops) == 1 else None
        if MANIFEST in names:
            self.prefix: Optional[str] = ""
        elif top and f"{top}/{MANIFEST}" in names:
            self.prefix = f"{top}/"
        else:
            self.prefix = None

    def __enter__(self) -> "Package":
        return self

    def __exit__(self, *exc) -> None:
        if self.zip:
            self.zip.close()

    def has_manifest(self) -> bool:
        return (self.root if self.zip is None else self.prefix) is not None

    def read(self, rel: str) -> Optional[bytes]:
        """The file's bytes; None when the package has no such file."""
        if self.zip is None:
            file = self.root / rel
            if not file.is_file() or not file.resolve().is_relative_to(self.root.resolve()):
                return None
            return file.read_bytes()
        try:
            info = self.zip.getinfo(self.prefix + rel)
        except KeyError:
            return None
        return None if info.is_dir() else self.zip.read(info)


def png_size(data: bytes) -> Optional[Tuple[int, int]]:
    """Width and height of a PNG; None when `data` is not a readable PNG."""
    try:
        with Image.open(io.BytesIO(data)) as im:
            if im.format != "PNG":
                return None
            im.load()
            return im.size
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        return None


def schema_problems(manifest) -> List[str]:
    """Where `manifest` breaks the character JSON Schema generated from src/rig/schema.ts."""
    validator = jsonschema.Draft7Validator(json.loads(SCHEMA_PATH.read_text()))
    problems = []
    for err in sorted(validator.iter_errors(manifest), key=lambda e: list(map(str, e.absolute_path))):
        message = err.message
        if err.validator == "required" and not err.absolute_path and message.startswith("'skeleton'"):
            message = ("no skeleton (the bones the layers bind to): build one from the layers with"
                       " `node scripts/autorig.ts character.json --write`")
        problems.append(f"{'/'.join(str(p) for p in err.absolute_path) or '(root)'}: {message}")
    return problems


def skeleton_problems(manifest: Dict, template: Dict) -> List[str]:
    """What the app's Skeleton (src/rig/skeleton.ts) refuses that the schema cannot see."""
    problems = []
    presets = {**template.get("physics", {}), **manifest.get("rig", {}).get("physics", {})}
    seen = set()
    roots = []
    for bone in manifest["skeleton"]:
        name = bone["name"]
        if name in seen:
            problems.append(f'skeleton: two bones are named "{name}"')
        if "parent" not in bone:
            roots.append(name)
        elif bone["parent"] not in seen:
            problems.append(f'skeleton: bone "{name}" has parent "{bone["parent"]}", which is not listed before it')
        seen.add(name)
        if "physics" in bone:
            if bone["physics"] not in presets:
                problems.append(f'skeleton: bone "{name}": no physics preset "{bone["physics"]}" in the template')
            if bone.get("tip", bone["at"]) == bone["at"]:
                problems.append(f'skeleton: bone "{name}": a physics bone needs a tip away from its joint')
    if len(roots) != 1:
        problems.append(f"skeleton: exactly one bone must have no parent, not {len(roots)}"
                        + (f" ({', '.join(roots)})" if roots else ""))
    return problems


def check_layer(layer: Dict, label: str, package: Package, files: Dict[str, bytes],
                sizes: Dict[str, Tuple[int, int]]) -> List[str]:
    """What the schema cannot check about a well-formed layer; reads its texture into
    `files` and its size into `sizes`."""
    problems = []
    bbox = layer["bbox"]
    if not (bbox[0] < bbox[2] and bbox[1] < bbox[3]):
        problems.append(f"{label}: bbox {bbox} must have x0 < x1 and y0 < y1")

    file = layer["file"]
    if file == "" or escapes(file):
        problems.append(f'{label}: file "{file}" must be a path inside the package, like layers/part.png')
        return problems
    if "\\" in file:
        problems.append(f'{label}: file "{file}" must separate folders with /')
        return problems
    rel = PurePosixPath(file).as_posix()
    if rel not in files:
        data = package.read(rel)
        if data is None:
            problems.append(f'{label}: file "{file}" is not in the package')
            return problems
        size = png_size(data)
        if size is None:
            problems.append(f'{label}: file "{file}" is not a PNG image')
            return problems
        files[rel], sizes[rel] = data, size
    return problems


def aspect_mismatch(size: Tuple[int, int], bbox: List[float]) -> bool:
    tex_w, tex_h = size
    box_w, box_h = bbox[2] - bbox[0], bbox[3] - bbox[1]
    ratio = (tex_w / tex_h) / (box_w / box_h)
    # The bbox size that would keep the texture's aspect, along either side.
    off_px = min(abs(box_h * tex_w / tex_h - box_w), abs(box_w * tex_h / tex_w - box_h))
    return abs(ratio - 1) > ASPECT_TOLERANCE and off_px > 1


def read_package(package: Package) -> Tuple[Dict, Dict[str, bytes]]:
    """The package's manifest and the bytes of every file it references, by path in
    the package. Raises ValueError listing every problem; prints a warning for what
    installs but may not look as intended."""
    def fail(problems: List[str]):
        raise ValueError(f"{package.path} is not a valid character package:\n"
                         + "\n".join(f"  - {p}" for p in problems))

    raw = package.read(MANIFEST) if package.has_manifest() else None
    if raw is None:
        fail(package.problems + [f"no {MANIFEST} at its root or inside a single top-level folder"])
    try:
        manifest = json.loads(raw)
    except ValueError as err:
        fail(package.problems + [f"{MANIFEST} is not valid JSON ({err})"])

    version = manifest.get("version") if isinstance(manifest, dict) else None
    if isinstance(version, (int, float)) and not isinstance(version, bool) and version < FORMAT_VERSION:
        fail(package.problems + [
            f"{MANIFEST} is format version {version:g}; this Animify reads version {FORMAT_VERSION}, which rigs"
            " the layers to a skeleton. Re-import the character from its layers (the PSD or PNG folder) with"
            " `npm run import -- ART --id ID`"])
    problems = package.problems + schema_problems(manifest)
    if problems:
        fail(problems)
    layers = manifest["layers"]
    if not (ROOT / "public" / "rig_templates" / f"{manifest['template']}.json").is_file():
        problems.append(f'no rig template "{manifest["template"]}" in public/rig_templates')
    files: Dict[str, bytes] = {}
    sizes: Dict[str, Tuple[int, int]] = {}
    ids: Dict[str, int] = {}
    for index, layer in enumerate(layers):
        problems += check_layer(layer, f'layer "{layer["id"]}"', package, files, sizes)
        if layer["id"] in ids:
            problems.append(f'layers[{ids[layer["id"]]}] and layers[{index}] share the id "{layer["id"]}"')
        ids.setdefault(layer["id"], index)
    for layer in layers:
        if "clipMask" in layer and layer["clipMask"] not in ids:
            problems.append(f'layer "{layer["id"]}": clipMask "{layer["clipMask"]}" is not a layer id')
    if problems:
        fail(problems)

    template = load_template(manifest["template"])
    problems = skeleton_problems(manifest, template)
    if problems:
        fail(problems)
    overrides = manifest.get("rig", {}).get("roles")
    known = set(template["roles"]) | (set(overrides) if isinstance(overrides, dict) else set())
    for role in sorted({layer["role"] for layer in layers} - known):
        print(f'  WARNING: rig template "{manifest["template"]}" has no role "{role}"; its layers are drawn static')
    for layer in layers:
        size = sizes[PurePosixPath(layer["file"]).as_posix()]
        if aspect_mismatch(size, layer["bbox"]):
            x0, y0, x1, y1 = layer["bbox"]
            print(f'  WARNING: layer "{layer["id"]}": {layer["file"]} is {size[0]}x{size[1]} but its bbox is'
                  f" {x1 - x0:g}x{y1 - y0:g}; it is drawn stretched to the bbox")
    return manifest, files


def install_package(path: Path, out_dir: Path) -> Dict:
    """Check the package and install it as out_dir, replacing whatever is there.
    The install is built next to out_dir and moved into place, so a failure leaves
    no partial character behind."""
    with Package(path) as package:
        manifest, files = read_package(package)
    manifest = {"$schema": SCHEMA_REF, **{k: v for k, v in manifest.items() if k != "$schema"}}

    out_dir.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f".{out_dir.name}-", dir=out_dir.parent))
    old = staging.with_name(staging.name + "-old")
    try:
        for rel, data in files.items():
            (staging / rel).parent.mkdir(parents=True, exist_ok=True)
            (staging / rel).write_bytes(data)
        (staging / MANIFEST).write_text(json.dumps(manifest, indent=1))
        if out_dir.exists():
            out_dir.rename(old)
        staging.rename(out_dir)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        if old.exists() and not out_dir.exists():
            old.rename(out_dir)
        raise
    if old.exists():
        shutil.rmtree(old)
    return manifest


# ---------------------------------------------------------------------------

def parse_pair(text: str) -> Tuple[float, float]:
    x, y = (float(v) for v in text.split(","))
    return x, y


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Import a layered character (PSD or PNG folder) or install a character package.")
    parser.add_argument("art", nargs="?", type=Path,
                        help="a .psd file, a folder of same-size PNGs, or a character package (a folder, .zip or"
                             " .animify holding character.json)")
    parser.add_argument("--id", help="character folder name: a-z, 0-9, _ and - (default for a package: its name)")
    parser.add_argument("--name", help="display name (default: the id, capitalised)")
    parser.add_argument("--template", help=f"rig template (default: {DEFAULT_TEMPLATE})")
    parser.add_argument("--head-joint", type=parse_pair,
                        help="X,Y of the head bone's joint (where the head turns on the neck), in the art's pixels;"
                             " default: just below the head_base layer's chin")
    parser.add_argument("--force", action="store_true", help="replace the character if it already exists")
    parser.add_argument("--list-roles", action="store_true", help="print the template's roles and exit")
    args = parser.parse_args()

    template_name = args.template or DEFAULT_TEMPLATE
    if args.list_roles:
        print(f"Roles in {template_name} (name layers after these; add _left/_right where a part comes in pairs):")
        for role in load_template(template_name)["roles"]:
            print("  " + role)
        return 0
    if args.art is None:
        parser.error("ART is required")
    package = is_package(args.art)
    if package:
        if args.name or args.template or args.head_joint:
            parser.error("--name, --template and --head-joint do not apply to a package: its character.json sets them")
        char_id = args.id or (args.art.name if args.art.is_dir() else args.art.stem)
        if not SAFE_ID.fullmatch(char_id):
            parser.error(f'"{char_id}" is not a usable id (a-z, 0-9, _ and -); pass --id')
    else:
        if not args.id:
            parser.error("--id is required")
        if not SAFE_ID.fullmatch(args.id):
            parser.error("--id may only contain a-z, 0-9, _ and -")
        char_id = args.id
        find_node()
    out_dir = ROOT / "public" / "characters" / char_id
    if out_dir.exists() and not args.force:
        raise ValueError(f"{out_dir.relative_to(ROOT)} already exists; pass --force to replace it")

    if package:
        manifest = install_package(args.art, out_dir)
        print(f"Installed {len(manifest['layers'])} layers as {out_dir.relative_to(ROOT)}")
        print(f"Open it with ?character={char_id}")
        return 0

    template = load_template(template_name)
    roles = list(template["roles"])
    layers = read_art(args.art)
    print(f"Read {len(layers)} layers from {args.art}")
    parts = name_parts(layers, roles)
    kept = trim_canvas(parts)
    size = (kept[2] - kept[0], kept[3] - kept[1])
    lay_out(parts, template)
    match_resting_opacity(parts, template)

    missing = [r for r in ("head_base", "eye_sclera", "iris") if not any(p.role == r for p in parts)]
    if missing:
        print(f"  note: no layer for {', '.join(missing)}; those motions are skipped")
    if "head_base" in missing and not args.head_joint:
        print("  note: without head_base the head joint is a guess; pass --head-joint X,Y to place it")

    manifest = write_character(parts, out_dir, args.name or args.id.replace("_", " ").title(), template_name, size)
    if args.head_joint:
        # --head-joint is in the art's pixels; the manifest uses the trimmed canvas.
        move_head_joint(manifest, (args.head_joint[0] - kept[0], args.head_joint[1] - kept[1]))
    print(f"Wrote {len(parts)} layers and {manifest.relative_to(ROOT)}")
    print(f"Open it with ?character={args.id}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ValueError as err:
        print(f"error: {err}", file=sys.stderr)
        sys.exit(1)
