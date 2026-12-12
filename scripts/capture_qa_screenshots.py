#!/usr/bin/env python3
"""
Serve dist/ on a local HTTP port and capture headless Chrome WebGL screenshots
of the key presets and expressions for visual QA.

Usage: capture_qa_screenshots.py [output_dir]   (default: qa_output/)
Exits non-zero if any screenshot failed.
"""
import functools
import http.server
import os
import socketserver
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST_DIR = ROOT / "dist"
DEFAULT_QA_DIR = ROOT / "qa_output"

CHROME = os.environ.get("CHROME_BIN", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
SHOT_TIMEOUT_S = 30

SHOTS = [
    ("qa_webgl_full_stage.png", "?mode=stage&hideui=1&relay=off&preset=stage&expr=neutral", "1280,820"),
    ("qa_webgl_face_closeup_gaze.png", "?mode=stage&hideui=1&relay=off&preset=closeup&expr=sparkle&gaze=0.85,0.20", "1080,1080"),
    ("qa_webgl_cozy_closeup.png", "?mode=stage&hideui=1&relay=off&preset=closeup&expr=cozy", "1080,1080"),
    ("qa_webgl_wave_parallax.png", "?mode=stage&hideui=1&relay=off&preset=stage&expr=wave&walk=0.35", "1280,820"),
    ("qa_webgl_exploded_3d.png", "?mode=stage&hideui=1&relay=off&preset=exploded&wireframe=1", "1280,820"),
]


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def capture(url: str, out_path: Path, win_size: str, profile_dir: str) -> bool:
    """Screenshot `url` into `out_path`; True if Chrome succeeded and wrote the file."""
    out_path.unlink(missing_ok=True)  # a stale file from an earlier run must not count
    cmd = [
        CHROME,
        "--headless=new",
        "--no-sandbox",
        f"--user-data-dir={profile_dir}",
        "--disable-gpu-sandbox",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
        "--virtual-time-budget=4500",
        f"--window-size={win_size}",
        f"--screenshot={out_path}",
        url,
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=SHOT_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        print(f"  FAILED: timed out after {SHOT_TIMEOUT_S}s")
        return False
    if res.returncode != 0 or not out_path.exists():
        print(f"  FAILED rc={res.returncode}: {res.stderr[:400]}")
        return False
    print(f"  OK ({out_path.stat().st_size} bytes)")
    return True


def main() -> int:
    qa_dir = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else DEFAULT_QA_DIR
    qa_dir.mkdir(parents=True, exist_ok=True)

    handler = functools.partial(QuietHandler, directory=str(DIST_DIR))
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    print(f"Serving dist/ on http://127.0.0.1:{port}/")

    failed = []
    try:
        with tempfile.TemporaryDirectory(prefix="animify_chrome_qa_", ignore_cleanup_errors=True) as profile_dir:
            for fname, query, win_size in SHOTS:
                url = f"http://127.0.0.1:{port}/{query}"
                print(f"Capturing {fname} ({url})...")
                if not capture(url, qa_dir / fname, win_size, profile_dir):
                    failed.append(fname)
    finally:
        httpd.shutdown()

    if failed:
        print(f"{len(failed)} of {len(SHOTS)} screenshots failed: {', '.join(failed)}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
