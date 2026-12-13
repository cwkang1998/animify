#!/usr/bin/env python3
"""
Rebuild Koharu and Sakura Street from raw_plates/ in a scratch copy of the repo and
check the result matches the committed public/ assets: the same files, identical
manifests and pixel-identical textures. Exits non-zero on any difference.

Usage: check_assets.py
"""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

from imaging import ROOT

PIPELINE = ["extract_and_register_character.py", "decompose_background.py"]
# src/ and package.json let scripts/autorig.ts build Koharu's skeleton in the scratch copy.
INPUTS = ["scripts", "raw_plates", "public/rig_templates", "src", "package.json"]
OUTPUTS = ["public/characters/koharu", "public/scenes/sakura_street"]


def differences(built: Path, committed: Path) -> list[str]:
    built_files = {p.relative_to(built) for p in built.rglob("*") if p.is_file()}
    committed_files = {p.relative_to(committed) for p in committed.rglob("*") if p.is_file()}
    problems = [f"missing from the rebuild: {f}" for f in sorted(committed_files - built_files)]
    problems += [f"not committed: {f}" for f in sorted(built_files - committed_files)]
    for rel in sorted(built_files & committed_files):
        a, b = built / rel, committed / rel
        if rel.suffix == ".png":
            pa, pb = np.asarray(Image.open(a).convert("RGBA")), np.asarray(Image.open(b).convert("RGBA"))
            if pa.shape != pb.shape:
                problems.append(f"{rel}: size {pa.shape[1]}x{pa.shape[0]}, committed {pb.shape[1]}x{pb.shape[0]}")
            elif (pa != pb).any():
                problems.append(f"{rel}: {int((pa != pb).any(axis=-1).sum())} pixels differ")
        elif a.read_bytes() != b.read_bytes():
            problems.append(f"{rel}: contents differ")
    return problems


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="animify-assets-") as tmp:
        scratch = Path(tmp)
        for rel in INPUTS:
            if (ROOT / rel).is_dir():
                shutil.copytree(ROOT / rel, scratch / rel, ignore=shutil.ignore_patterns("__pycache__"))
            else:
                shutil.copy2(ROOT / rel, scratch / rel)
        (scratch / "node_modules").symlink_to(ROOT / "node_modules")
        for script in PIPELINE:
            print(f"Running {script} ...", flush=True)
            subprocess.run([sys.executable, str(scratch / "scripts" / script)], check=True,
                           stdout=subprocess.DEVNULL)
        problems = [p for rel in OUTPUTS for p in differences(scratch / rel, ROOT / rel)]
    for problem in problems:
        print("  " + problem)
    print("Assets match the pipeline." if not problems else f"{len(problems)} differences.")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
